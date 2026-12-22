const { isPersistedDagOutputPartial, resolvePersistedDagOutput } = require('../agent-dag-output');
const { transaction: dbTransaction } = require('../../db/client');
const { PAUSABLE_STATUSES } = require('../agent-validators');

function createRunLifecycle(deps = {}) {
const {
    activeRunControllers,
    ACTIVE_STATUSES,
    assertRunKnowledgeAccess = require('../knowledge-run-access').assertRunKnowledgeAccess,
    buildAgentResumeContext,
    clampText,
    createAgentNotification,
    createAgentRun,
    getAgentRunTitle,
    getBeijingTimestamp,
    getRunForUser,
    getRunMetadata,
    insertStep,
    isChatAgentRun,
    listDagNodes,
    listSteps,
    normalizeDagSpec,
    normalizeToolAllowlist,
    parseJsonObject,
    publishAgentRunEvent,
    query,
    updateRunCas
} = deps;
const runTransaction = deps.transaction || dbTransaction;


function isRunCancelled(runId) {
    return activeRunControllers.get(runId)?.signal?.aborted === true;
}

    function assertRunNotCancelled(runId) {
        const controller = activeRunControllers.get(runId);
        if (controller?.signal?.aborted !== true) return;
        if (controller.signal.reason instanceof Error) throw controller.signal.reason;
        const err = new Error('任务已停止。');
        err.code = 'AGENT_RUN_CANCELLED';
        throw err;
    }

async function cancelAgentRun(runId, user) {
    const run = await getRunForUser(runId, user);
    if (!run) return null;
    if (!ACTIVE_STATUSES.has(run.status)) return run;
    if (run.status === 'awaiting_commit') {
        const error = new Error('任务事务正在等待提交决定，请在事务详情中确认提交或执行回滚。');
        error.code = 'AGENT_TASK_COMMIT_DECISION_REQUIRED';
        error.status = 409;
        throw error;
    }
    const now = getBeijingTimestamp();
    const changed = await updateRunCas(runId, [...ACTIVE_STATUSES].filter(status => status !== 'awaiting_commit'), {
        status: 'cancelled',
        error_message: '智能体运行已被用户主动取消。',
        cancelled_at: now,
        completed_at: now,
        updated_at: now
    }, getRunMetadata?.(run)?.verificationPolicy ? {
        onTransition: trx => require('../agent-verification-recovery').cancelRecovery(trx, runId, user)
    } : {});
    if (!changed) {
        const current = await getRunForUser(runId, user);
        if (!current || !ACTIVE_STATUSES.has(current.status)) return current;
        const error = new Error(current.status === 'awaiting_commit'
            ? '任务事务正在等待提交决定，请在事务详情中确认提交或执行回滚。'
            : '任务状态已发生变化，请刷新后重试。');
        error.code = current.status === 'awaiting_commit' ? 'AGENT_TASK_COMMIT_DECISION_REQUIRED' : 'AGENT_RUN_STATUS_CONFLICT';
        error.status = 409;
        throw error;
    }
    const abortError = new Error('智能体运行已被用户主动取消。');
    abortError.code = 'AGENT_RUN_CANCELLED';
    activeRunControllers.get(runId)?.abort(abortError);
    // Parent cancellation propagates through the persisted Agent tree so a
    // child cannot continue consuming tools after its supervisor has stopped.
    const childRuns = await query(`
        SELECT id
        FROM agent_runs
        WHERE parent_run_id = ?
          AND user_id = ?
          AND status IN ('queued', 'running', 'planning', 'executing', 'observing', 'diagnosing', 'replanning', 'verifying', 'resuming', 'needs_input', 'approval_required', 'awaiting_approval', 'waiting_approval', 'awaiting_commit')
          AND deleted_at IS NULL
    `, [runId, user.id]);
    const pendingCommitChildren = [];
    for (const child of childRuns) {
        try {
            await cancelAgentRun(child.id, user);
        } catch (error) {
            if (error?.code !== 'AGENT_TASK_COMMIT_DECISION_REQUIRED') throw error;
            pendingCommitChildren.push(child.id);
        }
    }
    const steps = await listSteps(runId);
    await insertStep(runId, (steps || []).length + 1, {
        type: 'control',
        title: '用户主动取消运行',
        output: { status: 'cancelled', pendingCommitChildren }
    });
    await createAgentNotification(user.id, runId, 'cancelled', '任务运行已停止', pendingCommitChildren.length
        ? `${getAgentRunTitle(run)}；${pendingCommitChildren.length} 个子任务仍需处理提交或回滚。`
        : getAgentRunTitle(run));
    return await getRunForUser(runId, user);
}

async function pauseAgentRun(runId, user) {
    const run = await getRunForUser(runId, user);
    if (!run) return null;
    // `needs_input` 是既有的、可从检查点续跑的非终态。只暂停真正还在执行
    // 的阶段；审批和提交边界本来就在等待用户，不能被伪装成另一种暂停。
    if (!PAUSABLE_STATUSES.has(String(run.status || ''))) return run;
    const pauseError = new Error('智能体运行已由用户暂停，可从安全检查点续跑。');
    pauseError.code = 'AGENT_RUN_PAUSED';
    const now = getBeijingTimestamp();
    const managed = getRunMetadata?.(run)?.verificationPolicy;
    const changed = managed
        ? await require('../agent-verification-recovery').suspendRecovery(run, null, { pause: true })
        : await updateRunCas(runId, [...PAUSABLE_STATUSES], {
            status: 'needs_input',
            error_message: '智能体运行已由用户暂停，可从安全检查点续跑。',
            updated_at: now,
            last_heartbeat_at: now
        });
    if (!changed) return await getRunForUser(runId, user);
    activeRunControllers.get(runId)?.abort(pauseError);
    if (managed) await publishAgentRunEvent?.(runId, 'updated');
    const childRuns = await query(`
        SELECT id
        FROM agent_runs
        WHERE parent_run_id = ? AND user_id = ?
          AND status IN ('queued', 'running', 'planning', 'executing', 'observing', 'diagnosing', 'replanning', 'verifying', 'resuming')
          AND deleted_at IS NULL
    `, [runId, user.id]);
    for (const child of childRuns) await pauseAgentRun(child.id, user);
    const steps = await listSteps(runId);
    await insertStep(runId, (steps || []).length + 1, {
        type: 'control',
        title: '用户暂停运行',
        output: { status: 'needs_input', resumable: true }
    });
    await createAgentNotification(user.id, runId, 'warning', '任务已暂停', getAgentRunTitle(run));
    return await getRunForUser(runId, user);
}

async function createChildRunFromExisting(run, user, { dedupeKey = null } = {}) {
    const metadata = { ...getRunMetadata(run) };
    // 整项重跑只继承配置与来源，不继承局部重跑的节点结果或断点进度。
    for (const key of ['reusedDagNodes', 'rerunNodeIds', 'rerunFromRunId', 'rerunFromNodeId',
        'sourceReadProgress', 'resumeContext', 'resumedFromRunId', 'failedSteps', 'autoContinuation', 'recovery', 'verificationPolicy']) delete metadata[key];
    if (run.run_mode === 'dag') metadata.fullRerunFromRunId = run.id;
    const contract = metadata.taskContract || metadata.task_contract || {};
    const goal = run.next_run_goal || run.goal;
    if (run.next_run_goal) {
        metadata.taskContract = { ...contract, goal, revision: (Number(contract.revision) || 1) + 1, source: 'user_edit', repairAttempts: 0 };
        delete metadata.task_contract;
    } else if (contract.repairAttempts) {
        metadata.taskContract = { ...contract, repairAttempts: 0 };
    }
    return await createAgentRun({
        user,
        goal,
        modelId: run.model_id,
        modelRouter: run.model_router,
        sessionId: run.session_id,
        title: run.title,
        maxSteps: run.max_steps,
        priority: run.priority,
        runMode: run.run_mode,
        toolPolicy: run.tool_policy,
        approvalPolicy: run.approval_policy,
        toolAllowlist: normalizeToolAllowlist(run.tool_allowlist),
        timeoutMs: run.timeout_ms,
        toolTimeoutMs: run.tool_timeout_ms,
        explicitToolTimeout: getRunMetadata(run).explicitToolTimeout === true,
        retryLimit: run.retry_limit,
        // 重跑仍共享原任务额度，由资源账本原子分配剩余预算。
        maxTokenBudget: 0,
        budgetConfig: parseJsonObject(run.budget_config) || {},
        networkPolicy: parseJsonObject(run.network_policy) || {},
        templateId: run.template_id,
        scheduleId: run.schedule_id,
        contextConfig: parseJsonObject(run.context_config) || {},
        parentRunId: run.id,
        dedupeKey,
        metadata,
        skillInputs: metadata.skillInputs,
        skillReference: require('../agent-skill-contract').skillReleaseReference(metadata),
        chatAgent: isChatAgentRun(run),
        forkHistory: metadata.forkHistory || metadata.fork_history || 'none',
        dagSpec: metadata.dagSpec
    });
}

async function rerunAgentRun(runId, user, { requestKey = '', expectedNextRunGoal } = {}) {
    const run = await getRunForUser(runId, user);
    if (!run) return null;
    if (ACTIVE_STATUSES.has(run.status)) {
        const err = new Error('当前任务仍在执行中，请停止或等待结束后再重新运行。');
        err.status = 400;
        throw err;
    }
    if (expectedNextRunGoal !== undefined && expectedNextRunGoal !== (run.next_run_goal ?? null)) {
        throw Object.assign(new Error('重跑目标已变化，请刷新详情并核对后重新运行。'), { status: 409, code: 'AGENT_RUN_EDIT_CONFLICT' });
    }
    const metadata = getRunMetadata(run);
    if (metadata.verificationPolicy && (metadata.recovery?.action === 'review_receipt' ||
        await require('../../repositories/agent-verification-candidates').unresolvedOperation(run.id))) {
        throw require('../agent-verification-recovery').invalid('receipt_unknown');
    }
    if (metadata.workspaceTurn) throw Object.assign(new Error('请在原项目对话发送新要求，选择继续使用或新建工作树。'), { status: 409 });
    const formats = metadata.taskContract?.acceptance?.requiredFormats;
    const presentationTask = isChatAgentRun(run) && Array.isArray(formats) && formats.includes('pptx');
    if (presentationTask) {
        await require('../chat-application-intent').assertChatApplicationEnabled('presentations');
        const source = await require('../../repositories/chat-conversation-turns').readTaskSource(run.id, user.id);
        if (!source) throw Object.assign(new Error('原始资料已不可用，请重新上传并发起 PPT 制作。'), { code: 'CHAT_SOURCE_REVOKED', status: 409 });
        await require('../chat-presentation-materials').assertChatPresentationMaterials(source.content, user.id, run.session_id);
    } else await assertRunKnowledgeAccess(run.id, user, { fresh: true });
    return await createChildRunFromExisting(run, user, { dedupeKey: requestKey ? `rerun:${run.id}:${requestKey}` : null });
}

async function buildDagResumeSpec(originalRun, startNodeId = '', user = null) {
    const metadata = getRunMetadata(originalRun);
    const dagSpec = normalizeDagSpec(metadata.dagSpec || metadata.dag || {});
    if (!dagSpec.nodes.length) return null;
    const dagNodes = await listDagNodes(originalRun.id);
    const failed = (dagNodes || []).filter(node => node.status === 'error');
    const startIds = startNodeId
        ? [String(startNodeId)]
        : failed.map(node => node.node_key);
    const validStartIds = startIds.filter(id => dagSpec.nodes.some(node => node.id === id));
    if (!validStartIds.length) return null;
    const include = new Set(validStartIds);
    let changed = true;
    while (changed) {
        changed = false;
        dagSpec.nodes.forEach(node => {
            if (include.has(node.id)) return;
            if ((node.dependsOn || []).some(dep => include.has(dep))) {
                include.add(node.id);
                changed = true;
            }
        });
    }
    const hydratedNodes = await Promise.all((dagNodes || []).map(async node => {
        if (!user || !isPersistedDagOutputPartial(node.output)) return node;
        const restored = await resolvePersistedDagOutput(node.output, { user });
        return { ...node, output: restored.value, output_complete: restored.complete };
    }));
    const previousById = new Map(hydratedNodes.map(node => [String(node.node_key || ''), node]));
    const outputIsPartial = output => isPersistedDagOutputPartial(output);
    const terminalStatuses = new Set(['completed', 'continued_error', 'error', 'skipped']);

    // 如果待重跑节点依赖的上游结果已被截断或没有完成状态，不能把预览当作完整输入；
    // 将该上游连同它的下游重新纳入范围，直到所有边界输入可安全复用。
    let expanded = true;
    while (expanded) {
        expanded = false;
        dagSpec.nodes.forEach(node => {
            if (!include.has(node.id)) return;
            (node.dependsOn || []).forEach(depId => {
                if (include.has(depId)) return;
                const previous = previousById.get(String(depId));
                const reusable = previous && terminalStatuses.has(previous.status) && !outputIsPartial(previous.output);
                if (reusable) return;
                include.add(depId);
                expanded = true;
            });
        });
        if (expanded) {
            dagSpec.nodes.forEach(node => {
                if ((node.dependsOn || []).some(dep => include.has(dep)) && !include.has(node.id)) {
                    include.add(node.id);
                    expanded = true;
                }
            });
        }
    }

    const reusable = {};
    dagSpec.nodes.forEach(node => {
        if (include.has(node.id)) return;
        const previous = previousById.get(node.id);
        if (previous && terminalStatuses.has(previous.status) && !outputIsPartial(previous.output)) {
            reusable[node.id] = {
                status: previous.status,
                input: previous.input,
                knowledge_evidence: previous.knowledge_evidence,
                output: previous.output,
                error: previous.error_message || '',
                reusedFromRunId: originalRun.id
            };
            return;
        }
        // 已取消或未完成的旁支在新运行中保持显式跳过，不能重新变回 pending 后被误执行。
        reusable[node.id] = {
            status: 'skipped',
            output: { status: 'skipped', reason: 'rerun_outside_scope' },
            error: '',
            skipReason: 'rerun_outside_scope'
        };
    });
    return {
        dagSpec,
        reusable,
        rerunNodeIds: [...include]
    };
}

async function rerunAgentDagFromNode(runId, user, nodeId = '') {
    const run = await getRunForUser(runId, user);
    if (!run) return null;
    if (ACTIVE_STATUSES.has(run.status)) {
        const err = new Error('当前任务仍在执行中，请停止或等待结束后再重跑节点。');
        err.status = 400;
        throw err;
    }
    if (run.run_mode !== 'dag') {
        const err = new Error('只有工作流任务可以从节点重新运行。');
        err.status = 400;
        throw err;
    }
    await assertRunKnowledgeAccess(run.id, user, { fresh: true });
    const resume = await buildDagResumeSpec(run, nodeId, user);
    if (!resume || !resume.dagSpec.nodes.length) {
        const err = new Error('没有找到可重用的工作流节点。');
        err.status = 400;
        throw err;
    }
    const metadata = getRunMetadata(run);
    return await createAgentRun({
        user,
        goal: run.goal,
        modelId: run.model_id,
        modelRouter: run.model_router,
        sessionId: run.session_id,
        title: `重跑节点：${getAgentRunTitle(run)}`.slice(0, 80),
        maxSteps: run.max_steps,
        priority: run.priority,
            runMode: 'dag',
        toolPolicy: run.tool_policy,
        approvalPolicy: run.approval_policy,
        toolAllowlist: normalizeToolAllowlist(run.tool_allowlist),
        timeoutMs: run.timeout_ms,
        toolTimeoutMs: run.tool_timeout_ms,
        explicitToolTimeout: getRunMetadata(run).explicitToolTimeout === true,
        retryLimit: run.retry_limit,
        maxTokenBudget: 0,
        budgetConfig: parseJsonObject(run.budget_config) || {},
        networkPolicy: parseJsonObject(run.network_policy) || {},
        templateId: run.template_id,
        scheduleId: run.schedule_id,
        contextConfig: parseJsonObject(run.context_config) || {},
        parentRunId: run.id,
        skillInputs: metadata.skillInputs,
        skillReference: require('../agent-skill-contract').skillReleaseReference(metadata),
        metadata: {
            ...metadata,
            dagSpec: resume.dagSpec,
            reusedDagNodes: resume.reusable,
            rerunNodeIds: resume.rerunNodeIds,
            rerunFromRunId: run.id,
            rerunFromNodeId: nodeId || '',
            workflowVersionMode: metadata.workflowVersionMode || ''
        },
        forkHistory: metadata.forkHistory || metadata.fork_history || 'none',
        dagSpec: resume.dagSpec
    });
}

async function resumeAgentRun(runId, user, workspaceInstruction, verificationToken, verifierModelId) {
    let run = await getRunForUser(runId, user);
    if (!run) return null;
    const initialMetadata = getRunMetadata(run);
    if (initialMetadata.verificationPolicy || initialMetadata.recovery) require('../agent-verification-recovery').assertVersion(initialMetadata);
    const boundTarget = initialMetadata.workspaceTarget;
    const activeTarget = boundTarget && await require('../workspace-project-bindings').requireTarget(user, boundTarget);
    if (getRunMetadata(run).workspaceTurn && run.status === 'needs_input') {
        const { view } = await require('../workspace-actions').state(user.id, run.session_id, run.workspace_project_binding, boundTarget.activationId, run.id);
        const valid = verificationToken !== undefined ? ['reverify','reauthorize','select_verifier'].includes(view.action) && view.token === verificationToken
            : ['resume','repair','supplement'].includes(view.action);
        if (!valid) throw require('../agent-verification-recovery').invalid(view.action === 'review_receipt' ? 'receipt_unknown' : 'candidate_changed');
        await assertRunKnowledgeAccess(run.id, user, { fresh: true });
        await require('../workspace-attachments').assertCurrent(run, user);
    }
    if (verificationToken !== undefined) {
        await require('../agent-verification-recovery').requestVerification(run, user, verificationToken, verifierModelId);
        deps.enqueueAgentRun(runId, user);
        await publishAgentRunEvent?.(runId, 'updated');
        return getRunForUser(runId, user);
    }
    const recovery = getRunMetadata(run).recovery;
    if (getRunMetadata(run).verificationPolicy && await require('../../repositories/agent-verification-candidates').unresolvedOperation(run.id)) {
        throw require('../agent-verification-recovery').invalid('receipt_unknown');
    }
    if (recovery && (recovery.version !== 1 || ['review_receipt', 'reverify', 'select_verifier', 'reauthorize'].includes(recovery.action) ||
        ['checking', 'queued'].includes(recovery.phase))) {
        throw Object.assign(new Error('请刷新任务，使用重新核验或回执核对入口。'), { status: 409 });
    }
    if (run.status === 'needs_input' && getRunMetadata(run).verificationPolicy && !isChatAgentRun(run) && workspaceInstruction === undefined) {
        await assertRunKnowledgeAccess(run.id, user, { fresh: true });
        await (deps.resumeWaitingConversationTask || require('../chat-task-continuation').resumeWaitingConversationTask)(run, user);
        return getRunForUser(run.id, user);
    }
    if (workspaceInstruction !== undefined) {
        if (!boundTarget || typeof workspaceInstruction !== 'string' || !workspaceInstruction.trim() || workspaceInstruction.length > 1600
            || !['completed', 'partial', 'needs_input'].includes(run.status)) {
            throw Object.assign(new Error('请在原项目任务中填写有效的修复要求。'), { status: 409 });
        }
        await assertRunKnowledgeAccess(run.id, user, { fresh: true });
    }
    if (isChatAgentRun(run) && run.run_mode !== 'dag') {
        // 兼容旧版本创建的续跑链：旧卡片跳到最新运行，不重复分配父任务余额。
        const turns = require('../../repositories/chat-conversation-turns');
        const seen = new Set([run.id]);
        for (let depth = 0; depth < 64; depth += 1) {
            const child = await (deps.findTaskContinuation || turns.findTaskContinuation)(run.id, user.id);
            if (!child || seen.has(child.id)) break;
            seen.add(child.id);
            run = child;
        }
        if (seen.size > 1 && workspaceInstruction) throw Object.assign(new Error('已有续跑任务，请刷新后打开最新任务。'), { status: 409 });
        if (run.status === 'needs_input') {
            const target = getRunMetadata(run).workspaceTarget;
            if (target) await require('../workspace-project-bindings').requireTarget(user, target);
            if (workspaceInstruction) await require('../agent-control').sendAgentControlMessage({
                user, toRunId: run.id, type: 'steer', payload: { instruction: workspaceInstruction }
            });
            await (deps.resumeWaitingConversationTask || require('../chat-task-continuation').resumeWaitingConversationTask)(run, user);
            return await getRunForUser(run.id, user);
        }
        if (seen.size > 1 || ['queued', 'planning', 'running', 'executing', 'observing', 'diagnosing', 'replanning', 'verifying', 'resuming'].includes(run.status)) return run;
    }
    if (getRunMetadata(run).workspaceTurn) throw Object.assign(new Error('请在原项目对话发送新要求，并核对本次工作树。'), { status: 409 });
    if ((ACTIVE_STATUSES.has(run.status) && run.status !== 'needs_input') || run.status === 'approval_required') {
        const err = new Error('当前任务仍在执行中，无需断点续跑。');
        err.status = 400;
        throw err;
    }
    await assertRunKnowledgeAccess(run.id, user, { fresh: true });
    if (run.run_mode === 'dag') {
        const dagResume = await buildDagResumeSpec(run, '', user);
        if (dagResume?.dagSpec?.nodes?.length) return await rerunAgentDagFromNode(runId, user, '');
    }
    const steps = await listSteps(run.id);
    const lastStep = (steps || []).length ? Math.max(...steps.map(step => Number(step.step_index || 0))) : 0;
    const failed = (steps || []).filter(step => step.status === 'error').slice(-3);
    const resumeContext = await buildAgentResumeContext(run.id);
    const previousMetadata = getRunMetadata(run);
    return await createAgentRun({
        user,
        goal: workspaceInstruction ? run.goal + '\n本轮补充要求：' + workspaceInstruction : run.goal,
        modelId: run.model_id,
        modelRouter: run.model_router,
        sessionId: run.session_id,
        title: `断点续跑：${String(getAgentRunTitle(run) || '').replace(/^(?:断点续跑[:：]\s*)+/, '').trim() || getAgentRunTitle(run)}`.slice(0, 80),
        maxSteps: run.max_steps,
        priority: run.priority,
        runMode: run.run_mode,
        toolPolicy: run.tool_policy,
        approvalPolicy: run.approval_policy,
        toolAllowlist: normalizeToolAllowlist(run.tool_allowlist),
        timeoutMs: run.timeout_ms,
        toolTimeoutMs: run.tool_timeout_ms,
        explicitToolTimeout: getRunMetadata(run).explicitToolTimeout === true,
        retryLimit: run.retry_limit,
        // 续跑不能重新申请原始总额，0 表示继承账本的实际剩余额度。
        maxTokenBudget: 0,
        budgetConfig: parseJsonObject(run.budget_config) || {},
        networkPolicy: parseJsonObject(run.network_policy) || {},
        templateId: run.template_id,
        scheduleId: run.schedule_id,
        contextConfig: parseJsonObject(run.context_config) || {},
        resumeFromStep: lastStep,
        parentRunId: run.id,
        skillInputs: previousMetadata.skillInputs,
        skillReference: require('../agent-skill-contract').skillReleaseReference(previousMetadata),
        metadata: {
            ...previousMetadata,
            pendingApproval: null,
            ...(activeTarget ? { workspaceTarget: activeTarget } : {}),
            resumedFromRunId: run.id,
            failedSteps: failed.map(step => step.id),
            resumeContext: {
                ...resumeContext,
                previousStatus: run.status,
                previousAnswer: clampText(run.final_answer || '', 1200),
                previousError: run.error_message || ''
            }
        },
        chatAgent: isChatAgentRun(run),
        forkHistory: previousMetadata.forkHistory || previousMetadata.fork_history || 'none'
    });
}

async function softDeleteAgentRun(runId, user, reason = '', { expiredGoal = false } = {}) {
    if (!user?.id) return null;
    const now = getBeijingTimestamp();
    const deleted = await runTransaction(async trx => {
        await require('../long-term-memory/memory-gate').lockMemoryGateState(user.id, trx);
        const run = await trx.queryOne(`SELECT id, status FROM agent_runs WHERE id = ? AND user_id = ? AND deleted_at IS NULL
            AND (NOT ?::boolean OR (goal_retention_days IS NOT NULL AND metadata->>'source' = 'goal'
                AND metadata->>'goalDeliveryPending' IS DISTINCT FROM 'true'
                AND COALESCE(completed_at, updated_at) + goal_retention_days * INTERVAL '1 day' <= clock_timestamp()))
            FOR UPDATE`, [runId, user.id, expiredGoal]);
        if (!run) return false;
        if (ACTIVE_STATUSES.has(run.status)) {
            const err = new Error('正在执行的任务不能删除。');
            err.status = 400;
            throw err;
        }
        const risk = await trx.queryOne(`
        SELECT EXISTS (
            SELECT 1 FROM agent_task_transactions t
            JOIN agent_task_effects e ON e.transaction_id = t.id
            WHERE t.run_id = ? AND t.user_id = ? AND (
                e.status IN ('executing', 'failed', 'compensation_pending')
                OR (e.commit_mode = 'preview' AND e.status = 'staged' AND t.status <> 'committed')
                OR (e.status = 'committed' AND t.status <> 'committed')
                OR (e.status = 'staged' AND t.status IN ('awaiting_commit', 'compensating'))
            )
        ) AS unresolved_effect,
        EXISTS (
            SELECT 1 FROM agent_run_checkpoints c
            JOIN agent_runs r ON r.id = c.run_id
            WHERE c.run_id = ? AND r.user_id = ?
              AND (c.status = 'uncertain' OR (c.status = 'pending' AND c.idempotent IS NOT TRUE))
        ) AS unresolved_checkpoint
        `, [runId, user.id, runId, user.id]);
        if (risk?.unresolved_effect || risk?.unresolved_checkpoint) {
            const error = new Error('任务仍有待核实的副作用或检查点，不能隐藏；请先核对事务和外部状态。');
            error.code = 'AGENT_RUN_UNRESOLVED_EFFECTS';
            error.status = 409;
            throw error;
        }
        const linked = await trx.queryOne("SELECT 1 FROM memory_source_evidence WHERE user_id=? AND source_kind='agent_run' AND source_ref=? LIMIT 1", [user.id, 'agent_run:' + runId]);
        if (linked) await require('../long-term-memory').revokeMemoriesForSourceReference(user.id, 'agent_run', 'agent_run:' + runId,
            { reason: 'source_run_deleted' }, { executor: trx });
        return await trx.execute('UPDATE agent_runs SET deleted_at = ?, deleted_by_user = ?, delete_reason = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [
            now, user.id, String(reason || '').trim().slice(0, 500), now, runId, user.id
        ]) > 0;
    });
    if (!deleted) return null;
    try { await publishAgentRunEvent?.(runId, 'updated'); } catch (_) {}
    await insertStep(runId, (await listSteps(runId)).length + 1, {
        type: 'control',
        title: '任务记录已移除',
        output: {
            status: 'deleted',
            deletedAt: now,
            deletedBy: user.username || user.id
        }
    });
    return await getRunForUser(runId, user, { includeDeleted: true });
}

    return {
        assertRunNotCancelled,
        buildDagResumeSpec,
        cancelAgentRun,
        isRunCancelled,
        pauseAgentRun,
        rerunAgentDagFromNode,
        rerunAgentRun,
        resumeAgentRun,
        softDeleteAgentRun
    };
}

module.exports = { createRunLifecycle };
