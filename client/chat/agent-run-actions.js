// Agent 运行操作
// 拆自 agent-runs-list.js。
// Agent 运行载荷组装与变更操作。
/* eslint-disable no-undef */
const agentRunActionLocks = new Set();
let pendingAgentRunSubmission = null;

function createAgentIdempotencyKey() {
    return globalThis.crypto?.randomUUID?.()
        || `agent-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function setAgentRunActionBusy(runId, selectors, busy) {
    const id = String(runId);
    document.querySelectorAll(selectors).forEach(button => {
        const buttonRunId = String(button.dataset.agentCancel || button.dataset.agentApprove || button.dataset.agentReject
            || button.dataset.agentRerun || button.dataset.agentResume || button.dataset.agentSteer || button.dataset.agentDagRerunNode
            || button.dataset.agentCreateWorkflowDraft || button.dataset.agentRunDelete || button.dataset.agentDelegateBatch || '');
        const matchesCurrentDag = button.dataset.agentDagRerunNode && String(activeAgentRunId || '') === id;
        if (buttonRunId !== id && !matchesCurrentDag) return;
        button.disabled = busy;
        if (busy) button.setAttribute('aria-busy', 'true');
        else button.removeAttribute('aria-busy');
    });
}

async function runAgentActionOnce(key, runId, selectors, task, fallbackMessage) {
    if (agentRunActionLocks.has(key)) return null;
    agentRunActionLocks.add(key);
    setAgentRunActionBusy(runId, selectors, true);
    try {
        return await task();
    } catch (error) {
        showToast(error.message || fallbackMessage, 'error');
        return null;
    } finally {
        agentRunActionLocks.delete(key);
        setAgentRunActionBusy(runId, selectors, false);
    }
}

function getSelectedAgentToolAllowlist() {
    // 当前任务编辑器不再展示工具复选框；缺少控件表示沿用账号授权目录。
    // 兼容旧模板的显式全不选，仍保持拒绝全部工具的语义。
    if (!document.querySelectorAll('[data-agent-tool-allow]').length) return [];
    const checked = [...document.querySelectorAll('[data-agent-tool-allow]:checked')].map(input => input.dataset.agentToolAllow);
    if (!checked.length) return ['__none__'];
    if (checked.length === agentToolsCache.length) return [];
    return checked;
}

function getAgentContextConfig() {
    return {
        mode: document.getElementById('agent-context-mode')?.value || 'auto',
        notes: document.getElementById('agent-context-notes')?.value || '',
        collectionIds: [...(document.getElementById('agent-context-collections')?.selectedOptions || [])]
            .map(option => option.value)
            .filter(Boolean)
    };
}

function getAgentNetworkPolicy() {
    const raw = String(document.getElementById('agent-network-origins')?.value || '');
    const origins = [...new Set(raw.split(/[\n,]/).map(value => String(value || '').trim()).filter(Boolean).map(value => {
        try {
            const url = new URL(value);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (url.pathname !== '/' && url.pathname !== '')) return '';
            return url.origin;
        } catch (_) { return ''; }
    }).filter(Boolean))].slice(0, 12);
    if (!origins.length) return {};
    const ports = [...new Set(origins.map(origin => {
        const url = new URL(origin);
        return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    }))];
    return {
        allowed_origins: origins,
        allowed_ports: ports,
        allow_redirect: false,
        allowed_redirect_origins: [],
        block_private_ranges: true,
        block_loopback: true,
        block_link_local: true
    };
}

function getAgentRunPayload(goalOverride = '') {
    const allowMcp = document.getElementById('agent-allow-mcp')?.checked !== false;
    const rawRunMode = document.getElementById('agent-run-mode')?.value || 'standard';
    const runMode = ['standard', 'deep', 'audit'].includes(rawRunMode) ? rawRunMode : 'standard';
    const typedGoal = goalOverride || document.getElementById('agent-goal-input')?.value.trim();
    const typedTitle = document.getElementById('agent-title-input')?.value.trim() || '';
    const payload = {
        title: typedTitle,
        goal: typedGoal,
        modelId: document.getElementById('agent-model-select')?.value,
        thinkingEffort: window.Pivot.legacy.PivotAppModels?.getSelectedThinkingEffort?.('agent', 'agent-model-select') || undefined,
        maxSteps: document.getElementById('agent-max-steps')?.value || 0,
        runMode,
        toolPolicy: allowMcp ? 'all' : 'builtin_only',
        approvalPolicy: document.getElementById('agent-approval-policy')?.value || 'safe_mcp_auto',
        modelRouter: document.getElementById('agent-model-router')?.value || 'fixed',
        maxTokenBudget: document.getElementById('agent-token-budget')?.value || 0,
        retryLimit: document.getElementById('agent-retry-limit')?.value || 1,
        toolAllowlist: getSelectedAgentToolAllowlist(),
        contextConfig: getAgentContextConfig(),
        networkPolicy: getAgentNetworkPolicy(),
        skillId: window.Pivot.legacy.getAgentHarnessSkillId?.() || '',
        skillReference: window.Pivot.legacy.getAgentHarnessSkillReference?.() || null,
        sessionId: window.Pivot.legacy.currentSessionId || null
    };
    try { payload.skillInputs = window.Pivot?.moduleApi?.('agent.skillParameters')?.read?.(document.getElementById('agent-skill-parameters')); }
    catch (error) { payload._invalid = true; showToast(error.message, 'warning'); }
    return payload;
}

window.Pivot.legacy.createAgentRun = async function() {
    const payload = getAgentRunPayload();
    if (!payload.goal) return showToast('请先填写任务目标', 'error');
    if (!payload.modelId) return showToast('请选择模型', 'error');
    if (payload._invalid) return;
    const runBtn = document.getElementById('agent-run-btn');
    if (runBtn) {
        if (runBtn.disabled) return;
        runBtn.disabled = true;
    }
    const owner = window.Pivot.legacy.currentUser?.id;
    const body = JSON.stringify(payload);
    let run;
    try {
        if (pendingAgentRunSubmission?.owner !== owner || pendingAgentRunSubmission?.body !== body) {
            const preflight = await preflightAgentPayload(payload);
            if (preflight?.status === 'blocked') {
                const blockerMsg = preflight.blockers?.length ? `任务预检未通过：${preflight.blockers[0]}` : '任务预检未通过，请先处理阻断项';
                return showToast(blockerMsg, 'error');
            }
            if (owner !== window.Pivot.legacy.currentUser?.id) return;
            pendingAgentRunSubmission = { owner, body, key: createAgentIdempotencyKey() };
        }
        const res = await apiFetch(`${API_BASE}/agents/runs`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Idempotency-Key': pendingAgentRunSubmission.key
            },
            body
        });
        const data = await res.json();
        if (owner !== window.Pivot.legacy.currentUser?.id) return;
        if (!res.ok) {
            if (data.code === 'AGENT_RUN_IDEMPOTENCY_CONFLICT') pendingAgentRunSubmission = null;
            return showToast(data.error || '任务创建失败', 'error');
        }
        if (!data.run?.id) throw new Error('暂未确认任务是否入队。再次提交会沿用本次提交标识。');
        pendingAgentRunSubmission = null;
        run = data.run;
        showToast('自主任务已入队', 'success');
        document.getElementById('agent-goal-input').value = '';
        const titleInput = document.getElementById('agent-title-input');
        if (titleInput) titleInput.value = '';
        window.Pivot.legacy.setTaskComposerOpen?.(false);
        await Promise.all([loadAgentRuns(1), loadAgentNotifications(), window.Pivot.legacy.openAgentRun(run.id)]);
    } catch (e) {
        if (owner === window.Pivot.legacy.currentUser?.id) {
            showToast(run ? '任务已入队，运行记录暂未刷新。' : (e.message || '任务创建失败'), 'error');
        }
    } finally {
        if (runBtn) runBtn.disabled = false;
    }
};

async function saveCurrentAgentTaskAsSchedule() {
    const payload = getAgentRunPayload();
    if (!payload.goal) return showToast('请先填写任务目标', 'error');
    if (!payload.modelId) return showToast('请选择模型', 'error');
    if (payload._invalid) return;
    window.Pivot.legacy.setTaskComposerOpen?.(false);
    await window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({
        tab: 'schedules',
        scheduleDraft: payload
    });
}

window.Pivot.legacy.approveAgentRun = async function(runId, approve = true, options = {}) {
    const rememberEl = document.getElementById('agent-approval-remember-check');
    const rememberForRun = approve && (options.rememberForRun === true || Boolean(rememberEl?.checked));
    await runAgentActionOnce(`approval:${runId}:${approve}`, runId, '[data-agent-approve], [data-agent-reject]', async () => {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/approval`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approve, rememberForRun, ...options.binding })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '审批处理失败');
        showToast(approve ? (rememberForRun ? '已批准并在此任务中信任该工具后续操作' : '已批准工具调用，任务继续执行') : '已拒绝工具调用', 'success');
        await loadAgentRuns();
        await window.Pivot.legacy.openAgentRun(runId);
    }, '审批处理失败');
};

