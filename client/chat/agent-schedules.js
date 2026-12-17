// Agent 计划任务
// 拆自 agents.js。
/* eslint-disable no-undef */
let agentSchedulesLoadSequence = 0;
const agentScheduleActionLocks = new Set();
let agentScheduleEditorOpener = null;

async function loadAgentSchedules() {
    const automationList = document.getElementById('automation-schedule-assets-list');
    if (!automationList) return;
    const requestId = ++agentSchedulesLoadSequence;
    const res = await apiFetch(`${API_BASE}/agents/schedules`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (requestId !== agentSchedulesLoadSequence) return false;
    if (!res.ok) throw new Error(data.error || '计划队列加载失败');
    agentSchedulesCache = data.data || [];
    window.Pivot.moduleApi('agent.automation').renderAssetCenter?.();
}

let activeAgentScheduleEditorId = '';
let activeAgentScheduleEditorConfig = {};

function parseAgentScheduleConfig(schedule) {
    const value = schedule?.run_config;
    if (value && typeof value === 'object') return { ...value };
    try {
        return JSON.parse(value || '{}');
    } catch (e) {
        return {};
    }
}

function setAgentScheduleEditorStatus(message = '', state = '') {
    const target = document.getElementById('agent-schedule-editor-status');
    if (!target) return;
    target.textContent = message;
    target.className = state;
}

function replaceAgentScheduleOptions(select, items, placeholder) {
    if (!select) return;
    const options = [new Option(placeholder, '')];
    items.forEach(item => options.push(new Option(item.label, String(item.value))));
    select.replaceChildren(...options);
}

function agentScheduleIntervalMinutes(prefix) {
    const amount = Number(document.getElementById(`${prefix}-interval-value`)?.value || 0);
    const unit = Number(document.getElementById(`${prefix}-interval-unit`)?.value || 1);
    return Number.isFinite(amount) ? Math.round(amount * unit) : 0;
}

function setAgentScheduleIntervalControls(prefix, value = 60) {
    const minutes = Math.max(5, Number(value) || 60);
    const useHours = minutes % 60 === 0;
    const amount = document.getElementById(`${prefix}-interval-value`);
    const unit = document.getElementById(`${prefix}-interval-unit`);
    if (amount) amount.value = String(useHours ? minutes / 60 : minutes);
    if (unit) unit.value = useHours ? '60' : '1';
}

function syncAgentScheduleEditorUi() {
    const source = document.getElementById('agent-schedule-editor-source')?.value || 'free';
    const frequency = document.getElementById('agent-schedule-editor-frequency')?.value || 'daily';
    document.getElementById('agent-schedule-editor-goal-field')?.classList.toggle('hidden', source !== 'free');
    document.getElementById('agent-schedule-editor-model-field')?.classList.toggle('hidden', source !== 'free');
    document.getElementById('agent-schedule-editor-workflow-field')?.classList.toggle('hidden', source !== 'workflow');
    document.getElementById('agent-schedule-editor-time-field')?.classList.toggle('hidden', !['daily', 'weekly'].includes(frequency));
    document.getElementById('agent-schedule-editor-weekday-field')?.classList.toggle('hidden', frequency !== 'weekly');
    document.getElementById('agent-schedule-editor-interval-field')?.classList.toggle('hidden', frequency !== 'interval');
    document.getElementById('agent-schedule-editor-cron-field')?.classList.toggle('hidden', frequency !== 'cron');
    document.getElementById('agent-schedule-editor-version-field')?.classList.toggle('hidden', source !== 'workflow');
    document.getElementById('agent-schedule-editor-skill-field')?.classList.toggle('hidden', source !== 'free');
    const hint = document.getElementById('agent-schedule-editor-source-hint');
    const config = activeAgentScheduleEditorConfig;
    if (hint) hint.textContent = source === 'workflow'
        ? (config.sessionId ? '按工作流发布版运行，使用工作流的执行配置。' : '按工作流发布版运行')
        : '由 AI 根据目标自主规划执行';
    const summary = document.getElementById('agent-schedule-editor-run-config');
    if (summary) {
        const modelRouter = config.modelRouter || config.model_router || 'fixed';
        const routerLabel = Array.from(document.getElementById('agent-model-router')?.options || []).find(option => option.value === modelRouter)?.textContent || modelRouter;
        const origins = (config.networkPolicy || config.network_policy)?.allowed_origins || [];
        const details = [
            `模型路由 ${routerLabel}`,
            origins.length ? `网络白名单 ${origins.join('、')}` : '未设置网络白名单'
        ];
        if (config.sessionId) details.push('周期运行使用计划自身的执行上下文。');
        summary.textContent = source === 'free' ? details.join(' · ') : '';
        summary.classList.toggle('hidden', source !== 'free');
    }
}

function setAgentScheduleEditorVisibility(isOpen) {
    const modal = document.getElementById('agent-schedule-editor-modal');
    if (!modal) return;
    modal.classList.toggle('hidden', !isOpen);
    modal.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
    if (isOpen) {
        document.getElementById('agent-schedule-editor-name')?.focus();
    } else if (agentScheduleEditorOpener?.isConnected) {
        agentScheduleEditorOpener.focus();
        agentScheduleEditorOpener = null;
    }
}

function ensureAgentScheduleEditorModal() {
    let modal = document.getElementById('agent-schedule-editor-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'agent-schedule-editor-modal';
    modal.className = 'modal-overlay hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-hidden', 'true');
    modal.setAttribute('aria-labelledby', 'agent-schedule-editor-title');
    modal.style.zIndex = '1950';
    PivotSafeHtml.setHtml(modal, `
        <div class="modal agent-schedule-editor-modal" role="document">
            <div class="agent-config-modal-head">
                <div>
                    <h3 id="agent-schedule-editor-title">新建计划</h3>
                    <span id="agent-schedule-editor-source-hint"></span>
                </div>
            </div>
            <form id="agent-schedule-editor-form" class="agent-schedule-editor-form">
                <div class="modal-form-grid modal-form-grid--3">
                    <label class="modal-form-field">
                        <span>计划来源</span>
                        <select id="agent-schedule-editor-source" class="form-input">
                            <option value="free">自主任务</option>
                            <option value="workflow">已发布工作流</option>
                        </select>
                    </label>
                    <label class="modal-form-field modal-form-field--span-2">
                        <span>计划名称</span>
                        <input id="agent-schedule-editor-name" class="form-input" maxlength="100" autocomplete="off">
                    </label>
                    <label id="agent-schedule-editor-goal-field" class="modal-form-field modal-form-field--span-2">
                        <span>任务目标（4 至 2000 个字符）</span>
                        <textarea id="agent-schedule-editor-goal" class="form-input" rows="4"></textarea>
                    </label>
                    <label id="agent-schedule-editor-model-field" class="modal-form-field">
                        <span>模型</span>
                        <select id="agent-schedule-editor-model" class="form-input"></select>
                    </label>
                    <label id="agent-schedule-editor-workflow-field" class="modal-form-field modal-form-field--wide hidden">
                        <span>工作流</span>
                        <select id="agent-schedule-editor-workflow" class="form-input"></select>
                    </label>
                    <label id="agent-schedule-editor-version-field" class="modal-form-field modal-form-field--wide hidden">
                        <span>发布版本</span>
                        <select id="agent-schedule-editor-version" class="form-input"></select>
                    </label>
                    <div id="agent-schedule-editor-inputs" class="modal-form-field--wide agent-schedule-inputs hidden" aria-live="polite"></div>
                    <label id="agent-schedule-editor-skill-field" class="modal-form-field modal-form-field--wide">
                        <span>执行技能</span>
                        <select id="agent-schedule-editor-skill" class="form-input"></select>
                    </label>
                    <div id="agent-schedule-skill-parameters" class="modal-form-field--wide hidden"></div>
                    <p id="agent-schedule-editor-run-config" class="agent-schedule-editor-run-config modal-form-field--wide"></p>
                    <label class="modal-form-field">
                        <span>执行周期</span>
                        <select id="agent-schedule-editor-frequency" class="form-input">
                            <option value="manual">手动</option>
                            <option value="interval">按间隔</option>
                            <option value="daily">每天</option>
                            <option value="weekly">每周</option>
                            <option value="cron">Cron（高级）</option>
                        </select>
                    </label>
                    <label id="agent-schedule-editor-interval-field" class="modal-form-field hidden">
                        <span>执行间隔</span>
                        <span class="agent-schedule-interval-control">
                            <input id="agent-schedule-editor-interval-value" class="form-input" type="number" min="1" max="1440" value="1">
                            <select id="agent-schedule-editor-interval-unit" class="form-input">
                                <option value="1">分钟</option>
                                <option value="60" selected>小时</option>
                            </select>
                        </span>
                        <small>最短 5 分钟，最长 24 小时</small>
                    </label>
                    <label id="agent-schedule-editor-time-field" class="modal-form-field">
                        <span>执行时间</span>
                        <input id="agent-schedule-editor-time" class="form-input" type="time" value="09:00">
                    </label>
                    <label id="agent-schedule-editor-weekday-field" class="modal-form-field hidden">
                        <span>星期</span>
                        <select id="agent-schedule-editor-weekday" class="form-input">
                            <option value="1">周一</option><option value="2">周二</option><option value="3">周三</option>
                            <option value="4">周四</option><option value="5">周五</option><option value="6">周六</option><option value="0">周日</option>
                        </select>
                    </label>
                    <label id="agent-schedule-editor-cron-field" class="modal-form-field modal-form-field--wide hidden">
                        <span>Cron 表达式</span>
                        <input id="agent-schedule-editor-cron" class="form-input" maxlength="120" placeholder="例如 */30 * * * *">
                        <small>依次填写分钟、小时、日期、月份、星期</small>
                    </label>
                    <label class="modal-form-check modal-form-field--wide">
                        <input id="agent-schedule-editor-active" type="checkbox" checked>
                        <span>启用计划</span>
                    </label>
                </div>
                <div class="agent-schedule-editor-footer">
                    <strong id="agent-schedule-editor-status" aria-live="polite"></strong>
                    <div>
                        <button id="agent-schedule-editor-cancel" class="btn-secondary" type="button">取消</button>
                        <button id="agent-schedule-editor-submit" class="btn-primary" type="submit">保存计划</button>
                    </div>
                </div>
            </form>
        </div>
    `);
    document.body.appendChild(modal);
    const close = () => setAgentScheduleEditorVisibility(false);
    modal.addEventListener('click', event => {
        if (event.target.closest('#agent-schedule-editor-cancel')) close();
    });
    modal.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    });
    modal.querySelector('#agent-schedule-editor-source')?.addEventListener('change', () => {
        syncAgentScheduleEditorUi();
        refreshScheduleInputs();
    });
    modal.querySelector('#agent-schedule-editor-version')?.addEventListener('change', refreshScheduleInputs);
    modal.querySelector('#agent-schedule-editor-workflow')?.addEventListener('change', () => {
        setAgentScheduleWorkflowVersions();
        refreshScheduleInputs();
    });
    modal.querySelector('#agent-schedule-editor-frequency')?.addEventListener('change', syncAgentScheduleEditorUi);
    modal.querySelector('#agent-schedule-editor-form')?.addEventListener('submit', event => {
        event.preventDefault();
        saveAgentScheduleEditor();
    });
    return modal;
}

