'use strict';

/**
 * 历史 PPT-Master 交付物纯 CAS 管理（收藏/打标/归档/复制/彻底删除）。
 * 零容器、零 master/ 运行时依赖；彻底删除在同一事务内下线 renditions 并安全递减 CAS ref_count。
 */
const { randomUUID } = require('node:crypto');
const { transaction } = require('../../../db/client');
const { createToolTaskStore } = require('../../tool-tasks');
const repository = require('../../../repositories/presentation-master-tasks');
const renditionsRepo = require('../../../repositories/presentation-master-renditions');
const { createStandaloneArtifact } = require('../../agent-artifacts');
const { recordDeliveryEvent } = require('../../agent-artifact-delivery');
const cas = require('../../agent-artifact-cas');
const native = require('../../../repositories/presentation-native');
const { completedSource } = require('./completed-source');
const { pptError } = require('../presentation-errors');

const LEGACY_RENDERER_VERSION = 'legacy-cas-copy-1.0';

async function commitLegacyCopy(user, taskId, request, prepared, executor) {
    const { tenantId, metadata, meta, files } = prepared;
    const toolCallId = 'ppt-master:' + taskId;
    const existing = [];
    for (const file of files) existing.push(await renditionsRepo.findTaskRendition(executor, user, tenantId, toolCallId, file.format, meta.contentDigest));
    const previous = existing.find(Boolean);
    const artifactTitle = request.draftFirst ? request.title.slice(0, 117).toWellFormed() + '-初稿' : request.title;
    const artifact = previous ? { id: previous.artifact_id } : await createStandaloneArtifact(user, {
        type: 'ppt_master', title: artifactTitle, content: JSON.stringify(metadata), note: '历史 PPT 交付物副本'
    }, { executor });
    const runId = `standalone-artifact:${artifact.id}`;
    const results = [];
    for (const [index, { format, mimeType, stored }] of files.entries()) {
        const prior = existing[index];
        if (prior && (Number(prior.artifact_id) !== Number(artifact.id) || prior.content_digest !== stored.contentDigest)) {
            throw pptError('已登记的交付文件与任务回执不一致，请核对原有产物。', 'PPT_MASTER_DELIVERY_INVALID', 409);
        }
        const record = prior || await renditionsRepo.insert(user, tenantId, artifact.id, {
            runId, toolCallId, irRef: cas.buildCasRef(meta.objectId), irDigest: meta.contentDigest,
            format, rendererVersion: LEGACY_RENDERER_VERSION, contentDigest: stored.contentDigest,
            mimeType, byteSize: stored.byteSize, storageRef: cas.buildCasRef(stored.objectId)
        }, executor);
        if (!prior) {
            await cas.incrementRefCount(stored.objectId, 1, { executor });
            await cas.incrementRefCount(meta.objectId, 1, { executor });
            await recordDeliveryEvent({
                tenantId, renditionId: Number(record.id), runId, toolCallId,
                actorType: 'user', actorId: String(user.id), eventType: 'presentation_render',
                pathHint: request.title + '.' + format, contentDigest: stored.contentDigest
            }, { executor });
        }
        results.push({ renditionId: Number(record.id), artifactId: Number(artifact.id), format, byteSize: stored.byteSize, contentDigest: stored.contentDigest, filename: artifactTitle + '.' + format });
    }
    return { files: results, artifactId: Number(artifact.id), outputDigest: metadata.outputDigest, slideCount: metadata.checks?.slideCount || 0, checks: metadata.checks, editing: metadata.editing || '' };
}

