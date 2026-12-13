'use strict';

const { parseDecimal, formatDecimal, decimalAdd, compareDecimals } = require('./data-analysis/bi/decimal');

const MAX_ROWS = 5000;
const definition = {
    name: 'data.monthly_summary',
    title: '地区月报汇总',
    description: '按地区核对当月同币种明细。每行需要 region 和 amount，可附 date、currency、id。小数和长金额用文本，编号重复或字段不符时停止。',
    inputSchema: {
        type: 'object', additionalProperties: false, required: ['rows', 'month', 'currency'],
        properties: {
            rows: { type: 'array', minItems: 1, maxItems: MAX_ROWS, items: { type: 'object' }, description: '已确认月份和币种的记录，每行填写 region、amount。' },
            month: { type: 'string', description: '报表月份，格式为 YYYY-MM。' },
            currency: { type: 'string', description: '统一币种代码，如 CNY。' },
            firstRows: { type: 'integer', minimum: 0, maximum: MAX_ROWS, description: '0 表示全部输入，正整数表示明确选取前几行。' }
        }
    }
};

function invalid(message) {
    throw Object.assign(new Error(message), { status: 422, code: 'MONTHLY_SUMMARY_INVALID', expose: true });
}

// Excel 数值仅能可靠保留约 15 位有效数字。过长的金额按原精度文本交付。
function amountCell(amount) {
    const text = formatDecimal(amount);
    const digits = text.replace(/[-.]/g, '').replace(/^0+/, '').replace(/0+$/, '');
    const value = Number(text);
    return digits.length <= 15 && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : text;
}

function monthlySummary({ rows, month, currency, firstRows = 0 }) {
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_ROWS) invalid('月报需提供 1 至 5000 条记录，超限请使用数据集报告。');
    validateMonthlyScope({ month, currency, firstRows, sourceRows: rows.length });
    const selected = firstRows ? rows.slice(0, firstRows) : rows;
    const accumulator = createMonthlySummary({ month, currency, firstRows, sourceRows: rows.length,
        hasId: selected.some(row => row && Object.hasOwn(row, 'id')),
        hasDate: selected.some(row => row && Object.hasOwn(row, 'date')),
        hasCurrency: selected.some(row => row && Object.hasOwn(row, 'currency')) });
    selected.forEach(accumulator.add);
    return accumulator.finish();
}

function validateMonthlyScope({ month, currency, firstRows = 0, sourceRows = null }) {
    if (typeof month !== 'string' || !/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/.test(month)) invalid('请按 YYYY-MM 填写有效月份。');
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) invalid('请确认三位大写币种代码。');
    if (!Number.isSafeInteger(firstRows) || firstRows < 0 || (sourceRows !== null && firstRows > sourceRows)) invalid('选取范围应为 0（全部）或不超过记录数的正整数。');
}

function createMonthlySummary({ month, currency, firstRows = 0, sourceRows, hasId, hasDate, hasCurrency }) {
    if (!Number.isSafeInteger(sourceRows) || sourceRows < 1) invalid('数据来源没有可核对的记录。');
    validateMonthlyScope({ month, currency, firstRows, sourceRows });
    const scope = firstRows ? `仅前 ${firstRows} 条（原始 ${sourceRows} 条）` : `全部 ${sourceRows} 条输入`;
    const groups = new Map(), seen = new Set();
    const zero = parseDecimal(0);
    let total = zero, includedRows = 0;
    function add(row) {
        const label = `第 ${includedRows + 1} 行`;
        const region = typeof row?.region === 'string' ? row.region.trim() : '';
        if (!region || region.length > 120) invalid(`${label}地区为空或过长，请核对 region。`);
        if (hasCurrency && row.currency !== currency) invalid(`${label}币种缺失或不一致，请按币种分别汇总。`);
        if (hasDate && (typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !row.date.startsWith(month + '-')
            || !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date)) invalid(`${label}日期缺失、无效或不在指定月份内。`);
        if (hasId) {
            const id = typeof row.id === 'string' || Number.isSafeInteger(row.id) ? String(row.id).trim() : '';
            if (!id || seen.has(id)) invalid(`${label}业务编号为空或重复，请核对 id。`);
            seen.add(id);
        }
        let amount;
        try { amount = parseDecimal(row.amount, { allowThousands: true }); }
        catch { invalid(`${label}金额无效，请将小数和长金额作为十进制文本填写。`); }
        if (!amount || amount.scale > 12) invalid(`${label}金额为空或超过 12 位小数，请核对 amount。`);
        const group = groups.get(region) || { count: 0, sum: zero };
        group.count++;
        group.sum = decimalAdd(group.sum, amount);
        total = decimalAdd(total, amount);
        groups.set(region, group);
        includedRows++;
        if (groups.size > MAX_ROWS) invalid('月报分组超过 5000 个，请缩小本次范围。');
    }
    function finish() {
        let check = zero, count = 0;
        const results = Array.from(groups, ([region, group]) => {
            count += group.count;
            check = decimalAdd(check, group.sum);
            return { region, sum: amountCell(group.sum), count: group.count, month, currency, scope };
        });
        if (count !== (firstRows || sourceRows) || compareDecimals(check, total)) invalid('分组、来源行数和合计未能核对，请检查输入记录。');
        const summary = `${month} 地区月报（${currency}）\n范围为${scope}，共 ${groups.size} 个地区，合计 ${formatDecimal(total)} ${currency}。`;
        return {
            type: 'monthly_summary', summary, total: amountCell(total), rows: results, limitApplied: false,
            coverage: { month, currency, firstRows, sourceRows, includedRows: count,
                excludedRows: sourceRows - count, reason: firstRows ? 'selected_prefix' : 'all_input',
                groupCount: groups.size, returnedGroups: results.length, checkedIds: hasId, checkedDates: hasDate, checkedCurrencies: hasCurrency }
        };
    }
    return { add, finish };
}

module.exports = { definition, monthlySummary, createMonthlySummary, validateMonthlyScope };
