/* 对话工作区 P2 导航与回复扩展：会话内搜索、对话目录、收藏、版本切换、换模型重答与扩展操作 */
(function initializeChatUxAdvanced() {
    'use strict';

    let searchMatches = [];
    let searchCursor = -1;
    let searchRequest = null;
    let searchTimer = null;
    let outlineFilter = 'all';
    let activeActionPopover = null;
    const outlinePageSize = 100;
    let outlineState = null;
    const memoryStarredSets = new Map();

    function currentUserId() {
        return String(window.Pivot?.legacy?.currentUser?.id || 'anonymous');
    }

    function currentSessionKey() {
        return String(window.Pivot?.legacy?.currentSessionId || '').trim();
    }

    function resolveApiFetch() {
        return window.Pivot?.legacy?.apiFetch || globalThis.apiFetch || window.fetch.bind(window);
    }

    function resolveApiBase() {
        return window.Pivot?.legacy?.API_BASE || (typeof globalThis.API_BASE === 'string' ? globalThis.API_BASE : '/api');
    }

    function starredStorageKey() {
        return `pivot_chat_starred_msgs:${currentUserId()}`;
    }

function readStarredSet() {
        const key = starredStorageKey();
        try {
            const raw = window.localStorage.getItem(key);
            if (raw !== null) {
                const list = JSON.parse(raw || '[]');
                const set = new Set(Array.isArray(list) ? list.map(String) : []);
                memoryStarredSets.set(key, set);
                return new Set(set);
            }
        } catch (_) { /* 降级使用内存集合 */ }
        return new Set(memoryStarredSets.get(key) || []);
    }

    function writeStarredSet(set) {
        const key = starredStorageKey();
        const trimmed = new Set(Array.from(set).slice(-300));
        memoryStarredSets.set(key, trimmed);
        try {
            window.localStorage.setItem(key, JSON.stringify(Array.from(trimmed)));
        } catch (_) { /* 忽略存储异常 */ }
    }

    function isMessageStarred(messageId) {
        return Boolean(messageId) && readStarredSet().has(String(messageId));
    }

    function toggleMessageStar(messageId, messageEl = null) {
        const key = String(messageId || '').trim();
        if (!key) return false;
        const set = readStarredSet();
        const next = !set.has(key);
        if (next) set.add(key);
        else set.delete(key);
        writeStarredSet(set);
        const node = messageEl || document.querySelector(`.message[data-message-id="${key}"]`);
        node?.classList.toggle('is-starred-message', next);
        window.Pivot?.legacy?.showToast?.(next ? '已收藏该条回复' : '已取消收藏', 'info');
        renderOutlineList();
        return next;
    }

    function getSessionMessageEntries() {
        const virtualizer = window.Pivot?.moduleApi?.('chat.messageVirtualizer');
        if (virtualizer?.isActive?.() && typeof virtualizer.getRecords === 'function') {
            return (virtualizer.getRecords() || []).map((rec, idx) => ({
                id: String(rec.id || `v_${idx}`),
                role: String(rec.role || ''),
                content: String(rec.content || '')
            }));
        }
        const container = document.getElementById('message-container');
        if (!container) return [];
        return Array.from(container.querySelectorAll('.message:not(.hidden)')).map((el, idx) => ({
            id: String(el.dataset.messageId || `dom_${idx}`),
            role: el.classList.contains('user') ? 'user' : 'assistant',
            content: String(el._rawMessageContent || el.querySelector('.text-body')?.innerText || ''),
            element: el
        }));
    }

    function scrollToMessageEntry(entry, headingIndex = null) {
        if (!entry) return;
        const virtualizer = window.Pivot?.moduleApi?.('chat.messageVirtualizer');
        const numericId = Number(entry.id);
        const locate = el => {
            if (el.classList.contains('user')) expandUserMessage(el);
            const heading = headingIndex == null ? null : Array.from(el.querySelectorAll('.text-body h1, .text-body h2, .text-body h3, .text-body h4, .text-body h5, .text-body h6'))
                .filter(node => !node.closest('.thought-block, pre, .code-block'))[headingIndex];
            const target = heading || el;
            target.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
            target.classList.add('message-search-highlight');
            window.setTimeout(() => target.classList.remove('message-search-highlight'), 2400);
        };
        if (virtualizer?.isActive?.() && Number.isSafeInteger(numericId) && numericId > 0 && virtualizer.scrollToMessage(numericId, locate)) return;
        const el = entry.element?.isConnected
            ? entry.element
            : document.querySelector(`.message[data-message-id="${entry.id}"]`);
        if (el) locate(el);
    }

    function updateSearchStatus() {
        const countEl = document.getElementById('chat-in-session-search-count');
        if (!countEl) return;
        const total = searchMatches.length;
        countEl.textContent = searchRequest?.loading ? '查找中…'
            : searchRequest?.failed ? '查找失败，按回车重试'
                : total ? `${searchCursor + 1} / ${total}${searchRequest?.next ? '+' : ''}` : '0 / 0';
    }

    function sanitizeChatSummary(raw, options) {
        const textApi = window.Pivot?.moduleApi?.('chat.text');
        if (textApi?.sanitizeMessageSummaryText) return textApi.sanitizeMessageSummaryText(raw, options);
        return String(raw || '')
            .split(/\n---\s*\n【参考文档/)[0]
            .replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, ' ')
            .replace(/\[(?:附件|文件)\s*[:：]\s*((?:\\.|[^\]])+)\]\((?:\/uploads\/|\/api\/attachments\/)[^)\s]*\)?/g, (_, name) => (
                options?.stripAttachments ? ' ' : String(name || '').split(/[\\/]+/).filter(Boolean).pop() || '附件'
            ))
            .replace(/!\[([^\]]*)\]\((?:\/uploads\/|\/api\/attachments\/)[^)\s]*\)?/g, (_, alt) => (
                options?.stripAttachments ? ' ' : (String(alt || '').split(/[\\/]+/).filter(Boolean).pop() || '图片')
            ))
            .replace(/(?:\/uploads\/|\/api\/attachments\/)[^\s)\]]+/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function extractChatAttachmentNames(raw) {
        const textApi = window.Pivot?.moduleApi?.('chat.text');
        if (textApi?.extractAttachmentNamesFromText) return textApi.extractAttachmentNamesFromText(raw);
        return [];
    }

    function runInSessionSearch(keyword) {
        clearTimeout(searchTimer);
        searchRequest?.controller.abort();
        searchRequest = null;
        const query = String(keyword || '').trim().slice(0, 200);
        const sessionId = currentSessionKey();
        searchMatches = [];
        searchCursor = -1;
        if (query && sessionId) {
            const request = { query, sessionId, controller: new AbortController(), next: '0', loading: true };
            searchRequest = request;
            searchTimer = setTimeout(() => void fetchSearchPage(request), 180);
        }
        updateSearchStatus();
    }

    async function fetchSearchPage(request) {
        const current = () => request === searchRequest && request.sessionId === currentSessionKey();
        request.loading = true;
        updateSearchStatus();
        try {
            const initialCount = searchMatches.length;
            do {
                const params = new URLSearchParams({ keyword: request.query, afterId: request.next });
                const response = await resolveApiFetch()(`${resolveApiBase()}/sessions/${encodeURIComponent(request.sessionId)}/message-search?${params}`,
                    { signal: request.controller.signal });
                if (!response.ok) throw new Error('查找会话失败');
                const page = await response.json();
                if (!current()) return;
                request.next = page.nextAfterId ? String(page.nextAfterId) : '';
                searchMatches.push(...(page.matches || []));
            } while (request.next && searchMatches.length === initialCount);
            if (searchCursor < 0 && searchMatches.length) {
                searchCursor = 0;
                await locateSearchMatch();
            }
        } catch (error) {
            if (current() && error.name !== 'AbortError') request.failed = true;
        } finally {
            request.loading = false;
            if (current()) updateSearchStatus();
        }
    }

    async function locateSearchMatch() {
        const entry = searchMatches[searchCursor];
        if (!entry) return;
        const state = searchRequest;
        if (!getSessionMessageEntries().some(row => row.id === String(entry.id))) {
            await window.Pivot.legacy.selectSession?.(state.sessionId, undefined, { targetMessageId: entry.id });
        }
        if (state === searchRequest && entry === searchMatches[searchCursor]) scrollToMessageEntry(entry);
    }

    async function stepInSessionSearch(delta) {
        const state = searchRequest;
        if (!state || state.loading) return;
        if (state.failed) { state.failed = false; await fetchSearchPage(state); return; }
        if (!searchMatches.length) return;
        if (delta > 0 && searchCursor === searchMatches.length - 1 && state.next) await fetchSearchPage(state);
        if (state !== searchRequest || state.failed) return;
        if (!searchMatches.length) return;
        searchCursor = (searchCursor + delta + searchMatches.length) % searchMatches.length;
        updateSearchStatus();
        await locateSearchMatch();
    }

    function setInSessionSearchOpen(open) {
        const bar = document.getElementById('chat-in-session-search');
        const input = document.getElementById('chat-in-session-search-input');
        const btn = document.getElementById('chat-in-session-search-btn');
        if (!bar || !input) return;
        const next = Boolean(open);
        bar.hidden = !next;
        btn?.classList.toggle('is-active', next);
        if (next) {
            input.focus();
            input.select();
            if (input.value.trim()) runInSessionSearch(input.value);
        } else {
            runInSessionSearch('');
        }
    }

    function extractMarkdownHeadings(content) {
        const text = String(content || '').replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '');
        return (globalThis.marked?.lexer(text) || []).filter(token => token.type === 'heading').slice(0, 12)
            .map(token => token.text.replace(/[*_`~]/g, '').trim());
    }

    function outlineButton(item) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn-secondary chat-outline-item is-${item.kind}`;
        if (item.kind === 'turn') {
            const head = document.createElement('span');
            head.className = 'chat-outline-turn-head';
            const badge = document.createElement('span');
            badge.className = 'chat-outline-turn-badge';
            badge.textContent = `第 ${item.turnNo} 轮`;
            head.appendChild(badge);
            if (item.onlyFiles) {
                const fileTag = document.createElement('span');
                fileTag.className = 'chat-outline-file-chip';
                fileTag.textContent = '附件';
                head.appendChild(fileTag);
            } else if (item.files.length) {
                item.files.slice(0, 2).forEach(fileName => {
                    const chip = document.createElement('span');
                    chip.className = 'chat-outline-file-chip';
                    chip.textContent = fileName;
                    chip.title = fileName;
                    head.appendChild(chip);
                });
                if (item.files.length > 2) {
                    const more = document.createElement('span');
                    more.className = 'chat-outline-file-chip';
                    more.textContent = `+${item.files.length - 2}`;
                    head.appendChild(more);
                }
            }
            const titleSpan = document.createElement('span');
            titleSpan.className = 'chat-outline-item-title';
            titleSpan.textContent = item.label;
            titleSpan.title = item.label;
            btn.append(head, titleSpan);
        } else if (item.kind === 'star') {
            const head = document.createElement('span');
            head.className = 'chat-outline-turn-head';
            const badge = document.createElement('span');
            badge.className = 'chat-outline-star-badge';
            badge.textContent = '已收藏';
            head.appendChild(badge);
            const titleSpan = document.createElement('span');
            titleSpan.className = 'chat-outline-item-title';
            titleSpan.textContent = item.label;
            titleSpan.title = item.label;
            btn.append(head, titleSpan);
        } else {
            const titleSpan = document.createElement('span');
            titleSpan.className = 'chat-outline-heading-text';
            titleSpan.textContent = item.label;
            titleSpan.title = item.label;
            btn.appendChild(titleSpan);
        }
        btn.addEventListener('click', () => {
            if (window.matchMedia('(max-width: 900px)').matches) setOutlineOpen(false, { restoreFocus: false });
            scrollToMessageEntry(item.entry, item.headingIndex);
        });
        return btn;
    }

    function renderOutlineList() {
        const drawer = document.getElementById('chat-outline-drawer');
        const list = document.getElementById('chat-outline-list');
        const countEl = document.getElementById('chat-outline-count');
        if (!drawer || !list || drawer.hidden) return;
        const olderButton = document.getElementById('chat-outline-load-older');
        if (olderButton) olderButton.hidden = !window.Pivot?.moduleApi?.('chat.messageVirtualizer')?.hasOlder?.();
        const entries = getSessionMessageEntries();
        const starred = outlineFilter === 'starred' ? readStarredSet() : null;
        const identity = JSON.stringify([currentUserId(), currentSessionKey(), outlineFilter]);
        if (outlineState?.identity !== identity || outlineState.list !== list) {
            outlineState = { identity, list, cache: new Map(), limit: outlinePageSize };
            list.replaceChildren();
        }
        const state = outlineState;
        const cache = new Map();
        const items = [];
        let turnNo = 0;
        for (const entry of entries) {
            if (entry.role === 'user') turnNo++;
            if (starred && (entry.role !== 'assistant' || !starred.has(entry.id))) continue;
            const previous = state.cache.get(entry.id);
            let group = previous;
            if (!previous || previous.entry.content !== entry.content || previous.entry.role !== entry.role
                || previous.entry.element !== entry.element || previous.turnNo !== turnNo) {
                group = { entry, turnNo, items: [] };
                if (entry.role === 'user') {
                    const files = extractChatAttachmentNames(entry.content);
                    const cleanText = sanitizeChatSummary(entry.content, { stripAttachments: true });
                    const label = cleanText ? cleanText.slice(0, 64)
                        : (files.length ? files.slice(0, 2).join('、') + (files.length > 2 ? ` 等 ${files.length} 个文件` : '') : '新提问');
                    group.items.push({ kind: 'turn', turnNo, label, files: cleanText ? files : [], onlyFiles: !cleanText && files.length > 0, entry });
                } else if (starred) {
                    group.items.push({ kind: 'star', label: sanitizeChatSummary(entry.content).slice(0, 68) || '收藏的回复', entry });
                } else if (entry.role === 'assistant') {
                    group.items = extractMarkdownHeadings(entry.content).map((label, headingIndex) => ({ kind: 'heading', label, entry, headingIndex }));
                }
            }
            cache.set(entry.id, group);
            items.push(...group.items);
        }
        state.cache = cache;
        const summary = starred ? `${items.length} 收藏` : `${turnNo} 轮`;
        if (countEl && countEl.textContent !== summary) countEl.textContent = summary;
        const nodes = items.slice(0, state.limit).map(item => item.node ||= outlineButton(item));
        if (!items.length) {
            if (!state.empty) {
                state.empty = document.createElement('div');
                state.empty.className = 'chat-outline-empty';
                state.empty.textContent = starred ? '暂无收藏的回复' : '开始对话后，这里将自动生成目录';
            }
            nodes.push(state.empty);
        }
        if (items.length > state.limit) {
            if (!state.more) {
                const more = document.createElement('button');
                more.type = 'button';
                more.className = 'btn-secondary';
                more.textContent = '加载更多目录项';
                more.addEventListener('click', () => {
                    if (state !== outlineState) return;
                    const first = state.limit;
                    state.limit += outlinePageSize;
                    renderOutlineList();
                    list.children[first]?.focus({ preventScroll: true });
                });
                state.more = more;
            }
            nodes.push(state.more);
        }
        // 保留未变更按钮及其键盘焦点，流式回复只替换发生变化的目录项。
        const retained = new Set(nodes);
        for (const node of Array.from(list.children)) if (!retained.has(node)) node.remove();
        nodes.forEach((node, i) => {
            if (list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
        });
    }

    function setOutlineOpen(open, { restoreFocus = true } = {}) {
        const drawer = document.getElementById('chat-outline-drawer');
        const btn = document.getElementById('chat-outline-toggle-btn');
        if (!drawer || drawer.hidden === !open) return;
        const next = Boolean(open);
        drawer.hidden = !next;
        btn?.setAttribute('aria-pressed', String(next));
        btn?.classList.toggle('is-active', next);
        document.getElementById('chat-workspace-view')?.classList.toggle('chat-outline-open', next);
        if (next) {
            window.Pivot.moduleApi('chat.uxInteractions')?.closeCitationDrawer?.({ restoreFocus: false });
            window.Pivot.moduleApi('chat.previewDrawer')?.close?.({ restoreFocus: false, reason: 'outline-open' });
            window.Pivot?.ArtifactViewer?.close?.({ restoreFocus: false });
            renderOutlineList();
            document.getElementById('chat-outline-close-btn')?.focus({ preventScroll: true });
        } else if (restoreFocus && btn?.isConnected) btn.focus({ preventScroll: true });
    }

    function closeActionPopover({ restoreFocus = false } = {}) {
        if (!activeActionPopover) return;
        const { pop, trigger } = activeActionPopover;
        activeActionPopover = null;
        pop.remove();
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    }

    function openPositionedPopover(trigger, titleText, items) {
        closeActionPopover();
        const pop = document.createElement('div');
        pop.className = 'chat-action-popover';
        pop.setAttribute('role', 'menu');
        pop.setAttribute('aria-label', titleText);

        const title = document.createElement('div');
        title.className = 'chat-action-popover-title';
        title.textContent = titleText;
        pop.appendChild(title);

        items.forEach(item => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-secondary chat-action-popover-item';
            btn.setAttribute('role', 'menuitem');
            const left = document.createElement('span');
            left.textContent = item.label;
            btn.appendChild(left);
            if (item.hint) {
                const right = document.createElement('small');
                right.textContent = item.hint;
                btn.appendChild(right);
            }
            btn.addEventListener('click', event => {
                // 切换菜单时阻止这次点击继续冒泡，避免外部点击处理器关闭刚打开的子菜单。
                event.stopPropagation();
                closeActionPopover({ restoreFocus: true });
                item.onClick?.();
            });
            pop.appendChild(btn);
        });

        document.body.appendChild(pop);
        const triggerRect = trigger.getBoundingClientRect();
        const popRect = pop.getBoundingClientRect();
        const left = Math.max(12, Math.min(window.innerWidth - popRect.width - 12, triggerRect.left));
        const above = triggerRect.top - popRect.height - 6;
        const top = above >= 12 ? above : Math.min(window.innerHeight - popRect.height - 12, triggerRect.bottom + 6);
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
        activeActionPopover = { pop, trigger };
        trigger.setAttribute('aria-expanded', 'true');
        pop.querySelector('button')?.focus({ preventScroll: true });
    }

    async function copyMessageAsRichText(messageContent) {
        const body = messageContent?.querySelector('.text-body');
        if (!body) return;
        const clone = body.cloneNode(true);
        clone.querySelectorAll('.thought-block, .code-toolbar, .code-more-menu, .mermaid-toolbar, .mermaid-more-menu, .chat-chart-toolbar, .table-toolbar, .code-collapse-footer').forEach(el => el.remove());
        const html = clone.innerHTML;
        const plain = clone.innerText || '';
        try {
            if (window.navigator.clipboard?.write && typeof globalThis.ClipboardItem === 'function') {
                const item = new globalThis.ClipboardItem({
                    'text/html': new Blob([html], { type: 'text/html' }),
                    'text/plain': new Blob([plain], { type: 'text/plain' })
                });
                await window.navigator.clipboard.write([item]);
                window.Pivot?.legacy?.showToast?.('已复制为富文本，可直接粘贴至 Word 或邮件');
                return;
            }
        } catch (_) { /* 降级纯文本复制 */ }
        try {
            await window.navigator.clipboard?.writeText?.(plain);
            window.Pivot?.legacy?.showToast?.('当前环境不支持富文本剪贴板，已复制纯文本', 'info');
        } catch (_) {
            window.Pivot?.legacy?.showToast?.('复制失败，请手动选择复制', 'error');
        }
    }

    function exportSingleMessageMarkdown(messageContent) {
        const text = window.Pivot?.moduleApi?.('chat.sessionActions')?.extractMessageTextForClipboard?.(messageContent)
            || String(messageContent?._rawMessageContent || messageContent?.querySelector('.text-body')?.innerText || '').trim();
        if (!text) {
            window.Pivot?.legacy?.showToast?.('没有可导出的回复内容', 'warning');
            return;
        }
        const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
        const url = window.URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `对话回复_${Date.now()}.md`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => window.URL.revokeObjectURL(url), 10000);
        window.Pivot?.legacy?.showToast?.('已导出为 Markdown 文件');
    }

    function openModelRegeneratePopover(trigger, messageId) {
        const models = (window.Pivot?.legacy?._cachedModels || []).filter(model =>
            window.Pivot?.moduleApi?.('chat.ui')?.isSelectableModelForCurrentUser?.(model) !== false
        );
        if (!models.length) {
            window.Pivot?.legacy?.showToast?.('暂无可切换的其他模型', 'warning');
            return;
        }
        openPositionedPopover(trigger, '选择模型重新回答', models.slice(0, 16).map(model => ({
            label: model.name,
            hint: Number(model.supports_reasoning || 0) === 1 ? '推理' : '',
            onClick: () => {
                window.Pivot?.moduleApi?.('chat.sessionActions')?.regenerateMsg?.(messageId, null, { overrideModelId: model.id });
            }
        })));
    }

    const USER_COLLAPSE_THRESHOLD_PX = 280;
    const USER_COLLAPSE_CHEVRON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>';

    function resolveUserCollapseParts(msgEl) {
        if (!msgEl || !msgEl.classList?.contains('user') || !msgEl.isConnected) return null;
        if (msgEl.classList.contains('is-resending') || msgEl.querySelector('.message-inline-editor')) return null;
        const contentEl = msgEl.querySelector('.message-content');
        if (!contentEl) return null;
        const attachmentTextEl = contentEl.querySelector('.message-user-text');
        if (attachmentTextEl) {
            const bodyEl = attachmentTextEl.querySelector('.user-message-text-body');
            return bodyEl ? { bodyEl, toggleHost: attachmentTextEl, insertBefore: null } : null;
        }
        const bodyEl = contentEl.querySelector('.text-body');
        if (!bodyEl) return null;
        return { bodyEl, toggleHost: contentEl, insertBefore: contentEl.querySelector('.message-actions') || null };
    }

    function updateUserCollapseToggle(button, expanded) {
        const nextState = String(Boolean(expanded));
        if (button.dataset.expanded === nextState) return;
        button.dataset.expanded = nextState;
        button.setAttribute('aria-expanded', nextState);
        button.classList.toggle('is-expanded', Boolean(expanded));
        const label = expanded ? '收起' : '展开全部';
        window.Pivot?.legacy?.PivotSafeHtml?.setHtml?.(button, `<span>${label}</span>${USER_COLLAPSE_CHEVRON_SVG}`);
    }

    function syncUserMessageCollapse(msgEl) {
        const parts = resolveUserCollapseParts(msgEl);
        if (!parts) return;
        const { bodyEl, toggleHost, insertBefore } = parts;
        const fullHeight = bodyEl.scrollHeight;
        if (!fullHeight) return;
        const existingToggle = toggleHost.querySelector(':scope > [data-user-collapse-toggle]');
        if (fullHeight <= USER_COLLAPSE_THRESHOLD_PX) {
            bodyEl.classList.remove('user-message-collapsible', 'is-collapsed', 'is-expanded');
            existingToggle?.remove();
            delete msgEl.dataset.userCollapseState;
            return;
        }
        const expanded = msgEl.dataset.userCollapseState === 'expanded';
        bodyEl.classList.add('user-message-collapsible');
        bodyEl.classList.toggle('is-collapsed', !expanded);
        bodyEl.classList.toggle('is-expanded', expanded);
        let toggleBtn = existingToggle;
        if (!toggleBtn) {
            toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'btn-secondary user-message-collapse-toggle';
            toggleBtn.dataset.userCollapseToggle = '1';
            if (insertBefore && insertBefore.parentElement === toggleHost) toggleHost.insertBefore(toggleBtn, insertBefore);
            else toggleHost.appendChild(toggleBtn);
        }
        updateUserCollapseToggle(toggleBtn, expanded);
    }

    function syncUserMessageCollapses() {
        const container = document.getElementById('message-container');
        if (!container) return;
        container.querySelectorAll('.message.user').forEach(syncUserMessageCollapse);
    }

    function expandUserMessage(msgEl) {
        const parts = resolveUserCollapseParts(msgEl);
        if (!parts || !parts.bodyEl.classList.contains('is-collapsed')) return;
        msgEl.dataset.userCollapseState = 'expanded';
        syncUserMessageCollapse(msgEl);
    }

    function suspendUserMessageCollapse(msgEl) {
        if (!msgEl || !msgEl.classList?.contains('user')) return;
        msgEl.querySelectorAll('.user-message-collapsible').forEach(el => {
            el.classList.remove('user-message-collapsible', 'is-collapsed', 'is-expanded');
        });
        msgEl.querySelectorAll('[data-user-collapse-toggle]').forEach(el => el.remove());
    }

    function enhanceAssistantActionBars() {
        const container = document.getElementById('message-container');
        if (!container) return;
        const starred = readStarredSet();

        container.querySelectorAll('.message.assistant').forEach(msgEl => {
            const msgId = String(msgEl.dataset.messageId || '').trim();
            if (msgId && starred.has(msgId)) msgEl.classList.add('is-starred-message');
            const actions = msgEl.querySelector('.message-actions');
            if (!actions || actions.dataset.uxAdvBound === '1') return;
            actions.dataset.uxAdvBound = '1';

            const ttsBtn = document.createElement('button');
            ttsBtn.type = 'button';
            ttsBtn.className = 'action-btn btn-secondary';
            ttsBtn.dataset.uxAdvAction = 'tts';
            ttsBtn.title = '朗读这条回复';
            ttsBtn.setAttribute('aria-label', '朗读回复');
            ttsBtn.setAttribute('aria-pressed', 'false');
            window.Pivot?.legacy?.PivotSafeHtml?.setHtml?.(
                ttsBtn,
                '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>'
            );

            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'action-btn btn-secondary';
            moreBtn.dataset.uxAdvAction = 'more';
            moreBtn.title = '更多回复操作（换模型重答 / 复制 / 收藏 / 分享 / 存知识库）';
            moreBtn.setAttribute('aria-label', '更多回复操作');
            moreBtn.setAttribute('aria-haspopup', 'menu');
            moreBtn.setAttribute('aria-expanded', 'false');
            window.Pivot?.legacy?.PivotSafeHtml?.setHtml?.(
                moreBtn,
                '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="1.4"></circle><circle cx="12" cy="12" r="1.4"></circle><circle cx="12" cy="19" r="1.4"></circle></svg>'
            );

            // 朗读置于删除按钮之前，更多按钮始终排在最后
            const deleteBtn = actions.querySelector('[data-message-action="delete"]');
            if (deleteBtn) actions.insertBefore(ttsBtn, deleteBtn);
            else actions.appendChild(ttsBtn);
            actions.appendChild(moreBtn);
        });
    }

    function bindEvents() {
        document.getElementById('chat-in-session-search-btn')?.addEventListener('click', () => {
            setInSessionSearchOpen(Boolean(document.getElementById('chat-in-session-search')?.hidden));
        });
        document.getElementById('chat-in-session-search-close')?.addEventListener('click', () => setInSessionSearchOpen(false));
        document.getElementById('chat-in-session-search-prev')?.addEventListener('click', () => stepInSessionSearch(-1));
        document.getElementById('chat-in-session-search-next')?.addEventListener('click', () => stepInSessionSearch(1));
        document.getElementById('chat-in-session-search-input')?.addEventListener('input', event => runInSessionSearch(event.target.value));
        document.getElementById('chat-in-session-search-input')?.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                setInSessionSearchOpen(false);
            } else if (event.key === 'Enter') {
                event.preventDefault();
                stepInSessionSearch(event.shiftKey ? -1 : 1);
            }
        });

        document.getElementById('chat-outline-toggle-btn')?.addEventListener('click', () => {
            setOutlineOpen(Boolean(document.getElementById('chat-outline-drawer')?.hidden));
        });
        document.getElementById('chat-outline-close-btn')?.addEventListener('click', () => setOutlineOpen(false));
        document.getElementById('chat-outline-load-older')?.addEventListener('click', async event => {
            const button = event.currentTarget;
            button.disabled = true;
            try { await window.Pivot.moduleApi('chat.messageVirtualizer')?.loadOlderMessages?.(); }
            finally { button.disabled = false; renderOutlineList(); }
        });
        document.addEventListener('pivot:chat-history-loaded', renderOutlineList);
        document.addEventListener('pivot:chat-session-changing', () => {
            outlineState = null;
            document.getElementById('chat-outline-list')?.replaceChildren();
            closeActionPopover();
            setOutlineOpen(false, { restoreFocus: false });
            setInSessionSearchOpen(false);
        });
        document.querySelectorAll('[data-outline-filter]').forEach(btn => {
            btn.addEventListener('click', () => {
                outlineFilter = btn.dataset.outlineFilter === 'starred' ? 'starred' : 'all';
                document.querySelectorAll('[data-outline-filter]').forEach(node => {
                    const active = node === btn;
                    node.classList.toggle('is-active', active);
                    node.setAttribute('aria-selected', String(active));
                });
                renderOutlineList();
            });
        });

        document.addEventListener('keydown', event => {
            if (event.altKey && event.key.toLowerCase() === 'f') {
                if (document.body?.dataset.activeWorkspace === 'chat') {
                    event.preventDefault();
                    setInSessionSearchOpen(true);
                }
            } else if (event.key === 'Escape') {
                if (activeActionPopover) {
                    event.preventDefault();
                    closeActionPopover({ restoreFocus: true });
                } else setOutlineOpen(false);
            }
        });

        document.addEventListener('click', event => {
            const collapseBtn = event.target.closest?.('[data-user-collapse-toggle]');
            if (collapseBtn) {
                const userMsg = collapseBtn.closest('.message.user');
                if (userMsg) {
                    const expanded = userMsg.dataset.userCollapseState === 'expanded';
                    userMsg.dataset.userCollapseState = expanded ? 'collapsed' : 'expanded';
                    syncUserMessageCollapse(userMsg);
                }
                return;
            }
            if (activeActionPopover && !activeActionPopover.pop.contains(event.target) && !event.target.closest?.('[data-ux-adv-action="more"]')) {
                closeActionPopover();
            }
            const advBtn = event.target.closest?.('[data-ux-adv-action]');
            if (!advBtn) return;
            const msgEl = advBtn.closest('.message.assistant');
            const contentEl = msgEl?.querySelector('.message-content');
            if (!msgEl || !contentEl) return;

            if (advBtn.dataset.uxAdvAction === 'tts') {
                const toggle = () => window.Pivot.moduleApi('chat.replyReadAloud').toggle?.(msgEl, advBtn);
                const platform = window.Pivot.moduleApi('chat.voicePlatform');
                if (platform?.run) void platform.run('read', advBtn, toggle);
                else void toggle();
                return;
            }
            if (advBtn.dataset.uxAdvAction === 'more') {
                event.stopPropagation();
                const msgId = Number.parseInt(msgEl.dataset.messageId || '', 10);
                const hasId = Number.isSafeInteger(msgId) && msgId > 0;
                const starredNow = hasId && isMessageStarred(msgId);
                const menuItems = [];
                if (hasId && !contentEl.dataset.chatAgentRunId) {
                    menuItems.push({ label: '换模型重新回答', hint: '›', onClick: () => openModelRegeneratePopover(advBtn, msgId) });
                    menuItems.push({ label: '双模型候选', onClick: () => window.Pivot.moduleApi('chat.replyVersions')?.openCandidates?.(advBtn) });
                }
                menuItems.push(
                    { label: '复制为富文本（Word/邮件）', onClick: () => void copyMessageAsRichText(contentEl) },
                    { label: '导出单条为 Markdown', onClick: () => exportSingleMessageMarkdown(contentEl) }
                );
                if (hasId) {
                    const sessionId = currentSessionKey();
                    const title = document.getElementById('current-title')?.textContent?.trim();
                    menuItems.push(
                        { label: starredNow ? '取消收藏回复' : '收藏这条回复', onClick: () => toggleMessageStar(msgId, msgEl) },
                        { label: '分享这条回复', onClick: () => window.Pivot.moduleApi('chat.history').openShares(advBtn, sessionId, title, msgId) },
                        { label: '沉淀至知识库草稿', onClick: () => window.Pivot.moduleApi('chat.history').openKnowledge(advBtn, sessionId, title, msgId) }
                    );
                }
                openPositionedPopover(advBtn, '回复扩展操作', menuItems);
            }
        });

        const container = document.getElementById('message-container');
        if (container && typeof window.Pivot?.observeMessageContainer === 'function') {
            window.Pivot.observeMessageContainer(container, () => {
                enhanceAssistantActionBars();
                syncUserMessageCollapses();
                renderOutlineList();
            });
        } else if (container && typeof window.MutationObserver === 'function') {
            const observer = new window.MutationObserver(() => {
                enhanceAssistantActionBars();
                syncUserMessageCollapses();
                renderOutlineList();
            });
            observer.observe(container, { childList: true, subtree: true });
        }

        document.addEventListener('pivot:chat-session-updated', () => {
            closeActionPopover();
            // 历史定位会重新加载同一会话，保留搜索词和当前匹配序号。
            if (searchRequest && searchRequest.sessionId !== currentSessionKey()) setInSessionSearchOpen(false);
            enhanceAssistantActionBars();
            syncUserMessageCollapses();
            renderOutlineList();
        });

        enhanceAssistantActionBars();
        syncUserMessageCollapses();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.Pivot?.exposeModule?.('chat.uxAdvanced', {
        closeActionPopover,
        expandUserMessage,
        openInSessionSearch: () => setInSessionSearchOpen(true),
        renderOutlineList,
        setOutlineOpen,
        suspendUserMessageCollapse,
        syncUserMessageCollapse,
    });
})();
