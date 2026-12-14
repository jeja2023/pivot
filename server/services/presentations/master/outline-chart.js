'use strict';

const { containsValue } = require('./citation-repair');
const { error } = require('./runtime');
const { assertionStatus, evidenceSentences } = require('./outline-evidence-context');

const types = new Set(['column', 'line', 'bar']);
const decimal = /^-?(?:0|[1-9]\d{0,9})(?:\.\d{1,4})?$/u;
const commaDecimal = /^-?(?:\d{1,3}(?:,\d{3})+)(?:\.\d{1,4})?$/u;
const normalizeDecimal = raw => {
    const cleaned = compact(raw).replace(/^−/u, '-');
    if (decimal.test(cleaned)) return cleaned;
    if (commaDecimal.test(cleaned)) {
        const plain = cleaned.replace(/,/gu, '');
        return decimal.test(plain) ? plain : '';
    }
    return '';
};
const compact = value => String(value || '').normalize('NFKC').replace(/\s+/gu, '');
const sentenceText = value => compact(value).replace(/^(?:[-*•·]|(?:\d+[.、)）]))+/u, '').replace(/[。！？!?；;]+$/u, '');
const escapeXml = value => String(value).replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const bounded = (value, max) => typeof value === 'string' && value.length <= max && !/[\r\n\u0000-\u0008\u000b-\u001f]/u.test(value) ? value.trim() : '';
const cells = value => value.replace(/^\s*\||\|\s*$/gu, '').split(/[\t|｜]/u).map(compact);
const legacyCells = value => value.replace(/^\s*\||\|\s*$/gu, '').split(/[\t|｜,，]/u).map(compact);

function tableRowsFor(header, source, measure, unit) {
    if (!header) return null;
    const expectedMetric = compact(measure + '(' + unit + ')');
    const expectedAlt = compact(measure + '（' + unit + '）');
    const cols = /[\t|｜]/u.test(header) ? cells(header) : legacyCells(header);
    const metricIndex = cols.findIndex((col, idx) => idx >= 1 && (col === expectedMetric || col === expectedAlt));
    if (!cols[0] || metricIndex < 1 || assertionStatus(header) !== 'actual') return null;
    const start = source.lines.findIndex(item => item.text === header);
    if (start < 0 || !actualLine(source.lines[start])) return null;
    const rows = [];
    let lineNumber = source.lines[start].line;
    for (const item of source.lines.slice(start + 1)) {
        if (item.line !== ++lineNumber) break;
        if (/^\s*\|?[-:\s]+\|[-:\s|]+\|?\s*$/u.test(item.text)) continue;
        const fields = /[\t|｜]/u.test(item.text) ? cells(item.text) : legacyCells(item.text);
        const label = fields[0];
        const normalizedVal = normalizeDecimal(fields[metricIndex] || '');
        if (!label || !normalizedVal || fields.length !== cols.length || !actualLine(item)) break;
        rows.push({ ...item, label, value: normalizedVal });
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
        const label = bounded(row?.label, 16), rawVal = bounded(String(row?.value ?? ''), 15), quote = bounded(row?.quote, 300);
        const value = normalizeDecimal(rawVal);
        const normalized = sentenceText(quote);
        const line = quote && assertionStatus(quote) === 'actual' && (table
            ? table.rows.find(item => item.text === quote && item.label === compact(label) && item.value === value)
            : source.lines.find(item => (!item.contextStatus || item.contextStatus === 'actual')
                && item.text.includes(quote) && evidenceSentences(item.text).some(sentence =>
                    assertionStatus(sentence) === 'actual'
                    && (sentenceText(sentence) === normalized
                        || sentence.split(/[，,]/u).some(part => sentenceText(part) === normalized)))));
        if (!label || !value || !line || categories.has(compact(label))) return null;
        const position = normalized.indexOf(compact(label));
        const suffix = normalized.slice(position + compact(label).length);
        // 每个引文只绑定同一类别、指标、数值和单位，目标值不能充作实测结果。
        if (!table) {
            const entry = suffix.replace(/^[：:,，|]+/u, '');
            const prefix = normalized.slice(0, position);
            const neutralJoiner = /^(?:[：:,，|]|的|实现|完成|累计|共有|达到|达|共|约|记录|统计|部署|交付|产出|新增|为)*$/u;
            const measurePos = entry.indexOf(compact(measure));
            if (position < 0 || !/^(?:实际|实测|经核验|经确认|统计显示[:：]?)?$/u.test(prefix)
                || measurePos < 0 || !neutralJoiner.test(entry.slice(0, measurePos))) return null;
            const amount = entry.slice(measurePos + compact(measure).length)
                .replace(/^(?:达到|增长至|提升至|降至|保持在|突破|累计|达|为|约|共|[：:,，|=])+/u, '');
            const compactAmount = amount.replace(/(\d),(?=\d{3}(?:\D|$))/gu, '$1').replace(/^−/u, '-');
            if (!compactAmount.startsWith(compact(value + unit)) || !containsValue(compactAmount, value + unit)) return null;
        }
        categories.add(compact(label));
        rows.push({ label, value, quote, line: line.line });
    }
    return { type: chart.type, measure, unit, sourceId: source.id, sourceTitle: source.title, rows,
        ...(table ? { headerQuote, headerLine: table.headerLine } : {}) };
}

