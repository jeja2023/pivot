// 工作流触发器与凭据库管理。敏感值只写入服务端，浏览器不缓存或回显凭据明文。
/* eslint-disable no-undef */
(function () {
let agentAutomationResourceTab = 'triggers';
let agentWorkflowTriggersCache = [];
let agentWorkflowCredentialsCache = [];
let agentAutomationResourceLoadSequence = 0;
let agentAutomationResourceEditorState = null;
let agentAutomationResourceModalOpener = null;
let agentAutomationResourceWorkflowId = '';
const agentAutomationResourceActionLocks = new Set();
const agentAutomationTriggerSubtitle = '触发器只会启动已发布工作流。运行权限和依赖配置由工作流控制。';
const agentAutomationCredentialSubtitle = '凭据内容只会加密写入服务端，不会返回或再次显示。';
const agentEscape = (value) => window.Pivot.legacy.PivotSafeHtml?.escapeHtml ? window.Pivot.legacy.PivotSafeHtml.escapeHtml(value) : (typeof escapeHtml === 'function' ? escapeHtml(value) : String(value ?? ''));
const agentEscapeAttr = (value) => window.Pivot.legacy.PivotSafeHtml?.escapeAttr ? window.Pivot.legacy.PivotSafeHtml.escapeAttr(value) : agentEscape(value).replace(/"/g, '&quot;');

function agentAutomationResourceModal() {
    return document.getElementById('agent-automation-resources-modal');
}

function setAgentAutomationResourcesModalVisible(isOpen, focusTarget = null) {
    const modal = agentAutomationResourceModal();
    if (!modal) return;
    const dialog = modal.querySelector('.agent-automation-resources-modal');
    if (isOpen) {
        if (modal.parentElement !== document.body) document.body.appendChild(modal);
        agentAutomationResourceModalOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
        const defaultFocus = agentAutomationResourceWorkflowId
            ? modal.querySelector('#agent-automation-resources-close-btn')
            : modal.querySelector('[data-agent-automation-resource-tab].active');
        requestAnimationFrame(() => (focusTarget || defaultFocus)?.focus());
        return;
    }
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    modal.classList.remove('agent-automation-resources-modal--trigger');
    dialog?.classList.remove('agent-automation-resources-modal--trigger');
    clearAgentAutomationResourceNotice();
    resetAgentAutomationResourceEditor();
    agentAutomationResourceWorkflowId = '';
    const opener = agentAutomationResourceModalOpener;
    agentAutomationResourceModalOpener = null;
    if (opener?.isConnected) requestAnimationFrame(() => opener.focus());
}

function agentAutomationResourceTypeLabel(type) {
    return ({ webhook: 'Webhook', file: '文件落地', database: '数据变更' })[type] || '未知类型';
}

function agentAutomationCredentialShareSettings(credential) {
    const shared = credential?.scope === 'shared';
    return {
        scope: shared ? 'shared' : 'personal',
        allowedUnits: shared && Array.isArray(credential.allowed_units) ? credential.allowed_units.filter(Boolean) : [],
        allowedUserIds: shared && Array.isArray(credential.allowed_user_ids) ? credential.allowed_user_ids.filter(Boolean) : []
    };
}

function agentAutomationResourceScopeText({ scope, allowedUnits, allowedUserIds }) {
    if (scope !== 'shared') return '仅自己可用';
    if (!allowedUnits.length && !allowedUserIds.length) return '共享给全体成员';
    const targets = [];
    if (allowedUnits.length) targets.push(allowedUnits.join('、'));
    if (allowedUserIds.length) targets.push(`${allowedUserIds.length} 名个人`);
    return `共享给 ${targets.join('、')}`;
}

function agentAutomationResourceDateText(value) {
    return value ? String(value).replace('T', ' ').replace(/\.\d+Z?$/, '') : '尚未触发';
}

async function readAgentAutomationResourceResponse(response, fallbackMessage) {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || fallbackMessage);
    return data;
}

async function loadAgentAutomationResources(options = {}) {
    const requestId = ++agentAutomationResourceLoadSequence;
    const list = document.getElementById('agent-automation-resources-list');
    if (options.showLoading && list) {
        PivotSafeHtml.setHtml(list, '<div class="agent-automation-resources-loading">正在加载自动化资源...</div>');
    }
    const [triggersResult, credentialsResult] = await Promise.allSettled([
        apiFetch(`${API_BASE}/agents/triggers`),
        apiFetch(`${API_BASE}/agents/credentials`)
    ]);
    if (requestId !== agentAutomationResourceLoadSequence) return false;
    const errors = [];
    if (triggersResult.status === 'fulfilled') {
        try {
            const data = await readAgentAutomationResourceResponse(triggersResult.value, '触发器列表加载失败');
            agentWorkflowTriggersCache = Array.isArray(data.data) ? data.data : [];
        } catch (error) {
            errors.push(error);
        }
    } else {
        errors.push(triggersResult.reason);
    }
    if (credentialsResult.status === 'fulfilled') {
        try {
            const data = await readAgentAutomationResourceResponse(credentialsResult.value, '凭据列表加载失败');
            agentWorkflowCredentialsCache = Array.isArray(data.data) ? data.data : [];
        } catch (error) {
            errors.push(error);
        }
    } else {
        errors.push(credentialsResult.reason);
    }
    renderAgentAutomationResourceList();
    window.Pivot?.moduleApi?.('mcp.credentials')?.load?.();
    if (errors.length) throw new Error(errors[0]?.message || '自动化资源加载失败');
    return true;
}

function renderAgentAutomationResourceTabs() {
    const tablist = document.getElementById('agent-automation-resources-tabs');
    const list = document.getElementById('agent-automation-resources-list');
    if (!tablist || !list) return;
    const contextualTriggers = Boolean(agentAutomationResourceWorkflowId);
    const triggerTab = document.getElementById('agent-automation-triggers-tab');
    const credentialsTab = document.getElementById('agent-automation-credentials-tab');

    // 针对特定工作流的自动启动配置，隐藏多余的单项 Tab 栏；全局打开凭据时展示切换
    tablist.classList.toggle('hidden', contextualTriggers);
    triggerTab?.classList.toggle('hidden', false);
    credentialsTab?.classList.toggle('hidden', contextualTriggers);
    if (contextualTriggers) {
        agentAutomationResourceTab = 'triggers';
    } else if (!agentAutomationResourceTab) {
        agentAutomationResourceTab = 'credentials';
    }
    tablist.querySelectorAll('[data-agent-automation-resource-tab]').forEach(button => {
        const active = button.dataset.agentAutomationResourceTab === agentAutomationResourceTab;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
        button.tabIndex = active ? 0 : -1;
    });
    list.setAttribute('aria-labelledby', agentAutomationResourceTab === 'triggers'
        ? 'agent-automation-triggers-tab'
        : 'agent-automation-credentials-tab');
    const create = document.getElementById('agent-automation-resources-new-btn');
    if (create) create.textContent = agentAutomationResourceTab === 'triggers' ? '新建触发器' : '新建安全凭据';
}

function renderAgentAutomationResourceList() {
    const list = document.getElementById('agent-automation-resources-list');
    if (!list || agentAutomationResourceEditorState) return;
    renderAgentAutomationResourceTabs();
    const subtitle = document.getElementById('agent-automation-resources-subtitle');
    if (subtitle) {
        const workflow = agentAutomationResourceWorkflowId && window.Pivot.moduleApi('agent.automation').listWorkflows?.()
            .find(item => String(item.id) === agentAutomationResourceWorkflowId);
        subtitle.textContent = workflow
            ? `为“${workflow.name}”配置事件触发方式。`
            : (agentAutomationResourceTab === 'triggers' ? agentAutomationTriggerSubtitle : agentAutomationCredentialSubtitle);
    }
    if (agentAutomationResourceTab === 'triggers') {
        const visibleTriggers = agentAutomationResourceWorkflowId
            ? agentWorkflowTriggersCache.filter(trigger => String(trigger.workflowId) === String(agentAutomationResourceWorkflowId))
            : agentWorkflowTriggersCache;
        if (!visibleTriggers.length) {
            PivotSafeHtml.setHtml(list, `<div class="agent-automation-resources-empty">
                <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
                <strong>暂无自动启动触发器</strong>
                <span>${agentAutomationResourceWorkflowId ? '当前工作流尚未配置自动启动规则。您可以新建 Webhook 回调、文件落地监听或数据库变更触发器。' : '当前暂无已配置的触发器。您可以新建 Webhook 回调、文件落地监听或数据库变更触发器。'}</span>
            </div>`);
            return;
        }
        PivotSafeHtml.setHtml(list, `<div class="agent-automation-resource-rows">${visibleTriggers.map(trigger => {
            const hasError = Boolean(trigger.lastError);
            const paused = trigger.status === 'paused';
            return `<article class="agent-automation-resource-row">
                <div class="agent-automation-resource-main">
                    <div><strong>${agentEscape(trigger.name || '未命名触发器')}</strong><span>${agentEscape(agentAutomationResourceTypeLabel(trigger.triggerType))} · ${agentEscape(trigger.workflowName || `工作流 #${trigger.workflowId}`)}</span></div>
                    <span class="automation-status ${paused ? 'paused' : 'published'}">${paused ? '已暂停' : '已启用'}</span>
                </div>
                <div class="agent-automation-resource-meta">
                    <span>已触发 ${Number(trigger.triggerCount || 0)} 次</span>
                    <span>最近：${agentEscape(agentAutomationResourceDateText(trigger.lastTriggeredAt))}</span>
                    ${trigger.triggerType === 'webhook' && trigger.tokenHint ? `<span>令牌尾号：${agentEscape(trigger.tokenHint)}</span>` : ''}
                </div>
                ${hasError ? `<p class="agent-automation-resource-error">最近错误：${agentEscape(trigger.lastError)}</p>` : ''}
                <div class="agent-automation-resource-actions">
                    <button type="button" class="btn-secondary" data-agent-automation-resource-action="trigger-edit" data-agent-automation-resource-id="${agentEscapeAttr(trigger.id)}">编辑</button>
                    <button type="button" class="btn-secondary" data-agent-automation-resource-action="trigger-events" data-agent-automation-resource-id="${agentEscapeAttr(trigger.id)}">运行诊断</button>
                    <button type="button" class="btn-secondary" data-agent-automation-resource-action="trigger-toggle" data-agent-automation-resource-id="${agentEscapeAttr(trigger.id)}">${paused ? '启用' : '暂停'}</button>
                    ${trigger.triggerType === 'webhook' ? `<button type="button" class="btn-secondary" data-agent-automation-resource-action="trigger-rotate" data-agent-automation-resource-id="${agentEscapeAttr(trigger.id)}">轮换令牌</button>` : ''}
                    <button type="button" class="btn-danger-outline" data-agent-automation-resource-action="trigger-delete" data-agent-automation-resource-id="${agentEscapeAttr(trigger.id)}">删除</button>
                </div>
            </article>`;
        }).join('')}</div>`);
        return;
    }
    if (!agentWorkflowCredentialsCache.length) {
        PivotSafeHtml.setHtml(list, `<div class="agent-automation-resources-empty">
            <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            <strong>暂无受控凭据</strong>
            <span>创建后可在工作流节点中以引用名使用；凭据内容由系统加密保存，不向浏览器回显明文。</span>
        </div>`);
        return;
    }
    PivotSafeHtml.setHtml(list, `<div class="agent-automation-resource-rows">${agentWorkflowCredentialsCache.map(credential => {
        const ownerActions = credential.is_owner === true;
        const canRevert = ownerActions && credential.has_previous_value;
        const scopeText = ownerActions ? agentAutomationResourceScopeText(agentAutomationCredentialShareSettings(credential))
            : `来自 ${credential.owner_name || '其他成员'} 的共享凭据`;
        return `<article class="agent-automation-resource-row">
            <div class="agent-automation-resource-main">
                <div><strong>${agentEscape(credential.name || '未命名凭据')}</strong><span>引用名：<code>${agentEscape(credential.slug || '-')}</code></span></div>
                <span class="automation-status ${credential.scope === 'shared' ? 'published' : ''}">${credential.scope === 'shared' ? '已共享' : '仅自己'}</span>
            </div>
            <div class="agent-automation-resource-meta">
                <span>${agentEscape(scopeText)}</span>
                <span>版本 ${Number(credential.version || 1)} · 已使用 ${Number(credential.use_count || 0)} 次</span>
                ${credential.last_used_at ? `<span>最近使用：${agentEscape(agentAutomationResourceDateText(credential.last_used_at))}</span>` : ''}
            </div>
            ${credential.description ? `<p class="agent-automation-resource-description">${agentEscape(credential.description)}</p>` : ''}
            <div class="agent-automation-resource-actions">
                ${ownerActions ? `<button type="button" class="btn-secondary" data-agent-automation-resource-action="credential-edit" data-agent-automation-resource-id="${agentEscapeAttr(credential.id)}">编辑</button><button type="button" class="btn-secondary" data-agent-automation-resource-action="credential-rotate" data-agent-automation-resource-id="${agentEscapeAttr(credential.id)}">轮换</button>${canRevert ? `<button type="button" class="btn-secondary" data-agent-automation-resource-action="credential-revert" data-agent-automation-resource-id="${agentEscapeAttr(credential.id)}">撤销轮换</button>` : ''}<button type="button" class="btn-danger-outline" data-agent-automation-resource-action="credential-delete" data-agent-automation-resource-id="${agentEscapeAttr(credential.id)}">删除</button>` : '<span class="agent-automation-resource-readonly">共享凭据仅可使用，只有所有者可以管理。</span>'}
            </div>
        </article>`;
    }).join('')}</div>`);
}

async function renderAgentAutomationTriggerEvents(trigger) {
    const editor = document.getElementById('agent-automation-resources-editor');
    if (!editor || !trigger) return;
    agentAutomationResourceEditorState = { kind: 'trigger-events', id: String(trigger.id) };
    setAgentAutomationResourceEditorVisible(true);
    PivotSafeHtml.setHtml(editor, '<div class="agent-automation-resources-loading">正在加载触发记录...</div>');
    try {
        const response = await apiFetch(`${API_BASE}/agents/triggers/${encodeURIComponent(trigger.id)}/events?limit=50`);
        const data = await readAgentAutomationResourceResponse(response, '触发记录加载失败');
        const events = data.data || [];
        PivotSafeHtml.setHtml(editor, `<section class="agent-automation-resources-editor"><div class="agent-automation-resources-editor-head"><strong>${agentEscape(trigger.name || '触发器')} · 运行诊断</strong><button type="button" class="btn-secondary" data-agent-automation-resource-back>返回列表</button></div><p class="agent-automation-resources-notice">重放会创建新的任务，不会修改原事件或覆盖已完成运行。</p>${events.length ? `<div class="agent-automation-resource-rows">${events.map(item => `<article class="agent-automation-resource-row"><div class="agent-automation-resource-main"><div><strong>${agentEscape(agentAutomationResourceTypeLabel(item.eventType))} · ${agentEscape(item.status || '-')}</strong><span>${agentEscape(agentAutomationResourceDateText(item.createdAt))}${item.runId ? ` · 任务 ${agentEscape(item.runId)}` : ''}</span></div><span class="automation-status ${item.status === 'error' ? 'paused' : 'published'}">${agentEscape(item.status || '-')}</span></div><div class="agent-automation-resource-meta"><span>输入 ${Number(item.inputSummary?.keyCount || 0)} 项</span>${item.watermarkBefore || item.watermarkAfter ? `<span>水位 ${agentEscape(item.watermarkBefore || '-')} → ${agentEscape(item.watermarkAfter || '-')}</span>` : ''}</div>${item.errorMessage ? `<p class="agent-automation-resource-error">${agentEscape(item.errorMessage)}</p>` : ''}<div class="agent-automation-resource-actions">${['dispatched', 'deduplicated'].includes(item.status) ? `<button type="button" class="btn-secondary" data-agent-trigger-event-replay="${agentEscapeAttr(item.id)}">重放为新任务</button>` : ''}</div></article>`).join('')}</div>` : '<div class="agent-automation-resources-empty"><strong>暂无触发记录</strong><span>事件接收、派发、失败和重放会在此保留诊断摘要。</span></div>'}</section>`);
    } catch (error) {
        PivotSafeHtml.setHtml(editor, `<div class="agent-automation-resource-error">${agentEscape(error.message || '触发记录加载失败')}</div>`);
    }
}

async function replayAgentAutomationTriggerEvent(eventId) {
    const response = await apiFetch(`${API_BASE}/agents/triggers/events/${encodeURIComponent(eventId)}/replay`, { method: 'POST' });
    const data = await readAgentAutomationResourceResponse(response, '触发事件重放失败');
    showToast(`已创建重放任务：${data.run?.id || '-'}`, 'success');
    const trigger = agentWorkflowTriggersCache.find(item => String(item.id) === String(agentAutomationResourceEditorState?.id));
    if (trigger) await renderAgentAutomationTriggerEvents(trigger);
}

function clearAgentAutomationResourceNotice() {
    const notice = document.getElementById('agent-automation-resources-notice');
    if (!notice) return;
    notice.replaceChildren();
    notice.classList.add('hidden');
}

function showAgentAutomationWebhookNotice(token, triggerName = '') {
    const notice = document.getElementById('agent-automation-resources-notice');
    if (!notice || !token) return;
    const heading = document.createElement('strong');
    heading.textContent = `${triggerName || 'Webhook 触发器'}已生成新的访问地址`;
    const copy = document.createElement('span');
    copy.textContent = '访问令牌只显示这一次。请立即保存；关闭此窗口后只能重新轮换令牌。';
    const controls = document.createElement('div');
    controls.className = 'agent-automation-resource-secret-controls';
    const field = document.createElement('textarea');
    field.className = 'form-input';
    field.readOnly = true;
    field.rows = 2;
    field.setAttribute('aria-label', 'Webhook 地址，仅本次显示');
    const origin = window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '';
    field.value = `${origin}/hooks/workflow/${token}`;
    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'btn-secondary';
    copyButton.textContent = '复制地址';
    copyButton.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(field.value);
            showToast('Webhook 地址已复制', 'success');
        } catch (_error) {
            field.focus();
            field.select();
            const copied = document.execCommand('copy');
            showToast(copied ? 'Webhook 地址已复制' : '复制失败，请手动复制', copied ? 'success' : 'error');
        }
    });
    controls.append(field, copyButton);
    notice.replaceChildren(heading, copy, controls);
    notice.classList.remove('hidden');
}

