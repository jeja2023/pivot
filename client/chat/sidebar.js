// 侧边栏会话列表与菜单操作 Sidebar session list and menu actions（拆自 sidebar.js）
function markActiveSessionInList(id) {
    const activeId = String(id || '');
    document.querySelectorAll('#session-list .session-item').forEach(item => {
        item.classList.toggle('active', String(item.dataset.sessionId || '') === activeId);
    });
};

function getSidebarSearchApi() {
    return window.Pivot?.moduleApi ? window.Pivot.moduleApi('sidebar.search') : {};
}

function updateSessionListStatus(text = '') {
    const list = document.getElementById('session-list');
    if (!list) return;
    let status = document.getElementById('session-list-status');
    if (!status) {
        status = document.createElement('div');
        status.id = 'session-list-status';
        status.className = 'session-list-status';
    }
    list.appendChild(status);
    status.textContent = text;
    status.classList.toggle('hidden', !text);
}

function bindSessionListScrolling(list) {
    if (!list || list.dataset.boundLoadMore === '1') return;
    list.dataset.boundLoadMore = '1';
    list.addEventListener('scroll', () => {
        if (sidebarState.isLoading || !sidebarState.hasMore) return;
        if (list.scrollTop + list.clientHeight >= list.scrollHeight - 48) {
            loadSessions(true);
        }
    }, { passive: true });

    const sidebar = list.closest('.sidebar') || document.querySelector('.sidebar');

    // Electron 客户端的无边框窗口会在部分 Windows 精度触控板环境下吞掉
    // overflow 容器的默认滚轮滚动。仅在桌面运行时接管滚轮，确保仍可浏览历史会话。
    const handleWheel = event => {
        if (!window.pivotDesktop && !document.body?.classList.contains('pivot-desktop-runtime')) return;
        if (event.defaultPrevented) return;
        if (sidebar?.classList.contains('collapsed')) return;
        if (list.scrollHeight <= list.clientHeight) return;
        const rawDeltaY = Number(event.deltaY) || 0;
        if (!rawDeltaY) return;
        let deltaY = 0;
        if (event.deltaMode === 1) {
            deltaY = rawDeltaY * 36;
        } else if (event.deltaMode === 2) {
            deltaY = rawDeltaY * (list.clientHeight || 360);
        } else {
            const abs = Math.abs(rawDeltaY);
            deltaY = abs < 30 ? Math.sign(rawDeltaY) * Math.max(32, abs * 2.2) : rawDeltaY;
        }
        const before = list.scrollTop;
        list.scrollTop += deltaY;
        if (list.scrollTop !== before) event.preventDefault();
    };
    list.addEventListener('wheel', handleWheel, { passive: false });
    if (sidebar && sidebar.dataset.boundSidebarWheel !== '1') {
        sidebar.dataset.boundSidebarWheel = '1';
        sidebar.addEventListener('wheel', event => {
            if (sidebar.classList.contains('collapsed')) return;
            const targetList = document.getElementById('session-list');
            if (!targetList || targetList.contains(event.target)) return;
            handleWheel(event);
        }, { passive: false });
    }

    // 绑定滚动条悬停显示/隐藏（通过 JS 切换 .scrollbar-visible 类）
    bindSessionListScrollbarHover(list);
}

/**
 * 通过 JS 在鼠标进入/离开侧边栏区域时切换 .scrollbar-visible 类，
 * 实现滚动条仅在鼠标悬停区域内时显示。
 * 比 CSS :hover 伪类更可靠，能正确处理 Chromium 的 ::-webkit-scrollbar 伪元素
 * 以及 Electron 窗口最大化后的布局重排问题。
 */
