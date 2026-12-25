'use strict';

/**
 * 历史 PPT-Master 交付物只读查询与已存快照预览读取（纯 Node + CAS，零 master/ 与零容器依赖）。
 * 缺失已存快照预览时不触发重渲染，优雅降级提示下载原 PPTX 文件。
 */
const repository = require('../../../repositories/presentation-master-tasks');
const cas = require('../../agent-artifact-cas');
const { assertTenantContext } = require('../../agent-tenant-context');
const { pptError } = require('../presentation-errors');

function formatLegacyTask(row) {
    if (!row) return null;
    const data = row.result_json && typeof row.result_json === 'object' ? row.result_json : {};
    if (data.library?.deleted === true) return null;
    const request = data.state?.request || row.input_request || {};
    return {
        id: row.id,
        status: row.status,
        legacyReadOnly: true,
        title: request.title || data.publicResult?.title || '历史 PPT 文稿',
        request: {
            title: request.title || '',
            template: request.template || null,
            presentationId: request.presentationId || ''
        },
        library: data.library || {},
        result: data.publicResult || null,
        hasPriorDelivery: Boolean(data.publishedRevision),
        updatedAt: row.updated_at || null,
        createdAt: row.created_at || null
    };
}

async function lookup(user, id) {
    const row = await repository.read(user, id);
    const task = formatLegacyTask(row);
    if (!row || !task) return null;
    return { row, task };
}

async function get(user, id) {
    const found = await lookup(user, id);
    return found ? found.task : null;
}

async function latest(user, presentationId = '') {
    const row = await repository.latest(user, presentationId);
    return formatLegacyTask(row);
}

async function recent(user) {
    const rows = await repository.recent(user);
    return (Array.isArray(rows) ? rows : []).map(formatLegacyTask).filter(Boolean);
}

async function readSavedPages(user, id) {
    const found = await lookup(user, id);
    if (!found) throw pptError('历史文稿不存在或无权访问。', 'PPT_MASTER_NOT_FOUND', 404);
    const saved = found.row.result_json?.savedReviewPages;
    const rawPages = Array.isArray(saved?.pages) ? saved.pages : [];
    // 仅返回包含 CAS storageRef 的已存快照，避免前端对缺少存储引用的旧任务页反复请求 404
    const pages = rawPages.filter(item => Boolean(item?.file) && Boolean(item?.storageRef));
    return {
        taskId: id,
        legacyReadOnly: true,
        available: pages.length > 0,
        pages: pages.map((item, idx) => ({
            page: Number(item.page) || idx + 1,
            title: String(item.title || `第 ${idx + 1} 页`),
            file: String(item.file)
        })),
        message: pages.length ? '' : '未找到已保存的快照预览图片，请直接下载原 PPTX 文件查看。'
    };
}

async function readPagePreview(user, id, file) {
    const safeFile = String(file || '').trim();
    if (!safeFile || safeFile.includes('/') || safeFile.includes('\\') || safeFile.includes('..')) {
        throw pptError('预览文件名无效。', 'PPT_MASTER_PREVIEW_INVALID', 400);
    }
    const found = await lookup(user, id);
    if (!found) throw pptError('历史文稿不存在或无权访问。', 'PPT_MASTER_NOT_FOUND', 404);
    const saved = found.row.result_json?.savedReviewPages;
    const entry = Array.isArray(saved?.pages) ? saved.pages.find(item => item.file === safeFile) : null;
    if (!entry?.storageRef) {
        throw pptError('该历史文稿的站内快照预览不可用，请直接下载原 PPTX 文件查看。', 'PPT_MASTER_PREVIEW_UNAVAILABLE', 404);
    }
    const { tenantId } = await assertTenantContext(user);
    const { buffer } = await cas.readBuffer({
        ref: entry.storageRef,
        tenantId,
        userId: user.id,
        tenantScoped: true
    });
    return buffer;
}

module.exports = { lookup, get, latest, recent, readSavedPages, readPagePreview };