function agentAutomationTriggerConfig(type, config = {}) {
    if (type === 'webhook') return {
        inputMapping: config.inputMapping || config.input_mapping || {},
        staticInputs: config.staticInputs || config.static_inputs || {},
        dedupePath: config.dedupePath || config.dedupe_path || '',
        requireSignature: config.requireSignature === true || config.require_signature === true,
        goalTemplate: config.goalTemplate || config.goal_template || ''
    };
    if (type === 'file') return {
        directory: config.directory || '',
        extensions: Array.isArray(config.extensions) ? config.extensions.join(', ') : String(config.extensions || ''),
        inputName: config.inputName || config.input_name || 'filePath',
        goalTemplate: config.goalTemplate || config.goal_template || ''
    };
    return {
        connectionId: config.connectionId || config.connection_id || '',
        query: config.query || '',
        watermarkField: config.watermarkField || config.watermark_field || 'updated_at',
        initialWatermark: config.initialWatermark || config.initial_watermark || '',
        inputName: config.inputName || config.input_name || 'rows',
        goalTemplate: config.goalTemplate || config.goal_template || ''
    };
}

function agentAutomationTriggerConfigFields(type, config) {
    if (type === 'webhook') return `
        <div class="agent-automation-resources-form-grid">
            <label><span>输入映射（JSON）</span><textarea class="form-input" name="inputMappingJson" rows="3" spellcheck="false" placeholder='{"订单号":"data.order.id"}'>${agentEscape(JSON.stringify(config.inputMapping || {}, null, 2))}</textarea><small>键为工作流输入名，值为 Webhook 字段路径；留空传入完整请求体。</small></label>
            <label><span>固定输入（JSON）</span><textarea class="form-input" name="staticInputsJson" rows="3" spellcheck="false" placeholder='{"来源":"ERP"}'>${agentEscape(JSON.stringify(config.staticInputs || {}, null, 2))}</textarea><small>每次触发时自动附加到工作流的固定输入。</small></label>
        </div>
        <div class="agent-automation-resources-form-grid">
            <label><span>去重字段路径</span><input class="form-input" name="dedupePath" type="text" maxlength="120" value="${agentEscapeAttr(config.dedupePath)}" placeholder="例如：data.eventId"></label>
            <label class="agent-automation-checkbox-field"><span>签名校验</span><span><input type="checkbox" name="requireSignature" ${config.requireSignature ? 'checked' : ''}> 要求调用方提供时间戳和 HMAC-SHA256 签名</span></label>
            <label><span>运行目标说明</span><input class="form-input" name="goalTemplate" type="text" maxlength="2000" value="${agentEscapeAttr(config.goalTemplate)}" placeholder="例如：处理来自 ERP 的订单变更"></label>
        </div>`;
    if (type === 'file') return `
        <label><span>监听目录</span><input class="form-input" name="directory" type="text" required maxlength="400" value="${agentEscapeAttr(config.directory)}" placeholder="选择已授权的报告目录"></label>
        <div class="agent-automation-resources-form-grid">
            <label><span>文件扩展名</span><input class="form-input" name="extensions" type="text" maxlength="260" value="${agentEscapeAttr(config.extensions)}" placeholder="csv, xlsx, pdf；留空表示全部"></label>
            <label><span>工作流输入名</span><input class="form-input" name="inputName" type="text" maxlength="80" value="${agentEscapeAttr(config.inputName)}" placeholder="filePath"></label>
        </div>
        <label><span>运行目标说明</span><input class="form-input" name="goalTemplate" type="text" maxlength="2000" value="${agentEscapeAttr(config.goalTemplate)}" placeholder="例如：处理新落地的报告文件"></label>`;
    return `
        <label><span>数据库连接 ID</span><input class="form-input" name="connectionId" type="text" required maxlength="80" value="${agentEscapeAttr(config.connectionId)}" placeholder="填写工具库中已授权的数据库连接 ID"></label>
        <label><span>增量查询 SQL</span><textarea class="form-input" name="query" rows="3" required maxlength="4000" spellcheck="false" placeholder="SELECT * FROM orders WHERE updated_at > '{{watermark}}'">${agentEscape(config.query)}</textarea><small>必须是只读查询，并包含 <code>{{watermark}}</code> 占位符。</small></label>
        <div class="agent-automation-resources-form-grid agent-automation-resources-form-grid--3col">
            <label><span>水位线字段</span><input class="form-input" name="watermarkField" type="text" maxlength="80" value="${agentEscapeAttr(config.watermarkField)}" placeholder="updated_at"></label>
            <label><span>初始水位线</span><input class="form-input" name="initialWatermark" type="text" maxlength="120" value="${agentEscapeAttr(config.initialWatermark)}" placeholder="首次轮询起点"></label>
            <label><span>工作流输入名</span><input class="form-input" name="inputName" type="text" maxlength="80" value="${agentEscapeAttr(config.inputName)}" placeholder="rows"></label>
        </div>
        <label><span>运行目标说明</span><input class="form-input" name="goalTemplate" type="text" maxlength="2000" value="${agentEscapeAttr(config.goalTemplate)}" placeholder="例如：处理订单状态变化"></label>`;
}