async function refreshAgentRunApproval(runId, binding) {
    await runAgentActionOnce('approval-refresh:' + runId, runId, '[data-agent-refresh-approval]', async () => {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/approval/refresh`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(binding || {})
        });
        const data = await res.json().catch(() => ({}));
        await window.Pivot.legacy.openAgentRun(runId);
        if (!res.ok) throw new Error(data.error || '更新授权请求失败');
        showToast('授权请求已更新，请重新核对后决定。', 'success');
    }, '更新授权请求失败');
}

window.Pivot.legacy.revokeAgentApproval = async function(runId, approvalKey) {
    await runAgentActionOnce(`approval-revoke:${runId}:${approvalKey}`, runId, '[data-agent-revoke-approval]', async () => {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/approval/revoke`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approvalKey })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '撤销审批失败');
        showToast('工具授权已撤销，继续任务时将重新请求审批。', 'success');
        await loadAgentRuns();
        await window.Pivot.legacy.openAgentRun(runId);
    }, '撤销审批失败');
};

window.Pivot.legacy.cancelAgentRun = function(runId) {
    window.Pivot.legacy.showConfirm('停止自主任务', '确定停止这个正在执行的自主任务吗？', async () => {
        await runAgentActionOnce(`cancel:${runId}`, runId, '[data-agent-cancel]', async () => {
            const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || '停止失败');
            showToast('自主任务已停止', 'success');
            await loadAgentRuns();
            const stillExists = agentRunsCache.some(run => run.id === runId);
            if (stillExists) await window.Pivot.legacy.openAgentRun(runId);
        }, '停止失败');
    });
};

