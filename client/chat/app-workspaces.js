/* 智枢前端主程序 */
// --- 输入框自适应 ---
const userInput = document.getElementById('user-input');
const CHAT_MCP_TOOL_ALLOWLIST_KEY = 'pivot_chat_mcp_tool_allowlist';
const CHAT_MCP_TOOL_MODE_KEY = 'pivot_chat_mcp_tool_mode';
let chatMcpToolsCache = [];
let chatAgentExecutionEnabled = true;
let chatGenericAgentEnabled = false;
let chatApplicationsEnabled = { presentations: true, mindmaps: true, 'official-writing': true, ocr: true, 'pdf-tools': true };

function getChatMode() {
    return 'normal';
}

function applyChatAgentExecutionState() {
    document.dispatchEvent(new window.CustomEvent('pivot:chat-agent-execution-state', {
        detail: {
            enabled: chatAgentExecutionEnabled,
            genericAgentEnabled: chatGenericAgentEnabled,
            applications: { ...chatApplicationsEnabled }
        }
    }));
    return chatAgentExecutionEnabled;
}

async function loadChatModeCapabilities() {
    try {
        const response = await apiFetch(`${API_BASE}/chat/capabilities`, { cache: 'no-store' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || '聊天模式状态读取失败');
        chatAgentExecutionEnabled = data.agentExecutionEnabled !== false;
        chatGenericAgentEnabled = data.chatGenericAgentEnabled === true;
        if (data.applications && typeof data.applications === 'object') {
            chatApplicationsEnabled = { ...chatApplicationsEnabled, ...data.applications };
        }
        window.Pivot.moduleApi('chat.autoRoute').setAvailable?.(data.autoRoute?.enabled !== false);
    } catch (_error) {
        chatAgentExecutionEnabled = true;
        chatGenericAgentEnabled = false;
    }
    applyChatAgentExecutionState();
    return chatAgentExecutionEnabled;
}
function setChatToolsMenuOpen(open) {
    const trigger = document.getElementById('chat-tools-menu-btn');
    const panel = document.getElementById('chat-tools-menu-panel');
    if (!trigger || !panel) return;
    panel.hidden = !open;
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.querySelector('.chat-tools-menu')?.classList.toggle('is-open', open);
    if (!open) {
        document.querySelectorAll('#chat-tools-menu-panel .chat-tool-subpanel').forEach(subpanel => { subpanel.hidden = true; });
        document.querySelectorAll('#chat-tools-menu-panel [aria-expanded="true"]').forEach(button => button.setAttribute('aria-expanded', 'false'));
    }
}
function readChatMcpToolAllowlist() {
    try {
        const stored = localStorage.getItem(CHAT_MCP_TOOL_ALLOWLIST_KEY);
        if (stored === null) return null;
        const parsed = JSON.parse(stored);
        return Array.isArray(parsed) ? [...new Set(parsed.map(value => String(value || '').trim()).filter(Boolean))] : null;
    } catch (e) {
        return null;
    }
}
function getChatMcpToolMode() {
    const storedMode = localStorage.getItem(CHAT_MCP_TOOL_MODE_KEY);
    if (storedMode === 'auto' || storedMode === 'manual') return storedMode;
    return readChatMcpToolAllowlist() === null ? 'auto' : 'manual';
}
function getChatMcpToolAllowlist() {
    if (getChatMcpToolMode() === 'auto') return null;
    return readChatMcpToolAllowlist() || [];
}
function setChatMcpToolMode(mode) {
    const normalizedMode = mode === 'manual' ? 'manual' : 'auto';
    try {
        localStorage.setItem(CHAT_MCP_TOOL_MODE_KEY, normalizedMode);
        if (normalizedMode === 'manual' && readChatMcpToolAllowlist() === null) {
            localStorage.setItem(CHAT_MCP_TOOL_ALLOWLIST_KEY, '[]');
        }
    } catch (e) {}
    renderChatMcpToolFilter();
}
function setChatMcpToolAllowlist(allowlist) {
    try {
        if (allowlist === null) {
            localStorage.removeItem(CHAT_MCP_TOOL_ALLOWLIST_KEY);
            localStorage.setItem(CHAT_MCP_TOOL_MODE_KEY, 'auto');
        } else {
            localStorage.setItem(CHAT_MCP_TOOL_ALLOWLIST_KEY, JSON.stringify(allowlist));
            localStorage.setItem(CHAT_MCP_TOOL_MODE_KEY, 'manual');
        }
    } catch (e) {}
    renderChatMcpToolFilter();
}

function chatMcpToolFullName(tool = {}) {
    return String(tool.fullName || tool.full_name || tool.name || '').trim();
}

function chatMcpToolLabel(tool = {}) {
    const title = String(tool.title || '').trim();
    if (title) return title;
    const name = String(tool.name || chatMcpToolFullName(tool) || '工具');
    return name.split('.').pop().replace(/[_-]+/g, ' ');
}

function updateChatMcpToolSummary() {
    const summary = document.getElementById('chat-mcp-tool-summary');
    const menuCopy = document.querySelector('#chat-mcp-enabled .chat-tool-menu-copy small');
    const allowlist = getChatMcpToolAllowlist();
    const total = chatMcpToolsCache.length;
    const text = allowlist === null
        ? (total ? `${total} 个工具可用，模型按需选择` : '模型将按需选择可用工具')
        : (total ? `已选择 ${allowlist.length} / ${total} 个工具` : `已选择 ${allowlist.length} 个工具`);
    if (summary) summary.textContent = text;
    if (menuCopy) menuCopy.textContent = allowlist === null ? '模型自动按需选择' : `手动限制为 ${allowlist.length} 个工具`;
}

function renderChatMcpToolFilter() {
    const list = document.getElementById('chat-mcp-tool-list');
    const allToggle = document.getElementById('chat-mcp-all-tools');
    if (!list || !allToggle) return;
    const mode = getChatMcpToolMode();
    const allowlist = getChatMcpToolAllowlist();
    const selected = Array.isArray(allowlist) ? allowlist : [];
    const query = String(document.getElementById('chat-mcp-tool-search')?.value || '').trim().toLowerCase();
    const allNames = chatMcpToolsCache.map(chatMcpToolFullName).filter(Boolean);
    allToggle.checked = allNames.length > 0 && allNames.every(name => selected.includes(name));
    allToggle.indeterminate = selected.length > 0 && !allToggle.checked;
    const autoOption = document.getElementById('chat-mcp-mode-auto');
    const manualOption = document.getElementById('chat-mcp-mode-manual');
    const manualControls = document.getElementById('chat-mcp-manual-controls');
    if (autoOption) autoOption.checked = mode === 'auto';
    if (manualOption) manualOption.checked = mode === 'manual';
    if (manualControls) manualControls.hidden = mode !== 'manual';
    PivotSafeHtml.setHtml(list, '');
    const tools = chatMcpToolsCache.filter(tool => {
        if (!query) return true;
        return [chatMcpToolLabel(tool), tool.name, tool.serverName, tool.description]
            .some(value => String(value || '').toLowerCase().includes(query));
    });
    if (!tools.length) {
        const empty = document.createElement('div');
        empty.className = 'chat-tool-subpanel-hint';
        empty.textContent = chatMcpToolsCache.length ? '没有匹配的工具' : '暂无可用工具';
        list.appendChild(empty);
    }
    tools.forEach(tool => {
        const fullName = chatMcpToolFullName(tool);
        const row = document.createElement('label');
        row.className = 'chat-mcp-tool-row';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = fullName;
        checkbox.checked = selected.includes(fullName);
        const copy = document.createElement('span');
        const title = document.createElement('strong');
        title.textContent = chatMcpToolLabel(tool);
        const meta = document.createElement('small');
        meta.textContent = String(tool.serverName || tool.description || fullName);
        copy.append(title, meta);
        row.append(checkbox, copy);
        list.appendChild(row);
    });
    updateChatMcpToolSummary();
    positionChatToolSubpanel(document.getElementById('chat-mcp-subpanel'));
}

function filterChatRagCollectionOptions() {
    const select = document.getElementById('chat-rag-collection-scope');
    const query = String(document.getElementById('chat-rag-scope-search')?.value || '').trim().toLowerCase();
    if (!select) return;
    [...select.options].forEach(option => {
        option.hidden = Boolean(query) && Boolean(option.value) && !String(option.textContent || '').toLowerCase().includes(query);
    });
}

async function loadChatMcpToolFilter() {
    const list = document.getElementById('chat-mcp-tool-list');
    if (list) list.textContent = '正在加载工具...';
    try {
        const res = await apiFetch(API_BASE + '/mcp/tools');
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '工具列表加载失败');
        chatMcpToolsCache = Array.isArray(data.tools) ? data.tools : [];
        renderChatMcpToolFilter();
    } catch (error) {
        if (list) list.textContent = error.message || '工具列表加载失败';
    }
}

