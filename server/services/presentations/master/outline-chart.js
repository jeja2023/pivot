'use strict';

const { containsValue } = require('./citation-repair');
const { error } = require('./runtime');
const { assertionStatus, evidenceSentences } = require('./outline-evidence-context');

const types = new Set(['column', 'line', 'bar']);
const decimal = /^(?:0|[1-9]\d{0,9})(?:\.\d{1,4})?$/u;
const compact = value => String(value || '').normalize('NFKC').replace(/\s+/gu, '');
const sentenceText = value => compact(value).replace(/[。！？!?；;]+$/u, '');
const escapeXml = value => String(value).replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const bounded = (value, max) => typeof value === 'string' && value.length <= max && !/[\r\n\u0000-\u0008\u000b-\u001f]/u.test(value) ? value.trim() : '';
const cells = value => value.replace(/^\s*\||\|\s*$/gu, '').split(/[\t|｜,，]/u).map(compact);

function tableRowsFor(header, source, measure, unit) {
    if (!header) return null;
    const [category, metric, ...rest] = cells(header);
    if (!category || rest.length || metric !== compact(measure + '(' + unit + ')') || assertionStatus(header) !== 'actual') return null;
    const start = source.lines.findIndex(item => item.text === header);
    if (start < 0 || !actualLine(source.lines[start])) return null;
    const rows = [];
    let lineNumber = source.lines[start].line;
    for (const item of source.lines.slice(start + 1)) {
        if (item.line !== ++lineNumber) break;
        if (/^\s*\|?[-:\s]+\|[-:\s]+\|?\s*$/u.test(item.text)) continue;
        const [label, value, ...fields] = cells(item.text);
        if (!label || !decimal.test(value || '') || fields.length || !actualLine(item)) break;
        rows.push({ ...item, label, value });
    }
    return { headerLine: source.lines[start].line, rows };
}

const actualLine = item => (!item.contextStatus || item.contextStatus === 'actual') && assertionStatus(item.text) === 'actual';

function confirmedOutlineChart(chart, materials) {
    if (!chart || !types.has(chart.type) || !Array.isArray(chart.rows) || chart.rows.length < 2 || chart.rows.length > 6) return null;
    const measure = bounded(chart.measure, 24), unit = bounded(chart.unit, 12), source = materials.find(item => item.id === chart.sourceId);
    if (!source || !measure || !unit || /待核对|[<>]/u.test(measure + unit)) return null;
    const headerQuote = bounded(chart.headerQuote, 200);
    const table = tableRowsFor(headerQuote, source, measure, unit);
    if (chart.headerQuote && !table) return null;
    const categories = new Set();
    const rows = [];
    for (const row of chart.rows) {
        const label = bounded(row?.label, 16), value = bounded(String(row?.value ?? ''), 15), quote = bounded(row?.quote, 300);
        const normalized = sentenceText(quote);
        const line = quote && assertionStatus(quote) === 'actual' && (table
            ? table.rows.find(item => item.text === quote && item.label === compact(label) && item.value === value)
            : source.lines.find(item => (!item.contextStatus || item.contextStatus === 'actual')
                && item.text.includes(quote) && evidenceSentences(item.text).some(clause => sentenceText(clause) === normalized)));
        if (!label || !decimal.test(value) || !line || categories.has(compact(label))) return null;
        const position = normalized.indexOf(compact(label));
        const suffix = normalized.slice(position + compact(label).length);
        // 每个引文只绑定同一类别、指标、数值和单位，目标值不能充作实测结果。
        if (!table) {
            const entry = suffix.replace(/^[：:,，|]+/u, '');
            const prefix = normalized.slice(0, position);
            if (position < 0 || !/^(?:实际|实测|经核验|经确认|统计显示[:：]?)?$/u.test(prefix) || !entry.startsWith(compact(measure))) return null;
            const amount = entry.slice(compact(measure).length).replace(/^(?:为|[：:,，|=])+/u, '');
            if (!amount.startsWith(compact(value + unit)) || !containsValue(amount, value + unit)) return null;
        }
        categories.add(compact(label));
        rows.push({ label, value, quote, line: line.line });
    }
    return { type: chart.type, measure, unit, sourceId: source.id, sourceTitle: source.title, rows,
        ...(table ? { headerQuote, headerLine: table.headerLine } : {}) };
}

