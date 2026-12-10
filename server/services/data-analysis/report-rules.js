'use strict';

const { withDatasetColumns } = require('./row-source');
const { sqlIdent, serializeDataset } = require('./shared');
const { parseDecimal, formatDecimal, decimalFromRatio } = require('./bi/decimal');
const { decimalProjection } = require('./bi/sql-expressions');

const EVIDENCE_LIMIT = 100;

function invalid(message, code = 'ANALYSIS_REPORT_INPUT_INVALID') {
    return Object.assign(new Error(message), { code, status: 422, expose: true });
}

function calendarDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function resolveReportWindow(input, executionTime = new Date()) {
    const { previousStart, start, end, periodMode } = input;
    if (!periodMode || periodMode === 'fixed') {
        if (![previousStart, start, end].every(calendarDate) || !(previousStart < start && start < end)) {
            throw invalid('请填写连续两个统计窗口的起止日期，起始日包含在内，结束日不包含。');
        }
        return { previousStart, start, end };
    }
    if (previousStart || start || end || !['previous_week', 'previous_month'].includes(periodMode)) {
        throw invalid('请选择固定日期或上一完整周／月。使用滚动统计时请清空固定起止日期。');
    }
    const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(executionTime);
    const today = new Date(`${localDate}T00:00:00Z`);
    const iso = date => date.toISOString().slice(0, 10);
    if (periodMode === 'previous_month') {
        const head = offset => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1));
        return { previousStart: iso(head(-2)), start: iso(head(-1)), end: iso(head(0)) };
    }
    const monday = today.getTime() - ((today.getUTCDay() + 6) % 7) * 86400000;
    const week = offset => iso(new Date(monday + offset * 7 * 86400000));
    return { previousStart: week(-2), start: week(-1), end: week(0) };
}

function percentChange(current, previous, threshold, hasData) {
    if (!hasData || previous.coefficient === 0n) return { value: null, flagged: false };
    const delta = current.coefficient - previous.coefficient;
    const base = previous.coefficient < 0n ? -previous.coefficient : previous.coefficient;
    const magnitude = delta < 0n ? -delta : delta;
    const limit = 100n * 10n ** BigInt(threshold.scale);
    return { value: formatDecimal(decimalFromRatio(delta * 100n, base, 2)), flagged: magnitude * limit > threshold.coefficient * base };
}

