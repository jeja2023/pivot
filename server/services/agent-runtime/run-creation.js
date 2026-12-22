// 拆自 agent-runtime/index.js：智能体任务创建与参数校验工厂
const { queryOne, transaction } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const { skillInstructionsForRuntime } = require('../agent-skill-import-provenance');
const { getRunnableModelForUserAsync } = require('../models');
const { assertPlanningModelAdmission, modelGateEnabled } = require('../model-capability-gates');
const { normalizeStrategy: normalizeRouterStrategy } = require('../model-router');
const { assertTemplateAccess } = require('../agent-templates');
const {
    assertWorkflowLlmNodesConfigured,
    normalizeDagInputsPayload,
    resolveAgentWorkflowVersion
} = require('../agent-workflows');
const { getRunForUser } = require('../agent-runs');
const { getRunByDedupeKey } = require('../../repositories/agent-runs');
const {
    assertAgentWorkflowDependencies,
    resolveAgentWorkflowDependencyBindings
} = require('../agent-workflow-dependencies');
const {
    MAX_CHAT_AGENT_GOAL_LENGTH,
    parseJsonObject,
    normalizeMaxSteps,
    resolveMaxSteps,
    normalizePriority,
    normalizeRunMode,
    normalizeToolPolicy,
    normalizeApprovalPolicy,
    normalizePositiveInt,
    normalizeContextConfig,
    serializeContextConfig,
    normalizeDagSpec,
    serializeToolAllowlist,
    normalizeAgentGoal,
    normalizeAgentTitle
} = require('../agent-validators');
const {
    AGENT_DEFAULT_TIMEOUT_MS,
    AGENT_TOOL_TIMEOUT_MS,
    createRunId
} = require('./runtime-env');
const { resolveSkillSelection, findBestPersonalSkill } = require('../agent-skills');
const { withSkillFormats } = require('../agent-skill-contract');
const { getAgentLearningSettings } = require('../agent-learning');

/**
 * 调用方不得自报的 Skill 约束键。
 * 落地方案 v1.2 §6.4 第 2 条：Skill 约束必须由服务端解析后写入，
 * 其中 skillConstraints、skillLegacyUnrestricted 与 skillContextPresent 属于会放宽判定的信号，
 * 若允许请求体携带，等于把 PEP 的默认拒绝语义关掉。
 */
const SKILL_METADATA_KEYS = Object.freeze([
    'matchedSkillReference',
    'skillConstraints', 'skillPermissions', 'skillCapabilities', 'skillTools',
    'skillContextPresent', 'skillLegacyUnrestricted', 'skillLegacyUnrestrictedUntil',
    'skillResourceEvidence', 'skillReleaseId', 'skillVersionId', 'skillVersion', 'skillDigest', 'skillInstructions', 'skillTitle', 'learnedSkillAuto',
    'skillMatchReason', 'skillMatchScore', 'skillMatchTerms', 'skillInputs', 'skillRequiredFormats', 'analysisReportSources'
]);
const { normalizeModelTaskBudget } = require('../agent-token-policy');
const {
    buildForkHistory,
    initializeAgentRunResources,
    normalizeForkHistory,
    reserveChildRunResources
} = require('../agent-run-resources');
const { inferDagRunGoal } = require('./dag-run-config');
const { buildAgentProfileContext, getAgentProfile } = require('../agent-profile');
const { getAgentFeedbackSignals } = require('../agent-feedback');
const { resolveAgentContextPack } = require('../agent-context-packs');
const { normalizeTaskContract } = require('../agent-verification');
const { createTaskWorkingState } = require('../agent-working-state');

function assertSameRunRequest(existing, requestDigest) {
    const previousDigest = parseJsonObject(existing.metadata)?.manualRequestDigest;
    if (requestDigest && previousDigest && previousDigest !== requestDigest) {
        throw Object.assign(new Error('此提交标识已用于另一份任务配置，请重新提交。'), { status: 409, code: 'AGENT_RUN_IDEMPOTENCY_CONFLICT' });
    }
    if (requestDigest && existing.deleted_at) {
        throw Object.assign(new Error('此提交对应的任务已删除。'), { status: 410, code: 'AGENT_RUN_IDEMPOTENCY_DELETED' });
    }
}

