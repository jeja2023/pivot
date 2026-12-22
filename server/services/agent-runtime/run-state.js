function createRunState(deps = {}) {
const {
    crypto,
    queryOne,
    execute,
    logger,
    getBeijingTimestamp,
    getAgentRunTitle,
    getRunMetadata,
    assertAgentRunStatusTransition,
    canTransitionAgentRunStatus,
    TERMINAL_STATUSES,
    releaseChildRunReservation,
    persistAgentRunChatResult,
    deliverChannelGatewayRunResult,
    deliverGoalRunResult,
    recordCollaboratorCompletion,
    recordAgentRunOutcome,
    recordFirstTaskTerminal,
    recordAgentEvent,
    dispatchPreLifecycleHook = async () => null,
    dispatchPostLifecycleHook = async () => null,
    publishUserEvent,
    parseJsonObject,
    updateAgentRunMetadataWithRetry: updateMetadata
} = deps;

async function finalizeTerminalRun(runId, targetStatus) {
    if (!TERMINAL_STATUSES.has(targetStatus)) return;
    try { await releaseChildRunReservation(runId); } catch (resourceError) {
        logger.warn({ runId, err: resourceError.message }, 'Agent 子运行资源预留释放失败');
    }
    try { await persistAgentRunChatResult(runId); } catch (chatBridgeError) {
        logger.error({ runId, err: chatBridgeError.message }, 'Agent 聊天结果回写失败');
    }
    if (targetStatus !== 'deleted' && typeof deliverChannelGatewayRunResult === 'function') {
        try { await deliverChannelGatewayRunResult(runId, targetStatus); } catch (gatewayError) {
            // 运行结果已经持久化；渠道投递故障交给持久 outbox 重试，不能回滚终态。
            logger.error({ runId, err: gatewayError.message }, 'Agent 渠道结果投递入队失败');
        }
    }
    if (targetStatus !== 'deleted' && typeof deliverGoalRunResult === 'function') {
        try { await deliverGoalRunResult(runId, targetStatus); } catch (goalDeliveryError) {
            logger.error({ runId, err: goalDeliveryError.message }, '持续目标结果投递入队失败');
        }
    }
    if (targetStatus !== 'deleted' && typeof recordCollaboratorCompletion === 'function') {
        try { await recordCollaboratorCompletion(runId, targetStatus); } catch (collaborationError) {
            logger.error({ runId, err: collaborationError.message }, 'Agent 协作完成消息投递失败');
        }
    }
    if (targetStatus !== 'deleted') {
        try { await recordAgentRunOutcome(runId, targetStatus); } catch (feedbackError) {
            logger.warn({ runId, err: feedbackError.message }, 'Agent 结果反馈基线写入失败');
        }
        try { await recordFirstTaskTerminal?.(runId, targetStatus); } catch (experienceError) {
            logger.warn({ runId, err: experienceError.message }, 'Agent 首任务体验事件写入失败');
        }
    }
    if (targetStatus !== 'deleted') {
        try {
            const user = await getRunUser(runId);
            await dispatchPostLifecycleHook({
                eventType: 'run.finished',
                user,
                run: { id: runId, user_id: user?.id || null },
                payload: { runId, status: targetStatus },
                eventKey: `lifecycle:run.finished:${runId}:${targetStatus}`
            });
        } catch (hookError) {
            // 运行终态已经落库；后置 Hook 不可逆转已经发生的状态。
            logger.warn({ runId, err: hookError.message }, 'Agent 完成后置 Hook 审计失败');
        }
    }
}

async function assertRunStartHookAllowsTransition(run, currentStatus, targetStatus) {
    if (targetStatus !== 'planning' || !['queued', 'resuming'].includes(currentStatus)) return;
    const user = await getRunUser(run.id);
    const outcome = await dispatchPreLifecycleHook({
        eventType: 'run.started',
        user,
        run: { id: run.id, user_id: user?.id || null, run_mode: run.run_mode || '' },
        payload: {
            run: { id: run.id, run_mode: run.run_mode || '' },
            from: currentStatus,
            to: targetStatus
        },
        eventKey: `lifecycle:run.started:${run.id}:${currentStatus}->${targetStatus}`
    });
    if (outcome?.denied) {
        const blocking = outcome.blocking || {};
        const error = new Error(`生命周期 Hook「${blocking.hookName || blocking.hookId || 'unknown'}」拒绝了当前运行启动。`);
        error.code = 'AGENT_HOOK_DENIED';
        error.category = 'policy';
        error.hook = blocking;
        throw error;
    }
}

async function startClaimedRun(run, user, execution = {}) {
    if (run.status !== 'running') return;
    const eventKey = `lifecycle:run.started:${run.id}:attempt:${execution.leaseEpoch || run.realtime_lease_epoch || run.started_at || 'initial'}`;
    const request = { eventType: 'run.started', user, run,
        payload: { run: { id: run.id, run_mode: run.run_mode || '' }, from: 'running', to: 'planning' }, eventKey: `${eventKey}:pre` };
    const outcome = await dispatchPreLifecycleHook(request);
    if (outcome?.denied) {
        throw Object.assign(new Error('生命周期启动检查拒绝了本次任务，请检查 Hook 策略后重试。'), { code: 'AGENT_HOOK_DENIED', category: 'policy', hook: outcome.blocking });
    }
    // 后置失败不能改变已通过的接纳决定，后续动作仍需各自的权限和审批。
    try { await dispatchPostLifecycleHook({ ...request, payload: { runId: run.id, from: 'running', to: 'planning' }, eventKey: `${eventKey}:post` }); }
    catch (error) { logger.warn({ runId: run.id, err: error.message }, 'Agent 开始后置 Hook 审计失败'); }
}

async function updateRun(runId, fields = {}, maxRetries = 3) {
    const allowed = [
        'status', 'final_answer', 'error_message', 'completed_at', 'updated_at', 'title',
        'cancelled_at', 'deleted_at', 'deleted_by_user', 'delete_reason', 'started_at',
        'last_heartbeat_at', 'priority', 'run_mode', 'tool_policy', 'tool_allowlist',
        'approval_policy', 'timeout_ms', 'tool_timeout_ms', 'retry_limit', 'retry_count', 'retry_after',
        'max_token_budget', 'export_count', 'template_id', 'schedule_id', 'context_config', 'chosen_model_id',
        'resume_from_step', 'metadata', 'locked_by', 'lock_expires_at',
        'input_tokens', 'output_tokens', 'total_tokens', 'budget_config', 'usage_stats', 'network_policy'
    ];
    const entries = Object.entries(fields).filter(([key]) => allowed.includes(key));
    if (entries.length === 0) return 0;
    const statusEntry = entries.find(([key]) => key === 'status');
    const targetStatus = statusEntry ? statusEntry[1] : null;
    const finalAnswerEntry = entries.find(([key]) => key === 'final_answer');
    if (finalAnswerEntry && typeof finalAnswerEntry[1] === 'string' && !finalAnswerEntry[1].startsWith('已使用个人经验：')) {
        const metadataRow = await queryOne('SELECT metadata FROM agent_runs WHERE id = ?', [runId]);
        const metadata = getRunMetadata(metadataRow || {});
        if (metadata.learnedSkillAuto === true && String(metadata.skillTitle || '').trim()) {
            finalAnswerEntry[1] = `已使用个人经验：${String(metadata.skillTitle).trim().slice(0, 120)}\n\n${finalAnswerEntry[1]}`;
        }
    }

    for (let attempt = 0; attempt < maxRetries; attempt++) {
        let currentStatus = '';
        let currentRun = null;
        if (statusEntry) {
            currentRun = await queryOne('SELECT status, run_mode FROM agent_runs WHERE id = ?', [runId]);
            currentStatus = currentRun?.status || '';
            assertAgentRunStatusTransition(currentStatus, targetStatus, { runId });
            await assertRunStartHookAllowsTransition({ id: runId, run_mode: currentRun?.run_mode || '' }, currentStatus, targetStatus);
        }
        const set = entries.map(([key]) => `${key} = ?`).join(', ');
        const where = statusEntry ? 'WHERE id = ? AND status = ?' : 'WHERE id = ?';
        const params = [...entries.map(([, value]) => value), runId];
        if (statusEntry) params.push(currentStatus);
        const changes = await execute(`UPDATE agent_runs SET ${set} ${where}`, params);
        if (changes > 0) {
            if (entries.some(([key]) => [
                'status',
                'final_answer',
                'error_message',
                'completed_at',
                'cancelled_at',
                'deleted_at',
                'last_heartbeat_at'
            ].includes(key))) {
                await publishAgentRunEvent(runId, 'updated');
            }
            if (statusEntry) {
                if (currentStatus !== targetStatus) {
                    try {
                        await recordAgentEvent({
                            runId,
                            type: ['approval_required', 'waiting_approval', 'awaiting_approval', 'awaiting_commit'].includes(targetStatus)
                                ? 'run.paused'
                                : ['resuming'].includes(targetStatus)
                                    ? 'run.resumed'
                                    : ['completed', 'completed_with_errors', 'partial', 'error', 'failed', 'cancelled'].includes(targetStatus)
                                        ? 'run.completed'
                                        : 'run.status_changed',
                            payload: { from: currentStatus, to: targetStatus },
                            eventKey: `status:${currentStatus}->${targetStatus}:${crypto.randomUUID()}`
                        });
                    } catch (eventError) {
                        logger.warn({ runId, err: eventError.message }, 'Agent 状态事件写入失败');
                    }
                }
                if (targetStatus === 'planning' && ['queued', 'resuming'].includes(currentStatus)) {
                    try {
                        const user = await getRunUser(runId);
                        await dispatchPostLifecycleHook({
                            eventType: 'run.started',
                            user,
                            run: { id: runId, user_id: user?.id || null },
                            payload: { runId, from: currentStatus, to: targetStatus },
                            eventKey: `lifecycle:run.started:${runId}`
                        });
                    } catch (hookError) {
                        logger.warn({ runId, err: hookError.message }, 'Agent 开始后置 Hook 审计失败');
                    }
                }
                await finalizeTerminalRun(runId, targetStatus);
            }
            return changes;
        }
        if (!statusEntry) return 0;

        const row = await queryOne('SELECT status FROM agent_runs WHERE id = ?', [runId]);
        const latestStatus = row?.status || '';
        if (latestStatus === targetStatus) {
            return 1;
        }
        if (!canTransitionAgentRunStatus(latestStatus, targetStatus)) {
            const error = new Error(`Agent run status changed concurrently: ${currentStatus || '<missing>'} -> ${latestStatus || '<missing>'}`);
            error.code = 'AGENT_STATUS_CONFLICT';
            error.runId = runId;
            throw error;
        }
    }
    return 0;
}

async function updateRunCas(runId, expectedStatuses = [], fields = {}, options = {}) {
    const allowedStatuses = [...new Set((Array.isArray(expectedStatuses) ? expectedStatuses : [expectedStatuses])
        .map(value => String(value || '').trim())
        .filter(Boolean))];
    if (!allowedStatuses.length) return 0;
    const row = await queryOne('SELECT status, run_mode FROM agent_runs WHERE id = ?', [runId]);
    const currentStatus = row?.status || '';
    if (!allowedStatuses.includes(currentStatus)) return 0;
    if (fields.status) assertAgentRunStatusTransition(currentStatus, fields.status, { runId });
    if (fields.status) await assertRunStartHookAllowsTransition({ id: runId, run_mode: row?.run_mode || '' }, currentStatus, fields.status);
    const allowed = [
        'status', 'final_answer', 'error_message', 'completed_at', 'updated_at', 'title',
        'cancelled_at', 'deleted_at', 'deleted_by_user', 'delete_reason', 'started_at',
        'last_heartbeat_at', 'priority', 'run_mode', 'tool_policy', 'tool_allowlist',
        'approval_policy', 'timeout_ms', 'tool_timeout_ms', 'retry_limit', 'retry_count', 'retry_after',
        'max_token_budget', 'export_count', 'template_id', 'schedule_id', 'context_config', 'chosen_model_id',
        'resume_from_step', 'metadata', 'locked_by', 'lock_expires_at',
        'input_tokens', 'output_tokens', 'total_tokens', 'budget_config', 'usage_stats', 'network_policy'
    ];
    const entries = Object.entries(fields).filter(([key]) => allowed.includes(key));
    if (!entries.length) return 0;
    const placeholders = allowedStatuses.map(() => '?').join(', ');
    const set = entries.map(([key]) => key === 'metadata' && options.mergeMetadata
        ? "metadata = COALESCE(metadata, '{}'::jsonb) || ?::jsonb" : `${key} = ?`).join(', ');
    const binding = options.approvalBinding;
    const approvalWhere = binding ? ` AND metadata->'pendingApproval'->>'tool' = ?
        AND COALESCE(metadata->'pendingApproval'->>'inputHash', '') = ?
        AND COALESCE(metadata->'pendingApproval'->>'key', '') = ?
        AND COALESCE(metadata->'pendingApproval'->>'requestedAt', '') = ?` : '';
    const parameters = [...entries.map(([, value]) => value), runId, ...allowedStatuses];
    if (binding) parameters.push(binding.tool || '', binding.inputHash || '', binding.key || '', binding.requestedAt || '');
    const lease = options.leaseBinding;
    const leaseWhere = lease ? ' AND locked_by = ? AND realtime_lease_epoch = ?' : '';
    if (lease) parameters.push(String(lease.owner || ''), String(lease.epoch || '0'));
    const staleWhere = options.staleBefore ? ' AND (last_heartbeat_at IS NULL OR last_heartbeat_at < ?)' : '';
    if (options.staleBefore) parameters.push(options.staleBefore);
    const live = lease && options.requireLiveLease ? ' AND lock_expires_at > clock_timestamp()' : '';
    const safe = options.requireClearOperations ? ` AND deleted_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM agent_run_checkpoints c WHERE c.run_id=agent_runs.id
            AND c.checkpoint_type='tool' AND c.status IN ('pending','uncertain'))` : '';
    const sql = `UPDATE agent_runs SET ${set} WHERE id = ? AND status IN (${placeholders})${approvalWhere}${leaseWhere}${staleWhere}${live}${safe}`;
    // 审批或延时请求和运行必须一起提交。提交之后再发布状态事件和触发终态处理。
    const changes = options.onTransition ? await require('../../db/client').transaction(async trx => {
        const count = await trx.execute(sql, parameters);
        if (count) await options.onTransition(trx);
        return count;
    }) : await execute(sql, parameters);
    if (changes) {
        await publishAgentRunEvent(runId, 'updated');
        if (fields.status) {
            try {
                await recordAgentEvent({
                    runId,
                    type: TERMINAL_STATUSES.has(fields.status) ? 'run.completed' : 'run.status_changed',
                    payload: { from: currentStatus, to: fields.status },
                    eventKey: `status:${currentStatus}->${fields.status}:${crypto.randomUUID()}`
                });
            } catch (eventError) {
                logger.warn({ runId, err: eventError.message }, 'Agent CAS 状态事件写入失败');
            }
            await finalizeTerminalRun(runId, fields.status);
        }
    }
    return changes;
}

async function publishAgentRunEvent(runId, reason = 'updated', extra = {}) {
    const run = await queryOne(`
        SELECT id, user_id, title, goal, status, updated_at, started_at, completed_at, last_heartbeat_at, error_message,
               ${require('../../repositories/agent-delivery-receipts').deliveryRecoverySql} AS recovery, metadata->>'taskTransactionStatus' AS transaction_status
        FROM agent_runs r
        WHERE id = ?
    `, [runId]);
    if (!run) return 0;
    return publishUserEvent(run.user_id, 'agent.run', {
        reason,
        run: {
            id: run.id,
            title: getAgentRunTitle(run),
            goal: run.goal,
            status: run.status,
            ...(run.recovery ? { recovery: require('../agent-verification-policy').recoveryView(run.status, run.recovery, run.transaction_status) } : {}),
            updated_at: run.updated_at,
            started_at: run.started_at,
            completed_at: run.completed_at,
            last_heartbeat_at: run.last_heartbeat_at,
            error_message: run.error_message
        },
        ...extra
    });
}

async function getRunStatus(runId) {
    const row = await queryOne('SELECT status FROM agent_runs WHERE id = ?', [runId]);
    return row?.status || '';
}

async function getRunUser(runId) {
    return await queryOne("SELECT u.id, COALESCE(NULLIF(u.deleted_username, ''), u.username) AS username, u.nickname, u.unit, u.role, r.tenant_id FROM agent_runs r JOIN users u ON u.id = r.user_id WHERE r.id = ? AND COALESCE(u.status, 'active') != 'disabled' AND u.deleted_at IS NULL", [runId]);
}

async function assertRunUserActive(user) {
    const active = await queryOne("SELECT id FROM users WHERE id = ? AND COALESCE(status, 'active') != 'disabled' AND deleted_at IS NULL", [user?.id]);
    if (!active) {
        const err = new Error('任务所属账号已被禁用或删除。');
        err.code = 'AGENT_USER_REVOKED';
        throw err;
    }
}

async function markRunError(runId, message) {
    const currentStatus = await getRunStatus(runId);
    if (!currentStatus || TERMINAL_STATUSES?.has(currentStatus)) {
        return 0;
    }
    const now = getBeijingTimestamp();
    try {
        return await updateRun(runId, {
            status: 'error',
            error_message: message,
            completed_at: now,
            last_heartbeat_at: now,
            updated_at: now
        });
    } catch (error) {
        if (['AGENT_INVALID_STATUS_TRANSITION', 'AGENT_STATUS_CONFLICT'].includes(error?.code)) {
            const latestStatus = await getRunStatus(runId);
            if (!latestStatus || TERMINAL_STATUSES?.has(latestStatus)) {
                logger?.info?.({ runId, status: latestStatus || '<missing>' }, '任务已处于终态，跳过错误状态覆盖');
                return 0;
            }
        }
        throw error;
    }
}

    async function updateRunMetadataWithRetry(runId, transform, maxAttempts = 4) {
        if (typeof updateMetadata === 'function') {
            return updateMetadata(runId, transform, { maxAttempts });
        }
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const row = (await queryOne('SELECT metadata FROM agent_runs WHERE id = ?', [runId])) || {};
            const current = parseJsonObject(row.metadata) || {};
            const next = transform(current);
            const serializedCurrent = JSON.stringify(current);
            const serializedNext = JSON.stringify(next);
            const expectedCurrent = row.metadata == null ? '{}' : (typeof row.metadata === 'string' ? row.metadata : serializedCurrent);
            const changes = await execute(`
                UPDATE agent_runs
                SET metadata = ?, updated_at = ?
                WHERE id = ? AND COALESCE(metadata, '{}') = ?
            `, [serializedNext, getBeijingTimestamp(), runId, expectedCurrent]);
            if (Number(changes || 0) === 1) return next;
        }
        const error = new Error('Agent 运行元数据并发更新冲突，请重试。');
        error.code = 'AGENT_METADATA_CONFLICT';
        throw error;
    }

    async function setRunMetadata(runId, patch = {}) {
        return updateRunMetadataWithRetry(runId, current => ({ ...current, ...patch }));
    }

    function stableWorkflowDelayKey(toolName, _step, input = {}) {
        const hash = crypto.createHash('sha256')
            .update(JSON.stringify(input || {}))
            .digest('hex')
            .slice(0, 16);
        return `${toolName}:standard:${hash}`;
    }

    async function appendRunMetadataList(runId, key, item, limit = 20) {
        return updateRunMetadataWithRetry(runId, current => {
            const list = Array.isArray(current[key]) ? current[key].slice(-(limit - 1)) : [];
            list.push(item);
            return { ...current, [key]: list };
        });
    }

    async function recordRunRetryReason(runId, input = {}) {
        await appendRunMetadataList(runId, 'retryReasons', {
            at: getBeijingTimestamp(),
            attempt: input.attempt || null,
            limit: input.limit || null,
            code: input.code || '',
            reason: input.reason || input.error || 'unknown_error',
            retryAfter: input.retryAfter || null,
            retryDelayMs: Number(input.retryDelayMs || 0) || 0
        });
    }

    return {
        appendRunMetadataList,
        assertRunUserActive,
        finalizeTerminalRun,
        getRunStatus,
        getRunUser,
        markRunError,
        publishAgentRunEvent,
        recordRunRetryReason,
        setRunMetadata,
        updateRunMetadataWithRetry,
        stableWorkflowDelayKey,
        startClaimedRun,
        updateRun,
        updateRunCas
    };
}

module.exports = { createRunState };