function setAgentAutomationResourceEditorVisible(isOpen) {
    const tabs = document.getElementById('agent-automation-resources-tabs');
    const actions = document.getElementById('agent-automation-resources-actions');
    const list = document.getElementById('agent-automation-resources-list');
    const editor = document.getElementById('agent-automation-resources-editor');
    const closeBtn = document.getElementById('agent-automation-resources-close-btn');
    const footer = agentAutomationResourceModal()?.querySelector('.agent-workflow-share-footer');
    tabs?.classList.toggle('hidden', isOpen);
    actions?.classList.toggle('hidden', isOpen);
    list?.classList.toggle('hidden', isOpen);
    editor?.classList.toggle('hidden', !isOpen);
    closeBtn?.classList.toggle('hidden', isOpen && agentAutomationResourceEditorState?.kind !== 'trigger');
    footer?.classList.toggle('hidden', isOpen);
}

function resetAgentAutomationResourceEditor() {
    agentAutomationResourceEditorState?.closeSharing?.(true);
    agentAutomationResourceEditorState = null;
    const editor = document.getElementById('agent-automation-resources-editor');
    if (editor) editor.replaceChildren();
    setAgentAutomationResourceEditorVisible(false);
    renderAgentAutomationResourceList();
}

async function loadAgentAutomationTriggerWorkflows(contextId, selectedId) {
    const endpoint = `${API_BASE}/agents/workflows`;
    let workflows = [];
    if (!contextId) {
        const response = await apiFetch(endpoint, { cache: 'no-store' });
        const { data } = await readAgentAutomationResourceResponse(response, '工作流列表加载失败');
        if (!Array.isArray(data)) throw new Error('工作流列表加载失败');
        workflows = data.filter(workflow => Number(workflow.published_version) > 0);
    }
    // 列表接口有返回数量上限。编辑既有触发器或从工作流进入时，可按 ID 读取对应发布版。
    if (selectedId && !workflows.some(workflow => String(workflow.id) === selectedId)) {
        const response = await apiFetch(`${endpoint}/${encodeURIComponent(selectedId)}/run-context`, { cache: 'no-store' });
        if ([400, 403, 404, 409].includes(response.status)) return workflows;
        const { workflow, version } = await readAgentAutomationResourceResponse(response, '工作流加载失败');
        if (workflow && Number(version) > 0) workflows.unshift({ ...workflow, published_version: version });
    }
    return workflows;
}