window.Pivot.legacy.cancelAgentWorkflowPreviewRun = function(runId) {
    window.Pivot.legacy.showConfirm('停止预览运行', '确定停止这次工作流预览运行吗？', async () => {
        await runAgentActionOnce(`preview-cancel:${runId}`, runId, '[data-agent-cancel]', async () => {
            const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || '停止失败');
            showToast('预览运行已停止', 'success');
            await window.Pivot.legacy.openAgentRun(runId, { workflowPreview: true });
        }, '停止失败');
    });
};

window.Pivot.legacy.rerunAgentRun = async function(runId, expectedNextRunGoal = null) {
    if (!runId) return;
    await runAgentActionOnce(`rerun:${runId}`, runId, '[data-agent-rerun]', async () => {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/rerun`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedNextRunGoal })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '重新运行失败');
        showToast('已创建新的自主任务', 'success');
        if (typeof loadAgentRuns === 'function') await loadAgentRuns(1);
        if (data.run?.id) await window.Pivot.legacy.openAgentRun(data.run.id);
    }, '重新运行失败');
};

window.Pivot.legacy.resumeAgentRun = async function(runId, verificationToken, verifierModelId) {
    if (!runId) return;
    await runAgentActionOnce(`resume:${runId}`, runId, '[data-agent-resume]', async () => {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/${verificationToken ? 'reverify' : 'resume'}`, {
            method: 'POST', ...(verificationToken ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: verificationToken, verifierModelId }) } : {})
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '断点续跑失败');
        showToast(verificationToken ? '已请求重新核验' : data.run?.id === runId ? '已请求继续任务' : '已从上次执行位置创建续跑任务', 'success');
        if (typeof loadAgentRuns === 'function') await loadAgentRuns(1);
        if (data.run?.id) await window.Pivot.legacy.openAgentRun(data.run.id);
    }, '断点续跑失败');
};