function positionChatToolSubpanel(target) {
    if (!target || target.hidden) return;
    target.style.removeProperty('top');
    if (window.matchMedia?.('(max-width: 720px)').matches) return;
    const entry = target.closest('.chat-tool-entry');
    if (!entry) return;
    const viewportHeight = Math.max(document.documentElement?.clientHeight || 0, window.innerHeight || 0);
    if (!viewportHeight) return;
    const viewportMargin = 12;
    const entryRect = entry.getBoundingClientRect();
    const panelRect = target.getBoundingClientRect();
    const viewportTop = Math.max(viewportMargin, Math.min(entryRect.top, viewportHeight - viewportMargin - panelRect.height));
    target.style.top = `${viewportTop - entryRect.top}px`;
}

async function openChatToolSubpanel(tool) {
    const target = document.getElementById(tool === 'rag' ? 'chat-rag-subpanel' : 'chat-mcp-subpanel');
    const trigger = document.querySelector('[data-chat-tool-config="' + tool + '"]');
    if (!target || !trigger) return;
    const shouldOpen = target.hidden;
    document.querySelectorAll('#chat-tools-menu-panel .chat-tool-subpanel').forEach(panel => { panel.hidden = true; });
    document.querySelectorAll('#chat-tools-menu-panel [aria-expanded="true"]').forEach(button => button.setAttribute('aria-expanded', 'false'));
    target.hidden = !shouldOpen;
    trigger.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
    if (!shouldOpen) return;
    positionChatToolSubpanel(target);
    if (tool === 'mcp') await loadChatMcpToolFilter();
    positionChatToolSubpanel(target);
}
function syncChatToolsMenuLabels() {
    document.querySelectorAll('#chat-tools-menu-panel .chat-tool-menu-item').forEach(item => {
        if (item.querySelector('.chat-tool-menu-copy')) return;
        const icon = item.querySelector('.chat-tool-icon, svg');
        if (icon && icon.tagName === 'svg') {
            const wrapper = document.createElement('span');
            wrapper.className = 'chat-tool-menu-icon';
            icon.replaceWith(wrapper);
            wrapper.appendChild(icon);
        }
        const copy = document.createElement('span');
        copy.className = 'chat-tool-menu-copy';
        const strong = document.createElement('strong');
        strong.textContent = item.dataset.menuLabel || (item.id === 'upload-btn' ? '文件和文件夹' : item.id === 'chat-mcp-enabled' ? '工具' : '知识库');
        const small = document.createElement('small');
        small.textContent = item.dataset.menuDescription || item.dataset.tooltip || '';
        copy.append(strong, small);
        item.appendChild(copy);
        if (item.dataset.chatToolToggle) {
            const check = document.createElement('span');
            check.className = 'chat-tool-menu-check';
            check.setAttribute('aria-hidden', 'true');
            item.appendChild(check);
        }
    });
}
function initChatToolsMenu() {
    const trigger = document.getElementById('chat-tools-menu-btn');
    if (!trigger || trigger.dataset.bound === 'true') return;
    trigger.dataset.bound = 'true';
    trigger.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        setChatToolsMenuOpen(document.getElementById('chat-tools-menu-panel')?.hidden !== false);
    });
    document.addEventListener('click', event => {
        if (!event.target.closest('#chat-tools-menu')) setChatToolsMenuOpen(false);
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            setChatToolsMenuOpen(false);
        }
    });
    window.addEventListener('resize', () => {
        document.querySelectorAll('#chat-tools-menu-panel .chat-tool-subpanel:not([hidden])')
            .forEach(positionChatToolSubpanel);
    });
    document.querySelectorAll('[data-chat-tool-config]').forEach(button => {
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            openChatToolSubpanel(button.dataset.chatToolConfig);
        });
    });
    document.getElementById('chat-mcp-tool-search')?.addEventListener('input', renderChatMcpToolFilter);
    document.querySelectorAll('input[name="chat-mcp-mode"]').forEach(option => {
        option.addEventListener('change', event => {
            if (event.target.checked) setChatMcpToolMode(event.target.value);
        });
    });
    document.getElementById('chat-mcp-all-tools')?.addEventListener('change', event => {
        const allNames = chatMcpToolsCache.map(chatMcpToolFullName).filter(Boolean);
        setChatMcpToolAllowlist(event.target.checked ? allNames : []);
    });
    document.getElementById('chat-mcp-tool-list')?.addEventListener('change', event => {
        if (!event.target.matches('input[type="checkbox"]')) return;
        const current = getChatMcpToolAllowlist();
        const selected = new Set(Array.isArray(current) ? current : []);
        if (event.target.checked) selected.add(event.target.value);
        else selected.delete(event.target.value);
        setChatMcpToolAllowlist([...selected]);
    });
    document.getElementById('chat-rag-scope-search')?.addEventListener('input', filterChatRagCollectionOptions);
    document.querySelectorAll('[data-chat-tool-reset]').forEach(button => {
        button.addEventListener('click', async event => {
            event.preventDefault();
            const tool = button.dataset.chatToolReset;
            if (tool === 'mcp') {
                setChatMcpToolAllowlist(null);
                return;
            }
            const collection = document.getElementById('chat-rag-collection-scope');
            const tag = document.getElementById('chat-rag-tag-scope');
            const search = document.getElementById('chat-rag-scope-search');
            window.Pivot.moduleApi('chat.autoRoute').setRagPreference?.('auto');
            setChatToolToggleState(document.getElementById('chat-rag-enabled'), false, { refreshReadiness: false });
            if (collection) collection.value = '';
            if (tag) tag.value = '';
            if (search) search.value = '';
            filterChatRagCollectionOptions();
            window.Pivot.moduleApi('chat.autoRoute').syncState?.();
            await window.Pivot.legacy.handleRagCollectionScopeChange?.('chat');
            window.Pivot.legacy.updateChatToolReadiness?.({ silent: true });
        });
    });
    document.querySelectorAll('[data-chat-tool-done]').forEach(button => {
        button.addEventListener('click', event => {
            event.preventDefault();
            openChatToolSubpanel(button.dataset.chatToolDone);
        });
    });
    syncChatToolsMenuLabels();
    updateChatMcpToolSummary();
    applyChatAgentExecutionState();
    window.Pivot.moduleApi('chat.autoRoute').syncState?.();
}
initChatToolsMenu();
document.addEventListener('DOMContentLoaded', initChatToolsMenu);
if (typeof currentUser !== 'undefined' && currentUser) {
    loadChatModeCapabilities().catch(() => {});
}
document.addEventListener('pivot:app-shown', () => {
    loadChatModeCapabilities().catch(() => {});
});
window.Pivot.exposeModule('chat.inputMenu', {
    isAutoRouteAvailable: () => window.Pivot.moduleApi('chat.autoRoute').isAvailable?.() !== false,
    getAutoRouteEnabled: () => window.Pivot.moduleApi('chat.autoRoute').getAutoRouteEnabled?.() !== false,
    getRagPreference: () => window.Pivot.moduleApi('chat.autoRoute').getRagPreference?.() || 'auto',
    getRouteOverrides: prompt => window.Pivot.moduleApi('chat.autoRoute').getOverrides?.(prompt) || {},
    clearRouteOverrides: () => window.Pivot.moduleApi('chat.autoRoute').clearOverrides?.(),
    enableMcpFromRouteTrace: () => window.Pivot.moduleApi('chat.autoRoute').enableMcpFromRouteTrace?.(),
    getMcpToolAllowlist: getChatMcpToolAllowlist,
    getChatMode,
    isAgentExecutionEnabled: () => chatAgentExecutionEnabled,
    isChatGenericAgentEnabled: () => chatGenericAgentEnabled,
    isStandaloneApplicationEnabled: id => { const appId = String(id || '').trim().toLowerCase(); return !appId || chatApplicationsEnabled[appId] !== false; },
    setOpen: setChatToolsMenuOpen
});
window.Pivot.legacy.resizeUserInput = () => {
    const uxComposer = window.Pivot.moduleApi?.('chat.uxComposer');
    if (typeof uxComposer?.resizeComposerInput === 'function') return uxComposer.resizeComposerInput();
    if (!userInput) return;
    userInput.style.height = 'auto';
    userInput.style.height = `${Math.min(Math.max(userInput.scrollHeight, 50), 240)}px`;
};
userInput?.addEventListener('input', window.Pivot.legacy.resizeUserInput);
userInput && (userInput.onkeydown = (e) => {
    if (e.defaultPrevented) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const raw = String(userInput.value || '').trim();
        if (chatGenericAgentEnabled && /^\/task\s+.+/i.test(raw)) {
            window.Pivot.moduleApi('chat.taskSuggestion').promoteFromInput?.();
            return;
        }
        if (chatGenericAgentEnabled && raw && !raw.startsWith('/') && window.Pivot.moduleApi?.('chat.workspaceStatus')?.hasBinding?.()) {
            userInput.value = `/task @workspace ${raw}`;
            window.Pivot.moduleApi('chat.taskSuggestion').promoteFromInput?.();
            return;
        }
        window.Pivot.legacy.sendMessage();
    }
});

