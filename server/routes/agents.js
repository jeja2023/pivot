const express = require('express');
const { createHash } = require('node:crypto');
const { canonicalJson } = require('../services/canonical-json');
const { asyncHandler, normalizeLimit } = require('../http');
const { queryOne } = require('../db/client');
const { createAgentControlPlaneRouter } = require('./agent-control-plane');
const { createAgentDeliveryRouter } = require('./agent-delivery');
const { isAdmin, isSuperAdmin } = require('../permissions');
const { parseJsonObject } = require('../services/agent-validators');
const { listStrategies: listModelRouterStrategies } = require('../services/model-router');
const { getModelQualityProfiles } = require('../services/agent-model-quality');
const { registerAgentRoutingRoutes } = require('./agent-routing-routes');
const {
    createWorkflowDraftFromRun,
    getRunDetailForUser,
    listDeletedRunsForAdmin,
    listRuns,
    listSteps,
    updateAgentRunTitleAndGoalForUser
} = require('../services/agent-runs');
const { registerAgentLifecycleHookRoutes } = require('./agent-lifecycle-hook-routes');
const { approveStablePromptSectionDraft, listPromptSectionVersions, saveStablePromptSectionDraft } = require('../services/agent-prompt-registry');
const {
    createAgentArtifactAnnotation,
    listAgentArtifactAnnotations,
    updateAgentArtifactAnnotation
} = require('../services/agent-artifact-annotations');
const { preflightAgentRun } = require('../services/agent-preflight');
const { attestDomainAcceptanceCommitteeEvidence, listDomainAcceptanceCommitteeMembers, listDomainAcceptanceEvidence, saveDomainAcceptanceCommitteeMember, submitDomainAcceptanceEvidence, verifyDomainAcceptanceEvidence } = require('../services/agent-domain-acceptance-evidence');
const { getAgentWorkflowForUser, resolveAgentWorkflowVersion } = require('../services/agent-workflows');
const {
    getAgentWorkflowDependencyConfiguration,
    saveAgentWorkflowDependencyConfiguration
} = require('../services/agent-workflow-dependencies');
const { getAgentEventCursorForUser, listAgentEventsForUser, replayAgentEventsForUser } = require('../services/agent-event-log');
const {
    listAgentContextWindowsForUser,
    listAgentWorldStateSnapshotsForUser
} = require('../services/agent-world-state-store');
const {
    acknowledgeAgentControlMessage,
    listAgentControlMessages,
    sendAgentControlMessage
} = require('../services/agent-control');
const { getAgentRunResources } = require('../services/agent-run-resources');

const INTERNAL_RUN_METADATA_KEYS = [
    'workspaceTarget',
    'taskDraft',
    'resumedFromRunId',
    'goalKind',
    'goalId',
    'goalVersion',
    'goalContinuation',
    'goalDelivery'
];

function sanitizeExternalRunMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
    const sanitized = { ...metadata };
    for (const key of INTERNAL_RUN_METADATA_KEYS) delete sanitized[key];
    if (sanitized.resumeContext && typeof sanitized.resumeContext === 'object' && !Array.isArray(sanitized.resumeContext)) {
        const resumeContext = { ...sanitized.resumeContext };
        delete resumeContext.sourceRunId;
        sanitized.resumeContext = resumeContext;
    }
    return sanitized;
}
const { listAgentToolCalls } = require('../services/agent-tool-audit');
const { listChatAgentRunsForSession } = require('../services/chat-agent-bridge');
const { registerAgentTaskDraftRoutes } = require('./agent-task-drafts-routes');
const { registerChatTaskFeedRoutes } = require('./chat-task-feed');
const { registerAgentRunControlRoutes } = require('./agent-run-controls');
const { compileTraceToWorkflow } = require('../services/agent-trace-compiler');
const { disableAgentSkill, getAgentSkillPage } = require('../services/agent-skills');
const { describeSkillForUser, searchSkillsForUser } = require('../services/agent-skill-discovery');
const { installSkillPackage, verifySkillPackage } = require('../services/agent-skill-packages');
const { isRuntimePackConsoleEnabled, listRuntimePacks, syncRuntimePack } = require('../services/agent-runtime-packs');
const { createAgentResidencyStore } = require('../services/agent-residency');
const { registerAgentEvaluationRoutes } = require('./agent-evaluation-routes');
const { registerAgentApiOperationRoutes } = require('./agent-api-operations');
const { registerAgentToolTestRoute } = require('./agent-tool-test');
const { registerWorkflowEditorRoutes } = require('./workflow-editor-experience');
const { registerAgentRunEvidenceRoutes } = require('./agent-run-evidence-routes');
const { recordAgentFeedback } = require('../services/agent-feedback');
const { createSkillVersion } = require('../services/agent-releases');
const { publishWorkflowRelease } = require('../services/agent-releases');
const { buildDelegationContext, listCollaboratorRuns, normalizeDelegationInput, resolveChildDelegationConstraints } = require('../services/agent-collaboration');
const { registerAgentDelegationBatchRoute } = require('./agent-delegation-batch');
const { getDelegationRolePoliciesForUser, saveDelegationRolePolicies } = require('../services/agent-delegation-role-policies');
const {
    createWorkflowCredential,
    deleteWorkflowCredential,
    listWorkflowCredentials,
    revertWorkflowCredentialRotation,
    rotateWorkflowCredential,
    updateWorkflowCredential
} = require('../services/workflow-credentials');
const {
    decideWorkflowApprovalRequest,
    listWorkflowApprovalRequests
} = require('../services/agent-approval-requests');
const {
    artifacts: {
        createAgentArtifactVersion,
        createStandaloneArtifact,
        diffAgentArtifactVersions,
        exportAgentRun,
        listAgentArtifacts,
        listAgentArtifactVersions,
        rollbackAgentArtifactVersion,
        saveAgentRunArtifact
    },
    monitoring: { getAgentMetrics, getAgentRuntimeStatus },
    notifications: { listAgentNotifications, markAgentNotificationRead },
    runs: {
        approveAgentTool,
        refreshAgentToolApproval,
        revokeApprovedAgentTool,
        cancelAgentRun,
        pauseAgentRun,
        createAgentRun,
        finalizeCommittedTaskTransactionRun,
        finalizeRolledBackTaskTransactionRun,
        rerunAgentDagFromNode,
        rerunAgentRun,
        resumeAgentRun,
        softDeleteAgentRun
    },
    schedules: {
        createAgentSchedule,
        deleteAgentSchedule,
        listAgentSchedules,
        runAgentScheduleNow,
        updateAgentSchedule
    },
    templates: { createAgentTemplate, deleteAgentTemplate, listAgentTemplates, updateAgentTemplate },
    triggers: {
        createWorkflowTrigger,
        deleteWorkflowTrigger,
        listWorkflowTriggerEvents,
        listWorkflowTriggers,
        replayWorkflowTriggerEvent,
        rotateWorkflowTriggerToken,
        updateWorkflowTrigger
    },
    workflows: {
        createAgentWorkflow,
        deleteAgentWorkflow,
        diffAgentWorkflowVersions,
        listAgentWorkflowShareOptions,
        listAgentWorkflowVersions,
        listAgentWorkflows,
        restoreAgentWorkflow,
        restoreAgentWorkflowVersion,
        updateAgentWorkflow,
        updateAgentWorkflowMetadata,
        updateAgentWorkflowSharing
    }
} = require('../services/agent-runtime');

