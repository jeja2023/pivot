'use strict';

const { normalizeRegulationDateValue, queryWithStatementTimeout } = require('./shared');
const { articleLabels, searchRegulationArticles, searchRegulationArticlesHybrid, regulationHybridSearchBudget } = require('./search');

function invalid(message) {
    throw Object.assign(new Error(message), { statusCode: 400 });
}

function searchOptions(input, admin) {
    const text = (value, max) => {
        if (value == null) return '';
        if (typeof value !== 'string' || value.trim().length > max) invalid(`检索条件应为不超过 ${max} 个字符的文本。`);
        return value.trim();
    };
    const date = text(input.effectiveAt || input.effective_at, 10);
    const effectiveAt = normalizeRegulationDateValue(date);
    if (date && date !== effectiveAt) invalid('请填写正确的适用日期。');
    const effectStatus = text(input.effectStatus, 16) || (input.effectiveOnly === 'false' || input.effective_only === 'false' ? 'all' : 'effective');
    if (!['effective', 'expired', 'repealed', 'unverified', 'pending', 'all'].includes(effectStatus)) invalid('请选择正确的效力状态。');
    const status = text(input.status, 16);
    if (!['', 'active', 'archived'].includes(status)) invalid('请选择正确的管理状态。');
    if (!admin && status === 'archived') invalid('当前账号不能检索已归档法规。');
    const article = text(input.article, 80);
    articleLabels(article);
    return {
        query: text(input.query || input.q, 500), title: text(input.title, 120), article,
        fullText: text(input.fullText, 500), category: text(input.category, 120),
        issuingBody: text(input.issuingBody || input.issuing_body, 120), jurisdiction: text(input.jurisdiction, 120),
        includeArchived: admin && (status === 'archived' || String(input.includeArchived) === 'true'),
        status, effectiveAt, effectStatus, effectiveOnly: effectStatus === 'effective'
    };
}

async function searchPage(input, admin, hybrid) {
    const options = searchOptions(input, admin);
    const limit = Math.min(100, Math.max(1, Number.parseInt(input.limit, 10) || 20));
    const offset = Number(input.offset || 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483647) invalid('检索页码不正确。');
    options.documentId = input.documentId || input.document_id;
    const diagnostics = {};
    // 混合排序仅对有界的候选池有效。关键词和纯筛选按稳定排序在数据库中分页。
    if (hybrid && options.query) {
        const list = await searchRegulationArticlesHybrid({ ...options, limit: 300, diagnostics });
        return { matches: list.slice(offset, offset + limit), limit, offset, hasMore: list.length > offset + limit,
            rankedWindow: true, candidateCount: list.length, fallback: diagnostics.fallback || '' };
    }
    const rows = await searchRegulationArticles({ ...options, limit: limit + 1, offset, candidateMode: true,
        queryFn: queryWithStatementTimeout, statementTimeoutMs: regulationHybridSearchBudget().lexicalTimeoutMs });
    return { matches: rows.slice(0, limit), limit, offset, hasMore: rows.length > limit };
}

module.exports = { searchOptions, searchPage };
