'use strict';

const { references } = require('../../client/chat/dag-definition');
const { parseJsonObject } = require('./agent-validators');
const { resolvePersistedDagOutput, isPersistedDagOutputPartial } = require('./agent-dag-output');
const { unpackKnowledgeOutput } = require('./knowledge-evidence-lineage');
const { canonicalHash } = require('./data-analysis/bi/canonical');
const { invalidReport, reportDeliveryEvidence, verifiedReportRendition } = require('./workflow-report-delivery');

const incomplete = '上游数据已截断或未完整返回，请调整查询范围后重新运行。';
const unverified = '不能确认该输出的必要步骤已完整执行，请检查执行记录。';
const blocked = '该结果尚未通过独立交付核验，请检查失败步骤、依赖与审批状态。';

function incompleteData(output) {
    if (!output || typeof output !== 'object' || Array.isArray(output)) return false;
    // 只检查计算结果的范围，table.truncated 表示表格预览限量。
    if (output.limitApplied === true || output.truncated === true || output.complete === false ||
        output.hasMore === true || output.__partial === true) return true;
    if (output.stoppedOnError === true || (Array.isArray(output.errors) && output.errors.length && Number.isInteger(output.inputCount))) return true;
    if (['data_aggregate', 'data_group_summary'].includes(output.type) && output.coverage) {
        const { sourceRows, includedRows, groupCount, returnedGroups } = output.coverage;
        if (sourceRows !== includedRows || groupCount !== returnedGroups || returnedGroups !== output.rows?.length) return true;
    }
    if (output.type === 'monthly_summary') {
        const c = output.coverage;
        if (c && Object.hasOwn(c, 'version') && (c.version !== 1 || c.truncated !== false || c.validation?.status !== 'complete'
            || c.countingScope !== 'authorized_table' || c.scopeMode !== (c.firstRows ? 'explicit_sample' : 'full')
            || !c.sourceVersion || c.confirmedScope?.month !== c.month || c.confirmedScope?.currency !== c.currency
            || c.confirmedScope?.firstRows !== c.firstRows || !Number.isSafeInteger(c.sourceRows) || c.sourceRows < 1
            || !Number.isSafeInteger(c.includedRows) || c.includedRows < 1 || !Number.isSafeInteger(c.excludedRows) || c.excludedRows < 0)) return true;
        if (!c || !Array.isArray(output.rows) || c.groupCount !== output.rows.length ||
            c.returnedGroups !== c.groupCount || c.includedRows !== (c.firstRows || c.sourceRows) ||
            c.includedRows + c.excludedRows !== c.sourceRows ||
            output.rows.reduce((n, row) => n + row?.count, 0) !== c.includedRows) return true;
    }
    if (output.structuredContent && incompleteData(output.structuredContent)) return true;
    return Boolean(output.name && output.format && incompleteData(output.value));
}

function dependencyIds(node, spec) {
    const ids = new Set(node.dependsOn || []);
    for (const edge of spec.edges || []) if (edge.to === node.id) ids.add(edge.from);
    const sources = references(node.input || {}).map(item => item.expression);
    if (node.when?.source) sources.push(node.when.source);
    for (const source of sources) {
        const parts = source.split('??')[0].trim().replace(/^\?/, '').split('.').map(part => part.trim()).filter(Boolean);
        if (['nodes', 'node'].includes(parts[0]) && parts[1]) ids.add(parts[1]);
    }
    return ids;
}

function dependencies(node, spec) {
    const definitions = new Map(spec.nodes.map(item => [item.id, item]));
    const checked = new Map();
    const pending = [...dependencyIds(node, spec)];
    while (pending.length) {
        const id = pending.pop();
        if (checked.has(id)) continue;
        const source = definitions.get(id);
        checked.set(id, source);
        if (source) for (const parent of dependencyIds(source, spec)) pending.push(parent);
    }
    return checked;
}

function tabularDeliveryEvidence(run, node, output, required, states, producingRunId = run.id) {
    const table = output?.presentation === 'table';
    const document = node.input?.deliveryFormat === 'md' && output?.format === 'markdown' && output?.presentation === 'default' && typeof output.value === 'string' && output.value.trim();
    if (!table && !document) return null;
    const summaries = [];
    for (const [id, node] of required) {
        const state = states.get(id);
        if (node?.tool !== 'analysis.monthlySummary' || state?.status !== 'completed' || state.output?.coverage?.version !== 1) continue;
        const { coverage } = state.output;
        summaries.push({ nodeId: id, sourceVersion: coverage.sourceVersion, coverageDigest: canonicalHash(coverage) });
    }
    if (!summaries.length) return null;
    const metadata = parseJsonObject(run.metadata) || {};
    return { version: 1, runId: producingRunId, nodeId: node.id, workflowVersionId: metadata.workflowVersionId || metadata.workflow_version_id || null,
        formats: table ? ['csv', 'xlsx'] : ['md'], summaries: summaries.sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
        outputDigest: canonicalHash({ value: output.value, columns: output.table?.columns || [], format: output.format }) };
}

