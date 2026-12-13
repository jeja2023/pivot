'use strict';

const { createHash } = require('node:crypto');
const { schema, normalizeTabularRef, withReferenceColumns } = require('./tabular-reference');
const { monthlySummary, createMonthlySummary, validateMonthlyScope } = require('../monthly-summary');
const { sqlIdent } = require('./shared');
const { canonicalJson } = require('./bi/canonical');

const definition = {
    name: 'analysis.monthlySummary', title: '地区月报汇总', idempotent: true,
    description: '按明确范围核对地区、币种和金额，生成可下载的完整汇总。表格引用支持固定版本数据集、带内容摘要的 Excel/CSV 附件和内联记录。',
    capabilities: ['data.dataset.read'],
    input_schema: { type: 'object', additionalProperties: false, required: ['month', 'currency'],
        oneOf: [{ required: ['source'] }, { required: ['rows'] }], properties: {
        source: { ...schema, type: 'object', description: '版本为 1 的表格引用，填写 datasetRef、fileRef 或 inlineRows 中的一项。' },
        rows: { type: 'array', minItems: 1, maxItems: 5000, items: { type: 'object' }, description: '逐行录入地区和金额。使用此项时不填写表格引用。' },
        month: { type: 'string', description: '确认所属月份（YYYY-MM）。' },
        currency: { type: 'string', description: '确认统一币种，例如 CNY。' },
        firstRows: { type: 'integer', minimum: 0, description: '0 使用完整范围。正整数明确使用前若干行作为样本。' }
    } }
};

function inputSource(input) {
    if (Object.hasOwn(input, 'source') && Object.hasOwn(input, 'rows')) {
        throw Object.assign(new Error('表格引用和逐行记录请选择一种。'), { code: 'WORKFLOW_TABULAR_SOURCE_INVALID', status: 422 });
    }
    return normalizeTabularRef(input.source ?? { version: 1, inlineRows: input.rows });
}

function validateInput(input) {
    const source = inputSource(input);
    if (source.kind === 'inline') monthlySummary({ ...input, rows: source.rows });
    else validateMonthlyScope(input);
    return source;
}

async function computeReferenceSummary(user, input, source, context) {
    return withReferenceColumns(user, source, async (connection, mapping, sourceRows) => {
        const count = (await connection.runAndReadAll('SELECT CAST(COUNT(*) AS VARCHAR) AS rows FROM source')).getRowObjectsJson()[0];
        if (Number(count?.rows) !== sourceRows) throw Object.assign(new Error('登记行数与实际读取范围不一致，请重新导入。'), { code: 'WORKFLOW_TABULAR_SOURCE_INVALID', status: 409 });
        const fields = Object.fromEntries(mapping.map(([role, column]) => [role, column.key]));
        const acc = createMonthlySummary({ ...input, sourceRows, hasId: Boolean(fields.id), hasDate: Boolean(fields.date), hasCurrency: Boolean(fields.currency) });
        const selected = mapping.map(([role, column]) => `CAST(${sqlIdent(column.key)} AS VARCHAR) AS ${sqlIdent(role)}`);
        const limit = input.firstRows || sourceRows;
        const result = await connection.stream(`SELECT ${selected.join(', ')} FROM source ORDER BY source_row LIMIT ${limit}`);
        try {
            for await (const rows of result.yieldRowObjectJson()) {
                context.signal?.throwIfAborted();
                rows.forEach(acc.add);
            }
        } finally { result.closeSync(); }
        return { report: acc.finish(), reportSource: { kind: source.kind, id: source.id, version: source.version, fields: Object.values(fields) } };
    }, context.signal);
}

async function execute(input, user, context) {
    const source = inputSource(input);
    const inline = source.kind === 'inline';
    if (!inline && !context.run?.id) {
        throw Object.assign(new Error('请从工作流试跑或正式运行读取受控表格来源。'), { code: 'WORKFLOW_TABULAR_SOURCE_INVALID', status: 422 });
    }
    const { report, reportSource } = inline
        ? { report: monthlySummary({ ...input, rows: source.rows }) }
        : await computeReferenceSummary(user, input, source, context);
    if (reportSource) {
        const { assertReportSources, recordReportSource } = require('./report-tools');
        await assertReportSources([reportSource], user);
        await recordReportSource(context.run, user, reportSource);
    }
    const { coverage } = report;
    const mode = coverage.firstRows ? 'explicit_sample' : 'full';
    return { ...report, ...(reportSource ? { reportSource } : {}), coverage: {
        ...coverage, version: 1, scopeMode: mode, countingScope: 'authorized_table', truncated: false,
        sourceVersion: inline ? createHash('sha256').update(canonicalJson(source.rows)).digest('hex') : source.version,
        confirmedScope: { month: coverage.month, currency: coverage.currency, firstRows: coverage.firstRows },
        validation: { status: 'complete', reason: coverage.reason }
    } };
}

module.exports = { definition, validateInput, execute };
