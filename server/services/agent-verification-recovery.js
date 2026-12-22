'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const store = require('../repositories/agent-verification-candidates');
const { getRunMetadata } = require('./agent-runtime/metadata');
const { calculateAgentRetryDelayMs } = require('./agent-runtime/retry-policy');
const { digest, TRANSIENT, recoveryDecision, messages } = require('./agent-verification-policy');
const { assertAgentRunStatusTransition } = require('./agent-runtime/state-machine');

function invalid(reason = 'candidate_changed') {
    return Object.assign(new Error(messages[reason]), { code: 'AGENT_VERIFICATION_BLOCKED', status: 409, reason });
}

function assertVersion(metadata) {
    const policy = metadata.verificationPolicy;
    if (policy?.version !== 1 || !Number.isSafeInteger(policy.revision) || policy.revision < 1 ||
        (policy.routing != null && policy.routing !== 'active') || policy.revision !== metadata.taskContract?.revision ||
        policy.semantic !== Boolean(metadata.taskContract?.acceptance?.requireSemanticVerification) ||
        (metadata.recovery && metadata.recovery.version !== 1)) throw invalid('unsupported_policy');
}

function scopeDigest(metadata) {
    return digest([metadata.taskContract, metadata.verificationPolicy, metadata.taskTransactionId,
        metadata.taskDraft, metadata.chatBridge?.userMessageId, metadata.workspaceReadOnly, metadata.skillDigest,
        metadata.chatKnowledgeScope, metadata.capabilityConstraints, metadata.conversationMessageIds,
        ...(metadata.verificationPolicy?.routing === 'active' ? [metadata.chatBridge?.selectedExecutionTools,
            metadata.chatBridge?.application, metadata.chatBridge?.selectedTools, metadata.chatToolScope] : []),
        metadata.workspaceTarget, metadata.skillInputs, metadata.skillInstructions, ...(metadata.workspaceTurn ? [metadata.workspaceTurn] : [])]);
}

async function checkInputs(run, recovery, executor) {
    const inputs = await store.verificationInputs(run.id, run.user_id, executor);
    if (inputs?.unresolved != null) throw invalid('receipt_unknown');
    if (inputs && (!inputs.session_active || !inputs.source_active)) throw invalid('source_revoked');
    if (inputs?.changed) throw invalid('requirement_changed');
    if (!inputs || (recovery && digest(inputs) !== recovery.inputDigest)) throw invalid();
    return inputs;
}

async function assertExecutionCurrent(run, user, expected) {
    const fresh = await require('../repositories/chat-conversation-turns').currentExecutionScope(run.id, user.id);
    if (!fresh || fresh.source_active === false) throw invalid('source_revoked');
    if (!['planning', 'running', 'executing', 'observing', 'replanning'].includes(fresh.status)) {
        throw Object.assign(new Error('任务已停止或暂停。'), { code: 'AGENT_RUN_PAUSED' });
    }
    const actual = getRunMetadata(fresh);
    assertVersion(actual);
    if (scopeDigest(actual) !== scopeDigest(expected) || (actual.recovery && actual.recovery.phase !== 'repair')) throw invalid('requirement_changed');
    if (fresh.pending_control) throw invalid('requirement_changed');
    if (run.realtimeLeaseOwner && (!fresh.lease_current || fresh.locked_by !== run.realtimeLeaseOwner ||
        String(fresh.realtime_lease_epoch) !== String(run.realtimeLeaseEpoch))) {
        throw Object.assign(new Error('任务执行权已失效。'), { code: 'AGENT_RUN_LEASE_LOST' });
    }
    if (actual.workspaceTarget) await require('./workspace-project-bindings').requireTarget(user, actual.workspaceTarget);
    for (const field of ['tool_policy', 'tool_allowlist', 'network_policy']) run[field] = fresh[field];
    run.metadata = actual;
}

