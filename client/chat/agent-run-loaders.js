// Agent 运行加载器
// 拆自 agent-runs-list.js。
// Agent 模型、工具加载器和运行列表渲染。
/* eslint-disable no-undef */
let agentRunsLoadSequence = 0;
let agentContextCollectionsCache = [];

async function loadAgentContextCollections() {
    const select = document.getElementById('agent-context-collections');
    if (!select) return [];
    const refresh = document.getElementById('agent-context-collections-refresh');
    if (refresh && refresh.dataset.agentContextPackBound !== '1') {
        refresh.dataset.agentContextPackBound = '1';
        refresh.addEventListener('click', () => loadAgentContextCollections().catch(error => showToast(error.message || '知识库范围加载失败', 'error')));
    }
    const selected = new Set([...select.selectedOptions].map(option => String(option.value)));
    const response = await apiFetch(`${API_BASE}/agents/context-packs/collections`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '知识库范围加载失败');
    agentContextCollectionsCache = Array.isArray(data.data) ? data.data : [];
    PivotSafeHtml.setHtml(select, agentContextCollectionsCache.length
        ? agentContextCollectionsCache.map(collection => {
            const meta = `${Number(collection.readyCount || 0)}/${Number(collection.documentCount || 0)} 篇可用资料${collection.readOnly ? ' · 只读共享' : ''}`;
            return `<option value="${agentEscape(collection.id)}" title="${agentEscape(collection.description || meta)}">${agentEscape(collection.name)} · ${agentEscape(meta)}</option>`;
        }).join('')
        : '<option value="" disabled>暂无可访问的知识库集合</option>');
    [...select.options].forEach(option => { option.selected = selected.has(String(option.value)); });
    return agentContextCollectionsCache;
}

async function loadAgentModels() {
    const loaded = typeof window.Pivot.legacy.loadSelectableModels === 'function'
        ? await window.Pivot.legacy.loadSelectableModels()
        : { models: [], defaultModelId: '' };
    const defaultModelId = loaded.defaultModelId || '';
    const canSelectModel = typeof window.Pivot.legacy.isSelectableModelForCurrentUser === 'function'
        ? window.Pivot.legacy.isSelectableModelForCurrentUser
        : (model => !model?.user_id || String(model.user_id) === String(currentUser?.id));
    const nextModels = (loaded.models || []).filter(model => model.type !== 'embedding' && canSelectModel(model));
    window.Pivot.legacy._cachedAgentModels = nextModels;
    const optionHtml = nextModels
        .map(model => `<option value="${model.id}">${agentEscape(model.name)}${model.user_id ? ' (个人)' : ''}</option>`)
        .join('');
    const mainSelectedId = document.getElementById('model-selector')?.value || '';
    const initialId = (mainSelectedId && nextModels.some(model => String(model.id) === String(mainSelectedId)))
        ? mainSelectedId
        : (defaultModelId && nextModels.some(model => String(model.id) === String(defaultModelId)))
            ? defaultModelId
            : (nextModels[0]?.id || '');

    const select = document.getElementById('agent-model-select');
    if (select) {
        const previousId = select.value;
        PivotSafeHtml.setHtml(select, optionHtml);
        select.value = select.dataset.requireSelection ? '' : nextModels.some(model => String(model.id) === String(previousId)) ? previousId : initialId;
    }
    const list = document.getElementById('agent-model-list');
    if (list) {
        PivotSafeHtml.setHtml(list, nextModels.length ? nextModels.map(model => {
            const meta = [];
            meta.push(model.user_id ? '个人模型' : '全局模型');
            if (model.model_name && model.model_name !== model.name) meta.push(model.model_name);
            if (model.modelEvidence) {
                const passed = ['chinese_qa', 'json_output', 'multi_step_planning'].every(capability => model.modelEvidence.verifiedCapabilities?.includes(capability));
                meta.push(passed ? '规划已验证' : '规划能力待验证');
            }
            const title = typeof describeSelectorModel === 'function' ? describeSelectorModel(model, false) : model.name;
            return `
                <button type="button" role="option" class="agent-model-option" data-agent-model-id="${agentEscape(model.id)}" title="${agentEscape(title)}">
                    <span>
                        <strong>${agentEscape(model.name)}${model.user_id ? ' (个人)' : ''}</strong>
                        <small>${agentEscape(meta.join(' · '))}</small>
                    </span>
                    <span class="agent-model-caps">${agentModelCapabilityMarkup(model)}</span>
                </button>
            `;
        }).join('') : '<div class="agent-model-option is-empty">暂无可用于自主任务的模型</div>');
        list.querySelectorAll('[data-agent-model-id]').forEach(item => {
            item.addEventListener('click', () => selectAgentModel(item.dataset.agentModelId));
        });
    }
    const trigger = document.getElementById('agent-model-trigger');
    if (trigger && trigger.dataset.agentModelBound !== '1') {
        trigger.dataset.agentModelBound = '1';
        trigger.addEventListener('click', (event) => {
            event.stopPropagation();
            setAgentModelListOpen(document.getElementById('agent-model-list')?.classList.contains('hidden'));
        });
        document.addEventListener('click', (event) => {
            if (!event.target.closest('#agent-model-picker')) setAgentModelListOpen(false);
        });
    }
    if (select && select.dataset.agentCapsBound !== '1') {
        select.dataset.agentCapsBound = '1';
        select.addEventListener('change', () => selectAgentModel(select.value, false));
    }
    if (select) selectAgentModel(select.value, false);
}

