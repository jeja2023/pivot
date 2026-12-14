'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { getRenditionForUser } = require('../../agent-artifact-renditions');
const cas = require('../../agent-artifact-cas');
const runtime = require('./runtime');
const { MAX_INPUT_FILE_BYTES } = require('./input-snapshots');

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const maxImage = 8 * 1024 * 1024;
const maxPreview = 32 * 1024 * 1024;
const digest = buffer => createHash('sha256').update(buffer).digest('hex');

function unavailable() {
    return runtime.error('该文稿的站内预览暂不可用，请查看制作记录或下载 PPTX。', 'PPT_MASTER_PREVIEW_UNAVAILABLE', 404);
}

async function completedSource(user, id, result, lookupRendition = getRenditionForUser) {
    const published = result?.row.result_json.publishedRevision;
    const file = (result?.task.status === 'completed' || published) && result.row.result_json.publicResult?.files?.find(item => item.format === 'pptx');
    if (!file) throw unavailable();
    const rendition = await lookupRendition(file.renditionId, user);
    if (rendition?.status !== 'ready' || rendition.format !== 'pptx' || rendition.tool_call_id !== 'ppt-master:' + id
        || !/^[a-f0-9]{64}$/u.test(rendition.content_digest) || file.contentDigest && file.contentDigest !== rendition.content_digest) throw unavailable();
    const version = digest('ppt-master-preview-v1:' + rendition.content_digest);
    const data = result.row.result_json;
    const review = !data.library?.copyOf && !data.workspaceCleanedAt ? data.publicResult.checks?.visualReview : null;
    return { taskId: id, rendition, version, sourceRevision: published || result.row.review_revision, review };
}

// 先核对同一任务已渲染的整套图片。工作区过期或任一页不匹配时，从交付文件重新生成整套预览。
async function verifiedImages(user, source, plan, readOutput) {
    const { taskId, review, rendition } = source;
    if (review?.status !== 'passed' || review.pptxDigest !== rendition.content_digest
        || !/^[a-f0-9]{64}$/.test(review.exportRevision || '') || !plan?.length || plan.length > 40
        || !Array.isArray(review.pages) || review.pages.length !== plan.length) return null;
    const images = [];
    let total = 0;
    for (const [index, item] of review.pages.entries()) {
        if (item?.page !== index + 1 || !/^[a-f0-9]{64}$/.test(item.previewDigest || '')) return null;
        let image;
        try { image = await readOutput(user, taskId, 'review-' + review.exportRevision + '-' + item.page + '.png', maxImage); }
        catch (error) {
            if ([401, 403].includes(error.status || error.statusCode) || error.name === 'AbortError') throw error;
            return null;
        }
        total += image.length;
        if (image.length > maxImage || total > maxPreview || !image.subarray(0, 8).equals(pngSignature) || digest(image) !== item.previewDigest) return null;
        images.push(image);
    }
    return images;
}

async function renderCompleted(user, source, plan, deps = {}) {
    const id = 'tooltask_' + randomBytes(24).toString('base64url');
    const { inputFile = runtime.inputFile, execute = runtime.execute, readOutput = runtime.readOutput,
        cleanup = runtime.cleanupWorkspace, readBuffer = cas.readBuffer, putBuffer = cas.putBuffer } = deps;
    const { rendition, version } = source;
    const images = await verifiedImages(user, source, plan, readOutput);
    let rendering = false;
    try {
        let count = images?.length;
        if (!images) {
            if (Number(rendition.byte_size || 0) > MAX_INPUT_FILE_BYTES) throw unavailable();
            const { buffer } = await readBuffer({ ref: rendition.storage_ref, tenantId: rendition.tenant_id, userId: user.id, tenantScoped: true });
            if (buffer.length > MAX_INPUT_FILE_BYTES || digest(buffer) !== rendition.content_digest) throw unavailable();
            rendering = true;
            const path = await inputFile(user, id, 'source.pptx', buffer);
            const report = await execute(user, id, { action: 'native_video_prepare', source: path });
            count = report.slideCount;
            if (report.sourceDigest !== rendition.content_digest || !Number.isInteger(count) || count < 1 || count > 40
                || plan?.length && plan.length !== count) throw unavailable();
        }
        const pages = [];
        let bytes = 0;
        for (let page = 1; page <= count; page++) {
            const image = images ? images[page - 1] : await readOutput(user, id, 'preview-' + page + '.png', maxImage);
            bytes += image.length;
            if (image.length > maxImage || bytes > maxPreview || !image.subarray(0, 8).equals(pngSignature)) {
                throw runtime.error('文稿预览图片无效或超过大小上限。', 'PPT_MASTER_PREVIEW_INVALID', 422);
            }
            const { objectId } = await putBuffer({ buffer: image, mimeType: 'image/png', maxBytes: maxImage,
                tenantId: rendition.tenant_id, ownerUserId: user.id, kind: 'ppt_master_review_png', staged: true });
            pages.push({ page, title: plan?.[page - 1]?.title || `第 ${page} 页`, file: `review-${version}-${page}.png`, objectId });
        }
        return { renditionDigest: rendition.content_digest, exportRevision: version, sourceRevision: source.sourceRevision,
            savedAt: new Date().toISOString(), pages, failedPages: [] };
    } finally {
        if (rendering) await cleanup(user, id).catch(() => {});
    }
}

module.exports = { completedSource, renderCompleted };