async function checkCandidate(run, recovery, trx) {
    const row = await store.lockRun(trx, run.id, run.user_id);
    if (!row || row.deleted_at || row.status !== 'verifying') {
        throw Object.assign(new Error('任务已离开核验阶段。'), { code: row?.status === 'needs_input' ? 'AGENT_RUN_PAUSED' : 'AGENT_RUN_CANCELLED' });
    }
    if (row.locked_by !== (run.realtimeLeaseOwner || null) || (run.realtimeLeaseOwner &&
        (!row.lease_current || String(row.realtime_lease_epoch) !== String(run.realtimeLeaseEpoch)))) {
        throw Object.assign(new Error('任务核验执行权已失效。'), { code: 'AGENT_RUN_LEASE_LOST' });
    }
    const metadata = getRunMetadata(row);
    assertVersion(metadata);
    if (scopeDigest(metadata) !== scopeDigest(getRunMetadata(run)) ||
        (recovery && (recovery.revision !== metadata.taskContract.revision || recovery.scope !== scopeDigest(metadata)))) {
        throw invalid('requirement_changed');
    }
    if (recovery && metadata.recovery?.candidateId !== recovery.candidateId) throw invalid();
    return checkInputs(run, recovery, trx);
}

async function prepareCandidate({ run, contract, answer, observations, window, signal, resume, protocol }) {
    const metadata = getRunMetadata(run);
    assertVersion(metadata);
    if (digest(contract) !== digest(metadata.taskContract)) throw invalid('requirement_changed');
    const version = digest(observations);
    const payload = { answer, observations: window, modelId: run.chosen_model_id || run.model_id,
        executionModelIdentity: run.executionModelIdentity || '', scope: scopeDigest(metadata) };
    const recovery = resume ? { ...metadata.recovery, phase: 'checking', manualAttempts: Number(metadata.recovery.manualAttempts || 0) + 1 } : {
        scope: payload.scope, protocol, scene: metadata.verificationPolicy.scene, manualAttempts: 0,
        version: 1, phase: 'checking', candidateId: randomUUID(), revision: contract.revision,
        evidenceVersion: version, payloadDigest: digest(payload), attempts: 0, history: []
    };
    if (recovery.evidenceVersion !== version || recovery.payloadDigest !== digest(payload)) throw invalid();
    await store.transaction(async trx => {
        const inputs = await checkCandidate(run, resume ? recovery : null, trx);
        signal?.throwIfAborted();
        recovery.inputDigest = digest(inputs);
        await store.saveCandidate(trx, run, recovery, payload);
    });
    return recovery;
}