window.Pivot.legacy.steerAgentRun = async function(runId) {
    const promptFn = window.Pivot?.legacy?.showInputPrompt;
    if (typeof promptFn !== 'function') {
        showToast('输入窗口尚未加载，请刷新页面后重试。', 'error');
        return null;
    }
    const instruction = await promptFn({
        title: '调整 Agent 执行方向',
        message: '输入新的引导指令，Agent 将在下一轮规划思考前生效并调整策略。',
        placeholder: '例如：不参考其它资料，优先排查失败原因，不要重复执行已失败步骤。',
        requiredMessage: '请输入新的执行方向。',
        multiline: true,
        maxLength: 4000,
        width: 580,
        okText: '确认调整',
        suggestions: [
            '不参考其它资料，仅基于已有上下文回答',
            '优先排查上一步失败原因，不要重复失败步骤',
            '跳过外部检索，直接生成最终结论',
            '补充更详细的推理过程与数据支撑',
            '精简输出，只给出关键结论与行动建议'
        ]
    });
    const text = String(instruction || '').trim();
    if (!text) return null;
    if (text.length > 4000) return showToast('新的执行方向不能超过 4000 个字符。', 'error');
    return await runAgentActionOnce(`steer:${runId}`, runId, '[data-agent-steer]', async () => {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/control-messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'steer', payload: { instruction: text } })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '发送执行方向失败');
        if (typeof currentRunDetailRecord !== 'undefined' && currentRunDetailRecord?.id === runId && currentRunDetailRecord.recovery?.action === 'supplement') {
            await window.Pivot.legacy.resumeAgentRun(runId);
            return data;
        }
        showToast('已发送新指令，任务将在下一轮调整方向。', 'success');
        await window.Pivot.legacy.openAgentRun(runId, { silent: true });
        return data;
    }, '发送执行方向失败');
};

window.Pivot.legacy.createWorkflowDraftFromAgentRun = async function(runId) {
    try {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/learn`, {
            modelCheck: true, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'workflow', runNow: true })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '生成工作流草稿失败');
        const result = data.job?.resultSummary || {};
        const excluded = (result.excludedTools || []).map(name => ({
            'chat_document.ocr': '文字识别', 'chat_document.pdf': 'PDF 处理', 'official_writing.create': '公文起草'
        })[name]).filter(Boolean).join('、');
        const notice = excluded ? `已排除仅对话可用的步骤（${excluded}）。` : '';
        if (!result.workflowId) throw new Error(notice + '本次任务没有足够的安全步骤可生成工作流草稿。');
        showToast(notice + '已生成受控工作流草稿，请预览、评测后再发布。', excluded ? 'warning' : 'success');
        window.Pivot.legacy.closeAgentRunDetailModal();
        await window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ workflowId: result.workflowId, editor: true });
    } catch (e) {
        showToast(e.message || '生成工作流草稿失败', 'error');
    }
};

async function createScheduleFromAgentRun(runId, runData = null) {
    let run = runData;
    if (!run || !run.goal) {
        try {
            const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}`);
            const data = await res.json().catch(() => ({}));
            run = data.data || data.run || run;
        } catch (_) {}
    }
    if (!run || !run.goal) return showToast('未能读取当前任务配置', 'error');

    const meta = typeof run.metadata === 'string' ? JSON.parse(run.metadata || '{}') : (run.metadata || {});
    const draft = {
        goal: run.goal,
        modelId: run.model_id,
        runMode: run.run_mode,
        toolPolicy: run.tool_policy,
        toolAllowlist: run.tool_allowlist,
        approvalPolicy: run.approval_policy,
        contextConfig: run.context_config,
        maxSteps: run.max_steps,
        maxTokenBudget: run.max_token_budget,
        retryLimit: run.retry_limit,
        templateId: run.template_id,
        modelRouter: run.model_router,
        networkPolicy: run.network_policy,
        skillId: meta.skillName || meta.skillId,
        skillInputs: meta.skillInputs,
        skillReference: meta.skillReleaseId && meta.skillVersion
            ? { releaseId: String(meta.skillReleaseId), version: meta.skillVersion, digest: meta.skillDigest } : null,
        workflowId: meta.workflowId || null,
        workflowVersion: ['published', 'published_pinned'].includes(meta.workflowVersionMode) ? meta.workflowVersion : null,
        dagInputs: meta.dagInputs || {}
    };

    window.Pivot.moduleApi('agent.schedules')?.openEditor?.('', {
        name: `${(run.title || run.goal).slice(0, 32)} 定时计划`,
        draft
    });
};