async function loadScheduleSkillOptions(config) {
    const select = document.getElementById('agent-schedule-editor-skill');
    const host = document.getElementById('agent-schedule-skill-parameters');
    const parameters = window.Pivot.moduleApi('agent.skillParameters');
    const skillId = config.skillId || config.skill_id || config.skillName || config.skill_name;
    const reference = config.skillReference || config.skill_reference;
    const options = [new Option('按账号设置匹配', '')];
    if (skillId) {
        const selected = new Option(`${skillId}${reference?.version ? ` · v${reference.version}` : ''}（已选）`, 'saved');
        selected.dataset.skillId = skillId;
        selected.dataset.reference = JSON.stringify(reference || null);
        options.push(selected);
    }
    select.replaceChildren(...options);
    select.value = skillId ? 'saved' : '';
    const render = () => parameters?.show?.(host, select.selectedOptions[0], select.value === 'saved' ? config.skillInputs : {});
    select.onchange = render;
    render();
    const owner = window.Pivot.legacy.currentUser?.id;
    try {
        const res = await apiFetch(`${API_BASE}/agents/skills`, { cache: 'no-store' });
        if (!res.ok) throw new Error('技能目录暂不可用');
        const body = await res.json();
        if (activeAgentScheduleEditorConfig !== config || window.Pivot.legacy.currentUser?.id !== owner) return;
        for (const skill of body.data || []) {
            if (skill.status !== 'enabled' || !skill.releaseId) continue;
            if (options[1] && String(skill.releaseId) === String(reference?.releaseId)) {
                if (skill.inputSchema) options[1].dataset.inputSchema = JSON.stringify(skill.inputSchema);
                continue;
            }
            const option = new Option(`${skill.title || skill.name} · v${skill.version}`, String(skill.releaseId));
            option.dataset.skillId = skill.name;
            option.dataset.reference = JSON.stringify({ releaseId: String(skill.releaseId), version: skill.version, digest: skill.digest });
            if (skill.inputSchema) option.dataset.inputSchema = JSON.stringify(skill.inputSchema);
            select.add(option);
        }
        render();
    } catch (_) {
        if (activeAgentScheduleEditorConfig === config && window.Pivot.legacy.currentUser?.id === owner) {
            const unavailable = new Option('暂时无法加载其他技能', 'unavailable');
            unavailable.disabled = true;
            select.add(unavailable);
        }
    }
}