async function _loadAgentModelsLegacy() {
    const select = document.getElementById('agent-model-select');
    if (!select) return;
    const res = await apiFetch(`${API_BASE}/models/available`);
    if (!res.ok) throw new Error('自主任务模型列表加载失败');
    const canSelectModel = typeof window.Pivot.legacy.isSelectableModelForCurrentUser === 'function'
        ? window.Pivot.legacy.isSelectableModelForCurrentUser
        : (model => !model?.user_id || String(model.user_id) === String(currentUser?.id));
    const nextModels = (await res.json()).filter(model => model.type !== 'embedding' && canSelectModel(model));
    window.Pivot.legacy._cachedAgentModels = nextModels;
    PivotSafeHtml.setHtml(select, nextModels
        .map(model => `<option value="${model.id}">${agentEscape(model.name)}${model.user_id ? ' (个人)' : ''}</option>`)
        .join(''));
    const list = document.getElementById('agent-model-list');
    if (list) {
        PivotSafeHtml.setHtml(list, nextModels.length ? nextModels.map(model => {
            const meta = [];
            meta.push(model.user_id ? '个人模型' : '全局模型');
            if (model.model_name && model.model_name !== model.name) meta.push(model.model_name);
            const title = typeof describeSelectorModel === 'function' ? describeSelectorModel(model, false) : model.name;
            return `
                <button type="button" role="option" class="agent-model-option" data-agent-model-id="${agentEscape(model.id)}" title="${agentEscape(title)}">
                    <span>
                        <strong>${agentEscape(model.name)}${model.user_id ? ' (个人)' : ''}</strong>
                        <small>${agentEscape(meta.join(' · '))}</small>
                    </span>
                    <span class="agent-model-caps">${agentModelCapabilityMarkup(model)}</span>
                </button>
            `;
        }).join('') : '<div class="agent-model-option is-empty">暂无可用于自主任务的模型</div>');
        list.querySelectorAll('[data-agent-model-id]').forEach(item => {
            item.addEventListener('click', () => selectAgentModel(item.dataset.agentModelId));
        });
    }
    const trigger = document.getElementById('agent-model-trigger');
    if (trigger && trigger.dataset.agentModelBound !== '1') {
        trigger.dataset.agentModelBound = '1';
        trigger.addEventListener('click', (event) => {
            event.stopPropagation();
            setAgentModelListOpen(document.getElementById('agent-model-list')?.classList.contains('hidden'));
        });
        document.addEventListener('click', (event) => {
            if (!event.target.closest('#agent-model-picker')) setAgentModelListOpen(false);
        });
    }
    if (select.dataset.agentCapsBound !== '1') {
        select.dataset.agentCapsBound = '1';
        select.addEventListener('change', () => selectAgentModel(select.value, false));
    }
    if (nextModels.length && !select.value) select.value = nextModels[0].id;
    selectAgentModel(select.value || nextModels[0]?.id || '', false);
}

