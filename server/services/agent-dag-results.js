'use strict';

const { extractReadableDagOutput } = require('./agent-dag-output');

function buildDagFallbackFinalAnswer(dagSpec, states) {
    const nodes = Array.isArray(dagSpec?.nodes) ? dagSpec.nodes : [];
    const completedNodes = nodes.filter(node => ['completed', 'continued_error'].includes(states.get(node.id)?.status));
    const dependencyIds = new Set(nodes.flatMap(node => Array.isArray(node.dependsOn) ? node.dependsOn : []));
    const terminalOutputs = completedNodes.filter(node => !dependencyIds.has(node.id))
        .map(node => ({ node, text: extractReadableDagOutput(states.get(node.id)?.output) })).filter(item => item.text);
    if (terminalOutputs.length === 1) return terminalOutputs[0].text;
    if (terminalOutputs.length > 1) return terminalOutputs.map(({ node, text }) => `## ${node.title || node.id}\n\n${text}`).join('\n\n');
    for (const node of completedNodes.slice().reverse()) {
        const text = extractReadableDagOutput(states.get(node.id)?.output);
        if (text) return text;
    }
    return completedNodes.length ? `工作流执行完成，共 ${completedNodes.length} 个节点完成。` : '';
}

function buildIncompleteDagAnswer(dagSpec, states) {
    const nodes = Array.isArray(dagSpec?.nodes) ? dagSpec.nodes : [];
    const outputNodes = nodes.filter(node => String(node.tool || '') === 'workflow.output');
    const dependencyIds = new Set(nodes.flatMap(node => Array.isArray(node.dependsOn) ? node.dependsOn : []));
    const expected = outputNodes.length ? outputNodes : nodes.filter(node => ['agent.llm', 'agent.content_review'].includes(String(node.tool || '')) && !dependencyIds.has(node.id));
    const failed = nodes.filter(node => ['error', 'continued_error'].includes(states.get(node.id)?.status));
    const byId = new Map(nodes.map(node => [node.id, node]));
    const inactive = new Set();
    // 仅排除可追溯到未命中分支的跳过，不能将上游执行失败当作正常路由。
    for (let changed = true; changed;) {
        changed = false;
        for (const node of nodes) {
            const state = states.get(node.id);
            if (state?.status !== 'skipped' || inactive.has(node.id)) continue;
            const reason = state.skipReason || state.output?.reason;
            const upstream = node.dependsOn || [];
            if (['route_not_matched', 'when_not_matched', 'dependency_not_failed', 'rerun_outside_scope'].includes(reason) ||
                (reason === 'dependency_not_completed' && upstream.some(id => inactive.has(id)) &&
                    upstream.every(id => byId.has(id) && (inactive.has(id) || states.get(id)?.status === 'completed')))) {
                inactive.add(node.id);
                changed = true;
            }
        }
    }
    const unfinished = expected.filter(node => !inactive.has(node.id) &&
        !['completed', 'continued_error'].includes(states.get(node.id)?.status));
    if (!unfinished.length) {
        if (!failed.length || expected.some(node => states.get(node.id)?.status === 'completed')) return '';
        return ['## 工作流交付未完成', ...failed.map(node =>
            '- 失败节点：' + (node.title || node.id) + '；原因：' + (states.get(node.id)?.error || '未知错误'))].join('\n');
    }
    const lines = ['## 工作流交付未完成', '', '查询或前置处理可能已经成功，但预期的分析/输出节点没有完成，因此不能把行数摘要视为校对结果。', ''];
    failed.forEach(node => lines.push('- 失败节点：' + (node.title || node.id) + '；原因：' + (states.get(node.id)?.error || '未知错误')));
    unfinished.filter(node => !failed.includes(node)).forEach(node => lines.push('- 未完成节点：' + (node.title || node.id) + '；状态：' + (states.get(node.id)?.status || 'pending')));
    return lines.join('\n');
}

function summarizeDagResults(dagSpec, states) {
    const { incompleteData } = require('./workflow-delivery');
    const failedNodes = dagSpec.nodes.filter(node => ['error', 'continued_error'].includes(states.get(node.id)?.status));
    const skippedNodes = dagSpec.nodes.filter(node => states.get(node.id)?.status === 'skipped');
    const incompleteResultNodes = dagSpec.nodes.filter(node => {
        const state = states.get(node.id);
        if (state?.status !== 'completed') return false;
        return (node.tool === 'agent.content_review' && state.output?.reviewComplete === false) ||
            (node.tool === 'workflow.iteration' && incompleteData(state.output));
    });
    const missing = buildIncompleteDagAnswer(dagSpec, states);
    const answer = missing
        || (incompleteResultNodes.length ? '工作流部分完成，请核对未完整处理的节点：' + incompleteResultNodes.map(node => node.title || node.id).join('、') : '')
        || buildDagFallbackFinalAnswer(dagSpec, states)
        || (skippedNodes.length === dagSpec.nodes.length ? '工作流未命中执行条件，没有生成输出。' : '工作流执行完成。');
    const partial = Boolean(missing || failedNodes.length || incompleteResultNodes.length);
    return { failedNodes, skippedNodes, incompleteResultNodes, answer, partial };
}

module.exports = { summarizeDagResults, buildDagFallbackFinalAnswer, buildIncompleteDagAnswer, extractReadableDagOutput };