function setAgentScheduleWorkflowVersions() {
    const select = document.getElementById('agent-schedule-editor-version');
    const workflowId = document.getElementById('agent-schedule-editor-workflow').value;
    const config = activeAgentScheduleEditorConfig;
    const saved = String(config.workflowVersion || config.workflow_version || '');
    const canKeep = String(config.workflowId || config.workflow_id || '') === workflowId && /^[1-9]\d*$/.test(saved);
    const options = [new Option('跟随可用发布版', 'published'), new Option('固定当前可用发布版', 'pin')];
    if (canKeep) options.push(new Option(`保留固定版本 ${saved}`, saved));
    select.replaceChildren(...options);
    select.value = canKeep ? saved : 'published';
}

function refreshScheduleInputs() {
    const source = document.getElementById('agent-schedule-editor-source').value;
    const id = source === 'workflow' ? document.getElementById('agent-schedule-editor-workflow').value : '';
    const config = activeAgentScheduleEditorConfig;
    const previous = String(config.workflowId || config.workflow_id || '') === id ? (config.dagInputs || config.dag_inputs || {}) : {};
    return window.Pivot.moduleApi('agent.workflowRunForm').loadSchedule(document.getElementById('agent-schedule-editor-inputs'),
        id, document.getElementById('agent-schedule-editor-version').value, previous,
        String(config.workflowId || config.workflow_id || '') === id ? config.followDatasetInput : '');
}