function hasValidDeliveryEvidence(run, row, node, output, required, states) {
    try {
        const expected = tabularDeliveryEvidence(run, node, output, required, states, row.reused_from_run_id || run.id);
        if (!expected) return node.input?.deliveryFormat !== 'md' && !output?.deliveryEvidence;
        return Boolean(output.deliveryEvidence && canonicalHash(output.deliveryEvidence) === canonicalHash(expected));
    } catch (_) { return false; }
}

function attachWorkflowDeliveryEvidence(run, node, spec, states, output) {
    if (node.tool === 'workflow.output' && node.input?.deliveryFormat === 'docx') {
        const evidence = reportDeliveryEvidence(run, node, output, dependencies(node, spec), states);
        if (!evidence) {
            const coverage = output?.value?.reportCoverage;
            const message = coverage && coverage !== 'full' ? '正式分析结果的来源覆盖不完整，请使用完整数据重新生成报告。' : invalidReport;
            throw Object.assign(new Error(message), { code: 'WORKFLOW_REPORT_DELIVERY_INVALID', status: 409 });
        }
        return { ...output, deliveryEvidence: evidence };
    }
    if (node.tool !== 'workflow.output' || (output?.presentation !== 'table' && node.input?.deliveryFormat !== 'md')
        || !spec.nodes.some(item => item.tool === 'analysis.monthlySummary')) return output;
    const evidence = tabularDeliveryEvidence(run, node, output, dependencies(node, spec), states);
    return evidence ? { ...output, deliveryEvidence: evidence } : output;
}

function inspectDependencies(required, states, strict = false) {
    for (const [id, source] of required) {
        const state = states.get(id);
        if (!source || !state) {
            if (strict || source) return unverified;
            continue;
        }
        if (state.status === 'skipped' && state.output?.reason === 'route_not_matched') {
            if (strict) return unverified;
            continue;
        }
        if (incompleteData(state.output)) {
            const coverage = (state.output?.structuredContent || state.output)?.coverage;
            if (coverage?.limits?.includes('input')) return `上游输入已截断，只处理了 ${coverage.sourceRows} 条中的 ${coverage.includedRows} 条。请核对输入行数上限。`;
            if (coverage?.limits?.includes('output')) return `上游分组已截断，只返回了 ${coverage.groupCount} 组中的 ${coverage.returnedGroups} 组。请核对输出分组上限。`;
            return incomplete;
        }
        if (source.tool === 'workflow.iteration' && state.output?.inputCount !== state.output?.processedCount) return incomplete;
        if (strict && (state.status !== 'completed' || state.output == null ||
            (source.tool === 'workflow.approval' && state.output.approved !== true) ||
            (source.tool === 'agent.content_review' && state.output.reviewComplete === false))) return unverified;
    }
    return '';
}

function assertCompleteInputs(node, spec, states) {
    if (node.tool !== 'workflow.output' && node.tool !== 'analysis.monthlySummary' && !/(?:^|\.)data\.monthly_summary$/.test(node.tool)) return;
    const issue = inspectDependencies(dependencies(node, spec), states);
    if (issue) throw Object.assign(new Error(issue), { code: 'WORKFLOW_EXPORT_INCOMPLETE', status: 409 });
}

// 部分完成只放开显式可选简评失败、没有未决副作用且证据齐全的同次运行。
function allowPartial(spec, states, transaction, run) {
    if (!transaction || transaction.runId !== run.id || transaction.status !== 'partial' ||
        transaction.effects?.length !== 0 || transaction.compensations?.length ||
        transaction.verification?.outcomeStatus !== 'partial' || transaction.verification.hardFailures?.length !== 0 ||
        !spec?.nodes?.length || states.size !== spec.nodes.length || new Set(spec.nodes.map(node => node.id)).size !== states.size) return false;
    let commentaryFailed = false;
    for (const node of spec.nodes) {
        const state = states.get(node.id);
        if (!state || state.tool_name !== node.tool || state.reused_from_run_id ||
            ['workflow.subworkflow', 'workflow.iteration', 'workflow.foreach'].includes(node.tool)) return false;
        if (state.status === 'completed' && state.contract_status === 'valid') {
            if (node.tool === 'workflow.approval' && state.output?.approved !== true) return false;
            if (node.tool === 'agent.content_review' && state.output?.reviewComplete === false) return false;
            continue;
        }
        if (node.tool !== 'agent.llm' || node.optionalCommentary !== true || node.onError !== 'fallback'
            || !node.fallbackOutput?.text || state.status !== 'continued_error' || state.error_info?.fallbackApplied !== true) return false;
        commentaryFailed = true;
    }
    return commentaryFailed;
}