function agentAutomationTriggerConfigContent(type, config) {
    return `<strong>${agentEscape(agentAutomationResourceTypeLabel(type))} 配置</strong>${agentAutomationTriggerConfigFields(type, agentAutomationTriggerConfig(type, config))}`;
}

async function openAgentAutomationTriggerEditor(item) {
    const editor = document.getElementById('agent-automation-resources-editor');
    if (!editor) return;
    const contextId = agentAutomationResourceWorkflowId;
    const selectedId = contextId || String(item?.workflowId || '');
    const triggerType = item?.triggerType || 'webhook';
    const state = { kind: 'trigger', id: item ? String(item.id) : '', item, triggerType, configSections: new Map() };
    clearAgentAutomationResourceNotice();
    agentAutomationResourceEditorState = state;
    setAgentAutomationResourceEditorVisible(true);
    const subtitle = document.getElementById('agent-automation-resources-subtitle');
    if (subtitle) subtitle.textContent = agentAutomationTriggerSubtitle;
    PivotSafeHtml.setHtml(editor, `
        <div class="agent-automation-resources-editor-head"><strong>${item ? '编辑触发器' : '新建触发器'}</strong><button type="button" class="btn-secondary" data-agent-automation-resource-back>返回列表</button></div>
        <div class="agent-automation-resources-editor" data-agent-automation-trigger-fields><div class="agent-automation-resources-loading" role="status">正在加载已发布工作流…</div></div>`);
    const fields = editor.querySelector('[data-agent-automation-trigger-fields]');
    const back = editor.querySelector('[data-agent-automation-resource-back]');
    back?.focus();
    let workflows;
    try {
        workflows = await loadAgentAutomationTriggerWorkflows(contextId, selectedId);
    } catch (_error) {
        if (agentAutomationResourceEditorState !== state) return;
        PivotSafeHtml.setHtml(fields, `
            <div class="agent-automation-resource-error" role="alert">无法加载已发布工作流，请重试。</div>
            <div class="agent-automation-resources-actions"><button type="button" class="btn-secondary" data-agent-automation-reload-workflows>重试</button></div>`);
        return;
    }
    if (agentAutomationResourceEditorState !== state) return;
    if (!workflows.length) {
        PivotSafeHtml.setHtml(fields, `
            <div class="agent-automation-resources-empty" role="status">
                <strong>暂无可选的已发布工作流</strong>
                <span>${contextId ? '请检查当前工作流的发布状态和访问权限。' : '请先在自动化中心发布工作流，再创建触发器。'}</span>
                <button type="button" class="btn-secondary" data-agent-automation-reload-workflows>刷新工作流</button>
            </div>`);
        return;
    }
    const hasSelectedWorkflow = workflows.some(workflow => String(workflow.id) === selectedId);
    PivotSafeHtml.setHtml(fields, `
        ${item && !hasSelectedWorkflow ? '<div class="agent-automation-resource-error" role="status">原工作流已无法使用，请选择其他已发布工作流。</div>' : ''}
        <div class="agent-automation-resources-form-grid">
            <label><span>触发器名称</span><input class="form-input" name="triggerName" type="text" required minlength="2" maxlength="80" value="${agentEscapeAttr(item?.name || '')}" placeholder="例如：ERP 订单变更"></label>
            <label><span>已发布工作流</span><select class="form-input" name="workflowId" required ${contextId ? 'disabled' : ''}>${contextId ? '' : '<option value="">请选择已发布工作流</option>'}${workflows.map(workflow => `<option value="${agentEscapeAttr(workflow.id)}" ${String(workflow.id) === selectedId ? 'selected' : ''}>${agentEscape(workflow.name)} · 已发布版本 ${Number(workflow.published_version)}</option>`).join('')}</select></label>
            <label><span>触发方式</span><select class="form-input" name="triggerType" ${item ? 'disabled' : ''}><option value="webhook" ${triggerType === 'webhook' ? 'selected' : ''}>入站 Webhook</option><option value="file" ${triggerType === 'file' ? 'selected' : ''}>文件落地</option><option value="database" ${triggerType === 'database' ? 'selected' : ''}>数据变更</option></select></label>
            <label><span>状态</span><select class="form-input" name="status"><option value="active" ${item?.status !== 'paused' ? 'selected' : ''}>${item ? '启用' : '创建后立即启用'}</option><option value="paused" ${item?.status === 'paused' ? 'selected' : ''}>${item ? '暂停' : '创建后保持暂停'}</option></select></label>
        </div>
        <section class="agent-automation-resources-config">${agentAutomationTriggerConfigContent(triggerType, item?.config)}</section>
        <div class="agent-automation-resources-editor-error" role="alert" hidden></div>
        <div class="agent-automation-resources-editor-footer"><button type="submit" class="btn-primary">${item ? '保存触发器' : '创建触发器'}</button></div>`);
    if (document.activeElement === back) editor.elements.triggerName?.focus();
}