function outlineChartSvg(page, design, region) {
    const chart = page.chart;
    const { x, y, width, height } = region;
    if (height < 288) throw error('图表与正文无法在可读尺寸下同时放入本页，请精简要点或将图表单独成页。', 'PPT_MASTER_OUTLINE_CHART_CAPACITY', 422);
    const id = 'source-chart-' + page.page;
    const maxValue = Math.max(...chart.rows.map(row => Number(row.value))) || 1;
    const color = design.primary || design.accent;
    const chartLabel = chart.measure + '（' + chart.unit + '）';
    const labelText = (content, tx, ty) => '<text x="' + tx + '" y="' + ty + '" fill="' + design.text + '" font-size="20">' + escapeXml(content) + '</text>';
    const gap = Math.floor((width - 140) / chart.rows.length), chartTop = y + 78, base = y + height - 44;
    const h = base - chartTop;
    const points = chart.rows.map((row, index) => [x + 62 + index * gap, base - Math.round(Number(row.value) / maxValue * h)]);
    const line = chart.type === 'line' ? '<polyline points="' + points.map(pair => pair.join(',')).join(' ') + '" fill="none" stroke="' + color + '" stroke-width="3"/>' : '';
    const graph = chart.rows.map((row, index) => {
        const [px, py] = points[index];
        if (chart.type === 'bar') {
            const by = chartTop + Math.floor(index * h / chart.rows.length);
            const bw = Math.max(2, Math.round(Number(row.value) / maxValue * (width - 520)));
            return labelText(row.label, x + 24, by + 22)
                + '<rect x="' + (x + 342) + '" y="' + by + '" width="' + bw + '" height="16" fill="' + color + '"/>'
                + labelText(row.value, x + 352 + bw, by + 17);
        }
        const mark = chart.type === 'line'
            ? '<circle cx="' + px + '" cy="' + py + '" r="4" fill="' + color + '"/>'
            : '<rect x="' + px + '" y="' + py + '" width="' + Math.min(70, Math.floor(gap / 2)) + '" height="' + Math.max(2, base - py) + '" fill="' + color + '"/>';
        return mark + labelText(row.value, px, py - 12) + labelText(row.label, px, base + 30);
    }).join('');
    const payload = { x, y, width, height, name: id, type: chart.type, title: chartLabel, show_legend: false,
        categories: chart.rows.map(row => row.label), series: [{ name: chart.measure, values: chart.rows.map(row => Number(row.value)) }],
        data_labels: { show_value: true, position: chart.type === 'line' ? 'above' : 'outside_end', font_size: 20, color: design.text },
        ...(chart.type === 'line' ? { line_style: 'lineMarker' } : {}),
        style: { colors: [color], font_color: design.text, axis_color: design.text, grid_color: design.palette?.border || design.text, font_size: 20,
            chart_area_fill: design.bg, plot_area_fill: design.bg },
        axis_titles: { value: chart.unit } };
    return '<g id="' + id + '" data-pptx-bounds="' + [x, y, width, height].join(' ')
        + '" data-pptx-replace-with="chart" data-pptx-native-authority="json"><metadata type="application/json">'
        + escapeXml(JSON.stringify(payload)) + '</metadata>' + labelText(chartLabel, x + 24, y + 32) + line + graph + '</g>';
}

function chartVisibleText(chart) {
    return chart ? [chart.measure + '（' + chart.unit + '）', ...chart.rows.flatMap(row => [row.label, row.value])] : [];
}

module.exports = { confirmedOutlineChart, outlineChartSvg, chartVisibleText };
