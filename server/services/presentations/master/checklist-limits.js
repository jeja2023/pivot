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

// 先汇总各页正文问题，再请求一次局部修正，避免第一个错误占用整批的重试机会。
function inspectBodies(pages, offset) {
    const issues = [];
    const points = pages.map((page, i) => {
        const raw = page?.keyPoints !== undefined ? page.keyPoints : (Array.isArray(page?.points) ? page.points : []);
        const number = offset + i + 1;
        const fail = (reason, item, length) => issues.push({ page: number, reason, item, length });
        if (!Array.isArray(raw)) return fail('array');
        const unique = new Set();
        for (const [index, point] of raw.entries()) {
            if (typeof point !== 'string') return fail('type', index + 1);
            const line = point.trim().normalize('NFC');
            if (!line) continue;
            if (line.length > 120) return fail('length', index + 1, line.length);
            if (/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(line)) return fail('line', index + 1);
            unique.add(line);
            if (unique.size > 6) return fail('count');
        }
        return unique;
    });
    return { issues, points };
}

function bodyIssueMessage({ page, reason, item, length }) {
    const label = `第 ${page} 页` + (item ? `第 ${item} 条正文要点` : '');
    return label + ({
        array: '应填写正文要点数组。', count: '最多填写六条正文要点。', type: '必须是单行文字。',
        line: '含换行或无效字符，请改成单行文字。', length: `共 ${length} 字，请缩短到 120 字以内。`
    })[reason];
}

module.exports = { checklistLimits, pageItems, inspectBodies, bodyIssueMessage };
