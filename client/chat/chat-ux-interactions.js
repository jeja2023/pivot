/* 对话工作区 P1 交互增强：知识来源右侧抽屉、过程时间轴、划词引用、@胶囊与上下文浮层 */
(function initializeChatUxInteractions() {
    'use strict';

    let activeCitationDrawer = null;
    let citationRequestSeq = 0;
    let selectionPopoverEl = null;
    let currentSelectedQuote = null;
    let pendingQuote = null;

    function syncComposerBarsVisibility() {
        const bars = document.getElementById('chat-composer-bars');
        if (!bars) return;
        const quoteHidden = document.getElementById('chat-quote-bar')?.hidden !== false;
        const mentionHidden = document.getElementById('chat-mention-chips')?.hidden !== false;
        bars.hidden = quoteHidden && mentionHidden;
    }

    /* ------------------------------------------------------------------------
       1. 知识来源右侧非模态抽屉（复用 .chat-result-preview 视觉壳）
       ------------------------------------------------------------------------ */
    function closeCitationDrawer({ restoreFocus = true } = {}) {
        citationRequestSeq += 1;
        if (!activeCitationDrawer) return;
        const drawer = activeCitationDrawer;
        activeCitationDrawer = null;
        drawer.abort.abort();
        document.removeEventListener('keydown', drawer.onKeydown);
        drawer.blobUrls.forEach(url => {
            try { window.URL.revokeObjectURL(url); } catch (_) { /* 忽略释放异常 */ }
        });
        drawer.panel.remove();
        if (!document.querySelector('.chat-result-preview, #pivot-artifact-modal-overlay.active')) {
            document.body.classList.remove('chat-result-preview-open');
        }
        document.body.classList.remove('chat-citation-preview-open');
        if (restoreFocus && drawer.trigger?.isConnected) drawer.trigger.focus({ preventScroll: true });
    }

    function createCitationDrawerShell(titleText, trigger) {
        window.Pivot?.moduleApi?.('chat.uxAdvanced')?.setOutlineOpen?.(false, { restoreFocus: false });
        closeCitationDrawer({ restoreFocus: false });
        window.Pivot?.moduleApi?.('chat.previewDrawer')?.close?.({ restoreFocus: false, reason: 'citation-open' });
        window.Pivot?.ArtifactViewer?.close?.({ restoreFocus: false });
        window.Pivot?.moduleApi?.('chat.taskActions')?.closeResultPreview?.();
        const owner = String(window.Pivot?.legacy?.currentUser?.id || '');
        const panel = document.createElement('aside');
        panel.className = 'chat-result-preview';
        panel.dataset.citationDrawer = '1';
        panel.dataset.previewOwner = owner;
        panel.setAttribute('role', 'region');
        panel.setAttribute('aria-label', '知识来源对照抽屉');

        const header = document.createElement('div');
        header.className = 'chat-result-preview-header';
        const main = document.createElement('div');
        main.className = 'chat-result-preview-header-main';
        const title = document.createElement('strong');
        title.className = 'chat-result-preview-title';
        title.textContent = titleText || '知识来源详情';
        const badge = document.createElement('span');
        badge.className = 'chat-result-preview-meta-badge';
        badge.textContent = '来源证据';
        main.append(title, badge);

        const actions = document.createElement('div');
        actions.className = 'chat-result-preview-header-actions';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'btn-secondary btn-danger-outline chat-result-preview-close';
        closeBtn.textContent = '关闭预览';
        closeBtn.title = '关闭知识来源预览 (Esc)';
        closeBtn.addEventListener('click', () => closeCitationDrawer());
        actions.appendChild(closeBtn);

        header.append(main, actions);

        const body = document.createElement('div');
        body.className = 'chat-result-preview-body';
        panel.append(header, body);
        document.body.appendChild(panel);
        document.body.classList.add('chat-result-preview-open', 'chat-citation-preview-open');

        const onKeydown = event => {
            if (event.key === 'Escape' && activeCitationDrawer?.panel === panel) {
                closeCitationDrawer();
            }
        };
        document.addEventListener('keydown', onKeydown);
        activeCitationDrawer = { panel, body, title, trigger, onKeydown, owner, blobUrls: [], abort: new AbortController() };
        closeBtn.focus({ preventScroll: true });
        return activeCitationDrawer;
    }

    async function openCitationDrawer(citationKey, trigger = null) {
        const key = String(citationKey || '').trim();
        if (!key) return false;
        const originalTrigger = activeCitationDrawer?.panel.contains(trigger) ? activeCitationDrawer.trigger : trigger;
        const drawer = createCitationDrawerShell('正在加载知识来源…', originalTrigger);
        const seq = ++citationRequestSeq;
        const loadingBox = document.createElement('div');
        loadingBox.className = 'chat-citation-drawer-content';
        const loadingNotice = document.createElement('div');
        loadingNotice.className = 'chat-result-preview-notice';
        loadingNotice.textContent = '正在获取来源文档段落与页码信息…';
        loadingBox.appendChild(loadingNotice);
        drawer.body.replaceChildren(loadingBox);

        try {
            const apiBase = window.Pivot?.legacy?.API_BASE || (typeof globalThis.API_BASE === 'string' ? globalThis.API_BASE : '/api');
            const headers = window.Pivot?.legacy?.authHeaders?.() || (typeof globalThis.authHeaders === 'function' ? globalThis.authHeaders() : {});
            const fetchFn = window.Pivot?.legacy?.apiFetch || globalThis.apiFetch || window.fetch.bind(window);
            const res = await fetchFn(`${apiBase}/knowledge/citations/${encodeURIComponent(key)}`, { headers, signal: drawer.abort.signal });
            const data = await res.json().catch(() => ({}));
            if (seq !== citationRequestSeq || activeCitationDrawer !== drawer) return true;
            if (!res.ok || data.error) throw new Error(data.error || '加载知识来源失败');

            const detail = data.citation || {};
            const docTitle = String(detail.document?.title || '知识来源');
            const headingPath = String(detail.locator?.headingPath || '').trim();
            const page = Number(detail.locator?.page || 0);
            const versionId = Number(detail.document?.versionId || 0);
            const quotedText = String(detail.quotedText || '').trim();
            const sourceUrl = String(detail.sourceUrl || '').trim();

            drawer.title.textContent = docTitle;
            drawer.title.title = docTitle;

            const wrap = document.createElement('div');
            wrap.className = 'chat-citation-drawer-content';

            const sourceLinks = [...(originalTrigger?.closest('.message-content')?.querySelectorAll('[data-verified-citation-index]') || [])];
            if (sourceLinks.length > 1) {
                const sources = document.createElement('select');
                sources.className = 'form-input';
                sources.setAttribute('aria-label', '切换本轮来源');
                sourceLinks.forEach(link => sources.append(new Option(link.textContent, link.dataset.chatTraceCitation)));
                sources.value = key;
                sources.addEventListener('change', () => void openCitationDrawer(sources.value, sources));
                wrap.appendChild(sources);
            }

            const metaCard = document.createElement('div');
            metaCard.className = 'chat-citation-meta-card';
            const row1 = document.createElement('div');
            row1.className = 'chat-citation-meta-row';
            const docStrong = document.createElement('strong');
            docStrong.textContent = docTitle;
            row1.appendChild(docStrong);
            if (page > 0) {
                const pageTag = document.createElement('span');
                pageTag.textContent = `第 ${page} 页`;
                row1.appendChild(pageTag);
            }
            metaCard.appendChild(row1);
            if (Number.isSafeInteger(versionId) && versionId > 0) {
                const versionRow = document.createElement('div');
                versionRow.className = 'chat-citation-meta-row';
                versionRow.textContent = `文档版本 ${detail.document?.versionNumber || versionId}`;
                metaCard.appendChild(versionRow);
            }

            if (headingPath) {
                const row2 = document.createElement('div');
                row2.className = 'chat-citation-meta-row';
                row2.textContent = `章节路径：${headingPath}`;
                metaCard.appendChild(row2);
            }
            wrap.appendChild(metaCard);

            if (quotedText) {
                const quoteBox = document.createElement('div');
                quoteBox.className = 'chat-citation-quote-box';
                quoteBox.textContent = quotedText;
                wrap.appendChild(quoteBox);
            }

            const hasValidSource = /^\/api\/knowledge\/documents\/\d+\/source$/.test(sourceUrl)
                && page > 0
                && Number.isSafeInteger(versionId)
                && versionId > 0;

            const actionRow = document.createElement('div');
            actionRow.className = 'chat-citation-drawer-actions';
            const previewSlot = document.createElement('div');

            if (quotedText) {
                const copyBtn = document.createElement('button');
                copyBtn.type = 'button';
                copyBtn.className = 'btn-secondary btn-sm';
                copyBtn.textContent = '复制引文';
                copyBtn.addEventListener('click', async () => {
                    try {
                        await window.navigator.clipboard?.writeText?.(quotedText);
                        window.Pivot?.legacy?.showToast?.('引文已复制');
                    } catch (_) {
                        window.Pivot?.legacy?.showToast?.('复制引文失败，请手动选择复制', 'warning');
                    }
                });
                actionRow.appendChild(copyBtn);
            }

            if (hasValidSource) {
                const highlightBtn = document.createElement('button');
                highlightBtn.type = 'button';
                highlightBtn.className = 'btn-primary btn-sm';
                highlightBtn.textContent = '内联查看原文高亮';
                highlightBtn.addEventListener('click', async () => {
                    highlightBtn.disabled = true;
                    highlightBtn.textContent = '正在渲染高亮页…';
                    try {
                        const hlRes = await fetchFn(`${apiBase}/knowledge/citations/${encodeURIComponent(key)}/highlight`, { headers, signal: drawer.abort.signal });
                        if (seq !== citationRequestSeq || activeCitationDrawer !== drawer) return;
                        if (hlRes.ok) {
                            const blob = await hlRes.blob();
                            if (seq !== citationRequestSeq || activeCitationDrawer !== drawer) return;
                            const blobUrl = window.URL.createObjectURL(blob);
                            drawer.blobUrls.push(blobUrl);
                            const frame = document.createElement('iframe');
                            frame.className = 'chat-citation-highlight-frame';
                            frame.title = `${docTitle} 原文高亮预览`;
                            frame.src = blobUrl;
                            previewSlot.replaceChildren(frame);
                            highlightBtn.textContent = '已加载原文高亮';
                        } else {
                            window.Pivot?.legacy?.showToast?.('无法精确高亮，已打开原文页码。', 'info');
                            window.open(`${sourceUrl}?inline=1&versionId=${versionId}#page=${page}`, '_blank', 'noopener,noreferrer');
                            highlightBtn.disabled = false;
                            highlightBtn.textContent = '内联查看原文高亮';
                        }
                    } catch (_) {
                        window.Pivot?.legacy?.showToast?.('原文高亮加载失败，请改用新窗口查看原文。', 'warning');
                        highlightBtn.disabled = false;
                        highlightBtn.textContent = '内联查看原文高亮';
                    }
                });

                const openPageBtn = document.createElement('button');
                openPageBtn.type = 'button';
                openPageBtn.className = 'btn-secondary btn-sm';
                openPageBtn.textContent = `新窗口打开第 ${page} 页`;
                openPageBtn.addEventListener('click', () => {
                    window.open(`${sourceUrl}?inline=1&versionId=${versionId}#page=${page}`, '_blank', 'noopener,noreferrer');
                });
                actionRow.append(highlightBtn, openPageBtn);
            }

            wrap.append(actionRow, previewSlot);
            drawer.body.replaceChildren(wrap);
            return true;
        } catch (error) {
            if (seq !== citationRequestSeq || activeCitationDrawer !== drawer) return true;
            const errWrap = document.createElement('div');
            errWrap.className = 'chat-citation-drawer-content';
            const notice = document.createElement('div');
            notice.className = 'chat-result-preview-notice chat-result-preview-notice-error';
            notice.textContent = error?.message || '知识来源加载失败，请稍后重试。';
            errWrap.appendChild(notice);
            drawer.body.replaceChildren(errWrap);
            return true;
        }
    }

    /* ------------------------------------------------------------------------
       2. 思考/检索/工具统一折叠过程时间轴 & 行内引用角标联动
       ------------------------------------------------------------------------ */
    function decorateInlineCitations(messageContent) {
        if (!messageContent) return;
        const buttons = Array.from(messageContent.querySelectorAll('[data-verified-citation-index]'));
        if (!buttons.length) return;
        const citationMap = new Map();
        buttons.forEach(btn => {
            const key = btn.dataset.chatTraceCitation;
            if (key) citationMap.set(Number(btn.dataset.verifiedCitationIndex), key);
        });
        const textBody = messageContent.querySelector('.text-body');
        if (!textBody) return;

        const walker = document.createTreeWalker(textBody, 4);
        const targets = [];
        let node;
        while ((node = walker.nextNode())) {
            const parent = node.parentElement;
            if (!parent || parent.closest('pre, code, .thought-block, .katex, button, a')) continue;
            if (/\[(?:(?:来源|引用)\s*)?(\d{1,3})\]/.test(node.nodeValue || '')) {
                targets.push(node);
            }
        }
        targets.forEach(textNode => {
            const text = textNode.nodeValue || '';
            const pattern = /\[(?:(?:来源|引用)\s*)?(\d{1,3})\]/g;
            const fragment = document.createDocumentFragment();
            let lastIndex = 0;
            let match;
            let replaced = false;
            while ((match = pattern.exec(text))) {
                const indexNum = Number(match[1]);
                const key = citationMap.get(indexNum);
                if (!key) continue;
                if (match.index > lastIndex) {
                    fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
                }
                const badge = document.createElement('button');
                badge.type = 'button';
                badge.className = 'btn-secondary chat-inline-citation-badge';
                badge.dataset.chatTraceCitation = key;
                badge.title = `查看来源 ${indexNum} 原文证据`;
                badge.textContent = String(indexNum);
                fragment.appendChild(badge);
                lastIndex = match.index + match[0].length;
                replaced = true;
            }
            if (replaced) {
                if (lastIndex < text.length) {
                    fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
                }
                textNode.parentNode?.replaceChild(fragment, textNode);
            }
        });
    }

    function syncProcessTimelineForMessage(messageContent) {
        if (!messageContent || messageContent.dataset.chatAgentTaskManaged === 'true') return;
        const thoughtBlocks = Array.from(messageContent.querySelectorAll('.thought-block'));
        const evidenceItems = Array.from(messageContent.querySelectorAll('.chat-answer-evidence .chat-answer-trace-item'));
        const totalSignals = (thoughtBlocks.length ? 1 : 0) + evidenceItems.length;
        const existing = messageContent.querySelector(':scope > .chat-process-timeline');
        if (totalSignals < 2) {
            existing?.remove();
            decorateInlineCitations(messageContent);
            return;
        }

        const isRunning = thoughtBlocks.some(block => block.classList.contains('thinking'));
        const parts = [];
        const steps = [];
        if (thoughtBlocks.length) {
            const summaryText = String(thoughtBlocks[0].querySelector('.thought-summary')?.textContent || '模型思考').trim();
            parts.push(summaryText);
            steps.push({ label: '推理思考', text: summaryText });
        }
        evidenceItems.forEach(item => {
            const label = String(item.querySelector('strong')?.textContent || '').trim();
            const text = String(item.querySelector('span')?.textContent || '').trim();
            if (label || text) {
                parts.push([label, text].filter(Boolean).join(' '));
                steps.push({ label: label || '处理记录', text });
            }
        });

        const signature = `${isRunning ? '1' : '0'}|${parts.join('|')}`;
        let timeline = existing;
        if (timeline && timeline.dataset.timelineSig === signature) {
            decorateInlineCitations(messageContent);
            return;
        }
        if (!timeline) {
            timeline = document.createElement('div');
            timeline.className = 'chat-process-timeline';
            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'btn-secondary chat-process-timeline-toggle';
            toggle.setAttribute('aria-expanded', 'false');
            const summary = document.createElement('span');
            summary.className = 'chat-process-timeline-summary';
            const dot = document.createElement('span');
            dot.className = 'chat-process-timeline-dot';
            dot.setAttribute('aria-hidden', 'true');
            const summaryLabel = document.createElement('span');
            summaryLabel.className = 'chat-process-timeline-label';
            summary.append(dot, summaryLabel);
            const arrow = document.createElement('span');
            arrow.textContent = '展开过程 ›';
            toggle.append(summary, arrow);
            toggle.addEventListener('click', () => {
                const open = timeline.classList.toggle('is-open');
                toggle.setAttribute('aria-expanded', String(open));
                arrow.textContent = open ? '收起过程' : '展开过程 ›';
            });
            const list = document.createElement('div');
            list.className = 'chat-process-timeline-list';
            timeline.append(toggle, list);
            messageContent.prepend(timeline);
        }

        timeline.dataset.timelineSig = signature;
        timeline.classList.toggle('is-running', isRunning);
        const labelEl = timeline.querySelector('.chat-process-timeline-label');
        if (labelEl) labelEl.textContent = `处理过程：${parts.join(' · ')}`;
        const listEl = timeline.querySelector('.chat-process-timeline-list');
        if (listEl) {
            listEl.replaceChildren();
            steps.forEach(step => {
                const row = document.createElement('div');
                row.className = 'chat-process-timeline-step';
                const strong = document.createElement('strong');
                strong.textContent = step.label;
                const span = document.createElement('span');
                span.textContent = step.text;
                row.append(strong, span);
                listEl.appendChild(row);
            });
        }
        decorateInlineCitations(messageContent);
    }

    function syncAllProcessTimelines() {
        const container = document.getElementById('message-container');
        if (!container) return;
        container.querySelectorAll('.message.assistant .message-content').forEach(syncProcessTimelineForMessage);
    }

    /* ------------------------------------------------------------------------
       3. 划词快捷浮层与引用追问
       ------------------------------------------------------------------------ */
    function ensureSelectionPopover() {
        if (selectionPopoverEl && selectionPopoverEl.isConnected) return selectionPopoverEl;
        const pop = document.createElement('div');
        pop.id = 'chat-selection-popover';
        pop.className = 'chat-selection-popover';
        pop.setAttribute('role', 'toolbar');
        pop.setAttribute('aria-label', '划词快捷操作');
        pop.hidden = true;

        const addAction = (label, action) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-secondary';
            btn.dataset.selectionAction = action;
            btn.textContent = label;
            btn.addEventListener('mousedown', event => event.preventDefault());
            btn.addEventListener('click', () => handleSelectionAction(action));
            pop.appendChild(btn);
        };
        addAction('引用追问', 'quote');
        addAction('解释这段', 'explain');
        addAction('复制', 'copy');

        document.body.appendChild(pop);
        selectionPopoverEl = pop;
        return pop;
    }

    function hideSelectionPopover() {
        if (selectionPopoverEl) selectionPopoverEl.hidden = true;
        currentSelectedQuote = null;
    }

    function setPendingQuote(quote) {
        const text = typeof quote === 'string' ? quote : quote?.text;
        const normalized = String(text || '').trim().slice(0, 800);
        pendingQuote = normalized ? { text: normalized, href: quote?.href || '' } : null;
        const bar = document.getElementById('chat-quote-bar');
        const label = document.getElementById('chat-quote-bar-text');
        if (bar && label) {
            label.textContent = pendingQuote ? `引用追问：${normalized}` : '';
            label.title = normalized;
            const link = document.getElementById('chat-quote-source-link');
            if (link) {
                link.hidden = !pendingQuote?.href;
                if (pendingQuote?.href) link.href = pendingQuote.href;
                else link.removeAttribute('href');
            }
            bar.hidden = !pendingQuote;
        }
        syncComposerBarsVisibility();
    }

    function getQuotePrefix() {
        if (!pendingQuote) return '';
        const { text, href } = pendingQuote;
        const label = href ? `[引用的回复](${href})` : '引用内容';
        return `> ${label}\n${text.split(/\r?\n/).map(line => `> ${line}`).join('\n')}\n\n`;
    }

    function consumeQuotePrefix() {
        const prefix = getQuotePrefix();
        setPendingQuote('');
        return prefix;
    }

    async function handleSelectionAction(action) {
        const quote = currentSelectedQuote;
        hideSelectionPopover();
        if (!quote) return;
        const { text } = quote;
        const input = document.getElementById('user-input');
        if (action === 'quote') {
            setPendingQuote(quote);
            input?.focus();
            window.Pivot?.legacy?.showToast?.('已加入引用，请直接输入追问内容', 'info');
        } else if (action === 'explain') {
            if (!input) return;
            input.value = `请用通俗清晰的方式进一步解释以下内容：\n> ${text}\n\n`;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
            window.Pivot?.legacy?.resizeUserInput?.();
        } else if (action === 'copy') {
            try {
                await window.navigator.clipboard?.writeText?.(text);
                window.Pivot?.legacy?.showToast?.('选中内容已复制');
            } catch (_) {
                window.Pivot?.legacy?.showToast?.('复制失败，请使用 Ctrl+C 复制', 'warning');
            }
        }
    }

    function updateSelectionPopover() {
        const selection = window.getSelection?.();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
            hideSelectionPopover();
            return;
        }
        const text = String(selection.toString() || '').trim();
        if (text.length < 2) {
            hideSelectionPopover();
            return;
        }
        const range = selection.getRangeAt(0);
        const container = document.getElementById('message-container');
        const commonNode = range.commonAncestorContainer?.nodeType === 1
            ? range.commonAncestorContainer
            : range.commonAncestorContainer?.parentElement;
        if (!container || !commonNode || !container.contains(commonNode) || !commonNode.closest?.('.message.assistant .text-body')) {
            hideSelectionPopover();
            return;
        }
        const rect = range.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0)) {
            hideSelectionPopover();
            return;
        }
        const messageId = Number(commonNode.closest('.message.assistant')?.dataset.messageId);
        const sessionId = String(window.Pivot.legacy.currentSessionId || '');
        const href = sessionId && Number.isSafeInteger(messageId) && messageId > 0
            ? `/chat?${new URLSearchParams({ session: sessionId, message: String(messageId) })}` : '';
        currentSelectedQuote = { text: text.slice(0, 800), href };
        const pop = ensureSelectionPopover();
        pop.hidden = false;
        const popRect = pop.getBoundingClientRect();
        const left = Math.max(12, Math.min(window.innerWidth - popRect.width - 12, rect.left + rect.width / 2 - popRect.width / 2));
        const top = Math.max(12, rect.top - popRect.height - 8);
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
    }

    /* ------------------------------------------------------------------------
       4. @ 显式引用胶囊栏
       ------------------------------------------------------------------------ */
    function syncMentionChips() {
        window.Pivot.moduleApi('chat.continuity')?.composerChanged?.();
        const host = document.getElementById('chat-mention-chips');
        const autoRoute = window.Pivot?.moduleApi?.('chat.autoRoute');
        if (!host || typeof autoRoute?.getSelections !== 'function') return;
        const inputVal = String(document.getElementById('user-input')?.value || '');
        const items = autoRoute.getSelections(inputVal) || [];
        host.replaceChildren();
        if (!items.length) {
            host.hidden = true;
            syncComposerBarsVisibility();
            return;
        }
        const kindLabelMap = { collection: '知识库', wiki: 'Wiki', tool: '工具', rag_override: '知识范围', mode: '当前对话' };
        items.forEach(item => {
            const chip = document.createElement('span');
            chip.className = 'chat-mention-chip';
            const text = document.createElement('span');
            const display = item.label || String(item.token || '').replace(/^@/, '');
            text.textContent = `${kindLabelMap[item.kind] || '引用'}：${display}`;
            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'btn-secondary chat-mention-chip-remove';
            removeBtn.title = `移除 ${display}`;
            removeBtn.setAttribute('aria-label', removeBtn.title);
            removeBtn.textContent = '×';
            removeBtn.addEventListener('click', () => {
                autoRoute.removeSelection?.(item.token);
                syncMentionChips();
            });
            chip.append(text, removeBtn);
            host.appendChild(chip);
        });
        host.hidden = false;
        syncComposerBarsVisibility();
    }

    /* ------------------------------------------------------------------------
       5. 上下文用量详情浮层（替代直接点击压缩防误触）
       ------------------------------------------------------------------------ */
    function closeContextPopover() {
        const pop = document.getElementById('chat-context-popover');
        if (pop) pop.hidden = true;
    }

    function openContextPopover() {
        const pop = document.getElementById('chat-context-popover');
        if (!pop) return false;
        const meta = window.Pivot?.moduleApi?.('chat.ui')?.getContextUsageMeta?.() || null;
        const activeTokens = Math.max(0, Number(meta?.activeTokens || 0));
        const threshold = Math.max(0, Number(meta?.effectiveThreshold ?? meta?.threshold ?? 0));
        const percent = Math.min(100, Math.max(0, Number(meta?.percent || 0)));
        const archived = Number(meta?.archivedCount || 0);
        const summaryCount = Number(meta?.summaryCount || 0);
        const toneClass = !meta
            ? 'is-empty'
            : (meta.status === 'critical' ? 'is-critical' : (meta.status === 'warn' ? 'is-warn' : ''));

        pop.replaceChildren();
        const head = document.createElement('div');
        head.className = 'chat-context-popover-head';
        const titleWrap = document.createElement('div');
        titleWrap.className = 'chat-context-popover-title';
        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        icon.setAttribute('viewBox', '0 0 24 24');
        icon.setAttribute('width', '15');
        icon.setAttribute('height', '15');
        icon.setAttribute('fill', 'none');
        icon.setAttribute('stroke', 'currentColor');
        icon.setAttribute('stroke-width', '2');
        icon.setAttribute('stroke-linecap', 'round');
        icon.setAttribute('stroke-linejoin', 'round');
        icon.setAttribute('aria-hidden', 'true');
        const path1 = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        path1.setAttribute('points', '12 2 2 7 12 12 22 7 12 2');
        const path2 = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        path2.setAttribute('points', '2 17 12 22 22 17');
        const path3 = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        path3.setAttribute('points', '2 12 12 17 22 12');
        icon.append(path1, path2, path3);
        const title = document.createElement('span');
        title.textContent = '当前会话上下文用量';
        titleWrap.append(icon, title);

        const pct = document.createElement('span');
        pct.className = `chat-context-percent-badge${toneClass ? ` ${toneClass}` : ''}`;
        pct.textContent = meta ? `${percent}%` : '暂无数据';
        head.append(titleWrap, pct);

        const track = document.createElement('div');
        track.className = 'chat-context-progress-track';
        const fill = document.createElement('div');
        const hasTinyUsage = Boolean(meta && Number(meta.totalTokens ?? activeTokens) > 0 && percent === 0);
        fill.className = `chat-context-progress-fill${toneClass ? ` ${toneClass}` : ''}${hasTinyUsage ? ' has-usage' : ''}`;
        fill.style.setProperty('--ctx-percent', `${percent}%`);
        track.appendChild(fill);

        const metrics = document.createElement('div');
        metrics.className = 'chat-context-metrics';
        const addMetric = (label, value) => {
            const box = document.createElement('div');
            box.className = 'chat-context-metric';
            const span = document.createElement('span');
            span.textContent = label;
            const strong = document.createElement('strong');
            strong.textContent = value;
            box.append(span, strong);
            metrics.appendChild(box);
        };
        addMetric('当前会话 Token', meta ? Number(meta.totalTokens ?? activeTokens).toLocaleString() : '-');
        addMetric('实际压缩阈值', threshold > 0 ? threshold.toLocaleString() : '-');
        addMetric('已归档消息', `${archived} 条`);
        addMetric('已生成摘要', `${summaryCount} 段`);

        const hint = document.createElement('p');
        hint.className = `chat-context-popover-hint${toneClass === 'is-critical' || toneClass === 'is-warn' ? ` ${toneClass}` : ''}`;
        hint.textContent = meta?.status === 'critical'
            ? '系统会尝试在后台整理早期对话，也可先查看手动压缩的范围。'
            : '会话用量包含近期原文和摘要。可预览将要压缩的早期轮次。';

        const actions = document.createElement('div');
        actions.className = 'chat-context-popover-actions';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'btn-secondary btn-danger-outline chat-context-popover-close';
        closeBtn.textContent = '关闭';
        closeBtn.addEventListener('click', closeContextPopover);

        const compactBtn = document.createElement('button');
        compactBtn.type = 'button';
        compactBtn.className = 'btn-primary chat-context-popover-compact';
        compactBtn.textContent = '预览压缩范围';
        compactBtn.addEventListener('click', () => {
            closeContextPopover();
            window.Pivot?.legacy?.compactCurrentSessionContext?.();
        });
        actions.append(closeBtn, compactBtn);

        pop.append(head, track, metrics, hint, actions);
        window.Pivot.moduleApi('chat.contextCompaction')?.render?.();
        pop.hidden = false;
        return true;
    }

    function toggleContextPopover() {
        const pop = document.getElementById('chat-context-popover');
        if (!pop) return false;
        if (!pop.hidden) {
            closeContextPopover();
            return true;
        }
        return openContextPopover();
    }

    function bindEvents() {
        document.getElementById('chat-quote-bar-clear')?.addEventListener('click', () => {
            setPendingQuote('');
        });

        const input = document.getElementById('user-input');
        input?.addEventListener('input', syncMentionChips);

        const container = document.getElementById('message-container');
        if (container) {
            container.addEventListener('mouseup', () => {
                window.setTimeout(updateSelectionPopover, 10);
            });
            container.addEventListener('scroll', hideSelectionPopover, { passive: true });
            if (typeof window.Pivot?.observeMessageContainer === 'function') {
                window.Pivot.observeMessageContainer(container, () => {
                    syncAllProcessTimelines();
                });
            } else if (typeof window.MutationObserver === 'function') {
                const observer = new window.MutationObserver(() => {
                    syncAllProcessTimelines();
                });
                observer.observe(container, { childList: true, subtree: true });
            }
        }
        let selectionFrame = 0;
        document.addEventListener('selectionchange', () => {
            if (selectionFrame) return;
            selectionFrame = window.requestAnimationFrame(() => {
                selectionFrame = 0;
                if (!selectionPopoverEl?.contains(document.activeElement)) updateSelectionPopover();
            });
        });

        document.addEventListener('mousedown', event => {
            if (selectionPopoverEl && !selectionPopoverEl.contains(event.target)) {
                hideSelectionPopover();
            }
            const ctxPop = document.getElementById('chat-context-popover');
            if (ctxPop && !ctxPop.hidden && !ctxPop.contains(event.target) && !event.target.closest?.('#context-usage-pill')) {
                closeContextPopover();
            }
        });

        document.addEventListener('pivot:chat-session-changing', () => {
            closeCitationDrawer({ restoreFocus: false });
            hideSelectionPopover();
            setPendingQuote('');
            // 会话标识在事件返回后立刻切换，先更新模式提示，不等历史请求返回。
            Promise.resolve().then(syncMentionChips);
        });
        document.addEventListener('pivot:chat-session-updated', () => {
            syncMentionChips();
            closeContextPopover();
            syncAllProcessTimelines();
        });

        document.addEventListener('pivot:app-shown', () => {
            const currentOwner = String(window.Pivot?.legacy?.currentUser?.id || '');
            if (activeCitationDrawer && activeCitationDrawer.owner !== currentOwner) {
                closeCitationDrawer();
            }
        });

        window.addEventListener('pagehide', closeCitationDrawer);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.Pivot?.exposeModule?.('chat.uxInteractions', {
        closeCitationDrawer,
        closeContextPopover,
        consumeQuotePrefix,
        getQuotePrefix,
        openCitationDrawer,
        setPendingQuote,
        syncComposerBarsVisibility,
        syncMentionChips,
        syncProcessTimelineForMessage,
        toggleContextPopover
    });
})();