async function loadAgentModelRouters() {
    const select = document.getElementById('agent-model-router');
    if (!select) return;
    const current = select.value || 'fixed';
    try {
        const res = await apiFetch(`${API_BASE}/agents/model-routers`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '模型路由加载失败');
        const strategies = Array.isArray(data.strategies) ? data.strategies : [];
        if (!strategies.length) return;
        PivotSafeHtml.setHtml(select, strategies.map(strategy => `
            <option value="${agentEscape(strategy.code)}" title="${agentEscape(strategy.description || '')}">
                ${agentEscape(strategy.label || strategy.code)}
            </option>
        `).join(''));
        select.value = strategies.some(strategy => String(strategy.code) === String(current)) ? current : 'fixed';
    } catch (e) {
        // 保留 HTML 中的默认策略，避免路由接口异常影响自主任务创建。
    }
}

async function loadAgentTools() {
    const list = document.getElementById('agent-tool-list');
    const res = await apiFetch(`${API_BASE}/agents/tools`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '工具列表加载失败');
    const seenToolKeys = new Set();
    const visibleTools = (data.tools || [])
        .filter(tool => isSuperAdminUser() || !isAdminOnlyAgentTool(tool))
        .filter(tool => {
            const key = String(tool?.name || `${tool?.source || ''}:${tool?.title || ''}:${tool?.description || ''}`);
            if (!key || seenToolKeys.has(key)) return false;
            seenToolKeys.add(key);
            return true;
        });
    agentToolsCache = visibleTools;
    if (dagEditorInstance) {
        window.Pivot.legacy.refreshAgentDagEditor?.();
    } else {
        mountAgentDagEditor();
    }
    if (!list) return;
    PivotSafeHtml.setHtml(list, `
        ${visibleTools.map(tool => {
            const title = agentToolTitle(tool);
            const description = agentToolDescription(tool);
            const ownerLabel = agentToolOwnerLabel(tool);
            const showOwner = agentShouldShowToolOwner(tool);
            const tags = [
                isAdminOnlyAgentTool(tool) ? '管理员' : '',
                tool.source === 'mcp' ? '工具库' : '系统',
                showOwner && ownerLabel ? `所属：${ownerLabel}` : '',
                tool.requiresApproval ? '需审批' : ''
            ].filter(Boolean);
            const tooltip = [
                title,
                description,
                tags.length ? `标签：${tags.join(' / ')}` : ''
            ].filter(Boolean).join('\n');
            return `
            <label class="agent-tool-chip agent-tool-select ${isAdminOnlyAgentTool(tool) ? 'admin-tool' : ''}" title="${agentEscape(tooltip)}">
                <input type="checkbox" data-agent-tool-allow="${agentEscape(tool.name)}" checked>
                <strong>
                    ${agentEscape(title)}
                    ${tags.map(tag => `<em>${agentEscape(tag)}</em>`).join('')}
                </strong>
                <span>${agentEscape(description)}</span>
                ${showOwner && ownerLabel ? `<small class="agent-tool-owner">所属：${agentEscape(ownerLabel)}</small>` : ''}
            </label>
        `;
        }).join('') || '<div class="empty-state">暂无可用能力</div>'}
    `);
}

async function loadAgentRuntimeStatus() {
    const target = document.getElementById('agent-runtime-status');
    if (!target) return;
    const res = await apiFetch(`${API_BASE}/agents/runtime`, { cache: 'no-store', backgroundPoll: true });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        PivotSafeHtml.setHtml(target, '');
        return;
    }
    PivotSafeHtml.setHtml(target, `
        <span>并发 ${Number(data.active || 0)} / ${Number(data.maxConcurrent || 0)}</span>
        <span>队列 ${Number(data.databaseQueued || data.queued || 0)}</span>
        <span>我的排队 ${Number(data.userQueued || 0)}</span>
    `);
}

