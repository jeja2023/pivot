'use strict';

const { getDatasetForUser, resolveAnalysisUser, serializeDataset } = require('./shared');
const { analyzeDatasetReport, invalid } = require('./report-rules');
const { executeModelTool, toolDefinitions } = require('./bi/tools');
const { executeArtifactTool } = require('../agent-tools-artifacts');
const { updateAgentRunMetadataWithRetry } = require('../agent-run-metadata-patch');
const { parseJsonObject } = require('../agent-validators');
const { formatDecimal, parseDecimal } = require('./bi/decimal');
const { canonicalJson } = require('./bi/canonical');
const monthlyTabularTool = require('./monthly-tabular-tool');

const REPORT_TOOLS = ['analysis.datasetReport', 'analysis.modelReport', 'analysis.financeReport'];
const REPORT_CAPABILITIES = ['data.dataset.read', 'document.render'];
const ANALYSIS_TOOLS = [...REPORT_TOOLS, monthlyTabularTool.definition.name, ...toolDefinitions().map(tool => tool.name)];
const paragraph = text => ({ type: 'paragraph', text });
const heading = text => ({ type: 'heading', level: 1, text });
const table = (header, rows) => ({ type: 'table', header, rows });

function displayAmount(value) {
    if (value == null) return '无可统计金额';
    const exact = formatDecimal(parseDecimal(value));
    const [whole, fraction = ''] = exact.split('.');
    return `${whole}.${fraction.replace(/0+$/, '').padEnd(2, '0')}`;
}

function reportDefinitions() {
    const identifier = { type: 'string', minLength: 1, maxLength: 120 };
    const format = { type: 'string', enum: ['docx', 'pdf'] };
    const definition = (name, title, description, properties, required) => ({
        name, title, description, capabilities: REPORT_CAPABILITIES, idempotent: true,
        input_schema: { type: 'object', properties: { ...properties, format }, required, additionalProperties: false }
    });
    return [
        definition(REPORT_TOOLS[0], '生成数据集规则核查报告', '对已完整导入的数据集执行全量核查，按明确的日期窗口和币种统计金额，隔离重复、缺失和无效值，确定性输出高额、环比与来源行证据。请使用已获得授权且已确认的字段和阈值。', {
            datasetId: identifier, dateField: identifier, amountField: identifier,
            keyFields: { type: 'array', items: identifier, minItems: 1, maxItems: 4, uniqueItems: true },
            periodMode: { type: 'string', enum: ['fixed', 'previous_week', 'previous_month'] },
            start: identifier, end: identifier, previousStart: identifier, currency: identifier,
            highAmount: { type: 'string', maxLength: 40 }, variationPercent: { type: 'string', maxLength: 40 }
        }, ['datasetId', 'dateField', 'amountField', 'keyFields', 'currency', 'highAmount', 'variationPercent']),
        definition(REPORT_TOOLS[1], '生成正式模型结果报告', '使用已成功的正式模型运行结果直接填入指标、来源和截止时间。传入分析运行编号，报告保留实际计算精度。', { analysisRunId: identifier }, ['analysisRunId']),
        definition(REPORT_TOOLS[2], '生成资金交易分析报告', '根据当前账号已完成的资金交易分析生成报告，沿用资金分析的计算口径及来源行核查证据。', { analysisId: identifier }, ['analysisId'])
    ];
}

