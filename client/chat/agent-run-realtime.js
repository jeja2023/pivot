// Agent 运行实时刷新
// 拆自 agent-runs-list.js。
// Agent 自动刷新、实时事件和流式面板。
/* eslint-disable no-undef */
function isAgentUiVisible() {
    const detailOpen = typeof isAgentRunDetailModalOpen === 'function'
        ? isAgentRunDetailModalOpen()
        : isAgentElementVisible('agent-run-detail-modal');
    return Boolean(
        detailOpen
        || isAgentElementVisible('agent-tasks-view')
        || isAgentElementVisible('agent-workbench-modal')
        || isAgentElementVisible('agent-dag-workbench-modal')
        || isAgentElementVisible('automation-assets-view')
        || isAgentElementVisible('automation-editor-view')
    );
}

function isAgentElementVisible(id) {
    const element = document.getElementById(id);
    return Boolean(element && !element.closest('.hidden, [hidden], [aria-hidden="true"]'));
}

let agentRealtimePollInFlight = false;
let agentRefreshTimerIntervalMs = 0;
let agentControlPlaneLastRefreshAt = 0;
let agentSnapshotRequest = 0;

async function refreshAgentStreamingSnapshot(runId) {
    if (!runId || activeAgentRunId !== runId || typeof isAgentRunDetailModalOpen !== 'function' || !isAgentRunDetailModalOpen()) return;
    const request = ++agentSnapshotRequest;
    try {
        const response = await apiFetch(`${API_BASE}/events/streaming/${encodeURIComponent(runId)}`, { cache: 'no-store', backgroundPoll: true });
        if (!response.ok) return;
        const data = await response.json();
        if (request !== agentSnapshotRequest || activeAgentRunId !== runId || !isAgentRunDetailModalOpen()) return;
        if (data.snapshot?.runId === runId) renderAgentStreamingPanel(data.snapshot);
    } catch (_) {}
}
let watchedDetail = null;
function stopDetail() {
    watchedDetail?.controller?.abort();
    watchedDetail = null;
    agentSnapshotRequest++;
}

function watchDetail() {
    stopDetail();
    watchedDetail = { run: currentRunDetailRecord, checkedAt: Date.now(), controller: null };
    updateAgentAutoRefresh();
}

function detailVisible() {
    return isAgentRunDetailModalOpen() || (isAgentElementVisible('agent-tasks-view')
        && document.getElementById('agent-tasks-view').classList.contains('has-active-detail'));
}