let scheduleWorkflowOptions = [];
async function completeScheduleWorkflowOptions(config, workflowId) {
    const owner = window.Pivot.legacy.currentUser?.id;
    const current = () => config === activeAgentScheduleEditorConfig && owner === window.Pivot.legacy.currentUser?.id;
    try {
        const items = await window.Pivot.moduleApi('agent.workflowTriggerConfig').publishedOptions(async page => {
            const response = await apiFetch(`${API_BASE}/agents/workflows?view=published&page=${page}`, { cache: 'no-store' });
            if (!response.ok) throw new Error('加载已发布工作流失败，请重新打开计划。');
            return response.json();
        });
        if (!current()) return;
        scheduleWorkflowOptions = items;
        const select = document.getElementById('agent-schedule-editor-workflow');
        const previous = select.value;
        replaceAgentScheduleOptions(select, items.map(workflow => ({ value: workflow.id,
            label: `${workflow.name} · 已发布版本 ${workflow.published_version}` })), '选择已发布工作流');
        select.value = previous || String(workflowId || '');
        if (previous !== select.value) {
            setAgentScheduleWorkflowVersions();
            await refreshScheduleInputs();
        }
    } catch (error) {
        if (current()) setAgentScheduleEditorStatus(error.message, 'error');
    }
}

