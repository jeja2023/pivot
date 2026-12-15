'use strict';

const { transaction } = require('../../../db/client');
const { createToolTaskStore } = require('../../tool-tasks');
const repository = require('../../../repositories/presentation-master-tasks');
const cas = require('../../agent-artifact-cas');
const { completedSource } = require('./completed-preview');
const { commitDelivery } = require('./delivery');
const { error } = require('./runtime');
const { randomUUID } = require('node:crypto');
const native = require('../../../repositories/presentation-native');

function createLibraryDocuments(lookup) {
    async function librarySource(user, id, restoring = false) {
        const result = await lookup(user, id);
        const data = result?.row.result_json, request = data?.state?.request;
        if (!request || Boolean(data.library?.archived) !== restoring || !request.draftFirst && !request.outlinePlan) {
            throw error('文稿不存在或无权管理。', 'PPT_MASTER_LIBRARY_NOT_FOUND', 404);
        }
        return { ...await completedSource(user, id, result), data, request };
    }

    async function setLibraryDetails(user, id, input) {
        const { favorite, tags, archived } = input;
        const { rendition } = await librarySource(user, id, archived === false);
        if (favorite !== undefined && typeof favorite !== 'boolean' || tags !== undefined && (!Array.isArray(tags) || tags.length > 12
            || tags.some(tag => typeof tag !== 'string' || tag.length > 32)) || archived !== undefined && typeof archived !== 'boolean') {
            throw error('收藏状态或标签格式无效。标签最多 12 个，每个最多 32 字。');
        }
        const changes = {};
        if (favorite !== undefined) changes.favorite = favorite;
        if (tags !== undefined) changes.tags = [...new Set(tags.map(tag => tag.trim().replace(/\s+/gu, ' ')).filter(Boolean))];
        if (archived !== undefined) changes.archived = archived;
        if (!Object.keys(changes).length) throw error('没有要保存的文稿设置。');
        if (!await repository.updateDraftLibrary(user, rendition.tenant_id, id, changes)) throw error('文稿已变化，请刷新后重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        return changes;
    }

    async function duplicateLibraryDocument(user, id, { source = 'latest' } = {}) {
        if (!['latest', 'delivery'].includes(source)) throw error('请选择最新保存版或原交付稿。');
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
            throw error('原稿交付校验不符，无法复制。', 'PPT_MASTER_DELIVERY_INVALID', 409);
        }
        const next = { ...request, title, runId: '' };
        const copyMetadata = { ...metadata, title, copiedFrom: id };
        const meta = await cas.putBuffer({ ...options, ownerUserId: user.id, mimeType: 'application/json', kind: 'ppt_master_project',
            buffer: Buffer.from(JSON.stringify(copyMetadata)) });
        const stored = { objectId: original.id, contentDigest: rendition.content_digest, byteSize: original.byte_size };
        const current = await librarySource(user, id);
        if (String(current.rendition.id) !== String(rendition.id)) throw error('当前交付文件已变化，请刷新后再复制。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        return transaction(async executor => {
            const store = createToolTaskStore({ queryOne: executor.queryOne, execute: executor.execute });
            const task = await store.create({ user, tenantId, toolName: repository.TOOL, inputRequest: next });
            const prepared = { tenantId, metadata: copyMetadata, meta, files: [{ format: 'pptx', mimeType: rendition.mime_type, stored }] };
            const output = await commitDelivery(user, task.id, next, prepared, executor);
            const state = { request: next, review: data.state.review, ...(data.state.outline ? { outline: data.state.outline } : {}) };
            const saved = await store.complete(task.id, user, { state, library: { copyOf: id, tags: data.library?.tags || [] },
                publicResult: { ...output, message: '已复制演示文稿。' } });
            if (saved?.status !== 'completed') throw error('文稿副本未能保存，请重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
            return { id: task.id };
        });
    }

    async function purgeLibraryDocument(user, id) {
        const { rendition } = await librarySource(user, id, true);
        if (!await repository.purgeDraftLibrary(user, rendition.tenant_id, id)) {
            throw error('未找到可彻底删除的归档文稿，请先归档后再操作。', 'PPT_MASTER_LIBRARY_NOT_FOUND', 404);
        }
        return true;
    }

    return { setLibraryDetails, duplicateLibraryDocument, purgeLibraryDocument };
}

// 已编辑版沿用原生版本的包和预览，不沿用原交付稿的核验结论。副本从 v1 独立编辑。
async function copyEditedVersion(user, tenantId, documentId, renditionId, title) {
    return transaction(async client => {
        const current = await native.lockImportedVersion(client, user, tenantId, documentId, renditionId);
        if (!current) throw error('原稿已变化，请刷新文稿库后重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        if (Number(current.current_version) === 1) return null;
        const manifest = current.manifest_json;
        const refs = [current.package_ref, ...manifest.slides.map(slide => slide.previewRef)];
        const objectIds = refs.map(cas.parseCasRef);
        if (manifest.packageDigest !== current.package_digest || objectIds.some(objectId => !objectId)) {
            throw error('原稿文件或预览无法核对，请重新打开文稿。', 'PPT_MASTER_DELIVERY_INVALID', 409);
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
        if (saved?.status !== 'completed') throw error('未能保存文稿副本，请重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        return { id, nativeDocument: true, nativeDocumentId: id, title, version: 1, sourceVersion: Number(current.current_version) };
    });
}

module.exports = { createLibraryDocuments };
