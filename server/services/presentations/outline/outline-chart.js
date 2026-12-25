'use strict';

const { containsValue } = require('./value-match');
const { assertionStatus, evidenceSentences } = require('./outline-evidence-context');

const types = new Set(['column', 'line', 'bar', 'area', 'pie', 'doughnut']);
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

function chartVisibleText(chart) {
    return chart ? [chart.measure + '（' + chart.unit + '）', ...chart.rows.flatMap(row => [row.label, row.value])] : [];
}

module.exports = { confirmedOutlineChart, chartVisibleText };