async function refreshWatchedDetail(payload) {
    const watch = watchedDetail;
    const id = watch?.run?.id;
    const changedId = payload.run?.id || payload.notification?.run_id;
    if (!id || activeAgentRunId !== id || !detailVisible() || watch.controller || (changedId && changedId !== id)) return;
    const active = isAgentRunActive(watch.run.status);
    // 终态只低频复核可见性；重连、恢复前台及当前任务事件立即核对。
    if (!active && !payload.resync && !changedId && Date.now() - watch.checkedAt < 30000) return;
    if (window.Pivot.moduleApi('agent.detailLoader')?.deferRefresh?.(id)) return;
    const controller = new AbortController();
    watch.controller = controller;
    const current = () => watch === watchedDetail && activeAgentRunId === id && !document.hidden && detailVisible()
        && !controller.signal.aborted && !window.Pivot.moduleApi('agent.detailLoader')?.deferRefresh?.(id);
    try {
        const response = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(id)}?view=progress`,
            { cache: 'no-store', signal: controller.signal, timeoutMs: 12000 });
        const data = await response.json().catch(() => ({}));
        if (!current()) return;
        if ([401, 403, 404].includes(response.status) || data.knowledgeAccess?.current === false) {
            document.getElementById('agent-tasks-view')?.classList.remove('has-active-detail');
            document.querySelectorAll('[data-agent-run-pane]').forEach(pane => pane.replaceChildren());
            document.getElementById('agent-detail-header-actions')?.replaceChildren();
            document.getElementById('agent-context-pane-body')?.replaceChildren();
            closeAgentRunDetailModal({ restoreReturn: false });
            showToast('任务或来源已不可用，请刷新列表。', 'warning');
            return;
        }
        if (!response.ok || data.run?.id !== id) return;
        watch.checkedAt = Date.now();
        const run = data.run;
        const nodes = currentRunDetailData?.dagNodes || [];
        const changed = run.status !== watch.run.status || run.updated_at !== watch.run.updated_at
            || run.modelQueueMessage !== watch.run.modelQueueMessage
            || run.event_seq !== watch.run.event_seq || (data.detailLevel === 'progress' && (
                run.step_count !== (currentRunDetailData?.steps || []).length
                || run.started_nodes !== nodes.filter(node => node.status !== 'pending').length
                || run.finished_nodes !== nodes.filter(node => node.completed_at).length));
        if (changed) {
            await window.Pivot.legacy.openAgentRun(id, { silent: true, workflowPreview: activeAgentWorkflowPreviewRunId === id });
        }
        if (activeAgentRunId === id && !document.hidden && isAgentRunActive(run.status) && (payload.resync || !agentRealtimeConnected)) {
            void refreshAgentStreamingSnapshot(id);
        }
    } catch (_) {
        // 瞬时失败保留已展示记录，下一次可见刷新重试。
    } finally {
        watch.controller = null;
    }
}
window.Pivot.exposeModule('agent.streamingRecovery', { refreshAgentStreamingSnapshot, watchDetail, stopDetail });

document.addEventListener?.('visibilitychange', () => {
    if (document.hidden) {
        watchedDetail?.controller?.abort();
        agentSnapshotRequest++;
    } else if (currentUser && isAgentUiVisible()) {
        updateAgentAutoRefresh();
        scheduleAgentRealtimeRefresh({ resync: true });
    }
});

async function refreshAgentVisibleState(payload = {}) {
    if (document.hidden || !currentUser || !isAgentUiVisible()) return;
    if (agentRealtimePollInFlight) {
        if (payload.resync || payload.run || payload.notification) scheduleAgentRealtimeRefresh({ resync: true });
        return;
    }
    agentRealtimePollInFlight = true;
    try {
        const tasks = [refreshWatchedDetail(payload)];
        if (Date.now() - agentControlPlaneLastRefreshAt >= 15000) {
            agentControlPlaneLastRefreshAt = Date.now();
            window.Pivot.moduleApi('agent.controlPlaneRecovery')?.schedule?.();
        }
        const agentVisible = isAgentElementVisible('agent-tasks-view') && !detailVisible();
        const dagVisible = isAgentElementVisible('agent-dag-workbench-modal');
        const configSection = document.getElementById('agent-config-modal')?.dataset.agentConfigSection || '';

        if (agentVisible) {
            if (typeof loadAgentRuns === 'function') tasks.push(loadAgentRuns(agentRunsPage, { skipAutoOpen: true }));
            if (typeof loadAgentRuntimeStatus === 'function') tasks.push(loadAgentRuntimeStatus());
            if (typeof loadAgentMetrics === 'function') tasks.push(loadAgentMetrics());
            if (typeof loadAgentNotifications === 'function') tasks.push(loadAgentNotifications());
            if (configSection === 'templates' && typeof loadAgentTemplates === 'function') tasks.push(loadAgentTemplates());
            if (configSection === 'results') {
                if (typeof loadAgentArtifacts === 'function') tasks.push(loadAgentArtifacts());
                if (typeof loadAgentTools === 'function') tasks.push(loadAgentTools());
            }
        }
        if (dagVisible) {
            if (typeof loadAgentWorkflows === 'function') tasks.push(loadAgentWorkflows());
            if (typeof loadAgentSchedules === 'function') tasks.push(loadAgentSchedules());
            if (isAgentElementVisible('agent-workflow-schedule-modal') && typeof loadAgentWorkflowSchedules === 'function') tasks.push(loadAgentWorkflowSchedules());
        }
        if (configSection === 'evaluations' && typeof loadAgentEvaluationSuites === 'function') {
            tasks.push(loadAgentEvaluationSuites({ keepDetail: true, silent: true }));
        }
        await Promise.allSettled(tasks);
    } finally {
        agentRealtimePollInFlight = false;
    }
}

function updateAgentAutoRefresh() {
    const modalOpen = isAgentUiVisible();
    if (!currentUser) {
        if (agentRefreshTimer) clearInterval(agentRefreshTimer);
        agentRefreshTimer = null;
        agentRefreshTimerIntervalMs = 0;
        return;
    }
    const intervalMs = agentRealtimeConnected ? 15000 : 2500;
    if (agentRefreshTimer && (!modalOpen || agentRefreshTimerIntervalMs !== intervalMs)) {
        clearInterval(agentRefreshTimer);
        agentRefreshTimer = null;
        agentRefreshTimerIntervalMs = 0;
    }
    // SSE 是低延迟通道，但轮询仍作为兜底，覆盖任务、工作流、计划和评测面板。
    if (!agentRefreshTimer && modalOpen) {
        agentRefreshTimerIntervalMs = intervalMs;
        agentRefreshTimer = setInterval(async () => {
            if (document.hidden || !isAgentUiVisible()) {
                if (!document.hidden) updateAgentAutoRefresh();
                return;
            }
            await refreshAgentVisibleState();
        }, intervalMs);
    }
}

function scheduleAgentRealtimeRefresh(payload = {}) {
    clearTimeout(agentRealtimeRefreshTimer);
    agentRealtimeRefreshTimer = setTimeout(async () => {
        await refreshAgentVisibleState(payload);
    }, 300);
}

function handleChatSessionTitleEvent(event) {
    let payload;
    try { payload = JSON.parse(event.data || '{}'); } catch (_) { return; }
    const targetSessionId = String(payload?.sessionId || '');
    const nextTitle = String(payload?.title || '').trim();
    if (!targetSessionId || !nextTitle) return;
    if (String(window.Pivot?.legacy?.currentSessionId || currentSessionId || '') === targetSessionId) {
        const titleEl = document.getElementById('current-title');
        if (titleEl) titleEl.innerText = nextTitle;
    }
    const item = document.querySelector(`.session-item[data-session-id="${targetSessionId}"]`);
    const itemTitle = item?.querySelector('.session-title-content');
    if (itemTitle) itemTitle.textContent = nextTitle;
}

function handleAgentRealtimeEvent(event) {
    const payload = JSON.parse(event.data || '{}');
    if (payload.type === 'agent.notification' && payload.notification?.status === 'unread') {
        showToast(agentNotificationTitle(payload.notification) || '收到新的智能体通知', 'info');
    }
    if (payload.type === 'agent.notification' || payload.type === 'agent.channel') window.Pivot.moduleApi('agent.controlPlaneRecovery')?.schedule?.({ immediate: true });
    scheduleAgentRealtimeRefresh(payload);
}

function handleChatContextCompacted(event) {
    let payload;
    try { payload = JSON.parse(event.data || '{}'); } catch (_) { return; }
    const sessionId = String(payload?.sessionId || '');
    if (sessionId && sessionId === String(window.Pivot.legacy.currentSessionId || '')) {
        window.Pivot.moduleApi('chat.contextCompaction')?.sync?.(payload.compaction);
        if (!payload.compaction || payload.compaction.status === 'completed') {
            void window.Pivot.legacy.refreshCurrentContextUsage?.(sessionId);
        }
    }
}

function recoverAgentRealtime() {
    agentRealtimeConnected = true;
    updateAgentAutoRefresh();
    window.Pivot.moduleApi('agent.controlPlaneRecovery')?.schedule?.({ immediate: true });
    scheduleAgentRealtimeRefresh({ resync: true });
}

window.Pivot.legacy.initAgentRealtime = function() {
    if (agentRealtimeSource || !window.EventSource || !currentUser) return;
    const shared = window.Pivot.moduleApi('chat.tasks');
    if (typeof shared.subscribe === 'function') {
        const unsubscribe = shared.subscribe((type, event) => {
            if (type === 'connected' || type === 'realtime.resync') recoverAgentRealtime();
            else if (type === 'error') { agentRealtimeConnected = false; updateAgentAutoRefresh(); }
            else if (type === 'agent.streaming') handleAgentStreamingEvent(event);
            else if (type === 'chat.session_title') handleChatSessionTitleEvent(event);
            else if (type === 'agent.run' || type === 'agent.notification' || type === 'agent.channel') handleAgentRealtimeEvent(event);
        }, { channel: true });
        agentRealtimeSource = { close: unsubscribe };
        updateAgentAutoRefresh();
        return;
    }
    agentRealtimeSource = new EventSource(`${API_BASE}/events`, { withCredentials: true });
    agentRealtimeSource.addEventListener('connected', recoverAgentRealtime);
    agentRealtimeSource.addEventListener('realtime.resync', recoverAgentRealtime);
    agentRealtimeSource.addEventListener('agent.run', handleAgentRealtimeEvent);
    agentRealtimeSource.addEventListener('agent.notification', handleAgentRealtimeEvent);
    agentRealtimeSource.addEventListener('agent.channel', handleAgentRealtimeEvent);
    agentRealtimeSource.addEventListener('agent.streaming', handleAgentStreamingEvent);
    agentRealtimeSource.addEventListener('chat.session_title', handleChatSessionTitleEvent);
    agentRealtimeSource.addEventListener('chat.context_compaction', handleChatContextCompacted);
    agentRealtimeSource.addEventListener('chat.context_compacted', handleChatContextCompacted);
    agentRealtimeSource.onerror = () => {
        agentRealtimeConnected = false;
        updateAgentAutoRefresh();
        const closedState = window.EventSource?.CLOSED ?? 2;
        if (agentRealtimeSource && agentRealtimeSource.readyState === closedState) {
            agentRealtimeSource.close();
            agentRealtimeSource = null;
            if (currentUser && typeof window.Pivot.api?.refreshAccessToken === 'function') {
                window.Pivot.api.refreshAccessToken().then(() => {
                    if (currentUser && !agentRealtimeSource) window.Pivot.legacy.initAgentRealtime();
                }).catch(() => {});
            }
        }
    };
    updateAgentAutoRefresh();
};

function handleAgentStreamingEvent(event) {
    let payload;
    try { payload = JSON.parse(event.data || '{}'); } catch (e) { return; }
    if (!payload || !payload.runId) return;
    window.Pivot.legacy.handleChatAgentStreamingEvent?.(payload);
    // 跨节点提示不携带模型正文或工具参数，不能覆盖已有流式正文。
    if (payload.metadataOnly === true) {
        if (!document.hidden && watchedDetail && isAgentRunActive(watchedDetail.run.status)) void refreshAgentStreamingSnapshot(payload.runId);
        return;
    }
    // 取消等待中的旧快照请求，避免覆盖后到的本地实时内容。
    agentSnapshotRequest += 1;
    // 只为当前打开的任务渲染，避免后台任务覆盖前台 UI
    if (activeAgentRunId !== payload.runId) return;
    renderAgentStreamingPanel(payload);
}

function cleanAgentStreamingText(value) {
    return String(value || '')
        .replace(/PIVOT_(WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*?PIVOT_\1_END[ \t]*(?:\r?\n)?/gi, '')
        .replace(/PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*$/gi, '')
        .replace(/^\s*PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_(?:BEGIN|END)\s*$/gim, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function renderAgentStreamingPanel(payload) {
    const container = document.getElementById('agent-run-detail');
    if (!container) return;
    let panel = container.querySelector('.agent-streaming-panel');
    if (!panel) {
        panel = document.createElement('section');
        panel.className = 'agent-streaming-panel';
        container.insertBefore(panel, container.firstChild || null);
    }
    const step = Number(payload.step) || 0;
    const finishReasonLabels = {
        stop: '已完成',
        tool_calls: '正在调用工具',
        length: '达到输出上限',
        content_filter: '内容安全拦截'
    };
    const finish = payload.finishReason
        ? agentEscape(finishReasonLabels[payload.finishReason] || payload.finishReason)
        : '—';
    const completed = Boolean(payload.completed);
    const content = cleanAgentStreamingText(payload.content);
    const controlMessage = String(payload.controlMessage || '').trim();
    const partial = Array.isArray(payload.partialToolCalls) ? payload.partialToolCalls : [];
    const toolHtml = partial.length === 0
        ? '<div class="agent-streaming-empty">尚未发现工具调用增量</div>'
        : partial.map((call, idx) => {
            const name = agentEscape(agentToolTitle(call.name || `工具#${idx + 1}`));
            const argsLen = String(call.argumentsRaw || '').length;
            const preview = agentEscape(String(call.argumentsRaw || '').slice(0, 240));
            return `
                <div class="agent-streaming-tool">
                    <div class="agent-streaming-tool-head"><strong>${name}</strong><span>参数 ${argsLen} 个字符</span></div>
                    <pre class="agent-streaming-tool-args">${preview}${argsLen > 240 ? '…' : ''}</pre>
                </div>
            `;
        }).join('');
    PivotSafeHtml.setHtml(panel, `
        <header class="agent-streaming-head">
            <strong>流式生成（实验）</strong>
            <span>第 ${step} 步 · ${finish}${completed ? ' · 已完成' : ''}</span>
        </header>
        <div class="agent-streaming-body">
            ${controlMessage ? `<div class="agent-streaming-empty">${agentEscape(controlMessage)}</div>` : ''}
            <div class="agent-streaming-content">${agentEscape(content) || '<em>等待首段内容…</em>'}</div>
            <div class="agent-streaming-tools">${toolHtml}</div>
        </div>
    `);
    // 任务终态时延迟收起面板：5s 后淡出，避免长期占据视野
    if (completed && payload.finishReason && payload.finishReason !== 'tool_calls') {
        setTimeout(() => panel?.classList.add('is-fading'), 5000);
    } else {
        panel.classList.remove('is-fading');
    }
}

window.Pivot.legacy.closeAgentRealtime = function() {
    if (agentRealtimeRefreshTimer) clearTimeout(agentRealtimeRefreshTimer);
    agentRealtimeRefreshTimer = null;
    if (agentRefreshTimer) clearInterval(agentRefreshTimer);
    agentRefreshTimer = null;
    agentRefreshTimerIntervalMs = 0;
    agentRealtimeConnected = false;
    if (agentRealtimeSource) {
        agentRealtimeSource.close();
        agentRealtimeSource = null;
    }
    stopDetail();
};
