'use strict';

const { answerVerificationRun } = require('./model-escalation');
const { getRunMetadata } = require('./metadata');
const { taskVerificationFailureMessage, verifyTaskOutcome } = require('../agent-verification');
const { safeFinalAnswer } = require('../knowledge-output-guard');
const { assertAgentKnowledgeCurrent } = require('../agent-knowledge-boundary');
const { recoveryView } = require('../agent-verification-policy');
const { knowledgeScopeRevision } = require('../chat-knowledge-revision');
const { getBeijingTimestamp } = require('../../time');

function deliveryFields(report, { answer, observations, warning, model, metadata }) {
    const status = report.taskTransaction?.status === 'awaiting_commit' ? 'awaiting_commit'
        : report.outcomeStatus === 'verified' ? 'completed' : report.outcomeStatus === 'partial' ? 'partial' : 'needs_input';
    const waiting = status === 'needs_input' || status === 'awaiting_commit';
    const recovery = report.recovery;
    const missing = report.semanticVerification?.missing || [];
    const error = status === 'completed' ? '' : status === 'awaiting_commit' ? '任务结果已验证，仍有外部副作用等待提交。'
        : recovery?.waiting === 'business' ? (missing.join('；') || '请补充缺少的业务信息。')
            : recovery?.message || taskVerificationFailureMessage(report);
    const held = recovery && ['service', 'environment', 'receipt', 'authorization', 'business'].includes(recovery.waiting);
    const showProgress = metadata.workspaceTurn && report.workspaceChecks?.length && recovery?.reason === 'workspace_review_unavailable';
    const safe = safeFinalAnswer(answer, report);
    let output = held && !showProgress ? '' : metadata.workspaceTurn ? safe : require('../workspace-verification').workspaceDelivery(safe, report, observations);
    if (metadata.workspaceTurn?.check && report.workspaceChecks?.length && output) {
        const details = report.workspaceChecks.map(tree => {
            const checks = (tree.checks || []).map(c => c.request.command + ' 退出码 ' + (c.exitCode ?? '未知')).join('、');
            const review = tree.review?.passed ? '独立审查通过' : '独立审查未通过或未完成';
            return [tree.worktreeName, checks || '尚无测试回执', review, ...(tree.gaps || [])].join(' · ');
        });
        output = [report.outcomeStatus === 'verified' ? safeFinalAnswer(answer, report) : '已保留工作树，请核对以下限制。',
            ...details, '提交、推送和合并需在项目管理中另行确认。'].join('\n\n');
    }
    if (warning && output) output = `注意：${warning}\n\n${output}`;
    if (output && metadata.learnedSkillAuto && metadata.skillTitle && !output.startsWith('已使用个人经验：')) {
        output = `已使用个人经验：${String(metadata.skillTitle).trim().slice(0, 120)}\n\n${output}`;
    }
    const now = getBeijingTimestamp();
    return { status, final_answer: output, error_message: warning || error,
        ...(model ? { chosen_model_id: model.id } : {}), ...(!waiting ? { completed_at: now } : {}),
        last_heartbeat_at: now, updated_at: now };
}

// 两种规划协议只负责构造候选答复和把修复提示接回各自的对话。
async function finalizeDelivery({ run, user, answer, observations, taskContract, step, remainingSteps, model, warning = '',
    signal, budget, plannedKnowledgeRevision, limitedReason, resume = false, protocol = 'json' }, deps) {
    const runId = run.id;
    const metadata = getRunMetadata(run);
    const managed = Boolean(metadata.verificationPolicy || metadata.recovery);
    const verify = deps.verifyAgentOutcome || verifyTaskOutcome;
    const current = async () => {
        signal?.throwIfAborted();
        await deps.assertRunNotCancelled?.(runId);
        await deps.assertRunUserActive?.(user);
        if (metadata.workspaceTurn?.attachments?.length) await require('../workspace-attachments').assertCurrent(run, user);
        await assertAgentKnowledgeCurrent({ run, user, observations }, deps);
        return plannedKnowledgeRevision === undefined || knowledgeScopeRevision(run) === plannedKnowledgeRevision;
    };
    const buildFinalState = report => deliveryFields(report, { answer, observations, warning, model, metadata });
    const operation = () => verify({ runId, run: answerVerificationRun(run, model), user, taskContract, answer, observations,
        partial: Boolean(warning), reason: warning, limitedReason, signal, budget, resume, protocol,
        repairOptions: { allowed: !resume && !warning, remainingSteps },
        ...(managed ? { buildFinalState, beforeFinalize: async () => {
            if (!await current()) throw require('../agent-verification-recovery').invalid();
        } } : {}) });
    const report = await (budget?.withFinalization ? budget.withFinalization(operation) : operation());
    if (!report.finalizedStatus && !await current()) return { retry: true };
    if (report.repair?.allowed) {
        const message = require('../agent-verification-repair').buildVerificationRepairMessage(report);
        run.metadata = { ...getRunMetadata(run), taskContract: report.taskContract, ...(report.recovery ? { recovery: report.recovery } : {}) };
        observations.push({ type: 'verification_repair', step, tool: 'task.verification', output: { executed: false, message } });
        return { retry: true, message, taskContract: report.taskContract };
    }
    const final = report.finalizedStatus ? null : buildFinalState(report);
    const status = report.finalizedStatus || final.status;
    if (report.finalizedStatus) await deps.onVerificationFinalized(run, status, report.recovery);
    else await deps.updateRun(runId, final);
    const verified = status === 'completed';
    const label = recoveryView(status, report.recovery)?.label;
    await deps.createAgentNotification(user.id, runId, verified ? 'completed' : 'warning',
        verified ? '任务运行已完成' : status === 'awaiting_commit' ? '任务等待提交' : label || '任务结果有待处理事项', deps.getAgentRunTitle(run));
    return { status };
}