function renderAgentAutomationResourceEditor(kind, item = null) {
    if (kind === 'trigger') return openAgentAutomationTriggerEditor(item);
    const editor = document.getElementById('agent-automation-resources-editor');
    const subtitle = document.getElementById('agent-automation-resources-subtitle');
    if (!editor) return;
    clearAgentAutomationResourceNotice();
    const isRotation = kind === 'credential-rotate';
    agentAutomationResourceEditorState = { kind, id: item?.id ? String(item.id) : '' };
    setAgentAutomationResourceEditorVisible(true);
    if (subtitle) subtitle.textContent = isRotation ? '新值将立即生效，当前值保留 24 小时，期间可撤销本次轮换。' : agentAutomationCredentialSubtitle;
    if (isRotation) {
        PivotSafeHtml.setHtml(editor, `
            <div class="agent-automation-resources-editor-head"><strong>轮换凭据：${agentEscape(item?.name || '')}</strong><button type="button" class="btn-secondary" data-agent-automation-resource-back>返回列表</button></div>
            <label><span>新的凭据内容</span><textarea class="form-input" name="secretValue" rows="3" required maxlength="8192" autocomplete="new-password" placeholder="粘贴新的密钥、Token 或密码"></textarea><small>保存后仅用于运行时注入，系统不会再次显示该内容。</small></label>
            <div class="agent-automation-resources-editor-error" role="alert" hidden></div>
            <div class="agent-automation-resources-editor-footer"><button type="button" class="btn-secondary" data-agent-automation-resource-back>取消</button><button type="submit" class="btn-primary">确认轮换</button></div>`);
        requestAnimationFrame(() => editor.elements.secretValue?.focus());
        return;
    }
    const sharing = agentAutomationCredentialShareSettings(item);
    agentAutomationResourceEditorState.sharing = sharing;
    PivotSafeHtml.setHtml(editor, `
        <div class="agent-automation-resources-editor-head"><strong>${item ? '编辑凭据' : '新建凭据'}</strong><button type="button" class="btn-secondary" data-agent-automation-resource-back>返回列表</button></div>
        <div class="agent-automation-resources-form-grid">
            <label><span>凭据名称</span><input class="form-input" name="credentialName" type="text" required maxlength="80" value="${agentEscapeAttr(item?.name || '')}" placeholder="例如：ERP 生产环境 API"></label>
            <label><span>引用名</span><input class="form-input" name="slug" type="text" required minlength="2" maxlength="64" pattern="[A-Za-z0-9_ -]+" value="${agentEscapeAttr(item?.slug || '')}" placeholder="例如：ERP_API_KEY" autocapitalize="characters"></label>
        </div>
        <label><span>用途说明</span><input class="form-input" name="description" type="text" maxlength="500" value="${agentEscapeAttr(item?.description || '')}" placeholder="说明凭据对应的系统和用途"></label>
        ${!item ? '<label><span>凭据内容</span><textarea class="form-input" name="secretValue" rows="3" required maxlength="8192" autocomplete="new-password" placeholder="粘贴密钥、Token 或密码"></textarea><small>保存后内容会加密存储，页面不会再次显示。</small></label>' : ''}
        <section class="agent-automation-resources-config" aria-label="可用范围">
            <div class="agent-workflow-share-units-head">
                <div><strong>可用范围</strong><span data-agent-automation-share-summary role="status">${agentEscape(agentAutomationResourceScopeText(sharing))}</span></div>
                <div class="agent-workflow-share-target-actions"><button class="btn-secondary" type="button" aria-haspopup="dialog" data-agent-automation-open-share>设置共享</button></div>
            </div>
        </section>
        <div class="agent-automation-resources-editor-error" role="alert" hidden></div>
        <div class="agent-automation-resources-editor-footer"><button type="button" class="btn-secondary" data-agent-automation-resource-back>取消</button><button type="submit" class="btn-primary">${item ? '保存凭据' : '创建凭据'}</button></div>`);
    editor.elements.credentialName?.focus();
}