async function saveTemplateFromAgentRun(runId, runData = null) {
    let run = runData;
    if (!run || !run.goal) {
        try {
            const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}`);
            const data = await res.json().catch(() => ({}));
            run = data.data || data.run || run;
        } catch (_) {}
    }
    if (!run || !run.goal) return showToast('未能读取当前任务配置', 'error');

    const suggestedName = String(run.title || run.goal || '智能体模板').trim().slice(0, 60);
    const promptFn = window.Pivot?.legacy?.showInputPrompt;
    if (typeof promptFn !== 'function') {
        showToast('输入窗口尚未加载，请刷新页面后重试。', 'error');
        return;
    }
    const value = await promptFn({
        title: '保存为智能体模板',
        message: '填写模板名称，当前任务的目标、模型、工具和策略设置将一并保存。',
        value: suggestedName,
        placeholder: '例如：自动化数据巡检',
        requiredMessage: '请填写模板名称'
    });
    if (!value) return;

    try {
        const meta = typeof run.metadata === 'string' ? JSON.parse(run.metadata || '{}') : (run.metadata || {});
        const res = await apiFetch(`${API_BASE}/agents/templates`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: String(value).trim().slice(0, 80),
                goalTemplate: run.goal,
                description: `从任务 #${run.id} 保存的模板。`,
                modelId: run.model_id,
                modelRouter: run.model_router,
                runMode: run.run_mode,
                toolPolicy: run.tool_policy,
                toolAllowlist: run.tool_allowlist,
                approvalPolicy: run.approval_policy,
                maxSteps: run.max_steps,
                maxTokenBudget: run.max_token_budget,
                retryLimit: run.retry_limit,
                contextConfig: run.context_config,
                dagSpec: meta.dagSpec || meta.dag || null,
                workflowId: meta.workflowId || null,
                workflowVersion: meta.workflowVersion || null
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '保存模板失败');
        showToast('已成功保存为智能体模板', 'success');
    } catch (e) {
        showToast(e.message || '保存模板失败', 'error');
    }
};

function exportAgentAuditBundle(runId) {
    const url = `${API_BASE}/agents/runs/${encodeURIComponent(runId)}/audit-bundle`;
    const a = document.createElement('a');
    a.href = url;
    a.download = `pivot-audit-${runId}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast('正在导出全景审计报告…', 'info');
};

async function learnFromAgentRun(runId) {
    try {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/learn`, {
            modelCheck: true, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runNow: true })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '学习任务创建失败');
        const result = data.job?.resultSummary || {};
        showToast(result.autoActivated ? '已学习并启用个人经验。' : result.proposalId ? '已生成个人经验，可在“我的智能助手”中确认。' : '已记录本次经验。', 'success');
        window.Pivot?.moduleApi?.('agent.harness')?.loadAgentHarnessManagement?.().catch(() => {});
        return data;
    } catch (error) {
        showToast(error.message || '学习任务创建失败', 'error');
        return null;
    }
}

function parseDelegationBatchTasks(value = '') {
    const tasks = String(value || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 10).map((line, index) => {
        const separator = line.search(/[：:]/);
        const title = separator > 0 ? line.slice(0, separator).trim() : `子任务 ${index + 1}`;
        const goal = (separator > 0 ? line.slice(separator + 1) : line).trim();
        return { title: title.slice(0, 160), goal };
    }).filter(item => item.goal.length >= 4);
    if (!tasks.length) throw new Error('请至少填写一个明确子任务；每行可写“标题：任务描述”。');
    return tasks;
}

async function delegateBatchFromAgentRun(runId) {
    const promptFn = window.Pivot?.legacy?.showInputPrompt;
    if (typeof promptFn !== 'function') throw new Error('输入窗口尚未加载，请刷新页面后重试。');
    const value = await promptFn({
        title: '并行委派子任务',
        message: '每行一个任务，可写“标题：任务描述”。子任务继承当前任务的权限和预算，不能扩大工具范围；若需要结构化输出，请在工作流中使用委派节点配置输出契约。',
        placeholder: '资料核对：检索资料并列出事实依据\n风险审阅：找出风险、遗漏和待确认项',
        requiredMessage: '请至少填写一个子任务。',
        width: 620
    });
    if (value === null) return null;
    const tasks = parseDelegationBatchTasks(value);
    return await runAgentActionOnce(`delegate-batch:${runId}`, runId, '[data-agent-delegate-batch]', async () => {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/delegate/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': createAgentIdempotencyKey() },
            body: JSON.stringify({ title: '并行协作任务组', tasks })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '批量委派失败');
        showToast(`已创建 ${Array.isArray(data.runs) ? data.runs.length : 0} 个协作子任务，结果会自动回传。`, 'success');
        await window.Pivot.legacy.openAgentRun(runId, { silent: true });
        return data;
    }, '批量委派失败');
}

window.Pivot?.exposeModule?.('agent.runActions', {
    refreshAgentRunApproval,
    delegateBatchFromAgentRun,
    learnFromAgentRun,
    createScheduleFromAgentRun,
    saveTemplateFromAgentRun,
    exportAgentAuditBundle
}, ['delegateBatchFromAgentRun', 'learnFromAgentRun']);