function bindSessionListScrollbarHover(list) {
    if (!list || list.dataset.boundScrollbarHover === '1') return;
    list.dataset.boundScrollbarHover = '1';

    const sidebar = list.closest('.sidebar');
    if (!sidebar) return;

    let hoverTimer = null;
    const HIDE_DELAY = 800; // 鼠标离开后延迟隐藏，避免快速移动时闪烁

    const showScrollbar = () => {
        if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
        if (list.scrollHeight > list.clientHeight) {
            list.classList.add('scrollbar-visible');
        }
    };

    const hideScrollbar = () => {
        if (hoverTimer) clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => {
            list.classList.remove('scrollbar-visible');
            hoverTimer = null;
        }, HIDE_DELAY);
    };

    sidebar.addEventListener('pointerenter', showScrollbar, { passive: true });
    sidebar.addEventListener('pointerleave', hideScrollbar, { passive: true });

    // 窗口 resize/最大化时重新评估滚动条可见性
    let resizeRafId = null;
    const onResize = () => {
        if (resizeRafId) return;
        resizeRafId = requestAnimationFrame(() => {
            resizeRafId = null;
            // 强制重排以获取正确的 scrollHeight
            void list.offsetHeight;
            const isScrollable = list.scrollHeight > list.clientHeight;
            // 如果鼠标当前在侧边栏内，保持显示
            if (sidebar.matches(':hover')) {
                if (isScrollable) {
                    list.classList.add('scrollbar-visible');
                } else {
                    list.classList.remove('scrollbar-visible');
                }
            }
        });
    };
    window.addEventListener('resize', onResize, { passive: true });

    // 使用 ResizeObserver 监听列表自身尺寸变化（内容加载后）
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => {
            if (sidebar.matches(':hover') && list.scrollHeight > list.clientHeight) {
                list.classList.add('scrollbar-visible');
            }
        });
        ro.observe(list);
    }
}

