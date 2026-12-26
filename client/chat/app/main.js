const copyTextToClipboard = async (text) => {
    if (!text && text !== '') return;
    const dialogHelpers = window.Pivot?.legacy?.chatDialogHelpers;
    if (typeof dialogHelpers?.writeTextToClipboard === 'function') {
        try {
            await dialogHelpers.writeTextToClipboard(text);
            return;
        } catch (_) {}
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(text);
            return;
        } catch (_) {}
    }
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.setAttribute('readonly', '');
    textArea.style.position = 'fixed';
    textArea.style.top = '0';
    textArea.style.left = '-9999px';
    textArea.style.opacity = '0';
    textArea.style.pointerEvents = 'none';
    textArea.style.fontSize = '12pt';
    const selection = document.getSelection();
    const originalRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    textArea.setSelectionRange(0, textArea.value.length);
    let success = false;
    try {
        success = document.execCommand('copy');
    } catch (_) {
        success = false;
    }
    document.body.removeChild(textArea);
    if (originalRange && selection) {
        selection.removeAllRanges();
        selection.addRange(originalRange);
    }
    if (!success) throw new Error('执行命令复制失败');
};

const normalizeClipboardText = (text) => {
    if (!text) return '';
    const normalized = String(text)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/[ \t]+$/gm, '');

    // 区分代码块与正文：代码块内部保留合理空行（至多保留单空行），正文段落间消除多余空行，避免粘贴时产生意外空行
    const parts = normalized.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/g);
    return parts.map(part => {
        if (/^(```|~~~)/.test(part)) {
            return part.replace(/\n{3,}/g, '\n\n').trim();
        }
        return part
            .replace(/^[ \t]*(?:>[ \t]*)+$/gm, '')
            .replace(/^([ \t]*(?:\d+\.|-|\*|\+|\b\[[ xX]\]\b))[ \t]*\n+([^\n])/gm, '$1 $2')
            .replace(/\n{2,}/g, '\n')
            .trim();
    }).filter(Boolean).join('\n');
};

const cleanRawMarkdownForClipboard = (content) => {
    if (!content) return '';
    return normalizeClipboardText(
        String(content)
            .replace(/PIVOT_(WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*?PIVOT_\1_END/gi, '')
            .replace(/PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*$/gi, '')
            .replace(/^\s*PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_(?:BEGIN|END)\s*$/gim, '')
            .replace(/<(thought|think|thinking)>[\s\S]*?<\/\1>/gi, '')
            .replace(/<(thought|think|thinking)>[\s\S]*$/gi, '')
    );
};

const formatListsInElement = (root) => {
    const lists = Array.from(root.querySelectorAll('ol, ul'));
    lists.forEach(list => {
        const isOrdered = list.tagName.toLowerCase() === 'ol';
        const start = isOrdered ? (parseInt(list.getAttribute('start') || '1', 10) || 1) : 1;
        let index = start;

        let depth = 0;
        let p = list.parentElement;
        while (p && p !== root) {
            if (p.tagName && (p.tagName.toLowerCase() === 'ol' || p.tagName.toLowerCase() === 'ul')) {
                depth++;
            }
            p = p.parentElement;
        }
        const indent = '  '.repeat(depth);

        Array.from(list.children).forEach(child => {
            if (!child.tagName || child.tagName.toLowerCase() !== 'li') return;
            if (child.dataset.clipboardListMarked === 'true') return;
            child.dataset.clipboardListMarked = 'true';

            const checkbox = child.querySelector('input[type="checkbox"]');
            let prefix = '';
            if (checkbox) {
                prefix = indent + (checkbox.checked ? '[x] ' : '[ ] ');
                checkbox.remove();
            } else if (isOrdered) {
                prefix = indent + `${index}. `;
                index++;
            } else {
                prefix = indent + '- ';
            }

            const firstP = child.firstElementChild;
            if (firstP && firstP.tagName.toLowerCase() === 'p') {
                firstP.insertBefore(document.createTextNode(prefix), firstP.firstChild);
            } else {
                child.insertBefore(document.createTextNode(prefix), child.firstChild);
            }
        });
    });
};

const extractMessageTextForClipboard = (messageContent) => {
    if (!messageContent) return '';

    // 1. 优先使用原始 Markdown 文本（最保真，保留序号、代码块、公式与格式）
    const rawContent = messageContent._rawMessageContent || messageContent.closest?.('.message')?._rawMessageContent;
    if (typeof rawContent === 'string' && rawContent.trim()) {
        const cleaned = cleanRawMarkdownForClipboard(rawContent);
        if (cleaned) return cleaned;
    }

    // 2. 从 DOM 树结构化提取
    const body = messageContent.querySelector('.text-body') || messageContent;
    const temp = body.cloneNode(true);

    temp.querySelectorAll('.code-toolbar, .code-more-menu, .mermaid-toolbar, .mermaid-more-menu, .chat-chart-toolbar, .table-toolbar, .thought-summary, .action-btn, [data-copy-ignore]').forEach(el => el.remove());

    const thoughtBlocks = temp.querySelectorAll('.thought-block');
    if (thoughtBlocks.length > 0) {
        const cloneWithoutThoughts = temp.cloneNode(true);
        cloneWithoutThoughts.querySelectorAll('.thought-block').forEach(el => el.remove());
        if (cloneWithoutThoughts.innerText.trim()) {
            thoughtBlocks.forEach(el => el.remove());
        } else {
            thoughtBlocks.forEach(block => {
                const inner = block.querySelector('.thought-content');
                if (inner) block.replaceWith(inner);
            });
        }
    }

    // 处理代码块：转换为标准 ```lang 语法
    temp.querySelectorAll('.code-block').forEach(block => {
        const codeEl = block.querySelector('code');
        const code = codeEl ? codeEl.innerText : block.innerText;
        const lang = block.dataset.codeLanguage || block.querySelector('.code-language')?.innerText?.trim() || '';
        const cleanLang = lang.toLowerCase() === 'code' ? '' : lang.toLowerCase();
        const pre = document.createElement('pre');
        pre.textContent = `\`\`\`${cleanLang}\n${(code || '').replace(/\r\n/g, '\n').trimEnd()}\n\`\`\``;
        block.replaceWith(pre);
    });

    // 处理数学公式
    temp.querySelectorAll('.math-block').forEach(block => {
        const tex = block.querySelector('annotation')?.textContent?.trim();
        if (tex) {
            const pre = document.createElement('pre');
            pre.textContent = `$$\n${tex}\n$$`;
            block.replaceWith(pre);
        }
    });
    temp.querySelectorAll('.katex').forEach(katexEl => {
        if (!katexEl.isConnected) return;
        const tex = katexEl.querySelector('annotation')?.textContent?.trim();
        if (tex) {
            katexEl.replaceWith(document.createTextNode(`$${tex}$`));
        }
    });

    // 处理表格：转换为整洁的 Markdown 表格
    temp.querySelectorAll('table').forEach(table => {
        const rows = Array.from(table.querySelectorAll('tr'));
        if (!rows.length) return;
        const mdRows = [];
        let hasHeader = false;
        rows.forEach((tr, rowIndex) => {
            const cells = Array.from(tr.querySelectorAll('th, td'));
            if (!cells.length) return;
            if (rowIndex === 0 && tr.querySelector('th')) hasHeader = true;
            const rowText = cells.map(c => (c.innerText || '').replace(/\r?\n/g, ' ').trim()).join(' | ');
            mdRows.push(`| ${rowText} |`);
            if (rowIndex === 0 && hasHeader) {
                const sep = cells.map(() => '---').join(' | ');
                mdRows.push(`| ${sep} |`);
            }
        });
        if (mdRows.length > 0) {
            if (!hasHeader && rows.length > 1) {
                const sep = Array.from(rows[0].querySelectorAll('td')).map(() => '---').join(' | ');
                mdRows.splice(1, 0, `| ${sep} |`);
            }
            const pre = document.createElement('pre');
            pre.textContent = mdRows.join('\n');
            const wrapper = table.closest('.table-wrapper') || table;
            wrapper.replaceWith(pre);
        }
    });

    // 处理有序列表和无序列表（补充缺失的数字序号和符号）
    formatListsInElement(temp);

    let text = temp.innerText || '';

    // 3. 回退：任务状态摘要卡片
    if (!text.trim() && messageContent) {
        const heading = messageContent.querySelector('.chat-task-heading')?.innerText?.trim() || '';
        const statusSummary = messageContent.querySelector('.chat-task-status-summary')?.innerText?.trim() || '';
        const goalBody = messageContent.querySelector('.chat-task-goal-body')?.innerText?.trim() || '';
        const resultNote = messageContent.querySelector('.chat-task-result-note')?.innerText?.trim() || '';
        text = [heading, statusSummary, goalBody, resultNote].filter(Boolean).join('\n\n');
    }

    return normalizeClipboardText(text);
};

const copyMsg = async (btn) => {
    try {
        const messageContent = btn.closest('.message-content') || btn.closest('.message');
        const text = extractMessageTextForClipboard(messageContent);
        if (!text) return showToast('没有可复制的内容', 'warning');
        await copyTextToClipboard(text);
        showToast('内容已复制');
    } catch (e) {
        console.error('复制消息失败:', e);
        showToast('复制失败，请手动选择内容复制', 'error');
    }
};

const deletingMessageIds = new Set();
const deleteMsg = (id, btn) => {
    const key = String(id || '');
    if (!key || deletingMessageIds.has(key)) return;
    window.Pivot.legacy.showConfirm('删除消息', '确定要删除这条消息吗？', async () => {
        if (deletingMessageIds.has(key)) return;
        deletingMessageIds.add(key);
        if (btn) btn.disabled = true;
        try {
            const res = await apiFetch(`${API_BASE}/messages/${id}`, { method: 'DELETE' });
            if (res.ok) {
                const msgEl = btn?.closest?.('.message');
                if (msgEl) {
                    window.Pivot.legacy.teardownPivotCharts?.(msgEl);
                    msgEl.remove();
                }
                window.Pivot.moduleApi('chat.messageVirtualizer')?.removeRecord?.(id);
                window.Pivot.legacy.refreshCurrentContextUsage?.(currentSessionId);
                showToast('消息已删除');
            } else {
                const payload = await res.json().catch(() => ({}));
                showToast(payload.error || '删除消息失败，请稍后重试', 'error');
            }
        } catch (_e) {
            showToast('删除消息失败，请检查网络连接', 'error');
        } finally {
            deletingMessageIds.delete(key);
            if (btn?.isConnected) btn.disabled = false;
        }
    });
};

const deleteSession = (id) => {
    window.Pivot.legacy.showConfirm('删除会话', '确定要删除整个会话吗？', async () => {
        const res = await apiFetch(`${API_BASE}/sessions/${id}`, { method: 'DELETE' });
        if (res.ok) {
            window.Pivot.moduleApi('chat.generations').discardSession?.(id);
            if (String(currentSessionId || '') === String(id)) {
                window.Pivot.moduleApi('chat.sessions')?.clearActiveChatSession?.();
            }
            window.Pivot.legacy.loadSessions();
            showToast('会话已删除');
        } else {
            showToast('删除会话失败，请稍后重试', 'error');
        }
    });
};

const regeneratingSessions = new Set();
const regenerateMsg = async (id, btn = null, options = {}) => {
    const targetSessionId = String(currentSessionId || '');
    const replaceReplyId = Number(id);
    if (!targetSessionId || !Number.isSafeInteger(replaceReplyId) || replaceReplyId <= 0 || regeneratingSessions.has(targetSessionId)) return;
    if (window.Pivot.moduleApi('chat.generations')?.busy?.()) return showToast('请等待当前回答完成，或先停止生成。', 'info');
    regeneratingSessions.add(targetSessionId);
    if (btn) btn.disabled = true;
    try {
        await window.Pivot.legacy.sendMessage({
            regenerate: true,
            replaceReplyId,
            overrideModelId: options.overrideModelId || '',
            overrideThinkingEffort: options.overrideThinkingEffort || '',
            statusHint: options.statusHint || ''
        });
    } catch (_e) {
        showToast('重新生成失败，请稍后重试', 'error');
    } finally {
        regeneratingSessions.delete(targetSessionId);
        if (btn?.isConnected) btn.disabled = false;
    }
};

const forkSessionFromMessage = async (messageId) => {
    if (!currentSessionId) return showToast('请先选择会话', 'error');
    const title = await window.Pivot.legacy.showInputPrompt({
        title: '从这里创建分支',
        message: '新会话将保留这条消息和之前的对话，原会话保持不变。',
        placeholder: '分支标题',
        value: `分支：${document.getElementById('current-title')?.innerText || '新会话'}`,
        required: false
    });
    if (title === null) return;
    const res = await apiFetch(`${API_BASE}/sessions/${encodeURIComponent(currentSessionId)}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId, title })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return showToast(data.error || '创建分支失败，请稍后重试', 'error');
    await window.Pivot.legacy.loadSessions?.();
    await selectSession(data.session.id, data.session.title, { refreshSidebar: true });
    showToast(`已创建分支，复制 ${data.copiedMessages || 0} 条上下文`, 'success');
};

const exportSession = async (id) => {
    showToast('正在导出...', 'info');
    try {
        const res = await apiFetch(`${API_BASE}/sessions/${id}/export`, {
            headers: authHeaders()
        });
        if (res.ok) {
            const blob = await res.blob();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `chat_${id.slice(0, 8)}.md`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            window.URL.revokeObjectURL(url);
            showToast('导出成功', 'success');
        } else {
            showToast('导出失败', 'error');
        }
    } catch (e) {
        showToast('请求失败', 'error');
    }
};

// 打开打印 / 导出 PDF 工作区：在主工作区内通过 iframe 加载嵌入视图，不再弹新标签
// 服务端使用 cookie 鉴权，iframe 同源加载会自动携带身份信息
const printSession = (id) => {
    if (!id) return;
    window.Pivot.legacy.openPrintWorkbench?.(id);
};

// 会话名称与标签共用表单交互，保存结果只更新发起请求的会话。
function createSessionEditor(dialogId, field) {
    const dialog = document.getElementById(dialogId);
    if (!dialog) return {};
    const form = dialog.querySelector('form');
    const input = form.querySelector('input');
    const counter = form.querySelector('.input-prompt-counter');
    const error = form.querySelector('[role="alert"]');
    const submit = form.querySelector('[type="submit"]');
    const tags = field === 'tags';
    const limit = tags ? 8 : input.maxLength;
    let target = null;

    function update() {
        const count = tags ? input.value.split(',').filter(tag => tag.trim()).length : input.value.length;
        counter.textContent = `${count} / ${limit} ${tags ? '个标签' : '字'}`;
        counter.classList.toggle('limit-reached', count > limit);
        submit.disabled = input.readOnly || count > limit || (!tags && !input.value.trim());
        error.textContent = count > limit ? (tags ? '最多保存 8 个标签，请减少标签数量。' : '名称过长，请缩短后保存。') : '';
    }
    function open(id, value) {
        target = { id };
        input.value = value || '';
        input.readOnly = false;
        update();
        dialog.showModal();
        if (!tags) input.select();
    }
    function close() {
        dialog.close();
    }
    async function save() {
        if (!dialog.open || submit.disabled) return;
        const request = target;
        const value = input.value.trim();
        input.readOnly = submit.disabled = true;
        error.textContent = '';
        try {
            const res = await apiFetch(`${API_BASE}/sessions/${encodeURIComponent(request.id)}${tags ? '/tags' : ''}`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: value })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) {
                if (target === request) error.textContent = data.error || '保存失败，请刷新会话列表后重试。';
                return;
            }
            if (!tags && currentSessionId === request.id) document.getElementById('current-title').textContent = value;
            if (target === request && dialog.open) close();
            window.Pivot.legacy.loadSessions();
            if (tags) showToast('标签已保存');
        } catch (_) {
            if (target === request) error.textContent = '保存失败，请检查网络后重试。';
        } finally {
            if (target === request && dialog.open) {
                input.readOnly = submit.disabled = false;
                input.focus();
            }
        }
    }
    input.addEventListener('input', update);
    form.addEventListener('submit', event => { event.preventDefault(); void save(); });
    dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape' || event.key === 'Tab') event.stopPropagation();
    });
    document.addEventListener('pivot:app-shown', close);
    document.addEventListener('pivot:chat-session-changing', close);
    return { open, close, save };
}

const { open: renameSession, close: closeRenameModal, save: saveSessionTitle } = createSessionEditor('rename-container', 'title');
const { open: editSessionTags, close: closeTagsModal, save: saveSessionTags } = createSessionEditor('tags-container', 'tags');

const setSessionSystemPrompt = async (id, title) => {
    let initialPrompt = '';
    try {
        const res = await apiFetch(`${API_BASE}/sessions/${encodeURIComponent(id)}`);
        if (res.ok) {
            const data = await res.json().catch(() => ({}));
            initialPrompt = data?.session?.system_prompt || '';
        }
    } catch (_) {}

    const prompt = await window.Pivot.legacy.showInputPrompt?.({
        title: `设置提示词 - ${title || '会话'}`,
        message: '为当前会话设置专属角色、指令或前置约束，对话时将作为系统上下文生效。留空则清除。',
        multiline: true,
        required: false,
        value: initialPrompt,
        placeholder: '例如：你是一名资深公文起草专家，回答需严谨、规范并符合公文行文习惯...',
        width: 520
    });

    if (prompt === null || prompt === undefined) return;

    try {
        const res = await apiFetch(`${API_BASE}/sessions/${encodeURIComponent(id)}/system-prompt`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ systemPrompt: prompt })
        });
        if (res.ok) {
            showToast(prompt ? '会话系统提示词已更新' : '已清除会话系统提示词');
            if (String(currentSessionId || '') === String(id) && typeof window.CustomEvent === 'function' && typeof document?.dispatchEvent === 'function') {
                document.dispatchEvent(new window.CustomEvent('pivot:chat-session-updated', {
                    detail: { sessionId: String(id), title: title || '', systemPrompt: String(prompt || '') }
                }));
            }
        } else {
            const err = await res.json().catch(() => ({}));
            showToast(err.error || '设置系统提示词失败', 'error');
        }
    } catch (e) {
        showToast('设置系统提示词失败: ' + e.message, 'error');
    }
};

window.Pivot?.exposeModule?.('chat.sessionActions', {
    copyMsg,
    extractMessageTextForClipboard,
    cleanRawMarkdownForClipboard,
    normalizeClipboardText,
    deleteMsg,
    deleteSession,
    regenerateMsg,
    forkSessionFromMessage,
    exportSession,
    printSession,
    renameSession,
    closeRenameModal,
    saveSessionTitle,
    editSessionTags,
    closeTagsModal,
    saveSessionTags,
    setSessionSystemPrompt
}, [
    'copyMsg',
    'extractMessageTextForClipboard',
    'cleanRawMarkdownForClipboard',
    'normalizeClipboardText',
    'deleteMsg',
    'deleteSession',
    'regenerateMsg',
    'forkSessionFromMessage',
    'exportSession',
    'printSession',
    'renameSession',
    'closeRenameModal',
    'saveSessionTitle',
    'editSessionTags',
    'closeTagsModal',
    'saveSessionTags'
]);

// --- 事件绑定 (集中管理以增强 CSP 安全性) ---
const boundControlEvents = new WeakMap();
const bind = (id, fn, event = 'click') => {
    const el = document.getElementById(id);
    if (!el) return;
    let events = boundControlEvents.get(el);
    if (!events) {
        events = new Set();
        boundControlEvents.set(el, events);
    }
    if (events.has(event)) return;
    events.add(event);
    el.addEventListener(event, fn);
};

// 严格 CSP 禁用内联 onsubmit 属性，统一通过委托阻止声明式非提交表单触发整页刷新。
document.addEventListener('submit', event => {
    if (event.target?.tagName === 'FORM' && event.target.dataset?.preventNativeSubmit === 'true') {
        event.preventDefault();
    }
});

const sidebarViewportMedia = window.matchMedia('(max-width: 720px)');
const syncSidebarForViewport = (media = sidebarViewportMedia) => {
    const storedOpen = !media.matches && (() => {
        try {
            const stored = localStorage.getItem('pivot_chat_sidebar_drawer_open');
            if (stored === null) return true;
            return stored === 'true';
        } catch (_) { return true; }
    })();
    if (window.Pivot.legacy.setChatSidebarDrawerOpen) {
        window.Pivot.legacy.setChatSidebarDrawerOpen(storedOpen, { persist: false });
        return;
    }
    document.querySelector('.sidebar')?.classList.toggle('collapsed', !storedOpen || media.matches);
};
syncSidebarForViewport();
sidebarViewportMedia.addEventListener?.('change', syncSidebarForViewport);

// 会话管理
let creatingNewChat = false;
bind('new-chat-btn', async () => {
    if (creatingNewChat) return;
    creatingNewChat = true;
    try {
        window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat');
        const s = await createSession('新对话');
        if (s) selectSession(s.id, s.title, { refreshSidebar: true });
    } finally {
        creatingNewChat = false;
    }
});
bind('send-btn', () => {
    if (window.Pivot.moduleApi('chat.taskSuggestion')?.tryPromoteFromComposer?.()) return;
    window.Pivot.legacy.sendMessage();
});
bind('chat-voice-input', event => window.Pivot.moduleApi('chat.voicePlatform').run('input', event.currentTarget,
    () => window.Pivot.moduleApi('chat.memoryActions').startChatVoiceInput()));
bind('chat-realtime-voice', event => window.Pivot.moduleApi('chat.voicePlatform').run('realtime', event.currentTarget,
    () => window.Pivot.moduleApi('chat.realtimeVoice').startRealtimeVoice()));
bind('stop-btn', () => window.Pivot.legacy.cancelCurrentChatAgent?.() || currentAbortController?.abort());
bind('upload-file-choice', () => {
    window.Pivot.modules['chat.inputMenu']?.setOpen?.(false);
    document.getElementById('file-input')?.click();
});
bind('upload-folder-choice', () => {
    window.Pivot.modules['chat.inputMenu']?.setOpen?.(false);
    document.getElementById('folder-input')?.click();
});
bind('open-apps-choice', () => {
    window.Pivot.modules['chat.inputMenu']?.setOpen?.(false);
    window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({ home: true });
});
bind('open-published-workflows-choice', () => {
    window.Pivot.modules['chat.inputMenu']?.setOpen?.(false);
    window.Pivot.moduleApi('agent.workflowLauncher').open({ from: 'chat' });
});
const bindAppsPublishedWorkflows = () => {
    const button = document.getElementById('apps-published-workflows');
    if (!button || button.dataset.workflowLauncherBound === '1') return;
    button.dataset.workflowLauncherBound = '1';
    button.addEventListener('click', () => window.Pivot.moduleApi('agent.workflowLauncher').open({ from: 'apps' }));
};
bindAppsPublishedWorkflows();
bind('context-usage-pill', () => {
    const toggled = window.Pivot?.moduleApi?.('chat.uxInteractions')?.toggleContextPopover?.();
    if (!toggled) window.Pivot.legacy.compactCurrentSessionContext?.();
});
bind('sidebar-toggle-btn', () => window.Pivot.legacy.toggleSidebar());
bind('sidebar-mobile-close-btn', () => document.querySelector('.sidebar')?.classList.add('collapsed'));
bind('session-active-filter', () => window.Pivot.legacy.setArchiveFilter(false));
bind('session-archive-filter', () => window.Pivot.legacy.setArchiveFilter(true));

// 会话弹窗
bind('modal-rename-cancel', () => window.Pivot.legacy.closeRenameModal());
bind('modal-tags-cancel', () => window.Pivot.legacy.closeTagsModal());
bind('report-query-btn', () => window.Pivot.legacy.loadReport());
bind('report-days', () => window.Pivot.legacy.syncReportDateFilters?.(), 'change');
bind('api-call-log-search', () => {
    clearTimeout(window.Pivot.legacy.apiCallLogSearchTimer);
    window.Pivot.legacy.apiCallLogSearchTimer = setTimeout(() => window.Pivot.legacy.loadApiCallLogs?.(1), 300);
}, 'input');
bind('api-call-logs-open-btn', () => window.Pivot.legacy.openApiCallLogsModal?.());
bind('create-key-btn', () => window.Pivot.legacy.createApiKey());
bind('pw-update-btn', () => window.Pivot.legacy.updatePassword());

// 管理面板切换
['ops', 'models', 'app-services', 'global-params', 'tool-policy', 'memories', 'attachments', 'announcements', 'users', 'logs', 'monitor', 'usage', 'keys', 'account'].forEach(tab => {
    bind(`tab-${tab}`, () => window.Pivot.legacy.switchTab(tab));
});
document.querySelectorAll('[data-usage-subtab]').forEach(button => {
    button.addEventListener('click', () => window.Pivot?.modules['settings.usage']?.switchSubtab?.(button.dataset.usageSubtab));
});
bind('admin-modal-close', (e) => { e?.currentTarget?.blur?.(); window.Pivot.legacy.closeModal(); });
bind('apps-workbench-btn', () => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.());
bind('personal-workbench-btn', () => window.Pivot.moduleApi('workspaces.navigation').openPersonalWorkbench?.());
bind('admin-panel-btn', () => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.());
bind('automation-workbench-btn', () => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'workflows' }));
bind('knowledge-workbench-btn', () => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.());
bind('mcp-workbench-btn', () => window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench?.());
bind('manual-link-btn', () => window.Pivot.legacy.openManualWorkbench?.());
bind('manual-modal-close', () => window.Pivot.legacy.closeManualWorkbench?.());
bind('print-modal-close', () => window.Pivot.legacy.closePrintWorkbench?.());
bind('logout-btn', () => window.Pivot.legacy.logout());

function bindMountedWorkspaceControls(name) {
    if (name === 'apps') {
        bindAppsPublishedWorkflows();
        return;
    }
    if (name === 'agent') {
        bind('agent-modal-close', () => window.Pivot.legacy.closeAgentWorkbench?.());
        bind('agent-refresh-btn', () => window.Pivot.legacy.refreshAgentWorkspace?.());
        bind('task-create-open-btn', () => {
            const tasksView = document.getElementById('agent-tasks-view');
            if (tasksView?.classList.contains('hidden')) {
                window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'tasks', create: true })
                    ?.catch?.(error => window.Pivot.legacy.showToast?.(error.message || '新建任务页面加载失败', 'error'));
                return;
            }
            window.Pivot.legacy.setTaskComposerOpen?.(true);
        });
        bind('task-create-close-btn', () => window.Pivot.legacy.setTaskComposerOpen?.(false));
        bind('task-create-cancel-btn', () => window.Pivot.legacy.setTaskComposerOpen?.(false));
        bind('agent-run-btn', () => window.Pivot.legacy.createAgentRun?.());
        bind('agent-audit-btn', () => window.Pivot.legacy.showAgentRunAudit?.());
        return;
    }
    if (name === 'knowledge') {
        bind('knowledge-modal-close', () => window.Pivot.moduleApi('workspaces.navigation').closeKnowledgeWorkbench?.());
        bind('rag-upload-btn', () => window.Pivot.legacy.openKnowledgeUploadModal?.());
        bind('rag-system-reindex-btn', () => (window.Pivot.getModule?.('knowledge.retrievalSummary')?.reindexAllKnowledgeDocs || window.Pivot.legacy.reindexAllKnowledgeDocs)?.());
        return;
    }
    if (name === 'mcp') {
        bind('mcp-modal-close', () => window.Pivot.legacy.closeMcpWorkbench?.());
        bind('mcp-save-btn', () => window.Pivot.legacy.saveMcpServer?.());
        bind('mcp-reset-btn', () => window.Pivot.legacy.resetMcpForm?.());
        bind('mcp-edit-save-btn', () => window.Pivot.legacy.saveMcpServer?.('edit'));
        return;
    }
    if (name !== 'settings') return;
    bind('report-query-btn', () => window.Pivot.legacy.loadReport());
    bind('report-days', () => window.Pivot.legacy.syncReportDateFilters?.(), 'change');
    bind('api-call-log-search', () => {
        clearTimeout(window.Pivot.legacy.apiCallLogSearchTimer);
        window.Pivot.legacy.apiCallLogSearchTimer = setTimeout(() => window.Pivot.legacy.loadApiCallLogs?.(1), 300);
    }, 'input');
    bind('api-call-logs-open-btn', () => window.Pivot.legacy.openApiCallLogsModal?.());
    bind('create-key-btn', () => window.Pivot.legacy.createApiKey());
    bind('pw-update-btn', () => window.Pivot.legacy.updatePassword());
    ['ops', 'models', 'app-services', 'global-params', 'tool-policy', 'memories', 'attachments', 'announcements', 'users', 'logs', 'monitor', 'usage', 'keys', 'account'].forEach(tab => {
        bind(`tab-${tab}`, () => window.Pivot.legacy.switchTab(tab));
    });
    document.querySelectorAll('[data-usage-subtab]').forEach(button => {
        button.addEventListener('click', () => window.Pivot?.modules['settings.usage']?.switchSubtab?.(button.dataset.usageSubtab));
    });
    bind('admin-modal-close', (e) => { e?.currentTarget?.blur?.(); window.Pivot.legacy.closeModal(); });
    bind('ops-refresh-btn', () => window.Pivot.legacy.loadOpsSummary({ refresh: true }));
    bind('monitor-refresh-btn', () => window.Pivot.legacy.refreshMonitorSummary());
    bind('monitor-auto-refresh', () => window.Pivot.legacy.loadMonitorSummary(), 'change');
    bind('observability-webhook-save', () => window.Pivot.legacy.saveObservabilityWebhook?.());
    bind('model-add-btn', () => window.Pivot.legacy.openModelModal());
    bind('user-add-btn', () => window.Pivot.legacy.openUserModal());
    bind('user-template-btn', () => window.Pivot.legacy.downloadUserTemplate());
    bind('user-import-btn', () => document.getElementById('user-import-input')?.click());
    bind('user-import-input', () => window.Pivot.legacy.importUsers(), 'change');
    bind('user-export-btn', () => window.Pivot.legacy.exportUsers());
    bind('public-registration-toggle', () => window.Pivot.legacy.updatePublicRegistrationSetting?.(), 'change');
    bind('api-access-toggle', () => window.Pivot.legacy.updateApiAccessSetting?.(), 'change');
    bind('logs-export-btn', () => window.Pivot.legacy.exportLogs());
    bind('report-export-btn', () => window.Pivot.legacy.exportReport?.());
    bind('stats-export-btn', () => window.Pivot.legacy.exportStats());
    bind('model-cost-export-btn', () => window.Pivot.legacy.exportModelCosts?.());
    bind('compliance-export-btn', () => window.Pivot.legacy.exportCompliancePackage?.());
    bind('details-export-btn', () => window.Pivot.legacy.exportDetails());
}

document.addEventListener('pivot:workspace-mounted', event => {
    bindMountedWorkspaceControls(event.detail?.name);
});

document.addEventListener('click', async (event) => {
    const authToggle = event.target.closest('[data-auth-password-toggle]');
    if (authToggle) {
        window.Pivot.legacy.toggleAuthPassword?.(authToggle.dataset.inputId, authToggle.dataset.iconId);
        return;
    }

    const actionButton = event.target.closest('[data-static-action]');
    if (!actionButton) return;

    const actions = {
        'toggle-model-key': () => window.Pivot.legacy.toggleKeyVisibility?.(),
        'fetch-remote-models': () => window.Pivot.legacy.fetchRemoteModels?.(),
        'close-user-records': () => window.Pivot.legacy.closeUserRecordsModal?.(),
        'query-logs': () => window.Pivot.legacy.loadLogs?.(1),
        'reset-logs': () => window.Pivot.legacy.resetLogFilters?.(),
        'open-monitor-routes': () => window.Pivot.legacy.openMonitorRoutesModal?.(),
        'reset-report': () => window.Pivot.legacy.resetReportFilters?.(),
        'close-api-call-logs': () => window.Pivot.legacy.closeApiCallLogsModal?.(),
        'close-key-modal': () => window.Pivot.legacy.closeKeyModal?.(),
        'confirm-create-key': () => window.Pivot.legacy.confirmCreateKey?.(),
        'copy-generated-key': () => window.Pivot.legacy.copyGeneratedKey?.(),
        'close-monitor-routes': () => window.Pivot.legacy.closeMonitorRoutesModal?.(),
        'toggle-observability-webhook': () => window.Pivot.legacy.toggleObservabilityWebhookDrawer?.()
    };
    await actions[actionButton.dataset.staticAction]?.();
});

// 管理操作
bind('ops-refresh-btn', () => window.Pivot.legacy.loadOpsSummary({ refresh: true }));
bind('monitor-refresh-btn', () => window.Pivot.legacy.refreshMonitorSummary());
bind('monitor-auto-refresh', () => window.Pivot.legacy.loadMonitorSummary(), 'change');
bind('observability-webhook-save', () => window.Pivot.legacy.saveObservabilityWebhook?.());
bind('model-add-btn', () => window.Pivot.legacy.openModelModal());
bind('modal-model-cancel', () => window.Pivot.legacy.closeModelModal());
bind('modal-model-test', () => window.Pivot.legacy.testModelConfig());
bind('m-submit-btn', () => window.Pivot.legacy.addModel());
bind('m-scope', () => window.Pivot.legacy.updateModelScopeControls?.(), 'change');
bind('mcp-save-btn', () => window.Pivot.legacy.saveMcpServer?.());
bind('mcp-reset-btn', () => window.Pivot.legacy.resetMcpForm?.());
bind('mcp-edit-save-btn', () => window.Pivot.legacy.saveMcpServer?.('edit'));

// 知识库管理
bind('rag-upload-btn', () => window.Pivot.legacy.openKnowledgeUploadModal?.());
bind('rag-upload-input', () => window.Pivot.legacy.addKnowledgeUploadFiles?.(), 'change');

// 用户管理
bind('user-add-btn', () => window.Pivot.legacy.openUserModal());
bind('modal-user-cancel', () => window.Pivot.legacy.closeUserModal());
bind('modal-user-save', () => window.Pivot.legacy.saveUser());
bind('user-template-btn', () => window.Pivot.legacy.downloadUserTemplate());
bind('user-import-btn', () => document.getElementById('user-import-input').click());
bind('user-import-input', () => window.Pivot.legacy.importUsers(), 'change');
bind('user-export-btn', () => window.Pivot.legacy.exportUsers());
bind('public-registration-toggle', () => window.Pivot.legacy.updatePublicRegistrationSetting?.(), 'change');
bind('api-access-toggle', () => window.Pivot.legacy.updateApiAccessSetting?.(), 'change');

// 审计与导出
bind('logs-export-btn', () => window.Pivot.legacy.exportLogs());
bind('report-export-btn', () => window.Pivot.legacy.exportReport?.());
bind('stats-export-btn', () => window.Pivot.legacy.exportStats());
bind('model-cost-export-btn', () => window.Pivot.legacy.exportModelCosts?.());
bind('compliance-export-btn', () => window.Pivot.legacy.exportCompliancePackage?.());
bind('details-export-btn', () => window.Pivot.legacy.exportDetails());

// 用户消息行内编辑并截断后续轮次重发
const messageEditors = new WeakMap();
const messageEditDrafts = new Map();
function startEditUserMessage(messageId, triggerBtn) {
    const key = String(messageId || '');
    const targetSessionId = String(window.Pivot.legacy.currentSessionId || currentSessionId || '');
    if (!key || !targetSessionId) return;
    const messageEl = triggerBtn?.closest?.('.message.user') || document.querySelector(`.message.user[data-message-id="${key}"]`);
    const textBody = messageEl?.querySelector?.('.text-body');
    if (!messageEl || !textBody || messageEditors.has(messageEl) || messageEl.classList.contains('is-resending')) return;
    const original = Array.from(textBody.childNodes);
    window.Pivot?.moduleApi?.('chat.uxAdvanced')?.suspendUserMessageCollapse?.(messageEl);
    const draftKey = JSON.stringify([window.Pivot.legacy.currentUser?.id, targetSessionId, key]);
    const rawSource = stripInternalReferenceText(String(messageEl._rawMessageContent || messageEl.querySelector('.message-content')?._rawMessageContent || textBody.innerText || '')).trim();

    const editor = document.createElement('div');
    editor.className = 'message-inline-editor';
    const textarea = document.createElement('textarea');
    textarea.className = 'message-edit-textarea';
    textarea.value = messageEditDrafts.get(draftKey) ?? rawSource;
    textarea.rows = Math.min(8, Math.max(2, textarea.value.split('\n').length + 1));
    textarea.setAttribute('aria-label', '编辑消息内容');
    const actionsRow = document.createElement('div');
    actionsRow.className = 'message-inline-editor-actions';
    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'btn-primary btn-sm';
    submitBtn.textContent = '保存并重发';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-secondary btn-sm';
    cancelBtn.textContent = '取消';
    actionsRow.append(cancelBtn, submitBtn);
    editor.append(textarea, actionsRow);
    textBody.replaceChildren(editor);
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);

    const closeEdit = (keepDraft = false) => {
        messageEditors.delete(messageEl);
        messageEditDrafts.delete(draftKey);
        if (keepDraft && textarea.value !== rawSource) {
            messageEditDrafts.set(draftKey, textarea.value);
            if (messageEditDrafts.size > 20) messageEditDrafts.delete(messageEditDrafts.keys().next().value);
        }
        textBody.replaceChildren(...original);
        window.Pivot?.moduleApi?.('chat.uxAdvanced')?.syncUserMessageCollapse?.(messageEl);
    };
    messageEditors.set(messageEl, closeEdit);
    const cancelEdit = () => closeEdit();

    const submitEdit = async () => {
        const edited = textarea.value.trim();
        if (!edited) {
            showToast('编辑后的消息不能为空', 'warning');
            textarea.focus();
            return;
        }
        if (String(window.Pivot.legacy.currentSessionId || currentSessionId || '') !== targetSessionId) {
            cancelEdit();
            return;
        }
        if (window.Pivot.moduleApi('chat.generations')?.busy?.()) {
            showToast('请等待当前回答结束后再提交编辑。', 'info');
            return;
        }
        closeEdit(true);
        try {
            const saved = await window.Pivot.legacy.sendMessage?.({ editMessageId: key, editedText: edited });
            if (saved) messageEditDrafts.delete(draftKey);
        } catch (err) {
            showToast(err?.message || '编辑重发失败', 'error');
        }
    };

    cancelBtn.addEventListener('click', cancelEdit);
    submitBtn.addEventListener('click', () => void submitEdit());
    textarea.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            cancelEdit();
        } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            void submitEdit();
        }
    });
}

window.Pivot?.exposeModule?.('chat.messageEdit', {
    startEdit: startEditUserMessage,
    closeForReply(reply) {
        for (let item = reply.previousElementSibling; item; item = item.previousElementSibling) {
            if (!item.matches('.message.user')) continue;
            messageEditors.get(item)?.(true);
            break;
        }
    }
});

// 其他：仅点击遮罩或关闭按钮时关闭图片查看器，避免点击图片本身误关
document.getElementById('image-viewer-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'image-viewer-modal' || event.target.closest('.close-viewer')) {
        window.Pivot.legacy.closeImageViewer();
    }
});

// --- 搜索防抖 ---
let searchTimer = null;
document.getElementById('session-search-input')?.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => window.Pivot.legacy.loadSessions(), 300);
});
document.getElementById('session-tag-filter')?.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => window.Pivot.legacy.loadSessions(), 300);
});

// --- 初始化 ---
if (typeof checkLogin === 'function') checkLogin();
window.Pivot.legacy.resizeUserInput();
