'use strict';

const { transaction } = require('../../../db/client');
const { createToolTaskStore } = require('../../tool-tasks');
const repository = require('../../../repositories/presentation-master-tasks');
const cas = require('../../agent-artifact-cas');
const { completedSource } = require('./completed-preview');
const { commitDelivery } = require('./delivery');
const { error } = require('./runtime');

function createLibraryDocuments(lookup) {
    async function librarySource(user, id) {
        const result = await lookup(user, id);
        const data = result?.row.result_json, request = data?.state?.request;
        if (!request || data.library?.archived || !request.draftFirst && !request.outlinePlan) {
            throw error('文稿不存在或无权管理。', 'PPT_MASTER_LIBRARY_NOT_FOUND', 404);
        }
        return { ...await completedSource(user, id, result), data, request };
    }

    async function setLibraryDetails(user, id, input) {
        const { rendition } = await librarySource(user, id);
        const { favorite, tags, archived } = input;
        if (favorite !== undefined && typeof favorite !== 'boolean' || tags !== undefined && (!Array.isArray(tags) || tags.length > 12
            || tags.some(tag => typeof tag !== 'string' || tag.length > 32)) || archived !== undefined && archived !== true) {
            throw error('收藏状态或标签格式无效。标签最多 12 个，每个最多 32 字。');
        }
        const changes = {};
        if (favorite !== undefined) changes.favorite = favorite;
        if (tags !== undefined) changes.tags = [...new Set(tags.map(tag => tag.trim().replace(/\s+/gu, ' ')).filter(Boolean))];
        if (archived) changes.archived = true;
        if (!Object.keys(changes).length) throw error('没有要保存的文稿设置。');
        if (!await repository.updateDraftLibrary(user, rendition.tenant_id, id, changes)) throw error('文稿已变化，请刷新后重试。', 'PPT_MASTER_LIBRARY_CHANGED', 409);
        return changes;
    }

    async function duplicateLibraryDocument(user, id) {
        const { rendition, data, request } = await librarySource(user, id);
        const tenantId = rendition.tenant_id;
        const options = { tenantId, userId: user.id, tenantScoped: true };
        const { buffer } = await cas.readBuffer({ ...options, ref: rendition.ir_ref });
        const metadata = JSON.parse(buffer.toString('utf8'));
        const original = await cas.statObject({ ...options, ref: rendition.storage_ref });
        if (!original?.has_blob || original.content_digest !== rendition.content_digest || metadata.outputDigest !== rendition.content_digest || metadata.checks?.status !== 'passed') {
            throw error('原稿交付校验不符，无法复制。', 'PPT_MASTER_DELIVERY_INVALID', 409);
        }
        const title = (request.title || '演示文稿').slice(0, 110).toWellFormed() + '（副本）';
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

    return { setLibraryDetails, duplicateLibraryDocument };
}

module.exports = { createLibraryDocuments };