function wrapAxisLabel(content, maxWidthPx, fontSize = 18) {
    const text = String(content || '').trim();
    const chars = Array.from(text);
    const maxChars = Math.max(2, Math.floor(maxWidthPx / (fontSize * 1.05)));
    if (chars.length <= maxChars) return [text];
    const cut = Math.min(maxChars, Math.ceil(chars.length / 2));
    return [chars.slice(0, cut).join(''), chars.slice(cut).join('')];
}

function outlineChartSvg(page, design, region) {
    const chart = page.chart;
    const { x, y, width, height } = region;
    if (height < 288) throw error('图表与正文无法在可读尺寸下同时放入本页，请精简要点或将图表单独成页。', 'PPT_MASTER_OUTLINE_CHART_CAPACITY', 422);
    const id = 'source-chart-' + page.page;
    const numbers = chart.rows.map(row => Number(row.value));
    const minimum = Math.min(0, ...numbers), maximum = Math.max(0, ...numbers);
    // 用包含零点的同一值域绘图，零值不伪造柱高。全零时只保留基线和标签。
    const fraction = value => (value - minimum) / (maximum - minimum || 1);
    const color = design.primary || design.accent;
    const surfaceFill = design.palette?.surface || design.bg;
    const borderStroke = design.palette?.border || design.accent;
    const chartLabel = chart.measure + '（' + chart.unit + '）';
    const labelText = (content, tx, ty, size = 18, anchor = 'start') =>
        '<text x="' + tx + '" y="' + ty + '" fill="' + design.text + '" font-size="' + size + '"'
        + (anchor === 'start' ? '' : ' text-anchor="' + anchor + '"') + '>' + escapeXml(content) + '</text>';
    const wrappedAxisText = (content, cx, ty, maxWidthPx, size = 18) => {
        const parts = wrapAxisLabel(content, maxWidthPx, size);
        if (parts.length === 1) return labelText(parts[0], cx, ty, size, 'middle');
        return '<text x="' + cx + '" y="' + ty + '" fill="' + design.text + '" font-size="' + size + '" text-anchor="middle">'
            + parts.map((line, idx) => '<tspan x="' + cx + '" dy="' + (idx ? Math.ceil(size * 1.2) : 0) + '">' + escapeXml(line) + '</tspan>').join('')
            + '</text>';
    };
    const chartTop = y + 74;
    const base = y + height - 56;
    const h = Math.max(96, base - chartTop);
    const count = chart.rows.length;
    const innerLeft = x + 48;
    const innerWidth = Math.max(220, width - 96);
    const slotW = Math.floor(innerWidth / count);
    const barW = Math.min(64, Math.max(24, Math.floor(slotW * 0.46)));
    const plotBottom = base - (minimum < 0 ? 30 : 0);
    const plotHeight = plotBottom - chartTop - 24;
    const ordinate = value => plotBottom - Math.round(fraction(value) * plotHeight);
    const zeroY = ordinate(0);
    const points = chart.rows.map((row, index) => {
        const cx = innerLeft + Math.floor(slotW * index + slotW / 2);
        const py = ordinate(Number(row.value));
        return [cx, py];
    });
    const line = chart.type === 'line' ? '<polyline points="' + points.map(pair => pair.join(',')).join(' ') + '" fill="none" stroke="' + color + '" stroke-width="3"/>' : '';
    const maxLabelLen = Math.max(...chart.rows.map(row => Array.from(row.label).length), 2);
    const barLeft = x + 24 + Math.max(100, maxLabelLen * 19 + 14);
    const valueWidth = Math.max(...chart.rows.map(row => String(row.value).length)) * 11 + 20;
    const barTrackW = x + width - 24 - valueWidth - barLeft;
    const abscissa = value => barLeft + Math.round(fraction(value) * barTrackW);
    const zeroX = abscissa(0);
    const graph = chart.rows.map((row, index) => {
        const [cx, py] = points[index];
        if (chart.type === 'bar') {
            const by = chartTop + Math.floor(index * h / count);
            const end = abscissa(numbers[index]);
            return labelText(row.label, x + 24, by + 20, 18)
                + (end === zeroX ? '' : '<rect x="' + Math.min(zeroX, end) + '" y="' + (by + 4) + '" width="' + Math.abs(end - zeroX) + '" height="18" rx="4" fill="' + color + '"/>')
                + labelText(row.value, x + width - 24, by + 20, 18, 'end');
        }
        const mark = chart.type === 'line'
            ? '<circle cx="' + cx + '" cy="' + py + '" r="5" fill="' + color + '"/>'
            : py === zeroY ? '' : '<rect x="' + Math.round(cx - barW / 2) + '" y="' + Math.min(py, zeroY) + '" width="' + barW + '" height="' + Math.abs(zeroY - py) + '" rx="4" fill="' + color + '"/>';
        return mark + labelText(row.value, cx, py + (numbers[index] < 0 ? 24 : -10), 18, 'middle')
            + wrappedAxisText(row.label, cx, base + 24, Math.max(48, slotW - 10), 18);
    }).join('');
    const cardFrame = '<rect id="' + id + '-frame" x="' + x + '" y="' + y + '" width="' + width + '" height="' + height + '" rx="12" fill="' + surfaceFill + '" stroke="' + borderStroke + '" stroke-width="1"/>';
    const axisLine = chart.type === 'bar'
        ? '<line x1="' + zeroX + '" y1="' + chartTop + '" x2="' + zeroX + '" y2="' + base + '" stroke="' + borderStroke + '" stroke-width="1"/>'
        : '<line x1="' + innerLeft + '" y1="' + zeroY + '" x2="' + (innerLeft + innerWidth) + '" y2="' + zeroY + '" stroke="' + borderStroke + '" stroke-width="1"/>';
    const payload = { x, y, width, height, name: id, type: chart.type, title: chartLabel, show_legend: false,
        categories: chart.rows.map(row => row.label), series: [{ name: chart.measure, values: numbers }],
        data_labels: { show_value: true, position: chart.type === 'line' ? 'above' : 'outside_end', font_size: 18, color: design.text },
        ...(chart.type === 'line' ? { line_style: 'lineMarker' } : {}),
        style: { colors: [color], font_color: design.text, axis_color: design.text, grid_color: borderStroke, font_size: 18,
            chart_area_fill: surfaceFill, plot_area_fill: surfaceFill },
        axis_titles: { value: chart.unit } };
    return '<g id="' + id + '" data-pptx-bounds="' + [x, y, width, height].join(' ')
        + '" data-pptx-replace-with="chart" data-pptx-native-authority="json"><metadata type="application/json">'
        + escapeXml(JSON.stringify(payload)) + '</metadata>' + cardFrame + axisLine + labelText(chartLabel, x + 24, y + 34, 20) + line + graph + '</g>';
}

function chartVisibleText(chart) {
    return chart ? [chart.measure + '（' + chart.unit + '）', ...chart.rows.flatMap(row => [row.label, row.value])] : [];
}

module.exports = { confirmedOutlineChart, outlineChartSvg, chartVisibleText };
