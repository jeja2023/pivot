/* 同一账号的会话草稿同步及普通回答恢复。 */
(() => {
    'use strict';
    const legacy = window.Pivot.legacy;
    const moduleApi = name => window.Pivot.moduleApi(name);
    const sessionId = () => String(legacy.currentSessionId || '');
    const userId = () => String(legacy.currentUser?.id || '');
    const input = () => document.getElementById('user-input');
    const request = (path, options) => legacy.apiFetch(`${legacy.API_BASE || '/api'}${path}`, options);
    const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let state = null;
    let applying = false;
    let switching = false;
    const sendingDrafts = new WeakMap();
    const retryNoticeMs = 30_000;

    function current(entry) {
        return state === entry && entry.id === sessionId() && entry.owner === userId();
    }

    function composerPayload() {
        const text = input()?.value || '';
        const scope = legacy.getRagScopeSelection?.('chat') || {};
        const overrides = moduleApi('chat.autoRoute')?.getOverrides?.(text) || {};
        return {
            text,
            attachmentIds: (legacy.pendingAttachments || []).filter(item => item.kind === 'uploaded' && item.attachmentId).map(item => Number(item.attachmentId)),
            scope: {
                collectionIds: overrides.collections?.length ? overrides.collections : (scope.collectionId ? [scope.collectionId] : []),
                docIds: overrides.docIds?.length ? overrides.docIds : (scope.docIds || []),
                tagNames: overrides.tagNames?.length ? overrides.tagNames : (scope.tagNames || [])
            }
        };
    }

    function cloudPayload(draft) {
        return {
            text: draft.text || '', attachmentIds: draft.attachments.map(item => Number(item.attachmentId)),
            scope: draft.scope
        };
    }

    function applyDraft(entry, draft) {
        if (!current(entry)) return;
        clearTimeout(entry.draftTimer);
        applying = true;
        try {
            entry.revision = draft.revision;
            entry.conflict = null;
            if (input()) input().value = draft.text;
            moduleApi('chat.attachments')?.restoreDraftAttachments?.(draft.attachments, entry.id);
            const routing = moduleApi('chat.autoRoute');
            routing?.clearOverrides?.();
            if (Object.values(draft.scope).some(values => values.length)) routing?.queueRagRetrievalForNextMessage?.(draft.scope);
            legacy.resizeUserInput?.();
            moduleApi('chat.sessions')?.saveLocalDraft?.(entry.id);
            entry.savedPayload = JSON.stringify(composerPayload());
        } finally { applying = false; }
        render();
    }

    async function pushDraft(entry, payload) {
        if (entry.owner !== userId() || entry.revision == null || entry.saving || entry.conflict) return;
        const fingerprint = JSON.stringify(payload);
        if (entry.savedPayload === fingerprint) return;
        entry.saving = true;
        try {
            const res = await request(`/sessions/${encodeURIComponent(entry.id)}/draft`, json('PUT', { ...payload, revision: entry.revision }));
            if (entry.owner !== userId()) return;
            const data = await res.json();
            if (res.status === 409) entry.conflict = data.draft;
            else if (!res.ok) entry.draftError = true;
            else {
                entry.revision = data.revision;
                entry.savedPayload = fingerprint;
                entry.draftError = false;
            }
        } catch (_) {
            entry.draftError = true;
        } finally {
            entry.saving = false;
            const pending = entry.pendingPayload;
            entry.pendingPayload = null;
            if (pending && !entry.draftError) void pushDraft(entry, pending);
            if (current(entry)) render();
        }
    }

    function queueDraft(entry, delay, payload = composerPayload()) {
        clearTimeout(entry.draftTimer);
        entry.latestPayload = payload;
        if (entry.saving) entry.pendingPayload = payload;
        else if (delay) entry.draftTimer = setTimeout(() => void pushDraft(entry, payload), delay);
        else void pushDraft(entry, payload);
    }

    function rememberDraft(snapshot) {
        if (!state || !current(state) || snapshot.sessionId !== state.id ||
            snapshot.inputRevision !== moduleApi('chat.sendState').revision()) return;
        sendingDrafts.set(snapshot, { entry: state, original: JSON.stringify(composerPayload()) });
    }

    function clearBackgroundDraft(snapshot) {
        const saved = sendingDrafts.get(snapshot);
        if (!saved || saved.entry.owner !== userId()) return;
        const { entry, original } = saved;
        // 切走后只清理离开时仍与发送快照一致的版本，跨设备的新草稿由服务端修订号保护。
        if (original !== JSON.stringify(entry.latestPayload)) return;
        queueDraft(entry, 0, { text: '', attachmentIds: [], scope: { collectionIds: [], docIds: [], tagNames: [] } });
    }

    async function loadDraft(entry) {
        const before = JSON.stringify(composerPayload());
        const revision = moduleApi('chat.sendState')?.revision?.();
        try {
            const response = await request(`/sessions/${encodeURIComponent(entry.id)}/draft`);
            if (!response.ok) throw new Error('草稿读取失败');
            const draft = await response.json();
            if (!current(entry)) return;
            entry.revision = draft.revision;
            entry.savedPayload = JSON.stringify(cloudPayload(draft));
            const local = composerPayload();
            const unchanged = JSON.stringify(local) === before && revision === moduleApi('chat.sendState')?.revision?.();
            // 本地会话存储只恢复文字。内容与同步草稿相同时，可直接补回附件和资料范围。
            if (unchanged && (!local.text || local.text === draft.text) && !legacy.pendingAttachments?.length
                && !Object.values(local.scope).some(values => values.length)) {
                applyDraft(entry, draft);
            } else if (JSON.stringify(local) !== entry.savedPayload) {
                if (draft.revision) entry.conflict = draft;
                else queueDraft(entry, 300);
            }
        } catch (_) {
            if (current(entry)) entry.draftError = true;
        }
        if (current(entry)) render();
    }

    function addStatus(bar, text, actions = []) {
        const row = document.createElement('div');
        row.className = 'chat-send-queue-item';
        const label = document.createElement('span');
        label.className = 'chat-send-queue-item-text';
        label.setAttribute('role', 'status');
        label.textContent = text;
        row.append(label);
        for (const [caption, run] of actions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn-secondary btn-xs';
            button.textContent = caption;
            button.addEventListener('click', async () => {
                button.disabled = true;
                try { await run(); }
                finally { button.disabled = false; }
            });
            row.append(button);
        }
        bar.append(row);
    }

    function clearRetryNotice(entry) {
        clearTimeout(entry.retryTimer);
        entry.interrupted = null;
    }

    function syncRetryNotice(entry, turn) {
        if (entry.interrupted?.request_key !== turn?.request_key) clearRetryNotice(entry);
        if (!turn || entry.interrupted || entry.finished.has(turn.request_key)) return;
        // 同一页签中一次中断只提醒一次，不把提问或回复正文写入提示记录。
        const key = `pivot_chat_retry_notice:${entry.owner}:${entry.id}`;
        try {
            if (sessionStorage.getItem(key) === turn.request_key) return;
            sessionStorage.setItem(key, turn.request_key);
        } catch (_) { /* 禁用存储时仍由当前会话的 finished 集合去重。 */ }
        entry.interrupted = turn;
        entry.retryTimer = setTimeout(() => {
            if (!current(entry) || entry.interrupted !== turn) return;
            clearRetryNotice(entry);
            render();
        }, retryNoticeMs);
    }

    function render() {
        const bar = document.getElementById('chat-continuity-bar');
        if (!bar) return;
        bar.replaceChildren();
        const entry = state;
        if (entry && current(entry)) {
            for (const turn of entry.turns) {
                addStatus(bar, '正在继续生成回答（完成后自动刷新）', [['停止生成', () => stopTurn(entry.id, turn.request_key)]]);
            }
            if (entry.interrupted && (input()?.value.trim() || legacy.pendingAttachments?.length)) {
                clearRetryNotice(entry);
            }
            if (entry.interrupted && !moduleApi('chat.generations')?.busy?.()) {
                const turn = entry.interrupted;
                const container = document.getElementById('message-container');
                const hasInlineRetry = Boolean(container && Array.from(container.querySelectorAll('.chat-error-actions [data-chat-retry-session-id]')).some(btn => {
                    const msgId = btn.dataset.chatRetryMessageId || '';
                    const sameSession = String(btn.dataset.chatRetrySessionId || '') === String(entry.id);
                    return sameSession && (!msgId || msgId === String(turn.user_message_id || '') || msgId === String(turn.assistant_message_id || ''));
                }));
                if (hasInlineRetry) {
                    clearRetryNotice(entry);
                } else {
                    const dismiss = () => {
                        if (!current(entry) || entry.interrupted !== turn) return;
                        clearRetryNotice(entry);
                        render();
                    };
                    addStatus(bar, '上次回答已中断', [
                        ['重试原提问', async () => {
                            if (!current(entry) || entry.interrupted !== turn || moduleApi('chat.generations')?.busy?.()) return;
                            const saved = await legacy.sendMessage({ regenerate: true, regenerateMessageId: turn.user_message_id,
                                replaceReplyId: turn.assistant_message_id || undefined });
                            if (saved) dismiss();
                        }],
                        ['关闭', dismiss]
                    ]);
                }
            }
            if (entry.conflict) {
                addStatus(bar, '另一设备有一份不同的草稿', [
                    ['载入同步草稿', () => applyDraft(entry, entry.conflict)],
                    ['保留此设备草稿', () => {
                        entry.revision = entry.conflict.revision;
                        entry.savedPayload = JSON.stringify(cloudPayload(entry.conflict));
                        entry.conflict = null;
                        render();
                        queueDraft(entry, 0);
                    }]
                ]);
            } else if (entry.draftError) {
                addStatus(bar, '草稿同步暂不可用', [['重试同步', () => {
                    entry.draftError = false;
                    return entry.revision == null ? loadDraft(entry) : queueDraft(entry, 0);
                }]]);
            }
        }
        bar.hidden = !bar.childElementCount;
        moduleApi('chat.uxInteractions')?.syncComposerBarsVisibility?.();
    }

    async function stopTurn(id, requestId) {
        try {
            const response = await request(`/chat/turns/${encodeURIComponent(requestId)}/stop`, json('POST', { sessionId: id }));
            if (!response.ok) throw new Error('停止生成失败');
            if (state?.id === id) void refreshTurns(state);
        } catch (_) { legacy.showToast?.('暂时无法停止服务器上的回答，请稍后重试。', 'warning'); }
    }

    async function refreshTurns(entry) {
        if (!current(entry)) return;
        clearTimeout(entry.turnTimer);
        if (entry.checkingTurns) { entry.recheck = true; return; }
        entry.checkingTurns = true;
        try {
            const response = await request(`/chat/turns?sessionId=${encodeURIComponent(entry.id)}`);
            if (!response.ok) return;
            const { turns = [] } = await response.json();
            if (!current(entry)) return;
            const generations = moduleApi('chat.generations');
            const remote = turns.filter(turn => !generations?.hasLocalRequest?.(turn.request_key, entry.id));
            for (const turn of remote) {
                if (generations?.reconcile?.(entry.id, turn)) entry.reload = true;
                if (turn.assistant_message_id && turn.status === 'completed' && !['error', 'interrupted'].includes(turn.outcome_status)) {
                    moduleApi('chat.uxComposer')?.confirmQueuedRequest?.(entry.id, turn.request_key);
                }
            }
            const previous = new Set(entry.turns.map(turn => turn.request_key));
            entry.turns = remote.filter(turn => turn.status === 'processing');
            const finished = remote.filter(turn => turn.status !== 'processing' && !entry.finished.has(turn.request_key));
            syncRetryNotice(entry, remote.find(turn => turn.retry_eligible && turn.user_message_id));
            if (finished.some(turn => turn.assistant_message_id && (previous.has(turn.request_key) || entry.signalled.has(turn.request_key)))) {
                entry.reload = true;
            }
            for (const turn of finished) {
                entry.finished.add(turn.request_key);
                entry.signalled.delete(turn.request_key);
            }
            if (entry.reload && document.body.dataset.activeWorkspace === 'chat' && !generations?.busy?.()) {
                entry.reload = await legacy.selectSession(entry.id, undefined, { reconcile: true }) === false;
            }
            if (current(entry)) render();
        } catch (_) { /* 网络恢复后按回合账本补查。 */ }
        finally {
            entry.checkingTurns = false;
            if (current(entry)) {
                entry.turnTimer = setTimeout(() => void refreshTurns(entry), entry.recheck ? 0 : (entry.turns.length ? 2500 : 15000));
                entry.recheck = false;
            }
        }
    }

    function activate() {
        switching = false;
        const id = sessionId();
        const owner = userId();
        if (!id || !owner || (state?.id === id && state.owner === owner)) return;
        const entry = { id, owner, revision: null, turns: [], finished: new Set(), signalled: new Set() };
        state = entry;
        void loadDraft(entry);
        void refreshTurns(entry);
    }

    function composerChanged() {
        if (applying || switching) return;
        if (!state || !current(state)) activate();
        if (!state || !current(state)) return;
        moduleApi('chat.sessions')?.saveLocalDraft?.(state.id);
        queueDraft(state, 350);
        render();
    }

    document.getElementById('user-input')?.addEventListener('input', composerChanged);
    for (const id of ['chat-rag-collection-scope', 'chat-rag-tag-scope']) {
        document.getElementById(id)?.addEventListener('change', composerChanged);
    }
    document.addEventListener('pivot:chat-session-updated', activate);
    document.addEventListener('pivot:chat-session-changing', () => {
        switching = true;
        if (!state) return;
        if (current(state) && !applying) queueDraft(state, 0);
        moduleApi('chat.autoRoute')?.clearOverrides?.();
        clearRetryNotice(state);
        clearTimeout(state.turnTimer);
        clearTimeout(state.draftTimer);
        state = null;
        render();
    });
    document.addEventListener('pivot:chat-generation-state', () => {
        if (state?.interrupted && current(state)) render();
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && state) void refreshTurns(state); });
    moduleApi('chat.tasks')?.subscribe?.((type, event) => {
        if (!state || !current(state)) return;
        if (['connected', 'realtime.resync'].includes(type)) void refreshTurns(state);
        if (type !== 'chat.turn_state') return;
        try {
            const data = JSON.parse(event.data);
            if (String(data.sessionId) === state.id && !moduleApi('chat.generations')?.hasLocalRequest?.(data.requestId, state.id)) {
                state.signalled.add(data.requestId);
                void refreshTurns(state);
            }
        } catch (_) {}
    });
    window.addEventListener('pagehide', () => {
        if (state && current(state)) queueDraft(state, 0);
    });
    function recheckTurn(id) {
        if (state && current(state) && state.id === id) void refreshTurns(state);
    }

    window.Pivot.exposeModule('chat.continuity', { activate, composerChanged, stopTurn, recheckTurn, rememberDraft, clearBackgroundDraft });
})();