function setAgentAutomationResourceEditorError(message = '') {
    const error = document.querySelector('#agent-automation-resources-editor .agent-automation-resources-editor-error');
    if (!error) return;
    error.textContent = message;
    error.hidden = !message;
}

function parseAgentAutomationResourceObject(value, label) {
    const text = String(value || '').trim();
    if (!text) return {};
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        return parsed;
    } catch (_error) {
        throw new Error(`${label}必须是 JSON 对象。`);
    }
}

function readAgentAutomationTriggerEditor() {
    const editor = document.getElementById('agent-automation-resources-editor');
    const state = agentAutomationResourceEditorState;
    const type = state?.triggerType || 'webhook';
    const name = String(editor?.elements.triggerName?.value || '').trim();
    const workflowId = String(editor?.elements.workflowId?.value || '').trim();
    const status = editor?.elements.status?.value === 'paused' ? 'paused' : 'active';
    if (!name) throw new Error('请填写触发器名称。');
    if (!workflowId) throw new Error('请选择已发布工作流。');
    let config;
    if (type === 'webhook') {
        config = {
            inputMapping: parseAgentAutomationResourceObject(editor.elements.inputMappingJson?.value, '输入映射'),
            staticInputs: parseAgentAutomationResourceObject(editor.elements.staticInputsJson?.value, '固定输入'),
            dedupePath: String(editor.elements.dedupePath?.value || '').trim(),
            requireSignature: Boolean(editor.elements.requireSignature?.checked),
            goalTemplate: String(editor.elements.goalTemplate?.value || '').trim()
        };
    } else if (type === 'file') {
        config = {
            directory: String(editor.elements.directory?.value || '').trim(),
            extensions: String(editor.elements.extensions?.value || '').split(',').map(value => value.trim()).filter(Boolean),
            inputName: String(editor.elements.inputName?.value || '').trim(),
            goalTemplate: String(editor.elements.goalTemplate?.value || '').trim()
        };
        if (!config.directory) throw new Error('请填写监听目录。');
    } else {
        config = {
            connectionId: String(editor.elements.connectionId?.value || '').trim(),
            query: String(editor.elements.query?.value || '').trim(),
            watermarkField: String(editor.elements.watermarkField?.value || '').trim(),
            initialWatermark: String(editor.elements.initialWatermark?.value || '').trim(),
            inputName: String(editor.elements.inputName?.value || '').trim(),
            goalTemplate: String(editor.elements.goalTemplate?.value || '').trim()
        };
        if (!config.connectionId || !config.query) throw new Error('请填写数据库连接 ID 和增量查询 SQL。');
        if (!config.query.includes('{{watermark}}')) throw new Error('增量查询 SQL 必须包含 {{watermark}} 占位符。');
    }
    return { name, workflowId, status, triggerType: type, config };
}

function readAgentAutomationCredentialEditor(editor, state) {
    const name = String(editor.elements.credentialName?.value || '').trim();
    const slug = String(editor?.elements.slug?.value || '').trim();
    if (!name || !slug) throw new Error('请填写凭据名称和引用名。');
    const secretValue = editor.elements.secretValue?.value || '';
    if (!state.id && !secretValue.trim()) throw new Error('请填写凭据内容。');
    return {
        name,
        slug,
        description: String(editor.elements.description?.value || '').trim(),
        ...(!state.id ? { secretValue } : {}),
        ...state.sharing
    };
}

async function openAgentAutomationCredentialShare(button) {
    const state = agentAutomationResourceEditorState;
    if (state?.kind !== 'credential' || state.closeSharing) return;
    const editor = button.form;
    const owner = window.Pivot.legacy.currentUser;
    const dialog = window.Pivot.moduleApi?.('share.collaborators');
    setAgentAutomationResourceEditorError('');
    try {
        if (!dialog?.open) throw new Error('共享组件尚未就绪，请刷新页面后重试。');
        const targets = await runAgentAutomationResourceAction(state, button, async () => {
            const response = await apiFetch(`${API_BASE}/agents/workflows/share-options`);
            return readAgentAutomationResourceResponse(response, '共享对象加载失败，请重试。');
        });
        if (!targets || state !== agentAutomationResourceEditorState || owner?.id !== window.Pivot.legacy.currentUser?.id) return;
        if (editor.querySelector('button[type="submit"]')?.disabled) return;
        const summary = editor.querySelector('[data-agent-automation-share-summary]');
        state.closeSharing = dialog.open({
            modalId: 'agent-automation-credential-share-modal',
            title: '凭据协作者与共享',
            subtitle: '接收方可在工作流中使用凭据。凭据内容仅供服务端调用。',
            summaryTitle: editor.elements.credentialName?.value.trim() || '新建凭据',
            summaryDesc: '共享范围将在创建或保存凭据时生效。',
            parentModal: agentAutomationResourceModal(),
            returnFocus: button,
            owner,
            users: targets.users,
            units: targets.units,
            roles: [{ value: 'viewer', label: '使用者（在工作流中引用）', shortLabel: '使用者' }],
            sharing: { ...state.sharing, canShareAll: targets.canShareAll === true },
            onSave: settings => {
                state.sharing = settings;
                summary.textContent = agentAutomationResourceScopeText(settings);
            },
            onClose: () => { state.closeSharing = null; }
        });
    } catch (error) {
        if (state === agentAutomationResourceEditorState) {
            setAgentAutomationResourceEditorError(error.message || '共享对象加载失败，请重试。');
        }
    }
}

async function runAgentAutomationResourceAction(key, button, task) {
    if (agentAutomationResourceActionLocks.has(key)) return null;
    agentAutomationResourceActionLocks.add(key);
    if (button) {
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
    }
    try {
        return await task();
    } finally {
        agentAutomationResourceActionLocks.delete(key);
        if (button?.isConnected) {
            button.disabled = false;
            button.removeAttribute('aria-busy');
        }
    }
}

async function confirmAgentAutomationResource(title, message) {
    if (typeof window.Pivot.legacy.showConfirm === 'function') return await window.Pivot.legacy.showConfirm(title, message);
    return window.confirm(message);
}