const CHAT_TOOL_TOGGLE_STORAGE = {
    rag: 'pivot_chat_rag_enabled',
    mcp: 'pivot_chat_mcp_enabled'
};

const CHAT_TOOL_STATUS_COPY = {
    rag: {
        label: '知识库',
        ready: '已打开，优先检索资料。',
        checking: '检查中',
        empty: '暂无就绪资料',
        loading: '索引中',
        error: '资料索引失败',
        offline: '状态未确认',
        action: '打开知识库'
    },
    mcp: {
        label: '工具库',
        ready: '已打开，可按需调用。',
        checking: '检查中',
        empty: '暂无可用工具',
        loading: '检查中',
        error: '状态异常',
        offline: '状态未确认',
        action: '打开工具库'
    }
};

function findChatToolToggle(target) {
    let node = target;
    while (node && node !== document) {
        if (node.matches?.('[data-chat-tool-toggle], #chat-rag-enabled, #chat-mcp-enabled, .chat-tool-toggle')) return node;
        node = node.parentElement || node.parentNode;
    }
    return null;
}

function getChatToolName(button) {
    if (!button) return '';
    return button.dataset?.chatToolToggle || (button.id === 'chat-rag-enabled' || button.querySelector?.('#chat-rag-enabled') ? 'rag' : '') || (button.id === 'chat-mcp-enabled' || button.querySelector?.('#chat-mcp-enabled') ? 'mcp' : '');
}

function syncChatRagScopeControls() {
    // 聊天页默认走自适应路由。此处的隐藏 select 仅供 @ 指定、历史恢复和
    // 既有 RAG 数据加载兼容使用，不能重新暴露为输入区一级控制项。
    document.body?.classList.add('chat-rag-scope-open');
}

function setChatToolToggleState(button, enabled, { refreshReadiness = true } = {}) {
    if (!button) return;
    const tool = getChatToolName(button);
    const target = button.matches?.('.chat-tool-toggle') ? button : button.closest?.('.chat-tool-toggle') || button;
    const nestedInput = target.querySelector?.('input[type="checkbox"][id^="chat-"]');
    if ('checked' in button) button.checked = enabled;
    if (target !== button && 'checked' in target) target.checked = enabled;
    if (nestedInput) nestedInput.checked = enabled;
    target.dataset.enabled = enabled ? 'true' : 'false';
    target.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    target.classList.toggle('is-active', enabled);
    button.dataset.enabled = enabled ? 'true' : 'false';
    button.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    button.classList.toggle('is-active', enabled);
    if (tool === 'rag') { syncChatRagScopeControls(); window.Pivot.moduleApi('chat.autoRoute').syncState?.(); }
    if (refreshReadiness) window.Pivot.legacy.updateChatToolReadiness?.({ silent: true });
}

