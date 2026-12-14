'use strict';

function checklistLimits(state) {
    return state.engine?.expandedChecklist === 1 ? { perPage: 24, total: 480 } : { perPage: 8, total: 120 };
}

// 关键数据保持原下标，附加独立正文要点，供源稿、回读和按页修复共用。
function pageItems(page) {
    const values = page.values || [];
    if (!page.keyPoints?.length) return values;
    const seen = new Set(values.filter(value => !value.chart).map(value => value.text));
    const points = [...new Set(page.keyPoints)].filter(text => text !== page.title && !seen.has(text));
    return [...values, ...points.map(text => ({ text }))];
}

module.exports = { checklistLimits, pageItems };
