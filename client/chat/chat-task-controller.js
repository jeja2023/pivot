/* global BroadcastChannel */
// 持久任务进度统一读取、实时触发与退避恢复；模型流不决定业务完成状态。
(function initializeChatTaskController() {
    const entries = new Map();
    const cachedStates = new Map();
    const listeners = new Set();
    const WAITING_POLL_MS = 8000;
    let source = null;
    let realtimeReady = false;
    let realtimeRecovering = false;
    let realtimeRecoveryTimer = null;
    let realtimeRecoveryAttempts = 0;
    let channelSource = null;
    let channelRetryTimer = null;
    let channelFeedAvailable = false;
    const REALTIME_CHANNEL_NAME = 'pivot-realtime-events-v1';
    const LEADER_HEARTBEAT_MS = 2000;
    const LEADER_LEASE_MS = 6500;
    const LEADER_ELECTION_DELAY_MS = 160;
    const tabId = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const REALTIME_EVENT_TYPES = ['agent.event', 'agent.run', 'agent.notification', 'agent.streaming', 'agent.channel', 'chat.session_title', 'chat.context_compaction', 'chat.context_compacted', 'chat.turn_state', 'chat.inbox_changed',
        'presentation.updated', 'presentation.comments', 'presentation.collaborators', 'presentation.access_revoked'];
    let bus = null;
    let tabRole = 'none';
    let leaderId = null;
    let leaderSeenAt = 0;
    let electionTimer = null;
    let heartbeatTimer = null;
    let monitorTimer = null;
    const remoteChannelFollowers = new Map();
    const isSourceClosed = target => Boolean(target && target.readyState === (window.EventSource?.CLOSED ?? 2));
    const recentChannelIds = new Map();
    const channelDeliveryKey = event => {
        try { return String(JSON.parse(event.data || '{}').deliveryId || ''); } catch (_) { return ''; }
    };
    function deliverChannel(type, event, strict = false) {
        const id = channelDeliveryKey(event);
        const now = Date.now();
        if (id && now - (recentChannelIds.get(id) || 0) < 30000) return true;
        let handled = false; let failed = false;
        for (const listener of channelListeners) {
            try { listener(type, event); handled = true; } catch (_) { failed = true; }
        }
        if (handled && !failed && id) {
            recentChannelIds.delete(id);
            recentChannelIds.set(id, now);
            if (recentChannelIds.size > 512) recentChannelIds.delete(recentChannelIds.keys().next().value);
        }
        return strict ? handled && !failed : handled;
    }
    const channelListeners = new Set();
    let sessionEpoch = 0;
    const model = () => window.Pivot.moduleApi('chat.taskState');
    const current = entry => !entry.disposed && entry.epoch === sessionEpoch && String(currentSessionId || '') === entry.state.sessionId;

    function hasPendingDelivery(entry) {
        return entry.state.artifacts.some(artifact => ['pending', 'claimed'].includes(artifact.delivery?.state));
    }

    function hasPendingApplicationJob(entry) {
        return entry.state.applicationJobs?.some(job => ['queued', 'processing'].includes(job.status));
    }

    function needsSource() {
        return listeners.size || [...entries.values()].some(entry => current(entry) && entry.state.connection !== 'forbidden'
            && (!model().isTerminal(entry.state.run.status) || hasPendingDelivery(entry)));
    }

    function clearRealtimeRecovery() {
        if (realtimeRecoveryTimer) clearTimeout(realtimeRecoveryTimer);
        realtimeRecoveryTimer = null;
        realtimeRecoveryAttempts = 0;
    }

    function scheduleRealtimeRecovery(delayOverride = null) {
        if (!currentUser || !needsSource() || tabRole === 'follower' || realtimeRecovering || realtimeRecoveryTimer) return;
        const delay = typeof delayOverride === 'number'
            ? Math.max(0, delayOverride)
            : (realtimeRecoveryAttempts === 0 ? 150 : Math.min(30000, 1500 * Math.pow(2, Math.min(realtimeRecoveryAttempts - 1, 4))));
        realtimeRecoveryTimer = setTimeout(async () => {
            realtimeRecoveryTimer = null;
            if (!currentUser || !needsSource() || tabRole === 'follower') { clearRealtimeRecovery(); return; }
            realtimeRecovering = true;
            realtimeRecoveryAttempts += 1;
            let shouldRetry = false;
            try {
                if (typeof window.Pivot.api?.refreshAccessToken === 'function') {
                    await window.Pivot.api.refreshAccessToken({ proactive: true });
                }
                if (currentUser && needsSource() && tabRole !== 'follower') {
                    if (isSourceClosed(source)) { source?.close(); source = null; }
                    if (isSourceClosed(channelSource)) { channelSource?.close(); channelSource = null; }
                    syncSource({ skipPreRefresh: true });
                    syncChannelSource();
                }
            } catch (error) {
                if (error?.sessionInvalid) clearRealtimeRecovery();
                else shouldRetry = true;
            } finally {
                realtimeRecovering = false;
            }
            if (shouldRetry && currentUser && needsSource() && tabRole !== 'follower') scheduleRealtimeRecovery();
        }, delay);
    }

    function clearBusTimers() {
        if (electionTimer) clearTimeout(electionTimer);
        electionTimer = null;
        const clearInt = window.clearInterval || (typeof clearInterval === 'function' ? clearInterval : null);
        if (heartbeatTimer && clearInt) clearInt(heartbeatTimer);
        heartbeatTimer = null;
        if (monitorTimer && clearInt) clearInt(monitorTimer);
        monitorTimer = null;
    }

    function postBus(kind, extra = {}) {
        if (!bus || !currentUser?.id) return;
        try { bus.postMessage({ userId: String(currentUser.id), from: tabId, kind, ...extra }); } catch (_) {}
    }

    function hasChannelDemand() {
        const now = Date.now();
        for (const [followerId, seenAt] of remoteChannelFollowers) {
            if (now - seenAt > LEADER_LEASE_MS) remoteChannelFollowers.delete(followerId);
        }
        return channelListeners.size > 0 || remoteChannelFollowers.size > 0;
    }

    function closeLocalChannelSource() {
        channelSource?.close();
        channelSource = null;
        if (channelRetryTimer) clearTimeout(channelRetryTimer);
        channelRetryTimer = null;
    }

    function closeLocalStreams() {
        clearRealtimeRecovery();
        source?.close();
        source = null;
        realtimeReady = false;
        closeLocalChannelSource();
    }

    function syncChannelSource() {
        if (tabRole === 'follower') {
            closeLocalChannelSource();
            postBus('follower.channel_demand', { active: channelListeners.size > 0 });
            return;
        }
        if (tabRole !== 'leader') return;
        if (channelFeedAvailable && hasChannelDemand()) {
            if (isSourceClosed(channelSource)) closeLocalChannelSource();
            if (!channelSource && source) openChannelSource();
        } else {
            closeLocalChannelSource();
        }
    }

    function closeSource() {
        const previousRole = tabRole;
        clearBusTimers();
        tabRole = 'none';
        leaderId = null;
        leaderSeenAt = 0;
        remoteChannelFollowers.clear();
        if (previousRole === 'leader') postBus('leader.release');
        else if (previousRole === 'follower') postBus('follower.channel_demand', { active: false });
        closeLocalStreams();
        channelFeedAvailable = false;
    }

    function openChannelSource() {
        if (tabRole !== 'leader' || !channelFeedAvailable || !hasChannelDemand() || channelSource || !currentUser?.id) return;
        const storageKey = `pivot_channel_cursor_${String(currentUser.id)}`;
        let initialCursorPending = true;
        let heldEvents = [];
        let after = '';
        try { const saved = sessionStorage.getItem(storageKey); if (/^\d{1,19}$/.test(saved || '')) after = `?after=${saved}`; } catch (_) {}
        channelSource = new EventSource(`${API_BASE}/events/channels${after}`, { withCredentials: true });
        const saveCursor = event => { if (/^\d{1,19}$/.test(event.lastEventId || '')) try { sessionStorage.setItem(storageKey, event.lastEventId); } catch (_) {} };
        function processChannel(event) {
            if (remoteChannelFollowers.size > 0) {
                postBus('sse.event', { eventType: 'agent.channel', data: event.data, lastEventId: event.lastEventId || '' });
            }
            if (channelListeners.size === 0) {
                if (remoteChannelFollowers.size > 0) saveCursor(event);
                return;
            }
            if (deliverChannel('agent.channel', event, true)) saveCursor(event);
            else {
                channelSource?.close(); channelSource = null;
                if (hasChannelDemand() && !channelRetryTimer) channelRetryTimer = setTimeout(() => { channelRetryTimer = null; openChannelSource(); }, 1000);
            }
        }
        channelSource.addEventListener('channel.connected', event => {
            if (!initialCursorPending) return;
            try { sessionStorage.setItem(storageKey, event.lastEventId); initialCursorPending = false; }
            catch (_) { channelSource?.close(); channelSource = null; return; }
            for (const held of heldEvents) processChannel(held);
            heldEvents = [];
        });
        channelSource.addEventListener('agent.channel', event => {
            if (initialCursorPending) { if (heldEvents.length < 100) heldEvents.push(event); else { channelSource?.close(); channelSource = null; } return; }
            processChannel(event);
        });
        channelSource.onerror = () => {
            if (!isSourceClosed(channelSource)) return;
            channelSource?.close();
            channelSource = null;
            scheduleRealtimeRecovery();
        };
    }

    function dispatchRealtimeEvent(type, event, { fromRelay = false } = {}) {
        if (!fromRelay && tabRole === 'leader') {
            postBus('sse.event', { eventType: type, data: event?.data ?? '{}', lastEventId: event?.lastEventId ?? '' });
        }
        if (type === 'connected') {
            realtimeReady = true;
            clearRealtimeRecovery();
            try {
                channelFeedAvailable = JSON.parse(event?.data || '{}').channelFeed === true;
                syncChannelSource();
            } catch (_) {}
            listeners.forEach(listener => listener('connected', event));
            for (const entry of entries.values()) if (current(entry)) schedule(entry, 50);
            return;
        }
        if (type === 'realtime.resync') {
            listeners.forEach(listener => listener('realtime.resync', event));
            for (const entry of entries.values()) if (current(entry)) schedule(entry, 50);
            return;
        }
        if (type === 'error') {
            realtimeReady = false;
            listeners.forEach(listener => listener('error', event));
            for (const entry of entries.values()) {
                if (!current(entry) || entry.state.connection === 'forbidden' || model().isTerminal(entry.state.run.status)) continue;
                // 实时连接断开时用 HTTP 确认状态，只有状态接口失败才显示连接异常。
                if (!entry.timer && !entry.inFlight) schedule(entry, 2500);
            }
            return;
        }
        if (type === 'agent.channel') deliverChannel(type, event);
        else listeners.forEach(listener => listener(type, event));
        let payload;
        try { payload = JSON.parse(event?.data || '{}'); } catch (_) { return; }
        const runId = String(payload.runId || payload.run?.id || payload.notification?.run_id || '');
        const entry = entries.get(runId);
        if (!entry || !current(entry)) return;
        if (type === 'agent.streaming') return handleStreaming(payload);
        // 持久原始事件可能含模型上下文，仅用标识触发白名单进度读取。
        if (type === 'agent.event' && !/^(?:run\.|tool\.|approval\.|control\.|transaction\.|sandbox\.denied$)/.test(String(payload.eventType || ''))) return;
        if (type === 'agent.event' && Number(payload.eventSeq || 0) <= entry.state.highWater) return;
        schedule(entry, 180);
    }

    function becomeFollower(newLeaderId, ready, channelFeed) {
        clearBusTimers();
        closeLocalStreams();
        remoteChannelFollowers.clear();
        tabRole = 'follower';
        leaderId = newLeaderId;
        leaderSeenAt = Date.now();
        channelFeedAvailable = Boolean(channelFeed);
        const setInt = window.setInterval || (typeof setInterval === 'function' ? setInterval : null);
        if (setInt) {
            monitorTimer = setInt(() => {
                if (tabRole !== 'follower') return;
                if (!currentUser || !needsSource()) { closeSource(); return; }
                if (Date.now() - leaderSeenAt > LEADER_LEASE_MS) {
                    clearBusTimers();
                    tabRole = 'none';
                    leaderId = null;
                    leaderSeenAt = 0;
                    syncSource();
                } else if (channelListeners.size > 0) {
                    postBus('follower.channel_demand', { active: true });
                }
            }, LEADER_HEARTBEAT_MS);
        }
        if (channelListeners.size > 0) postBus('follower.channel_demand', { active: true });
        if (ready && !realtimeReady) {
            realtimeReady = true;
            listeners.forEach(listener => listener('connected', { data: JSON.stringify({ channelFeed: channelFeedAvailable, relayed: true }) }));
        }
    }

    function openLeaderRealtime({ skipPreRefresh = false } = {}) {
        if (!currentUser || !needsSource() || !window.EventSource) return;
        tabRole = 'leader';
        leaderId = tabId;
        leaderSeenAt = Date.now();
        if (bus && !heartbeatTimer) {
            const setInt = window.setInterval || (typeof setInterval === 'function' ? setInterval : null);
            if (setInt) {
                heartbeatTimer = setInt(() => {
                    if (tabRole !== 'leader' || !currentUser || !needsSource()) return;
                    postBus('leader.heartbeat', { ready: realtimeReady, channelFeed: channelFeedAvailable });
                    syncChannelSource();
                }, LEADER_HEARTBEAT_MS);
            }
            postBus('leader.ack', { ready: realtimeReady, channelFeed: channelFeedAvailable });
        }
        if (isSourceClosed(source)) {
            source.close();
            source = null;
        }
        if (source) {
            syncChannelSource();
            return;
        }
        if (!skipPreRefresh && (window.Pivot.api?.isTokenNearExpiry?.() || window.Pivot.api?.isTokenRefreshing?.())) {
            scheduleRealtimeRecovery(0);
            return;
        }
        const realtime = new EventSource(`${API_BASE}/events?channels=1`, { withCredentials: true });
        source = realtime;
        realtime.addEventListener('connected', event => {
            if (source !== realtime) return;
            dispatchRealtimeEvent('connected', event);
            postBus('leader.ack', { ready: true, channelFeed: channelFeedAvailable });
        });
        realtime.addEventListener('realtime.resync', event => {
            if (source !== realtime) return;
            dispatchRealtimeEvent('realtime.resync', event);
        });
        for (const type of REALTIME_EVENT_TYPES) {
            realtime.addEventListener(type, event => {
                if (source !== realtime) return;
                dispatchRealtimeEvent(type, event);
            });
        }
        realtime.onerror = event => {
            if (source !== realtime) return;
            dispatchRealtimeEvent('error', event);
            // 浏览器在 401 等鉴权失败时会永久关闭 EventSource；此时主动走令牌续期并重建连接。
            if (isSourceClosed(realtime)) {
                realtime.close();
                source = null;
                scheduleRealtimeRecovery();
            }
        };
    }

    function handleBusMessage(message) {
        const msg = message?.data;
        if (!msg || !currentUser?.id || msg.userId !== String(currentUser.id) || msg.from === tabId) return;
        if (msg.kind === 'leader.probe') {
            if (tabRole === 'leader') {
                if (msg.wantsChannel) {
                    remoteChannelFollowers.set(msg.from, Date.now());
                    syncChannelSource();
                }
                postBus('leader.ack', { ready: realtimeReady, channelFeed: channelFeedAvailable });
            }
            return;
        }
        if (msg.kind === 'leader.ack' || msg.kind === 'leader.heartbeat') {
            leaderSeenAt = Date.now();
            if (tabRole === 'electing') {
                becomeFollower(msg.from, msg.ready, msg.channelFeed);
            } else if (tabRole === 'leader') {
                // 并发选举冲突时按词典序较小者留任主连接，另一标签自动让出并关闭重复流。
                if (msg.from < tabId) becomeFollower(msg.from, msg.ready, msg.channelFeed);
                else postBus('leader.ack', { ready: realtimeReady, channelFeed: channelFeedAvailable });
            } else if (tabRole === 'follower') {
                leaderId = msg.from;
                channelFeedAvailable = Boolean(msg.channelFeed);
                if (msg.ready && !realtimeReady) {
                    realtimeReady = true;
                    listeners.forEach(listener => listener('connected', { data: JSON.stringify({ channelFeed: channelFeedAvailable, relayed: true }) }));
                }
            } else {
                leaderId = msg.from;
                channelFeedAvailable = Boolean(msg.channelFeed);
            }
            return;
        }
        if (msg.kind === 'leader.release') {
            if (leaderId === msg.from) {
                leaderId = null;
                leaderSeenAt = 0;
                if (tabRole === 'follower' && needsSource()) {
                    clearBusTimers();
                    tabRole = 'none';
                    syncSource();
                }
            }
            return;
        }
        if (msg.kind === 'follower.channel_demand') {
            if (tabRole === 'leader') {
                if (msg.active) remoteChannelFollowers.set(msg.from, Date.now());
                else remoteChannelFollowers.delete(msg.from);
                syncChannelSource();
            }
            return;
        }
        if (msg.kind === 'sse.event') {
            if (tabRole === 'follower' && msg.from === leaderId) {
                leaderSeenAt = Date.now();
                dispatchRealtimeEvent(msg.eventType, { data: msg.data, lastEventId: msg.lastEventId || '' }, { fromRelay: true });
            }
        }
    }

    function ensureBus() {
        if (bus || typeof BroadcastChannel !== 'function') return bus;
        try {
            bus = new BroadcastChannel(REALTIME_CHANNEL_NAME);
            bus.onmessage = handleBusMessage;
        } catch (_) {
            bus = null;
        }
        return bus;
    }

    function syncSource({ skipPreRefresh = false } = {}) {
        if (!currentUser || !needsSource()) return closeSource();
        if (!window.EventSource) return;
        const activeBus = ensureBus();
        if (!activeBus) {
            openLeaderRealtime({ skipPreRefresh });
            return;
        }
        if (tabRole === 'leader') {
            openLeaderRealtime({ skipPreRefresh });
            return;
        }
        if (tabRole === 'follower') {
            if (leaderId && Date.now() - leaderSeenAt <= LEADER_LEASE_MS) {
                syncChannelSource();
                return;
            }
            clearBusTimers();
            tabRole = 'none';
            leaderId = null;
        }
        if (tabRole === 'electing') return;
        if (leaderId && Date.now() - leaderSeenAt <= LEADER_LEASE_MS) {
            becomeFollower(leaderId, realtimeReady, channelFeedAvailable);
            return;
        }
        tabRole = 'electing';
        postBus('leader.probe', { wantsChannel: channelListeners.size > 0 });
        electionTimer = setTimeout(() => {
            electionTimer = null;
            if (tabRole !== 'electing' || !currentUser || !needsSource()) return;
            openLeaderRealtime({ skipPreRefresh });
        }, LEADER_ELECTION_DELAY_MS);
    }

    function schedule(entry, milliseconds) {
        clearTimeout(entry.timer);
        entry.timer = null;
        clearTimeout(entry.approvalTimer);
        entry.approvalTimer = null;
        if (!current(entry) || document.hidden || entry.state.connection === 'forbidden') return;
        entry.timer = setTimeout(() => { void refresh(entry); }, milliseconds);
    }

    function renderAnswer(entry) {
        const { state, element } = entry;
        if (!element?.isConnected) return;
        if (state.connection === 'forbidden') {
            clearUnavailableAnswer(element);
            return;
        }
        if (state.highWater < 0 && entry.historical) return;
        const run = state.run;
        const body = element.querySelector('.text-body');
        const showAnswer = model().isTerminal(run.status) || run.status === 'needs_input';
        const suppressDuplicateError = ['error', 'failed'].includes(run.status) && !String(run.final_answer || '').trim() && Boolean(String(run.error_message || '').trim());
        const answer = showAnswer
            ? (suppressDuplicateError ? ''
                : run.status === 'cancelled' ? run.final_answer || ''
                    : window.Pivot.legacy.chatAgentResultText?.(run) || run.final_answer || '')
            : '';
        const diagramResultFiles = state.artifacts.some(artifact => artifact.rendition?.ready && String(artifact.rendition.format).toLowerCase() === 'svg');
        const collapsePartial = Boolean(answer) && run.status === 'partial';
        const answerKey = `${collapsePartial ? 'partial:' : ''}${answer}`;
        if (body && (entry.renderedAnswer !== answerKey || entry.renderedDiagramFiles !== diagramResultFiles)) {
            window.Pivot.legacy.teardownPivotCharts?.(body);
            const renderedBody = answer ? renderAiMessage(answer, false, [], { diagramResultFiles }) : '';
            const html = collapsePartial
                ? `<details class="chat-task-partial-answer"><summary>查看本轮阶段性说明</summary><div class="chat-task-partial-answer-body">${renderedBody}</div></details>`
                : renderedBody;
            PivotSafeHtml.setHtml(body, html);
            element._rawMessageContent = answer;
            const message = element.closest('.message');
            if (message) message._rawMessageContent = answer;
            entry.renderedAnswer = answerKey;
            entry.renderedDiagramFiles = diagramResultFiles;
            if (answer) window.Pivot.legacy.renderPivotCharts?.(body);
        }
        if (run.messageId) window.Pivot.legacy.setMessageActionId?.(element, run.messageId);
        const footer = element.querySelector('.message-footer');
        if (footer && state.highWater >= 0) {
            let stats = footer.querySelector('.message-stats');
            if (!stats) {
                stats = document.createElement('div');
                stats.className = 'message-stats';
                footer.insertBefore(stats, footer.firstChild);
            }
            window.Pivot.moduleApi('chat.streaming').renderAgentTaskStats?.(stats, {
                modelName: run.model_name, showTime: false,
                inputTokens: run.input_tokens, outputTokens: run.output_tokens, totalTokens: run.total_tokens, status: run.status
            });
            footer.classList.remove('hidden', 'hover-time-only');
        }
    }

    function clearUnavailableAnswer(element) {
        const body = element.querySelector('.text-body');
        if (body) {
            window.Pivot.legacy.teardownPivotCharts?.(body);
            body.replaceChildren();
        }
        element.dataset.chatTaskAccess = 'denied';
        delete element._rawMessageContent;
        const message = element.closest('.message');
        if (message) delete message._rawMessageContent;
        element.querySelectorAll('.chat-answer-evidence, .chat-answer-trace, .message-stats, [data-message-action="copy"], [data-message-action="fork"]').forEach(node => node.remove());
    }

    function forbid(entry) {
        if (!current(entry) || entry.state.connection === 'forbidden') return;
        const artifactIds = entry.state.artifacts.map(artifact => artifact.id);
        entry.controlRevision = (entry.controlRevision || 0) + 1;
        clearTimeout(entry.timer);
        entry.timer = null;
        clearTimeout(entry.approvalTimer);
        entry.approvalTimer = null;
        entry.refreshAgain = false;
        entry.pendingReset = false;
        entry.fetchController?.abort();
        entry.historyController?.abort();
        model().forbid(entry.state);
        entry.renderedHtml = null;
        entry.renderedArtifactsHtml = '';
        entry.renderedAnswer = undefined;
        window.Pivot.moduleApi('chat.messageVirtualizer').forgetTaskContent?.(entry.runId);
        window.Pivot.moduleApi('chat.taskActions').closeRunPreview?.(entry.runId, artifactIds);
        render(entry);
        syncSource();
    }

    function syncApprovalExpiryTimer(entry) {
        clearTimeout(entry.approvalTimer);
        entry.approvalTimer = null;
        if (!current(entry) || entry.state.connection === 'forbidden') return;
        const expiresAt = entry.state.approval?.expiresAt;
        if (!expiresAt) return;
        const remaining = model().timestamp(expiresAt) - Date.now();
        if (remaining > 0 && remaining <= 24 * 60 * 60 * 1000) {
            entry.approvalTimer = setTimeout(() => {
                entry.approvalTimer = null;
                if (current(entry)) render(entry);
            }, remaining + 200);
        }
    }

    function render(entry) {
        if (!current(entry) || (document.hidden && entry.state.connection !== 'forbidden')) return;
        syncApprovalExpiryTimer(entry);
        if (entry.element?.isConnected) {
            const container = document.getElementById('message-container');
            const pinBottom = container && container.scrollHeight - container.scrollTop - container.clientHeight < 80;
            window.Pivot.moduleApi('chat.taskRender').render(entry);
            renderAnswer(entry);
            if (pinBottom && container) container.scrollTop = container.scrollHeight;
        }
    }

    async function refresh(entry, { reset = false } = {}) {
        if (!current(entry) || entry.state.connection === 'forbidden') return;
        if (entry.inFlight) {
            entry.refreshAgain = true;
            entry.pendingReset ||= reset;
            return entry.inFlight;
        }
        clearTimeout(entry.timer);
        entry.timer = null;
        clearTimeout(entry.approvalTimer);
        entry.approvalTimer = null;
        const controlRevision = entry.controlRevision || 0;
        const isFreshRequest = () => current(entry) && entry.state.connection !== 'forbidden' && controlRevision === (entry.controlRevision || 0);
        const fetchController = new AbortController();
        entry.fetchController = fetchController;
        const requestTimeout = setTimeout(() => fetchController.abort(), 15000);
        let nextDelay = null;
        entry.inFlight = (async () => {
            try {
                const params = new URLSearchParams({ limit: '40' });
                if (!reset && entry.state.after !== undefined) params.set('after', String(entry.state.after));
                const response = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(entry.runId)}/chat-feed?${params}`, { signal: fetchController.signal });
                if (!isFreshRequest()) return;
                if ([403, 404].includes(response.status)) {
                    forbid(entry);
                    return;
                }
                if (response.status === 409 && !reset) {
                    entry.state.highWater = -1;
                    entry.state.after = undefined;
                    entry.state.older = null;
                    entry.state.records.clear();
                    entry.state.activeOperations = null;
                    entry.refreshAgain = true;
                    entry.pendingReset = true;
                    return;
                }
                if (!response.ok) throw new Error('任务进度暂时不可用');
                const feed = await response.json();
                if (!isFreshRequest()) return;
                if (feed.knowledgeAccess?.current === false) return forbid(entry);
                if (!model().applyFeed(entry.state, feed)) return;
                entry.failures = 0;
                render(entry);
                if (feed.run.terminal && entry.finishedStatus !== feed.run.status) {
                    entry.finishedStatus = feed.run.status;
                    window.Pivot.legacy.loadSessions?.();
                    window.Pivot.legacy.refreshCurrentContextUsage?.(entry.state.sessionId);
                }
                nextDelay = feed.hasMore ? 60 : feed.pollAfterMs;
                if (hasPendingDelivery(entry)) nextDelay ||= 4000;
                if (hasPendingApplicationJob(entry)) nextDelay ||= 4000;
                if (!realtimeReady && model().isWaiting(entry.state.run.status)) nextDelay ||= WAITING_POLL_MS;
                if (feed.run.terminal && !feed.run.messageId && entry.terminalReadCount++ < 4) nextDelay ||= 1200;
            } catch (_) {
                if (!isFreshRequest()) return;
                entry.state.connection = 'unavailable';
                entry.failures = (entry.failures || 0) + 1;
                render(entry);
                if (!model().isTerminal(entry.state.run.status) || hasPendingApplicationJob(entry) || hasPendingDelivery(entry)) nextDelay = Math.min(1500 * 2 ** Math.min(entry.failures, 5), 30000);
            } finally {
                clearTimeout(requestTimeout);
                if (entry.fetchController === fetchController) entry.fetchController = null;
                entry.inFlight = null;
                if (!current(entry)) return;
                if (entry.refreshAgain) {
                    const pendingReset = entry.pendingReset;
                    entry.refreshAgain = false;
                    entry.pendingReset = false;
                    entry.timer = setTimeout(() => { void refresh(entry, { reset: pendingReset }); }, 50);
                } else if (nextDelay) schedule(entry, nextDelay);
                syncSource();
            }
        })();
        return entry.inFlight;
    }

    function applyControlResult(entry, result, feedback = '') {
        if (!current(entry) || entry.state.connection === 'forbidden' || !result?.run?.id) return false;
        if (result.run.id !== entry.runId) replaceRun(entry, result.run.id);
        entry.controlRevision = (entry.controlRevision || 0) + 1;
        entry.fetchController?.abort();
        clearTimeout(entry.timer);
        entry.timer = null;
        clearTimeout(entry.approvalTimer);
        entry.approvalTimer = null;
        const run = result.run;
        const status = String(run.status || '');
        if (!model().labels[status]) return false;
        entry.state.run = { ...entry.state.run, status, statusText: model().labels[status],
            title: run.title || entry.state.run.title, final_answer: run.final_answer || entry.state.run.final_answer || '',
            error_message: run.error_message ?? '',
            updated_at: run.updated_at || entry.state.run.updated_at,
            completed_at: run.completed_at || null, terminal: model().isTerminal(status), waiting: model().isWaiting(status) };
        if (status !== 'approval_required') entry.state.approval = null;
        entry.state.actionFeedback = feedback;
        render(entry);
        window.Pivot.moduleApi('chat.taskRender')?.syncControlDock?.();
        window.Pivot.moduleApi('chat.generations')?.syncControls?.();
        syncSource();
        return true;
    }

    function attach(element, runId, { sessionId = currentSessionId, status = '', title = '', historical = false, deferFeed = false } = {}) {
        const id = String(runId || '');
        if (!id || !element || String(sessionId || '') !== String(currentSessionId || '')) return null;
        let entry = entries.get(id);
        if (entry && current(entry)) {
            if (entry.element !== element) {
                entry.element = element;
                entry.renderedHtml = null;
                entry.renderedAnswer = undefined;
            }
        } else {
            const state = cachedStates.get(id) || model().create(id, sessionId);
            if (state.connection !== 'forbidden') {
                if (status && state.highWater < 0) state.run.status = status;
                if (title && !state.run.title) state.run.title = title;
            }
            entry = { runId: id, element, state, epoch: sessionEpoch, disposed: false, terminalReadCount: 0, historical };
            entries.set(id, entry);
            cachedStates.set(id, state);
        }
        for (const [key, item] of entries) {
            if (key !== id && model().isTerminal(item.state.run.status) && !item.element?.isConnected) {
                clearTimeout(item.timer);
                item.historyController?.abort();
                item.disposed = true;
                entries.delete(key);
                window.Pivot.moduleApi('chat.taskRender')?.syncApprovalDock?.();
                window.Pivot.moduleApi('chat.taskRender')?.syncControlDock?.();
                window.Pivot.moduleApi('chat.generations')?.syncControls?.();
                window.Pivot.moduleApi('chat.uxComposer')?.syncComposerState?.();
            }
        }
        if (cachedStates.size > 80) {
            for (const key of cachedStates.keys()) {
                if (!entries.has(key)) cachedStates.delete(key);
                if (cachedStates.size <= 80) break;
            }
        }
        element.dataset.chatAgentRunId = id;
        element.dataset.chatAgentTaskManaged = 'true';
        element.querySelector('.chat-agent-controls')?.remove();
        element.querySelector('[data-message-action="regenerate"]')?.remove();
        if (entry.state.highWater >= 0 || entry.state.connection === 'forbidden') render(entry);
        const shouldPoll = !deferFeed || entry.state.highWater >= 0 && !model().isTerminal(entry.state.run.status);
        if (shouldPoll && !entry.inFlight && !entry.timer && (entry.state.highWater < 0 || !model().isTerminal(entry.state.run.status) || hasPendingApplicationJob(entry))) schedule(entry, 0);
        return entry;
    }

    async function loadOlder(entry) {
        const state = entry.state;
        const older = state.older;
        if (!older?.hasMore || !current(entry) || state.connection === 'forbidden' || entry.historyController) return;
        const params = new URLSearchParams({ limit: '40' });
        if (older.before) params.set('before', String(older.before));
        if (older.beforeStep) params.set('beforeStep', String(older.beforeStep));
        const controller = new AbortController();
        entry.historyController = controller;
        const isFresh = () => current(entry) && entry.state === state && state.connection !== 'forbidden' && !controller.signal.aborted;
        try {
            const response = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(entry.runId)}/chat-feed?${params}`, { signal: controller.signal, timeoutMs: 15000 });
            if (!isFresh()) return;
            if ([403, 404].includes(response.status)) return forbid(entry);
            if (!response.ok) throw new Error('读取更早的执行记录失败，请稍后重试。');
            const feed = await response.json();
            if (!isFresh()) return;
            if (feed.knowledgeAccess?.current === false) return forbid(entry);
            if (model().applyFeed(state, feed, { history: true })) render(entry);
        } catch (error) {
            if (isFresh()) throw error;
        } finally {
            if (entry.historyController === controller) entry.historyController = null;
        }
    }

    function replaceRun(entry, nextRunId) {
        entries.delete(entry.runId);
        clearTimeout(entry.timer);
        clearTimeout(entry.approvalTimer);
        entry.approvalTimer = null;
        entry.historyController?.abort();
        const previous = entry.state;
        entry.runId = String(nextRunId);
        entry.state = model().create(entry.runId, previous.sessionId);
        // 隔离上一轮运行的记录键并归零序号，避免子任务复用相同 operationId 且序号较小时被 mergeRecord 静默丢弃。
        entry.state.records = new Map([...previous.records].map(([key, record]) => [
            `previous:${previous.runId}:${key}`,
            { ...record, seq: 0, firstSeq: 0 }
        ]));
        entry.state.expanded = previous.expanded;
        entry.renderedHtml = null;
        entry.renderedArtifactsHtml = '';
        entry.renderedAnswer = undefined;
        entry.finishedStatus = null;
        entry.terminalReadCount = 0;
        entry.element.dataset.chatAgentRunId = entry.runId;
        entries.set(entry.runId, entry);
        cachedStates.set(entry.runId, entry.state);
    }

    function detachAll() {
        sessionEpoch += 1;
        for (const entry of entries.values()) {
            entry.disposed = true;
            clearTimeout(entry.timer);
            clearTimeout(entry.approvalTimer);
            entry.fetchController?.abort();
            entry.historyController?.abort();
        }
        entries.clear();
        cachedStates.clear();
        window.Pivot.moduleApi('chat.taskActions')?.closeResultPreview?.();
        window.Pivot.moduleApi('chat.taskRender')?.clearApprovalDock?.();
        window.Pivot.moduleApi('chat.taskRender')?.clearControlDock?.();
        window.Pivot.moduleApi('chat.generations')?.syncControls?.();
        syncSource();
    }

    function handleStreaming(payload) {
        const entry = entries.get(String(payload?.runId || ''));
        if (entry && current(entry)) model().applyStreaming(entry.state, payload);
    }

    function subscribe(listener, { channel = false } = {}) {
        listeners.add(listener);
        if (channel) channelListeners.add(listener);
        syncSource();
        if (channel) syncChannelSource();
        return () => {
            listeners.delete(listener); channelListeners.delete(listener);
            if (channel) syncChannelSource();
            syncSource();
        };
    }

    // 首次登录前已订阅的收件箱和对话恢复事件也需要建立连接。
    document.addEventListener('pivot:app-shown', syncSource);
    document.addEventListener('pivot:auth-refreshed', () => {
        if (!currentUser || !needsSource() || tabRole === 'follower') return;
        clearRealtimeRecovery();
        if (isSourceClosed(source)) { source.close(); source = null; }
        if (!source) syncSource();
        syncChannelSource();
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && currentUser && needsSource() && tabRole !== 'follower') {
            const needsPreRefresh = Boolean(window.Pivot.api?.isTokenNearExpiry?.() || window.Pivot.api?.isTokenRefreshing?.());
            if (needsPreRefresh) {
                // 休眠或后台切回前台且令牌已临近/超过有效期：先关闭旧连接阻断浏览器原生抢跑重连，完成续期后再建新流。
                closeLocalStreams();
                scheduleRealtimeRecovery(0);
            } else if (!source || isSourceClosed(source)) {
                if (isSourceClosed(source)) { source.close(); source = null; }
                scheduleRealtimeRecovery(0);
            }
        }
        for (const entry of entries.values()) {
            clearTimeout(entry.timer);
            entry.timer = null;
            if (!document.hidden && current(entry)) schedule(entry, 50);
        }
    });
    window.addEventListener('pagehide', closeSource);
    window.addEventListener('beforeunload', closeSource);
    function activeSummary() {
        const api = window.Pivot.moduleApi('chat.taskState');
        if (!api?.isTerminal) return null;
        for (const entry of entries.values()) {
            if (!current(entry)) continue;
            const status = String(entry.state?.run?.status || '');
            if (status && !api.isTerminal(status)) {
                return { status, label: api.summary?.(entry.state) || '任务执行中' };
            }
        }
        return null;
    }

    function activeControlTarget() {
        const api = window.Pivot.moduleApi('chat.taskState');
        if (!api?.isTerminal) return null;
        const list = [...entries.values()].filter(entry => current(entry) && entry.state?.connection !== 'forbidden');
        const active = list.findLast(entry => {
            const status = String(entry.state?.run?.status || '');
            return status && !api.isTerminal(status) && status !== 'awaiting_commit' && status !== 'deleted';
        });
        if (active) return active;
        return list.findLast(entry => {
            const status = String(entry.state?.run?.status || '');
            return ['needs_input', 'awaiting_commit'].includes(status)
                || (!api.isTerminal(status) && entry.state?.connection === 'unavailable');
        }) || null;
    }

    function activeStoppableEntry() {
        const api = window.Pivot.moduleApi('chat.taskState');
        if (!api?.isTerminal) return null;
        const list = [...entries.values()].filter(entry => current(entry) && entry.state?.connection !== 'forbidden');
        return list.findLast(entry => {
            const status = String(entry.state?.run?.status || '');
            return status && !api.isTerminal(status) && status !== 'awaiting_commit' && status !== 'deleted';
        }) || null;
    }

    async function stopActive() {
        const target = activeStoppableEntry();
        if (!target) return false;
        await window.Pivot.moduleApi('chat.taskActions')?.perform?.(target, 'cancel');
        return true;
    }

    window.Pivot.exposeModule('chat.tasks', { attach, refresh, loadOlder, replaceRun, applyControlResult,
        refreshRun(id) { const entry = entries.get(id); if (entry && current(entry)) return refresh(entry); },
        activeSummary, activeControlTarget, activeStoppableEntry, stopActive, renderEntry: render, detachAll, handleStreaming, subscribe });
})();