function syncChatToolToggles() {
    document.querySelectorAll('[data-chat-tool-toggle], #chat-rag-enabled, #chat-mcp-enabled').forEach(button => setChatToolToggleState(button, CHAT_TOOL_TOGGLE_STORAGE[getChatToolName(button)] ? localStorage.getItem(CHAT_TOOL_TOGGLE_STORAGE[getChatToolName(button)]) === 'true' : button.dataset.enabled === 'true', { refreshReadiness: false }));
    syncChatRagScopeControls();
    window.Pivot.moduleApi('chat.autoRoute').syncState?.();
    if (typeof window.Pivot.legacy.updateChatToolReadiness === 'function') window.Pivot.legacy.updateChatToolReadiness({ silent: true });
}

function getEnabledChatTools() {
    return Object.keys(CHAT_TOOL_TOGGLE_STORAGE).filter(tool => {
        const button = document.querySelector(`[data-chat-tool-toggle="${tool}"]`);
        return button?.dataset.enabled === 'true' || button?.getAttribute('aria-pressed') === 'true' || button?.checked === true;
    });
}

function buildChatToolStatusItem({ tool, tone, text, action }) {
    const item = document.createElement('span');
    item.className = `chat-tool-status-item is-${tone || 'ready'}`;
    const label = document.createElement('strong');
    label.textContent = CHAT_TOOL_STATUS_COPY[tool]?.label || tool;
    const message = document.createElement('span');
    message.textContent = text;
    message.title = text;
    item.append(label, message);
    if (action) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.chatToolStatusAction = tool;
        button.textContent = CHAT_TOOL_STATUS_COPY[tool]?.action || '打开';
        item.appendChild(button);
    }
    return item;
}

function renderChatToolStatus(items = []) {
    const status = document.getElementById('chat-tool-status');
    if (!status) return;
    const ragStatus = document.getElementById('chat-rag-readiness');
    const ragItem = items.find(item => item.tool === 'rag');
    if (ragStatus) {
        ragStatus.className = `chat-tool-subpanel-status is-${ragItem?.tone || 'muted'}`;
        ragStatus.textContent = ragItem?.text || '启用知识库后可查看可用资料';
    }
    const visibleItems = items.filter(item => !['rag', 'mcp'].includes(item.tool));
    PivotSafeHtml.setHtml(status, '');
    status.classList.toggle('hidden', visibleItems.length === 0);
    status.classList.toggle('has-warning', visibleItems.some(item => item.tone === 'warning'));
    status.classList.toggle('has-error', visibleItems.some(item => item.tone === 'error'));
    visibleItems.forEach(item => status.appendChild(buildChatToolStatusItem(item)));
}

function getSelectedOptionCleanLabel(select) {
    if (!select || !select.value) return '';
    return String(select.selectedOptions?.[0]?.textContent || '').replace(/\s*\(\d+\)\s*$/, '').trim();
}

function getChatRagScopeLabel() {
    return [
        getSelectedOptionCleanLabel(document.getElementById('chat-rag-collection-scope')),
        getSelectedOptionCleanLabel(document.getElementById('chat-rag-tag-scope'))
    ].filter(Boolean).join(' / ');
}

function buildChatRagSummaryUrl() {
    const scope = window.Pivot.legacy.getRagScopeSelection?.('chat') || {};
    const params = new URLSearchParams();
    if (scope.collectionId) params.set('collectionId', String(scope.collectionId));
    const tag = Array.isArray(scope.tagNames) ? scope.tagNames[0] : '';
    if (tag) params.set('tag', tag);
    const query = params.toString();
    return `${API_BASE}/rag/summary${query ? `?${query}` : ''}`;
}

function formatChatRagReadinessText(count) {
    const prefix = getChatRagScopeLabel();
    const text = `${count} \u4efd\u8d44\u6599\u53ef\u7528`;
    return prefix ? `${prefix}\uff1a${text}` : text;
}

async function fetchChatToolReadiness(tool) {
    if (tool === 'rag') {
        const res = await apiFetch(buildChatRagSummaryUrl());
        if (!res.ok) throw new Error('知识库状态获取失败');
        const summary = await res.json();
        const ready = Number(summary.readyEnabled ?? summary.ready ?? 0);
        const processing = Number(summary.processing || 0);
        const error = Number(summary.error || 0);
        if (ready > 0) return { tone: 'ready', text: formatChatRagReadinessText(ready) };
        if (processing > 0) return { tone: 'warning', text: CHAT_TOOL_STATUS_COPY.rag.loading, action: true };
        if (error > 0) return { tone: 'error', text: CHAT_TOOL_STATUS_COPY.rag.error, action: true };
        return { tone: 'warning', text: CHAT_TOOL_STATUS_COPY.rag.empty, action: true };
    }

    if (tool === 'mcp') {
        const res = await apiFetch(`${API_BASE}/mcp/tools`);
        if (!res.ok) throw new Error('工具库状态获取失败');
        const data = await res.json();
        chatMcpToolsCache = Array.isArray(data.tools) ? data.tools : [];
        const count = chatMcpToolsCache.length;
        renderChatMcpToolFilter();
        if (count > 0) return { tone: 'ready', text: `${count} 个工具可用` };
        return { tone: 'warning', text: CHAT_TOOL_STATUS_COPY.mcp.empty, action: true };
    }

    return null;
}

let chatToolReadinessRequestId = 0;

async function updateChatToolReadiness({ silent = false } = {}) {
    const enabledTools = getEnabledChatTools();
    if (!enabledTools.length) {
        renderChatToolStatus([]);
        return;
    }

    const requestId = ++chatToolReadinessRequestId;
    if (!silent) {
        renderChatToolStatus(enabledTools.map(tool => ({
            tool,
            tone: 'ready',
            text: CHAT_TOOL_STATUS_COPY[tool]?.checking || '正在检查状态。'
        })));
    }

    const readiness = await Promise.all(enabledTools.map(async tool => {
        try {
            const item = await fetchChatToolReadiness(tool);
            return { tool, ...item };
        } catch (e) {
            return {
                tool,
                tone: 'warning',
                text: CHAT_TOOL_STATUS_COPY[tool]?.offline || '状态暂时无法确认。',
                action: true
            };
        }
    }));

    if (requestId === chatToolReadinessRequestId) renderChatToolStatus(readiness);
}

