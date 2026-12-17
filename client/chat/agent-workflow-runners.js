// Agent 工作流运行与发布运行辅助函数。
/* eslint-disable no-undef */
const agentWorkflowRunLocks = new Set();
const pendingWorkflowSubmissions = new Map();

function setAgentWorkflowRunBusy(source, busy) {
    const sourceMode = ['draft', 'current', 'published'].includes(source) ? source : 'draft';
    const selector = sourceMode === 'published'
        ? '.agent-workflow-run-published, [data-automation-workflow-run], #agent-workflow-readonly-run-btn'
        : `.agent-workflow-run-${sourceMode}`;
    document.querySelectorAll(selector).forEach(button => {
        button.disabled = busy;
        if (busy) button.setAttribute('aria-busy', 'true');
        else button.removeAttribute('aria-busy');
    });
}

async function runAgentWorkflowOnce(key, source, task) {
    if (agentWorkflowRunLocks.has(key)) return null;
    agentWorkflowRunLocks.add(key);
    setAgentWorkflowRunBusy(source, true);
    try {
        return await task();
    } finally {
        agentWorkflowRunLocks.delete(key);
        setAgentWorkflowRunBusy(source, false);
    }
}

function agentWorkflowRunSourceLabel(source) {
    if (source === 'published') return '发布版运行';
    if (source === 'current') return '当前版本运行';
    return '预览运行';
}

function setAgentWorkflowRunConsoleStatus(message, type = '') {
    window.Pivot.moduleApi('agent.workflowExperience')?.status?.(message, type);
}

function getAgentWorkflowRunSettings(raw = getAgentWorkflowText()) {
    let spec;
    try {
        spec = parseAgentWorkflowText(raw);
    } catch (e) {
        return { valid: false, error: e };
    }
    const nodes = Array.isArray(spec?.nodes) ? spec.nodes : [];
    const llmNodes = nodes.filter(node => ['agent.llm', 'agent.content_review', 'agent.delegate'].includes(String(node?.tool || '').trim()));
    return {
        valid: true,
        llmNodes,
        modelId: '',
        maxSteps: Math.max(20, nodes.length),
        toolPolicy: 'all',
        approvalPolicy: 'safe_mcp_auto',
        modelRouter: 'fixed',
        maxTokenBudget: 0,
        retryLimit: 1,
        toolAllowlist: [],
        contextConfig: { mode: 'auto', notes: '' }
    };
}

function validateAgentWorkflowRunSettings(settings, { requireDelegateModel = true } = {}) {
    if (!settings?.valid) return '工作流配置格式不正确，无法读取节点配置';
    const unconfiguredNode = settings.llmNodes.find(node => (requireDelegateModel || node.tool !== 'agent.delegate') && !String(
        node?.input?.model || node?.input?.modelId || node?.input?.model_id || ''
    ).trim());
    if (unconfiguredNode) return `${unconfiguredNode.title || unconfiguredNode.id || '大模型节点'} 需要填写节点模型`;
    return '';
}

function workflowReadinessError(spec) {
    const inspector = window.Pivot?.moduleApi?.('agent.dagReadiness')?.inspectDagReadiness;
    if (typeof inspector !== 'function') return '';
    const tools = typeof agentToolsCache !== 'undefined' && Array.isArray(agentToolsCache) ? agentToolsCache : [];
    return inspector(spec?.nodes || [], tools, spec?.edges || [])?.issues?.[0]?.message || '';
}

