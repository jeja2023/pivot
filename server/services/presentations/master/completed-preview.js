'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { getRenditionForUser } = require('../../agent-artifact-renditions');
const cas = require('../../agent-artifact-cas');
const runtime = require('./runtime');

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const maxImage = 8 * 1024 * 1024;
const maxPreview = 32 * 1024 * 1024;
const digest = buffer => createHash('sha256').update(buffer).digest('hex');

function unavailable() {
    return runtime.error('该文稿的站内预览暂不可用，请查看制作记录或下载 PPTX。', 'PPT_MASTER_PREVIEW_UNAVAILABLE', 404);
}

async function completedSource(user, id, result, lookupRendition = getRenditionForUser) {
    const file = result?.task.status === 'completed' && result.row.result_json.publicResult?.files?.find(item => item.format === 'pptx');
    if (!file) throw unavailable();
    const rendition = await lookupRendition(file.renditionId, user);
    if (rendition?.status !== 'ready' || rendition.format !== 'pptx' || rendition.tool_call_id !== 'ppt-master:' + id
        || !/^[a-f0-9]{64}$/u.test(rendition.content_digest) || file.contentDigest && file.contentDigest !== rendition.content_digest) throw unavailable();
    const version = digest('ppt-master-preview-v1:' + rendition.content_digest);
    return { rendition, version, sourceRevision: result.row.review_revision };
}

async function renderCompleted(user, source, plan, deps = {}) {
    const id = 'tooltask_' + randomBytes(24).toString('base64url');
    const { inputFile = runtime.inputFile, execute = runtime.execute, readOutput = runtime.readOutput,
        cleanup = runtime.cleanupWorkspace, readBuffer = cas.readBuffer, putBuffer = cas.putBuffer } = deps;
    const { rendition, version } = source;
    const { buffer } = await readBuffer({ ref: rendition.storage_ref, tenantId: rendition.tenant_id, userId: user.id, tenantScoped: true });
    if (digest(buffer) !== rendition.content_digest) throw unavailable();
    try {
        const path = await inputFile(user, id, 'source.pptx', buffer);
        const report = await execute(user, id, { action: 'native_video_prepare', source: path });
        if (report.sourceDigest !== rendition.content_digest || !Number.isInteger(report.slideCount) || report.slideCount < 1 || report.slideCount > 40
            || plan?.length && plan.length !== report.slideCount) throw unavailable();
        const pages = [];
        let bytes = 0;
        for (let page = 1; page <= report.slideCount; page++) {
            const image = await readOutput(user, id, 'preview-' + page + '.png', maxImage);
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
        await cleanup(user, id).catch(() => {});
    }
}

module.exports = { completedSource, renderCompleted };