function createAgentRunFactory(deps = {}) {
    const {
        assertRunUserActive,
        enqueueAgentRun,
        publishAgentRunEvent,
        createTaskTransaction,
        persistWorkingMemoryRevision = async () => null
    } = deps;

    return async function createAgentRun({
        user,
        goal,
        modelId,
        sessionId = null,
        title = '',
        maxSteps = 0,
        parentRunId = null,
        priority = 0,
        runMode = 'standard',
        toolPolicy = 'all',
        toolAllowlist = [],
        approvalPolicy = 'safe_mcp_auto',
        timeoutMs,
        toolTimeoutMs,
        explicitToolTimeout = Number(toolTimeoutMs) >= 30000,
        retryLimit = 1,
        maxTokenBudget = 0,
        budgetConfig = {},
        networkPolicy = {},
        templateId = null,
        scheduleId = null,
        contextConfig = {},
        resumeFromStep = 0,
        metadata = {},
        dagSpec = null,
        dagInputs = null,
        followDatasetInput,
        workflowId = null,
        workflowVersion = null,
        modelRouter = 'fixed',
        dedupeKey = null,
        requestDigest = null,
        commitScheduledOccurrence = null,
        commitTriggerOccurrence = null,
        commitGoalOccurrence = null,
        workspaceAdmission = null,
        skillId = null,
        skillName = null,
        skillReference: selectedSkillReference = null,
        skillInputs,
        forkHistory = 'none',
        taskContract = null,
        chatAgent = false,
        evaluationSkillVersionId = null
    }) {
        if (typeof assertRunUserActive === 'function') {
            await assertRunUserActive(user);
        }
        const normalizedScheduleId = scheduleId === null || scheduleId === '' ? null : Number(scheduleId);
        if (normalizedScheduleId !== null && (!Number.isInteger(normalizedScheduleId) || normalizedScheduleId <= 0)) {
            const err = new Error('计划标识无效。');
            err.status = 400;
            throw err;
        }
        if (normalizedScheduleId !== null && !(await queryOne('SELECT id FROM agent_schedules WHERE id = ? AND user_id = ?', [normalizedScheduleId, user.id]))) {
            const err = new Error('计划不存在或无权使用。');
            err.status = 403;
            throw err;
        }
        const normalizedTemplateId = templateId === null || templateId === '' ? null : Number(templateId);
        if (normalizedTemplateId !== null && (!Number.isInteger(normalizedTemplateId) || normalizedTemplateId <= 0)) {
            const err = new Error('任务模板标识无效。');
            err.status = 400;
            throw err;
        }
        if (normalizedTemplateId !== null) {
            const template = await queryOne('SELECT * FROM agent_templates WHERE id = ?', [normalizedTemplateId]);
            if (!assertTemplateAccess(template, user, false)) {
                const err = new Error('任务模板不存在或无权使用。');
                err.status = 403;
                throw err;
            }
        }
        const normalizedDedupeKey = dedupeKey ? String(dedupeKey).trim().slice(0, 240) : null;
        const dedupeOptions = { includeDeleted: Boolean(requestDigest) };
        if (normalizedDedupeKey && !commitScheduledOccurrence && !commitTriggerOccurrence) {
            const existing = await getRunByDedupeKey(user.id, normalizedDedupeKey, dedupeOptions);
            if (existing) {
                assertSameRunRequest(existing, requestDigest);
                return { ...existing, deduplicated: true };
            }
        }
        const normalizedToolPolicy = normalizeToolPolicy(toolPolicy);
        const normalizedRunMode = normalizeRunMode(runMode);
        const normalizedRouter = normalizeRouterStrategy(modelRouter);
        const runMetadata = metadata && typeof metadata === 'object' ? { ...metadata } : {};
        delete runMetadata.manualRequestDigest;
        delete runMetadata.workspaceTurn;
        delete runMetadata.workspaceReadConsent;
        delete runMetadata.workspaceMaterials;
        delete runMetadata.workspaceProtocolFallback;
        if (typeof workspaceAdmission?.commit === 'function') {
            runMetadata.workspaceTurn = workspaceAdmission.scope;
            runMetadata.workspaceReadOnly = !workspaceAdmission.scope.check;
        }
        delete runMetadata.task_transaction_id;
        delete runMetadata.verification_policy;
        delete runMetadata.task_verification;
        delete runMetadata.agentProtocolFallback;
        delete runMetadata.verificationPolicy;
        delete runMetadata.recovery;
        delete runMetadata.hadBusinessInput;
        if (explicitToolTimeout === true) runMetadata.explicitToolTimeout = true;
        else delete runMetadata.explicitToolTimeout;
        if (requestDigest) runMetadata.manualRequestDigest = requestDigest;
        // 新运行不继承或接受调用方自报的审批。审批只能由参数绑定的服务端决定写入。
        for (const key of ['approvalGrants', 'approvedTools', 'approvedApprovalKeys', 'pendingApproval', 'revokedApproval',
            'workflowApprovals', 'workflowDelays', 'pendingWorkflowApproval', 'pendingWorkflowDelay']) delete runMetadata[key];
        if (runMetadata.resumeContext) {
            runMetadata.resumeContext = { ...runMetadata.resumeContext };
            for (const key of ['approvedTool', 'approvedInputHash', 'approvedApprovalKey', 'approvalHashVersion', 'approvedWorkspaceInput']) delete runMetadata.resumeContext[key];
        }
        // 新运行必须建立独立的消息和验收关联，不能把父任务的回写标记当作本次结果。
        if (runMetadata.chatBridge) {
            runMetadata.chatBridge = { ...runMetadata.chatBridge };
            // 记忆仅在执行时按当前范围召回，任务历史不复制正文。
            delete runMetadata.chatBridge.memoryContext;
            delete runMetadata.chatBridge.messageId;
            delete runMetadata.chatBridge.persistedAt;
        }
        if (parentRunId && runMetadata.source === 'goal' && runMetadata.goalId && runMetadata.goalVersion) {
            delete runMetadata.goalOutcomeRecorded;
            runMetadata.goalDeliveryPending = Boolean(runMetadata.goalDelivery?.bindingIds?.length);
            commitGoalOccurrence = (trx, id) => require('../../repositories/agent-goal-dispatch')
                .commitGoalRetry(trx, id, user.id, runMetadata, parentRunId);
        }
        delete runMetadata.taskVerification;
        delete runMetadata.taskTransactionId;
        delete runMetadata.taskTransactionStatus;
        delete runMetadata.evaluationCandidate;
        // 项目资料包必须由服务端按当前 ACL 解析；请求体不能伪造包名或快照。
        delete runMetadata.projectContextPack;
        const resolvedContext = await resolveAgentContextPack(user, normalizeContextConfig(contextConfig));
        if (resolvedContext.pack) runMetadata.projectContextPack = resolvedContext.pack;
        if(resolvedContext.contextConfig.projectId)runMetadata.projectId=resolvedContext.contextConfig.projectId;
        // 档案与反馈只作为可审计的运行上下文快照保存；它们不会修改工具权限或审批策略。
        try {
            const profile = await getAgentProfile(user.id);
            runMetadata.agentProfileContext = buildAgentProfileContext(profile);
            runMetadata.agentProfileVersion = profile.version;
            runMetadata.feedbackSignals = await getAgentFeedbackSignals(user.id, { days: 30 });
        } catch (_) {
            // 新库迁移尚未完成时仍允许创建任务，运行时按旧上下文继续。
        }
        const normalizedForkHistory = normalizeForkHistory(forkHistory || runMetadata.forkHistory || runMetadata.fork_history || 'none');
        let inheritedRiskBudget = null;
        let effectiveChildTokenBudget = normalizePositiveInt(maxTokenBudget, 0, 0, 10000000);
        // 历史任务中的 skillId 是清单标识，发布解析按名称查询，两者允许不同。
        let skillReference = skillId || skillName || runMetadata.skillName || runMetadata.skillId || '';
        // Skill 约束是 PEP 的判定输入，而 metadata 是调用方可写字段。
        // 因此先剥离调用方自报的全部 skill 相关键（尤其是 skillConstraints 与 legacy 兜底标记），
        // 再只由服务端解析结果写回，避免通过请求体关掉默认拒绝语义。
        SKILL_METADATA_KEYS.forEach(key => { delete runMetadata[key]; });
        const learningSettings = await getAgentLearningSettings(user.id).catch(() => ({ autoLearning: false }));
        if (!skillReference && !selectedSkillReference && learningSettings.autoLearning !== false && runMetadata.autoPersonalSkill !== false && runMode !== 'dag') {
            const learned = await findBestPersonalSkill(user, goal, { minScore: 2, exposureKey: normalizedDedupeKey || createRunId() });
            if (learned?.name) {
                skillReference = learned.name;
                runMetadata.matchedSkillReference = { releaseId: String(learned.id), version: learned.version, digest: learned.digest };
                runMetadata.learnedSkillAuto = true;
                runMetadata.skillMatchReason = learned.matchReason || { type: 'personal_skill_match', summary: '与当前任务的标题、说明或标签匹配。' };
                runMetadata.skillMatchScore = Number(learned.matchReason?.score || 0);
                runMetadata.skillMatchTerms = Array.isArray(learned.matchReason?.matchedTerms) ? learned.matchReason.matchedTerms.slice(0, 20) : [];
            }
        }
        const skillContext = await resolveSkillSelection(user, {
            skillName: skillReference, skillReference: runMetadata.matchedSkillReference || selectedSkillReference, skillInputs
        }, { automatic: runMetadata.learnedSkillAuto === true, schedule: normalizedScheduleId !== null });
        if (skillContext) {
            runMetadata.skillId = skillContext.skillId;
            runMetadata.skillName = skillContext.skillName;
            runMetadata.skillVersion = skillContext.skillVersion;
            runMetadata.skillDigest = skillContext.skillDigest;
            runMetadata.skillPermissions = skillContext.skillPermissions;
            runMetadata.skillCapabilities = skillContext.skillCapabilities;
            runMetadata.skillTools = skillContext.skillTools;
            runMetadata.skillReleaseId = skillContext.releaseId || null;
            runMetadata.skillVersionId = skillContext.skillVersionId || null;
            runMetadata.skillConstraints = skillContext.skillConstraints;
            runMetadata.skillTitle = skillContext.skillTitle || skillContext.skillName;
            runMetadata.skillInstructions = skillContext.skillInstructions || '';
            runMetadata.skillInputs = skillContext.skillInputs;
            runMetadata.skillRequiredFormats = skillContext.requiredFormats;
            if (!runMetadata.skillMatchReason) {
                runMetadata.skillMatchReason = { type: 'explicit_skill_selection', summary: '用户或流程明确选择了此已发布 Skill。' };
            }
        }
        if (evaluationSkillVersionId && runMetadata.evaluation) {
            const version = await require('../agent-releases').getSkillVersion(evaluationSkillVersionId, user, { action: 'write' });
            if (!version || version.status !== 'validated') throw new Error('候选经验尚未通过隔离验证，不能开始评测。');
            const context = require('../agent-skills').buildSkillExecutionContext(version.manifest_yaml);
            runMetadata.skillInstructions = skillInstructionsForRuntime(require('../agent-skills').parseSkillManifest(version.manifest_json || version.manifest_yaml), version.instructions_md);
            runMetadata.skillConstraints = { present: true, reference: context.skillId, capabilities: context.skillCapabilities, tools: context.skillTools };
            runMetadata.evaluationCandidate = { versionId: String(version.id), digest: version.content_digest };
        }
        const goalMaxLength = chatAgent === true ? MAX_CHAT_AGENT_GOAL_LENGTH : undefined;
        const cleanGoal = normalizeAgentGoal(normalizedRunMode === 'dag'
            ? await inferDagRunGoal({ goal, title, workflowId, runMetadata, dagSpec, user })
            : goal, goalMaxLength ? { maxLength: goalMaxLength } : undefined);
        // 直接创建的自然语言任务也必须独立核验交付，不能仅凭最终回复非空标记完成。
        runMetadata.taskContract = normalizeTaskContract(withSkillFormats(taskContract || runMetadata.taskContract || {}, runMetadata.skillRequiredFormats), cleanGoal, { verifyByDefault: normalizedRunMode !== 'dag' && !runMetadata.workspaceTurn });
        require('../agent-verification-policy').admitVerificationPolicy(runMetadata, normalizedRunMode, user, undefined, { scheduleId: normalizedScheduleId });
        runMetadata.workingState = createTaskWorkingState(runMetadata.taskContract, cleanGoal);
        const runId = createRunId();
        const now = getBeijingTimestamp();
        const normalizedDagInputs = normalizeDagInputsPayload(dagInputs || runMetadata.dagInputs || runMetadata.inputs || {});
        if (Object.keys(normalizedDagInputs).length) {
            runMetadata.dagInputs = normalizedDagInputs;
        }
        let effectiveModelId = modelId;
        const effectiveMaxSteps = resolveMaxSteps(maxSteps, normalizedRunMode);
        if (normalizedRunMode === 'dag') {
            const requestedWorkflowId = workflowId || runMetadata.workflowId || runMetadata.workflow_id || null;
            const requestedWorkflowVersion = workflowVersion || runMetadata.workflowVersion || runMetadata.workflow_version || null;
            if (normalizedScheduleId !== null && (!requestedWorkflowId || !requestedWorkflowVersion)) {
                throw Object.assign(new Error('请为计划重新选择已发布的工作流。'), { status: 409, code: 'SCHEDULE_WORKFLOW_RELEASE_REQUIRED' });
            }
            if (requestedWorkflowId && requestedWorkflowVersion) {
                // 服务端重跑沿用原发布版，仍检查当前发布资格、接收者绑定和来源。
                const replay = parentRunId && runMetadata.workflowVersionId &&
                    ['published', 'published_pinned'].includes(runMetadata.workflowVersionMode);
                const sourceWorkflow = await resolveAgentWorkflowVersion(requestedWorkflowId, user, requestedWorkflowVersion,
                    { publishedOnly: normalizedScheduleId !== null || Boolean(replay) });
                if (replay && sourceWorkflow && (Number(sourceWorkflow.version_id) !== Number(runMetadata.workflowVersionId) ||
                    (!sourceWorkflow.workflow.is_owner && Number(sourceWorkflow.workflow.published_version) !== Number(sourceWorkflow.version)))) {
                    throw Object.assign(new Error('共享工作流的发布版本已变化，请核对当前版本及依赖后重新发起。'),
                        { status: 409, code: 'WORKFLOW_RUN_VERSION_CHANGED' });
                }
                if (sourceWorkflow && runMetadata.workflowExpectedVersionId && Number(sourceWorkflow.version_id) !== Number(runMetadata.workflowExpectedVersionId)) {
                    throw Object.assign(new Error('发布版本已变化，请重新载入参数并预检。'), { status: 409, code: 'WORKFLOW_RUN_VERSION_CHANGED' });
                }
                if (!sourceWorkflow) {
                    const err = new Error('工作流版本不可用。');
                    err.status = 404;
                    if (normalizedScheduleId !== null) err.code = 'SCHEDULE_WORKFLOW_RELEASE_REQUIRED';
                    throw err;
                }
                const resolvedWorkflow = await resolveAgentWorkflowDependencyBindings(sourceWorkflow, user);
                runMetadata.dagSpec = resolvedWorkflow.dagSpec;
                if (normalizedScheduleId !== null) runMetadata.dagInputs = await require('../workflow-schedule-inputs').resolveScheduledInputs(resolvedWorkflow.dagSpec, normalizedDagInputs, user, followDatasetInput);
                runMetadata.workflowId = resolvedWorkflow.workflow.id;
                runMetadata.workflowName = resolvedWorkflow.workflow.name;
                runMetadata.workflowVersion = resolvedWorkflow.version;
                runMetadata.workflowVersionMode = resolvedWorkflow.mode;
                runMetadata.workflowVersionId = resolvedWorkflow.version_id;
                runMetadata.workflowReleaseId = resolvedWorkflow.releaseId || null;
                runMetadata.workflowDependencyBinding = {
                    required: Boolean(resolvedWorkflow.dependency_binding?.required),
                    versionId: resolvedWorkflow.dependency_binding?.bound_version_id || null,
                    updatedAt: resolvedWorkflow.dependency_binding?.updated_at || ''
                };
            } else {
                runMetadata.dagSpec = normalizeDagSpec(dagSpec || runMetadata.dagSpec || {});
            }
            assertWorkflowLlmNodesConfigured(runMetadata.dagSpec, { requireDelegateModel: !requestedWorkflowId });
            await require('../workflow-schedule-inputs').assertWorkflowTabularSources(runMetadata.dagSpec, normalizedScheduleId !== null ? runMetadata.dagInputs : normalizedDagInputs, user);
            await assertAgentWorkflowDependencies(runMetadata.dagSpec, user);
        }
        const modelCfg = await getRunnableModelForUserAsync(effectiveModelId, user);
        if (normalizedRunMode !== 'dag') {
            if (!modelCfg && !modelGateEnabled('planning')) throw new Error('请选择当前账号可用的模型。');
            await assertPlanningModelAdmission(user, modelCfg, normalizedRouter);
        }
        const admitted = await transaction(async trx => {
            if (normalizedDedupeKey) {
                await trx.queryOne('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', ['agent-admission:' + user.id + ':' + normalizedDedupeKey]);
                const existing = await getRunByDedupeKey(user.id, normalizedDedupeKey, dedupeOptions, trx);
                if (existing) {
                    assertSameRunRequest(existing, requestDigest);
                    await commitScheduledOccurrence?.(trx, existing.id);
                    await commitTriggerOccurrence?.(trx, existing.id);
                    return { ...existing, deduplicated: true };
                }
            }
            if (runMetadata.workspaceTurn) await workspaceAdmission.lock(trx);
            if (parentRunId) {
                const inherited = await reserveChildRunResources({
                    parentRunId,
                    userId: user.id,
                    requestedTokenBudget: effectiveChildTokenBudget,
                    forkHistory: normalizedForkHistory
                }, trx);
                effectiveChildTokenBudget = inherited.tokenBudget;
                inheritedRiskBudget = inherited.riskBudget ?? null;
                runMetadata.resourceInheritance = {
                    parentRunId: String(parentRunId),
                    tokenBudget: effectiveChildTokenBudget,
                    forkHistory: inherited.forkHistory
                };
                if (inherited.forkHistory.mode !== 'none') {
                    runMetadata.parentHistory = await buildForkHistory(parentRunId, user.id, inherited.forkHistory, trx);
                }
            }
            const effectiveTaskBudget = normalizeModelTaskBudget(budgetConfig, modelCfg || {});
            // 未指定时不为新任务填入隐式截止。保留审批和委派明确传入的预算（含零）。
            if (budgetConfig?.max_runtime_seconds == null && budgetConfig?.maxRuntimeSeconds == null) delete effectiveTaskBudget.max_runtime_seconds;
            if (inheritedRiskBudget !== null) effectiveTaskBudget.risk_budget = Math.min(effectiveTaskBudget.risk_budget, inheritedRiskBudget);
            if (budgetConfig?.max_steps == null && budgetConfig?.maxSteps == null) {
                effectiveTaskBudget.max_steps = normalizedRunMode === 'dag' ? Math.max(effectiveMaxSteps, runMetadata.dagSpec?.nodes?.length || 0) : Math.min(120, effectiveMaxSteps * 2);
            }
            if (parentRunId && effectiveChildTokenBudget > 0) {
                // 子运行的两层 Token 限额保持一致或更紧，不能沿用父运行的完整总额。
                effectiveTaskBudget.max_tokens_total = Math.min(effectiveTaskBudget.max_tokens_total, effectiveChildTokenBudget);
            }
            await trx.execute(`
                    INSERT INTO agent_runs (
                        id, user_id, session_id, model_id, title, goal, status, max_steps, parent_run_id,
                        priority, run_mode, tool_policy, tool_allowlist, approval_policy, timeout_ms, tool_timeout_ms,
                        retry_limit, max_token_budget, template_id, schedule_id, dedupe_key, context_config, resume_from_step,
                        metadata, model_router, budget_config, usage_stats, network_policy, tenant_id, created_at, updated_at, helper_browser_key, workspace_project_binding
                    )
                    VALUES (
                        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                    )
                `, [
                    runId,
                    user.id,
                    sessionId || null,
                    modelCfg?.id || null,
                    normalizeAgentTitle(title, cleanGoal),
                    cleanGoal,
                    'queued',
                    normalizeMaxSteps(effectiveMaxSteps, normalizedRunMode),
                    parentRunId || null,
                    normalizePriority(priority),
                    normalizedRunMode,
                    normalizedToolPolicy,
                    serializeToolAllowlist(toolAllowlist),
                    normalizeApprovalPolicy(approvalPolicy),
                    timeoutMs == null || Number(timeoutMs) === 0 ? 0 : normalizePositiveInt(timeoutMs, AGENT_DEFAULT_TIMEOUT_MS, 60000, 24 * 60 * 60 * 1000),
                    normalizePositiveInt(toolTimeoutMs, AGENT_TOOL_TIMEOUT_MS, 30000, 10 * 60 * 1000),
                    normalizePositiveInt(retryLimit, 1, 0, 5),
                    effectiveChildTokenBudget,
                    normalizedTemplateId,
                    normalizedScheduleId,
                    normalizedDedupeKey,
                    serializeContextConfig(resolvedContext.contextConfig),
                    normalizePositiveInt(resumeFromStep, 0, 0, 999),
                    JSON.stringify(runMetadata),
                    normalizedRouter,
                    JSON.stringify(effectiveTaskBudget),
                    JSON.stringify({}),
                    JSON.stringify(networkPolicy || {}),
                    user.tenant_id || user.tenantId || null,
                    now,
                    now,
                    require('../request-context').getRequestContext().helperBrowserKey || null,
                    require('../workspace-project-bindings').targetKey(runMetadata.workspaceTarget) || null
                ]);
            if (runMetadata.workspaceTurn) {
                runMetadata.chatBridge.userMessageId = await workspaceAdmission.commit(trx, runId);
            }
            if (typeof createTaskTransaction === 'function') {
                const taskTransaction = await createTaskTransaction({
                    run: { id: runId, user_id: user.id, tenant_id: user.tenant_id || user.tenantId || 0, goal: cleanGoal },
                    user,
                    taskContract: runMetadata.taskContract,
                    workspaceSnapshot: {
                        kind: 'run_control_plane',
                        runMode: normalizedRunMode,
                        createdAt: now
                    }
                }, trx);
                runMetadata.taskTransactionId = taskTransaction.id;
                runMetadata.taskTransactionStatus = taskTransaction.status;
            }
            if (runMetadata.workspaceTurn || runMetadata.taskTransactionId) {
                await trx.execute('UPDATE agent_runs SET metadata = ?::jsonb, updated_at = ? WHERE id = ? AND user_id = ?', [JSON.stringify(runMetadata), now, runId, user.id]);
            }
            await persistWorkingMemoryRevision({
                run: { id: runId, user_id: user.id, goal: cleanGoal }, user,
                state: runMetadata.workingState, taskContract: runMetadata.taskContract, reason: 'initial', now
            }, { transaction: operation => operation(trx) });
            await initializeAgentRunResources({
                runId,
                userId: user.id,
                parentRunId,
                tokenBudget: effectiveChildTokenBudget,
                forkHistory: normalizedForkHistory
            }, trx);
            if (normalizedRunMode === 'dag' && Array.isArray(runMetadata.dagSpec?.nodes) && runMetadata.dagSpec.nodes.length > 0) {
                const { upsertDagNode } = require('../agent-dag-runtime');
                for (const node of runMetadata.dagSpec.nodes) {
                    await upsertDagNode(runId, node, { status: 'pending' }, trx);
                }
            }
            await commitScheduledOccurrence?.(trx, runId);
            await commitTriggerOccurrence?.(trx, runId);
            await commitGoalOccurrence?.(trx, runId);
            return null;
        });
        if (admitted) return admitted;
        if (typeof enqueueAgentRun === 'function') {
            enqueueAgentRun(runId, user);
        }
        const run = await getRunForUser(runId, user);
        // 体验漏斗只记录受限的运行元数据；统计写入不能影响任务创建。
        try { await deps.recordFirstTaskCreated?.(user, run, runMetadata); } catch (_) { }
        if (typeof publishAgentRunEvent === 'function') {
            await publishAgentRunEvent(runId, 'created');
        }
        return run;
    };
}

module.exports = {
    createAgentRunFactory
};