async function verifyCandidate(input, recovery, verify, deps = {}) {
    const { run, signal, budget } = input;
    for (let index = 0; ; index++) {
        if (index) {
            const waitMs = calculateAgentRetryDelayMs(1);
            if (budget?.deadline - Date.now() <= waitMs + 1000) return { passed: false, reason: 'budget_exceeded' };
            await (deps.wait || delay)(waitMs, undefined, { signal });
        }
        signal?.throwIfAborted();
        await input.beforeAttempt?.();
        try { budget?.assertCanRequestModel?.(); }
        catch (error) {
            if (error.code === 'AGENT_BUDGET_EXCEEDED') return { passed: false, reason: 'budget_exceeded' };
            throw error;
        }
        await store.transaction(async trx => {
            await checkCandidate(run, recovery, trx);
            recovery.attempts++;
            recovery.lastAttemptAt = new Date().toISOString();
            await store.writeRecovery(trx, run.id, recovery);
        });
        signal?.throwIfAborted();
        const start = Date.now(), tokens = Number(budget?.counts?.tokens_total || 0);
        // 为暂时故障保留一次机会。供应方对可选字段的兼容补发也占用本租约的两次请求额度。
        const remaining = (budget?.deadline ?? Infinity) - start;
        const maxMs = deps.attemptTimeoutMs || require('./agent-runtime/runtime-env').AGENT_DEFAULT_TIMEOUT_MS;
        const timeout = AbortSignal.timeout(Math.max(1, Math.floor(Math.min(maxMs, remaining / (index ? 1 : 2)))));
        const attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let requests = 0, result;
        try {
            const verifierRun = recovery.verifierBinding ? { ...run, chosen_model_id: recovery.verifierBinding.modelId,
                executionModelIdentity: recovery.verifierBinding.identity } : run;
            result = await verify({ ...input, run: verifierRun, signal: attemptSignal, onProviderAttempt: () => { requests++; },
                allowCompatibilityRetry: !index }, deps.verifier);
            attemptSignal.throwIfAborted();
        } catch (error) {
            signal?.throwIfAborted();
            if (!timeout.aborted) throw error;
            result = { passed: false, reason: 'verifier_timeout' };
        }
        signal?.throwIfAborted();
        if (requests > 1) recovery.attempts += requests - 1;
        const attempt = { attempt: recovery.attempts, requests, at: recovery.lastAttemptAt, reason: result.reason || 'verified',
            durationMs: Date.now() - start, tokens: Math.max(0, Number(budget?.counts?.tokens_total || 0) - tokens) };
        recovery.history = [...recovery.history, attempt].slice(-16);
        if (TRANSIENT.has(result.reason)) recovery.serviceFailure = true;
        if (result.passed && index && !recovery.manualAttempts) recovery.autoRecovered = true;
        await store.transaction(async trx => {
            await checkCandidate(run, recovery, trx);
            await store.writeRecovery(trx, run.id, recovery);
        });
        if (index || requests > 1 || !TRANSIENT.has(result.reason) || result.retryable === false) return result;
    }
}

async function finishRecovery(trx, run, report, candidate, effects) {
    const decision = recoveryDecision(report, candidate, effects);
    const recovery = { ...candidate, version: 1, revision: report.taskContract.revision, ...decision,
        phase: report.repair?.allowed ? 'repair' : report.outcomeStatus === 'verified' ? 'resolved' : 'waiting',
        ...(decision.action === 'select_verifier' ? { requiredInputTokens: report.semanticVerification.requiredInputTokens } : {}),
        token: candidate && ['reverify', 'reauthorize', 'select_verifier'].includes(decision.action) ? randomUUID() : null };
    if (decision.action === 'repair' && decision.reason === 'artifact_format_missing') {
        const { requiredFormats = [], verifiedArtifacts = [] } = report.semanticVerification;
        recovery.missingFormats = requiredFormats.filter(format => !verifiedArtifacts.some(file => file.format === format));
        recovery.retainedFiles = verifiedArtifacts.map(({ id, format, contentDigest }) => ({ id, format, contentDigest }));
    }
    if (!recovery.token && !['reauthorize', 'review_receipt'].includes(decision.action) && decision.waiting !== 'environment') {
        await store.discardCandidate(trx, run.id);
    }
    await store.writeRecovery(trx, run.id, recovery);
    return recovery;
}

async function assertDeliveryCurrent(run, user, executor = null) {
    const metadata = getRunMetadata(run);
    if (!metadata.verificationPolicy && !metadata.recovery) return;
    const fresh = executor ? await store.lockRun(executor, run.id, user.id)
        : await require('../repositories/chat-conversation-turns').currentExecutionScope(run.id, user.id);
    if (!fresh || fresh.source_active === false || fresh.pending_control || fresh.status !== 'awaiting_commit' || scopeDigest(getRunMetadata(fresh)) !== scopeDigest(metadata)) throw invalid();
    assertVersion(metadata);
    if (metadata.recovery?.phase !== 'resolved' || metadata.recovery.revision !== metadata.taskContract.revision ||
        metadata.recovery.scope !== scopeDigest(metadata) ||
        metadata.taskVerification?.outcomeStatus !== 'verified' || digest(metadata.taskContract) !== digest(metadata.taskVerification.taskContract)) throw invalid();
    if (executor) {
        const locked = getRunMetadata(fresh);
        if (fresh.deleted_at || locked.recovery?.phase !== 'resolved' ||
            locked.recovery.candidateId !== metadata.recovery.candidateId || locked.taskVerification?.outcomeStatus !== 'verified') throw invalid();
        return checkInputs(run, metadata.recovery, executor);
    }
    await require('./knowledge-run-access').assertRunKnowledgeAccess(run.id, user, { fresh: true });
    await require('./agent-knowledge-boundary').assertAgentKnowledgeCurrent({ run, user });
    if (metadata.workspaceTarget) await require('./workspace-project-bindings').requireTarget(user, metadata.workspaceTarget);
    if (metadata.taskContract.acceptance.artifactRequired) await require('./chat-task-verification').assertArtifactsCurrent(run.id, user);
    await checkInputs(run, metadata.recovery);
}