function openAgentScheduleEditor(scheduleId = '', options = {}) {
    const schedule = agentSchedulesCache.find(item => String(item.id) === String(scheduleId)) || null;
    const draft = options.draft && typeof options.draft === 'object' ? { ...options.draft } : {};
    const config = schedule ? parseAgentScheduleConfig(schedule) : draft;
    const workflowId = config.workflowId || config.workflow_id || options.workflowId || '';
    const source = workflowId || config.runMode === 'dag' ? 'workflow' : 'free';
    const modal = ensureAgentScheduleEditorModal();
    activeAgentScheduleEditorId = schedule ? String(schedule.id) : '';
    activeAgentScheduleEditorConfig = schedule
        ? { ...config, goal: schedule.goal, templateId: schedule.template_id }
        : { ...config };
    void loadScheduleSkillOptions(activeAgentScheduleEditorConfig);

    const modelDefinition = window.Pivot?.moduleApi?.('agent.dagDefinition');
    replaceAgentScheduleOptions(
        document.getElementById('agent-schedule-editor-model'),
        (window.Pivot.legacy._cachedAgentModels || []).map(model => ({
            value: model.id,
            label: [model.name || model.title || `模型 ${model.id}`,
                modelDefinition?.modelEvidenceLabel(model.modelEvidence, modelDefinition.PLANNING_CAPABILITIES)].filter(Boolean).join(' · ')
        })),
        '选择模型'
    );
    scheduleWorkflowOptions = agentWorkflowsCache.filter(workflow => Number(workflow.published_version || 0) > 0);
    if (workflowListState.query || workflowListState.total > workflowListState.limit ||
        (workflowId && !scheduleWorkflowOptions.some(item => String(item.id) === String(workflowId)))) {
        void completeScheduleWorkflowOptions(activeAgentScheduleEditorConfig, workflowId);
    }
    replaceAgentScheduleOptions(
        document.getElementById('agent-schedule-editor-workflow'),
        scheduleWorkflowOptions
            .map(workflow => ({ value: workflow.id, label: `${workflow.name || '未命名工作流'} · 已发布版本 ${workflow.published_version}` })),
        '选择已发布工作流'
    );

    const title = document.getElementById('agent-schedule-editor-title');
    const sourceSelect = document.getElementById('agent-schedule-editor-source');
    if (title) title.textContent = schedule ? '编辑计划' : '新建计划';
    if (sourceSelect) {
        sourceSelect.value = source;
        sourceSelect.disabled = Boolean(schedule);
    }
    const goal = String(schedule?.goal || draft.goal || '');
    const name = String(schedule?.name || options.name || `${goal.slice(0, 32)}计划`).trim();
    document.getElementById('agent-schedule-editor-name').value = name.slice(0, 100);
    document.getElementById('agent-schedule-editor-goal').value = goal;
    document.getElementById('agent-schedule-editor-model').value = String(schedule?.model_id || draft.modelId || draft.model_id || '');
    document.getElementById('agent-schedule-editor-workflow').value = String(workflowId || '');
    setAgentScheduleWorkflowVersions();
    document.getElementById('agent-schedule-editor-frequency').value = schedule?.frequency || options.frequency || 'daily';
    document.getElementById('agent-schedule-editor-time').value = schedule?.time_of_day || options.timeOfDay || '09:00';
    document.getElementById('agent-schedule-editor-weekday').value = String(schedule?.day_of_week ?? options.dayOfWeek ?? 1);
    setAgentScheduleIntervalControls('agent-schedule-editor', schedule?.interval_minutes ?? options.intervalMinutes ?? 60);
    document.getElementById('agent-schedule-editor-cron').value = schedule?.cron_expression || options.cronExpression || '';
    document.getElementById('agent-schedule-editor-active').checked = schedule?.status !== 'paused';
    setAgentScheduleEditorStatus(schedule?.last_error || '', schedule?.last_error ? 'error' : '');
    syncAgentScheduleEditorUi();
    if (!modal.contains(document.activeElement)) agentScheduleEditorOpener = document.activeElement;
    setAgentScheduleEditorVisibility(true);
    void refreshScheduleInputs();
}

