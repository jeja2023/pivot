/* 对话工作区 P0 布局、顶栏操作、空态迎宾、回到底部及代码块/表格可读性增强 */
(function initializeChatUxLayout() {
    'use strict';

    const WIDE_LAYOUT_KEY = 'pivot_chat_wide_layout';
    const CODE_COLLAPSE_LINE_THRESHOLD = 28;
    const EMPTY_PROMPTS = Object.freeze([
        {
            title: '总结文档或会议纪要',
            desc: '提炼核心结论、关键数据与下一步待办事项',
            prompt: '请帮我整理以下内容，按「核心结论 / 关键事实 / 待办行动项」输出结构化摘要：\n'
        },
        {
            title: '起草与润色公文材料',
            desc: '按规范政务与办公行文风格优化结构与措辞',
            prompt: '请按正式公文写作规范，帮我起草/润色以下材料，要求语言严谨、层次清晰：\n'
        },
        {
            title: '对比分析与表格整理',
            desc: '将多段零散信息归纳为清晰 Markdown 对比表',
            prompt: '请将以下信息按关键维度整理为对比表格，并在表后给出简明分析建议：\n'
        },
        {
            title: '代码排查与结构讲解',
            desc: '定位报错根因、分析调用链路并给出最小修复方案',
            prompt: '请帮我分析以下代码或报错信息，指出根因、影响范围和最小修复建议：\n'
        }
    ]);

    let currentSessionMeta = { id: '', title: '', systemPrompt: '' };
    let scrollSyncRaf = 0;

    function getChatView() {
        return document.getElementById('chat-workspace-view');
    }

    function getMessageContainer() {
        return document.getElementById('message-container');
    }

    function applyWideLayout(enabled, { persist = true } = {}) {
        const view = getChatView();
        const btn = document.getElementById('chat-layout-width-btn');
        const next = Boolean(enabled);
        view?.classList.toggle('is-wide-layout', next);
        btn?.setAttribute('aria-pressed', String(next));
        btn?.classList.toggle('is-active', next);
        const label = btn?.querySelector('.chat-header-action-label');
        if (label) label.textContent = next ? '标准' : '宽屏';
        if (persist) {
            try {
                window.localStorage.setItem(WIDE_LAYOUT_KEY, next ? '1' : '0');
            } catch (_) { /* 忽略本地存储限制 */ }
        }
    }

    function readStoredWideLayout() {
        try {
            return window.localStorage.getItem(WIDE_LAYOUT_KEY) === '1';
        } catch (_) {
            return false;
        }
    }

    function renderEmptyPromptCards() {
        const host = document.getElementById('chat-empty-prompts');
        if (!host || host.dataset.rendered === '1') return;
        host.dataset.rendered = '1';
        host.replaceChildren();
        EMPTY_PROMPTS.forEach(item => {
            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'btn-secondary chat-empty-prompt-card';
            const strong = document.createElement('strong');
            strong.textContent = item.title;
            const desc = document.createElement('span');
            desc.textContent = item.desc;
            card.append(strong, desc);
            card.addEventListener('click', () => {
                const input = document.getElementById('user-input');
                if (!input) return;
                input.value = item.prompt;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.focus();
                input.setSelectionRange(input.value.length, input.value.length);
                window.Pivot?.legacy?.resizeUserInput?.();
            });
            host.appendChild(card);
        });
    }

    function syncEmptyChatState() {
        const view = getChatView();
        const container = getMessageContainer();
        if (!view || !container) return;
        const hasMessages = Boolean(container.querySelector('.message, .error-detail'));
        const virtualizer = window.Pivot?.moduleApi?.('chat.messageVirtualizer');
        const hasVirtualRecords = Boolean(virtualizer?.isActive?.() && (virtualizer.getRecords?.()?.length || 0) > 0);
        const isEmpty = !hasMessages && !hasVirtualRecords;
        view.classList.toggle('is-empty-chat', isEmpty);
        if (isEmpty) renderEmptyPromptCards();
        syncScrollBottomButton();
    }

    function updateSessionHeaderMeta(meta = {}) {
        const sessionId = String(meta.sessionId ?? window.Pivot?.legacy?.currentSessionId ?? '').trim();
        const title = String(meta.title ?? document.getElementById('current-title')?.textContent ?? '').trim();
        const hasPromptField = Object.prototype.hasOwnProperty.call(meta, 'systemPrompt');
        const systemPrompt = hasPromptField
            ? String(meta.systemPrompt || '').trim()
            : (sessionId && sessionId === currentSessionMeta.id ? currentSessionMeta.systemPrompt : '');
        currentSessionMeta = { id: sessionId, title, systemPrompt };
        const badge = document.getElementById('chat-header-prompt-badge');
        if (badge) {
            badge.classList.toggle('hidden', !sessionId || !systemPrompt);
            if (systemPrompt) {
                badge.title = `当前会话系统提示词：${systemPrompt.slice(0, 120)}${systemPrompt.length > 120 ? '…' : ''}`;
            }
        }
    }

    function syncScrollBottomButton() {
        const btn = document.getElementById('chat-scroll-bottom-btn');
        const container = getMessageContainer();
        const view = getChatView();
        if (!btn || !container || !view) return;
        if (view.classList.contains('is-empty-chat')) {
            btn.hidden = true;
            return;
        }
        const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
        const generating = window.Pivot?.moduleApi?.('chat.generations')?.phase?.() === 'generating';
        const paused = Boolean(window.Pivot?.moduleApi?.('chat.scroll')?.isAutoFollowPaused?.());
        const title = generating ? '回到最新回复（正在生成）' : '回到最新回复';
        btn.classList.toggle('is-streaming', generating);
        if (btn.title !== title) btn.title = title;
        const hasNewer = window.Pivot?.moduleApi?.('chat.messageVirtualizer')?.hasNewer?.();
        btn.hidden = !hasNewer && !(generating && paused && distance > 24) && distance <= 160;
    }

    function scheduleScrollBottomSync() {
        if (scrollSyncRaf) return;
        scrollSyncRaf = window.requestAnimationFrame(() => {
            scrollSyncRaf = 0;
            syncScrollBottomButton();
        });
    }

    function enhanceCodeBlocks(root) {
        if (!root?.querySelectorAll) return;
        root.querySelectorAll('.code-block').forEach(block => {
            if (block.dataset.codeUxEnhanced === '1') return;
            const codeEl = block.querySelector('pre code');
            const toolbar = block.querySelector('.code-toolbar');
            const actions = block.querySelector('.code-toolbar-actions');
            const langEl = block.querySelector('.code-language');
            if (!codeEl || !toolbar || !actions) return;
            block.dataset.codeUxEnhanced = '1';

            const rawText = String(codeEl.textContent || '');
            const lineCount = rawText ? rawText.split('\n').length : 0;
            if (langEl && lineCount > 1 && !langEl.querySelector('.code-line-count')) {
                const countBadge = document.createElement('span');
                countBadge.className = 'code-line-count';
                countBadge.textContent = `${lineCount} 行`;
                langEl.appendChild(countBadge);
            }

            if (!block.classList.contains('code-preview-block') && lineCount >= CODE_COLLAPSE_LINE_THRESHOLD && !block.querySelector('.code-collapse-footer')) {
                block.classList.add('is-collapsed');
                const footer = document.createElement('div');
                footer.className = 'code-collapse-footer';
                const toggleBtn = document.createElement('button');
                toggleBtn.type = 'button';
                toggleBtn.className = 'btn-secondary';
                toggleBtn.dataset.codeUx = 'collapse';
                toggleBtn.textContent = `展开全部（共 ${lineCount} 行）`;
                footer.appendChild(toggleBtn);
                block.appendChild(footer);
            }
        });
    }

    function tableToCsv(table) {
        return Array.from(table.querySelectorAll('tr')).map(row => (
            Array.from(row.querySelectorAll('th, td')).map(cell => {
                const value = String(cell.textContent || '').replace(/\s+/g, ' ').trim();
                return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
            }).join(',')
        )).join('\r\n');
    }

    function downloadTableCsv(table) {
        const csv = tableToCsv(table);
        if (!csv) return;
        const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
        const url = window.URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `对话表格_${Date.now()}.csv`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => window.URL.revokeObjectURL(url), 10000);
        window.Pivot?.legacy?.showToast?.('表格已导出为 CSV');
    }

    function openTableZoomModal(table) {
        document.getElementById('chat-table-zoom-modal')?.remove();
        const overlay = document.createElement('div');
        overlay.id = 'chat-table-zoom-modal';
        overlay.className = 'modal-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', '放大查看表格');

        const dialog = document.createElement('section');
        dialog.className = 'modal workspace-modal';
        const header = document.createElement('div');
        header.className = 'workspace-modal-header';
        const titleWrap = document.createElement('div');
        const heading = document.createElement('h3');
        heading.textContent = '表格放大视图';
        titleWrap.appendChild(heading);

        const actionWrap = document.createElement('div');
        actionWrap.className = 'agent-modal-header-actions';
        const exportBtn = document.createElement('button');
        exportBtn.type = 'button';
        exportBtn.className = 'btn-secondary';
        exportBtn.textContent = '导出 CSV';
        exportBtn.addEventListener('click', () => downloadTableCsv(table));

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'btn-secondary btn-danger-outline workspace-modal-close';
        closeBtn.textContent = '关闭';
        const closeModal = () => {
            document.removeEventListener('keydown', onKeydown);
            overlay.remove();
        };
        const onKeydown = event => {
            if (event.key === 'Escape') closeModal();
        };
        closeBtn.addEventListener('click', closeModal);
        overlay.addEventListener('click', event => {
            if (event.target === overlay) closeModal();
        });
        document.addEventListener('keydown', onKeydown);
        actionWrap.append(exportBtn, closeBtn);
        header.append(titleWrap, actionWrap);

        const body = document.createElement('div');
        body.className = 'chat-table-modal-body';
        const cloned = table.cloneNode(true);
        cloned.classList.add('data-table');
        body.appendChild(cloned);

        dialog.append(header, body);
        overlay.appendChild(dialog);
        document.body.appendChild(overlay);
        closeBtn.focus();
    }

    const TABLE_ZOOM_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>';
    const TABLE_CSV_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>';

    function enhanceTables(root) {
        if (!root?.querySelectorAll) return;
        root.querySelectorAll('.table-wrapper').forEach(wrapper => {
            const toolbar = wrapper.querySelector('.table-toolbar');
            if (!toolbar || toolbar.dataset.tableUxEnhanced === '1') return;
            toolbar.dataset.tableUxEnhanced = '1';

            const zoomBtn = document.createElement('button');
            zoomBtn.type = 'button';
            zoomBtn.className = 'btn-secondary table-icon-btn';
            zoomBtn.dataset.tableUx = 'zoom';
            zoomBtn.title = '放大查看表格';
            zoomBtn.setAttribute('aria-label', '放大查看表格');
            window.Pivot?.legacy?.PivotSafeHtml?.setHtml?.(zoomBtn, TABLE_ZOOM_ICON);

            const csvBtn = document.createElement('button');
            csvBtn.type = 'button';
            csvBtn.className = 'btn-secondary table-icon-btn';
            csvBtn.dataset.tableUx = 'csv';
            csvBtn.title = '导出 CSV';
            csvBtn.setAttribute('aria-label', '导出 CSV');
            window.Pivot?.legacy?.PivotSafeHtml?.setHtml?.(csvBtn, TABLE_CSV_ICON);

            toolbar.append(zoomBtn, csvBtn);
        });
    }

    function enhanceMessageSubtree(root) {
        enhanceCodeBlocks(root);
        enhanceTables(root);
    }

    async function editSessionPrompt() {
        const sessionId = String(window.Pivot?.legacy?.currentSessionId || '').trim();
        const title = String(document.getElementById('current-title')?.textContent || '').trim();
        if (!sessionId) {
            window.Pivot?.legacy?.showToast?.('请先选择或发起一个对话', 'warning');
            return;
        }
        await window.Pivot?.moduleApi?.('chat.sessionActions')?.setSessionSystemPrompt?.(sessionId, title);
    }

    function bindEvents() {
        applyWideLayout(readStoredWideLayout(), { persist: false });
        renderEmptyPromptCards();

        const container = getMessageContainer();
        if (container) {
            container.addEventListener('scroll', scheduleScrollBottomSync, { passive: true });
            const view = getChatView();
            if (view && typeof window.ResizeObserver === 'function') {
                const syncScrollbarWidth = () => {
                    view.style.setProperty('--chat-history-scrollbar', `${container.offsetWidth - container.clientWidth}px`);
                };
                syncScrollbarWidth();
                new window.ResizeObserver(syncScrollbarWidth).observe(container);
            }
            if (typeof window.Pivot?.observeMessageContainer === 'function') {
                window.Pivot.observeMessageContainer(container, () => {
                    syncEmptyChatState();
                    enhanceMessageSubtree(container);
                });
            } else if (typeof window.MutationObserver === 'function') {
                const observer = new window.MutationObserver(() => {
                    syncEmptyChatState();
                    enhanceMessageSubtree(container);
                });
                observer.observe(container, { childList: true, subtree: true });
            }
        }

        document.getElementById('chat-scroll-bottom-btn')?.addEventListener('click', () => {
            window.Pivot?.moduleApi?.('chat.scroll')?.resetAutoFollow?.();
            if (window.Pivot?.moduleApi?.('chat.messageVirtualizer')?.hasNewer?.()) {
                const sessionId = window.Pivot?.legacy?.currentSessionId;
                if (sessionId) void window.Pivot.legacy.selectSession?.(sessionId);
                return;
            }
            window.Pivot?.legacy?.scrollMessagesToBottom?.({ duration: 220 });
            syncScrollBottomButton();
        });

        document.getElementById('chat-layout-width-btn')?.addEventListener('click', () => {
            const view = getChatView();
            applyWideLayout(!view?.classList.contains('is-wide-layout'));
        });

        document.getElementById('current-title')?.addEventListener('click', () => {
            const sessionId = String(window.Pivot?.legacy?.currentSessionId || '').trim();
            if (!sessionId) return;
            const title = String(document.getElementById('current-title')?.textContent || '').trim();
            window.Pivot?.moduleApi?.('chat.sessionActions')?.renameSession?.(sessionId, title);
        });

        document.getElementById('chat-header-prompt-badge')?.addEventListener('click', editSessionPrompt);

        document.addEventListener('click', event => {
            const codeBtn = event.target.closest?.('[data-code-ux]');
            if (codeBtn) {
                if (codeBtn.closest('.code-more-menu')) return;
                const block = codeBtn.closest('.code-block');
                if (!block) return;
                if (codeBtn.dataset.codeUx === 'wrap') {
                    const next = !block.classList.contains('is-soft-wrap');
                    block.classList.toggle('is-soft-wrap', next);
                    codeBtn.setAttribute('aria-pressed', String(next));
                    codeBtn.textContent = next ? '不换行' : '换行';
                } else if (codeBtn.dataset.codeUx === 'collapse') {
                    const collapsed = block.classList.toggle('is-collapsed');
                    const lines = String(block.querySelector('pre code')?.textContent || '').split('\n').length;
                    codeBtn.textContent = collapsed ? `展开全部（共 ${lines} 行）` : '收起长代码';
                }
                return;
            }
            const tableBtn = event.target.closest?.('[data-table-ux]');
            if (tableBtn) {
                const table = tableBtn.closest('.table-wrapper')?.querySelector('table');
                if (!table) return;
                if (tableBtn.dataset.tableUx === 'csv') downloadTableCsv(table);
                else if (tableBtn.dataset.tableUx === 'zoom') openTableZoomModal(table);
            }
        });

        document.addEventListener('pivot:chat-session-updated', event => {
            updateSessionHeaderMeta(event.detail || {});
            syncEmptyChatState();
            enhanceMessageSubtree(getMessageContainer());
        });

        document.addEventListener('pivot:chat-generation-state', () => {
            syncScrollBottomButton();
        });

        syncEmptyChatState();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.Pivot?.exposeModule?.('chat.uxLayout', {
        applyWideLayout,
        enhanceMessageSubtree,
        syncEmptyChatState,
        syncScrollBottomButton,
        updateSessionHeaderMeta
    });
})();
