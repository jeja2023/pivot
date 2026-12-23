'use strict';

const MAX_BATCH_PAGES = 6;
const rangeProblems = {
    invalidPageCount: '分批清单总页数无效',
    fixedPageCount: '首批总页数与任务指定的页数不符',
    changedPageCount: '后续批次不能修改已登记的总页数',
    offset: '分批清单起始位置不符',
    pages: '分批清单缺少有效的 pages 数组',
    size: '本批页数超出范围',
    remaining: '本批页数超过剩余页数',
    replay: '本批与刚登记的页面完全重复',
    // 旧诊断没有区分总页数错误的具体原因。
    pageCount: '分批清单总页数不符'
};

function fixedPageCount(request) {
    return request.operation === 'generate' && ['default', 'quick', 'image_to_pptx'].includes(request.profile);
}

function preferPlanBatches(state) {
    const request = state?.request;
    return Boolean(request?.draftFirst && request.operation !== 'create_template' && !state.pageRepair
        && !state.review?.approvals?.design && !state.citationDraft
        && (state.planBatch || fixedPageCount(request) && request.requireOutlineContent && request.pageCount > MAX_BATCH_PAGES));
}

// 只兼容十进制整数原样转成的字符串，避免空值、布尔值或小数被转换成有效坐标。
function coordinate(value) {
    return typeof value === 'string' && /^(?:0|[1-9][0-9]{0,2})$/u.test(value) ? Number(value) : value;
}

// 回放旧检查点时也只公开枚举和有限的页数，不保存模型回复或非法字段原文。
function safeBatchRange(issue) {
    if (issue?.reason === 'checkpoint') return { reason: 'checkpoint' };
    if (typeof issue?.reason !== 'string' || !Object.hasOwn(rangeProblems, issue.reason)) return;
    const { reason, offset, pageCount, received } = issue;
    if (!Number.isInteger(offset) || offset < 0 || offset >= 100) return;
    return { reason, offset,
        ...(Number.isInteger(pageCount) && pageCount > offset && pageCount <= 100 ? { pageCount } : {}),
        ...(Number.isInteger(received) && received >= 0 && received <= 100 ? { received } : {}) };
}

function inspectBatchRange(batch, state) {
    const saved = state.planBatch;
    const offset = saved?.pages.length ?? 0;
    const fixed = fixedPageCount(state.request);
    const supplied = coordinate(batch.pageCount);
    const pageCount = fixed ? state.request.pageCount : saved?.pageCount ?? supplied;
    const issue = (reason, received) => ({ issue: safeBatchRange({ reason, offset, pageCount, received }) });
    if (saved && (!Number.isInteger(saved.pageCount) || saved.pageCount !== pageCount || pageCount <= offset || pageCount > 100)) {
        return { issue: { reason: 'checkpoint' } };
    }
    const validTotal = value => Number.isInteger(value) && value >= 1 && value <= 100;
    if (!validTotal(pageCount) || supplied !== undefined && !validTotal(supplied)) return issue('invalidPageCount', supplied);
    if (supplied !== undefined && supplied !== pageCount) return issue(saved ? 'changedPageCount' : 'fixedPageCount', supplied);
    const start = coordinate(batch.offset);
    if (start !== undefined && start !== offset) return issue('offset', start);
    if (!Array.isArray(batch.pages)) return issue('pages');
    const size = batch.pages.length;
    if (!size || size > MAX_BATCH_PAGES) return issue('size', size);
    if (offset + size > pageCount) return issue('remaining', size);
    return { offset, pageCount };
}

// 只在当前步骤内比较实际分页参数，不能用脱敏后缺少原值的诊断代替。改写正文不算纠正页序。
function batchFailureSignature({ reason, offset, pageCount }, batch) {
    if (reason === 'checkpoint') return reason;
    const submitted = (value, fallback) => {
        if (value === undefined) return fallback ?? ['missing'];
        if (value && typeof value === 'object') return Array.isArray(value) ? ['array'] : ['object'];
        return coordinate(value);
    };
    const size = Array.isArray(batch.pages) ? batch.pages.length : ['invalid', typeof batch.pages, submitted(batch.pages)];
    return JSON.stringify([reason, offset, pageCount, submitted(batch.offset, offset), submitted(batch.pageCount, pageCount), size]);
}

function batchRangeMessage({ reason, offset, pageCount, received }) {
    if (reason === 'checkpoint') return '已保存的分批页数与任务不一致，请核对制作要求后重新生成。';
    const problem = rangeProblems[reason];
    const actual = received === undefined ? '' : '（收到 ' + (reason === 'offset' ? 'offset=' + received : received + ' 页') + '）';
    if (!pageCount) return problem + actual + '。请在首批用 pageCount 指定整稿总页数（1 至 100 页的整数）。';
    const totalHint = ['invalidPageCount', 'fixedPageCount', 'changedPageCount'].includes(reason)
        ? `请省略 pageCount 或填写整稿总页数 ${pageCount}。` : '';
    const limit = Math.min(MAX_BATCH_PAGES, pageCount - offset);
    return problem + actual + '。' + totalHint + `已登记 ${offset}/${pageCount} 页，下一 offset=${offset}。请从第 ${offset + 1} 页继续，`
        + (limit === 1 ? '本批只提交 1 页。' : `本批可提交 1 至 ${limit} 页。`);
}

module.exports = { MAX_BATCH_PAGES, fixedPageCount, preferPlanBatches, inspectBatchRange, safeBatchRange, batchRangeMessage, batchFailureSignature };
