'use strict';

/**
 * 历史 PPT-Master 交付物纯 CAS 只读源解析。
 * 不依赖 master/runtime 或任何 Docker 容器；无已存快照预览时优雅降级为仅下载原 .pptx。
 */
const { createHash } = require('node:crypto');
const { getRenditionForUser } = require('../../agent-artifact-renditions');
const { pptError } = require('../presentation-errors');

const digest = buffer => createHash('sha256').update(buffer).digest('hex');

function unavailable() {
    return pptError('该历史文稿的站内预览暂不可用，请下载原 PPTX 文件查看。', 'PPT_MASTER_PREVIEW_UNAVAILABLE', 404);
}

async function completedSource(user, id, result, lookupRendition = getRenditionForUser) {
    const published = result?.row?.result_json?.publishedRevision;
    const file = (result?.task?.status === 'completed' || published) && result?.row?.result_json?.publicResult?.files?.find(item => item.format === 'pptx');
    if (!file) throw unavailable();
    const rendition = await lookupRendition(file.renditionId, user);
    if (rendition?.status !== 'ready' || rendition.format !== 'pptx' || rendition.tool_call_id !== 'ppt-master:' + id
        || !/^[a-f0-9]{64}$/u.test(rendition.content_digest) || (file.contentDigest && file.contentDigest !== rendition.content_digest)) {
        throw unavailable();
    }
    const version = digest('ppt-master-preview-v1:' + rendition.content_digest);
    const data = result.row.result_json;
    const review = !data.library?.copyOf && !data.workspaceCleanedAt ? data.publicResult.checks?.visualReview : null;
    return { taskId: id, rendition, version, sourceRevision: published || result.row.review_revision, review };
}

module.exports = { completedSource, unavailable };
