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
        const response = await apiFetch(`${API_BASE}/events/streaming/${encodeURIComponent(runId)}`, { cache: 'no-store' });
        if (!response.ok) return;
        const data = await response.json();
        if (request !== agentSnapshotRequest || activeAgentRunId !== runId || !isAgentRunDetailModalOpen()) return;
        if (data.snapshot?.runId === runId) renderAgentStreamingPanel(data.snapshot);
    } catch (_) {}
}
window.Pivot.exposeModule('agent.streamingRecovery', { refreshAgentStreamingSnapshot });

async function refreshAgentVisibleState(payload = {}) {
    if (agentRealtimePollInFlight) return;
    agentRealtimePollInFlight = true;
    try {
        const tasks = [];
        if (Date.now() - agentControlPlaneLastRefreshAt >= 15000) {
            agentControlPlaneLastRefreshAt = Date.now();
            window.Pivot.moduleApi('agent.controlPlaneRecovery')?.schedule?.();
        }
        const agentVisible = isAgentElementVisible('agent-tasks-view')
            || (typeof isAgentRunDetailModalOpen === 'function' && isAgentRunDetailModalOpen());
        const dagVisible = isAgentElementVisible('agent-dag-workbench-modal');
        const configSection = document.getElementById('agent-config-modal')?.dataset.agentConfigSection || '';

        if (agentVisible) {
            if (typeof loadAgentRuns === 'function') tasks.push(loadAgentRuns());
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

        const runId = payload.run?.id || payload.notification?.run_id || '';
        if (activeAgentRunId && typeof isAgentRunDetailModalOpen === 'function' && isAgentRunDetailModalOpen() && (!runId || runId === activeAgentRunId)) {
            try {
                await window.Pivot.legacy.openAgentRun(activeAgentRunId, { silent: true });
                void refreshAgentStreamingSnapshot(activeAgentRunId);
            } catch (e) {}
        }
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
    const intervalMs = agentRealtimeConnected ? 5000 : 2500;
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
        void window.Pivot.legacy.refreshCurrentContextUsage?.(sessionId);
    }
}

window.Pivot.legacy.initAgentRealtime = function() {
    if (agentRealtimeSource || !window.EventSource || !currentUser) return;
    const shared = window.Pivot.moduleApi('chat.tasks');
    if (typeof shared.subscribe === 'function') {
        const unsubscribe = shared.subscribe((type, event) => {
            if (type === 'connected' || type === 'realtime.resync') { agentRealtimeConnected = true; updateAgentAutoRefresh(); window.Pivot.moduleApi('agent.controlPlaneRecovery')?.schedule?.({ immediate: true }); void refreshAgentStreamingSnapshot(activeAgentRunId); }
            else if (type === 'error') { agentRealtimeConnected = false; updateAgentAutoRefresh(); }
            else if (type === 'agent.streaming') handleAgentStreamingEvent(event);
            else if (type === 'chat.session_title') handleChatSessionTitleEvent(event);
            else if (type === 'chat.context_compacted') handleChatContextCompacted(event);
            else if (type === 'agent.run' || type === 'agent.notification' || type === 'agent.channel') handleAgentRealtimeEvent(event);
        }, { channel: true });
        agentRealtimeSource = { close: unsubscribe };
        updateAgentAutoRefresh();
        return;
    }
    agentRealtimeSource = new EventSource(`${API_BASE}/events`, { withCredentials: true });
    agentRealtimeSource.addEventListener('connected', () => {
        agentRealtimeConnected = true;
        updateAgentAutoRefresh();
        window.Pivot.moduleApi('agent.controlPlaneRecovery')?.schedule?.({ immediate: true });
        void refreshAgentStreamingSnapshot(activeAgentRunId);
    });
    // 共享 SSE 控制器不可用时仍需通过自己的连接恢复可见状态。
    agentRealtimeSource.addEventListener('realtime.resync', () => { window.Pivot.moduleApi('agent.controlPlaneRecovery')?.schedule?.({ immediate: true }); void refreshAgentStreamingSnapshot(activeAgentRunId); });
    agentRealtimeSource.addEventListener('agent.run', handleAgentRealtimeEvent);
    agentRealtimeSource.addEventListener('agent.notification', handleAgentRealtimeEvent);
    agentRealtimeSource.addEventListener('agent.channel', handleAgentRealtimeEvent);
    agentRealtimeSource.addEventListener('agent.streaming', handleAgentStreamingEvent);
    agentRealtimeSource.addEventListener('chat.session_title', handleChatSessionTitleEvent);
    agentRealtimeSource.addEventListener('chat.context_compacted', handleChatContextCompacted);
    agentRealtimeSource.onerror = () => {
        agentRealtimeConnected = false;
        updateAgentAutoRefresh();
    };
    updateAgentAutoRefresh();
};

function handleAgentStreamingEvent(event) {
    let payload;
    try { payload = JSON.parse(event.data || '{}'); } catch (e) { return; }
    if (!payload || !payload.runId) return;
    window.Pivot.legacy.handleChatAgentStreamingEvent?.(payload);
    // 跨节点提示不携带模型正文或工具参数，不能覆盖已有流式正文。
    if (payload.metadataOnly === true) { void refreshAgentStreamingSnapshot(payload.runId); return; }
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
    updateAgentAutoRefresh();
};