async function requestVerification(run, user, token, verifierModelId) {
    if (typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token)) throw Object.assign(new Error('请刷新任务后重新核验。'), { status: 400 });
    if (String(run.user_id) !== String(user.id)) throw Object.assign(new Error('任务不存在。'), { status: 404 });
    const prior = getRunMetadata(run);
    if (prior.recovery?.token !== token || run.status !== 'needs_input') throw invalid();
    let verifierBinding;
    if (prior.recovery.action === 'select_verifier') {
        if (!Number.isSafeInteger(verifierModelId) || verifierModelId < 1) {
            throw Object.assign(new Error('请明确选择本次核验模型。'), { status: 400 });
        }
        const model = await require('./models').getRunnableModelForUserAsync(verifierModelId, user);
        if (!model || model.secret_error || model.type === 'embedding' || Number(model.id) !== verifierModelId) throw invalid('authorization_required');
        const { getModelContextBudget } = require('./context-budget');
        let context = getModelContextBudget(model, { maxOutputTokens: 800 });
        if (context.unbounded) context = getModelContextBudget(model, { maxOutputTokens: 800, contextWindowTokens: 32768 });
        if (context.inputBudget < prior.recovery.requiredInputTokens) throw invalid('verification_context_limit');
        const identity = require('./agent-model-quality').modelQualityIdentity(model);
        if (!identity) throw invalid('authorization_required');
        verifierBinding = { modelId: verifierModelId, identity };
    } else if (verifierModelId !== undefined) throw invalid();
    await require('./knowledge-run-access').assertRunKnowledgeAccess(run.id, user, { fresh: true });
    if (prior.taskContract?.acceptance?.artifactRequired) await require('./chat-task-verification').assertArtifactsCurrent(run.id, user);
    if (prior.recovery?.action === 'reauthorize') {
        const model = await require('./models').getRunnableModelForUserAsync(prior.recovery.verifierBinding?.modelId || run.chosen_model_id || run.model_id, user);
        if (!model || model.secret_error) throw invalid('authorization_required');
        await require('./agent-knowledge-boundary').assertAgentKnowledgeCurrent({ run, user });
    }
    await require('./chat-task-continuation').assertRemainingTaskBudget(run, user);
    await store.transaction(async trx => {
        const row = await store.lockRun(trx, run.id, user.id);
        const metadata = getRunMetadata(row);
        const recovery = metadata.recovery;
        if (!row || row.deleted_at || row.status !== 'needs_input' || !['reverify', 'reauthorize', 'select_verifier'].includes(recovery?.action) ||
            recovery.token !== token || recovery.revision !== metadata.taskContract?.revision) throw invalid();
        assertVersion(metadata);
        const payload = await store.readCandidate(run, recovery, trx);
        if (!payload || digest(payload) !== recovery.payloadDigest || payload.scope !== scopeDigest(metadata)) throw invalid();
        await checkInputs(run, recovery, trx);
        if (metadata.taskTransactionId) {
            const current = await require('./agent-task-transactions').resumeTaskTransactionAfterInput(metadata.taskTransactionId, user, metadata.taskContract, trx, { requireWaiting: true });
            if (current.runId !== run.id || current.status !== 'executing') throw invalid('external_review');
        }
        assertAgentRunStatusTransition(row.status, 'queued');
        if (recovery.action === 'select_verifier') {
            if (!verifierBinding || recovery.requiredInputTokens !== prior.recovery.requiredInputTokens) throw invalid();
            recovery.verifierBinding = verifierBinding;
        }
        if (!await store.queueVerification(trx, run, recovery)) throw invalid();
    });
}