async function loadSessions(append = false) {
    if (sidebarState.isLoading) {
        if (!append) sidebarState.pendingReload = true;
        return;
    }
    sidebarState.pendingReload = false;
    ensureSessionTagTools();

    const searchVal = document.getElementById('session-search-input')?.value || '';
    const tagMatch = searchVal.match(/#(\S+)/);
    const tag = tagMatch ? tagMatch[1] : '';
    const keyword = searchVal.replace(/#\S+/, '').trim();

    if (!append) {
        sidebarState.page = 1;
        sidebarState.cursor = '';
        sidebarState.hasMore = true;
    }
    if (!sidebarState.hasMore) {
        return;
    }

    sidebarState.isLoading = true;
    updateSessionListStatus(append ? '加载中...' : '');
    try {
        const params = new URLSearchParams({
            limit: sidebarState.limit,
            keyword,
            tag,
            archived: String(sidebarState.archived),
            includeTotal: 'false'
        });
        if (!window.pivotDesktop) params.set('excludeWorkspace', 'true');
        if (append && sidebarState.cursor) params.set('cursor', sidebarState.cursor);
        else params.set('page', sidebarState.page);
        const res = await apiFetch(`${API_BASE}/sessions?${params.toString()}`);

        const result = await res.json();
        const sessions = result.data || [];
        const hasMore = result.hasMore || false;

        const list = document.getElementById('session-list');
        if (!append) PivotSafeHtml.setHtml(list, '');

        bindSessionListScrolling(list);

        const fragment = document.createDocumentFragment();
        sessions.forEach(s => {
            const title = s.title || '新对话';
            const safeHTMLTitle = title.replace(/</g, "&lt;").replace(/>/g, "&gt;");
            const tagsHtml = String(s.tags || '').split(',').filter(Boolean).map(t => `<em>${escapeHtml(t)}</em>`).join('');
            const archiveBadge = s.is_archived ? '<span class="session-badge">已归档</span>' : '';
            const pinnedBadge = s.is_pinned ? '<span class="session-badge pinned-badge">置顶</span>' : '';
            const sessionRawTime = s.updated_at || s.created_at;
            const sessionListTime = window.Pivot.legacy.formatSessionListTime ? window.Pivot.legacy.formatSessionListTime(sessionRawTime) : '';
            const sessionTimeTitle = window.Pivot.legacy.formatChatDateTime ? window.Pivot.legacy.formatChatDateTime(sessionRawTime) : String(sessionRawTime || '');
            const msgCount = Number(s.msg_count || 0);
            const sessionInfoTitle = escapeAttrValue([safeHTMLTitle, sessionTimeTitle, msgCount ? `${msgCount} 条消息` : ''].filter(Boolean).join(' · '));

            const div = document.createElement('div');
            div.className = `session-item ${s.id === currentSessionId ? 'active' : ''} ${s.is_pinned ? 'pinned' : ''} ${selectedSessionIds.has(String(s.id)) ? 'selected' : ''}`;
            div.dataset.sessionId = String(s.id);
            sessionMenuData.set(String(s.id), {
                id: String(s.id),
                title,
                isPinned: Number(s.is_pinned || 0),
                isArchived: Number(s.is_archived || 0),
                hasBranches: Boolean(s.has_branches),
                tags: String(s.tags || '')
            });
            const checked = selectedSessionIds.has(String(s.id)) ? 'checked' : '';
            PivotSafeHtml.setHtml(div, `
                <label class="session-select-box">
                    <input type="checkbox" data-session-select-id="${escapeAttrValue(String(s.id))}" ${checked} aria-label="选择会话">
                </label>
                <div class="session-main" title="${sessionInfoTitle}">
                    <div class="session-title-row">
                        <span class="session-title-text">
                            ${pinnedBadge}${archiveBadge}${tagsHtml ? `<span class="session-tags-inline">${tagsHtml}</span>` : ''}
                            <span class="session-title-content">${safeHTMLTitle}</span>
                        </span>
                    </div>
                </div>
                <div class="session-side">
                    <span class="session-list-time" title="${escapeAttrValue(sessionTimeTitle)}">${escapeHtml(sessionListTime)}</span>
                    <div class="session-more">
                    <button class="more-btn btn-secondary" type="button" data-session-menu-id="${escapeAttrValue(String(s.id))}" aria-label="会话操作" aria-expanded="false">
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/></svg>
                    </button>
                    </div>
                </div>
            `);
            fragment.appendChild(div);
        });
        list?.appendChild(fragment);

        sidebarState.hasMore = hasMore;
        sidebarState.cursor = result.nextCursor || '';
        sidebarState.page++;
        updateSessionBatchBar();
        if (!append) await loadSessionTagSummary();
        const totalRendered = list ? list.querySelectorAll('.session-item').length : sessions.length;
        updateSessionListStatus(hasMore ? '' : (totalRendered > 0 ? '已加载全部' : '暂无会话'));
    } catch (e) { console.error('加载会话失败:', e); }
    finally {
        sidebarState.isLoading = false;
        if (sidebarState.pendingReload) {
            sidebarState.pendingReload = false;
            void loadSessions(false);
        }
    }
};

document.getElementById('session-list')?.addEventListener('click', (event) => {
    const selector = event.target.closest('[data-session-select-id]');
    if (selector) {
        event.stopPropagation();
        const id = String(selector.dataset.sessionSelectId || '');
        if (selector.checked) selectedSessionIds.add(id);
        else selectedSessionIds.delete(id);
        updateSessionBatchBar();
        return;
    }

    const button = event.target.closest('[data-session-menu-id]');
    if (button) {
        event.stopPropagation();
        const session = sessionMenuData.get(String(button.dataset.sessionMenuId));
        if (session) {
            toggleSessionMenu(event, session.id, session.title, session.isPinned, session.isArchived, session.tags);
        }
        return;
    }

    const item = event.target.closest('.session-item');
    if (item) {
        const id = item.dataset.sessionId;
        if (sessionBatchMode) {
            if (selectedSessionIds.has(String(id))) selectedSessionIds.delete(String(id));
            else selectedSessionIds.add(String(id));
            updateSessionBatchBar();
            return;
        }
    const session = sessionMenuData.get(String(id));
    if (session) {
        window.Pivot.legacy.selectSession(session.id, session.title);
        if (window.matchMedia('(max-width: 720px)').matches) {
            setChatSidebarDrawerOpen(false, { persist: false });
        }
    }
}
});

document.addEventListener('click', async (event) => {
    if (event.target.closest('#session-search-open')) {
        const isPersonal = document.body?.dataset.activeWorkspace === 'personal';
        getSidebarSearchApi().open?.('', { scope: isPersonal ? 'global' : 'sessions' });
        return;
    }

    if (event.target.closest('#session-search-close') || event.target.id === 'session-search-modal') {
        getSidebarSearchApi().close?.();
        return;
    }

    const globalSearchTab = event.target.closest('[data-global-search-type]');
    if (globalSearchTab) {
        getSidebarSearchApi().setType?.(globalSearchTab.dataset.globalSearchType);
        return;
    }

    if (event.target.closest('#session-search-modal-clear')) {
        const input = document.getElementById('session-search-modal-input');
        if (input) {
            input.value = '';
            input.focus();
        }
        getSidebarSearchApi().refresh?.();
        return;
    }

    if (event.target.closest('[data-global-search-retry]')) {
        getSidebarSearchApi().refresh?.();
        return;
    }

    if (event.target.closest('[data-global-search-tasks-more]')) {
        await getSidebarSearchApi().loadMoreTasks?.();
        return;
    }

    const taskSearchResult = event.target.closest('[data-global-search-task-id]');
    if (taskSearchResult) {
        const runId = taskSearchResult.dataset.globalSearchTaskId;
        getSidebarSearchApi().close?.();
        const app = taskSearchResult.dataset.globalSearchJobApp;
        if (app) return window.Pivot.moduleApi('workspaces.workItems').openJob(app, runId);
        await window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.();
        await window.Pivot.legacy.openAgentRun?.(runId);
        return;
    }

    const workflowSearchResult = event.target.closest('[data-global-search-workflow-id]');
    if (workflowSearchResult) {
        const workflowId = workflowSearchResult.dataset.globalSearchWorkflowId;
        getSidebarSearchApi().close?.();
        await window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ workflowId, editor: true });
        return;
    }

    const modalSelector = event.target.closest('#session-search-modal [data-session-select-id]');
    if (modalSelector) {
        const id = String(modalSelector.dataset.sessionSelectId || '');
        if (modalSelector.checked) selectedSessionIds.add(id);
        else selectedSessionIds.delete(id);
        updateSessionBatchBar();
        return;
    }

    const searchMenuButton = event.target.closest('#session-search-modal [data-session-menu-id]');
    if (searchMenuButton) {
        event.stopPropagation();
        const session = sessionMenuData.get(String(searchMenuButton.dataset.sessionMenuId));
        if (session) {
            toggleSessionMenu(event, session.id, session.title, session.isPinned, session.isArchived, session.tags);
        }
        return;
    }

    const searchResult = event.target.closest('[data-session-search-id]');
    if (searchResult) {
        if (sessionBatchMode) {
            const id = String(searchResult.dataset.sessionSearchId || '');
            if (selectedSessionIds.has(id)) selectedSessionIds.delete(id);
            else selectedSessionIds.add(id);
            updateSessionBatchBar();
            return;
        }
        const targetMessageId = searchResult.dataset.sessionSearchMessageId || null;
        getSidebarSearchApi().close?.();
        window.Pivot.legacy.selectSession(
            searchResult.dataset.sessionSearchId,
            searchResult.dataset.sessionSearchTitle || '新对话',
            { targetMessageId }
        );
        return;
    }

    if (event.target.closest('#session-search-modal-active')) {
        sessionSearchArchived = false;
        event.target.closest('#session-search-modal-active')?.setAttribute('aria-selected', 'true');
        document.getElementById('session-search-modal-archive')?.setAttribute('aria-selected', 'false');
        await getSidebarSearchApi().refresh?.();
        return;
    }

    if (event.target.closest('#session-search-modal-archive')) {
        sessionSearchArchived = true;
        event.target.closest('#session-search-modal-archive')?.setAttribute('aria-selected', 'true');
        document.getElementById('session-search-modal-active')?.setAttribute('aria-selected', 'false');
        await getSidebarSearchApi().refresh?.();
        return;
    }

    const batchToggle = event.target.closest('[data-session-batch-toggle]');
    if (batchToggle) {
        setSessionBatchMode(!sessionBatchMode);
        return;
    }

    const filter = event.target.closest('[data-session-tag-filter]');
    if (filter) {
        const tag = filter.dataset.sessionTagFilter || '';
        getSidebarSearchApi().open?.(`#${tag}`);
        return;
    }

    const rename = event.target.closest('[data-session-tag-rename]');
    if (rename) {
        const fromTag = rename.dataset.sessionTagRename || '';
        const toTag = await window.Pivot.legacy.showInputPrompt?.({
            title: '重命名标签',
            message: fromTag,
            value: fromTag,
            placeholder: '新的标签名'
        });
        if (!toTag || toTag === fromTag) return;
        const res = await apiFetch(`${API_BASE}/sessions/tags/rename`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fromTag, toTag })
        });
        if (res.ok) {
            await loadSessions();
            await loadSessionTagSummary();
            showToast('标签已重命名');
        }
        return;
    }

    const remove = event.target.closest('[data-session-tag-remove]');
    if (remove) {
        const tag = remove.dataset.sessionTagRemove || '';
        window.Pivot.legacy.showConfirm('删除标签', `确定从所有会话中移除标签「${tag}」吗？`, async () => {
            const res = await apiFetch(`${API_BASE}/sessions/tags/remove`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tag })
            });
            if (res.ok) {
                await loadSessions();
                await loadSessionTagSummary();
                showToast('标签已删除');
            }
        });
        return;
    }

    const batch = event.target.closest('[data-session-batch-action]');
    if (batch) {
        await runBatchTagAction(batch.dataset.sessionBatchAction);
    }
});

