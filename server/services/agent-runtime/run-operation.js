'use strict';

const { buildToolTraceContext } = require('../tool-trace-context');
const { toolExecutionTimeoutMs } = require('../agent-dag-utils');
const { resolveApprovalKey } = require('../agent-approval-grants');
const { assertAgentKnowledgeCurrent } = require('../agent-knowledge-boundary');
const { knowledgeScopeRevision } = require('../chat-knowledge-revision');
const { getRunMetadata } = require('./metadata');

async function checkOperationApproval(run, resolved, deps, proposedKey) {
    const { approvalToolName, approvalInput, approvalTool } = resolved;
    const key = resolveApprovalKey(run, approvalToolName, approvalInput, proposedKey);
    if (await deps.maybePauseForApproval(run, approvalTool, approvalInput, key)) return null;
    return key;
}

// 模型协议只决定原始调用标识。契约、权限、预算、取消和检查点按本轮实际业务操作执行。
async function runOperation({ run, user, modelCfg, toolList, toolDiscoveryState, plannerToolNames, taskTransactionId,
    step, stepId, stepContext, resolved, name, input, approvalKey, observations, plannedKnowledgeRevision, deadline,
    assertRunWithinBudget, budget, signal, execute, delayKey, budgetAlreadyConsumed = false }, deps) {
    signal?.throwIfAborted();
    await deps.assertRunUserActive?.(user);
    await deps.assertRunNotCancelled(run.id);
    const original = getRunMetadata(run);
    await assertAgentKnowledgeCurrent({ run, user, observations }, deps);
    if (knowledgeScopeRevision(run) !== plannedKnowledgeRevision) {
        throw Object.assign(new Error('资料范围已更新，正在重新规划本轮操作。'), { code: 'CHAT_KNOWLEDGE_SCOPE_CHANGED' });
    }
    if (original.verificationPolicy) {
        await require('../agent-verification-recovery').assertExecutionCurrent(run, user, original);
    }
    assertRunWithinBudget();
    const granted = Boolean(deps.isApprovalGranted?.(run, resolved.approvalToolName, approvalKey, resolved.approvalInput));
    const context = {
        run, modelCfg, autonomous: true, stepId, stepIndex: step, stepContext, contextHash: stepContext?.contextHash || '',
        traceContext: buildToolTraceContext({ runId: run.id, spanId: stepId, requestId: stepContext?.requestId || '' }),
        budget, taskTransactionId, budgetAlreadyConsumed, approvalGranted: granted, allowApproval: granted,
        approvalKey, toolDiscoveryState, discoveryRequired: resolved.discoveryRequired, plannerToolNames,
        waitForWorkflowDelay: deps.waitForWorkflowDelay, delayKey
    };
    const timeout = toolExecutionTimeoutMs(resolved.approvalToolName || name, run, deps.agentToolTimeoutMs ?? deps.AGENT_TOOL_TIMEOUT_MS);
    const output = await deps.withTimeout(childSignal => execute(name, input, user, toolList, { ...context, signal: childSignal }),
        Math.min(timeout, Math.max(deadline - Date.now(), 1000)), `执行工具：${name}`, { signal: signal || null });
    signal?.throwIfAborted();
    await deps.assertRunNotCancelled(run.id);
    return output;
}

module.exports = { runOperation, checkOperationApproval };