async function resumeExecutionAfterInput(run, user, metadata, context, target, recordWorkspaceResume, replacement) {
    return store.transaction(async trx => {
        if (metadata.workspaceTurn) {
            const workspace = require('../repositories/workspace-turns');
            const binding = await workspace.session(user.id, run.session_id, trx);
            if (binding !== require('./workspace-project-bindings').targetKey(target)) throw invalid('authorization_required');
            const { view } = await require('./workspace-actions').state(user.id, run.session_id, binding, target.activationId, run.id, trx);
            if (!(replacement ? view.action === 'replace_materials' : ['resume','repair'].includes(view.action)) || await workspace.active(trx, { userId: user.id, sessionId: run.session_id })) throw invalid();
        }
        const row = await store.lockRun(trx, run.id, user.id);
        if (!row || row.deleted_at || row.status !== 'needs_input') return false;
        const current = getRunMetadata(row);
        assertVersion(current);
        if (scopeDigest(current) !== scopeDigest(metadata) || (current.recovery && !(replacement ? current.recovery.action === 'replace_materials' : ['resume', 'repair'].includes(current.recovery.action)))) throw invalid();
        if (await store.unresolvedOperation(run.id, trx)) throw invalid('receipt_unknown');
        const patch = { resumeContext: context, ...(target ? { workspaceTarget: target, approvalGrants: [], approvedTools: [], approvedApprovalKeys: [] } : {}) };
        if (replacement) {
            if (!current.workspaceTurn || current.recovery?.action !== 'replace_materials' || !replacement.length) throw invalid();
            patch.taskContract = { ...current.taskContract, revision: current.taskContract.revision + 1 };
            patch.verificationPolicy = { ...current.verificationPolicy, revision: patch.taskContract.revision };
            patch.workspaceTurn = { ...current.workspaceTurn, modelId: run.model_id, attachments: replacement };
            patch.workspaceReadConsent = null;
            await store.discardCandidate(trx, run.id);
        }
        if (current.recovery?.action === 'repair') patch.recovery = current.recovery;
        if (current.taskTransactionId) {
            const task = await require('./agent-task-transactions').resumeTaskTransactionAfterInput(current.taskTransactionId, user, patch.taskContract || current.taskContract, trx);
            if (task.runId !== run.id) throw invalid();
            patch.taskTransactionStatus = task.status;
        }
        assertAgentRunStatusTransition(row.status, 'queued');
        const changed = await store.resumeExecution(trx, run.id, user.id, patch, Number(context.latestStepIndex || 0));
        if (changed && metadata.workspaceTurn) await recordWorkspaceResume?.(trx);
        return changed;
    });
}

async function loadCandidate(run) {
    const metadata = getRunMetadata(run);
    assertVersion(metadata);
    const recovery = metadata.recovery;
    if (recovery?.phase !== 'queued' || recovery.revision !== metadata.taskContract.revision) throw invalid();
    const payload = await store.readCandidate(run, recovery);
    if (!payload || digest(payload) !== recovery.payloadDigest || payload.scope !== scopeDigest(metadata)) throw invalid();
    await checkInputs(run, recovery);
    return payload;
}