function buildAgentWorkflowWorkbenchRunPayload(source = 'draft', workflowOverride = null, options = {}) {
    const workflow = workflowOverride || selectedAgentWorkflow();
    const sourceMode = ['draft', 'current', 'published'].includes(source) ? source : 'draft';
    if (sourceMode === 'draft' && document.querySelector('#agent-dag-inputs-list [data-upload-pending="1"]')) { showToast('资料仍在上传，请完成后再测试。', 'warning'); return { _invalid: true }; }
    const summaryForSettings = sourceMode === 'draft'
        ? summarizeAgentDagSpec(options.specOverride || getAgentWorkflowText())
        : summarizeAgentDagSpec(options.runContext?.dagSpec || workflow?.dag_spec || { nodes: [] });
    const runSettings = getAgentWorkflowRunSettings(summaryForSettings.spec);
    const name = options.runContext?.workflow?.name || workflow?.name || currentAgentWorkflowName();
    const goal = options.runContext ? `运行工作流「${name}」` : inferAgentWorkflowRunGoal();
    const payload = {
        goal,
        title: `${agentWorkflowRunSourceLabel(sourceMode)}：${name}`,
        modelId: runSettings.modelId,
        maxSteps: runSettings.maxSteps,
        runMode: 'dag',
        toolPolicy: runSettings.toolPolicy,
        approvalPolicy: runSettings.approvalPolicy,
        modelRouter: runSettings.modelRouter,
        maxTokenBudget: runSettings.maxTokenBudget,
        retryLimit: runSettings.retryLimit,
        toolAllowlist: runSettings.toolAllowlist,
        contextConfig: runSettings.contextConfig,
        sessionId: Object.hasOwn(options, 'sessionId') ? options.sessionId : (window.Pivot.legacy.currentSessionId || null)
    };
    if (!payload.goal) {
        showToast('请先填写任务目标或工作流名称', 'error');
        payload._invalid = true;
        return payload;
    }
    const readinessError = workflowReadinessError(summaryForSettings.spec);
    if (readinessError) {
        setAgentWorkflowRunConsoleStatus(`请完善配置：${readinessError}`, 'error');
        showToast(`请先完善节点配置：${readinessError}`, 'error');
        payload._invalid = true;
        return payload;
    }
    if (sourceMode === 'draft') {
        const summary = summaryForSettings;
        if (!summary.valid) {
            showToast('工作流配置格式不正确，无法预览运行', 'error');
            payload._invalid = true;
            return payload;
        }
        if (summary.executableNodeCount <= 0) {
            showToast('预览运行至少需要 1 个已选择工具的节点', 'error');
            payload._invalid = true;
            return payload;
        }
        const settingsError = validateAgentWorkflowRunSettings(runSettings);
        if (settingsError) {
            showToast(settingsError, 'error');
            payload._invalid = true;
            return payload;
        }
        payload.dagSpec = summary.spec;
        payload.workflowVersion = 'draft';
        payload.metadata = {
            ...(payload.metadata || {}),
            workflowRunSource: 'preview',
            workflowEditorId: String(workflow?.id || ''),
            workflowDraftKey: window.Pivot.moduleApi('agent.workflowDrafts')?.current?.()?.key || '',
            workflowVersionMode: 'draft',
            workflowName: currentAgentWorkflowName()
        };
    } else {
        if (!workflow) {
            showToast('请选择要运行的工作流', 'error');
            payload._invalid = true;
            return payload;
        }
        if (sourceMode === 'published' && !workflow.published_version) {
            showToast('当前工作流还没有发布版本，请先发布后再运行发布版', 'error');
            payload._invalid = true;
            return payload;
        }
        const settingsError = validateAgentWorkflowRunSettings(runSettings, { requireDelegateModel: false });
        if (settingsError) {
            showToast(settingsError, 'error');
            payload._invalid = true;
            return payload;
        }
        payload.workflowId = workflow.id;
        payload.workflowVersion = sourceMode === 'published' ? 'published' : 'current';
        payload.metadata = {
            ...(payload.metadata || {}),
            workflowRunSource: sourceMode === 'published' ? 'published' : 'current',
            workflowVersionMode: sourceMode,
            workflowName: workflow.name || currentAgentWorkflowName()
        };
    }
    if (options.runContext) payload.metadata.workflowExpectedVersionId = options.runContext.versionId;
    const visualInputs = options.dagInputs || window.Pivot.legacy.collectAgentDagInputs();
    if (Object.keys(visualInputs).length) payload.dagInputs = visualInputs;
    return payload;
}