async function toggleChatTool(button) {
    const tool = getChatToolName(button);
    const storageKey = CHAT_TOOL_TOGGLE_STORAGE[tool];
    const enabled = button.dataset.enabled !== 'true' && button.getAttribute('aria-pressed') !== 'true' && button.checked !== true;
    button.dataset.lastToggleAt = String(Date.now());
    if (tool === 'mcp' && enabled) {
        const confirmed = await (window.Pivot.legacy.ensureChatMcpConsent?.() || Promise.resolve(true));
        if (!confirmed) {
            setChatToolToggleState(button, false);
            if (storageKey) localStorage.setItem(storageKey, 'false');
            return;
        }
    }
    if (tool === 'rag') window.Pivot.moduleApi('chat.autoRoute').setRagPreference?.(enabled ? 'enabled' : 'disabled');
    setChatToolToggleState(button, enabled);
    if (storageKey) localStorage.setItem(storageKey, enabled ? 'true' : 'false');
    await updateChatToolReadiness();
}
async function handleChatToolToggleEvent(event) {
    const button = findChatToolToggle(event.target);
    if (!button || button.disabled) return;
    if (event.type === 'click' && Date.now() - Number(button.dataset.lastToggleAt || 0) < 450) {
        event.preventDefault();
        event.stopPropagation();
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    await toggleChatTool(button);
}

syncChatToolToggles();
document.addEventListener('DOMContentLoaded', syncChatToolToggles);
window.addEventListener('pageshow', syncChatToolToggles);
document.addEventListener('pointerdown', handleChatToolToggleEvent, true);
document.addEventListener('click', handleChatToolToggleEvent, true);
document.addEventListener('click', (event) => {
    const action = event.target.closest('[data-chat-tool-status-action]');
    if (!action) return;
    event.preventDefault();
    const tool = action.dataset.chatToolStatusAction;
    if (tool === 'rag') window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.();
    if (tool === 'mcp') window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench?.();
});
document.addEventListener('change', async (event) => {
    if (event.target?.id === 'chat-rag-collection-scope') {
        if (typeof window.Pivot.legacy.handleRagCollectionScopeChange === 'function') {
            await window.Pivot.legacy.handleRagCollectionScopeChange('chat');
        } else {
            window.Pivot.legacy.updateChatToolReadiness?.({ silent: true });
        }
        return;
    }
    if (event.target?.id !== 'chat-rag-tag-scope') return;
    window.Pivot.legacy.updateChatToolReadiness?.({ silent: true });
});
window.Pivot.legacy.setChatToolToggleState = setChatToolToggleState;
window.Pivot.legacy.syncChatToolToggles = syncChatToolToggles;
window.Pivot.legacy.syncChatRagScopeControls = syncChatRagScopeControls;
window.Pivot.legacy.updateChatToolReadiness = updateChatToolReadiness;
updateChatToolReadiness({ silent: true });

const MAIN_WORKSPACE_STORAGE_KEY = 'pivot_active_workspace';
const RETURN_WORKSPACE_STORAGE_KEY = 'pivot_return_workspace';
const SETTINGS_TAB_STORAGE_KEY = 'pivot_settings_tab';
const ACTIVE_CHAT_SESSION_STORAGE_KEY = 'pivot_active_chat_session';
const PRINT_WORKSPACE_SESSION_KEY = 'pivot_print_session';
const RESTORABLE_WORKSPACES = new Set(['personal', 'chat', 'apps', 'agent', 'agent-dag', 'knowledge', 'mcp', 'manual', 'settings', 'print']);

const WORKSPACE_SCRIPT_GROUPS = {
    apps: [
        '/chat/share-target-tree.js', '/chat/share-collaborators-dialog.js',
        '/common/official-writing-document.js', '/common/official-writing-format.js', '/chat/apps-workbench-core.js', '/chat/apps-workbench-availability.js',
        '/chat/apps-workbench-library.js', '/chat/apps-workbench-library-ui.js',
        '/chat/apps-workbench-surface.js', '/chat/apps-workbench-history.js', '/chat/apps-workbench-editor.js', '/chat/apps-workbench-suggestions.js',
        '/chat/apps-workbench-proofread.js', '/chat/apps-workbench-ai.js', '/chat/apps-workbench-rewrite.js',
        '/chat/apps-workbench-pdf-preview.js', '/chat/apps-workbench-export.js', '/chat/apps-workbench-materials.js', '/chat/apps-workbench-attachments.js', '/chat/apps-workbench-rag.js', '/chat/apps-workbench-product.js'
    ],
    agent: [
        '/chat/share-collaborators-dialog.js',
        '/chat/dag-definition.js', '/chat/dag-editor-history.js', '/chat/dag-core.js', '/chat/dag-render.js', '/chat/dag-node-presets.js', '/chat/dag-interaction.js',
        '/chat/dag-toolbar-tools.js', '/chat/dag-toolbar-db.js', '/chat/dag-toolbar.js', '/chat/dag-toolbar-field-overrides.js',
        '/chat/dag-toolbar-fields.js', '/chat/dag-wizard-db.js', '/chat/dag-query-builder.js', '/chat/dag-wizard-input.js',
        '/chat/dag-wizard-fields.js', '/chat/dag-wizard-special-fields.js', '/chat/dag-wizard-report-assist.js', '/chat/dag-wizard-stats.js', '/chat/dag-wizard.js', '/chat/dag-variable-picker.js', '/chat/dag-timeline-waterfall.js', '/chat/dag-governance.js', '/chat/dag-readiness.js', '/chat/dag-empty-canvas.js', '/chat/dag-inspector-special-fields.js', '/chat/dag-inspector-testing.js', '/chat/dag-inspector-json-editor.js', '/chat/dag-inspector-runtime-actions.js', '/chat/dag-inspector.js',
        '/chat/dag-timeline-source.js', '/chat/agent-dag-node-library.js', '/chat/agents-dag-editor.js', '/chat/agents.js', '/chat/agent-run-renderers.js',
        '/chat/agent-run-utils.js', '/chat/agent-run-detail-loader.js', '/chat/agent-control-plane-recovery.js', '/chat/agent-run-tool-labels.js', '/chat/agent-run-embed-renderers.js', '/chat/agent-run-step-renderers.js', '/chat/agent-run-visuals.js',
        '/chat/agent-run-loaders.js', '/chat/agent-run-dag-focus.js', '/chat/agent-run-invocations.js', '/chat/agent-run-personal-context.js', '/chat/agent-run-status-views.js', '/chat/agent-run-trace-view.js', '/chat/agent-run-detail.js', '/chat/agent-runtime-packs-console.js', '/chat/agent-personal-experience.js', '/chat/agent-profile-preferences.js', '/chat/agent-run-diagnostics.js', '/chat/agent-delegation-role-policies-ui.js', '/chat/agent-lifecycle-hook-packages-ui.js', '/chat/agent-acceptance-evidence-ui.js', '/chat/agent-quality-metrics.js', '/chat/agent-skill-parameters.js', '/chat/agent-harness.js',
        '/chat/agent-skill-management.js', '/chat/agent-skill-import.js', '/chat/agent-run-realtime.js', '/chat/agent-run-actions.js', '/chat/agent-runs-list.js',
        '/chat/agent-workflow-library.js', '/chat/workflow-trigger-config.js', '/chat/agent-automation-resources.js', '/chat/agent-workflow-versions.js',
        '/chat/agent-workflow-editor.js', '/chat/agent-workflow-core.js', '/chat/agent-workflow-runners.js', '/chat/agent-workflows.js',
        '/chat/agent-templates.js', '/chat/agent-schedules.js', '/chat/agent-workflow-schedules.js', '/chat/agent-artifacts.js',
        '/chat/agent-evaluations.js', '/chat/workflow-product-bridge.js', '/chat/workflow-product-templates.js',
        '/chat/workflow-draft-store.js', '/chat/workflow-tabular-fields.js', '/chat/workflow-product-data-fields.js', '/chat/workflow-product-results.js', '/chat/workflow-product-run-form.js',
        '/chat/workflow-product-release.js', '/chat/workflow-product-workspace.js', '/chat/workflow-product-authoring.js'
    ],
    knowledge: [
        '/chat/knowledge-product-evaluation.js', '/chat/knowledge-product-versions.js', '/chat/knowledge-product.js', '/chat/knowledge-wiki.js',
        '/chat/rag-graph-layout.js', '/chat/rag-graph-render.js', '/chat/rag-graph-ui.js',
        '/chat/rag.js', '/chat/rag-graph-controller.js'
    ],
    mcp: [
        '/chat/share-collaborators-dialog.js',
        '/chat/tool-policy.js', '/chat/mcp-workbench-common.js', '/chat/mcp-workbench-local-auth.js',
        '/chat/mcp-workbench-credentials.js', '/chat/workflow-trigger-config.js', '/chat/agent-automation-resources.js',
        '/chat/mcp-workbench-form.js', '/chat/mcp-workbench-operations.js', '/chat/mcp-workbench-product.js', '/chat/mcp-workbench-actions.js', '/chat/mcp-workbench-api-operations.js', '/chat/mcp-workbench-main.js'
    ]
};
// 工作流编排器复用 Agent 脚本，但 DOM 根节点独立。此前只加载 agent 模板后
// 就切换到 agent-dag，导致原面板隐藏而目标面板不存在，页面呈现为空白。
const WORKSPACE_MARKUP_DEPENDENCIES = Object.freeze({
    'agent-dag': ['agent', 'agent-dag']
});
const WORKSPACE_SCRIPT_GROUP_ALIASES = Object.freeze({
    'agent-dag': 'agent'
});
const LAZY_WORKSPACE_OPENERS = Object.freeze({
    apps: 'openAppsWorkbench',
    agent: 'openAgentWorkbench',
    'agent-dag': 'openAgentDagWorkbench',
    knowledge: 'openKnowledgeWorkbench',
    mcp: 'openMcpWorkbench',
    settings: 'openAdminPanel'
});
const WORKSPACE_PANEL_IDS = Object.freeze({
    personal: 'personal-workbench-modal',
    chat: 'chat-workspace-view',
    apps: 'apps-workbench-modal',
    agent: 'agent-workbench-modal',
    'agent-dag': 'agent-dag-workbench-modal',
    knowledge: 'knowledge-workbench-modal',
    mcp: 'mcp-workbench-modal',
    manual: 'manual-workbench-modal',
    print: 'print-workbench-modal',
    settings: 'admin-container'
});
const AUTOMATION_WORKSPACES = Object.freeze(['agent', 'agent-dag']);
function showWorkspaceWithStyleGate(...args) { return (window.Pivot.moduleApi?.('workspaces.styleLoader')?.showWorkspaceWithStyleGate || showMainWorkspace)(...args); }
function prewarmAutomationWorkspaces(...args) { return window.Pivot.moduleApi?.('workspaces.styleLoader')?.prewarmAutomationWorkspaces?.(...args); }
const workspaceLoadPromises = {};

async function ensureWorkspaceScripts(name) {
    const ensureMarkup = window.Pivot.moduleApi?.('workspaces.templateLoader')?.ensureWorkspaceMarkup;
    if (typeof ensureMarkup !== 'function') throw new Error('工作区模板加载器尚未就绪');
    // 样式资源不可成为功能入口的单点阻塞：首帧只给它一个短暂就绪窗口，
    // 代理、缓存或升级短暂不一致时仍会按时挂载模板与交互脚本。
    const styleLoader = window.Pivot.moduleApi?.('workspaces.styleLoader');
    let stylesReady = Promise.resolve(false);
    if (typeof styleLoader?.waitForWorkspaceStyles === 'function') {
        stylesReady = styleLoader.waitForWorkspaceStyles(name).then(loaded => {
            if (!loaded) console.warn(`工作区 ${name} 样式未在首帧窗口内就绪，已继续挂载功能入口。`);
            return loaded;
        });
    } else if (typeof styleLoader?.ensureWorkspaceStyles === 'function') {
        stylesReady = styleLoader.ensureWorkspaceStyles(name).then(() => true).catch(error => {
            console.warn(`工作区 ${name} 样式加载失败，已保持功能可用：`, error);
            return false;
        });
    } else {
        console.warn(`工作区 ${name} 样式加载器未就绪，已继续挂载功能入口。`);
    }
    const markupNames = WORKSPACE_MARKUP_DEPENDENCIES[name] || [name];
    for (const markupName of markupNames) await ensureMarkup(markupName);
    const scriptGroup = WORKSPACE_SCRIPT_GROUP_ALIASES[name] || name;
    if (!WORKSPACE_SCRIPT_GROUPS[scriptGroup]) return;
    if (!workspaceLoadPromises[scriptGroup]) {
        workspaceLoadPromises[scriptGroup] = (window.Pivot?.loadScripts
            ? window.Pivot.loadScripts(WORKSPACE_SCRIPT_GROUPS[scriptGroup])
            : Promise.reject(new Error(`无法加载 ${name} 工作区脚本`)))
            .catch(error => {
                delete workspaceLoadPromises[scriptGroup];
                throw error;
            });
    }
    await workspaceLoadPromises[scriptGroup];
    await stylesReady;
}

window.Pivot.legacy.ensureWorkspaceScripts = ensureWorkspaceScripts;

function getStoredSessionValue(key) {
    try {
        return sessionStorage.getItem(key) || '';
    } catch (e) {
        return '';
    }
}

function setStoredSessionValue(key, value) {
    try {
        sessionStorage.setItem(key, value);
    } catch (e) {
        // 浏览器禁用 sessionStorage 时仅退回默认入口。
    }
}

function removeStoredSessionValue(key) {
    try { sessionStorage.removeItem(key); } catch (e) {}
}

window.Pivot.legacy.getStoredMainWorkspace = function() {
    const view = getStoredSessionValue(MAIN_WORKSPACE_STORAGE_KEY);
    return RESTORABLE_WORKSPACES.has(view) ? view : 'personal';
};

window.Pivot.legacy.getReturnWorkspace = function() {
    const stored = getStoredSessionValue(RETURN_WORKSPACE_STORAGE_KEY);
    return ['personal', 'chat'].includes(stored) ? stored : 'personal';
};

function returnFromWorkspace(fallback = 'personal') {
    const target = window.Pivot.legacy.getReturnWorkspace?.() || fallback;
    return showMainWorkspace(target);
}

window.Pivot.legacy.persistSettingsTab = tab => { if (tab) setStoredSessionValue(SETTINGS_TAB_STORAGE_KEY, tab); };
window.Pivot.legacy.getStoredSettingsTab = () => getStoredSessionValue(SETTINGS_TAB_STORAGE_KEY);
window.Pivot.legacy.persistActiveChatSession = sessionId => { if (!sessionId) return removeStoredSessionValue(ACTIVE_CHAT_SESSION_STORAGE_KEY); setStoredSessionValue(ACTIVE_CHAT_SESSION_STORAGE_KEY, String(sessionId)); };
window.Pivot.legacy.getStoredActiveChatSession = () => getStoredSessionValue(ACTIVE_CHAT_SESSION_STORAGE_KEY);
window.Pivot.legacy.persistPrintWorkspaceSession = sessionId => { if (!sessionId) return removeStoredSessionValue(PRINT_WORKSPACE_SESSION_KEY); setStoredSessionValue(PRINT_WORKSPACE_SESSION_KEY, String(sessionId)); };
window.Pivot.legacy.getStoredPrintWorkspaceSession = () => getStoredSessionValue(PRINT_WORKSPACE_SESSION_KEY);

let workspaceRestoreDepth = 0;
let hasExplicitWorkspaceNavigation = false;

function getChatMessageLink() {
    const query = new URLSearchParams(window.location.search);
    const sessionId = query.get('session') || '';
    const messageId = Number(query.get('message'));
    return /^[a-z0-9_-]{1,128}$/i.test(sessionId) && Number.isSafeInteger(messageId) && messageId > 0
        ? { sessionId, messageId } : null;
}

function showMainWorkspace(view = 'personal') {
    const current = document.body?.dataset.activeWorkspace;
    if (current === 'apps' && view !== 'apps' && window.Pivot.moduleApi('apps.transcription')?.leave?.() === false) return current;
    if (!workspaceRestoreDepth) hasExplicitWorkspaceNavigation = true;
    if (view !== 'apps') ['apps.mindmaps', 'apps.modeling3d', 'apps.codeWorkspace'].forEach(id => window.Pivot.moduleApi(id)?.suspend?.());
    const target = ['personal', 'chat', 'apps', 'agent', 'agent-dag', 'knowledge', 'mcp', 'manual', 'print', 'settings'].includes(view) ? view : 'personal';
    if (target !== 'agent-dag') window.Pivot.moduleApi('agent.workflowExperience')?.closeStart?.({ restoreFocus: false });
    if (['personal', 'chat'].includes(target)) {
        setStoredSessionValue(RETURN_WORKSPACE_STORAGE_KEY, target);
    } else if (current && ['personal', 'chat'].includes(current)) {
        setStoredSessionValue(RETURN_WORKSPACE_STORAGE_KEY, current);
    }
    if (current === 'apps' && target !== 'apps') {
        void window.Pivot.moduleApi('apps.officialWriting')?.suspend?.();
        window.Pivot.legacy.PivotDataAnalysis?.resetAiWorkspace?.();
    }
    if (current === 'chat' && target !== 'chat') {
        window.Pivot.moduleApi('chat.voicePlatform')?.cancelLoad?.();
        window.Pivot.moduleApi('chat.uxInteractions')?.closeCitationDrawer?.({ restoreFocus: false });
        window.Pivot.moduleApi('chat.uxAdvanced')?.setOutlineOpen?.(false, { restoreFocus: false });
    }
    const chatContainer = document.querySelector('.chat-container');
    const isFullWorkspace = target !== 'chat';
    const viewMap = WORKSPACE_PANEL_IDS;
    const targetPanel = document.getElementById(viewMap[target]);
    const lazyOpener = LAZY_WORKSPACE_OPENERS[target];
    if (isFullWorkspace && lazyOpener && !targetPanel) {
        // 不允许先隐藏当前面板再显示一个尚未挂载的目标面板。所有懒加载工作区
        // 必须回到标准入口，由入口完成模板、脚本和数据初始化。
        const openWorkspace = window.Pivot.moduleApi?.('workspaces.navigation')?.[lazyOpener];
        if (typeof openWorkspace === 'function') return openWorkspace(target === 'settings' ? { restore: true } : {});
        console.warn(`工作区 ${target} 尚未挂载，已保留当前页面。`);
        return current || 'personal';
    }
    if (current === 'knowledge' && target !== 'knowledge') window.Pivot.moduleApi('rag.documents')?.onWorkspaceClose?.();
    if (isFullWorkspace && chatContainer) {
        if (targetPanel && targetPanel.parentElement !== chatContainer) {
            chatContainer.appendChild(targetPanel);
        }
    }
    Object.entries(viewMap).forEach(([key, id]) => {
        const panel = document.getElementById(id);
        if (!panel) return;
        const visible = key === target;
        if (!visible) {
            const moveFocus = window.Pivot.moduleApi?.('workspaces.accessibility')?.moveFocusOutsideHiddenWorkspace;
            if (typeof moveFocus === 'function') moveFocus(panel, target);
            if (panel.contains(document.activeElement)) document.activeElement?.blur?.();
            panel.setAttribute('inert', '');
            if (!panel.contains(document.activeElement)) {
                panel.setAttribute('aria-hidden', 'true');
            }
            panel.classList.add('hidden');
        } else {
            panel.classList.remove('hidden');
            panel.removeAttribute('inert');
            panel.setAttribute('aria-hidden', 'false');
        }
        if (key === 'apps') panel.setAttribute('aria-hidden', visible ? 'false' : 'true');
    });
    document.querySelectorAll('.sidebar-tool-btn[data-workspace-view]').forEach(btn => {
        const view = btn.dataset.workspaceView;
        const isAutomation = view === 'automation' && (target === 'agent' || target === 'agent-dag');
        btn.classList.toggle('active', view === target || isAutomation);
    });
    document.querySelectorAll('.footer-mini-btn[data-workspace-view]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.workspaceView === target);
    });
    chatContainer?.setAttribute('data-active-workspace', target);
    document.body?.setAttribute('data-active-workspace', target);
    document.body?.classList.toggle('is-main-workspace-full', isFullWorkspace);
    if (target === 'chat' && !window.matchMedia('(max-width: 720px)').matches) {
        const drawerState = window.Pivot.legacy.readChatSidebarDrawerState
            ? window.Pivot.legacy.readChatSidebarDrawerState()
            : true;
        const shouldOpen = current === 'personal' ? (drawerState !== false) : drawerState;
        window.Pivot.legacy.setChatSidebarDrawerOpen?.(shouldOpen, { persist: false });
    }
    if (RESTORABLE_WORKSPACES.has(target)) setStoredSessionValue(MAIN_WORKSPACE_STORAGE_KEY, target);
    if (target === 'manual') window.Pivot.legacy.ensureManualFrameLoaded?.();
    if (target === 'personal') window.Pivot.moduleApi?.('workspaces.personal')?.loadPersonalWorkbench?.({ silent: true });
    if (target !== 'agent' && target !== 'agent-dag') window.Pivot.legacy.updateAgentAutoRefresh?.();
    if (target === 'settings') window.Pivot.legacy.scheduleSettingsWorkspaceScale?.();
    return target;
}