async function finishLimitedDelivery({ run, user, observations, answer, warning, signal, budget, protocol, model, limitedReason }, deps) {
    if (budget) budget.phase = 'finalization';
    await deps.assertRunNotCancelled(run.id);
    await deps.updateRun(run.id, { status: 'verifying', updated_at: getBeijingTimestamp() });
    const partialAnswer = answer || (observations.length
        ? `已保留 ${observations.length} 项执行观察，请在任务详情中查看。` : '预算不足，尚未生成完整结果。');
    return finalizeDelivery({ run, user, observations, answer: partialAnswer, remainingSteps: 0, warning, signal, budget, protocol, model, limitedReason }, deps);
}

async function summarizeLimitedRun({ run, user, modelCfg, observations, taskBudget, remainingModelRequestMs, plannerChatContext, runController }, deps) {
    const runId = run.id;
    const { startAgentTraceSpan, withTimeout, synthesizeFinalAnswer, finishAgentTraceSpan } = deps;
    const summaryStartedAt = Date.now();
    const summarySpanId = await startAgentTraceSpan(runId, {
        type: 'model',
        name: '生成最终总结',
        input: { observationCount: observations.length, model: modelCfg.name || modelCfg.model_name || modelCfg.id },
        details: { purpose: 'agent_final_summary' }
    });
    let answer;
    try {
        const finalSummaryTimeoutMs = remainingModelRequestMs();
        answer = await withTimeout(signal => synthesizeFinalAnswer(modelCfg, run.goal, observations, user, runId, {
            signal,
            budget: taskBudget,
            allowBudgetExceeded: true,
            timeoutMs: finalSummaryTimeoutMs,
            ...plannerChatContext
        }), finalSummaryTimeoutMs, 'final summary', { signal: runController.signal });
        await finishAgentTraceSpan(summarySpanId, {
            output: { responseLength: String(answer || '').length },
            durationMs: Date.now() - summaryStartedAt
        });
    } catch (summaryError) {
        await finishAgentTraceSpan(summarySpanId, {
            status: 'error',
            errorMessage: summaryError.message,
            durationMs: Date.now() - summaryStartedAt
        });
        throw summaryError;
    }
    return answer;
}

async function resumeVerification({ run, user, runtimeMetadata, taskBudget, runController }, deps) {
    const runId = run.id;
    const { ensureTaskTransactionExecuting = async () => null, assertRunNotCancelled, updateRun } = deps;
    const recoveryService = require('../agent-verification-recovery');
    recoveryService.assertVersion(runtimeMetadata);
    if (runtimeMetadata.recovery?.phase === 'queued') {
        taskBudget.phase = 'finalization';
        const candidate = await recoveryService.loadCandidate(run);
        await ensureTaskTransactionExecuting(run, user, runtimeMetadata.taskContract);
        await assertRunNotCancelled(runId);
        await updateRun(runId, { status: 'verifying', updated_at: getBeijingTimestamp() });
        run.chosen_model_id = candidate.modelId;
        run.executionModelIdentity = candidate.executionModelIdentity;
        const observations = candidate.observations;
        await require('../agent-knowledge-boundary').assertAgentKnowledgeCurrent({ run, user, observations }, deps);
        await finalizeDelivery({ run, user, answer: candidate.answer, observations, taskContract: runtimeMetadata.taskContract,
            signal: runController.signal, budget: taskBudget, remainingSteps: 0, resume: true }, deps);
        return true;
    }
    if (runtimeMetadata.recovery && runtimeMetadata.recovery.phase !== 'repair') throw recoveryService.invalid();
    return false;
}

module.exports = { finalizeDelivery, finishLimitedDelivery, summarizeLimitedRun, resumeVerification };
