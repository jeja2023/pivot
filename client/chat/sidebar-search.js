// 侧边栏搜索与批量工具（拆自 sidebar.js）
// --- 侧边栏模块 Sidebar (完整功能版) ---
let sidebarState = { page: 1, limit: 35, cursor: '', hasMore: true, isLoading: false, archived: false };
const sessionMenuData = new Map();
const selectedSessionIds = new Set();
let sessionBatchMode = false;
let sessionSearchArchived = false;
let globalSearchType = 'sessions';
let globalSearchScope = 'sessions';
let globalSearchRequestId = 0;
let globalSearchAbortController = null;
let taskSearchPage = null;
// 搜索框输入防抖计时器由 sidebar.search 模块内部管理。
let sessionSearchTimer = null;
let lastSearchFocusElement = null;

function sessionEscapeHtml(value) {
    if (window.Pivot.legacy.PivotSafeHtml) return window.Pivot.legacy.PivotSafeHtml.escapeHtml(value);
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sessionEscapeAttr(value) {
    if (window.Pivot.legacy.PivotSafeHtml) return window.Pivot.legacy.PivotSafeHtml.escapeAttr(value);
    return sessionEscapeHtml(value).replace(/"/g, '&quot;');
}

function sessionHighlightText(value, query = '') {
    const text = String(value || '').replace(/<[^>]*>/g, '');
    const terms = String(query || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
    if (!terms.length) return sessionEscapeHtml(text);
    const matcher = new RegExp(terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
    let output = '';
    let cursor = 0;
    for (const match of text.matchAll(matcher)) {
        const index = Number(match.index || 0);
        output += sessionEscapeHtml(text.slice(cursor, index));
        output += `<mark>${sessionEscapeHtml(match[0])}</mark>`;
        cursor = index + match[0].length;
    }
    return output + sessionEscapeHtml(text.slice(cursor));
}

function parseSessionSearchValue(value) {
    const raw = String(value || '').trim();
    const tagMatch = raw.match(/#(\S+)/);
    return {
        raw,
        tag: tagMatch ? tagMatch[1] : '',
        keyword: raw.replace(/#\S+/, '').trim()
    };
}

function getSessionSearchEls() {
    return {
        modal: document.getElementById('session-search-modal'),
        title: document.getElementById('session-search-title'),
        subtitle: document.getElementById('session-search-subtitle'),
        types: document.querySelector('.global-search-types'),
        input: document.getElementById('session-search-modal-input'),
        results: document.getElementById('session-search-modal-results'),
        status: document.getElementById('session-search-modal-status'),
        activeTab: document.getElementById('session-search-modal-active'),
        archiveTab: document.getElementById('session-search-modal-archive'),
        sessionScope: document.getElementById('session-search-scope'),
        openButton: document.getElementById('session-search-open'),
        clearButton: document.getElementById('session-search-modal-clear')
    };
}

function setSessionSearchStatus(text = '') {
    const status = document.getElementById('session-search-modal-status');
    if (status) status.textContent = text;
}

function renderSessionSearchResults(sessions) {
    const { input, results } = getSessionSearchEls();
    if (!results) return;
    if (!sessions.length) {
        PivotSafeHtml.setHtml(results, '<div class="session-search-empty">没有找到匹配的会话</div>');
        return;
    }
    PivotSafeHtml.setHtml(results, sessions.map(s => {
        const title = s.title || '新对话';
        const sessionId = String(s.id);
        sessionMenuData.set(sessionId, {
            id: sessionId,
            title,
            isPinned: Number(s.is_pinned || 0),
            isArchived: Number(s.is_archived || 0),
            hasBranches: Boolean(s.has_branches),
            tags: String(s.tags || '')
        });
        const rawTime = s.updated_at || s.created_at;
        const timeText = window.Pivot.legacy.formatSessionListTime ? window.Pivot.legacy.formatSessionListTime(rawTime) : '';
        const timeTitle = window.Pivot.legacy.formatChatDateTime ? window.Pivot.legacy.formatChatDateTime(rawTime) : String(rawTime || '');
        const tagsHtml = String(s.tags || '').split(',').filter(Boolean).map(tag => `<em>${sessionEscapeHtml(tag)}</em>`).join('');
        const rawSnippet = String(s.snippet || '').replace(/<\/?b>/gi, '');
        const snippet = window.Pivot?.moduleApi?.('chat.text')?.sanitizeMessageSummaryText?.(rawSnippet)
            || rawSnippet.replace(/\[(?:附件|文件)\s*[:：]\s*([^\]]+)\]\((?:\/uploads\/|\/api\/attachments\/)[^)\s]*\)?/g, '$1').replace(/(?:\/uploads\/|\/api\/attachments\/)[^\s)\]]+/g, '').trim();
        const snippetHtml = sessionHighlightText(snippet, parseSessionSearchValue(input?.value || '').keyword);
        const metaParts = [snippet].filter(Boolean);
        const msgCount = Number(s.msg_count || 0);
        const checked = selectedSessionIds.has(String(s.id)) ? 'checked' : '';
        const selectedClass = checked ? ' selected' : '';
        return `
            <div class="session-search-result${selectedClass}"
                data-session-search-id="${sessionEscapeAttr(sessionId)}"
                data-session-search-title="${sessionEscapeAttr(title)}"
                data-session-search-message-id="${sessionEscapeAttr(s.matched_message_id || '')}">
                <label class="session-search-select-box">
                    <input type="checkbox" data-session-select-id="${sessionEscapeAttr(sessionId)}" ${checked} aria-label="选择会话">
                </label>
                <button class="session-search-open-result" type="button">
                    <span>
                    <span class="session-search-title">
                        ${tagsHtml ? `<span class="session-tags-inline">${tagsHtml}</span>` : ''}
                        <span>${sessionEscapeHtml(title)}</span>
                        <small>${sessionEscapeHtml(msgCount ? `${msgCount} 条消息` : '0 条消息')}</small>
                    </span>
                    ${metaParts.length ? `<span class="session-search-meta">${snippetHtml}</span>` : ''}
                    </span>
                    <span class="session-search-time" title="${sessionEscapeAttr(timeTitle)}">${sessionEscapeHtml(timeText)}</span>
                </button>
                <div class="session-search-more">
                    <button class="more-btn btn-secondary" type="button" data-session-menu-id="${sessionEscapeAttr(sessionId)}" aria-label="会话操作" aria-expanded="false">
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/></svg>
                    </button>
                </div>
            </div>
        `;
    }).join(''));
}

async function loadSessionOnlySearchResults() {
    const { input, activeTab, archiveTab, results } = getSessionSearchEls();
    if (!results) return;
    if (globalSearchAbortController) {
        try { globalSearchAbortController.abort(); } catch (_) {}
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    globalSearchAbortController = controller;
    const requestId = ++globalSearchRequestId;
    const { keyword, tag } = parseSessionSearchValue(input?.value || '');
    activeTab?.classList.toggle('active', !sessionSearchArchived);
    archiveTab?.classList.toggle('active', sessionSearchArchived);
    activeTab?.setAttribute('aria-selected', sessionSearchArchived ? 'false' : 'true');
    archiveTab?.setAttribute('aria-selected', sessionSearchArchived ? 'true' : 'false');
    setSearchBusy(true);
    setSessionSearchStatus('正在搜索...');
    try {
        const params = new URLSearchParams({
            limit: '50',
            keyword,
            tag,
            archived: String(sessionSearchArchived),
            page: '1'
        });
        if (!window.pivotDesktop) params.set('excludeWorkspace', 'true');
        const fetchOpts = controller ? { signal: controller.signal } : {};
        const listReq = apiFetch(`${API_BASE}/sessions?${params.toString()}`, fetchOpts).then(async res => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || '会话搜索失败');
            return data;
        });
        const contentReq = keyword
            ? apiFetch(`${API_BASE}/sessions/search/content?keyword=${encodeURIComponent(keyword)}`, fetchOpts).then(async res => {
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(data.error || '消息内容搜索失败');
                return data;
            }).catch(error => {
                if (error?.name === 'AbortError') throw error;
                console.warn('消息内容搜索不可用，将仅展示标题匹配:', error);
                return { data: [], contentSearchFailed: true };
            })
            : Promise.resolve({ data: [] });
        const [listData, contentData] = await Promise.all([listReq, contentReq]);
        if (requestId !== globalSearchRequestId || globalSearchType !== 'sessions') return;
        const merged = new Map();
        (listData.data || []).forEach(item => merged.set(String(item.id), item));
        (contentData.data || [])
            .filter(item => Number(item.is_archived || 0) === (sessionSearchArchived ? 1 : 0))
            .filter(item => !tag || String(item.tags || '').split(',').filter(Boolean).includes(tag))
            .forEach(item => {
                const key = String(item.id);
                merged.set(key, { ...(merged.get(key) || {}), ...item });
            });
        const sessions = Array.from(merged.values()).sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
        renderSessionSearchResults(sessions);
        updateSessionBatchBar();
        const total = Number(listData.total || sessions.length);
        const partialLabel = contentData.contentSearchFailed && keyword ? '（消息内容搜索暂不可用）' : '';
        setSessionSearchStatus(sessions.length
            ? `共找到 ${total}${total > sessions.length ? `，当前展示 ${sessions.length} 条` : ''} 个会话${partialLabel}`
            : `未找到匹配的会话${partialLabel}`);
    } catch (error) {
        if (error?.name === 'AbortError' || requestId !== globalSearchRequestId || globalSearchType !== 'sessions') return;
        console.error('搜索会话失败:', error);
        renderSearchState('搜索失败，请检查网络后重试', { retry: true });
        setSessionSearchStatus('搜索未完成');
    } finally {
        if (globalSearchAbortController === controller) globalSearchAbortController = null;
        if (requestId === globalSearchRequestId) setSearchBusy(false);
    }
}

function setSearchBusy(busy) {
    const { input, clearButton } = getSessionSearchEls();
    input?.toggleAttribute('aria-busy', Boolean(busy));
    if (clearButton) clearButton.disabled = Boolean(busy) && !String(input?.value || '').trim();
}

function renderSearchState(message, { retry = false } = {}) {
    const { results } = getSessionSearchEls();
    if (!results) return;
    PivotSafeHtml.setHtml(results, `
        <div class="session-search-empty">
            <span>${sessionEscapeHtml(message)}</span>
            ${retry ? '<button type="button" class="session-search-retry" data-global-search-retry="1">重试</button>' : ''}
        </div>
    `);
}

function globalSearchTime(value) {
    if (!value) return '';
    if (typeof window.Pivot.legacy.formatChatDateTime === 'function') return window.Pivot.legacy.formatChatDateTime(value);
    return String(value);
}

function renderGlobalTaskResults(tasks, nextCursor) {
    const { results } = getSessionSearchEls();
    if (!results) return;
    if (!tasks.length && !nextCursor) {
        renderSearchState('没有找到匹配的任务');
        return;
    }
    PivotSafeHtml.setHtml(results, tasks.map(task => {
        const rawTitle = String(task.title || task.goal || '未命名任务');
        const title = window.Pivot?.moduleApi?.('chat.text')?.sanitizeMessageSummaryText?.(rawTitle) || rawTitle;
        const target = task.target || {};
        const jobApp = target.type === 'job' ? `data-global-search-job-app="${sessionEscapeAttr(target.app)}"` : '';
        return `
            <button class="btn-secondary global-search-result" type="button" data-global-search-task-id="${sessionEscapeAttr(target.id || task.id)}" ${jobApp}>
                <span class="global-search-result-main">
                    <span class="global-search-result-title">${sessionEscapeHtml(title)}</span>
                    <span class="global-search-result-meta">${sessionEscapeHtml(task.meta)}</span>
                </span>
                <span class="global-search-result-side">${sessionEscapeHtml(globalSearchTime(task.updatedAt))}</span>
            </button>
        `;
    }).join('') + (nextCursor ? '<button class="btn-secondary" type="button" data-global-search-tasks-more>加载更多任务</button>' : ''));
}

function renderGlobalWorkflowResults(workflows) {
    const { results } = getSessionSearchEls();
    if (!results) return;
    if (!workflows.length) {
        renderSearchState('没有找到匹配的工作流');
        return;
    }
    PivotSafeHtml.setHtml(results, workflows.map(workflow => {
        const nodes = Array.isArray(workflow?.dag_spec?.nodes) ? workflow.dag_spec.nodes.length : Number(workflow.node_count || 0);
        const publishedVersion = Number(workflow.published_version || 0);
        return `
            <button class="global-search-result" type="button" data-global-search-workflow-id="${sessionEscapeAttr(workflow.id)}">
                <span class="global-search-result-main">
                    <span class="global-search-result-title">${sessionEscapeHtml(workflow.name || '未命名工作流')}</span>
                    <span class="global-search-result-meta">v${Number(workflow.current_version || 1)} · ${nodes} 个节点 · ${publishedVersion ? `已发布 v${publishedVersion}` : '未发布'}</span>
                </span>
                <span class="global-search-result-side">${sessionEscapeHtml(globalSearchTime(workflow.updated_at || workflow.created_at))}</span>
            </button>
        `;
    }).join(''));
}

async function loadGlobalTaskSearchResults({ more = false } = {}) {
    const { input, results } = getSessionSearchEls();
    if (!results) return;
    const query = String(input?.value || '').trim();
    const userId = window.Pivot.legacy.currentUser?.id;
    if (more && (!taskSearchPage?.nextCursor || taskSearchPage.query !== query || taskSearchPage.userId !== userId)) return;
    const previous = more ? taskSearchPage : null;
    const requestId = ++globalSearchRequestId;
    const isCurrent = () => requestId === globalSearchRequestId && globalSearchType === 'tasks'
        && query === String(input?.value || '').trim() && window.Pivot.legacy.currentUser?.id === userId;
    if (more) results.querySelector('[data-global-search-tasks-more]')?.setAttribute('disabled', '');
    else {
        taskSearchPage = null;
        renderSearchState('正在搜索…');
    }
    setSessionSearchStatus('正在搜索...');
    setSearchBusy(true);
    try {
        const params = new URLSearchParams({ limit: '20' });
        if (query) params.set('query', query);
        if (previous) params.set('cursor', previous.nextCursor);
        const res = await apiFetch(`${API_BASE}/user/work-items?${params.toString()}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '任务搜索失败');
        if (!isCurrent()) return;
        const tasks = previous ? [...previous.tasks] : [];
        const taskKey = task => `${task.kind}:${task.kind === 'job' ? task.target?.app || '' : ''}:${task.id}`;
        const keys = new Set(tasks.map(taskKey));
        for (const task of data.data || []) {
            const key = taskKey(task);
            if (!keys.has(key)) tasks.push(task);
            keys.add(key);
        }
        const nextCursor = data.nextCursor || null;
        taskSearchPage = { query, userId, tasks, nextCursor };
        renderGlobalTaskResults(tasks, nextCursor);
        setSessionSearchStatus(tasks.length ? `已显示 ${tasks.length} 个任务` : nextCursor ? '可继续查找任务' : '未找到匹配的任务');
        if (more) (results.querySelectorAll('.global-search-result')[previous.tasks.length]
            || results.querySelector('[data-global-search-tasks-more]') || input)?.focus();
    } catch (error) {
        if (!isCurrent()) return;
        console.error('搜索任务失败:', error);
        if (more) {
            const button = results.querySelector('[data-global-search-tasks-more]');
            button?.removeAttribute('disabled');
            button?.focus();
            setSessionSearchStatus('加载更多任务失败，请重试');
        } else {
            renderSearchState('任务搜索失败，请检查网络后重试', { retry: true });
            setSessionSearchStatus('搜索未完成');
        }
    } finally {
        if (requestId === globalSearchRequestId) setSearchBusy(false);
    }
}

async function loadGlobalWorkflowSearchResults() {
    const { input, results } = getSessionSearchEls();
    if (!results) return;
    const requestId = ++globalSearchRequestId;
    const query = String(input?.value || '').trim();
    setSessionSearchStatus('正在搜索...');
    setSearchBusy(true);
    try {
        const params = new URLSearchParams({ limit: '100' });
        if (query) params.set('query', query);
        const res = await apiFetch(`${API_BASE}/agents/workflows?${params.toString()}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '工作流搜索失败');
        if (requestId !== globalSearchRequestId || globalSearchType !== 'workflows') return;
        const workflows = data.data || [];
        renderGlobalWorkflowResults(workflows);
        const total = Number(data.total || workflows.length);
        setSessionSearchStatus(workflows.length
            ? `共找到 ${total}${total > workflows.length ? `，当前展示 ${workflows.length} 条` : ''} 个工作流`
            : '未找到匹配的工作流');
    } catch (error) {
        if (requestId !== globalSearchRequestId) return;
        console.error('搜索工作流失败:', error);
        renderSearchState('工作流搜索失败，请检查网络后重试', { retry: true });
        setSessionSearchStatus('搜索未完成');
    } finally {
        if (requestId === globalSearchRequestId) setSearchBusy(false);
    }
}

function updateGlobalSearchUi() {
    const { modal, title, subtitle, types, input, sessionScope, clearButton } = getSessionSearchEls();
    const isGlobal = globalSearchScope === 'global';

    if (modal) {
        modal.classList.toggle('search-scope-global', isGlobal);
        modal.classList.toggle('search-scope-sessions', !isGlobal);
    }
    if (types) {
        types.classList.toggle('hidden', !isGlobal);
    }
    if (title) {
        title.textContent = isGlobal ? '全局搜索' : '搜索会话';
    }
    if (subtitle) {
        subtitle.textContent = isGlobal ? '搜索会话、任务和工作流。' : '搜索会话标题、消息内容与标签。';
    }

    document.querySelectorAll('[data-global-search-type]').forEach(button => {
        const isActive = button.dataset.globalSearchType === globalSearchType;
        button.classList.toggle('active', isActive);
        button.setAttribute('aria-selected', isActive ? 'true' : 'false');
        button.tabIndex = isActive ? 0 : -1;
    });
    sessionScope?.classList.toggle('hidden', globalSearchType !== 'sessions');
    document.getElementById('session-tag-tools')?.classList.toggle('hidden', globalSearchType !== 'sessions');
    if (input) {
        input.placeholder = {
            sessions: '搜索会话标题、消息内容，或输入 #标签',
            tasks: '搜索任务名称、目标或文件名',
            workflows: '搜索工作流名称、说明或版本'
        }[globalSearchType];
        input.setAttribute('aria-label', input.placeholder);
    }
    if (clearButton) clearButton.classList.toggle('hidden', !String(input?.value || '').length);
}

function setGlobalSearchType(type = 'sessions') {
    if (globalSearchScope !== 'global') {
        globalSearchType = 'sessions';
    } else {
        globalSearchType = ['sessions', 'tasks', 'workflows'].includes(type) ? type : 'sessions';
    }
    globalSearchRequestId += 1;
    if (globalSearchType !== 'sessions' && sessionBatchMode) setSessionBatchMode(false);
    updateGlobalSearchUi();
    refreshSessionSearchResults();
}

window.Pivot.exposeModule('sidebar.search', {
    setType: setGlobalSearchType,
    open: openSessionSearchModal,
    close: closeSessionSearchModal,
    refresh: refreshSessionSearchResults,
    scheduleRefresh: scheduleSessionSearchResults,
    loadMoreTasks: () => loadGlobalTaskSearchResults({ more: true }),
    setBatchMode: setSessionBatchMode,
    batchAction: runBatchTagAction
});

function refreshSessionSearchResults() {
    clearTimeout(sessionSearchTimer);
    sessionSearchTimer = null;
    return loadSessionSearchResults();
}

function scheduleSessionSearchResults() {
    clearTimeout(sessionSearchTimer);
    sessionSearchTimer = setTimeout(() => {
        sessionSearchTimer = null;
        loadSessionSearchResults();
    }, 240);
}

async function loadSessionSearchResults() {
    updateGlobalSearchUi();
    if (globalSearchType === 'tasks') return loadGlobalTaskSearchResults();
    if (globalSearchType === 'workflows') return loadGlobalWorkflowSearchResults();
    return loadSessionOnlySearchResults();
}

function openSessionSearchModal(prefill = '', options = {}) {
    const opts = typeof prefill === 'object' && prefill !== null ? prefill : options;
    const queryStr = typeof prefill === 'string' ? prefill : (opts.query || '');
    const currentWorkspace = document.body?.dataset.activeWorkspace || 'chat';
    globalSearchScope = opts.scope || (currentWorkspace === 'personal' ? 'global' : 'sessions');

    const { modal, input, openButton } = getSessionSearchEls();
    if (!modal) return;
    lastSearchFocusElement = document.activeElement && document.activeElement !== document.body
        ? document.activeElement
        : openButton;
    globalSearchType = globalSearchScope === 'global' && opts.type === 'tasks' ? 'tasks' : 'sessions';
    sessionSearchArchived = false;
    globalSearchRequestId += 1;
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    openButton?.classList.add('active');
    clearTimeout(sessionSearchTimer);
    sessionSearchTimer = null;
    if (input) {
        input.value = queryStr;
        setTimeout(() => input.focus(), 0);
    }
    updateSessionBatchBar();
    updateGlobalSearchUi();
    refreshSessionSearchResults();
}

function closeSessionSearchModal() {
    const { modal, openButton } = getSessionSearchEls();
    if (sessionBatchMode) setSessionBatchMode(false);
    clearTimeout(sessionSearchTimer);
    sessionSearchTimer = null;
    modal?.classList.add('hidden');
    modal?.setAttribute('aria-hidden', 'true');
    openButton?.classList.remove('active');
    globalSearchRequestId += 1;
    if (lastSearchFocusElement && document.contains(lastSearchFocusElement)) lastSearchFocusElement.focus();
    lastSearchFocusElement = null;
}

document.addEventListener('keydown', (event) => {
    const { modal } = getSessionSearchEls();
    if (!modal || modal.classList.contains('hidden')) return;
    if (event.key === 'Escape') {
        event.preventDefault();
        closeSessionSearchModal();
        return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...modal.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter(node => node.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
});

function ensureSessionTagTools() {
    const controls = document.querySelector('.session-search-controls') || document.querySelector('.sidebar-ctrls');
    const batchSlot = document.getElementById('session-batch-slot') || controls;
    if (!controls || !batchSlot) return;
    if (!document.getElementById('session-batch-toggle')) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.id = 'session-batch-toggle';
        toggle.className = 'session-batch-toggle';
        toggle.dataset.sessionBatchToggle = '1';
        toggle.textContent = '批量';
        batchSlot.appendChild(toggle);
    }
    if (document.getElementById('session-tag-tools')) return;
    const tools = document.createElement('div');
    tools.id = 'session-tag-tools';
    tools.className = 'session-tag-tools';
    PivotSafeHtml.setHtml(tools, `
        <div id="session-batch-tags" class="session-batch-tags hidden">
            <span id="session-batch-count">已选择 0 个</span>
            <button type="button" data-session-batch-action="add">添加标签</button>
            <button type="button" data-session-batch-action="remove">移除标签</button>
            <button type="button" data-session-batch-action="replace">替换标签</button>
            <button type="button" data-session-batch-action="clear">取消选择</button>
            <button type="button" data-session-batch-action="done">完成</button>
        </div>
    `);
    controls.insertAdjacentElement('afterend', tools);
}

async function loadSessionTagSummary() {
    // 标签汇总不再常驻显示，避免压缩会话列表空间。
}

function setSessionBatchMode(enabled) {
    sessionBatchMode = Boolean(enabled);
    if (!sessionBatchMode) selectedSessionIds.clear();
    updateSessionBatchBar();
}

function updateSessionBatchBar() {
    ensureSessionTagTools();
    const bar = document.getElementById('session-batch-tags');
    const count = document.getElementById('session-batch-count');
    const list = document.getElementById('session-list');
    const searchResults = document.getElementById('session-search-modal-results');
    const toggle = document.getElementById('session-batch-toggle');
    if (!bar || !count) return;
    count.textContent = `已选择 ${selectedSessionIds.size} 个`;
    bar.classList.toggle('hidden', !sessionBatchMode);
    list?.classList.remove('session-batch-mode');
    searchResults?.classList.toggle('session-batch-mode', sessionBatchMode);
    toggle?.classList.toggle('active', sessionBatchMode);
    if (toggle) toggle.textContent = sessionBatchMode ? '退出' : '批量';
    bar.querySelectorAll('[data-session-batch-action="add"], [data-session-batch-action="remove"], [data-session-batch-action="replace"]').forEach(button => {
        button.disabled = selectedSessionIds.size === 0;
    });
    list?.querySelectorAll('.session-item.selected').forEach(item => item.classList.remove('selected'));
    searchResults?.querySelectorAll('[data-session-select-id]').forEach(input => {
        input.checked = selectedSessionIds.has(String(input.dataset.sessionSelectId || ''));
        input.closest('.session-search-result')?.classList.toggle('selected', input.checked);
    });
}

async function runBatchTagAction(operation) {
    if (operation === 'done') {
        setSessionBatchMode(false);
        return;
    }
    if (operation === 'clear') {
        selectedSessionIds.clear();
        updateSessionBatchBar();
        return;
    }
    if (selectedSessionIds.size === 0) return;
    const tags = await window.Pivot.legacy.showInputPrompt?.({
        title: operation === 'add' ? '添加标签' : (operation === 'remove' ? '移除标签' : '替换标签'),
        message: '多个标签请用逗号分隔',
        placeholder: '项目A, 紧急'
    });
    if (!tags) return;
    const res = await apiFetch(`${API_BASE}/sessions/tags/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionIds: [...selectedSessionIds], operation, tags })
    });
    if (res.ok) {
        selectedSessionIds.clear();
        await window.Pivot.legacy.loadSessions();
        const { modal } = getSessionSearchEls();
        if (modal && !modal.classList.contains('hidden')) await loadSessionSearchResults();
        await loadSessionTagSummary();
        setSessionBatchMode(false);
        showToast('标签已更新');
    }
}