function createLazyWorkspaceEntrypoint(group, functionName) {
    const loadedImplementation = typeof window.Pivot.legacy[functionName] === 'function' ? window.Pivot.legacy[functionName] : null;
    const lazyEntrypoint = async (...args) => {
        if (!workspaceRestoreDepth && !args[0]?.restore) hasExplicitWorkspaceNavigation = true;
        await ensureWorkspaceScripts(group);
        const entrypoint = window.Pivot.moduleApi?.('workspaces.implementations')?.[functionName]
            || window.Pivot.legacy[functionName];
        const implementation = entrypoint === lazyEntrypoint ? loadedImplementation : entrypoint;
        if (typeof implementation !== 'function') {
            throw new Error(`${group} 工作区入口未就绪`);
        }
        return implementation(...args);
    };
    return lazyEntrypoint;
}

async function openPersonalWorkbenchEntrypoint(...args) {
    const implementation = window.Pivot.moduleApi?.('workspaces.implementations')?.openPersonalWorkbench;
    if (typeof implementation !== 'function') throw new Error('个人工作台入口未就绪');
    return implementation(...args);
}
const openAppsWorkbenchEntrypoint = createLazyWorkspaceEntrypoint('apps', 'openAppsWorkbench');
const openAgentWorkbenchEntrypoint = createLazyWorkspaceEntrypoint('agent', 'openAgentWorkbench');
const openAgentDagWorkbenchEntrypoint = createLazyWorkspaceEntrypoint('agent-dag', 'openAgentDagWorkbench');
const openKnowledgeWorkbenchEntrypoint = createLazyWorkspaceEntrypoint('knowledge', 'openKnowledgeWorkbench');
const openMcpWorkbenchEntrypoint = createLazyWorkspaceEntrypoint('mcp', 'openMcpWorkbench');
const openAdminPanelEntrypoint = createLazyWorkspaceEntrypoint('settings', 'openAdminPanel');
async function openAgentArtifact(artifactId) {
    await ensureWorkspaceScripts('agent');
    const open = window.Pivot.moduleApi?.('agent.artifacts')?.openVersions || window.Pivot.legacy?.loadAgentArtifactModal;
    if (typeof open !== 'function') throw new Error('智能体产物模块未就绪');
    return open(artifactId);
}