document.getElementById('session-search-modal-input')?.addEventListener('input', () => {
    getSidebarSearchApi().scheduleRefresh?.();
});

document.getElementById('session-search-modal-input')?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') getSidebarSearchApi().close?.();
    if (event.key === 'Enter') getSidebarSearchApi().refresh?.();
});

document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        const isInput = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) && !document.activeElement?.readOnly;
        if (isInput && document.activeElement?.id !== 'session-search-modal-input') return;
        event.preventDefault();
        const isPersonal = document.body?.dataset.activeWorkspace === 'personal';
        getSidebarSearchApi().open?.('', { scope: isPersonal ? 'global' : 'sessions' });
    }
});

let closeActiveSessionMenu = null;
const toggleSessionMenu = (e, id, title, isPinned, isArchived, tags) => {
    e.stopPropagation();
    const button = e.target.closest('[data-session-menu-id]') || e.currentTarget;
    const wasOpen = button.getAttribute('aria-expanded') === 'true';
    closeActiveSessionMenu?.();
    if (wasOpen) return;
    const inSearch = Boolean(button.closest('#session-search-modal'));
    const menu = document.createElement('div');
    menu.className = 'session-dropdown';
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', '会话操作');
    const controller = new AbortController();
    const close = (restoreFocus = false) => {
        controller.abort();
        menu.remove();
        button.setAttribute('aria-expanded', 'false');
        closeActiveSessionMenu = null;
        if (restoreFocus && button.isConnected) button.focus({ preventScroll: true });
    };
    closeActiveSessionMenu = close;
    const divider = () => menu.appendChild(document.createElement('hr'));
    const makeItem = (label, className, handler) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = className ? `menu-item ${className}` : 'menu-item';
        item.textContent = label;
        item.addEventListener('click', (event) => {
            event.stopPropagation();
            close(true);
            handler();
        });
        menu.appendChild(item);
    };
    const openDialog = (action) => {
        if (inSearch) getSidebarSearchApi().close?.();
        action(inSearch ? document.activeElement : button);
    };
    makeItem(isPinned ? '取消置顶' : '置顶对话', '', () => togglePinSession(id, isPinned));
    makeItem('重命名', '', () => renameSession(id, title));
    makeItem('编辑标签', '', () => editSessionTags(id, tags));
    makeItem('设置提示词', '', () => window.Pivot.moduleApi('chat.sessionActions')?.setSessionSystemPrompt?.(id, title));
    divider();
    const history = window.Pivot.moduleApi('chat.history');
    if (sessionMenuData.get(String(id))?.hasBranches) {
        makeItem('查看分支', '', () => openDialog(trigger => history.openBranches(trigger, id)));
    }
    makeItem('分享对话', '', () => openDialog(trigger => history.openShares(trigger, id, title)));
    makeItem('沉淀至知识库', '', () => openDialog(trigger => history.openKnowledge(trigger, id, title)));
    divider();
    makeItem('导出为 Markdown', '', () => exportSession(id));
    makeItem('打印 / 导出 PDF', '', () => window.Pivot.legacy.printSession?.(id));
    divider();
    makeItem(isArchived ? '恢复对话' : '归档对话', '', () => toggleArchiveSession(id, isArchived));
    makeItem('删除', 'danger', () => deleteSession(id));
    document.body.appendChild(menu);
    button.setAttribute('aria-expanded', 'true');
    const rect = button.getBoundingClientRect();
    const maxTop = window.innerHeight - menu.offsetHeight - 8;
    const fitsBelow = rect.bottom + 5 <= maxTop;
    const fitsAbove = rect.top - menu.offsetHeight - 5 >= 8;
    const top = fitsBelow ? rect.bottom + 5 : fitsAbove ? rect.top - menu.offsetHeight - 5 : rect.top;
    const left = (fitsBelow || fitsAbove ? rect.right : rect.left - 5) - menu.offsetWidth;
    menu.style.top = `${Math.max(8, Math.min(top, maxTop))}px`;
    menu.style.left = `${Math.max(8, Math.min(left, window.innerWidth - menu.offsetWidth - 8))}px`;
    const { signal } = controller;
    document.addEventListener('click', event => {
        if (!menu.contains(event.target) && !button.contains(event.target)) close();
    }, { capture: true, signal });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close(true);
        } else if (event.key === 'Tab') {
            // 菜单挂在页面末尾，离开菜单时应从触发按钮继续导航。
            if ((event.shiftKey && document.activeElement === menu.firstElementChild)
                || (!event.shiftKey && document.activeElement === menu.lastElementChild)) close(true);
        }
    }, { capture: true, signal });
    window.addEventListener('resize', () => close(), { signal });
    document.addEventListener('pivot:app-shown', () => close(), { signal });
    document.addEventListener('pivot:chat-session-changing', () => close(), { signal });
    menu.firstElementChild.focus({ preventScroll: true });
};