function datasetDocument(data) {
    const lines = [];
    const measures = [
        ['范围内明细', 'rows'], ['纳入金额统计的明细', 'included'], ['实付金额净额', 'amount'],
        ['重复键涉及明细', 'duplicate'], ['缺失键明细', 'missing_key'],
        ['金额缺失明细', 'missing_amount'], ['金额无效明细', 'invalid_amount'], ['高额待复核明细', 'high']
    ];
    for (const [label, key] of measures) {
        const display = period => key === 'amount' ? displayAmount(period?.amount) : period?.[key] || '0';
        lines.push([label, display(data.current), display(data.previous)]);
    }
    const evidence = data.evidence.map(row => [row.source_row, { current: '本期', previous: '上期', unknown: '日期待确认' }[row.period],
        [row.period === 'unknown' && '日期缺失或无效', row.duplicate && '重复键', row.missing_key && '缺失键',
            row.missing_amount && '金额缺失', row.invalid_amount && '金额无效', row.high && '高额'].filter(Boolean).join('、'), row.amount == null ? '—' : displayAmount(row.amount)]);
    return { ir_version: '1', doc_type: 'report', meta: { title: '数据集规则核查报告' }, blocks: [
        heading('执行摘要'),
        paragraph(`数据集 ${data.name}（${data.source.id}，版本 ${data.source.version}）已扫描 ${data.rowCount} 条数据记录。${data.sheetName ? `工作表 ${data.sheetName}。` : ''}`),
        paragraph(`本期 ${data.start} 至 ${data.end}，上期 ${data.previousStart} 至 ${data.start}。起始日包含，结束日不包含。币种为 ${data.currency}。`),
        heading('核心指标'), table(['指标', '本期', '上期'], lines),
        paragraph(data.change.value == null ? '环比无法计算。上期金额为零或有一期间无可统计金额。'
            : `环比 ${data.change.value}%。绝对变动超过 ${data.variationPercent}% 时列为待复核，本次${data.change.flagged ? '命中' : '未命中'}。`),
        heading('异常明细与复核'),
        paragraph(`日期无法落入统计窗口的记录共 ${data.unknownDateRows} 条。共 ${data.evidenceCount} 条记录命中待复核规则，报告列示 ${evidence.length} 条。行号为所选数据集版本内从 1 起算的数据行号。`),
        ...(evidence.length ? [table(['数据行号', '期间', '待复核线索', '金额'], evidence)] : []),
        heading('统计口径'),
        paragraph(`同一期间重复键整组排除。缺失键、缺失金额或无效金额的记录排除出金额汇总。金额保留原始正负方向。高额按单笔金额大于等于 ${data.highAmount} 识别，结果供人工复核。`)
    ] };
}

function modelDocument(job) {
    const values = job.result.total?.values || {};
    if (!Object.keys(values).length) throw invalid('分析缺少可交付的正式指标，请重新运行。');
    const formatValue = metric => metric?.value == null ? '无可统计数据' : String(metric.value);
    const metrics = Object.entries(values);
    const rows = job.result.rows || [];
    const hasGroups = rows.some(row => Object.keys(row.members || {}).length);
    const groups = hasGroups ? rows.slice(0, 100) : [];
    return { ir_version: '1', doc_type: 'report', meta: { title: '正式模型结果报告' }, blocks: [
        heading('分析来源'),
        paragraph(`正式模型 ${job.modelId}，发布版本 ${job.publishedVersion}，运行编号 ${job.id}，来源清单 ${job.manifestId}。`),
        ...(job.result.dataTimes || []).map(item => paragraph(`数据来源 ${item.nodeId}，截止时间 ${item.updatedAt || '未登记'}。`)),
        paragraph(`来源覆盖范围：${{ full: '完整', partial: '部分', unknown: '未知' }[job.result.coverage] || '未知'}。`),
        heading('核心指标'), table(['指标', '数值', '单位'], metrics.map(([id, metric]) => [job.result.columnLabels?.metrics?.[id] || id, formatValue(metric), metric.currency || metric.unit || '—'])),
        ...(groups.length ? [
            heading('分组结果'),
            paragraph(`分组列示 ${groups.length} 条${job.result.truncated || rows.length > groups.length ? '，其余分组未在本报告展开' : ''}。总计采用完整过滤范围。`),
            table(['分组', ...metrics.map(([id]) => job.result.columnLabels?.metrics?.[id] || id)], groups.map(row => [
                Object.entries(row.members).map(([id, value]) => `${id}=${value.label ?? '空'}`).join('、'),
                ...metrics.map(([id]) => formatValue(row.values[id]))
            ]))
        ] : [])
    ] };
}

async function currentModelResult(id, user) {
    const job = await executeModelTool('analysis.modelResult', { runId: id }, user);
    if (job.status !== 'succeeded' || !job.result || job.resultExpired) {
        throw invalid('正式模型结果尚未完成或已过期，请先完成或重新运行分析。', 'ANALYSIS_REPORT_RESULT_UNAVAILABLE');
    }
    await require('./bi/delivery').consume(job, () => true);
    return job;
}