const closeWs = ws => () => { if (document.body?.dataset.activeWorkspace === ws) returnFromWorkspace(); };
const closeKnowledgeWorkbench = closeWs('knowledge');
window.Pivot?.exposeModule?.('workspaces.navigation', {
    showMainWorkspace,
    returnFromWorkspace,
    getChatMessageLink,
    openPersonalWorkbench: openPersonalWorkbenchEntrypoint,
    openAppsWorkbench: openAppsWorkbenchEntrypoint,
    openAgentWorkbench: openAgentWorkbenchEntrypoint,
    openAgentDagWorkbench: openAgentDagWorkbenchEntrypoint,
    openKnowledgeWorkbench: openKnowledgeWorkbenchEntrypoint,
    closeKnowledgeWorkbench,
    openMcpWorkbench: openMcpWorkbenchEntrypoint,
    openAdminPanel: openAdminPanelEntrypoint,
    openAgentArtifact,
    showWorkspaceWithStyleGate,
    prewarmAutomationWorkspaces,
    openManualWorkbench: () => showMainWorkspace('manual'),
    closeManualWorkbench: () => returnFromWorkspace()
});
window.Pivot.legacy.closeAgentWorkbench = closeWs('agent');
window.Pivot.legacy.closeKnowledgeWorkbench = closeKnowledgeWorkbench;
window.Pivot.legacy.closeMcpWorkbench = closeWs('mcp');
window.Pivot.legacy.closePersonalWorkbench = () => showMainWorkspace('chat');
window.Pivot.legacy.restoreMainWorkspaceAfterLogin = async function() {
    if (hasExplicitWorkspaceNavigation) return;
    const view = window.Pivot.legacy.getStoredMainWorkspace?.() || 'personal';
    const openers = { settings: () => openAdminPanelEntrypoint({ restore: true }), personal: () => openPersonalWorkbenchEntrypoint(), apps: () => openAppsWorkbenchEntrypoint({ restore: true }), knowledge: () => openKnowledgeWorkbenchEntrypoint({ restore: true }), mcp: () => openMcpWorkbenchEntrypoint({ restore: true }), 'agent-dag': () => openAgentDagWorkbenchEntrypoint({ restore: true }), agent: () => openAgentWorkbenchEntrypoint({ restore: true }), manual: () => showMainWorkspace('manual') };
    workspaceRestoreDepth += 1;
    try {
        if (openers[view]) return await openers[view]();
        if (view === 'print' && window.Pivot.legacy.openPrintWorkbench) {
            const sessionId = window.Pivot.legacy.getStoredPrintWorkspaceSession?.() || window.Pivot.legacy.getStoredActiveChatSession?.();
            if (sessionId) return window.Pivot.legacy.openPrintWorkbench(sessionId);
        }
        if (view === 'chat') {
            const sessionId = window.Pivot.legacy.getStoredActiveChatSession?.();
            if (sessionId && window.Pivot.legacy.selectSession) return await window.Pivot.legacy.selectSession(sessionId, undefined, { restore: true });
            return showMainWorkspace('chat');
        }
        return window.Pivot.moduleApi?.('workspaces.implementations')?.openPersonalWorkbench
            ? await openPersonalWorkbenchEntrypoint()
            : showMainWorkspace('personal');
    } finally {
        workspaceRestoreDepth -= 1;
    }
};

window.Pivot.legacy.ensureManualFrameLoaded = () => {
    const frame = document.getElementById('manual-frame');
    if (!frame || frame.getAttribute('src')) return;
    frame.setAttribute('src', frame.dataset.src || '/manual?embed=1');
};

window.Pivot.legacy.openManualWorkbench = () => showMainWorkspace('manual');
window.Pivot.legacy.closeManualWorkbench = () => returnFromWorkspace();

// 会话打印 / 导出 PDF 工作区：在主工作区内通过 iframe 加载嵌入视图
window.Pivot.legacy.openPrintWorkbench = (sessionId) => {
    if (!sessionId) return;
    window.Pivot.legacy.persistPrintWorkspaceSession?.(sessionId);
    const frame = document.getElementById('print-frame');
    if (frame) {
        const nextSrc = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/print?embed=1`;
        if (frame.getAttribute('src') !== nextSrc) frame.setAttribute('src', nextSrc);
    }
    showMainWorkspace('print');
};
window.Pivot.legacy.closePrintWorkbench = () => returnFromWorkspace();
