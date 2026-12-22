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
    if (original.workspaceTurn && name === 'mcp.0.workspace.patch') {
        const hash = require('../agent-checkpoints').checkpointInputHash;
        const tree = input.worktreeName || input.worktree_name;
        const patch = hash(input.changes);
        const saved = observations.findLast(item => item.tool === 'task.workspace_resume')?.output?.trees || [];
        const accepted = saved.some(row => row.worktreeName === tree && row.deviceId === original.workspaceTarget?.deviceId &&
            row.projectId === original.workspaceTarget?.projectId && row.completedPatches?.includes(patch)) ||
            observations.some(item => item.tool === name && !item.error &&
            (item.output?.structuredContent || item.output)?.changed?.length && hash(item.input?.changes) === patch
            && (item.input?.worktreeName || item.input?.worktree_name) === tree);
        if (accepted) throw Object.assign(new Error('该补丁已有成功回执，请核对当前差异并从缺失的检查继续。'), { code: 'WORKSPACE_DUPLICATE_PATCH' });
    }
    await assertAgentKnowledgeCurrent({ run, user, observations }, deps);
    if (knowledgeScopeRevision(run) !== plannedKnowledgeRevision) {
        throw Object.assign(new Error('资料范围已更新，正在重新规划本轮操作。'), { code: 'CHAT_KNOWLEDGE_SCOPE_CHANGED' });
    }
    if (original.workspaceTurn?.attachments?.length) await require('../workspace-attachments').assertCurrent(run, user);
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
    if (original.workspaceTurn && run.user_id && deps.recordAgentEvent) {
        await require('../workspace-progress').recordNext(run, user, name, input, observations, step);
    }
    const timeout = toolExecutionTimeoutMs(resolved.approvalToolName || name, run, deps.agentToolTimeoutMs ?? deps.AGENT_TOOL_TIMEOUT_MS);
    const output = await deps.withTimeout(childSignal => execute(name, input, user, toolList, { ...context, signal: childSignal }),
        Math.min(timeout, Math.max(deadline - Date.now(), 1000)), `执行工具：${name}`, { signal: signal || null });
    signal?.throwIfAborted();
    await deps.assertRunNotCancelled(run.id);
    return output;
}

module.exports = { runOperation, checkOperationApproval };
