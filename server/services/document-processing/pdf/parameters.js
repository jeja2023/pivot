'use strict';

function invalid(message, code = 'INVALID_PDF_OPTIONS') {
    return Object.assign(new Error(message), { status: 400, code });
}

function numberIn(value, label, min, max, integer = false) {
    const numeric = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (!Number.isFinite(numeric) || numeric < min || numeric > max || (integer && !Number.isInteger(numeric))) {
        throw invalid(`${label}应为 ${min} 至 ${max} 的${integer ? '整数' : '数值'}，请核对后重试。`);
    }
    return numeric;
}

function pageExpression(value) {
    if (value == null) return '';
    const text = String(value);
    if (text.length > 12000) throw invalid('页码清单过长，请使用区间或分批提交。', 'INVALID_PAGE_RANGE');
    return text;
}

function list(value, label, limit) {
    if (value == null || value === '') return [];
    let parsed = value;
    if (typeof value === 'string' && value.length <= 200000) {
        try { parsed = JSON.parse(value); } catch { throw invalid(`${label}不是有效 JSON，请检查后重试。`); }
    }
    if (!Array.isArray(parsed) || parsed.length > limit) throw invalid(`${label}应为数组，且不能超过 ${limit} 项。`);
    return parsed;
}

function regions(value, annotation = false) {
    const label = annotation ? '批注' : '脱敏区域';
    return list(value, label, 100).map((item, index) => {
        const prefix = `第 ${index + 1} 个${label}`;
        const page = numberIn(item?.page, prefix + '页码', 1, 300, true);
        const x = numberIn(item.x, prefix + '横坐标', 0, 1);
        const y = numberIn(item.y, prefix + '纵坐标', 0, 1);
        const width = numberIn(item.width, prefix + '宽度', 0, 1);
        const height = numberIn(item.height, prefix + '高度', 0, 1);
        if (!width || !height || x >= 1 || y >= 1 || x + width > 1 || y + height > 1) {
            throw invalid(`${prefix}必须有正面积且完全位于页面内，请核对位置和大小。`, 'INVALID_PAGE_REGION');
        }
        if (!annotation) return { page, x, y, width, height, label: String(item.label || '').slice(0, 80) };
        const type = String(item.type || 'highlight').toLowerCase();
        if (!['highlight', 'note'].includes(type)) throw invalid(`${prefix}类型不受支持，请选择高亮或便笺。`);
        return { page, x, y, width, height, type, content: String(item.content || '').slice(0, 2000) };
    });
}

function normalizePagePlan(value) {
    return list(value, '页面编排', 300).map((item, index) => {
        const prefix = `编排第 ${index + 1} 项`;
        if (!item || (item.blank != null && typeof item.blank !== 'boolean')) throw invalid(`${prefix}的空白页标记无效。`);
        const blank = item.blank === true;
        const sourcePage = numberIn(item.sourcePage ?? 0, prefix + '源页码', blank ? 0 : 1, blank ? 0 : 300, true);
        const rotation = numberIn(item.rotation ?? 0, prefix + '旋转角度', 0, 270, true);
        if (rotation % 90) throw invalid(`${prefix}的旋转角度必须是 90 的倍数。`);
        const width = numberIn(item.width ?? 0, prefix + '宽度', 0, 2000);
        const height = numberIn(item.height ?? 0, prefix + '高度', 0, 2000);
        if (Boolean(width) !== Boolean(height)) throw invalid(`${prefix}请同时指定宽度和高度。`);
        return { sourcePage, rotation, blank, width, height };
    });
}

module.exports = { numberIn, pageExpression, regions, normalizePagePlan };