function agentScheduleEditorPayload() {
    const source = document.getElementById('agent-schedule-editor-source')?.value || 'free';
    const workflowId = document.getElementById('agent-schedule-editor-workflow')?.value || '';
    const workflow = scheduleWorkflowOptions.find(item => String(item.id) === String(workflowId));
    const base = { ...activeAgentScheduleEditorConfig };
    const workflowChanged = source === 'workflow' && String(base.workflowId || base.workflow_id || '') !== String(workflowId);
    const fromAutonomousTask = source === 'workflow' && !base.workflowId && !base.workflow_id;
    const executionConfig = fromAutonomousTask ? {} : { ...base };
    delete executionConfig.sessionId;
    if (source === 'free') {
        const selected = document.getElementById('agent-schedule-editor-skill')?.selectedOptions[0];
        executionConfig.skillId = selected?.dataset.skillId || '';
        executionConfig.skillReference = JSON.parse(selected?.dataset.reference || 'null');
        executionConfig.skillInputs = selected?.dataset.inputSchema
            ? window.Pivot.moduleApi('agent.skillParameters')?.read?.(document.getElementById('agent-schedule-skill-parameters'))
            : selected?.value === 'saved' ? base.skillInputs : undefined;
        delete executionConfig.skill_id;
        delete executionConfig.skill_reference;
        delete executionConfig.skillName;
        delete executionConfig.skill_name;
    }
    const payload = {
        ...executionConfig,
        name: document.getElementById('agent-schedule-editor-name')?.value.trim() || '',
        goal: source === 'workflow'
            ? String((workflowChanged ? '' : base.goal) || `执行工作流：${workflow?.name || ''}`).trim()
            : document.getElementById('agent-schedule-editor-goal')?.value.trim() || '',
        modelId: source === 'workflow' ? null : (document.getElementById('agent-schedule-editor-model')?.value || ''),
        frequency: document.getElementById('agent-schedule-editor-frequency')?.value || 'daily',
        timeOfDay: document.getElementById('agent-schedule-editor-time')?.value || '09:00',
        dayOfWeek: document.getElementById('agent-schedule-editor-weekday')?.value || 1,
        intervalMinutes: agentScheduleIntervalMinutes('agent-schedule-editor'),
        cronExpression: document.getElementById('agent-schedule-editor-cron')?.value.trim() || '',
        status: document.getElementById('agent-schedule-editor-active')?.checked === false ? 'paused' : 'active',
        maxSteps: executionConfig.maxSteps ?? executionConfig.max_steps ?? (source === 'workflow' ? 20 : 0),
        runMode: source === 'workflow' ? 'dag' : (['standard', 'deep', 'audit'].includes(base.runMode) ? base.runMode : 'standard'),
        toolPolicy: executionConfig.toolPolicy || executionConfig.tool_policy || 'all',
        toolAllowlist: executionConfig.toolAllowlist || executionConfig.tool_allowlist || [],
        approvalPolicy: executionConfig.approvalPolicy || executionConfig.approval_policy || 'safe_mcp_auto',
        retryLimit: executionConfig.retryLimit ?? executionConfig.retry_limit ?? 1,
        maxTokenBudget: executionConfig.maxTokenBudget ?? executionConfig.max_token_budget ?? 0,
        contextConfig: executionConfig.contextConfig || executionConfig.context_config || { mode: 'auto', notes: '' },
        workflowId: source === 'workflow' ? workflowId : null,
        workflowVersion: source === 'workflow' ? document.getElementById('agent-schedule-editor-version')?.value : null,
        dagInputs: {}
    };
    if (source === 'workflow' && workflowId) {
        const { runContext, dagInputs, followDatasetInput } = window.Pivot.moduleApi('agent.workflowRunForm')
            .readSchedule(document.getElementById('agent-schedule-editor-inputs'), workflowId, payload.workflowVersion);
        payload.dagInputs = dagInputs;
        payload.followDatasetInput = followDatasetInput;
        payload.workflowExpectedVersionId = runContext.versionId;
    }
    return { payload, source, workflow };
}