async function cancelRecovery(trx, runId, user) {
    const row = await store.lockRun(trx, runId, user.id);
    const metadata = getRunMetadata(row);
    if (row?.status !== 'cancelled') throw invalid();
    if (metadata.verificationPolicy?.version !== 1 || (metadata.recovery && metadata.recovery.version !== 1)) return;
    await store.discardCandidate(trx, runId);
    const pending = await store.unresolvedOperation(runId, trx);
    const transactions = require('./agent-task-transactions');
    const task = metadata.taskTransactionId && await transactions.getTaskTransactionForUser(metadata.taskTransactionId, user, trx, { forUpdate: true });
    if (task && task.runId !== runId) throw invalid();
    const unresolved = task?.effects.some(effect => ['executing','committed','failed','compensation_pending'].includes(effect.status));
    let status = task?.status;
    if (!unresolved && ['planned','executing'].includes(status)) {
        await transactions.transitionTaskTransaction(task.id, user, 'cancelled', { executor: trx, failureReason: '用户停止运行' });
        status = 'cancelled';
    }
    const review = Boolean(pending || unresolved);
    const recovery = { version: 1, revision: metadata.taskContract?.revision, phase: 'stopped',
        action: review ? 'review_receipt' : 'none', waiting: review ? 'receipt' : '', reason: review ? 'receipt_unknown' : 'stopped',
        ...(pending ? { checkpointId: pending.checkpoint_id, operationKey: pending.operation_key, tool: pending.tool_name, interrupted: true } : {}) };
    await store.writeRecovery(trx, runId, recovery, status);
}

async function suspendRecovery(run, reason, { staleBefore, pause = false, lost = false } = {}) {
    const transactions = require('./agent-task-transactions');
    return store.transaction(async trx => {
        const row = await store.lockRun(trx, run.id, run.user_id);
        if (!row || row.deleted_at || !['queued', 'running', 'verifying', 'planning', 'executing', 'observing', 'diagnosing', 'replanning', 'resuming'].includes(row.status)) return false;
        if (staleBefore) {
            if (row.status !== run.status || (row.last_heartbeat_at && new Date(row.last_heartbeat_at) >= new Date(staleBefore))) return false;
        } else if (!pause && (row.locked_by !== (run.realtimeLeaseOwner || null) ||
            (run.realtimeLeaseOwner && String(row.realtime_lease_epoch) !== String(run.realtimeLeaseEpoch)))) return false;
        const metadata = getRunMetadata(row);
        const candidate = ['checking', 'queued'].includes(metadata.recovery?.phase) ? metadata.recovery : null;
        const pending = await store.unresolvedOperation(run.id, trx);
        if (pending) reason = 'receipt_unknown';
        if (metadata.verificationPolicy?.version !== 1 || (metadata.recovery && metadata.recovery.version !== 1)) {
            // 未知记录只读保留。旧工作线程不能将它重写成自己可执行的版本。
            return Boolean(await store.holdUnsupported(trx, run.id, messages.unsupported_policy));
        }
        if (!candidate && !reason && (pause || metadata.workspaceTurn && (staleBefore || lost))) reason = 'execution_paused';
        if (!reason && !candidate && row.status !== 'verifying') return false;
        reason ||= 'verification_interrupted';
        const report = { outcomeStatus: 'needs_input', reason, semanticVerification: { passed: false, reason } };
        const user = { id: run.user_id };
        const task = metadata.taskTransactionId && await transactions.getTaskTransactionForUser(metadata.taskTransactionId, user, trx, { forUpdate: true });
        if (task && task.runId !== run.id) throw invalid();
        const decision = recoveryDecision(report, candidate, task?.effects);
        if (decision.action === 'resume') await store.discardCandidate(trx, run.id);
        if (pause && decision.waiting !== 'receipt' && reason !== 'unsupported_policy') {
            decision.waiting = 'paused';
            decision.message = '任务已暂停，已有结果已保留。';
            if (!candidate) decision.action = 'resume';
        }
        const recovery = { ...candidate, version: 1, phase: 'waiting', revision: metadata.taskContract?.revision,
            ...decision, token: candidate && ['reverify', 'reauthorize'].includes(decision.action) ? randomUUID() : null };
        if (pending) {
            recovery.interrupted = Boolean(staleBefore || lost);
            recovery.operationKey = pending.operation_key;
            recovery.checkpointId = pending.checkpoint_id;
            recovery.tool = pending.tool_name;
        }
        let status = task?.status;
        if (['executing','verifying'].includes(status)) {
            const updated = await transactions.recordTaskTransactionVerification(task.id, user, report, trx);
            status = updated.status;
        }
        assertAgentRunStatusTransition(row.status, 'needs_input');
        return Boolean(await store.suspend(trx, run.id, recovery, Boolean(staleBefore || lost), status));
    });
}