async function analyzeDatasetReport(user, input, executionTime) {
    const { datasetId, dateField, amountField, keyFields, highAmount, variationPercent, currency } = input;
    const { previousStart, start, end } = resolveReportWindow(input, executionTime);
    if (!/^[A-Z]{3}$/.test(currency || '')) throw invalid('请确认整张表的金额币种，填写三位大写币种代码。');
    if (!Array.isArray(keyFields) || !keyFields.length || keyFields.length > 4
        || new Set([dateField, amountField, ...keyFields]).size !== keyFields.length + 2) {
        throw invalid('请选择不同的日期列、金额列和一至四个用于识别重复记录的键列。');
    }
    const high = parseDecimal(highAmount), variation = parseDecimal(variationPercent);
    if (!high || high.scale > 12 || high.coefficient <= 0n || !variation || variation.scale > 8 || variation.coefficient < 0n) {
        throw invalid('高额阈值须大于零，波动阈值须为非负百分数。金额最多 12 位小数，波动阈值最多 8 位小数。');
    }
    const keys = [dateField, amountField, ...keyFields];
    return withDatasetColumns(user, datasetId, keys, async ({ dataset, columns, connection }) => {
        const summary = serializeDataset(dataset);
        if (summary.truncated || summary.scopeUnknown || Number(summary.sourceColumnCount) > Number(summary.columnCount)
            || Number(summary.sourceRowCount) > Number(summary.rowCount)) {
            throw invalid('当前数据集只覆盖部分数据或覆盖范围未知，请完整导入后再生成报告。', 'ANALYSIS_REPORT_SOURCE_INCOMPLETE');
        }
        if (columns.length !== keys.length || new Set(columns.map(column => column.key)).size !== keys.length) {
            throw invalid('日期、金额及重复键必须对应不同的数据集列。');
        }
        const [date, amount, ...records] = columns.map(column => `TRIM(CAST(${sqlIdent(column.key)} AS VARCHAR))`);
        const missingKey = records.map(field => `COALESCE(${field}, '') = ''`).join(' OR ');
        const numeric = decimalProjection('raw_amount', { precision: 38, scale: 12, allowThousands: true }).sql;
        const sourceFields = records.map((field, index) => `${field} AS key_${index}`);
        const partition = records.map((_, index) => `key_${index}`).join(',');
        await connection.run(`CREATE TEMP TABLE report_rows AS
            WITH parsed AS (SELECT source_row, CASE WHEN regexp_full_match(${date}, '[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?)?')
                THEN CAST(TRY_CAST(${date} AS TIMESTAMP) AS DATE) END AS report_date,
                ${amount} AS raw_amount, ${sourceFields.join(',')}, (${missingKey}) AS missing_key FROM source),
            scoped AS (SELECT *, CASE WHEN report_date >= CAST($2 AS DATE) AND report_date < CAST($3 AS DATE) THEN 'current'
                WHEN report_date >= CAST($1 AS DATE) AND report_date < CAST($2 AS DATE) THEN 'previous'
                WHEN report_date IS NULL THEN 'unknown' ELSE 'outside' END AS period,
                CASE WHEN length(split_part(raw_amount, '.', 2)) <= 12 THEN ${numeric} END AS amount FROM parsed),
            ranked AS (SELECT *, count(*) OVER (PARTITION BY period, ${partition}) AS key_count FROM scoped)
            SELECT source_row, period, amount, missing_key, NOT missing_key AND key_count > 1 AS duplicate,
                COALESCE(raw_amount, '') = '' AS missing_amount, COALESCE(raw_amount, '') <> '' AND amount IS NULL AS invalid_amount,
                amount >= CAST($4 AS DECIMAL(38,12)) AS high FROM ranked`, [previousStart, start, end, formatDecimal(high)]);
        const aggregates = (await connection.runAndReadAll(`SELECT period, CAST(count(*) AS VARCHAR) AS rows,
            CAST(count(*) FILTER (WHERE NOT missing_key AND NOT duplicate AND amount IS NOT NULL) AS VARCHAR) AS included,
            CAST(sum(amount) FILTER (WHERE NOT missing_key AND NOT duplicate) AS VARCHAR) AS amount,
            CAST(count(*) FILTER (WHERE missing_key) AS VARCHAR) AS missing_key,
            CAST(count(*) FILTER (WHERE duplicate) AS VARCHAR) AS duplicate,
            CAST(count(*) FILTER (WHERE missing_amount) AS VARCHAR) AS missing_amount,
            CAST(count(*) FILTER (WHERE invalid_amount) AS VARCHAR) AS invalid_amount,
            CAST(count(*) FILTER (WHERE high) AS VARCHAR) AS high,
            CAST(count(*) FILTER (WHERE missing_key OR duplicate OR missing_amount OR invalid_amount OR high) AS VARCHAR) AS evidence
            FROM report_rows GROUP BY period`)).getRowObjectsJson();
        if (aggregates.reduce((sum, row) => sum + BigInt(row.rows), 0n) !== BigInt(summary.rowCount)) {
            throw invalid('数据集登记行数与实际扫描行数不一致，请重新导入。', 'ANALYSIS_REPORT_SOURCE_INCOMPLETE');
        }
        const evidence = (await connection.runAndReadAll(`SELECT CAST(source_row AS VARCHAR) AS source_row, period,
            CAST(amount AS VARCHAR) AS amount, missing_key, duplicate, missing_amount, invalid_amount, high FROM report_rows
            WHERE period = 'unknown' OR (period IN ('current','previous') AND (missing_key OR duplicate OR missing_amount OR invalid_amount OR high))
            ORDER BY CASE period WHEN 'current' THEN 0 WHEN 'previous' THEN 1 ELSE 2 END, source_row LIMIT ${EVIDENCE_LIMIT}`)).getRowObjectsJson();
        const totals = Object.fromEntries(aggregates.map(({ period, ...totals }) => [period, totals]));
        const current = totals.current, previous = totals.previous;
        const change = percentChange(parseDecimal(current?.amount || '0', { scale: 12 }), parseDecimal(previous?.amount || '0', { scale: 12 }),
            variation, Boolean(current?.amount && previous?.amount));
        const evidenceCount = BigInt(current?.evidence || 0) + BigInt(previous?.evidence || 0) + BigInt(totals.unknown?.rows || 0);
        return { source: { kind: 'dataset', id: datasetId, version: summary.sourceVersion, fields: columns.map(column => column.key) },
            name: summary.name, sheetName: summary.sheetName, rowCount: String(summary.rowCount), start, end, previousStart, currency,
            highAmount: formatDecimal(high), variationPercent: formatDecimal(variation), current, previous, change, evidence,
            evidenceCount: String(evidenceCount), evidenceTruncated: evidenceCount > BigInt(EVIDENCE_LIMIT), unknownDateRows: totals.unknown?.rows || '0' };
    }, { rowNumbers: true });
}

module.exports = { analyzeDatasetReport, invalid, resolveReportWindow };
