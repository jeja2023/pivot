/* 个人 Agent 的目标草案、能力目录和双向渠道交互。 */
/* global API_BASE, apiFetch */
(function () {
    function create(deps = {}) {
        const { state, escape, escapeAttr, formatDate, setMarkup, setNotice, renderAgentControlPlane, apiJson: injectedApiJson } = deps;
        const apiJson = injectedApiJson || (async (path, options = {}) => {
            const fetchFn = typeof apiFetch === 'function' ? apiFetch : fetch;
            const response = await fetchFn(path, options);
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || data.message || `请求失败（${response.status}）`);
            return data;
        });
        state.capabilities = Array.isArray(state.capabilities) ? state.capabilities : [];
        state.capabilityQuery = String(state.capabilityQuery || '');
        state.discoveredSkills = [];
        let skillDiscoveryRequest = 0;
        let goalModelLoadSequence = 0;
        let editingGoal = null;
        let connectionRequest = 0;
        let draftRequest = 0;
        const field = name => document.getElementById('agent-goal-' + name);
        const valueOf = name => field(name)?.value ?? '';

        function goalError(message = '') {
            const target = field('form-error');
            if (target) {
                target.textContent = message;
                target.classList.toggle('hidden', !message);
                if (message) target.scrollIntoView({ block: 'nearest' });
            }
            if (message) setNotice(message, 'error');
        }

        async function loadConnections(selected) {
            const select = field('connection');
            const ticket = ++connectionRequest;
            const owner = window.Pivot.legacy.currentUser?.id;
            const current = () => ticket === connectionRequest && owner === window.Pivot.legacy.currentUser?.id;
            select.disabled = true;
            select.replaceChildren(new Option('正在加载数据库连接…', ''));
            try {
                const result = await apiJson(API_BASE + '/agents/tools', { cache: 'no-store' });
                if (!current()) return;
                const connections = result.tools?.find(tool => tool.databaseTool && tool.name === 'db.run_readonly_query')?.databaseConnections || [];
                select.replaceChildren(new Option(connections.length ? '请选择数据库连接' : '暂无可用的只读连接', ''));
                for (const item of connections) select.add(new Option(item.serverName, String(item.connectionId)));
                select.value = selected || '';
                select.disabled = !connections.length;
            } catch (_) {
                if (current()) select.replaceChildren(new Option('加载失败，请重新选择触发方式', ''));
            }
        }

        function syncTriggerFields() {
            const type = valueOf('trigger');
            const frequency = valueOf('frequency');
            const timer = type === 'timer';
            const show = (name, visible) => {
                const element = field(name);
                if (!element) return;
                element.classList.toggle('hidden', !visible);
                element.querySelectorAll('input,select').forEach(control => { control.disabled = !visible; });
            };
            show('frequency-field', timer);
            show('time-field', timer && ['daily', 'weekdays', 'weekly'].includes(frequency));
            show('weekday-field', timer && frequency === 'weekly');
            show('interval-field', timer && frequency === 'interval');
            show('cron-field', timer && frequency === 'cron');
            show('zone-field', timer && frequency !== 'interval');
            show('directory-field', type === 'file');
            show('query-field', type === 'database');
            show('database-fields', type === 'database');
        }

        function applyTrigger(spec = {}) {
            const values = { trigger: spec.type || 'timer', frequency: spec.frequency || 'daily', time: spec.timeOfDay || '09:00',
                weekday: spec.dayOfWeek ?? 1, cron: spec.cronExpression || '', interval: spec.intervalMinutes || 60,
                directory: spec.directory || '', query: spec.query || '', 'watermark-field': spec.watermarkField || 'updated_at',
                watermark: spec.watermark || '' };
            for (const [name, value] of Object.entries(values)) if (field(name)) field(name).value = String(value);
            syncTriggerFields();
            if (spec.type === 'database') void loadConnections(spec.connectionId);
        }
        state.channelGatewayDetails = state.channelGatewayDetails instanceof Map ? state.channelGatewayDetails : new Map();

        const formatGoalTrigger = (spec = {}) => {
            const type = spec?.type || spec?.trigger_type || 'timer';
            if (type === 'timer') {
                if (spec.frequency === 'interval') return '每隔 ' + spec.intervalMinutes + ' 分钟';
                if (spec.frequency === 'cron') return 'Cron ' + spec.cronExpression;
                const cycle = spec.frequency === 'weekly' ? '每周' + '日一二三四五六'[spec.dayOfWeek ?? 1] : spec.frequency === 'weekdays' ? '周一至周五' : '每天';
                return cycle + ' ' + (spec.timeOfDay || '09:00');
            }
            if (type === 'webhook') return 'Webhook 外部调用';
            if (type === 'file') return `文件变更 ${spec?.directory ? spec.directory : ''}`;
            if (type === 'database') return '数据变更增量监控';
            return '手动触发';
        };
        const goalStatusBadge = (status) => {
            if (status === 'active') return `<span class="agent-inbox-type-badge badge-run">● 已启用</span>`;
            if (status === 'paused') return `<span class="agent-inbox-type-badge badge-event">○ 已暂停</span>`;
            return `<span class="agent-inbox-type-badge badge-event">${escape(({ completed: '已完成', suspended: '已挂起', failed: '失败' })[status] || '已停用')}</span>`;
        };
        const goalRow = (goal, number) => {
            const action = (key, label) => `<button type="button" class="${key === 'delete' ? 'btn-danger' : 'btn-secondary'} btn-xs" data-agent-goal-action="${key}" data-agent-goal-id="${escapeAttr(goal.id)}">${label}</button>`;
            const controls = [];
            if (goal.status === 'active') {
                if (['manual', 'timer'].includes(goal.triggerSpec?.type)) controls.push(action('run', '立即运行'));
                controls.push(action('pause', '暂停'));
            } else if (goal.status === 'paused') controls.push(action('resume', '恢复'));
            controls.push(action('edit', '编辑'), action('delete', '删除'));
            const zone = goal.triggerSpec?.type === 'timer' && goal.triggerSpec.frequency !== 'interval'
                ? goal.authorizationSpec?.timezone || 'Asia/Shanghai' : '—';
            const trigger = formatGoalTrigger(goal.triggerSpec);
            const next = goal.nextRunAt ? formatDate(goal.nextRunAt) : '—';
            return `<tr>
                <td class="text-center">${number}</td>
                <td title="${escapeAttr(goal.title)}"><strong>${escape(goal.title)}</strong></td>
                <td>${escape(({ goal: '完成即停止', monitor: '变化监控' })[goal.kind] || '定时任务')}</td>
                <td class="text-center">${goalStatusBadge(goal.status)}</td>
                <td title="${escapeAttr(trigger)}">${escape(trigger)}</td>
                <td title="${escapeAttr(zone)}">${escape(zone)}</td>
                <td>${escape(next)}</td>
                <td>${goal.lastError ? `<button type="button" class="btn-secondary automation-link-button" data-goal-error aria-label="查看原因" title="${escapeAttr(goal.lastError)}">${escape(goal.lastError)}</button>` : '—'}</td>
                <td><div class="agent-goal-table-actions">${controls.join('')}</div></td>
            </tr>`;
        };

        function goalTable(goals, startIndex) {
            return `<div class="agent-goal-table-wrap table-container" role="region" aria-label="我的目标" tabindex="0">
                <table class="agent-goal-table data-table compact-table" aria-labelledby="agent-goals-card-title">
                    <thead><tr>
                        <th scope="col" class="text-center">序号</th>
                        <th scope="col">目标名称</th>
                        <th scope="col">目标类型</th>
                        <th scope="col" class="text-center">状态</th>
                        <th scope="col">触发方式</th>
                        <th scope="col">执行时区</th>
                        <th scope="col">下次执行（北京时间）</th>
                        <th scope="col">失败原因</th>
                        <th scope="col" class="text-center">操作</th>
                    </tr></thead>
                    <tbody>${goals.map((goal, index) => goalRow(goal, startIndex + index + 1)).join('')}</tbody>
                </table>
            </div>`;
        }

        function cancelGoalModelLoad() { goalModelLoadSequence += 1; }

        async function loadGoalModels(goal = null) {
            const select = document.getElementById('agent-goal-model');
            if (!select) return;
            const sequence = ++goalModelLoadSequence;
            const userId = window.Pivot.legacy.currentUser?.id;
            const isCurrent = () => sequence === goalModelLoadSequence && userId === window.Pivot.legacy.currentUser?.id;
            const setMessage = message => {
                const option = document.createElement('option');
                option.value = '';
                option.textContent = message;
                select.replaceChildren(option);
                select.value = '';
                select.disabled = true;
            };
            setMessage('正在加载执行模型…');
            try {
                const loader = window.Pivot.legacy.loadSelectableModels;
                if (typeof loader !== 'function') throw new Error('模型列表未就绪，请关闭后重试。');
                const loaded = await loader();
                if (!isCurrent()) return;
                const models = (loaded.models || []).filter(model => model.type !== 'embedding' && (model.status || 'active') === 'active');
                if (!models.length) return setMessage('暂无可用模型，请先在设置中配置模型');
                const boundId = String(goal?.authorizationSpec?.modelId || '');
                const preferredId = goal ? boundId : String(loaded.defaultModelId || models[0].id);
                const available = models.some(model => String(model.id) === preferredId);
                const placeholder = document.createElement('option');
                placeholder.value = '';
                placeholder.textContent = goal && !available ? '原目标未绑定可用模型，请重新选择' : '请选择执行模型';
                select.replaceChildren(placeholder);
                for (const model of models) {
                    const option = document.createElement('option');
                    option.value = String(model.id);
                    option.textContent = `${model.name || model.model_name || '未命名模型'}${model.user_id ? '（个人）' : ''}`;
                    select.appendChild(option);
                }
                select.value = available ? preferredId : goal ? '' : String(models[0].id);
                select.disabled = false;
            } catch (error) {
                if (isCurrent()) setMessage(error.message || '模型列表加载失败，请关闭后重试');
            }
        }

        function clearGoalDraft() {
            draftRequest++;
            const token = document.getElementById('agent-goal-draft-token');
            const preview = document.getElementById('agent-goal-draft-preview');
            const submit = document.getElementById('agent-goal-submit');
            if (token) token.value = '';
            if (preview) {
                preview.replaceChildren();
                preview.classList.add('hidden');
            }
            if (submit && !document.getElementById('agent-goal-edit-id')?.value) submit.textContent = '保存持续目标';
        }

        function setGoalModalMode(goal, defaults) {
            editingGoal = goal || null;
            if (field('submit')) field('submit').disabled = false;
            if (field('cancel')) field('cancel').textContent = '取消';
            goalError();
            applyTrigger(goal?.triggerSpec || defaults?.triggerSpec || { type: defaults?.triggerType, timeOfDay: defaults?.time });
            if (field('kind')) field('kind').value = goal?.kind || defaults?.kind || 'scheduled_job';
            const panel = document.getElementById('agent-goal-natural-panel');
            panel?.classList.toggle('hidden', Boolean(goal));
            clearGoalDraft();
            loadGoalModels(goal);
        }

        function resetGoalModal() {
            editingGoal = null;
            connectionRequest++;
            cancelGoalModelLoad();
            clearGoalDraft();
        }

        function renderGoalDraftPreview(draft = {}) {
            const preview = document.getElementById('agent-goal-draft-preview');
            if (!preview) return;
            const missing = Array.isArray(draft.missingFields) ? draft.missingFields : [];
            const warnings = Array.isArray(draft.warnings) ? draft.warnings : [];
            const title = draft.canConfirm ? '草案已就绪，确认后才会创建目标。' : '草案还需要补充信息，尚不会创建目标。';
            const missingMarkup = missing.length ? `<ul class="agent-goal-draft-list is-missing">${missing.map(item => `<li><strong>${escape(item.label || item.key || '待补充信息')}</strong><span>${escape(item.hint || '')}</span></li>`).join('')}</ul>` : '';
            const warningMarkup = warnings.length ? `<ul class="agent-goal-draft-list">${warnings.map(item => `<li>${escape(item)}</li>`).join('')}</ul>` : '';
            setMarkup(preview, `<div class="agent-goal-draft-title"><strong>${title}</strong><span>触发：${escape(draft.scheduleLabel || '待确认')}</span></div><div class="agent-goal-draft-summary"><span>默认权限：仅内置能力，高风险动作仍需审批</span><span>结果：${escape(draft.deliveryHint?.label || '进入待办中心')}</span></div>${missingMarkup}${warningMarkup}`);
            preview.classList.remove('hidden');
        }

        function applyGoalDraft(draft = {}, confirmationToken = '') {
            const fields = { title: 'agent-goal-title', goal: 'agent-goal-goal' };
            const spec = draft.triggerSpec || {};
            document.getElementById(fields.title).value = draft.title || '';
            document.getElementById(fields.goal).value = draft.goal || '';
            applyTrigger(spec);
            const token = document.getElementById('agent-goal-draft-token');
            if (token) token.value = draft.canConfirm === true ? String(confirmationToken || '') : '';
            const submit = document.getElementById('agent-goal-submit');
            if (submit && !document.getElementById('agent-goal-edit-id')?.value) submit.textContent = draft.canConfirm === true ? '确认并创建目标' : '补充后手动创建';
            renderGoalDraftPreview(draft);
        }

        async function parseNaturalGoalDraft() {
            const input = document.getElementById('agent-goal-natural-input');
            const button = document.getElementById('agent-goal-draft-parse');
            const prompt = String(input?.value || '').trim();
            if (!prompt) return goalError('请先输入希望 Agent 持续完成的工作。');
            const ticket = ++draftRequest;
            const owner = window.Pivot.legacy.currentUser?.id;
            if (button) button.disabled = true;
            try {
                const response = await apiJson(`${API_BASE}/agents/goals/parse`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }) });
                if (ticket !== draftRequest || owner !== window.Pivot.legacy.currentUser?.id) return;
                applyGoalDraft(response.draft || {}, response.confirmationToken || '');
                setNotice(response.draft?.canConfirm ? '持续目标草案已生成，请核对后确认。' : '草案已生成，请补充标记的信息。', response.draft?.canConfirm ? 'success' : 'warn');
            } catch (error) { setNotice(error.message || '生成持续目标草案失败。', 'error'); }
            finally { if (button) button.disabled = false; }
        }

        function goalPayload(editId, fallback) {
            const confirmationToken = String(document.getElementById('agent-goal-draft-token')?.value || '').trim();
            return { draftToken: confirmationToken, payload: confirmationToken && !editId ? { confirmationToken, goalOverrides: fallback } : fallback };
        }

        function goalFormPayload() {
            const modelSelect = document.getElementById('agent-goal-model');
            const modelId = Number(modelSelect?.value);
            if (modelSelect?.disabled || !Number.isSafeInteger(modelId) || modelId <= 0) throw new Error('请先选择当前账号可用的执行模型；列表不可用时请关闭后重试。');
            const type = valueOf('trigger') || 'timer';
            const triggerSpec = { type };
            if (type === 'timer') {
                const frequency = valueOf('frequency') || 'daily';
                Object.assign(triggerSpec, { frequency, timeOfDay: valueOf('time') || '09:00', dayOfWeek: Number(valueOf('weekday') || 1),
                    intervalMinutes: Number(valueOf('interval') || 60), cronExpression: valueOf('cron').trim() });
            } else if (type === 'file') triggerSpec.directory = valueOf('directory').trim();
            else if (type === 'database') {
                const previous = editingGoal?.triggerSpec;
                if (!valueOf('connection') || field('connection')?.disabled) throw new Error('请选择可用的数据库连接。');
                Object.assign(triggerSpec, { connectionId: valueOf('connection'), query: valueOf('query').trim(), watermarkField: valueOf('watermark-field').trim() });
                if (!previous || valueOf('watermark') !== previous.watermark || previous.connectionId !== triggerSpec.connectionId
                    || previous.query !== triggerSpec.query || previous.watermarkField !== triggerSpec.watermarkField) triggerSpec.watermark = valueOf('watermark');
            }
            const selected = valueOf('delivery-channel');
            const saved = editingGoal?.authorizationSpec?.deliveryBindingIds || [];
            return { title: valueOf('title'), goal: valueOf('goal'), kind: valueOf('kind') || 'scheduled_job', triggerSpec,
                version: editingGoal?.version,
                authorizationSpec: { modelId, timezone: valueOf('timezone') || 'Asia/Shanghai', modelRouter: valueOf('model-router') || 'fixed',
                    deliveryBindingIds: selected === saved[0] ? saved : selected ? [selected] : [],
                    resultRetentionDays: valueOf('retention-days') || 30 } };
        }

        async function saveGoal(event, handlers = {}) {
            event.preventDefault();
            const editId = document.getElementById('agent-goal-edit-id')?.value;
            const button = field('submit');
            if (button?.disabled) return;
            if (button) button.disabled = true;
            let saved = false;
            try {
                goalError();
                const { draftToken, payload } = goalPayload(editId, goalFormPayload());
                const owner = window.Pivot.legacy.currentUser?.id;
                const revision = goalModelLoadSequence;
                const url = editId ? `${API_BASE}/agents/goals/${encodeURIComponent(editId)}` : `${API_BASE}/agents/goals`;
                const response = await apiJson(url, { method: editId ? 'PATCH' : 'POST',
                    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
                saved = true;
                if (owner !== window.Pivot.legacy.currentUser?.id || revision !== goalModelLoadSequence) return;
                const tokenNotice = field('token-notice');
                if (tokenNotice && response.token) {
                    field('cancel').textContent = '完成';
                    tokenNotice.textContent = 'Webhook 令牌仅展示一次，请妥善保存。' + response.token;
                    tokenNotice.classList.remove('hidden');
                    tokenNotice.scrollIntoView({ block: 'nearest' });
                } else handlers.close?.();
                setNotice(editId ? '持续目标已修改。' : draftToken ? '已确认并创建持续目标。' : '持续目标已创建。', 'success');
                await handlers.reload?.();
            } catch (error) {
                if (saved) setNotice('持续目标已保存，列表刷新失败，请稍后刷新。', 'warn');
                else goalError(error.message || '保存持续目标失败，请检查配置。');
            } finally { if (!saved && button) button.disabled = false; }
        }

        async function previewGoal(handlers = {}) {
            const button = document.getElementById('agent-goal-preview');
            if (button) button.disabled = true;
            try {
                const result = await apiJson(`${API_BASE}/agents/goals/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(goalFormPayload()) });
                setNotice('预览任务已入队；它不会创建或启用持续目标。', 'success');
                if (result.run?.id && typeof window.Pivot.legacy.openAgentRun === 'function') { handlers.close?.(); await window.Pivot.legacy.openAgentRun(result.run.id); }
            } catch (error) { goalError(error.message || '目标测试运行失败。'); }
            finally { if (button) button.disabled = false; }
        }

        function capabilityKindLabel(kind = '') {
            return ({ skill: '技能', builtin_tool: '内置工具', mcp_server: 'MCP 服务', database_connection: '数据库连接' })[String(kind)] || '能力';
        }

        function capabilityTitleLabel(title = '', item = {}) {
            let text = String(title || '').trim();
            if (!text) return '未命名能力';
            text = text
                .replace(/^Viz\s*MCP\s*/iu, '图表生成 ')
                .replace(/^Report\s*MCP\s*/iu, '报告编排 ')
                .replace(/^Documents\s*MCP\s*/iu, '文档解析 ')
                .replace(/^Data\s*MCP\s*/iu, '数据处理 ')
                .replace(/^Format\s*MCP\s*/iu, '格式转换 ')
                .replace(/\bMCP\b/gi, '服务')
                .replace(/\s+/g, ' ')
                .trim();

            const titleMap = {
                visualization: '图表生成',
                report: '报告编排',
                documents: '文档解析',
                data: '数据处理',
                format: '格式转换',
                im: '即时通信通知',
                reports: '服务器报表目录',
                database: '数据库连接',
                database_connection: '数据库连接'
            };
            if (titleMap[text.toLowerCase()]) {
                text = titleMap[text.toLowerCase()];
            }

            if (item.kind === 'database_connection' && !text.includes('数据库')) {
                text = `${text} 数据库连接`;
            }

            return text;
        }

        function capabilityScopeLabel(scope = '') {
            const labels = {
                global: '全局',
                admin: '管理员',
                user: '个人',
                personal: '个人',
                organization: '组织',
                team: '团队',
                system: '系统',
                shared: '共享',
                public: '公开',
                tenant: '租户'
            };
            const key = String(scope || '').trim().toLowerCase();
            return labels[key] || String(scope || '个人');
        }

        function renderCapabilityCatalog() {
            const countBadge = document.getElementById('agent-capability-catalog-count-badge');
            if (countBadge) countBadge.textContent = `${state.capabilities.length} 个可用能力`;
            const target = document.getElementById('agent-capability-catalog-list');
            if (!target) return;
            const query = String(state.capabilityQuery || '').trim().toLowerCase();
            const rows = state.capabilities.filter(item => !query || [item.title, capabilityTitleLabel(item.title, item), item.description, item.source, item.kind, capabilityKindLabel(item.kind), item.scope, capabilityScopeLabel(item.scope), ...(item.capabilities || []), ...(item.tools || [])].join(' ').toLowerCase().includes(query));
            const modalCount = document.getElementById('agent-capability-catalog-modal-count');
            if (modalCount) modalCount.textContent = `共 ${rows.length} 个可用能力`;
            if (!rows.length) return setMarkup(target, '<div class="agent-capability-catalog-empty">当前没有匹配的可用能力。已停用或未发布的能力不会出现在这里。</div>');
            setMarkup(target, rows.slice(0, 60).map(item => `<article class="agent-capability-catalog-item ${item.status === 'disabled' ? 'is-disabled' : ''}"><div class="agent-capability-catalog-item-head"><strong>${escape(capabilityTitleLabel(item.title, item))}</strong><span class="agent-inbox-type-badge ${item.status === 'disabled' ? 'badge-event' : 'badge-run'}">${escape(capabilityKindLabel(item.kind))}</span></div><p>${escape(String(item.description || '未填写用途说明。').slice(0, 140))}</p><footer><span>${escape(item.source || '受控能力')}</span><span>${escape(capabilityScopeLabel(item.scope))}${item.version ? ` · v${escape(item.version)}` : ''}</span></footer></article>`).join(''));
        }

        async function loadCapabilityCatalog() {
            const data = await apiJson(`${API_BASE}/agents/capabilities/catalog?limit=300`, { cache: 'no-store' });
            state.capabilities = Array.isArray(data.data) ? data.data : [];
            renderCapabilityCatalog();
            return state.capabilities;
        }

        async function searchSkillDiscovery(event) {
            event?.preventDefault();
            const request = ++skillDiscoveryRequest;
            const results = document.getElementById('agent-skill-discovery-results');
            const detail = document.getElementById('agent-skill-discovery-detail');
            const params = new URLSearchParams();
            for (const [name, id] of [['query', 'agent-skill-discovery-query'], ['domain', 'agent-skill-discovery-domain'], ['capability', 'agent-skill-discovery-capability']]) {
                const value = String(document.getElementById(id)?.value || '').trim();
                if (value) params.set(name, value);
            }
            if (detail) detail.replaceChildren();
            if (results) results.textContent = '正在查找已授权技能…';
            try {
                const response = await apiJson(`${API_BASE}/agents/skills/discovery?${params}`, { cache: 'no-store' });
                if (request !== skillDiscoveryRequest) return;
                state.discoveredSkills = Array.isArray(response.data?.candidates) ? response.data.candidates : [];
                if (!results) return;
                if (!state.discoveredSkills.length) { results.textContent = '没有匹配的已授权技能。'; return; }
                setMarkup(results, `<p>找到 ${escape(response.data.total)} 个匹配技能（最多展示 20 个）。</p><div class="agent-capability-catalog-list">${state.discoveredSkills.map((skill, index) => `<article class="agent-capability-catalog-item"><div class="agent-capability-catalog-item-head"><strong>${escape(skill.title)}</strong><span>${escape(capabilityScopeLabel(skill.scope))}</span></div><p>${escape(skill.description || '未填写用途说明。')}</p><footer><span>${escape((skill.domains || []).join('、') || '未标注领域')}</span><button class="btn-secondary btn-xs" type="button" data-agent-skill-discovery-index="${index}">查看契约</button></footer></article>`).join('')}</div>`);
            } catch (error) {
                if (request !== skillDiscoveryRequest) return;
                state.discoveredSkills = [];
                if (results) results.textContent = error.message || '技能搜索失败。';
            }
        }

        async function describeDiscoveredSkill(index) {
            const skill = state.discoveredSkills[index];
            const detail = document.getElementById('agent-skill-discovery-detail');
            if (!skill || !detail) return;
            const request = ++skillDiscoveryRequest;
            detail.textContent = '正在重新核验技能授权和版本…';
            try {
                const response = await apiJson(`${API_BASE}/agents/skills/discovery/describe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: skill.reference }) });
                if (request !== skillDiscoveryRequest) return;
                const value = response.data || {};
                setMarkup(detail, `<section class="agent-skill-discovery-detail"><strong>${escape(value.title || '技能契约')}</strong><p>版本：${escape(value.reference?.version || '')} · 能力：${escape((value.capabilities || []).join('、') || '无')}</p><p>工具：${escape((value.tools || []).join('、') || '无')}</p><details><summary>输入契约</summary><pre>${escape(JSON.stringify(value.inputs || {}, null, 2))}</pre></details><details><summary>输出契约</summary><pre>${escape(JSON.stringify(value.outputs || {}, null, 2))}</pre></details></section>`);
            } catch (error) {
                if (request === skillDiscoveryRequest) detail.textContent = error.message || '技能契约读取失败，请重新搜索。';
            }
        }

        function setCapabilityCatalogModalVisibility(visible = true) {
            const modal = document.getElementById('agent-capability-catalog-modal');
            if (!modal) return;
            modal.classList.toggle('hidden', !visible);
            modal.setAttribute('aria-hidden', visible ? 'false' : 'true');
            if (visible) {
                const body = modal.querySelector('.agent-capability-catalog-modal-body');
                if (body) body.scrollTop = 0;
                document.getElementById('agent-capability-catalog-search')?.focus();
            }
        }

        function renderGatewayDetails(channels = []) {
            return channels.map(channel => {
                const detail = state.channelGatewayDetails.get(String(channel.id));
                if (!detail) return '';
                const pairings = Array.isArray(detail.pairings) ? detail.pairings : [];
                const sessions = Array.isArray(detail.sessions) ? detail.sessions : [];
                const code = String(detail.code || '');
                return `<section class="agent-channel-gateway-card" data-agent-channel-detail="${escapeAttr(channel.id)}"><div class="agent-channel-gateway-card-head"><strong>${escape(channel.channelKey)} 的双向会话</strong><span>入站地址：/hooks/channel/${escape(channel.id)}/message</span></div>${code ? `<div class="agent-channel-pair-code"><span>一次性配对码（仅展示本次）：</span><code>${escape(code)}</code><small>请从外部平台的已签名消息中提交此码；${escape(detail.expiresAt ? `过期：${formatDate(detail.expiresAt)}` : '默认 15 分钟失效')}。</small></div>` : ''}<div class="agent-channel-gateway-columns"><div><strong>配对身份</strong>${pairings.length ? `<ul>${pairings.map(item => `<li><span>${escape(item.identityHint || '待配对')} · ${escape(item.status || '')}</span>${item.status === 'paired' ? `<button type="button" class="btn-danger-outline btn-xs" data-agent-channel-pairing-revoke="${escapeAttr(item.id)}" data-agent-channel-id="${escapeAttr(channel.id)}">撤销</button>` : ''}</li>`).join('')}</ul>` : '<p>尚未创建或读取配对记录。</p>'}</div><div><strong>外部会话</strong>${sessions.length ? `<ul>${sessions.map(item => `<li><span>${escape(item.conversationHint || '已配对会话')} · ${escape(formatDate(item.lastInboundAt || item.createdAt))}</span><button type="button" class="btn-secondary btn-xs" data-agent-channel-session-link="${escapeAttr(item.id)}" data-agent-channel-id="${escapeAttr(channel.id)}">接续到会话</button></li>`).join('')}</ul>` : '<p>尚无双向消息会话。</p>'}</div></div></section>`;
            }).join('');
        }

        async function refreshGatewayDetails(channelId, options = {}) {
            const [pairings, sessions] = await Promise.all([
                apiJson(`${API_BASE}/agents/channels/${encodeURIComponent(channelId)}/pairings?limit=20`, { cache: 'no-store' }),
                apiJson(`${API_BASE}/agents/channels/${encodeURIComponent(channelId)}/sessions?limit=20`, { cache: 'no-store' })
            ]);
            const existing = state.channelGatewayDetails.get(String(channelId)) || {};
            state.channelGatewayDetails.set(String(channelId), { ...existing, ...options, pairings: pairings.data || [], sessions: sessions.data || [] });
            renderAgentControlPlane();
        }

        function handleGatewayAction(event) {
            const pair = event.target.closest('[data-agent-channel-pair]');
            if (pair) {
                const channelId = pair.dataset.agentChannelPair;
                apiJson(`${API_BASE}/agents/channels/${encodeURIComponent(channelId)}/pairings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
                    .then(result => refreshGatewayDetails(channelId, { code: result.code, expiresAt: result.pairing?.expiresAt }))
                    .then(() => setNotice('已生成一次性配对码，请仅在可信渠道中使用。', 'success'))
                    .catch(error => setNotice(error.message, 'error'));
                return true;
            }
            const sessions = event.target.closest('[data-agent-channel-sessions]');
            if (sessions) { refreshGatewayDetails(sessions.dataset.agentChannelSessions).catch(error => setNotice(error.message, 'error')); return true; }
            const revoke = event.target.closest('[data-agent-channel-pairing-revoke]');
            const link = event.target.closest('[data-agent-channel-session-link]');
            if (link) {
                const pivotSessionId = window.prompt('输入要接续到的 Pivot 会话 ID（仅限你自己的会话）：');
                if (!pivotSessionId) return true;
                apiJson(`${API_BASE}/agents/channels/${encodeURIComponent(link.dataset.agentChannelId)}/sessions/${encodeURIComponent(link.dataset.agentChannelSessionLink)}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pivotSessionId }) })
                    .then(() => refreshGatewayDetails(link.dataset.agentChannelId))
                    .then(() => setNotice('渠道会话已接续到指定 Pivot 会话。', 'success'))
                    .catch(error => setNotice(error.message, 'error'));
                return true;
            }
            if (!revoke) return false;
            const channelId = revoke.dataset.agentChannelId;
            apiJson(`${API_BASE}/agents/channels/${encodeURIComponent(channelId)}/pairings/${encodeURIComponent(revoke.dataset.agentChannelPairingRevoke)}/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
                .then(() => refreshGatewayDetails(channelId, { code: '' }))
                .then(() => setNotice('已撤销该外部身份，后续消息将被拒绝。', 'success'))
                .catch(error => setNotice(error.message, 'error'));
            return true;
        }

        function bindControls() {
            document.getElementById('agent-skill-discovery-form')?.addEventListener('submit', searchSkillDiscovery);
            document.getElementById('agent-skill-discovery-results')?.addEventListener('click', event => {
                const button = event.target.closest('[data-agent-skill-discovery-index]');
                if (button) describeDiscoveredSkill(Number(button.dataset.agentSkillDiscoveryIndex));
            });
            document.getElementById('agent-capability-catalog-refresh')?.addEventListener('click', () => loadCapabilityCatalog().catch(error => setNotice(error.message, 'error')));
            document.getElementById('agent-capability-catalog-search')?.addEventListener('input', event => { state.capabilityQuery = event.target.value || ''; renderCapabilityCatalog(); });
            document.getElementById('agent-open-capability-catalog-btn')?.addEventListener('click', () => setCapabilityCatalogModalVisibility(true));
            document.querySelector('.agent-capability-catalog-entry')?.addEventListener('click', event => {
                if (event.target.closest('#agent-open-capability-catalog-btn')) return;
                setCapabilityCatalogModalVisibility(true);
            });
            document.getElementById('agent-capability-catalog-modal-close-btn')?.addEventListener('click', () => setCapabilityCatalogModalVisibility(false));
            const catalogModal = document.getElementById('agent-capability-catalog-modal');
            catalogModal?.addEventListener('click', event => {
                if (event.target === catalogModal) setCapabilityCatalogModalVisibility(false);
            });
            window.addEventListener('keydown', event => {
                if (event.key === 'Escape' && catalogModal && !catalogModal.classList.contains('hidden')) {
                    setCapabilityCatalogModalVisibility(false);
                }
            });
            document.getElementById('agent-goals-panel')?.addEventListener('click', async event => {
                const button = event.target.closest('[data-goal-error]');
                if (!button) return;
                await window.Pivot.moduleApi('ui.dialogs').showAlert('失败原因', button.textContent);
                if (button.isConnected) button.focus();
            });
            document.getElementById('agent-goal-draft-parse')?.addEventListener('click', parseNaturalGoalDraft);
            document.getElementById('agent-goal-natural-input')?.addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); parseNaturalGoalDraft(); } });
            field('trigger')?.addEventListener('change', event => {
                syncTriggerFields();
                if (valueOf('trigger') === 'database') void loadConnections(editingGoal?.triggerSpec?.connectionId);
                if (event.isTrusted) clearGoalDraft();
            });
            field('frequency')?.addEventListener('change', syncTriggerFields);
            for (const name of ['natural-input', 'title', 'goal', 'frequency', 'time', 'interval', 'weekday', 'cron', 'directory', 'connection', 'query', 'watermark', 'watermark-field']) {
                field(name)?.addEventListener('input', event => { if (event.isTrusted) clearGoalDraft(); });
            }
        }

        return { bindControls, goalTable, capabilityKindLabel, capabilityScopeLabel, capabilityTitleLabel, clearGoalDraft, goalPayload, handleGatewayAction, loadCapabilityCatalog, loadGoalModels, previewGoal, renderCapabilityCatalog, renderGatewayDetails, resetGoalModal, saveGoal, setCapabilityCatalogModalVisibility, setGoalModalMode };
    }

    window.Pivot?.exposeModule?.('agent.personalExperience', { create });
})();