function createLegacyLibraryDocuments(lookup) {
    async function librarySource(user, id, restoring = false) {
        const result = await lookup(user, id);
        const data = result?.row?.result_json;
        const request = data?.state?.request;
        if (!request || (restoring !== null && Boolean(data.library?.archived) !== restoring) || (!request.draftFirst && !request.outlinePlan)) {
            throw pptError('文稿不存在或无权管理。', 'PPT_MASTER_LIBRARY_NOT_FOUND', 404);
        }
        return { ...await completedSource(user, id, result), data, request };
    }

    async function setLibraryDetails(user, id, input = {}) {
        const { favorite, tags, archived } = input;
        const { rendition } = await librarySource(user, id, archived === false);
        if ((favorite !== undefined && typeof favorite !== 'boolean')
            || (tags !== undefined && (!Array.isArray(tags) || tags.length > 12 || tags.some(tag => typeof tag !== 'string' || tag.length > 32)))
            || (archived !== undefined && typeof archived !== 'boolean')) {
            throw pptError('收藏状态或标签格式无效。标签最多 12 个，每个最多 32 字。');
        }
        const changes = {};
        if (favorite !== undefined) changes.favorite = favorite;
        if (tags !== undefined) changes.tags = [...new Set(tags.map(tag => tag.trim().replace(/\s+/gu, ' ')).filter(Boolean))];
        if (archived !== undefined) changes.archived = archived;
        if (!Object.keys(changes).length) throw pptError('没有要保存的文稿设置。');
        if (!await repository.updateDraftLibrary(user, rendition.tenant_id, id, changes)) {
            throw pptError('文稿已变化，请刷新后重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        }
        return changes;
    }

    async function duplicateLibraryDocument(user, id, { source = 'latest' } = {}) {
        if (!['latest', 'delivery'].includes(source)) throw pptError('请选择最新保存版或原交付稿。');
        const { rendition, data, request } = await librarySource(user, id);
        const tenantId = rendition.tenant_id;
        const title = (request.title || '演示文稿').slice(0, 110).toWellFormed() + '（副本）';
        if (source === 'latest') {
            const imported = await native.findImportedRendition(user, tenantId, String(rendition.id));
            if (imported?.document_id) {
                const latest = await copyEditedVersion(user, tenantId, imported.document_id, rendition.id, title);
                if (latest) return latest;
            }
        }
        const options = { tenantId, userId: user.id, tenantScoped: true };
        const { buffer } = await cas.readBuffer({ ...options, ref: rendition.ir_ref });
        const metadata = JSON.parse(buffer.toString('utf8'));
        const original = await cas.statObject({ ...options, ref: rendition.storage_ref });
        if (!original?.has_blob || original.content_digest !== rendition.content_digest || metadata.outputDigest !== rendition.content_digest || metadata.checks?.status !== 'passed') {
            throw pptError('原稿交付校验不符，无法复制。', 'PPT_MASTER_DELIVERY_INVALID', 409);
        }
        const next = { ...request, title, runId: '' };
        const copyMetadata = { ...metadata, title, copiedFrom: id };
        const meta = await cas.putBuffer({ ...options, ownerUserId: user.id, mimeType: 'application/json', kind: 'ppt_master_project', buffer: Buffer.from(JSON.stringify(copyMetadata)) });
        const stored = { objectId: original.id, contentDigest: rendition.content_digest, byteSize: original.byte_size };
        const current = await librarySource(user, id);
        if (String(current.rendition.id) !== String(rendition.id)) throw pptError('当前交付文件已变化，请刷新后再复制。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        return transaction(async executor => {
            const store = createToolTaskStore({ queryOne: executor.queryOne, execute: executor.execute });
            const task = await store.create({ user, tenantId, toolName: repository.TOOL, inputRequest: next });
            const prepared = { tenantId, metadata: copyMetadata, meta, files: [{ format: 'pptx', mimeType: rendition.mime_type, stored }] };
            const output = await commitLegacyCopy(user, task.id, next, prepared, executor);
            const state = { request: next, review: data.state.review, ...(data.state.outline ? { outline: data.state.outline } : {}) };
            const saved = await store.complete(task.id, user, {
                state,
                library: { copyOf: id, tags: data.library?.tags || [] },
                publicResult: { ...output, message: '已复制演示文稿。' }
            });
            if (saved?.status !== 'completed') throw pptError('文稿副本未能保存，请重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
            return { id: task.id };
        });
    }

    async function purgeLibraryDocument(user, id) {
        const { rendition } = await librarySource(user, id, null);
        if (!await repository.purgeDraftLibrary(user, rendition.tenant_id, id)) {
            throw pptError('未找到可删除的演示文稿或无权访问。', 'PPT_MASTER_LIBRARY_NOT_FOUND', 404);
        }
        return true;
    }

    return { setLibraryDetails, duplicateLibraryDocument, purgeLibraryDocument };
}

async function copyEditedVersion(user, tenantId, documentId, renditionId, title) {
    return transaction(async client => {
        const current = await native.lockImportedVersion(client, user, tenantId, documentId, renditionId);
        if (!current) throw pptError('原稿已变化，请刷新文稿库后重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        if (Number(current.current_version) === 1) return null;
        const manifest = current.manifest_json;
        const refs = [current.package_ref, ...manifest.slides.map(slide => slide.previewRef)];
        const objectIds = refs.map(cas.parseCasRef);
        if (manifest.packageDigest !== current.package_digest || objectIds.some(objectId => !objectId)) {
            throw pptError('原稿文件或预览无法核对，请重新打开文稿。', 'PPT_MASTER_DELIVERY_INVALID', 409);
        }
        const store = createToolTaskStore(client);
        const id = 'native_' + randomUUID().replace(/-/gu, '');
        const request = { kind: 'import', documentId: id, title, copiedFrom: documentId, sourceVersion: current.current_version };
        const task = await store.create({ user, tenantId, toolName: native.TOOL, inputRequest: request });
        const lease = randomUUID();
        await native.claim(user, task.id, lease, client);
        await native.commit(user, tenantId, task.id, lease, request, {
            packageRef: current.package_ref, packageDigest: current.package_digest, manifest, objectIds
        }, client);
        const saved = await store.complete(task.id, user, { state: { request }, publicResult: { documentId: id, version: 1 } }, { expectedLease: lease });
        if (saved?.status !== 'completed') throw pptError('未能保存文稿副本，请重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        return { id, nativeDocument: true, nativeDocumentId: id, title, version: 1, sourceVersion: Number(current.current_version) };
    });
}

module.exports = { createLegacyLibraryDocuments };