async function saveAgentAutomationResource(event) {
    event.preventDefault();
    const state = agentAutomationResourceEditorState;
    const editor = document.getElementById('agent-automation-resources-editor');
    const submit = editor?.querySelector('button[type="submit"]');
    if (!state || !editor || !submit || state.closeSharing) return;
    setAgentAutomationResourceEditorError('');
    try {
        await runAgentAutomationResourceAction(`${state.kind}:${state.id || 'new'}`, submit, async () => {
            if (state.kind === 'trigger') {
                const payload = readAgentAutomationTriggerEditor();
                const endpoint = state.id ? `${API_BASE}/agents/triggers/${encodeURIComponent(state.id)}` : `${API_BASE}/agents/triggers`;
                const response = await apiFetch(endpoint, {
                    method: state.id ? 'PUT' : 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await readAgentAutomationResourceResponse(response, state.id ? '触发器保存失败' : '触发器创建失败');
                if (agentAutomationResourceEditorState === state) {
                    resetAgentAutomationResourceEditor();
                    if (data.token) showAgentAutomationWebhookNotice(data.token, data.trigger?.name || payload.name);
                }
                showToast(state.id ? '触发器已保存' : '触发器已创建', 'success');
                try {
                    await loadAgentAutomationResources();
                } catch (_error) {
                    showToast('触发器已保存，列表刷新失败。请重新打开管理抽屉。', 'warning');
                }
                return;
            }
            if (state.kind === 'credential-rotate') {
                const secretValue = String(editor.elements.secretValue?.value || '');
                if (!secretValue.trim()) throw new Error('请填写新的凭据内容。');
                const response = await apiFetch(`${API_BASE}/agents/credentials/${encodeURIComponent(state.id)}/rotate`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ secretValue })
                });
                await readAgentAutomationResourceResponse(response, '凭据轮换失败');
                await loadAgentAutomationResources();
                resetAgentAutomationResourceEditor();
                showToast('凭据已轮换，旧值将在 24 小时后自动失效', 'success');
                return;
            }
            const payload = readAgentAutomationCredentialEditor(editor, state);
            const endpoint = state.id ? `${API_BASE}/agents/credentials/${encodeURIComponent(state.id)}` : `${API_BASE}/agents/credentials`;
            const response = await apiFetch(endpoint, {
                method: state.id ? 'PUT' : 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            await readAgentAutomationResourceResponse(response, state.id ? '凭据保存失败' : '凭据创建失败');
            await loadAgentAutomationResources();
            resetAgentAutomationResourceEditor();
            showToast(state.id ? '凭据已保存' : '凭据已创建，内容已加密保存', 'success');
        });
    } catch (error) {
        if (agentAutomationResourceEditorState === state) {
            setAgentAutomationResourceEditorError(error.message || '保存失败，请稍后重试');
        }
    }
}

async function handleAgentAutomationResourceAction(button) {
    const action = button.dataset.agentAutomationResourceAction;
    const id = button.dataset.agentAutomationResourceId;
    const trigger = agentWorkflowTriggersCache.find(item => String(item.id) === String(id));
    const credential = agentWorkflowCredentialsCache.find(item => String(item.id) === String(id));
    if (action === 'trigger-edit' && trigger) return renderAgentAutomationResourceEditor('trigger', trigger);
    if (action === 'trigger-events' && trigger) return renderAgentAutomationTriggerEvents(trigger);
    if (action === 'credential-edit' && credential) return renderAgentAutomationResourceEditor('credential', credential);
    if (action === 'credential-rotate' && credential) return renderAgentAutomationResourceEditor('credential-rotate', credential);
    if (action === 'trigger-toggle' && trigger) {
        await runAgentAutomationResourceAction(`trigger-toggle:${id}`, button, async () => {
            const response = await apiFetch(`${API_BASE}/agents/triggers/${encodeURIComponent(id)}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: trigger.name,
                    workflowId: trigger.workflowId,
                    status: trigger.status === 'paused' ? 'active' : 'paused',
                    config: trigger.config || {}
                })
            });
            await readAgentAutomationResourceResponse(response, '触发器状态更新失败');
            await loadAgentAutomationResources();
            showToast(trigger.status === 'paused' ? '触发器已启用' : '触发器已暂停', 'success');
        }).catch(error => showToast(error.message || '触发器状态更新失败', 'error'));
        return;
    }
    if (action === 'trigger-rotate' && trigger) {
        const confirmed = await confirmAgentAutomationResource('轮换 Webhook 令牌', `轮换后，当前地址将立即失效。确定为「${trigger.name}」轮换令牌吗？`);
        if (!confirmed) return;
        await runAgentAutomationResourceAction(`trigger-rotate:${id}`, button, async () => {
            const response = await apiFetch(`${API_BASE}/agents/triggers/${encodeURIComponent(id)}/rotate-token`, { method: 'POST' });
            const data = await readAgentAutomationResourceResponse(response, 'Webhook 令牌轮换失败');
            await loadAgentAutomationResources();
            showAgentAutomationWebhookNotice(data.token, data.trigger?.name || trigger.name);
            showToast('Webhook 令牌已轮换', 'success');
        }).catch(error => showToast(error.message || 'Webhook 令牌轮换失败', 'error'));
        return;
    }
    if (action === 'credential-revert' && credential) {
        const confirmed = await confirmAgentAutomationResource('撤销凭据轮换', `确定撤销「${credential.name}」最近一次轮换吗？当前值会恢复为上一版本。`);
        if (!confirmed) return;
        await runAgentAutomationResourceAction(`credential-revert:${id}`, button, async () => {
            const response = await apiFetch(`${API_BASE}/agents/credentials/${encodeURIComponent(id)}/revert`, { method: 'POST' });
            await readAgentAutomationResourceResponse(response, '撤销凭据轮换失败');
            await loadAgentAutomationResources();
            showToast('已撤销最近一次凭据轮换', 'success');
        }).catch(error => showToast(error.message || '撤销凭据轮换失败', 'error'));
        return;
    }
    const isTrigger = action === 'trigger-delete';
    const resource = isTrigger ? trigger : credential;
    if (!resource || action !== 'trigger-delete' && action !== 'credential-delete') return;
    const confirmed = await confirmAgentAutomationResource(isTrigger ? '删除触发器' : '删除凭据', isTrigger
        ? `确定删除「${resource.name}」吗？Webhook 地址会立即失效，历史运行记录不会删除。`
        : `确定删除「${resource.name}」吗？密文会被清空，工作流中的同名引用将无法继续使用。`);
    if (!confirmed) return;
    const endpoint = isTrigger ? `${API_BASE}/agents/triggers/${encodeURIComponent(id)}` : `${API_BASE}/agents/credentials/${encodeURIComponent(id)}`;
    await runAgentAutomationResourceAction(`${isTrigger ? 'trigger' : 'credential'}-delete:${id}`, button, async () => {
        const response = await apiFetch(endpoint, { method: 'DELETE' });
        await readAgentAutomationResourceResponse(response, isTrigger ? '触发器删除失败' : '凭据删除失败');
        await loadAgentAutomationResources();
        showToast(isTrigger ? '触发器已删除' : '凭据已删除，密文已清空', 'success');
    }).catch(error => showToast(error.message || '删除失败', 'error'));
}

function bindAgentAutomationResources() {
    const modal = agentAutomationResourceModal();
    if (!modal || modal.dataset.boundAgentAutomationResources === '1') return;
    modal.dataset.boundAgentAutomationResources = '1';
    const close = (event) => {
        if (event) {
            event.preventDefault();
            event.stopPropagation();
        }
        setAgentAutomationResourcesModalVisible(false);
    };
    document.getElementById('agent-automation-resources-close-btn')?.addEventListener('click', close);
    modal.addEventListener('click', event => {
        if (event.target === modal || event.target.closest('#agent-automation-resources-close-btn') || event.target.closest('[data-agent-automation-resources-close]')) {
            close(event);
        }
    });
    window.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        const currentModal = agentAutomationResourceModal();
        if (!currentModal || currentModal.classList.contains('hidden')) return;
        event.preventDefault();
        close(event);
    });
    document.getElementById('agent-automation-resources-tabs')?.addEventListener('click', event => {
        const tab = event.target.closest('[data-agent-automation-resource-tab]');
        if (!tab || agentAutomationResourceEditorState) return;
        agentAutomationResourceTab = tab.dataset.agentAutomationResourceTab === 'triggers' ? 'triggers' : 'credentials';
        clearAgentAutomationResourceNotice();
        renderAgentAutomationResourceList();
        tab.focus();
    });
    document.getElementById('agent-automation-resources-tabs')?.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const tabs = [...event.currentTarget.querySelectorAll('[data-agent-automation-resource-tab]:not(.hidden)')];
        if (!tabs.length) return;
        const current = tabs.findIndex(tab => tab.dataset.agentAutomationResourceTab === agentAutomationResourceTab);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        tabs[index]?.click();
    });
    document.getElementById('agent-automation-resources-new-btn')?.addEventListener('click', () => {
        renderAgentAutomationResourceEditor(agentAutomationResourceTab === 'triggers' ? 'trigger' : 'credential');
    });
    document.getElementById('agent-automation-resources-list')?.addEventListener('click', event => {
        const button = event.target.closest('[data-agent-automation-resource-action]');
        if (button) handleAgentAutomationResourceAction(button);
    });
    document.getElementById('agent-automation-resources-editor')?.addEventListener('submit', saveAgentAutomationResource);
    document.getElementById('agent-automation-resources-editor')?.addEventListener('click', event => {
        const state = agentAutomationResourceEditorState;
        if (event.target.closest('[data-agent-automation-resource-back]')) {
            resetAgentAutomationResourceEditor();
            if (state?.kind === 'trigger') document.getElementById('agent-automation-resources-new-btn')?.focus();
            return;
        }
        if (state?.kind === 'trigger' && event.target.closest('[data-agent-automation-reload-workflows]')) {
            return openAgentAutomationTriggerEditor(state.item);
        }
        const share = event.target.closest('[data-agent-automation-open-share]');
        if (share) return openAgentAutomationCredentialShare(share);
        const replay = event.target.closest('[data-agent-trigger-event-replay]');
        if (replay) replayAgentAutomationTriggerEvent(replay.dataset.agentTriggerEventReplay).catch(error => showToast(error.message || '触发事件重放失败', 'error'));
    });
    document.getElementById('agent-automation-resources-editor')?.addEventListener('input', () => setAgentAutomationResourceEditorError(''));
    document.getElementById('agent-automation-resources-editor')?.addEventListener('change', event => {
        const state = agentAutomationResourceEditorState;
        if (state?.kind !== 'trigger' || event.target.name !== 'triggerType' || event.target.disabled) return;
        const type = event.target.value;
        if (type === state.triggerType) return;
        const current = event.currentTarget.querySelector('.agent-automation-resources-config');
        state.configSections.set(state.triggerType, current);
        let next = state.configSections.get(type);
        if (!next) {
            next = current.cloneNode(false);
            PivotSafeHtml.setHtml(next, agentAutomationTriggerConfigContent(type));
        }
        current.replaceWith(next);
        state.triggerType = type;
    });
}

async function openAgentAutomationResources(options = {}) {
    try {
        const styleLoader = window.Pivot?.moduleApi?.('workspaces.styleLoader');
        if (typeof styleLoader?.ensureWorkspaceStyles === 'function') {
            styleLoader.ensureWorkspaceStyles(options.workflowId ? 'agent' : 'mcp');
        }
    } catch (_) {}
    bindAgentAutomationResources();
    const modal = agentAutomationResourceModal();
    if (modal && modal.parentElement !== document.body) document.body.appendChild(modal);
    if (modal) modal.style.zIndex = '5600';
    agentAutomationResourceWorkflowId = String(options.workflowId || '');
    const dialog = modal?.querySelector('.agent-automation-resources-modal');
    dialog?.classList.toggle('agent-automation-resources-modal--trigger', Boolean(agentAutomationResourceWorkflowId));
    modal?.classList.toggle('agent-automation-resources-modal-overlay--trigger', Boolean(agentAutomationResourceWorkflowId));
    agentAutomationResourceTab = agentAutomationResourceWorkflowId
        ? 'triggers'
        : (options.tab === 'triggers' ? 'triggers' : 'credentials');
    resetAgentAutomationResourceEditor();
    const title = document.getElementById('agent-automation-resources-title');
    if (title) title.textContent = agentAutomationResourceWorkflowId ? '自动启动' : '安全凭据与自动化资源';
    setAgentAutomationResourcesModalVisible(true);
    try {
        const loaded = await loadAgentAutomationResources({ showLoading: true });
        if (!loaded || !modal || modal.classList.contains('hidden') || agentAutomationResourceEditorState) return;
        if (options.action === 'create') {
            await renderAgentAutomationResourceEditor(agentAutomationResourceTab === 'triggers' ? 'trigger' : 'credential');
        } else if (options.action === 'edit' && options.id) {
            const item = (agentAutomationResourceTab === 'triggers' ? agentWorkflowTriggersCache : agentWorkflowCredentialsCache)
                .find(entry => String(entry.id) === String(options.id));
            if (item) await renderAgentAutomationResourceEditor(agentAutomationResourceTab === 'triggers' ? 'trigger' : 'credential', item);
        } else if (options.action === 'rotate' && options.id) {
            const item = agentWorkflowCredentialsCache.find(entry => String(entry.id) === String(options.id));
            if (item) renderAgentAutomationResourceEditor('credential-rotate', item);
        } else if (options.action === 'revert' && options.id) {
            rollbackAgentWorkflowCredential(options.id);
        } else if (options.action === 'delete' && options.id) {
            deleteAgentWorkflowCredential(options.id);
        }
    } catch (error) {
        showToast(error.message || '自动化资源加载失败', 'error');
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindAgentAutomationResources);
} else {
    bindAgentAutomationResources();
}

window.Pivot.exposeModule('agent.automationResources', {
    open: openAgentAutomationResources,
    refresh: () => loadAgentAutomationResources(),
    listTriggers: () => agentWorkflowTriggersCache.map(item => ({ ...item })),
    listCredentials: () => agentWorkflowCredentialsCache.map(item => ({ ...item }))
});
})();