async function inspectDeliveries(run, nodes, user, deps = {}) {
    const outputs = nodes.filter(node => node.tool_name === 'workflow.output' && node.status === 'completed' &&
        (!deps.nodeId || node.node_key === deps.nodeId));
    const reasons = new Map(outputs.map(node => [node.node_key, blocked]));
    const partial = run.status === 'partial';
    if (!outputs.length || (!partial && run.status !== 'completed')) return reasons;
    const metadata = parseJsonObject(run.metadata) || {};
    const spec = metadata.dagSpec;
    const states = new Map(nodes.map(n => [n.node_key, n]));
    const hasTabularPilot = spec?.nodes?.some(node => node.tool === 'analysis.monthlySummary');
    const hasReportDelivery = spec?.nodes?.some(node => node.tool === 'workflow.output' && node.input?.deliveryFormat === 'docx');
    if ((partial || hasTabularPilot || hasReportDelivery) && metadata.pendingApproval) return reasons;
    if (partial || ((hasTabularPilot || hasReportDelivery) && metadata.taskTransactionId)) {
        if (!metadata.taskTransactionId) return reasons;
        const getTransaction = deps.getTransaction || require('./agent-task-transactions').getTaskTransactionForUser;
        const transaction = await getTransaction(metadata.taskTransactionId, user);
        if (transaction?.id !== metadata.taskTransactionId) return reasons;
        if (partial && !allowPartial(spec, states, transaction, run)) return reasons;
        if (!partial && (transaction.runId !== run.id || transaction.status !== 'committed' || transaction.effects?.some(effect =>
            !['committed', 'cancelled', 'compensated'].includes(effect.status)) || transaction.compensations?.some(item => item.status !== 'completed'))) return reasons;
    }
    // 只读取目标交付所需的原件，避免无关分支的大文件拖慢详情和下载。
    const needed = new Set(), upstream = new Map(), definitions = new Map();
    for (const output of outputs) {
        needed.add(output.node_key);
        const node = spec?.nodes?.find(item => item.id === output.node_key && item.tool === 'workflow.output');
        if (!node) continue;
        definitions.set(node.id, node);
        const required = dependencies(node, spec);
        upstream.set(node.id, required);
        for (const id of required.keys()) needed.add(id);
    }
    for (const state of nodes) {
        if (!needed.has(state.node_key) || !isPersistedDagOutputPartial(state.output)) continue;
        const full = await resolvePersistedDagOutput(state.output, { user });
        if (full.complete) states.set(state.node_key, { ...state, output: unpackKnowledgeOutput(full.value).value });
    }
    for (const row of outputs) {
        const required = upstream.get(row.node_key);
        const output = states.get(row.node_key).output;
        if (partial && (!required || output?.presentation !== 'table' ||
            (!Array.isArray(output.table?.rows) && !Array.isArray(output.value)))) continue;
        const definition = definitions.get(row.node_key);
        if (definition?.input?.deliveryFormat === 'docx') {
            if (partial || row.reused_from_run_id) continue;
            const issue = inspectDependencies(required, states, true);
            const evidence = !issue && reportDeliveryEvidence(run, definition, output, required, states);
            const rendition = evidence && canonicalHash(output.deliveryEvidence || null) === canonicalHash(evidence)
                && await verifiedReportRendition(evidence, user, deps).catch(() => null);
            reasons.set(row.node_key, issue || (rendition ? '' : invalidReport));
            continue;
        }
        const issue = required ? inspectDependencies(required, states, partial || definition.input?.deliveryFormat === 'md') : '';
        if (required && !hasValidDeliveryEvidence(run, row, definition, output, required, states)) {
            reasons.set(row.node_key, unverified);
            continue;
        }
        reasons.set(row.node_key, issue || (incompleteData(output) ? incomplete : ''));
    }
    return reasons;
}

module.exports = { incompleteData, assertCompleteInputs, attachWorkflowDeliveryEvidence, inspectDeliveries };