async function assertReportSources(sources, user) {
    for (const source of sources || []) {
        if (source.kind === 'dataset') {
            const actor = await resolveAnalysisUser(Number(user.id));
            await require('../../db/client').transaction(async executor => {
                const row = await getDatasetForUser(actor, source.id, { executor });
                if (serializeDataset(row).sourceVersion !== source.version) throw invalid('数据集版本已变化，请重新生成报告。');
                await require('./governance').assertDatasetFieldsAccessible(actor, row, source.fields, executor);
            });
        } else if (source.kind === 'workflow_file') {
            await require('./tabular-reference').readTabularAttachment(user, source);
        } else if (source.kind === 'model') {
            const result = await currentModelResult(source.id, user);
            if (result.manifestId !== source.manifestId || result.publishedVersion !== source.version) throw invalid('模型结果来源已变化，请重新生成报告。');
        } else if (source.kind === 'finance') {
            const result = await require('./transactions').get(user, source.id);
            if (result.status !== 'succeeded') throw invalid('资金分析来源已变化，请重新生成报告。');
        } else throw invalid('报告来源类型无法识别，请重新运行。');
    }
}

async function executeReportTool(name, input, user, context = {}) {
    const run = context.run;
    if (!run?.id) throw invalid('请在自主任务或工作流中运行分析报告。');
    const metadata = parseJsonObject(run.metadata) || {};
    let source, ir, reportCoverage;
    if (name === REPORT_TOOLS[0]) {
        const supplied = metadata.skillInputs || {};
        const fields = ['datasetId', 'dateField', 'amountField', 'start', 'end', 'previousStart', 'periodMode', 'currency', 'highAmount', 'variationPercent'];
        const keyFields = [supplied.recordKey, supplied.detailKey].filter(Boolean);
        if (fields.some(field => Object.hasOwn(supplied, field) && input[field] !== supplied[field])
            || (keyFields.length && JSON.stringify(keyFields) !== JSON.stringify(input.keyFields))) {
            throw invalid('报告数据源、字段或规则与本次确认的技能参数不一致。');
        }
        const result = await analyzeDatasetReport(user, input, run.created_at ? new Date(run.created_at) : undefined);
        source = result.source;
        ir = datasetDocument(result);
    } else if (name === REPORT_TOOLS[1]) {
        const result = await currentModelResult(input.analysisRunId, user);
        source = { kind: 'model', id: result.id, version: result.publishedVersion, manifestId: result.manifestId };
        reportCoverage = result.result.coverage || 'unknown';
        ir = modelDocument(result);
    } else {
        const result = await require('./transactions').get(user, input.analysisId);
        if (result.status !== 'succeeded') throw invalid('请先完成资金交易分析，再生成报告。');
        source = { kind: 'finance', id: result.id };
        ir = require('./transaction-report').ir(result);
    }
    await assertReportSources([source], user);
    await recordReportSource(run, user, source);
    const output = await executeArtifactTool('artifact.render', { format: input.format || 'docx', ir }, user, context);
    await assertReportSources([source], user);
    return { ...output, reportSource: source, ...(reportCoverage ? { reportCoverage } : {}) };
}

async function recordReportSource(run, user, source) {
    const sourceKey = canonicalJson(source);
    const updated = await updateAgentRunMetadataWithRetry(run.id, current => {
        const sources = current.analysisReportSources || [];
        if (sources.some(item => canonicalJson(item) === sourceKey)) return current;
        if (sources.length >= 20) throw invalid('本次任务已绑定二十个报告来源，请另建任务。');
        return { ...current, analysisReportSources: [...sources, source] };
    }, { userId: user.id });
    if (!updated) throw invalid('当前任务不可用，请重新运行。');
    run.metadata = updated;
}

function analysisToolDefinitions() {
    return [...toolDefinitions(), ...reportDefinitions(), monthlyTabularTool.definition];
}

function executeAnalysisTool(name, input, user, context) {
    if (name === monthlyTabularTool.definition.name) return monthlyTabularTool.execute(input, user, context);
    return REPORT_TOOLS.includes(name) ? executeReportTool(name, input, user, context) : executeModelTool(name, input, user, context);
}

module.exports = { ANALYSIS_TOOLS, analysisToolDefinitions, executeAnalysisTool, assertReportSources, recordReportSource };