const CHAT_SIDEBAR_DRAWER_STORAGE_KEY = 'pivot_chat_sidebar_drawer_open';

function readChatSidebarDrawerState() {
    try {
        const stored = localStorage.getItem(CHAT_SIDEBAR_DRAWER_STORAGE_KEY);
        if (stored === null) return true;
        return stored === 'true';
    } catch (_) {
        return true;
    }
}

function setChatSidebarDrawerOpen(open, { persist = true } = {}) {
    const sidebar = document.querySelector('.sidebar');
    if (!sidebar) return false;
    const isMobile = window.matchMedia('(max-width: 720px)').matches;
    const shouldOpen = Boolean(open);
    sidebar.classList.toggle('collapsed', !shouldOpen);
    document.body?.classList.toggle('is-chat-sidebar-drawer-open', shouldOpen);
    if (persist && !isMobile) {
        try { localStorage.setItem(CHAT_SIDEBAR_DRAWER_STORAGE_KEY, shouldOpen ? 'true' : 'false'); } catch (_) {}
    }
    return shouldOpen;
}

document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.target.closest?.('dialog[open]')) return;
    if (!window.matchMedia('(max-width: 720px)').matches) return;
    const sidebar = document.querySelector('.sidebar');
    if (sidebar && !sidebar.classList.contains('collapsed')) {
        setChatSidebarDrawerOpen(false, { persist: false });
    }
});