window.Pivot.legacy.rerunAgentDagNode = async function(runId, nodeId = '') {
    await runAgentActionOnce(`dag-rerun:${runId}:${nodeId}`, runId, '[data-agent-dag-rerun-node]', async () => {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/dag/rerun`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nodeId })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '节点重跑失败');
        showToast('已创建节点重跑任务', 'success');
        await loadAgentRuns(1);
        await window.Pivot.legacy.openAgentRun(data.run.id);
    }, '节点重跑失败');
};

window.Pivot.legacy.deleteAgentRun = function(runId) {
    window.Pivot.legacy.showConfirm('移除任务记录', '确定从任务列表移除这条任务记录吗？记录会保留给 admin 权限层级审计。', async () => {
        await runAgentActionOnce(`delete:${runId}`, runId, '[data-agent-run-delete]', async () => {
            const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}`, { method: 'DELETE' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || '移除记录失败');
            showToast('任务记录已移除', 'success');
            window.Pivot.legacy.closeAgentRunDetailModal();
            await loadAgentRuns();
        }, '移除记录失败');
    });
};

const AGENT_AUDIT_PAGE_SIZE = 15;
let agentAuditPage = 1;
let agentAuditTotal = 0;

function renderAgentAuditPagination(page = agentAuditPage, total = agentAuditTotal, limit = AGENT_AUDIT_PAGE_SIZE) {
    window.Pivot.legacy.renderWorkspacePagination?.('pagination-agentAudit', {
        total,
        page,
        limit,
        onPageChange: targetPage => loadAgentRunAuditPage(targetPage).catch(e => showToast(e.message || '删除审计加载失败', 'error'))
    });
}

async function loadAgentRunAuditPage(page = 1) {
    const safePage = Math.max(Number.parseInt(page, 10) || 1, 1);
    const res = await apiFetch(`${API_BASE}/agents/runs/deleted/audit?page=${safePage}&limit=${AGENT_AUDIT_PAGE_SIZE}`);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.error) throw new Error(payload.error || '删除审计加载失败');
    const items = Array.isArray(payload.data) ? payload.data : [];
    const currentLimit = Number(payload.limit) || AGENT_AUDIT_PAGE_SIZE;
    const total = Number.isFinite(Number(payload.total)) ? Number(payload.total) : items.length;
    const currentPage = Number(payload.page) || safePage;
    agentAuditPage = currentPage;
    agentAuditTotal = total;
    const modal = ensureAgentAuditModal();
    const body = modal.querySelector('#agent-audit-body');
    if (body) PivotSafeHtml.setHtml(body, renderAgentAuditRows(items, (currentPage - 1) * currentLimit));
    renderAgentAuditPagination(currentPage, total, currentLimit);
    return modal;
}

window.Pivot.legacy.showAgentRunAudit = async function(page = 1) {
    if (!isSuperAdminUser()) {
        showToast('仅 admin 权限层级可查看任务删除审计', 'error');
        return;
    }
    try {
        const modal = await loadAgentRunAuditPage(page);
        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
    } catch (e) {
        showToast(e.message || '删除审计加载失败', 'error');
    }
};

// --- 任务编辑与删除审计弹窗 (拆自 agent-run-detail.js) ---
function ensureAgentTaskEditModal() {
    let modal = document.getElementById('agent-task-edit-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'agent-task-edit-modal';
        modal.className = 'modal-overlay hidden';
        modal.style.zIndex = '2100';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-hidden', 'true');
        modal.setAttribute('aria-labelledby', 'agent-task-edit-modal-title');
        PivotSafeHtml.setHtml(modal, `
            <div class="modal agent-task-editor-modal" role="document">
                <div class="agent-config-modal-head">
                    <div>
                        <h3 id="agent-task-edit-modal-title">修改任务</h3>
                        <span>修改智能体任务标题与任务目标</span>
                    </div>
                    <button type="button" id="agent-task-edit-close-btn" class="btn-secondary btn-xs" aria-label="关闭" style="margin-left: auto;">关闭</button>
                </div>
                <div class="agent-task-editor-body">
                    <input type="hidden" id="agent-task-edit-run-id">
                    <label class="modal-form-field">
                        <span>任务标题</span>
                        <input type="text" id="agent-task-edit-title-input" class="form-input agent-title-input" placeholder="输入简短任务标题">
                    </label>
                    <label class="modal-form-field agent-task-goal-field">
                        <span>任务目标</span>
                        <textarea id="agent-task-edit-goal-input" class="form-input agent-goal-input" rows="4"
                            placeholder="输入完整的任务描述与目标"></textarea>
                    </label>
                    <div class="agent-task-editor-foot">
                        <button id="agent-task-edit-cancel-btn" class="btn-secondary" type="button">取消</button>
                        <button id="agent-task-edit-save-btn" class="btn-primary" type="button">保存修改</button>
                    </div>
                </div>
            </div>
        `);
        document.body.appendChild(modal);
    } else {
        modal.style.zIndex = '2100';
        if (modal.parentElement !== document.body) {
            document.body.appendChild(modal);
        }
    }
    return modal;
}

