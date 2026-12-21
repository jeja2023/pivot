// 普通回复按账号和会话持有请求与消息节点；切换视图只重新挂载，不取消生成。
(function () {
    'use strict';
    const entries = new Set();
    const owner = () => String(window.Pivot.legacy.currentUser?.id || 'current-page');
    const session = () => String(window.Pivot.legacy.currentSessionId || '');
    const owned = entry => Boolean(entry && !entry.discarded && entry.userId === owner());
    const active = id => [...entries].reverse().find(entry => owned(entry) && !entry.finished && entry.sessionId === String(id));
    const forRequest = (id, requestId) => [...entries].find(entry => owned(entry) && entry.sessionId === String(id) && entry.requestId === requestId);

    function syncControls() {
        for (const entry of entries) if (!owned(entry)) discard(entry);
        const entry = active(session());
        const stoppableTask = !entry ? window.Pivot.moduleApi('chat.tasks')?.activeStoppableEntry?.() : null;
        const showStop = Boolean(entry || stoppableTask);
        document.getElementById('send-btn')?.classList.toggle('hidden', showStop);
        const stop = document.getElementById('stop-btn');
        if (stop) {
            stop.classList.toggle('hidden', !showStop);
            stop.title = entry
                ? (entry.phase !== 'generating' ? '取消发送' : '停止生成')
                : stoppableTask ? '停止任务' : '停止生成';
            stop.setAttribute?.('aria-label', stop.title);
        }
        window.Pivot.moduleApi('chat.taskSuggestion').setSendBusy?.(Boolean(entry));
        window.Pivot.moduleApi('chat.execution').syncController?.();
        if (typeof window.CustomEvent === 'function' && typeof document?.dispatchEvent === 'function') {
            document.dispatchEvent(new window.CustomEvent('pivot:chat-generation-state', {
                detail: { busy: Boolean(entry), sessionId: session() }
            }));
        }
    }

    function discard(entry) {
        entry.discarded = true;
        entry.controller?.abort();
        entries.delete(entry);
    }

    function forget(entry, removeUser = false, retainAssistant = false) {
        entries.delete(entry);
        if (!retainAssistant) entry.assistant?.closest('.message')?.remove();
        if (removeUser) entry.user?.closest('.message')?.remove();
    }

    function createAbortController() {
        if (typeof window !== 'undefined' && typeof window.AbortController === 'function') return new window.AbortController();
        if (typeof AbortController === 'function') return new AbortController();
        return null;
    }
    function stopEntry(entry) {
        if (entry.remoteStop && entry.requestId) {
            void window.Pivot.moduleApi('chat.continuity')?.stopTurn?.(entry.sessionId, entry.requestId);
        }
        entry.controller?.abort();
    }

    async function run(operation) {
        for (const entry of entries) if (!owned(entry)) discard(entry);
        const prior = active(session());
        const entry = { userId: owner(), sessionId: session(), phase: 'preparing', finished: false, superseded: false, stopped: false, controller: createAbortController() };
        if (prior) {
            prior.superseded = true;
            if (prior.controller) prior.controller.pivotSupersededBySend = true;
            stopEntry(prior);
        }
        entries.add(entry);
        syncControls();
        entry.task = (async () => {
            if (prior?.task) { try { await prior.task; } catch (_) {} }
            if (!owned(entry) || entry.superseded || entry.stopped) return;
            return await operation(entry);
        })();
        try { return await entry.task; }
        finally {
            entry.finished = true;
            if (!entry.assistant || entry.controller?.pivotAgentRunId || entry.ephemeralVoice || !owned(entry)) entries.delete(entry);
            const completed = [...entries].filter(item => item.finished && !item.consentMessageId);
            for (const old of completed.slice(0, Math.max(0, completed.length - 20))) entries.delete(old);
            if (!entry.discarded) syncControls();
            if (entry.needsReconciliation && owned(entry)) window.Pivot.moduleApi('chat.continuity')?.recheckTurn?.(entry.sessionId);
        }
    }

    function bind(entry, options) {
        if (!entry) return;
        Object.assign(entry, options);
        if (!owned(entry) || entry.superseded || entry.stopped) entry.controller?.abort();
        syncControls();
    }

    function restore(sessionId, records = []) {
        if (String(sessionId) !== session()) return;
        const container = document.getElementById('message-container');
        if (!container) return;
        const ids = new Set(records.map(record => String(record.id)));
        const latestId = Math.max(0, ...records.map(record => Number(record.id) || 0));
        let prepared = false;
        for (const entry of entries) {
            if (!owned(entry) || entry.sessionId !== String(sessionId) || !entry.assistant || entry.ephemeralVoice || entry.controller?.pivotAgentRunId) continue;
            const assistantId = String(entry.confirmedAssistantId || entry.assistant.dataset.messageId || '');
            const sourceId = String(entry.user?.dataset.messageId || entry.userMessageId || '');
            const sourceIndex = sourceId ? records.findIndex(record => record.role === 'user' && String(record.id) === sourceId) : -1;
            const following = sourceIndex < 0 || entry.regenerate ? [] : records.slice(sourceIndex + 1);
            const nextUser = following.findIndex(record => record.role === 'user');
            // 保存通知与历史请求可乱序；原用户消息之后已有助手记录时，优先保留服务端正文。
            const persisted = following.slice(0, nextUser < 0 ? following.length : nextUser).some(record => record.role === 'assistant');
            if (persisted && !entry.consentMessageId) { if (entry.finished) entries.delete(entry); continue; }
            if (entry.finished && assistantId && (ids.has(assistantId) || latestId >= Number(assistantId))) { entries.delete(entry); continue; }
            if (!prepared) { window.Pivot.moduleApi('chat.messageVirtualizer').prepareForLiveAppend?.(); prepared = true; }
            for (const content of [entry.user, entry.assistant].filter(Boolean)) {
                const message = content.closest('.message');
                if (!message) continue;
                const id = content.dataset.messageId || message.dataset.messageId;
                if (id) {
                    for (const duplicate of container.querySelectorAll('.message')) {
                        if (duplicate !== message && String(duplicate.dataset.messageId || '') === id) duplicate.remove();
                    }
                } else if (content === entry.user && entry.userText) {
                    // message_saved(user) 尚未到达前按末尾用户消息文本兜底去重，防止双份用户气泡。
                    const userNodes = container.querySelectorAll('.message.user');
                    const tailUser = userNodes[userNodes.length - 1];
                    if (tailUser && tailUser !== message && (tailUser.querySelector('.text-body')?.textContent || '').trim() === entry.userText.trim()) {
                        continue;
                    }
                }
                container.appendChild(message);
            }
            entry.restore?.();
        }
        syncControls();
    }

    function discardSession(id) {
        for (const entry of entries) if (entry.sessionId === String(id)) discard(entry);
        window.Pivot.moduleApi('chat.uxComposer')?.discardQueue?.(id);
        void window.Pivot.moduleApi('chat.sendRecovery')?.remove?.({ ownerId: owner(), sessionId: String(id) });
        syncControls();
    }

    function reconcile(id, turn) {
        const entry = forRequest(id, turn.request_key);
        if (!entry?.finished || !entry.needsReconciliation) return false;
        if (turn.user_message_id) {
            entry.userMessageId = turn.user_message_id;
            window.Pivot.moduleApi('chat.sendState')?.acknowledge?.(entry);
        }
        if (!turn.assistant_message_id) return false;
        entry.confirmedAssistantId = turn.assistant_message_id;
        entry.needsReconciliation = false;
        return true;
    }

    function finishConsent(id, messageId) {
        for (const entry of entries) {
            if (owned(entry) && entry.sessionId === id && entry.consentMessageId === messageId) forget(entry);
        }
    }
    function clear() { for (const entry of entries) discard(entry); syncControls(); }
    // 页面即将销毁时不要发出空闲通知，避免把待发队列误当成可提交的请求。
    window.addEventListener('pagehide', () => { for (const entry of entries) discard(entry); });
    window.addEventListener('pageshow', event => { if (event.persisted) syncControls(); });
    window.Pivot.exposeModule('chat.generations', { run, bind, restore, owned, syncControls, discardSession, clear, forget,
        busy: () => Boolean(active(session())), phase: () => active(session())?.phase || '',
        controller: () => active(session())?.controller || null,
        hasLocalRequest(requestId, id = session()) {
            const entry = forRequest(id, requestId);
            return Boolean(entry && !entry.finished);
        },
        pendingSend: snapshot => [...entries].find(entry => owned(entry) && entry.pendingDraft &&
            window.Pivot.moduleApi('chat.sendState').sameDraft(snapshot, entry.pendingDraft)),
        pendingDraft: () => active(session())?.pendingDraft,
        waitingForConsent: () => [...entries].some(entry => owned(entry) && entry.sessionId === session() && entry.consentMessageId),
        reconcile, finishConsent,
        stop() { const entry = active(session()); if (entry) { entry.stopped = true; stopEntry(entry); } },
        stopVoiceRequest(id) { if (id) for (const entry of entries) if (owned(entry) && entry.controller?.pivotVoiceRequestId === id) entry.controller.abort(); }
    });
})();
