'use strict';

function createAgentRunErrorHandler(deps = {}) {
    const {
        requeueAgentRunAfterLeaseLoss, execute, getBeijingTimestamp, enqueueAgentRun, finalizeTerminalRun, instanceId, logger,
        updateRun, getRunStatus, isRunCancelled, continueRunFromCheckpoint, synthesizeFinalAnswer,
        getRunMetadata = require('./metadata').getRunMetadata, normalizePositiveInt, buildAgentResumeContext, calculateAgentRetryDelayMs,
        setRunMetadata = async () => {}, recordRunRetryReason, listSteps, insertStep, getRunUser, createAgentNotification,
        loadRetryRow, TERMINAL_STATUSES, verifyAgentOutcome
    } = deps;

    async function handle(error, context = {}) {
        const { runId, user, runForSummary, modelCfgForSummary, observations = [], taskBudget, signal, markExecutionLeaseLost } = context;
        const e = signal?.aborted && signal.reason instanceof Error ? signal.reason : error;
        const metadata = runForSummary && getRunMetadata(runForSummary);
        const managed = metadata?.verificationPolicy || metadata?.recovery;
        if (e.code === 'AGENT_RUN_LEASE_LOST') {
            if (managed) {
                markExecutionLeaseLost?.();
                if (await require('../agent-verification-recovery').suspendRecovery(runForSummary, null, { lost: true })) return;
            }
            // 持久化取消状态和租约归属为准。旧实例失去执行权后不能提交结果；
            // 仍归属本实例的任务会安全回到队列。
            markExecutionLeaseLost?.();
            await requeueAgentRunAfterLeaseLoss({ execute, getTimestamp: getBeijingTimestamp, enqueueAgentRun, finalizeTerminalRun, instanceId, runId, epoch: runForSummary?.realtimeLeaseEpoch, error: e })
                .catch(error => logger.warn({ runId, err: error.message }, '执行租约失效后的安全回队失败'));
            return;
        }
        if (e.code === 'AGENT_RUN_CANCELLED' || e.code === 'AGENT_RUN_PAUSED') {
            return;
        }
        if (e.code === 'AGENT_APPROVAL_REQUIRED') {
            await updateRun(runId, { last_heartbeat_at: getBeijingTimestamp(), updated_at: getBeijingTimestamp() });
            return;
        }
        logger.error({ err: e.message, runId }, '智能体运行失败');
        const currentStatus = await getRunStatus(runId);
        if (e.code === 'AGENT_USER_REVOKED' || currentStatus === 'cancelled'
            || (e.code === 'BLENDER_CANCELLED' && metadata?.chatBridge?.modelingScene?.still && currentStatus === 'executing')) {
            if (currentStatus !== 'cancelled' && currentStatus !== 'deleted') {
                await updateRun(runId, {
                    status: 'cancelled',
                    error_message: e.message,
                    cancelled_at: getBeijingTimestamp(),
                    completed_at: getBeijingTimestamp(),
                    updated_at: getBeijingTimestamp()
                });
            }
            return;
        }
        // 暂停、审批、提交和终态已经接管控制权，旧执行器的迟到异常不能重新排队。
        if (TERMINAL_STATUSES.has(currentStatus) || ['needs_input', 'approval_required', 'awaiting_approval', 'waiting_approval', 'awaiting_commit'].includes(currentStatus)) return;
        const modelTimeout = metadata?.workspaceTurn && !signal?.aborted && currentStatus === 'planning' &&
            (['AGENT_MODEL_FIRST_RESPONSE_TIMEOUT','AGENT_MODEL_STREAM_IDLE','ETIMEDOUT','ECONNABORTED','ERR_CANCELED'].includes(e.code) ||
                e.code === 'AGENT_TIMEOUT' && /规划/.test(e.message));
        if (modelTimeout && taskBudget && observations.some(o => o.tool === 'mcp.0.workspace.patch' && !o.error)) {
            if (await continueRunFromCheckpoint({ run: runForSummary, runId, user, taskBudget, error: e, reason: 'timeout' })) return;
            if (taskBudget.snapshot?.().tripped == null) {
                await require('../agent-verification-recovery').suspendRecovery(runForSummary, 'execution_paused');
                await deps.publishAgentRunEvent?.(runId, 'updated');
                return;
            }
        }
        const invalidMaterials = metadata?.workspaceTurn?.attachments?.length &&
            ['CHAT_SOURCE_REVOKED','CHAT_VISION_UNSUPPORTED','WORKSPACE_CONTEXT_LIMIT','WORKSPACE_ATTACHMENT_TYPE','WORKSPACE_IMAGE_LIMIT'].includes(e.code);
        const stoppedFor = managed && (invalidMaterials ? 'workspace_materials' : e.code === 'AGENT_NO_PROGRESS' || e.details?.key === 'max_consecutive_errors'
            ? 'no_progress' : ['AGENT_BUDGET_EXCEEDED', 'AGENT_BUDGET_PERSIST_FAILED', 'AGENT_TIMEOUT'].includes(e.code)
                ? 'budget_exceeded' : ['KNOWLEDGE_SOURCE_UNAVAILABLE', 'SKILL_RESOURCE_UNAVAILABLE', 'KNOWLEDGE_SCOPE_DENIED', 'CHAT_SOURCE_REVOKED'].includes(e.code)
                    ? 'source_revoked' : ['AGENT_APPROVAL_STALE', 'AGENT_APPROVAL_EXPIRED', 'AGENT_DISCOVERY_SCOPE_REVOKED'].includes(e.code)
                        ? 'authorization_required' : '');
        if (managed && (stoppedFor || currentStatus === 'verifying' || metadata.recovery?.phase === 'queued' || e.code === 'AGENT_VERIFICATION_BLOCKED'
            || await require('../../repositories/agent-verification-candidates').unresolvedOperation(runId))) {
            const reason = e.reason || stoppedFor || 'verification_interrupted';
            if (taskBudget && ['budget_exceeded', 'no_progress'].includes(reason)) await setRunMetadata(runId, { budgetStop: taskBudget.stopSummary(reason) });
            if (await require('../agent-verification-recovery').suspendRecovery(runForSummary, reason)) {
                await deps.publishAgentRunEvent?.(runId, 'updated');
            }
            return;
        }
        if (runForSummary && require('../chat-blender').isBlenderChat(getRunMetadata(runForSummary).chatBridge)) {
            const message = e.blenderMessage || 'Blender 操作未完成。请检查本机结果和授权后重新发送要求。';
            await updateRun(runId, { status: 'error', error_message: message, final_answer: message,
                completed_at: getBeijingTimestamp(), updated_at: getBeijingTimestamp() });
            return;
        }
        if (runForSummary && require('../workspace-project-bindings').workspaceInterrupted(e) && getRunMetadata(runForSummary)?.workspaceTarget) {
            await updateRun(runId, { status: 'needs_input', error_message: e.message, updated_at: getBeijingTimestamp() });
            await insertStep(runId, (await listSteps(runId)).length + 1, { type: 'control', title: '等待设备或人工核对工作树',
                status: 'error', output: { reasonCode: e.code } });
            return;
        }
        if (e.code === 'MODEL_ADMIN_STOPPED') {
            await updateRun(runId, { status: 'needs_input', error_message: e.message, updated_at: getBeijingTimestamp() });
            await insertStep(runId, (await listSteps(runId)).length + 1, { type: 'control', title: '模型请求已由管理员停止',
                status: 'error', output: { reasonCode: e.code } });
            return;
        }
        const gapError = e.code === 'AGENT_BUDGET_EXCEEDED' && e.details?.key === 'max_consecutive_errors'
            ? Object.assign(new Error('连续工具调用未成功，已停止重复调用。'), { code: 'AGENT_NO_PROGRESS' }) : e;
        if (runForSummary && await require('../agent-capability-fallback').finishCapabilityFallback({ run: runForSummary, runId, user, modelCfg: modelCfgForSummary,
            observations, error: gapError, budget: taskBudget, signal }, { ...deps, assertRunNotCancelled: deps.assertRunNotCancelled })) return;
        if (['KNOWLEDGE_SOURCE_UNAVAILABLE', 'KNOWLEDGE_SCOPE_DENIED', 'AGENT_DISCOVERY_SCOPE_REVOKED', 'AGENT_APPROVAL_STALE', 'AGENT_APPROVAL_EXPIRED'].includes(e.code)) {
            await updateRun(runId, { status: 'needs_input', final_answer: '', error_message: e.message, updated_at: getBeijingTimestamp() });
            await insertStep(runId, (await listSteps(runId)).length + 1, { type: 'control', title: '资料或授权需要重新确认',
                status: 'error', output: require('../tool-chain-status').failureStage(e) });
            return;
        }
        if (['AGENT_NO_PROGRESS', 'AGENT_BUDGET_PERSIST_FAILED'].includes(e.code)) {
            if (taskBudget) await setRunMetadata(runId, { budgetStop: taskBudget.stopSummary(e.code) });
            await updateRun(runId, { status: 'needs_input', error_message: e.message, updated_at: getBeijingTimestamp() });
            await insertStep(runId, (await listSteps(runId)).length + 1, { type: 'control', title: '任务暂停等待处理', status: 'error', output: { reasonCode: e.code } });
            return;
        }
        if (['AGENT_BUDGET_EXCEEDED', 'AGENT_TIMEOUT', 'AGENT_FINALIZATION_REQUIRED'].includes(e.code)) {
            if (['AGENT_TIMEOUT', 'AGENT_FINALIZATION_REQUIRED'].includes(e.code) && !signal?.aborted && runForSummary && await continueRunFromCheckpoint({ run: runForSummary, runId, user, taskBudget, error: e, reason: 'timeout' })) {
                return;
            }
            if (taskBudget) taskBudget.phase = 'finalization';
            if (taskBudget) await setRunMetadata(runId, { budgetStop: taskBudget.stopSummary(e.code === 'AGENT_BUDGET_EXCEEDED' ? String(e.details?.key || e.code) : e.code) });
            const isModelRequestTimeout = /(?:智能体规划|流式工具规划|final summary|escalated final summary)执行超时/i.test(String(e.message || ''));
            const reason = e.code === 'AGENT_FINALIZATION_REQUIRED' ? '已保留结果整理与核验额度，以下为已完成的部分结果。' : e.code === 'AGENT_TIMEOUT'
                ? (isModelRequestTimeout
                    ? '模型响应超过单次调用时限，以下为已完成的部分结果。'
                    : '任务已达到运行时间上限，以下为已完成的部分结果。')
                : '任务已达到预算上限，以下为已完成的部分结果。';
            let answer = '';
            const tokenBudgetExhausted = taskBudget && taskBudget.counts.tokens_total >= taskBudget.limits.max_tokens_total;
            if (!signal?.aborted && modelCfgForSummary && runForSummary && !tokenBudgetExhausted) {
                try {
                    answer = await synthesizeFinalAnswer(modelCfgForSummary, runForSummary.goal, observations, user, runId, {
                        budget: taskBudget, signal, allowBudgetExceeded: true,
                        ...require('../agent-skill-contract').skillPromptContext(getRunMetadata(runForSummary)),
                        chatAgent: getRunMetadata(runForSummary).chatBridge
                    });
                } catch (summaryError) {
                    logger.warn({ runId, err: summaryError.message }, '资源受限后的部分结果总结失败');
                }
            }
            if (!String(answer || '').trim()) {
                answer = observations.length
                    ? `已完成 ${observations.length} 项执行观察，但未能生成完整总结。`
                    : '任务在产生可用总结前被中止。';
            }
            if (managed) {
                await require('./run-delivery').finishLimitedDelivery({ run: runForSummary, user, observations, answer, warning: reason, signal, budget: taskBudget }, deps);
                return;
            }
            if (verifyAgentOutcome && runForSummary) {
                const verification = await verifyAgentOutcome({ runId, run: runForSummary, user, answer, observations, partial: true, reason, budget: taskBudget });
                answer = require('../knowledge-output-guard').safeFinalAnswer(answer, verification);
            }
            if (!TERMINAL_STATUSES.has(currentStatus)) {
                await updateRun(runId, {
                    status: 'completed_with_errors',
                    final_answer: `${reason}\n\n${answer}`,
                    error_message: e.message || reason,
                    completed_at: getBeijingTimestamp(),
                    last_heartbeat_at: getBeijingTimestamp(),
                    updated_at: getBeijingTimestamp()
                });
                await createAgentNotification(user.id, runId, 'warning', '任务已生成部分结果', reason);
            }
            return;
        }
        if (currentStatus === 'cancelled' || currentStatus === 'deleted' || isRunCancelled(runId)) {
            return;
        }
        const retryRow = await loadRetryRow(runId);
        const retryLimit = normalizePositiveInt(retryRow?.retry_limit, 0, 0, 5);
        const retryCount = normalizePositiveInt(retryRow?.retry_count, 0, 0, 99);
        if (retryCount < retryLimit && !['AGENT_BUDGET_EXCEEDED', 'AGENT_TIMEOUT', 'AGENT_INVALID_STATUS_TRANSITION', 'AGENT_HOOK_DENIED', 'INSUFFICIENT_QUOTA', 'CONTEXT_LENGTH_EXCEEDED', 'SKILL_INSTRUCTIONS_LIMIT'].includes(e.code)) {
            const resumeContext = await buildAgentResumeContext(runId);
            const retryAttempt = retryCount + 1;
            const retryDelayMs = calculateAgentRetryDelayMs(retryAttempt);
            const retryAfter = getBeijingTimestamp(new Date(Date.now() + retryDelayMs));
            if (!managed) await setRunMetadata(runId, { resumeContext });
            await recordRunRetryReason(runId, {
                attempt: retryAttempt,
                limit: retryLimit,
                code: e.code || '',
                error: e.message,
                retryAfter,
                retryDelayMs
            });
            const retryFields = {
                status: 'queued',
                error_message: e.message,
                retry_count: retryAttempt,
                retry_after: retryAfter,
                resume_from_step: Number(resumeContext.latestStepIndex || 0),
                updated_at: getBeijingTimestamp()
            };
            if (managed) {
                if (!await require('./run-continuation').requeueExecution(runForSummary, currentStatus, retryFields, { resumeContext }, deps)) return;
            } else await updateRun(runId, retryFields);
            await insertStep(runId, (await listSteps(runId)).length + 1, {
                type: 'control',
                title: `任务失败重试：${retryCount + 1}/${retryLimit}`,
                output: { error: e.message }
            });
            // 重新拉取用户，避免复用运行开始时捕获的过期用户对象（运行中用户可能被禁用或修改）
            enqueueAgentRun(runId, (await getRunUser(runId)) || user, { retryAfter });
            return;
        }
        const latestStatus = await getRunStatus(runId);
        if (TERMINAL_STATUSES.has(latestStatus)) return;
        await updateRun(runId, {
            status: 'error',
            error_message: e.message,
            completed_at: getBeijingTimestamp(),
            last_heartbeat_at: getBeijingTimestamp(),
            updated_at: getBeijingTimestamp()
        });
        await createAgentNotification(user.id, runId, 'error', '智能体运行失败', e.message);
    }

    return { handle };
}

module.exports = { createAgentRunErrorHandler };

