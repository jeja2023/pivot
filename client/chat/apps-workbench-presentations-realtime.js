(function () {
    function isVisible() {
        const view = document.getElementById('presentations-view');
        return Boolean(!document.hidden && view && !view.closest('.hidden, [hidden], [aria-hidden="true"]'));
    }

    function subscribe(types, listener) {
        const shared = window.Pivot.moduleApi('chat.tasks');
        if (typeof shared.subscribe === 'function') {
            const unsubscribe = shared.subscribe((type, event) => { if (types.includes(type)) listener(event); });
            return { close: unsubscribe };
        }
        if (!window.EventSource) return null;
        const source = new EventSource('/api/events', { withCredentials: true });
        types.forEach(type => source.addEventListener(type, listener));
        source.onerror = () => {};
        return source;
    }

    function subscribePresentation({ getActiveId, onRevoked, onUpdated, onComments, onCollaborators, onReconnect }) {
        const types = ['connected', 'realtime.resync', 'presentation.updated', 'presentation.comments', 'presentation.collaborators', 'presentation.access_revoked'];
        return subscribe(types, event => {
            let payload; try { payload = JSON.parse(event.data || '{}'); } catch (_) { return; }
            if (payload.type === 'connected' || payload.type === 'realtime.resync') { if (isVisible()) onReconnect(); return; }
            if (String(payload.presentationId || '') !== String(getActiveId() || '')) return;
            if (payload.type === 'presentation.access_revoked') { onRevoked(); return; }
            if (!isVisible()) return;
            if (payload.type === 'presentation.updated') onUpdated();
            if (payload.type === 'presentation.comments') onComments();
            if (payload.type === 'presentation.collaborators') onCollaborators();
        });
    }

    function startPolling({ getActiveId, onRefresh, onComments }) {
        let lastComments = Date.now();
        let refreshing = false;
        return window.setInterval(async () => {
            const id = getActiveId();
            if (!id || !isVisible() || refreshing) return;
            if (Date.now() - lastComments >= 15000) { lastComments = Date.now(); onComments(id); }
            refreshing = true;
            try { await onRefresh(); } finally { refreshing = false; }
        }, 5000);
    }

    async function fetchCurrent({ active, getActive, request, onRevoked, onSourceUnavailable }) {
        let result;
        try { result = await request(active.id); }
        catch (error) {
            if (getActive() === active && (error.status === 403 || error.status === 404)) onRevoked(error);
            if (getActive() === active && error.status === 409 && /^PRESENTATION_ANALYSIS_/.test(error.code || '')) onSourceUnavailable?.(error);
            throw error;
        }
        return getActive() === active ? result : null;
    }

    function createRefresh(state, { apiBase, requestJson, onRevoked, onSourceUnavailable, setSaveState, toast, resetHistory, renderEditor }) {
        let sequence = 0;
        const url = id => apiBase + '/' + encodeURIComponent(id);
        const check = id => requestJson(url(id) + '/sync-state', { cache: 'no-store', backgroundPoll: true });
        const request = id => requestJson(url(id), { cache: 'no-store' });
        return async ({ force = false } = {}) => {
            if (!state.active?.id || state.saving || state.versionAction || (!force && !isVisible())) return false;
            const active = state.active, revision = state.editRevision, read = ++sequence;
            const onCurrent = callback => error => { if (read === sequence) callback(error); };
            const fetchRemote = load => fetchCurrent({ active, getActive: () => state.active, request: load,
                onRevoked: onCurrent(onRevoked), onSourceUnavailable: onCurrent(onSourceUnavailable) });
            const stale = remote => read !== sequence || !remote || state.saving || state.versionAction
                || Number(remote.version) < Number(active.version)
                || (!force && Number(remote.version) === Number(active.version)
                    && remote.contentDigest === active.contentDigest && remote.collaboratorRole === active.collaboratorRole);
            if (!force) {
                const version = await fetchRemote(check);
                if (stale(version)) return false;
                if (state.dirty) return markRemoteUpdate();
            }
            const remote = (await fetchRemote(request))?.presentation;
            if (stale(remote)) return false;
            if (state.dirty && (!force || revision !== state.editRevision)) {
                return markRemoteUpdate();
            }
            const slides = remote.content?.slides || [];
            state.active = remote;
            if (!slides.some(slide => slide.id === state.selectedSlideId)) state.selectedSlideId = slides[0]?.id || '';
            state.selectedElementId = '';
            state.remoteVersionAvailable = false;
            state.dirty = false;
            resetHistory();
            renderEditor();
            setSaveState('已同步远端版本', 'saved');
            toast('已同步协作者的最新版本。');
            return true;
        };

        function markRemoteUpdate() {
            if (!state.remoteVersionAvailable) {
                state.remoteVersionAvailable = true;
                setSaveState('远端有更新', 'dirty');
                toast('协作者已更新文稿。请先备份或比较当前修改，再决定是否同步。', 'warning');
            }
            return true;
        }
    }

    function watchVisibility(view, onShow, onHide) {
        let shown = isVisible();
        const refresh = () => {
            const next = isVisible();
            if (next === shown) return;
            shown = next;
            if (shown) onShow(); else onHide();
        };
        const observer = new window.MutationObserver(refresh);
        for (let node = view; node; node = node.parentElement) observer.observe(node, { attributes: true, attributeFilter: ['class', 'hidden', 'aria-hidden'] });
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener('pagehide', () => { if (shown) { shown = false; onHide(); } });
        window.addEventListener('pageshow', refresh);
    }

    window.Pivot.exposeModule('apps.presentations.realtime', { isVisible, subscribe, subscribePresentation, startPolling, fetchCurrent, createRefresh, watchVisibility });
})();