async function saveAgentScheduleEditor() {
    let input;
    try { input = agentScheduleEditorPayload(); }
    catch (error) { return setAgentScheduleEditorStatus(error.message, 'error'); }
    const { payload, source, workflow } = input;
    const original = activeAgentScheduleEditorConfig;
    if (!payload.name) return setAgentScheduleEditorStatus('请填写计划名称', 'error');
    if (source === 'free' && payload.goal.length < 4) return setAgentScheduleEditorStatus('请填写明确的任务目标', 'error');
    if (source === 'free' && !payload.modelId) return setAgentScheduleEditorStatus('请选择模型', 'error');
    if (source === 'workflow' && !workflow) return setAgentScheduleEditorStatus('请选择已发布工作流', 'error');
    if (payload.frequency === 'interval' && (payload.intervalMinutes < 5 || payload.intervalMinutes > 1440)) {
        return setAgentScheduleEditorStatus('执行间隔必须在 5 分钟到 24 小时之间', 'error');
    }
    const submit = document.getElementById('agent-schedule-editor-submit');
    submit?.setAttribute('disabled', 'disabled');
    setAgentScheduleEditorStatus('正在校验...', 'running');
    try {
        const preflight = await preflightAgentPayload({ ...payload, schedule: true });
        if (preflight.status === 'blocked') throw new Error(preflight.blockers?.[0] || '计划预检未通过，请检查任务或工作流配置');
        if (original !== activeAgentScheduleEditorConfig || document.getElementById('agent-schedule-editor-modal').classList.contains('hidden')) return;
        const url = activeAgentScheduleEditorId
            ? `${API_BASE}/agents/schedules/${encodeURIComponent(activeAgentScheduleEditorId)}`
            : `${API_BASE}/agents/schedules`;
        const res = await apiFetch(url, {
            method: activeAgentScheduleEditorId ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...payload, workflowExpectedVersionId: preflight.summary?.workflowVersionId })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '计划保存失败');
        showToast(activeAgentScheduleEditorId ? '计划已更新' : '计划已创建', 'success');
        document.getElementById('agent-schedule-editor-modal')?.classList.add('hidden');
        await loadAgentSchedules();
    } catch (e) {
        setAgentScheduleEditorStatus(e.message || '计划保存失败', 'error');
    } finally {
        submit?.removeAttribute('disabled');
    }
}

async function runAgentScheduleLegacy(scheduleId) {
    const res = await apiFetch(`${API_BASE}/agents/schedules/${encodeURIComponent(scheduleId)}/run`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return showToast(data.error || '计划运行失败', 'error');
    showToast('计划任务已入队', 'success');
    await window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.();
    await window.Pivot.legacy.openAgentRun(data.run.id);
}

async function runAgentSchedule(scheduleId) {
    const targetId = String(scheduleId);
    const lockKey = `run:${targetId}`;
    if (agentScheduleActionLocks.has(lockKey)) return;
    agentScheduleActionLocks.add(lockKey);
    const buttons = [...document.querySelectorAll('[data-agent-workflow-schedule-run], [data-automation-schedule-run]')]
        .filter(button => button.dataset.agentWorkflowScheduleRun === targetId || button.dataset.automationScheduleRun === targetId);
    const key = typeof crypto?.randomUUID === 'function'
        ? crypto.randomUUID()
        : `manual-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    buttons.forEach(button => {
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
    });
    try {
        const res = await apiFetch(`${API_BASE}/agents/schedules/${encodeURIComponent(scheduleId)}/run`, {
            method: 'POST',
            headers: { 'Idempotency-Key': key }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return showToast(data.error || '计划运行失败', 'error');
        showToast('计划任务已入队', 'success');
        document.getElementById('agent-schedule-editor-modal')?.classList.add('hidden');
        document.getElementById('agent-workflow-schedule-modal')?.classList.add('hidden');
        agentScheduleFilterId = '';
        await window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.();
        await window.Pivot.legacy.openAgentRun(data.run.id);
    } catch (error) {
        showToast(error.message || '计划运行失败', 'error');
    } finally {
        agentScheduleActionLocks.delete(lockKey);
        buttons.forEach(button => {
            button.disabled = false;
            button.removeAttribute('aria-busy');
        });
    }
}

async function toggleAgentSchedule(scheduleId) {
    const lockKey = `toggle:${scheduleId}`;
    if (agentScheduleActionLocks.has(lockKey)) return;
    agentScheduleActionLocks.add(lockKey);
    const buttons = [...document.querySelectorAll('[data-automation-schedule-toggle], [data-agent-workflow-schedule-toggle]')]
        .filter(button => button.dataset.automationScheduleToggle === String(scheduleId) || button.dataset.agentWorkflowScheduleToggle === String(scheduleId));
    buttons.forEach(button => {
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
    });
    try {
    const schedule = agentSchedulesCache.find(item => String(item.id) === String(scheduleId));
    if (!schedule) return;
    const config = parseAgentScheduleConfig(schedule);
    const status = schedule.status === 'paused' ? 'active' : 'paused';
    const res = await apiFetch(`${API_BASE}/agents/schedules/${encodeURIComponent(scheduleId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(status === 'paused' ? { status } : {
            ...config,
            name: schedule.name,
            goal: schedule.goal,
            modelId: schedule.model_id,
            templateId: schedule.template_id,
            frequency: schedule.frequency,
            timeOfDay: schedule.time_of_day,
            dayOfWeek: schedule.day_of_week,
            intervalMinutes: schedule.interval_minutes,
            cronExpression: schedule.cron_expression,
            status
        })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return showToast(data.error || '计划状态更新失败', 'error');
    showToast(status === 'paused' ? '计划已暂停' : '计划已启用', 'success');
    await loadAgentSchedules();
    } catch (error) {
        showToast(error.message || '计划状态更新失败', 'error');
    } finally {
        agentScheduleActionLocks.delete(lockKey);
        buttons.forEach(button => {
            button.disabled = false;
            button.removeAttribute('aria-busy');
        });
    }
}

async function openAgentScheduleRuns(scheduleId) {
    const schedule = agentSchedulesCache.find(item => String(item.id) === String(scheduleId));
    if (!schedule) return;
    await window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ scheduleId, runType: 'scheduled' });
}