async function loadAgentMetrics() {
    const target = document.getElementById('agent-metrics');
    if (!target) return;
    const res = await apiFetch(`${API_BASE}/agents/metrics?days=7`, { cache: 'no-store', backgroundPoll: true });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        PivotSafeHtml.setHtml(target, '');
        return;
    }
    const compression = data.contextCompaction || {};
    const compressionText = Number(compression.eventCount || 0) > 0
        ? `节省 ${compression.savingsRate == null ? '暂无数据' : `${Math.round(Number(compression.savingsRate) * 100)}%`} · 硬丢失 ${compression.hardFieldLosses == null ? '暂无数据' : Number(compression.hardFieldLosses)}${Number(compression.unavailableTokenSamples || 0) ? ` · ${Number(compression.unavailableTokenSamples)} 条计数不可用` : ''}`
        : '暂无样本';
    const slo = data.runtimeSlo || {};
    const sloLabel = slo.status === 'passing' ? '通过' : slo.status === 'attention' ? '关注' : '证据不足';
    const sloDetail = Number(slo.total || 0)
        ? `${Number(slo.total)} 样本 · p95 ${Math.round(Number(slo.p95DurationMs || 0) / 1000)} 秒`
        : '暂无样本';
    const sloBlockers = Array.isArray(slo.blockers) && slo.blockers.length ? slo.blockers.join('、') : '满足当前运行 SLO 阈值';
    PivotSafeHtml.setHtml(target, `
        <span>7日任务 ${Number(data.total || 0)}</span>
        <span>成功率 ${Number(data.successRate || 0)}%</span>
        <span>失败 ${Number(data.error || 0)}</span>
        <span title="${agentEscapeAttr(sloBlockers)}">运行 SLO ${agentEscape(sloLabel)} · ${agentEscape(sloDetail)}</span>
        <span>模型用量 ${agentEscape(formatAgentCompactCount(data.totalTokens || 0))}</span>
        <span>上下文压缩 ${agentEscape(compressionText)}</span>
    `);
}

function renderAgentPreflight(data) {
    const target = document.getElementById('agent-preflight-panel');
    if (!target || !data) return;
    const statusText = data.status === 'blocked' ? '阻断' : data.status === 'warning' ? '有风险' : '可运行';
    const summary = data.summary || {};
    const contractSummary = data.contracts?.summary || null;
    const deploymentTip = summary.runMode === 'dag'
        ? '工作流适合发布版本、计划运行和审计复用，可作为企业生产任务入口。'
        : '自主任务适合分析、排查和临时处理；稳定流程建议生成工作流草稿后发布运行。';
    const maxStepsLabel = summary.maxStepsAutomatic ? `自动 ${Number(summary.maxSteps || 0)}` : Number(summary.maxSteps || 0);
    const messages = [...(data.blockers || []), ...(data.warnings || []), ...(data.recommendations || []), deploymentTip].slice(0, 5);
    target.className = `workspace-governance-panel agent-preflight-panel ${agentEscape(data.status || 'ready')}`;
    PivotSafeHtml.setHtml(target, `
        <div class="governance-head">
            <strong>任务预检：${agentEscape(statusText)}</strong>
            <span>评分 ${Number(summary.readinessScore ?? 0)} · 工具 ${Number(summary.toolCount || 0)} · 工具库 ${Number(summary.mcpToolCount || 0)} · 知识分块 ${Number(summary.knowledgeChunks || 0)}</span>
        </div>
        <div class="governance-metrics">
            ${summary.runMode === 'dag' ? '' : `<span><b>${agentEscape(maxStepsLabel)}</b>单段执行轮次</span>`}
            <span><b>${Number(summary.estimatedInputTokens || 0)}</b>预估输入用量</span>
            <span><b>${Number(summary.highRiskToolCount || 0)}</b>高风险工具</span>
            <span><b>${Number(summary.mcpErrorServers || 0)}</b>异常能力</span>
            <span><b>${Number(summary.mcpUncheckedServers || 0)}</b>待刷新能力</span>
            ${contractSummary ? `<span><b>${Number(contractSummary.inputContractCount || 0)}/${Number(contractSummary.nodeCount || 0)}</b>输入契约</span>` : ''}
            ${contractSummary ? `<span><b>${Number(contractSummary.outputContractCount || 0)}/${Number(contractSummary.nodeCount || 0)}</b>输出契约</span>` : ''}
        </div>
        <div class="governance-list">
            ${messages.map(item => `<span>${agentEscape(item)}</span>`).join('') || '<span>预检通过。</span>'}
        </div>
    `);
}

async function preflightAgentPayload(payload) {
    const target = document.getElementById('agent-preflight-panel');
    if (target) {
        target.className = 'workspace-governance-panel agent-preflight-panel';
        PivotSafeHtml.setHtml(target, '<div class="governance-head"><strong>任务预检中...</strong></div>');
    }
    const res = await apiFetch(`${API_BASE}/agents/preflight`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '任务预检失败');
    renderAgentPreflight(data);
    return data;
}

