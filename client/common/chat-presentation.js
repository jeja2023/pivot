/* 对话文稿只接受声明式文本与受校验数据，前后端共用同一个字段白名单。 */
(function (scope) {
    'use strict';

    const ALLOWED_TEMPLATES = Object.freeze([
        'executive-clean', 'institutional-report', 'learning-studio',
        'consulting-slate', 'dark-tech', 'swiss-editorial',
        'data-journalism', 'emerald-esg', 'warm-narrative', 'cobalt-pitch'
    ]);
    const ALLOWED_LAYOUTS = Object.freeze([
        'cover', 'content', 'title-content', 'section', 'two-column', 'summary',
        'three-card', 'comparison', 'risk-actions', 'executive-summary',
        'agenda', 'timeline', 'process', 'roadmap', 'quote',
        'key-metrics', 'table', 'chart'
    ]);
    const TWO_COL_LAYOUTS = Object.freeze(['two-column', 'comparison', 'risk-actions', 'executive-summary']);
    const CHART_TYPES = Object.freeze(['bar', 'column', 'line', 'area', 'pie']);

    function text(value, max, label, required = true) {
        if (typeof value !== 'string' || (required && !value.trim()) || value.length > max) {
            throw new Error(label + '无效，请检查内容或拆分过长的页面。');
        }
        return value.trim();
    }

    function fields(value, allowed) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
            throw new Error('文稿包含不支持的字段，请重新生成逐页内容。');
        }
    }

    function parsePoints(list, label) {
        if (!Array.isArray(list) || list.length > 8) {
            throw new Error(label + '要点数量无效，请检查后重试。');
        }
        return list.map(point => text(point, 280, label + '要点'));
    }

    function parseMetrics(raw, label) {
        if (!Array.isArray(raw) || !raw.length || raw.length > 4) {
            throw new Error(label + '关键指标需提供 1 至 4 项。');
        }
        return raw.map(item => {
            fields(item, ['value', 'label']);
            return { value: text(item.value, 24, label + '指标数值'), label: text(item.label, 160, label + '指标说明') };
        });
    }

    function parseTable(raw, label) {
        fields(raw, ['columns', 'rows']);
        if (!Array.isArray(raw.columns) || !raw.columns.length || raw.columns.length > 6
            || !Array.isArray(raw.rows) || !raw.rows.length || raw.rows.length > 8) {
            throw new Error(label + '表格需提供 1 至 6 列、1 至 8 行数据。');
        }
        const columns = raw.columns.map(col => text(col, 40, label + '表头'));
        const rows = raw.rows.map(row => {
            if (!Array.isArray(row) || row.length !== columns.length) {
                throw new Error(label + '表格行列数不匹配。');
            }
            return row.map(cell => text(typeof cell === 'number' ? String(cell) : cell, 100, label + '单元格', false));
        });
        return { columns, rows };
    }

    function parseChart(raw, label) {
        fields(raw, ['type', 'columns', 'rows']);
        const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
        if (!CHART_TYPES.includes(rawType)) {
            throw new Error(label + '图表类型不支持。');
        }
        const type = rawType === 'column' ? 'bar' : rawType;
        if (!Array.isArray(raw.columns) || raw.columns.length < 2 || raw.columns.length > 6
            || !Array.isArray(raw.rows) || !raw.rows.length || raw.rows.length > 12) {
            throw new Error(label + '图表需提供至少两列及 1 至 12 行真实数值。');
        }
        const columns = raw.columns.map(col => text(col, 40, label + '图表字段'));
        const rows = raw.rows.map(row => {
            if (!Array.isArray(row) || row.length !== columns.length) {
                throw new Error(label + '图表行字段数不匹配。');
            }
            const category = text(String(row[0] ?? ''), 48, label + '图表分类');
            const values = row.slice(1).map(cell => {
                if (typeof cell !== 'number' && (typeof cell !== 'string' || !cell.trim())) {
                    throw new Error(label + '图表数值无效。');
                }
                const num = Number(typeof cell === 'string' ? cell.replace(/,/g, '') : cell);
                if (!Number.isFinite(num)) throw new Error(label + '图表数值必须为有限数字。');
                return num;
            });
            return [category, ...values];
        });
        return { type, columns, rows };
    }

    function parse(source) {
        if (typeof source !== 'string' || source.length > 160000) throw new Error('文稿过长，请拆分后重试。');
        let data;
        try { data = JSON.parse(source); } catch (_) { throw new Error('文稿数据不完整，请重新生成。'); }
        fields(data, ['title', 'slides', 'templateId']);
        const title = text(data.title, 160, '文稿标题');
        let templateId;
        if (data.templateId !== undefined) {
            const cleaned = text(data.templateId, 64, '模板标识');
            if (!ALLOWED_TEMPLATES.includes(cleaned)) throw new Error('模板标识不支持，请从内置十套模板中选择。');
            templateId = cleaned;
        }
        if (!Array.isArray(data.slides) || !data.slides.length || data.slides.length > 40) throw new Error('文稿需要包含 1 至 40 页。');
        const slides = data.slides.map((slide, i) => {
            fields(slide, ['layout', 'title', 'points', 'left', 'right', 'metrics', 'table', 'chart', 'speakerNotes']);
            const layout = slide.layout ?? (i === 0 ? 'cover' : 'content');
            const label = '第 ' + (i + 1) + ' 页';
            if (!ALLOWED_LAYOUTS.includes(layout)) {
                throw new Error(label + '版式或要点无效，请重新生成。');
            }
            const points = slide.points === undefined ? [] : parsePoints(slide.points, label);
            const left = slide.left === undefined ? undefined : parsePoints(slide.left, label + '左侧');
            const right = slide.right === undefined ? undefined : parsePoints(slide.right, label + '右侧');
            const metrics = slide.metrics === undefined ? undefined : parseMetrics(slide.metrics, label);
            const table = slide.table === undefined ? undefined : parseTable(slide.table, label);
            const chart = slide.chart === undefined ? undefined : parseChart(slide.chart, label);

            if (layout === 'key-metrics' && !metrics) throw new Error(label + '关键指标页缺少 metrics 数据。');
            if (layout === 'table' && !table) throw new Error(label + '表格页缺少 table 数据。');
            if (layout === 'chart' && !chart) throw new Error(label + '图表页缺少 chart 数据。');
            const hasTwoCol = TWO_COL_LAYOUTS.includes(layout) && ((left && left.length) || (right && right.length));
            if (!['cover', 'section', 'quote', 'key-metrics', 'table', 'chart'].includes(layout) && !points.length && !hasTwoCol) {
                throw new Error(label + '版式或要点无效，请重新生成。');
            }
            return {
                title: text(slide.title, 90, label + '标题'),
                layout,
                points,
                ...(left ? { left } : {}),
                ...(right ? { right } : {}),
                ...(metrics ? { metrics } : {}),
                ...(table ? { table } : {}),
                ...(chart ? { chart } : {}),
                speakerNotes: text(slide.speakerNotes ?? '', 4000, label + '讲稿', false)
            };
        });
        return { title, slides, ...(templateId ? { templateId } : {}) };
    }
    if (typeof module === 'object' && module.exports) module.exports = { parse, ALLOWED_TEMPLATES, ALLOWED_LAYOUTS };
    else scope.Pivot.exposeModule('chat.presentationData', { parse, ALLOWED_TEMPLATES, ALLOWED_LAYOUTS });
})(globalThis);