function deleteAgentSchedule(scheduleId) {
    window.Pivot.legacy.showConfirm('删除计划任务', '确定删除这个计划吗？已产生的任务记录不会受影响。', async () => {
        const lockKey = `delete:${scheduleId}`;
        if (agentScheduleActionLocks.has(lockKey)) return;
        agentScheduleActionLocks.add(lockKey);
        try {
            const res = await apiFetch(`${API_BASE}/agents/schedules/${encodeURIComponent(scheduleId)}`, { method: 'DELETE' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) return showToast(data.error || '删除计划失败', 'error');
            showToast('计划已删除', 'success');
            await loadAgentSchedules();
        } catch (error) {
            showToast(error.message || '删除计划失败', 'error');
        } finally {
            agentScheduleActionLocks.delete(lockKey);
        }
    });
}

async function loadAgentNotifications() {
    const list = document.getElementById('agent-notification-list');
    if (!list) return;
    const res = await apiFetch(`${API_BASE}/agents/notifications?limit=8`, { cache: 'no-store', backgroundPoll: true });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '通知加载失败');
    const items = data.data || [];
    PivotSafeHtml.setHtml(list, items.length ? items.slice(0, 5).map(item => `
        <button type="button" class="agent-ops-item ${item.status === 'unread' ? 'unread' : ''}" data-agent-notification-id="${agentEscape(item.id)}" data-agent-notification-run="${agentEscape(item.run_id || '')}">
            <strong>${agentEscape(agentNotificationTitle(item))}</strong>
            <span>${agentEscape(agentNotificationBody(item))}</span>
        </button>
    `).join('') : '<div class="empty-state agent-empty-state compact">暂无通知</div>');
    list.querySelectorAll('[data-agent-notification-id]').forEach(btn => {
        btn.addEventListener('click', async () => {
            if (btn.disabled) return;
            btn.disabled = true;
            try {
                const res = await apiFetch(`${API_BASE}/agents/notifications/${encodeURIComponent(btn.dataset.agentNotificationId)}/read`, { method: 'POST' });
                if (!res.ok) throw new Error('通知状态更新失败');
                if (btn.dataset.agentNotificationRun) await window.Pivot.legacy.openAgentRun(btn.dataset.agentNotificationRun);
                await loadAgentNotifications();
            } catch (error) {
                showToast(error.message || '通知状态更新失败', 'error');
            } finally {
                btn.disabled = false;
            }
        });
    });
}

window.Pivot.exposeModule('agent.schedules', {
    openEditor: openAgentScheduleEditor,
    openRuns: openAgentScheduleRuns,
    toggle: toggleAgentSchedule
});