async function reviewOperation(runId, user, input = {}) {
    const { checkpointId, conclusion, evidence } = input || {};
    if (typeof checkpointId !== 'string' || !checkpointId || checkpointId.length > 128 ||
        !['committed', 'not_committed'].includes(conclusion) || typeof evidence !== 'string' ||
        evidence.trim().length < 12 || evidence.length > 2000) {
        throw Object.assign(new Error('请选择核对结论，并提供 12 至 2000 个字符的外部状态证据摘要。'), { status: 400 });
    }
    await require('./knowledge-run-access').assertRunKnowledgeAccess(runId, user, { fresh: true });
    return store.transaction(async trx => {
        const locked = await store.lockRun(trx, runId, user.id);
        if (!locked || locked.deleted_at) throw Object.assign(new Error('任务不存在。'), { status: 404 });
        const metadata = getRunMetadata(locked);
        assertVersion(metadata);
        const { recovery } = metadata;
        if (!['needs_input', 'cancelled'].includes(locked.status) || recovery?.action !== 'review_receipt' ||
            recovery.checkpointId !== checkpointId) throw invalid();
        const pending = await store.unresolvedOperation(runId, trx);
        if (!pending || pending.checkpoint_id !== checkpointId || pending.operation_key !== recovery.operationKey) throw invalid();
        if (pending.status === 'pending' && (locked.lease_current || (!recovery.interrupted && !pending.overdue))) {
            throw Object.assign(new Error('原调用可能仍在运行，请先确认执行器已经退出。'), { status: 409 });
        }
        const review = { conclusion, evidence: evidence.trim(), reviewedAt: new Date().toISOString(), reviewedByUserId: user.id };
        if (!await store.recordReceiptReview(trx, runId, pending, review)) {
            throw Object.assign(new Error('该调用仍可能在执行，请等执行器退出并重新核对。'), { status: 409 });
        }
        const hasMore = await advanceReceiptReview(trx, runId, locked, pending.operation_key, true);
        return { conclusion, hasMore };
    });
}

// 迟到的真实回执可能早于人工核对返回。仅更新待核对项，禁止自动恢复或追认交付。
async function advanceReceiptReview(trx, runId, locked, operationKey, manual = false) {
    if (!locked || !['needs_input','cancelled'].includes(locked.status)) return false;
    const { recovery } = getRunMetadata(locked);
    if (recovery?.version !== 1 || recovery.action !== 'review_receipt' || recovery.operationKey !== operationKey) return false;
    const next = await store.unresolvedOperation(runId, trx);
    if (next) {
        await store.writeRecovery(trx, runId, { ...recovery, operationKey: next.operation_key, checkpointId: next.checkpoint_id, tool: next.tool_name });
    } else {
        const stopped = locked.status === 'cancelled';
        const message = manual ? '已保存人工核对结论。' : '原操作已返回，已更新检查点。';
        await store.writeRecovery(trx, runId, { version: 1, phase: stopped ? 'stopped' : 'waiting', revision: recovery.revision,
            action: 'none', reason: manual ? 'receipt_reviewed' : 'receipt_received', waiting: 'content',
            message: message + (stopped ? '任务保持停止。' : '任务尚未通过核验，请核对原始结果。') });
    }
    return Boolean(next);
}

module.exports = { advanceReceiptReview, cancelRecovery, resumeExecutionAfterInput, reviewOperation, assertExecutionCurrent, assertDeliveryCurrent, suspendRecovery, assertVersion, prepareCandidate, verifyCandidate, finishRecovery, requestVerification, loadCandidate, checkCandidate, invalid };
