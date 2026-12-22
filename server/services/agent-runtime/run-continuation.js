function runStartedAtMs(run = {}) {
    const parsed = Date.parse(String(run.started_at || run.created_at || '').replace(' ', 'T'));
    return Number.isFinite(parsed) ? parsed : Date.now();
}

function autoContinuationState(run = {}, getRunMetadata) {
    const value = getRunMetadata ? getRunMetadata(run).autoContinuation : run?.metadata?.autoContinuation;
    return value && typeof value === 'object' ? value : {};
}

async function continueRunFromCheckpoint({ run, runId, user, taskBudget = null, error, reason = 'timeout' }, deps = {}) {
    const {
        AGENT_AUTO_CONTINUE_ON_STEP_LIMIT,
        AGENT_AUTO_CONTINUE_ON_TIMEOUT,
        AGENT_MAX_AUTO_CONTINUATIONS,
        AGENT_MAX_TOTAL_RUNTIME_MS,
        TERMINAL_STATUSES,
        getRunMetadata,
        getRunStatus,
        queryOne,
        buildAgentResumeContext,
        getBeijingTimestamp,
        setRunMetadata,
        updateRun,
        listSteps,
        insertStep,
        createAgentNotification,
        enqueueAgentRun
    } = deps;

    if (getRunMetadata?.(run)?.chatBridge?.executionProfile === 'knowledge_qa') return false;
    const snapshot = taskBudget?.snapshot?.() || require('../agent-validators').parseJsonObject(run.usage_stats) || {};
    const policy = require('../agent-round-policy').runRoundPolicy(run);
    const counts = snapshot.counts || {}, progress = snapshot.progress || {};
    const hasNewProgress = Number(progress.count || 0) > Number(snapshot.segment?.startProgress || 0);
    let stopCode = '';
    if (Number(counts.steps || 0) >= policy.totalSteps) stopCode = 'AGENT_TOTAL_ROUND_LIMIT';
    else if (Number(counts.tool_calls || 0) >= Number(snapshot.limits?.max_tool_calls ?? Infinity)) stopCode = 'AGENT_TOTAL_TOOL_LIMIT';
    else if (Number(counts.tokens_total || 0) >= Number(snapshot.limits?.max_tokens_total ?? Infinity)) stopCode = 'AGENT_TOTAL_TOKEN_LIMIT';
    else if (Number(snapshot.elapsed_seconds || 0) >= Number(snapshot.limits?.max_runtime_seconds ?? Infinity) - 30) stopCode = 'AGENT_TOTAL_RUNTIME_LIMIT';
    else if (!hasNewProgress) stopCode = 'AGENT_NO_PROGRESS';
    if (stopCode) {
        await setRunMetadata?.(runId, { continuationStop: { code: stopCode, steps: Number(counts.steps || 0), progressCount: Number(progress.count || 0) } });
        return false;
    }
    const enabled = reason === 'step_limit' ? AGENT_AUTO_CONTINUE_ON_STEP_LIMIT : AGENT_AUTO_CONTINUE_ON_TIMEOUT;
    if (!enabled || AGENT_MAX_AUTO_CONTINUATIONS <= 0) return false;
    const prior = autoContinuationState(run, getRunMetadata);
    const count = Math.max(Number.parseInt(prior.count, 10) || 0, 0);
    const elapsedMs = Math.max(Date.now() - runStartedAtMs(run), 0);
    if (count >= AGENT_MAX_AUTO_CONTINUATIONS || (Number(run.timeout_ms) !== 0 && elapsedMs >= AGENT_MAX_TOTAL_RUNTIME_MS)) return false;
    const currentStatus = await getRunStatus(runId);
    if (TERMINAL_STATUSES.has(currentStatus) || ['needs_input', 'approval_required', 'awaiting_approval', 'waiting_approval', 'awaiting_commit', 'verifying'].includes(currentStatus)) return false;
    // 工具尚未提交时不能立刻续跑：底层进程可能仍在收尾，直接再次执行会制造
    // 重复副作用。幂等工具可由既有恢复机制重放，非幂等工具必须走人工审批。
    const pendingTool = await queryOne(`
        SELECT checkpoint_id FROM agent_run_checkpoints
        WHERE run_id = ? AND checkpoint_type = 'tool' AND (status = 'pending' OR status = 'uncertain')
        ORDER BY step_index DESC, id DESC LIMIT 1
    `, [runId]);
    if (pendingTool) return false;
    const resumeContext = await buildAgentResumeContext(runId);
    if (reason === 'step_limit' && Number(resumeContext.latestStepIndex || 0) <= 0) return false;
    const nextCount = count + 1;
    const resumeFromStep = Math.max(
        Number(run.resume_from_step || 0),
        Number(resumeContext.latestStepIndex || 0),
        0
    );
    const now = getBeijingTimestamp();
    const patch = {
        resumeContext,
        autoContinuation: {
            count: nextCount,
            max: AGENT_MAX_AUTO_CONTINUATIONS,
            totalRuntimeMs: elapsedMs,
            totalRuntimeLimitMs: AGENT_MAX_TOTAL_RUNTIME_MS,
            reason,
            lastReason: String(error?.message || '任务时间片结束').slice(0, 1000),
            lastAt: now
        }
    };
    await taskBudget?.persistUsageSnapshot?.();
    const fields = {
        status: 'queued',
        error_message: '',
        resume_from_step: resumeFromStep,
        last_heartbeat_at: now,
        updated_at: now
    };
    if (deps.updateRunCas && getRunMetadata?.(run)?.verificationPolicy) {
        if (!await requeueExecution(run, currentStatus, fields, patch, deps)) return true;
    } else {
        await setRunMetadata(runId, patch);
        await updateRun(runId, fields);
    }
    const title = reason === 'step_limit' ? '当前时间片达到轮次上限，自动续跑' : '任务时间片结束，自动续跑';
    await insertStep(runId, (await listSteps(runId)).length + 1, {
        type: 'control',
        title: `${title}：${nextCount}/${AGENT_MAX_AUTO_CONTINUATIONS}`,
        output: {
            reason: String(error?.message || ''),
            resumeFromStep,
            checkpointCount: Number(resumeContext.checkpointCount || 0),
            elapsedMs,
            cumulativeRounds: Number(counts.steps || 0),
            totalRoundLimit: policy.totalSteps,
            totalRuntimeLimitMs: AGENT_MAX_TOTAL_RUNTIME_MS
        }
    });
    await createAgentNotification(user.id, runId, 'info', '任务将从安全检查点继续', `${title}，已准备第 ${nextCount} 次自动续跑。`);
    if (taskBudget) taskBudget.requeued = true;
    enqueueAgentRun(runId, user);
    return true;
}

// 只有读取到的活跃状态和原租约仍匹配，才可将检查点和排队决定一起写入。
async function requeueExecution(run, from, fields, patch, deps) {
    if (!['planning', 'running', 'executing', 'observing', 'replanning', 'diagnosing', 'resuming'].includes(from)) return false;
    return deps.updateRunCas(run.id, [from], { ...fields, metadata: JSON.stringify(patch) }, {
        mergeMetadata: true,
        ...(run.realtimeLeaseOwner ? { leaseBinding: { owner: run.realtimeLeaseOwner, epoch: run.realtimeLeaseEpoch }, requireLiveLease: true } : {}),
        requireClearOperations: true
    });
}

module.exports = {
    requeueExecution,
    continueRunFromCheckpoint
};