function allowedSkillPermissions() {
    const values = String(process.env.AGENT_SKILL_ALLOWED_PERMISSIONS || '').split(',').map(item => item.trim()).filter(Boolean);
    return values.length ? values : undefined;
}
function createAgentsRouter({ authMiddleware, logAction, automationLimiter, deviceChallengeLimiter, uploadLimiter, skillUpload }) {
    const router = express.Router();
    router.use('/agents/runs/:id', authMiddleware, require('../services/knowledge-run-access').guardKnowledgeRunRead);
    const automationGuard = typeof automationLimiter === 'function' ? automationLimiter : (req, res, next) => next();
    const residency = createAgentResidencyStore();
    router.use(createAgentControlPlaneRouter({ authMiddleware, logAction, automationLimiter }));
    router.use(createAgentDeliveryRouter({ authMiddleware, logAction, automationLimiter, deviceChallengeLimiter }));

    registerAgentRoutingRoutes(router, { authMiddleware, automationGuard, logAction });

    registerAgentApiOperationRoutes(router, { authMiddleware, automationGuard, logAction });
    registerAgentToolTestRoute({ router, authMiddleware, logAction });

    registerAgentTaskDraftRoutes(router, { authMiddleware, automationGuard, logAction, createAgentRun });

    router.get('/agents/skills', authMiddleware, asyncHandler(async (req, res) => {
        res.json(await getAgentSkillPage(req.user, { includeDisabled: req.query.includeDisabled === 'true', cursor: req.query.cursor }));
    }));

    router.get('/agents/skills/discovery', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await searchSkillsForUser(req.user, req.query) });
    }));

    router.post('/agents/skills/discovery/describe', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await describeSkillForUser(req.user, req.body?.reference) });
    }));

    registerAgentLifecycleHookRoutes(router, { authMiddleware, automationGuard, logAction });

    router.get('/agents/delegation/role-policies', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await getDelegationRolePoliciesForUser(req.user) });
    }));

    router.put('/agents/delegation/role-policies', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const result = await saveDelegationRolePolicies(req.user, req.body?.policies || req.body || {});
        logAction(req, '更新 Agent 协作角色策略', `组织: ${result.organizationId}`);
        res.json({ success: true, data: result });
    }));

    router.post('/agents/skills', authMiddleware, asyncHandler(async (req, res) => {
        // 配方型技能的唯一创作入口是单文件 SKILL.md；旧 YAML/JSON 直写接口保留路径
        // 仅用于给旧客户端明确迁移提示，不能再绕开 strictSpec、scope 剥离和 Frontmatter 白名单。
        res.status(410).json({
            error: '技能创作入口已迁移至 POST /api/agents/skills/source，请提交严格校验的 SKILL.md。',
            code: 'AGENT_SKILL_SOURCE_REQUIRED'
        });
    }));

    router.post('/agents/skills/package', authMiddleware, uploadLimiter || ((_req, _res, next) => next()), ...(skillUpload?.single ? skillUpload.single('file') : []), asyncHandler(async (req, res) => {
        if (!req.file?.path) return res.status(400).json({ error: '请选择 .skill.zip 文件。' });
        try {
            const allowedPermissions = allowedSkillPermissions();
            const verified = await verifySkillPackage(req.file.path, {
                allowedPermissions,
                requireSignature: process.env.AGENT_SKILL_REQUIRE_SIGNATURE !== 'false',
                publicKey: process.env.AGENT_SKILL_PUBLIC_KEY || ''
            });
            const installed = await installSkillPackage(req.file.path, {
                allowedPermissions,
                requireSignature: process.env.AGENT_SKILL_REQUIRE_SIGNATURE !== 'false',
                publicKey: process.env.AGENT_SKILL_PUBLIC_KEY || '',
                installRoot: process.env.AGENT_SKILL_ROOT
            });
            const version = await createSkillVersion(req.user, {
                manifest: verified.manifest.manifest,
                instructions: verified.package.instructions,
                packageRoot: installed.installDir,
                allowedPermissions,
                requireSignature: process.env.AGENT_SKILL_REQUIRE_SIGNATURE !== 'false',
                // 分离式签名必须随版本信封持久化，后续验证才能复建同一包摘要载荷。
                packageSignature: verified.signatureForm === 'detached' ? verified.package.signature : '',
                packageDigest: verified.package.digest,
                keyId: verified.manifest.manifest.keyId || 'default',
                publicKey: process.env.AGENT_SKILL_PUBLIC_KEY || ''
            });
            logAction(req, '导入 Agent Skill 包草稿', `Skill: ${version.name}@${version.version}，包摘要: ${installed.package.digest}`);
            res.status(201).json({ success: true, version, package: { digest: installed.package.digest, installDir: installed.installDir, bytes: installed.package.bytes }, status: 'draft' });
        } finally {
            if (req.file?.path) await require('fs/promises').rm(req.file.path, { force: true }).catch(() => {});
        }
    }));

    router.get('/agents/runtime-packs/console', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ available: isSuperAdmin(req.user) && isRuntimePackConsoleEnabled() });
    }));

    router.get('/agents/runtime-packs', authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user) || !isRuntimePackConsoleEnabled()) {
            return res.status(404).json({ error: '运行资源包控制台未启用。', code: 'AGENT_RUNTIME_PACK_CONSOLE_DISABLED' });
        }
        res.json({ data: await listRuntimePacks({ root: process.env.PIVOT_RUNTIME_PACK_ROOT }) });
    }));

    router.post('/agents/runtime-packs/sync', authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user) || !isRuntimePackConsoleEnabled()) {
            return res.status(404).json({ error: '运行资源包控制台未启用。', code: 'AGENT_RUNTIME_PACK_CONSOLE_DISABLED' });
        }
        const result = await syncRuntimePack(req.body?.manifest || {}, { root: process.env.PIVOT_RUNTIME_PACK_ROOT, networkPolicy: req.body?.networkPolicy || req.body?.network_policy });
        logAction(req, '同步 Agent 运行时资源包', `资源包: ${result.manifest.id}@${result.manifest.version}`);
        res.status(201).json({ success: true, pack: { type: result.manifest.type, id: result.manifest.id, version: result.manifest.version, sha256: result.manifest.sha256, target: result.target } });
    }));

    router.post('/agents/skills/:name/disable', authMiddleware, asyncHandler(async (req, res) => {
        const changes = await disableAgentSkill(req.params.name, req.user);
        if (!changes) return res.status(404).json({ error: 'Skill 不存在或无权操作。' });
        logAction(req, '停用 Agent Skill', `Skill: ${req.params.name}`);
        res.json({ success: true });
    }));

    // 公开支持的模型路由策略，供前端下拉填充
    router.get('/agents/model-routers', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ strategies: listModelRouterStrategies() });
    }));

    router.get('/agents/model-quality-profiles', authMiddleware, asyncHandler(async (req, res) => {
        const taskType = String(req.query.taskType || req.query.task_type || 'general').trim().slice(0, 32) || 'general';
        res.json({ data: await getModelQualityProfiles(req.user, taskType), taskType });
    }));

    router.get('/agents/runtime', authMiddleware, asyncHandler(async (req, res) => {
        res.json(await getAgentRuntimeStatus(req.user));
    }));

    router.get('/agents/residencies', authMiddleware, asyncHandler(async (req, res) => {
        const allUsers = String(req.query.scope || '').toLowerCase() === 'all' && isSuperAdmin(req.user);
        const data = allUsers
            ? await residency.listAllResidents({ status: req.query.status, limit: req.query.limit })
            : await residency.listResidents({ user: req.user, status: req.query.status, limit: req.query.limit });
        res.json({
            data,
            scope: allUsers ? 'all' : 'self',
            config: residency.config
        });
    }));

    router.post('/agents/residencies/sweep', authMiddleware, asyncHandler(async (req, res) => {
        const allUsers = String(req.body?.scope || '').toLowerCase() === 'all' && isSuperAdmin(req.user);
        const evicted = await residency.sweepResidents({ userId: allUsers ? null : req.user.id });
        logAction(req, '清理 Agent Residency', `范围: ${allUsers ? '全部用户' : '当前用户'}，清理数量: ${evicted}`);
        res.json({ success: true, evicted, scope: allUsers ? 'all' : 'self' });
    }));

    router.post('/agents/residencies/:residentId/evict', authMiddleware, asyncHandler(async (req, res) => {
        const allUsers = String(req.body?.scope || '').toLowerCase() === 'all' && isSuperAdmin(req.user);
        const resident = allUsers
            ? await residency.evictResidentForAdmin({ residentId: req.params.residentId })
            : await residency.evictResident({ user: req.user, residentId: req.params.residentId });
        if (!resident) return res.status(404).json({ error: '常驻 Agent 不存在或无权操作。' });
        logAction(req, '驱逐 Agent Residency', `常驻实例: ${resident.resident_id}`);
        res.json({ success: true, data: resident });
    }));

    router.get('/agents/metrics', authMiddleware, asyncHandler(async (req, res) => {
        res.json(await getAgentMetrics(req.user, req.query.days));
    }));

    router.get('/agents/acceptance-evidence', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listDomainAcceptanceEvidence(req.user, { domainKey: req.query.domainKey || req.query.domain_key }) });
    }));
    router.get('/agents/acceptance-evidence/committee-members', authMiddleware, asyncHandler(async (req, res) => {
        const committee = await listDomainAcceptanceCommitteeMembers(req.user);
        res.json({ data: committee.members, eligibleAdmins: committee.eligibleAdmins });
    }));
    router.put('/agents/acceptance-evidence/committee-members/:role', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const member = await saveDomainAcceptanceCommitteeMember(req.user, { ...(req.body || {}), role: req.params.role });
        logAction(req, '配置领域五分验收委员会成员', `角色: ${member.role}，用户: ${member.userId}`);
        res.json({ success: true, member });
    }));
    router.post('/agents/acceptance-evidence', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const evidence = await submitDomainAcceptanceEvidence(req.user, req.body || {});
        logAction(req, '提交领域五分验收证据', `领域: ${evidence.domainKey}，类型: ${evidence.evidenceType}`);
        res.status(201).json({ success: true, evidence });
    }));
    router.put('/agents/acceptance-evidence/:id/verification', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const evidence = await verifyDomainAcceptanceEvidence(req.user, req.params.id, req.body || {});
        logAction(req, '核验领域五分验收证据', `领域: ${evidence.domainKey}，状态: ${evidence.status}`);
        res.json({ success: true, evidence });
    }));
    router.post('/agents/acceptance-evidence/:id/committee-attestations', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const attestation = await attestDomainAcceptanceCommitteeEvidence(req.user, req.params.id, req.body || {});
        logAction(req, '委员会签署领域五分验收证据', `证据: ${req.params.id}，角色: ${attestation.role}`);
        res.status(201).json({ success: true, attestation });
    }));

    router.get('/agents/prompt-sections', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listPromptSectionVersions(req.user) });
    }));

    router.post('/agents/prompt-sections', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '只有系统管理员可以提交稳定 Prompt 草稿。', code: 'AGENT_PROMPT_ADMIN_REQUIRED' });
        const section = await saveStablePromptSectionDraft(req.user, req.body || {});
        logAction(req, '提交稳定 Prompt 草稿', `Section: ${section.key}@${section.version}`);
        res.status(201).json({ success: true, data: section });
    }));

    router.post('/agents/prompt-sections/:id/approve', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        if (!isAdmin(req.user)) return res.status(403).json({ error: '只有管理员可以批准稳定 Prompt 草稿。', code: 'AGENT_PROMPT_ADMIN_REQUIRED' });
        const section = await approveStablePromptSectionDraft(req.user, req.params.id);
        if (!section) return res.status(404).json({ error: 'Prompt 草稿不存在或当前不可批准。' });
        logAction(req, '批准稳定 Prompt 草稿', `Section: ${section.key}@${section.version}`);
        res.json({ success: true, data: section });
    }));

    registerAgentEvaluationRoutes(router, { authMiddleware, logAction, createAgentRun });

    router.post('/agents/preflight', authMiddleware, asyncHandler(async (req, res) => {
        res.json(await preflightAgentRun(req.user, req.body || {}));
    }));

    router.get('/agents/templates', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listAgentTemplates(req.user) });
    }));

    router.post('/agents/templates', authMiddleware, asyncHandler(async (req, res) => {
        const template = await createAgentTemplate(req.user, req.body || {});
        logAction(req, '创建智能体模板', `模板ID: ${template.id}，名称: ${template.name}`);
        res.status(201).json({ success: true, template });
    }));

    router.put('/agents/templates/:id', authMiddleware, asyncHandler(async (req, res) => {
        const template = await updateAgentTemplate(req.params.id, req.user, req.body || {});
        if (!template) return res.status(404).json({ error: '智能体模板不存在或无权修改。' });
        logAction(req, '更新智能体模板', `模板ID: ${template.id}，名称: ${template.name}`);
        res.json({ success: true, template });
    }));

    router.delete('/agents/templates/:id', authMiddleware, asyncHandler(async (req, res) => {
        const template = await deleteAgentTemplate(req.params.id, req.user);
        if (!template) return res.status(404).json({ error: '智能体模板不存在或无权删除。' });
        logAction(req, '删除智能体模板', `模板ID: ${template.id}，名称: ${template.name}`);
        res.json({ success: true });
    }));

    registerWorkflowEditorRoutes(router, authMiddleware); router.get('/agents/workflows', authMiddleware, asyncHandler(async (req, res) => {
        const query = req.query.query;
        if (query !== undefined && (typeof query !== 'string' || query.length > 120)) {
            return res.status(400).json({ error: '工作流搜索词不能超过 120 个字符。' });
        }
        const publishedOnly = req.query.view === 'published';
        if (publishedOnly) res.set('Cache-Control', 'private, no-store');
        res.json(await listAgentWorkflows(req.user, { query, publishedOnly, paginated: true,
            page: req.query.page, limit: normalizeLimit(req.query.limit, 100, 100) }));
    }));

    router.get('/agents/workflows/share-options', authMiddleware, asyncHandler(async (req, res) => {
        res.json(await listAgentWorkflowShareOptions(req.user));
    }));

    router.get('/agents/workflows/:id/dependencies', authMiddleware, asyncHandler(async (req, res) => {
        const resolved = await resolveAgentWorkflowVersion(req.params.id, req.user, 'published');
        if (!resolved) return res.status(404).json({ error: '共享工作流不存在、无权访问或尚未发布。' });
        res.json(await getAgentWorkflowDependencyConfiguration(resolved, req.user));
    }));

    router.put('/agents/workflows/:id/dependencies', authMiddleware, asyncHandler(async (req, res) => {
        const resolved = await resolveAgentWorkflowVersion(req.params.id, req.user, 'published');
        if (!resolved) return res.status(404).json({ error: '共享工作流不存在、无权访问或尚未发布。' });
        const configuration = await saveAgentWorkflowDependencyConfiguration(resolved, req.user, req.body || {});
        logAction(req, '确认共享工作流依赖映射', `工作流ID: ${resolved.workflow.id}，发布版本: ${resolved.version}`);
        res.json({ success: true, ...configuration });
    }));

    router.post('/agents/workflows', authMiddleware, asyncHandler(async (req, res) => {
        const workflow = await createAgentWorkflow(req.user, req.body || {});
        logAction(req, '保存智能体工作流', `工作流ID: ${workflow.id}，名称: ${workflow.name}，版本: ${workflow.current_version}`);
        res.status(201).json({ success: true, workflow });
    }));

    router.put('/agents/workflows/:id', authMiddleware, asyncHandler(async (req, res) => {
        const workflow = await updateAgentWorkflow(req.params.id, req.user, req.body || {});
        if (!workflow) return res.status(404).json({ error: '智能体工作流不存在或无权修改。' });
        logAction(req, '更新智能体工作流', `工作流ID: ${workflow.id}，名称: ${workflow.name}，版本: ${workflow.current_version}`);
        res.json({ success: true, workflow });
    }));

    router.patch('/agents/workflows/:id/metadata', authMiddleware, asyncHandler(async (req, res) => {
        const workflow = await updateAgentWorkflowMetadata(req.params.id, req.user, req.body || {});
        if (!workflow) return res.status(404).json({ error: '智能体工作流不存在或无权修改。' });
        logAction(req, '更新智能体工作流信息', `工作流ID: ${workflow.id}，名称: ${workflow.name}`);
        res.json({ success: true, workflow });
    }));

    router.patch('/agents/workflows/:id/sharing', authMiddleware, asyncHandler(async (req, res) => {
        const workflow = await updateAgentWorkflowSharing(req.params.id, req.user, req.body || {});
        if (!workflow) return res.status(404).json({ error: '智能体工作流不存在或无权修改共享设置。' });
        logAction(req, '更新智能体工作流共享设置', `工作流ID: ${workflow.id}，范围: ${workflow.scope}，单位: ${(workflow.allowed_units || []).join(',') || '-'}，个人: ${(workflow.allowed_user_ids || []).join(',') || '-'}`);
        res.json({ success: true, workflow });
    }));

    router.post('/agents/workflows/:id/publish', authMiddleware, asyncHandler(async (req, res) => {
        const release = await publishWorkflowRelease(req.params.id, req.user, {
            ...(req.body || {}),
            version: req.body?.version || 'current',
            fixedEvaluationRequired: req.body?.fixedEvaluationRequired === true
        });
        if (!release) return res.status(404).json({ error: '智能体工作流或目标版本不存在。' });
        const workflow = await getAgentWorkflowForUser(req.params.id, req.user);
        logAction(req, '发布智能体工作流版本', `工作流ID: ${req.params.id}，发布版本: ${workflow?.published_version || '-'}`);
        res.json({ success: true, workflow, release });
    }));

    router.get('/agents/workflows/:id/versions', authMiddleware, asyncHandler(async (req, res) => {
        const versions = await listAgentWorkflowVersions(req.params.id, req.user);
        if (!versions) return res.status(404).json({ error: '智能体工作流不存在。' });
        res.json({ data: versions });
    }));

    router.get('/agents/workflows/:id/diff', authMiddleware, asyncHandler(async (req, res) => {
        const diff = await diffAgentWorkflowVersions(req.params.id, req.user, req.query.from, req.query.to || 'current');
        if (!diff) return res.status(404).json({ error: '智能体工作流或版本不存在。' });
        res.json(diff);
    }));

    router.post('/agents/workflows/:id/versions/:version/restore', authMiddleware, asyncHandler(async (req, res) => {
        const workflow = await restoreAgentWorkflowVersion(req.params.id, req.user, req.params.version);
        if (!workflow) return res.status(404).json({ error: '智能体工作流或目标版本不存在。' });
        logAction(req, '回滚智能体工作流版本', `工作流ID: ${workflow.id}，当前版本: ${workflow.current_version}`);
        res.json({ success: true, workflow });
    }));

    router.delete('/agents/workflows/:id', authMiddleware, asyncHandler(async (req, res) => {
        const workflow = await deleteAgentWorkflow(req.params.id, req.user);
        if (!workflow) return res.status(404).json({ error: '智能体工作流不存在或无权删除。' });
        logAction(req, '删除智能体工作流', `工作流ID: ${workflow.id}，名称: ${workflow.name}`);
        res.json({ success: true, workflow: { id: workflow.id, name: workflow.name } });
    }));

    // 恢复已删除工作流
    router.patch('/agents/workflows/:id/restore', authMiddleware, asyncHandler(async (req, res) => {
        const workflow = await restoreAgentWorkflow(req.params.id, req.user);
        if (!workflow) return res.status(404).json({ error: '工作流不存在、未删除或已超过 30 天恢复期限。' });
        logAction(req, '恢复智能体工作流', `工作流ID: ${workflow.id}，名称: ${workflow.name}`);
        res.json({ success: true, workflow });
    }));

    // 工作流触发器：入站 Webhook、文件落地和数据变更三类触发方式的管理入口
    router.get('/agents/triggers', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listWorkflowTriggers(req.user) });
    }));

    router.get('/agents/triggers/:id/events', authMiddleware, asyncHandler(async (req, res) => {
        const events = await listWorkflowTriggerEvents(req.params.id, req.user, { limit: req.query.limit });
        if (events === null) return res.status(404).json({ error: '触发器不存在或无权查看事件。' });
        res.json({ success: true, data: events });
    }));

    router.post('/agents/triggers/events/:eventId/replay', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const result = await replayWorkflowTriggerEvent(req.params.eventId, req.user);
        if (!result) return res.status(404).json({ error: '触发事件不存在或无权重放。' });
        logAction(req, '重放工作流触发事件', `事件ID: ${req.params.eventId}，任务ID: ${result.run.id}`);
        res.status(202).json({ success: true, ...result });
    }));

    router.post('/agents/triggers', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const { trigger, token } = await createWorkflowTrigger(req.user, req.body || {});
        logAction(req, '创建工作流触发器', `触发器ID: ${trigger.id}，名称: ${trigger.name}，方式: ${trigger.trigger_type}`);
        // 明文令牌只在创建时返回一次，之后无法再次查看
        res.status(201).json({ success: true, trigger, token });
    }));

    router.put('/agents/triggers/:id', authMiddleware, asyncHandler(async (req, res) => {
        const trigger = await updateWorkflowTrigger(req.params.id, req.user, req.body || {});
        if (!trigger) return res.status(404).json({ error: '触发器不存在或无权修改。' });
        logAction(req, '更新工作流触发器', `触发器ID: ${trigger.id}，名称: ${trigger.name}`);
        res.json({ success: true, trigger });
    }));

    router.post('/agents/triggers/:id/rotate-token', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const result = await rotateWorkflowTriggerToken(req.params.id, req.user);
        if (!result) return res.status(404).json({ error: '触发器不存在或无权操作。' });
        logAction(req, '轮换工作流触发器令牌', `触发器ID: ${result.trigger.id}，名称: ${result.trigger.name}`);
        res.json({ success: true, trigger: result.trigger, token: result.token });
    }));

    router.delete('/agents/triggers/:id', authMiddleware, asyncHandler(async (req, res) => {
        const trigger = await deleteWorkflowTrigger(req.params.id, req.user);
        if (!trigger) return res.status(404).json({ error: '触发器不存在或无权删除。' });
        logAction(req, '删除工作流触发器', `触发器ID: ${trigger.id}，名称: ${trigger.name}`);
        res.json({ success: true, trigger: { id: trigger.id, name: trigger.name } });
    }));

    // 工作流凭据库：加密落库，明文只在运行时注入，接口只返回元数据
    router.get('/agents/credentials', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listWorkflowCredentials(req.user) });
    }));

    router.post('/agents/credentials', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const credential = await createWorkflowCredential(req.user, req.body || {});
        logAction(req, '创建工作流凭据', `凭据ID: ${credential.id}，引用名: ${credential.slug}`);
        res.status(201).json({ success: true, credential });
    }));

    router.put('/agents/credentials/:id', authMiddleware, asyncHandler(async (req, res) => {
        const credential = await updateWorkflowCredential(req.params.id, req.user, req.body || {});
        if (!credential) return res.status(404).json({ error: '凭据不存在或无权修改。' });
        logAction(req, '更新工作流凭据', `凭据ID: ${credential.id}，引用名: ${credential.slug}`);
        res.json({ success: true, credential });
    }));

    router.post('/agents/credentials/:id/rotate', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const credential = await rotateWorkflowCredential(req.params.id, req.user, req.body || {});
        if (!credential) return res.status(404).json({ error: '凭据不存在或无权操作。' });
        logAction(req, '轮换工作流凭据', `凭据ID: ${credential.id}，引用名: ${credential.slug}，版本: ${credential.version}`);
        res.json({ success: true, credential });
    }));

    router.post('/agents/credentials/:id/revert', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const credential = await revertWorkflowCredentialRotation(req.params.id, req.user);
        if (!credential) return res.status(404).json({ error: '凭据不存在或无权操作。' });
        logAction(req, '撤销工作流凭据轮换', `凭据ID: ${credential.id}，引用名: ${credential.slug}，版本: ${credential.version}`);
        res.json({ success: true, credential });
    }));

    router.delete('/agents/credentials/:id', authMiddleware, asyncHandler(async (req, res) => {
        const credential = await deleteWorkflowCredential(req.params.id, req.user);
        if (!credential) return res.status(404).json({ error: '凭据不存在或无权删除。' });
        logAction(req, '删除工作流凭据', `凭据ID: ${credential.id}，引用名: ${credential.slug}`);
        res.json({ success: true, credential: { id: credential.id, slug: credential.slug } });
    }));

    router.get('/agents/schedules', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listAgentSchedules(req.user) });
    }));

    router.post('/agents/schedules', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const schedule = await createAgentSchedule(req.user, req.body || {});
        const cfg = parseJsonObject(schedule.run_config) || {};
        const isWorkflow = cfg.runMode === 'dag' || Boolean(cfg.workflowId);
        logAction(req, isWorkflow ? '创建工作流计划' : '创建智能体计划', `计划ID: ${schedule.id}，名称: ${schedule.name}${cfg.workflowId ? `，工作流ID: ${cfg.workflowId}` : ''}`);
        res.status(201).json({ success: true, schedule });
    }));

    router.put('/agents/schedules/:id', authMiddleware, asyncHandler(async (req, res) => {
        const schedule = await updateAgentSchedule(req.params.id, req.user, req.body || {});
        if (!schedule) return res.status(404).json({ error: '智能体计划不存在或无权修改。' });
        const cfg = parseJsonObject(schedule.run_config) || {};
        const isWorkflow = cfg.runMode === 'dag' || Boolean(cfg.workflowId);
        logAction(req, isWorkflow ? '更新工作流计划' : '更新智能体计划', `计划ID: ${schedule.id}，名称: ${schedule.name}${cfg.workflowId ? `，工作流ID: ${cfg.workflowId}` : ''}`);
        res.json({ success: true, schedule });
    }));

    router.post('/agents/schedules/:id/run', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const schedule = await queryOne('SELECT * FROM agent_schedules WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [req.params.id, req.user.id]);
        const run = await runAgentScheduleNow(req.params.id, req.user, { idempotencyKey: req.get('Idempotency-Key') });
        if (!run) return res.status(404).json({ error: '智能体计划不存在。' });
        const cfg = schedule ? (parseJsonObject(schedule.run_config) || {}) : {};
        const isWorkflow = cfg.runMode === 'dag' || Boolean(cfg.workflowId);
        logAction(
            req,
            isWorkflow ? '手动运行工作流计划' : '手动运行智能体计划',
            `任务ID: ${run.id}，计划ID: ${req.params.id}${schedule?.name ? `，名称: ${schedule.name}` : ''}${cfg.workflowId ? `，工作流ID: ${cfg.workflowId}` : ''}`
        );
        res.status(202).json({ success: true, run });
    }));

    router.delete('/agents/schedules/:id', authMiddleware, asyncHandler(async (req, res) => {
        const schedule = await deleteAgentSchedule(req.params.id, req.user);
        if (!schedule) return res.status(404).json({ error: '智能体计划不存在或无权删除。' });
        const cfg = parseJsonObject(schedule.run_config) || {};
        const isWorkflow = cfg.runMode === 'dag' || Boolean(cfg.workflowId);
        logAction(req, isWorkflow ? '删除工作流计划' : '删除智能体计划', `计划ID: ${schedule.id}，名称: ${schedule.name}`);
        res.json({ success: true });
    }));

    router.get('/agents/notifications', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listAgentNotifications(req.user, normalizeLimit(req.query.limit, 20, 100)) });
    }));

    router.post('/agents/notifications/:id/read', authMiddleware, asyncHandler(async (req, res) => {
        const notification = await markAgentNotificationRead(req.params.id, req.user);
        if (!notification) return res.status(404).json({ error: '通知不存在。' });
        res.json({ success: true, notification });
    }));

    router.get('/agents/approval-requests', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listWorkflowApprovalRequests(req.user, { status: req.query.status }) });
    }));

    router.get('/agents/runs/:id/approval-requests', authMiddleware, asyncHandler(async (req, res) => {
        const requests = (await listWorkflowApprovalRequests(req.user, { status: req.query.status }))
            .filter(item => String(item.run_id || '') === String(req.params.id || ''));
        res.json({ data: requests });
    }));

    router.post('/agents/approval-requests/:id/decision', authMiddleware, asyncHandler(async (req, res) => {
        const request = await decideWorkflowApprovalRequest(req.params.id, req.user, req.body || {});
        if (!request) return res.status(404).json({ error: '审批请求不存在或已处理。' });
        logAction(
            req,
            req.body?.approve === false || String(req.body?.decision || '').toLowerCase() === 'reject'
                ? '拒绝工作流审批'
                : '批准工作流审批',
            `请求ID: ${request.id}，状态: ${request.status}`
        );
        res.json({ success: true, request });
    }));

    router.get('/agents/artifacts', authMiddleware, asyncHandler(async (req, res) => {
        const view = ['selector', 'summary'].includes(req.query.view) ? req.query.view : 'full';
        res.json({ data: await listAgentArtifacts(req.user, normalizeLimit(req.query.limit, 30, 100), view) });
    }));

    router.post('/agents/artifacts', authMiddleware, asyncHandler(async (req, res) => {
        const artifact = await createStandaloneArtifact(req.user, req.body || {});
        if (!artifact) return res.status(404).json({ error: '独立文档产物不存在或无权修改。' });
        logAction(req, '保存独立文档产物', `结果ID: ${artifact.id}，类型: ${artifact.type || 'document'}`);
        res.status(201).json({ success: true, artifact });
    }));

    router.get('/agents/artifacts/:id/versions', authMiddleware, asyncHandler(async (req, res) => {
        const { view, page, limit } = req.query;
        const result = await listAgentArtifactVersions(req.params.id, req.user, { view, page, limit });
        if (!result) return res.status(404).json({ error: '智能体结果不存在。' });
        res.json(result);
    }));

    router.post('/agents/artifacts/:id/versions', authMiddleware, asyncHandler(async (req, res) => {
        const artifact = await createAgentArtifactVersion(req.params.id, req.user, req.body || {});
        if (!artifact) return res.status(404).json({ error: '智能体结果不存在。' });
        logAction(req, '新增智能体结果版本', `结果ID: ${artifact.id}，版本: ${artifact.current_version || '-'}`);
        res.status(201).json({ success: true, artifact });
    }));

    router.get('/agents/artifacts/:id/diff', authMiddleware, asyncHandler(async (req, res) => {
        const result = await diffAgentArtifactVersions(req.params.id, req.user, req.query.from, req.query.to);
        if (!result) return res.status(404).json({ error: '智能体结果不存在。' });
        res.json(result);
    }));

    router.post('/agents/artifacts/:id/rollback', authMiddleware, asyncHandler(async (req, res) => {
        const artifact = await rollbackAgentArtifactVersion(req.params.id, req.user, req.body?.version, req.body?.note || '', req.body?.expectedVersion);
        if (!artifact) return res.status(404).json({ error: '智能体结果不存在。' });
        logAction(req, '回滚智能体结果版本', `结果ID: ${artifact.id}，目标版本: ${req.body?.version}`);
        res.json({ success: true, artifact });
    }));

    router.get('/agents/artifacts/:id/annotations', authMiddleware, asyncHandler(async (req, res) => {
        const result = await listAgentArtifactAnnotations(req.params.id, req.user, { status: req.query.status, limit: req.query.limit });
        if (!result) return res.status(404).json({ error: '智能体结果不存在。' });
        res.json(result);
    }));

    router.post('/agents/artifacts/:id/annotations', authMiddleware, asyncHandler(async (req, res) => {
        const annotation = await createAgentArtifactAnnotation(req.params.id, req.user, req.body || {});
        if (!annotation) return res.status(404).json({ error: '智能体结果不存在。' });
        logAction(req, '新增产物修改批注', `结果ID: ${req.params.id}，批注ID: ${annotation.id}`);
        res.status(201).json({ success: true, annotation });
    }));

    router.patch('/agents/artifacts/:id/annotations/:annotationId', authMiddleware, asyncHandler(async (req, res) => {
        const annotation = await updateAgentArtifactAnnotation(req.params.id, req.params.annotationId, req.user, req.body || {});
        if (!annotation) return res.status(404).json({ error: '批注不存在或无权操作。' });
        logAction(req, '更新产物修改批注', `结果ID: ${req.params.id}，批注ID: ${annotation.id}，状态: ${annotation.status}`);
        res.json({ success: true, annotation });
    }));

    router.get('/agents/runs', authMiddleware, asyncHandler(async (req, res) => {
        const result = await listRuns(req.user, {
            page: req.query.page,
            limit: normalizeLimit(req.query.limit, 15, 100),
            status: req.query.status,
            query: req.query.query,
            runType: req.query.runType || req.query.run_type || req.query.type,
            workflowId: req.query.workflowId,
            workflowDraftKey: req.query.workflowDraftKey,
            scheduleId: req.query.scheduleId || req.query.schedule_id,
            includePreview: req.query.includePreview || req.query.include_preview
        });
        res.json(result);
    }));

    router.post('/agents/runs/:id/feedback', authMiddleware, asyncHandler(async (req, res) => {
        const feedback = await recordAgentFeedback(req.user, req.params.id, req.body || {});
        if (!feedback) return res.status(404).json({ error: '任务不存在或无权反馈。' });
        logAction(req, '提交 Agent 结果反馈', `任务ID: ${req.params.id}，结果: ${feedback.outcome}`);
        res.status(201).json({ success: true, feedback });
    }));

    // 普通聊天页面在刷新、切换设备或短暂断线后，用会话 ID 找回仍在执行的 Agent。
    // 该路由必须放在 /agents/runs/:id 之前，避免被当成运行 ID。
    router.get('/agents/runs/chat-active', authMiddleware, asyncHandler(async (req, res) => {
        const sessionId = String(req.query.sessionId || '').trim();
        if (!sessionId) return res.json({ runs: [] });
        const runs = await listChatAgentRunsForSession(sessionId, req.user.id, { limit: req.query.limit });
        res.json({ runs });
    }));

    router.get('/agents/runs/deleted/audit', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listDeletedRunsForAdmin(req.user, normalizeLimit(req.query.limit, 100, 200)) });
    }));

    router.post('/agents/runs', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const idempotencyKey = String(req.get('Idempotency-Key') || '').trim().slice(0, 180);
        const run = await createAgentRun({
            user: req.user,
            goal: req.body?.goal,
            modelId: req.body?.modelId,
            sessionId: req.body?.sessionId,
            title: req.body?.title,
            maxSteps: req.body?.maxSteps,
            priority: req.body?.priority,
            runMode: req.body?.runMode,
            toolPolicy: req.body?.toolPolicy,
            toolAllowlist: req.body?.toolAllowlist,
            approvalPolicy: req.body?.approvalPolicy,
            timeoutMs: req.body?.timeoutMs,
            toolTimeoutMs: req.body?.toolTimeoutMs,
            retryLimit: req.body?.retryLimit,
            maxTokenBudget: req.body?.maxTokenBudget,
            budgetConfig: req.body?.budgetConfig || req.body?.budget_config,
            networkPolicy: req.body?.networkPolicy || req.body?.network_policy,
            templateId: req.body?.templateId,
            scheduleId: null,
            dedupeKey: idempotencyKey ? `manual:${idempotencyKey}` : null,
            requestDigest: idempotencyKey ? createHash('sha256').update(canonicalJson(req.body || {})).digest('hex') : null,
            contextConfig: req.body?.contextConfig,
            taskContract: req.body?.taskContract || req.body?.task_contract,
            metadata: sanitizeExternalRunMetadata(req.body?.metadata),
            dagSpec: req.body?.dagSpec,
            dagInputs: req.body?.dagInputs || req.body?.dag_inputs,
            workflowId: req.body?.workflowId || req.body?.workflow_id,
            workflowVersion: req.body?.workflowVersion || req.body?.workflow_version,
            modelRouter: req.body?.modelRouter || req.body?.model_router
            ,forkHistory: req.body?.forkHistory || req.body?.fork_history || 'none'
            ,skillId: req.body?.skillId || req.body?.skill_id
            ,skillName: req.body?.skillName || req.body?.skill_name
            ,skillReference: req.body?.skillReference ?? req.body?.skill_reference ?? null
            ,skillInputs: req.body?.skillInputs
        });
        logAction(req, '创建智能体任务', `任务ID: ${run.id}`, { runId: run.id, result: 'accepted' });
        res.status(202).json({ success: true, run });
    }));

    registerChatTaskFeedRoutes(router, { authMiddleware, pauseAgentRun, refreshAgentToolApproval, logAction });
    registerAgentRunControlRoutes(router, { authMiddleware, automationGuard, logAction,
        cancelAgentRun, approveAgentTool, revokeApprovedAgentTool, resumeAgentRun, listSteps });

    router.get('/agents/runs/:id', authMiddleware, asyncHandler(async (req, res) => {
        const detail = await getRunDetailForUser(req.params.id, req.user, { view: ['overview', 'progress'].includes(req.query.view) ? req.query.view : 'full' });
        if (!detail) return res.status(404).json({ error: '智能体任务不存在。' });
        res.json(detail);
    }));

    registerAgentRunEvidenceRoutes(router, { authMiddleware, automationGuard, logAction, finalizeCommittedTaskTransactionRun, finalizeRolledBackTaskTransactionRun });

    router.get('/agents/runs/:id/collaborators', authMiddleware, asyncHandler(async (req, res) => {
        const collaborators = await listCollaboratorRuns(req.params.id, req.user);
        if (!collaborators) return res.status(404).json({ error: '父任务不存在或无权访问。' });
        res.json({ success: true, data: collaborators });
    }));

    router.post('/agents/runs/:id/delegate', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const context = await buildDelegationContext(req.params.id, req.user);
        if (!context) return res.status(404).json({ error: '父任务不存在或无权委派。' });
        const delegation = normalizeDelegationInput(req.body || {});
        const constraints = resolveChildDelegationConstraints(context, delegation);
        const child = await createAgentRun({
            user: req.user,
            parentRunId: context.parentRunId,
            goal: delegation.goal,
            title: delegation.title,
            modelId: constraints.modelId,
            maxSteps: constraints.maxSteps,
            maxTokenBudget: constraints.maxTokenBudget,
            timeoutMs: constraints.timeoutMs,
            toolTimeoutMs: constraints.toolTimeoutMs,
            runMode: constraints.runMode,
            approvalPolicy: constraints.approvalPolicy,
            toolPolicy: constraints.toolPolicy,
            toolAllowlist: constraints.toolAllowlist,
            networkPolicy: constraints.networkPolicy,
            forkHistory: delegation.forkHistory,
            dedupeKey: req.get('Idempotency-Key') ? `delegate:${context.parentRunId}:${String(req.get('Idempotency-Key')).slice(0, 180)}` : null,
            metadata: {
                source: 'delegation', parentRunId: context.parentRunId,
                collaboration: {
                    parentTitle: context.parentTitle, agentName: delegation.agentName, role: delegation.role,
                    instructions: delegation.instructions, outputSchema: delegation.outputSchema, responseFormat: delegation.responseFormat,
                    rolePolicy: constraints.rolePolicy,
                    rolePolicies: context.rolePolicies,
                    rolePolicyRevision: context.rolePolicyRevision
                }
            }
        });
        logAction(req, '委派 Agent 协作子任务', `父任务ID: ${context.parentRunId}，子任务ID: ${child.id}`);
        res.status(202).json({ success: true, run: child, parent: context });
    }));

    registerAgentDelegationBatchRoute({ router, authMiddleware, automationGuard, buildDelegationContext, createAgentRun, cancelAgentRun, logAction });

    router.get('/agents/runs/:id/events', authMiddleware, asyncHandler(async (req, res) => {
        const detail = await getRunDetailForUser(req.params.id, req.user);
        if (!detail) return res.status(404).json({ error: '智能体任务不存在。' });
        const replay = String(req.query.replay || '').toLowerCase() === 'true' || String(req.query.replay || '') === '1';
        const events = await listAgentEventsForUser(req.params.id, req.user, {
            after: req.query.after || req.query.afterSeq || 0,
            limit: req.query.limit,
            types: req.query.type || req.query.types || []
        });
        const cursor = await getAgentEventCursorForUser(req.params.id, req.user);
        const nextAfter = events.length ? Number(events[events.length - 1].event_seq || 0) : Math.max(Number(req.query.after || req.query.afterSeq || 0) || 0, 0);
        res.json({ data: events, cursor, nextAfter, hasMore: nextAfter < cursor.eventSeq, replay });
    }));

    router.get('/agents/runs/:id/events/replay', authMiddleware, asyncHandler(async (req, res) => {
        const detail = await getRunDetailForUser(req.params.id, req.user);
        if (!detail) return res.status(404).json({ error: '智能体任务不存在。' });
        const replay = await replayAgentEventsForUser(req.params.id, req.user, {
            after: req.query.after || req.query.afterSeq || 0,
            limit: req.query.limit,
            types: req.query.type || req.query.types || []
        });
        res.json({ data: replay.events, cursor: replay.cursor, nextAfter: replay.nextAfter, hasMore: replay.hasMore, replay: true });
    }));

    router.get('/agents/runs/:id/context-windows', authMiddleware, asyncHandler(async (req, res) => {
        const detail = await getRunDetailForUser(req.params.id, req.user);
        if (!detail) return res.status(404).json({ error: '智能体任务不存在。' });
        const windows = await listAgentContextWindowsForUser(req.params.id, req.user, { limit: req.query.limit });
        res.json({ data: windows });
    }));

    router.get('/agents/runs/:id/world-states', authMiddleware, asyncHandler(async (req, res) => {
        const detail = await getRunDetailForUser(req.params.id, req.user);
        if (!detail) return res.status(404).json({ error: '智能体任务不存在。' });
        const snapshots = await listAgentWorldStateSnapshotsForUser(req.params.id, req.user, {
            after: req.query.after || req.query.afterVersion || 0,
            limit: req.query.limit,
            windowId: req.query.windowId || req.query.window_id || ''
        });
        res.json({ data: snapshots });
    }));

    router.get('/agents/runs/:id/resources', authMiddleware, asyncHandler(async (req, res) => {
        const detail = await getRunDetailForUser(req.params.id, req.user);
        if (!detail) return res.status(404).json({ error: '智能体任务不存在。' });
        res.json({ data: await getAgentRunResources(req.params.id, req.user.id) });
    }));

    router.get('/agents/runs/:id/control-messages', authMiddleware, asyncHandler(async (req, res) => {
        const messages = await listAgentControlMessages(req.params.id, req.user, {
            after: req.query.after || 0,
            limit: req.query.limit,
            status: req.query.status
        });
        if (!messages) return res.status(404).json({ error: '智能体任务不存在。' });
        res.json({ data: messages });
    }));

    router.post('/agents/runs/:id/control-messages', authMiddleware, asyncHandler(async (req, res) => {
        const message = await sendAgentControlMessage({
            user: req.user,
            fromRunId: req.body?.fromRunId || req.body?.from_run_id || '',
            toRunId: req.params.id,
            type: req.body?.type || req.body?.messageType || req.body?.message_type,
            payload: req.body?.payload ?? req.body?.message ?? {},
            expiresAt: req.body?.expiresAt || req.body?.expires_at || null,
            idempotencyKey: req.get('Idempotency-Key') || req.body?.idempotencyKey || req.body?.idempotency_key || ''
        });
        logAction(req, '发送 AgentControl 消息', `目标任务ID: ${req.params.id}，消息类型: ${message.message_type}`);
        res.status(202).json({ success: true, data: message });
    }));

    router.post('/agents/runs/:id/control-messages/:messageId/ack', authMiddleware, asyncHandler(async (req, res) => {
        const message = await acknowledgeAgentControlMessage(req.params.messageId, req.user, req.params.id);
        if (!message) return res.status(404).json({ error: '消息不存在、已确认或无权访问。' });
        res.json({ success: true, data: message });
    }));

    router.get('/agents/runs/:id/tool-calls', authMiddleware, asyncHandler(async (req, res) => {
        const detail = await getRunDetailForUser(req.params.id, req.user);
        if (!detail) return res.status(404).json({ error: '智能体任务不存在。' });
        res.json({ data: await listAgentToolCalls(req.params.id, { limit: req.query.limit }) });
    }));

    router.post('/agents/runs/:id/trace/compile', authMiddleware, asyncHandler(async (req, res) => {
        const detail = await getRunDetailForUser(req.params.id, req.user);
        if (!detail) return res.status(404).json({ error: '智能体任务不存在。' });
        const calls = await listAgentToolCalls(req.params.id, { limit: req.body?.limit || 500 });
        const draft = compileTraceToWorkflow(calls, {
            title: req.body?.title,
            variables: req.body?.variables,
            filterExploration: req.body?.filterExploration !== false
        });
        logAction(req, '从智能体 Trace 编译工作流草稿', `任务ID: ${req.params.id}，节点数: ${draft.nodes.length}`);
        res.json({ success: true, draft });
    }));

    router.post('/agents/runs/:id/workflow-draft', authMiddleware, asyncHandler(async (req, res) => {
        const draft = await createWorkflowDraftFromRun(req.params.id, req.user);
        if (!draft) return res.status(404).json({ error: '自由任务不存在或无权访问。' });
        const traceCalls = await listAgentToolCalls(req.params.id, { limit: 500 });
        const traceDraft = compileTraceToWorkflow(traceCalls, {
            title: draft.name,
            filterExploration: true
        });
        draft.traceDraft = traceDraft;
        draft.dagSpec = draft.dagSpec?.nodes?.length ? draft.dagSpec : traceDraft.dagSpec;
        draft.traceYaml = traceDraft.yaml;
        draft.summary = { ...draft.summary, traceNodeCount: traceDraft.nodes.length, traceCompiled: true };
        logAction(req, '从自由任务生成工作流草稿', `任务ID: ${req.params.id}，节点数: ${draft.summary?.nodeCount || 0}`);
        res.json({ success: true, draft });
    }));

    router.get('/agents/runs/:id/export', authMiddleware, asyncHandler(async (req, res) => {
        const exported = await exportAgentRun(req.params.id, req.user, req.query.format === 'markdown' ? 'markdown' : 'json');
        if (!exported) return res.status(404).json({ error: '智能体任务不存在。' });
        res.setHeader('Content-Type', exported.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
        res.send(exported.body);
    }));

    router.post('/agents/runs/:id/rerun', authMiddleware, asyncHandler(async (req, res) => {
        const requestKey = req.get('Idempotency-Key') || '';
        if (requestKey && !/^[A-Za-z0-9_-]{8,128}$/.test(requestKey)) return res.status(400).json({ error: '重跑请求标识无效，请刷新后重试。' });
        const run = await rerunAgentRun(req.params.id, req.user, { requestKey, expectedNextRunGoal: req.body?.expectedNextRunGoal });
        if (!run) return res.status(404).json({ error: '智能体任务不存在。' });
        logAction(req, '重新运行智能体任务', `任务ID: ${run.id}，来源任务ID: ${req.params.id}`);
        res.status(202).json({ success: true, run });
    }));

    router.post('/agents/runs/:id/dag/rerun', authMiddleware, asyncHandler(async (req, res) => {
        const run = await rerunAgentDagFromNode(req.params.id, req.user, req.body?.nodeId || req.body?.node_id || '');
        if (!run) return res.status(404).json({ error: '智能体任务不存在。' });
        logAction(req, '重跑智能体工作流节点', `任务ID: ${run.id}，来源任务ID: ${req.params.id}，节点: ${req.body?.nodeId || req.body?.node_id || '-'}`);
        res.status(202).json({ success: true, run });
    }));

    router.post('/agents/runs/:id/artifacts', authMiddleware, asyncHandler(async (req, res) => {
        const artifact = await saveAgentRunArtifact(req.params.id, req.user, req.body || {});
        if (!artifact) return res.status(404).json({ error: '智能体任务不存在。' });
        logAction(req, '沉淀智能体结果', `结果ID: ${artifact.id}，任务ID: ${req.params.id}`);
        res.status(201).json({ success: true, artifact });
    }));

    router.patch('/agents/runs/:id', authMiddleware, asyncHandler(async (req, res) => {
        const run = await updateAgentRunTitleAndGoalForUser(req.params.id, req.user, {
            title: req.body?.title,
            goal: req.body?.goal,
            expectedNextRunGoal: req.body?.expectedNextRunGoal
        });
        if (!run) return res.status(404).json({ error: '智能体任务不存在。' });
        logAction(req, '修改智能体任务目标与标题', `任务ID: ${run.id}`);
        res.json({ success: true, run });
    }));

    router.delete('/agents/runs/:id', authMiddleware, asyncHandler(async (req, res) => {
        const run = await softDeleteAgentRun(req.params.id, req.user, req.body?.reason || '');
        if (!run) return res.status(404).json({ error: '智能体任务记录不存在。' });
        logAction(req, '移除智能体任务记录', `任务ID: ${run.id}`);
        res.json({ success: true, run });
    }));

    return router;
}

module.exports = { createAgentsRouter };