const toggleSidebar = () => {
    const sidebar = document.querySelector('.sidebar');
    return setChatSidebarDrawerOpen(sidebar?.classList.contains('collapsed'));
};
const setArchiveFilter = (archived) => {
    sidebarState.archived = archived;
    document.getElementById('session-active-filter')?.classList.toggle('active', !archived);
    document.getElementById('session-archive-filter')?.classList.toggle('active', archived);
    loadSessions();
};

const togglePinSession = async (id, currentPinned) => {
    const res = await apiFetch(`${API_BASE}/sessions/${id}/pin`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isPinned: !currentPinned }) });
    if (res.ok) { showToast(!currentPinned ? '已置顶' : '已取消置顶'); await loadSessions(); }
};

const toggleArchiveSession = async (id, currentArchived) => {
    const res = await apiFetch(`${API_BASE}/sessions/${id}/archive`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isArchived: !currentArchived }) });
    if (res.ok) {
        showToast(!currentArchived ? '已归档' : '已恢复');
        if (String(currentSessionId || '') === String(id) && !sidebarState.archived) {
            window.Pivot.moduleApi('chat.generations')?.discardSession?.(id);
            if (typeof window.Pivot.moduleApi?.('chat.sessions')?.clearActiveChatSession === 'function') {
                window.Pivot.moduleApi('chat.sessions').clearActiveChatSession();
            } else {
                currentSessionId = null;
                window.Pivot.moduleApi('chat.workspaceStatus')?.update?.();
                window.Pivot.moduleApi('chat.generations').syncControls?.();
                window.Pivot.legacy.persistActiveChatSession?.('');
                document.getElementById('current-title').innerText = '请选择或新建对话';
                PivotSafeHtml.setHtml(document.getElementById('message-container'), '');
            }
        }
        await loadSessions();
    }
};


window.Pivot.exposeModule('chat.sidebar', {
    markActiveSessionInList,
    loadSessions,
    toggleSessionMenu,
    toggleSidebar,
    setChatSidebarDrawerOpen,
    readChatSidebarDrawerState,
    setArchiveFilter,
    togglePinSession,
    toggleArchiveSession
}, [
    'markActiveSessionInList',
    'loadSessions',
    'toggleSessionMenu',
    'toggleSidebar',
    'setChatSidebarDrawerOpen',
    'setArchiveFilter',
    'togglePinSession',
    'toggleArchiveSession'
]);