async function openAgentTaskEditModal(runId) {
    if (!runId) return;
    let run = (typeof currentRunDetailRecord !== 'undefined' && currentRunDetailRecord?.id === runId ? currentRunDetailRecord : null)
        || (typeof agentRunsCache !== 'undefined' && Array.isArray(agentRunsCache) ? agentRunsCache.find(r => r.id === runId) : null);
    if (!run) {
        try {
            const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}`);
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.run) {
                run = data.run;
            }
        } catch (_) {}
    }
    if (!run) {
        if (typeof showToast === 'function') showToast('无法加载任务详情，请稍后重试', 'error');
        return;
    }
    const modal = ensureAgentTaskEditModal();
    const isCorrupt = typeof agentLooksLikeCorruptTitle === 'function' ? agentLooksLikeCorruptTitle(run.title) : false;
    const displayTitle = run.title && !isCorrupt ? run.title : '';
    const idInput = modal.querySelector('#agent-task-edit-run-id') || document.getElementById('agent-task-edit-run-id');
    const titleInput = modal.querySelector('#agent-task-edit-title-input') || document.getElementById('agent-task-edit-title-input');
    const goalInput = modal.querySelector('#agent-task-edit-goal-input') || document.getElementById('agent-task-edit-goal-input');
    if (idInput) idInput.value = run.id;
    if (titleInput) titleInput.value = displayTitle;
    const locked = isAgentRunActive(run.status);
    modal.dataset.expectedNextRunGoal = run.next_run_goal || '';
    if (goalInput) {
        goalInput.value = run.next_run_goal || run.goal || '';
        goalInput.readOnly = locked;
        const label = goalInput.closest('label')?.querySelector('span');
        const limit = Number(agentRunMetadata(run).chatBridge?.version) === 1 ? 12000 : 2000;
        if (label) label.textContent = locked ? '本次任务目标（只读）' : `下次整项重跑目标（4 至 ${limit} 个字符）`;
    }
    const hint = modal.querySelector('.agent-config-modal-head span');
    if (hint) hint.textContent = locked
        ? '任务尚未结束，只能修改标题。请先处理当前步骤或停止任务。'
        : '修改后的目标仅用于下次整项重跑。保存不会启动任务，原目标和验收记录保留。';
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    setTimeout(() => (locked ? titleInput : goalInput)?.focus(), 0);
}

function closeAgentTaskEditModal() {
    const modal = document.getElementById('agent-task-edit-modal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
}

async function saveAgentTaskEdit() {
    const modal = document.getElementById('agent-task-edit-modal');
    const runId = modal?.querySelector('#agent-task-edit-run-id')?.value || document.getElementById('agent-task-edit-run-id')?.value;
    const titleInput = (modal?.querySelector('#agent-task-edit-title-input')?.value || document.getElementById('agent-task-edit-title-input')?.value || '').trim();
    const goalInput = (modal?.querySelector('#agent-task-edit-goal-input')?.value || document.getElementById('agent-task-edit-goal-input')?.value || '').trim();
    if (!runId) return;
    const locked = modal.querySelector('#agent-task-edit-goal-input')?.readOnly;
    if (!locked && !goalInput) {
        if (typeof showToast === 'function') showToast('任务目标不能为空', 'error');
        return;
    }
    try {
        const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: titleInput, ...(!locked ? { goal: goalInput, expectedNextRunGoal: modal.dataset.expectedNextRunGoal || null } : {}) })
        });
        const data = await res.json();
        if (!res.ok) {
            if (typeof showToast === 'function') showToast(data.error || '修改任务记录失败', 'error');
            return;
        }
        if (typeof showToast === 'function') showToast(data.run?.next_run_goal ? '已保存下次重跑目标，原任务结果保留。' : '已保存任务修改。', 'success');
        closeAgentTaskEditModal();
        if (typeof loadAgentRuns === 'function') loadAgentRuns(typeof agentRunsPage !== 'undefined' ? agentRunsPage : 1, { skipAutoOpen: true });
        if (typeof activeAgentRunId !== 'undefined' && activeAgentRunId === runId) {
            window.Pivot.legacy.openAgentRun(runId, { silent: true });
        }
    } catch (e) {
        if (typeof showToast === 'function') showToast(`修改失败: ${e.message}`, 'error');
    }
}

window.Pivot?.exposeModule?.('agent.taskEdit', {
    openAgentTaskEditModal,
    closeAgentTaskEditModal,
    saveAgentTaskEdit,
    ensureAgentTaskEditModal
});

function ensureAgentAuditModal() {
    let modal = document.getElementById('agent-audit-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'agent-audit-modal';
    modal.className = 'modal-overlay hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-hidden', 'true');
    modal.setAttribute('aria-labelledby', 'agent-audit-title');
    PivotSafeHtml.setHtml(modal, `
        <div class="modal workspace-modal agent-audit-modal" role="document">
            <div class="workspace-modal-header">
                <div>
                    <h3 id="agent-audit-title">任务删除审计</h3>
                    <p>仅管理员权限层级可查看，普通用户移除的任务记录会保留在这里。</p>
                </div>
                <button type="button" id="agent-audit-close-btn" class="btn-danger-outline workspace-modal-close">关闭</button>
            </div>
            <div class="workspace-modal-body agent-audit-modal-body">
                <div class="table-container agent-audit-table-wrap">
                    <table class="data-table compact-table">
                        <thead>
                            <tr>
                                <th class="agent-audit-col-index text-center">序号</th>
                                <th>任务</th>
                                <th class="agent-audit-col-user">用户</th>
                                <th class="agent-audit-col-status">状态</th>
                                <th class="agent-audit-col-model">模型</th>
                                <th class="agent-audit-col-stats">统计</th>
                                <th class="agent-audit-col-time">删除时间</th>
                                <th class="agent-audit-col-operator">删除人</th>
                            </tr>
                        </thead>
                        <tbody id="agent-audit-body"></tbody>
                    </table>
                </div>
                <div id="pagination-agentAudit" class="workspace-pagination agent-audit-pagination"></div>
            </div>
        </div>
    `);
    document.body.appendChild(modal);
    const closeModal = () => {
        modal.classList.add('hidden');
        modal.setAttribute('aria-hidden', 'true');
    };
    modal.addEventListener('click', (event) => {
        if (event.target === modal || event.target.closest('#agent-audit-close-btn')) {
            closeModal();
        }
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !modal.classList.contains('hidden')) {
            closeModal();
        }
    });
    return modal;
}

function renderAgentAuditRows(items = [], offset = 0) {
    if (!items.length) {
        return '<tr><td colspan="8" class="text-center muted-text">暂无已移除的任务记录</td></tr>';
    }
    return items.map((item, index) => {
        const userName = item.nickname || item.username || `用户 ${item.user_id || '-'}`;
        const deletedBy = item.deleted_by_nickname || item.deleted_by_username || `用户 ${item.deleted_by_user || '-'}`;
        const stats = `记录 ${Number(item.step_count || 0)} / 工具 ${Number(item.tool_count || 0)} / 错误 ${Number(item.error_count || 0)}`;
        const modelDisplay = item.model_name ? agentEscape(item.model_name) : '-';
        const taskTitle = item.goal || item.title;
        const taskTitleAttr = taskTitle ? ` title="${agentEscape(taskTitle)}"` : '';
        return `
            <tr>
                <td class="text-center">${offset + index + 1}</td>
                <td${taskTitleAttr}>
                    <strong>${agentEscape(agentDisplayTitle(item) || '-')}</strong>
                    <small>${agentEscape(agentShortText(item.goal || '', 90))}</small>
                </td>
                <td>${agentEscape(userName)}</td>
                <td>${agentEscape(agentStatusLabel(item.status))}</td>
                <td>${modelDisplay}</td>
                <td>${agentEscape(stats)}</td>
                <td>${agentEscape(formatAgentAuditDate(item.deleted_at))}</td>
                <td>${agentEscape(deletedBy)}</td>
            </tr>
        `;
    }).join('');
}