async function runAgentWorkflowFromWorkbench(source = 'draft', options = {}) {
    const sourceMode = ['draft', 'current', 'published'].includes(source) ? source : 'draft';
    const workflowId = String(options.workflow?.id || selectedAgentWorkflow()?.id || 'draft');
    return runAgentWorkflowOnce(`${sourceMode}:${workflowId}`, sourceMode, async () => {
        if (sourceMode === 'published' && !options.runContext && window.Pivot.moduleApi('agent.workflowRunForm')?.open) {
            await window.Pivot.moduleApi('agent.workflowRunForm').open(options.workflow || selectedAgentWorkflow()); return null;
        }
        const payload = buildAgentWorkflowWorkbenchRunPayload(sourceMode, options.workflow || null, options);
        if (payload._invalid) return null;
        const owner = window.Pivot.legacy.currentUser?.id;
        const identity = `${sourceMode}:${workflowId}:${payload.metadata?.workflowDraftKey || ''}`;
        const body = JSON.stringify(payload);
        for (const [id, pending] of pendingWorkflowSubmissions) {
            if (pending.owner !== owner) pendingWorkflowSubmissions.delete(id);
        }
        try {
            setAgentWorkflowRunConsoleStatus(`正在预检：${agentWorkflowRunSourceLabel(sourceMode)}...`, 'running');
            const preflight = await preflightAgentPayload(payload);
            if (preflight.status === 'blocked') {
                setAgentWorkflowRunConsoleStatus(`预检未通过：${preflight.blockers?.[0] || '请处理阻断项。'}`, 'error');
                const isSharedRecipientWorkflow = Boolean(
                    payload.workflowId &&
                    preflight.dependencies?.binding?.required &&
                    preflight.dependencies?.binding?.can_configure &&
                    preflight.dependencies?.binding?.status === 'blocked'
                );
                if (isSharedRecipientWorkflow) {
                    await window.Pivot.moduleApi('agent.automation').openWorkflowDependencies?.(payload.workflowId);
                    return null;
                }
                const blockerMessage = preflight.blockers?.length
                    ? `工作流预检未通过：${preflight.blockers[0]}`
                    : '工作流预检未通过，请先处理阻断项';
                showToast(blockerMessage, 'error');
                return null;
            }
            if (owner !== window.Pivot.legacy.currentUser?.id) return null;
            let submission = pendingWorkflowSubmissions.get(identity);
            if (submission?.body !== body || submission.owner !== owner) {
                submission = { owner, body, key: (typeof createAgentIdempotencyKey === 'function' && createAgentIdempotencyKey())
                    || `agent-workflow-${Date.now()}-${Math.random().toString(16).slice(2)}` };
                pendingWorkflowSubmissions.set(identity, submission);
            }
            setAgentWorkflowRunConsoleStatus(`正在创建任务：${agentWorkflowRunSourceLabel(sourceMode)}...`, 'running');
            const res = await apiFetch(`${API_BASE}/agents/runs`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': submission.key },
                body
            });
            const data = await res.json().catch(() => ({}));
            if (owner !== window.Pivot.legacy.currentUser?.id) return null;
            if (!res.ok && res.status >= 400 && res.status < 500 && ![408, 429].includes(res.status)) {
                pendingWorkflowSubmissions.delete(identity);
                throw new Error(data.error || '工作流运行失败');
            }
            if (!res.ok || !data.run?.id) throw new Error('暂未确认工作流是否入队，原样重试将沿用本次提交标识。');
            pendingWorkflowSubmissions.delete(identity);
            if (sourceMode === 'published') void window.Pivot.moduleApi('agent.workflowBridge')?.request?.(`/agents/workflows/${workflowId}/preference`, { method: 'PATCH', body: JSON.stringify({ used: true }) });
            if (options.inline) {
                setAgentWorkflowRunConsoleStatus('已入队，正在当前页面读取执行结果。', 'ready');
                await window.Pivot.moduleApi('agent.workflowResults').watch(data.run, sourceMode === 'published' ? `发布版 V${options.runContext.version}` : '试运行草稿');
                return data.run;
            }
            window.Pivot.moduleApi('agent.dagTimelineSource')?.rememberRun?.(data.run, {
                spec: payload.dagSpec || options.workflow?.dag_spec || selectedAgentWorkflow()?.dag_spec,
                workflowId: workflowId === 'draft' ? '' : workflowId
            });
            if (sourceMode === 'draft') {
                setAgentWorkflowRunConsoleStatus('预览运行已入队，可在预览详情查看节点轨迹。', 'ready');
                showToast('预览运行已入队', 'success');
                await window.Pivot.legacy.openAgentRun(data.run.id, { workflowPreview: true });
            } else {
                setAgentWorkflowRunConsoleStatus(`${agentWorkflowRunSourceLabel(sourceMode)}已入队，可在任务详情查看节点轨迹。`, 'ready');
                showToast(`${agentWorkflowRunSourceLabel(sourceMode)}已入队`, 'success');
                await Promise.all([loadAgentRuns(1), loadAgentSchedules(), loadAgentNotifications()]);
                await window.Pivot.legacy.openAgentRun(data.run.id);
            }
            return data.run;
        } catch (e) {
            setAgentWorkflowRunConsoleStatus(e.message || '工作流运行失败', 'error');
            showToast(e.message || '工作流运行失败', 'error');
            return null;
        }
    });
}

async function publishAndRunAgentWorkflow() {
    const workflow = await window.Pivot.legacy.publishSelectedAgentWorkflow('current');
    if (!workflow) return null;
    return runAgentWorkflowFromWorkbench('published', { workflow });
}

window.Pivot.legacy.runAgentWorkflowPreview = () => runAgentWorkflowFromWorkbench('draft');

window.Pivot.legacy.runAgentWorkflowPublished = () => runAgentWorkflowFromWorkbench('published');

window.Pivot.legacy.publishSelectedAgentWorkflow = publishSelectedAgentWorkflow;

window.Pivot.legacy.publishAndRunAgentWorkflow = publishAndRunAgentWorkflow;

window.Pivot.legacy.openAgentWorkflowVersions = openAgentWorkflowVersions;