function renderAgentRunsPagination(page = agentRunsPage, total = agentRunsTotal, limit = AGENT_RUNS_PAGE_SIZE) {
    window.Pivot.legacy.renderWorkspacePagination?.('pagination-agentRuns', {
        total,
        page,
        limit,
        onPageChange: targetPage => loadAgentRuns(targetPage).catch(err => showToast(err.message || '任务列表刷新失败', 'error'))
    });
}

async function loadAgentRuns(page = agentRunsPage, options = {}) {
    const list = document.getElementById('agent-runs-list');
    if (!list) return;
    const requestId = ++agentRunsLoadSequence;
    const status = document.getElementById('agent-filter-status')?.value || '';
    const runType = document.getElementById('agent-filter-run-type')?.value || '';
    const query = document.getElementById('agent-filter-query')?.value.trim() || '';
    if (runType !== 'scheduled') {
        agentScheduleFilterId = '';
    }
    agentRunsPage = Math.max(Number(page) || 1, 1);
    const params = new URLSearchParams({
        page: String(agentRunsPage),
        limit: String(AGENT_RUNS_PAGE_SIZE)
    });
    if (status) params.set('status', status);
    if (runType) params.set('runType', runType);
    if (query) params.set('query', query);
    if (agentScheduleFilterId) params.set('scheduleId', agentScheduleFilterId);
    const res = await apiFetch(`${API_BASE}/agents/runs?${params.toString()}`, { cache: 'no-store' });
    const data = await res.json();
    if (requestId !== agentRunsLoadSequence) return false;
    if (!res.ok) throw new Error(data.error || '任务列表加载失败');
    agentRunsCache = data.data || [];
    agentRunsTotal = Number(data.total || agentRunsCache.length || 0);
    agentRunsPage = Number(data.page || agentRunsPage);
    const pageSize = Number(data.limit || AGENT_RUNS_PAGE_SIZE);
    if (agentRunsCache.length === 0 && agentRunsTotal > 0 && agentRunsPage > 1) {
        const lastPage = Math.max(Math.ceil(agentRunsTotal / pageSize), 1);
        return loadAgentRuns(Math.min(agentRunsPage - 1, lastPage), options);
    }
    updateAgentAutoRefresh();
    renderAgentRunsPagination(agentRunsPage, agentRunsTotal, pageSize);
    const displayRuns = agentRunsCache;
    if (agentRunsTotal === 0 && !status && !runType && !query) {
        PivotSafeHtml.setHtml(list, '');
        activeAgentRunId = '';
        window.Pivot.legacy.closeAgentRunDetailModal();
        PivotSafeHtml.setHtml(list, `
            <div class="agent-empty-state agent-empty-hero">
                <strong>还没有任务记录</strong>
                <span>新建自主任务或运行工作流后，这里会统一展示执行状态和结果。</span>
            </div>
        `);
        return;
    }
    if (displayRuns.length === 0) {
        PivotSafeHtml.setHtml(list, '<div class="empty-state agent-empty-state">没有匹配的任务记录。</div>');
        return;
    }
    const hasSelectedRun = activeAgentRunId && displayRuns.some(run => run.id === activeAgentRunId);
    if (!hasSelectedRun && !isAgentRunDetailModalOpen()) activeAgentRunId = '';
    PivotSafeHtml.setHtml(list, `
        <div class="agent-runs-table-wrap">
            <table class="data-table agent-runs-table">
                <thead>
                    <tr>
                        <th class="text-center">序号</th>
                        <th>任务标题</th>
                        <th>任务目标</th>
                        <th>类型</th>
                        <th>模型</th>
                        <th>模式</th>
                        <th>记录</th>
                        <th>工具</th>
                        <th>错误</th>
                        <th>输入用量</th>
                        <th>输出用量</th>
                        <th>总用量</th>
                        <th>创建时间</th>
                        <th>状态</th>
                        <th class="text-center">操作</th>
                    </tr>
                </thead>
                <tbody>
                    ${displayRuns.map((run, index) => {
        const title = run.title && !agentLooksLikeCorruptTitle(run.title) ? run.title : '一次性任务';
        const goalText = String(run.goal || '').trim();
        const draftHint = run.next_run_goal ? ' · 已保存重跑目标' : '';
        const mode = agentRunModeLabel(run.run_mode);
        const isScheduled = Boolean(run.schedule_id);
        const runTypeLabel = isScheduled ? '计划执行' : (run.run_mode === 'dag' ? '工作流任务' : '一次性任务');
        const runTypeClass = isScheduled ? 'scheduled' : (run.run_mode === 'dag' ? 'workflow' : 'free');
        const tokenTotal = Number(run.total_tokens || 0);
        const inputTokens = Number(run.input_tokens || 0);
        const outputTokens = Number(run.output_tokens || 0);
        const stepCount = Number(run.step_count || 0);
        const toolCount = Number(run.tool_count || 0);
        const errorCount = Number(run.error_count || 0);
        const canDelete = !isAgentRunActive(run.status);
        const taskTooltip = buildAgentRunTaskTooltip(run, title, mode, { stepCount, toolCount, errorCount });
        const goalTooltip = `${goalText || '-'}${draftHint}`;
        const modelLabel = run.model_name || (run.run_mode === 'dag' ? '工作流编排' : '-');
        return `
            <tr class="${run.id === activeAgentRunId ? 'active' : ''}" data-agent-run-id="${agentEscape(run.id)}">
                <td class="text-center">${(agentRunsPage - 1) * pageSize + index + 1}</td>
                <td class="agent-runs-title-cell">
                    <strong tabindex="0" aria-label="${agentEscapeAttr(taskTooltip)}" data-agent-run-title-full="${agentEscapeAttr(taskTooltip)}">${agentEscape(title)}</strong>
                </td>
                <td class="agent-runs-goal-cell">
                    <span class="agent-runs-goal-text" tabindex="0" aria-label="${agentEscapeAttr(goalTooltip)}" data-agent-run-title-full="${agentEscapeAttr(goalTooltip)}">${agentEscape(goalText || '-')}${draftHint}</span>
                </td>
                <td><span class="agent-run-type ${runTypeClass}">${agentEscape(runTypeLabel)}</span></td>
                <td>
                    <strong class="agent-runs-compact" title="${agentEscape(modelLabel)}">${agentEscape(modelLabel)}</strong>
                </td>
                <td>${agentEscape(mode)}</td>
                <td>${stepCount || '-'}</td>
                <td>${toolCount}</td>
                <td>${errorCount}</td>
                <td>${inputTokens ? agentEscape(formatAgentCompactCount(inputTokens)) : '-'}</td>
                <td>${outputTokens ? agentEscape(formatAgentCompactCount(outputTokens)) : '-'}</td>
                <td>${tokenTotal ? agentEscape(formatAgentCompactCount(tokenTotal)) : '-'}</td>
                <td>${agentEscape(formatDateToCN(run.created_at))}</td>
                <td>
                    <span class="agent-run-status ${agentEscape(run.status)}">${agentEscape(run.recovery?.label || agentStatusLabel(run.status))}</span>
                </td>
                <td class="text-center">
                    <div class="agent-run-table-actions">
                        <button class="btn-secondary agent-run-detail-btn" type="button" data-agent-run-detail="${agentEscape(run.id)}">详情</button>
                        <button class="btn-secondary agent-run-edit-btn" type="button" data-agent-run-edit="${agentEscape(run.id)}">编辑</button>
                        ${canDelete ? `<button class="btn-danger-outline agent-run-delete-btn" type="button" data-agent-run-delete="${agentEscape(run.id)}">删除</button>` : ''}
                    </div>
                </td>
            </tr>
    `;
    }).join('')}
                </tbody>
            </table>
        </div>
    `);
    list.querySelectorAll('tbody tr[data-agent-run-id]').forEach(row => {
        row.addEventListener('click', event => {
            if (event.target.closest('button, a, input, select, textarea')) return;
            window.Pivot.legacy.openAgentRun(row.dataset.agentRunId);
        });
    });
    list.querySelectorAll('[data-agent-run-detail]').forEach(btn => {
        btn.addEventListener('click', () => window.Pivot.legacy.openAgentRun(btn.dataset.agentRunDetail));
    });
    list.querySelectorAll('[data-agent-run-delete]').forEach(btn => {
        btn.addEventListener('click', () => window.Pivot.legacy.deleteAgentRun(btn.dataset.agentRunDelete));
    });
    bindAgentRunTitleTooltip(list);

    if (!options.skipAutoOpen && hasSelectedRun && activeAgentRunId && document.getElementById('agent-tasks-detail-container')) {
        window.Pivot.legacy.openAgentRun(activeAgentRunId, { silent: true });
    } else if (!hasSelectedRun) {
        document.getElementById('agent-tasks-view')?.classList.remove('has-active-detail');
    }
}
