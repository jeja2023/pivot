/* global apiFetch, API_BASE */
/* 对话内 Word / PDF / Excel 文档以紧凑文件卡片展示，点击后在右侧非模态抽屉按需预览与导出，关闭抽屉立即释放实例。 */
(function (scope) {
    'use strict';
    const api = name => scope.Pivot.moduleApi(name);
    const legacy = scope.Pivot.legacy;
    const { button, node, dispose, sandboxHost } = api('chat.presentationViewer');
    const { viewer } = api('chat.officeViewer');
    const { parse, formats } = api('chat.officeData');
    const knownCards = new Map();
    let active = null;
    let observer = null;

    const FORMAT_META = Object.freeze({
        docx: { ext: '.docx', badge: 'DOCX', iconKey: 'docx', label: 'Word 文档', desc: 'Word 公文版式' },
        pdf: { ext: '.pdf', badge: 'PDF', iconKey: 'pdf', label: 'PDF 文档', desc: 'PDF 公文版式' },
        xlsx: { ext: '.xlsx', badge: 'XLSX', iconKey: 'xlsx', label: 'Excel 工作簿', desc: 'Excel 电子表格' }
    });

    const ICONS = Object.freeze({
        docx: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="14" y2="17"/><line x1="8" y1="9" x2="10" y2="9"/></svg>',
        pdf: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><rect x="7.5" y="12" width="9" height="5.5" rx="1"/><line x1="10" y1="14.75" x2="14" y2="14.75"/></svg>',
        xlsx: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="4" x2="9" y2="20"/><line x1="15" y1="10" x2="15" y2="20"/></svg>'
    });

    const user = () => String(legacy.currentUser?.id || 'current-page');
    const currentSession = () => String(legacy.currentSessionId || '');
    const safeHtml = () => legacy.PivotSafeHtml || scope.Pivot?.html;
    const previewDrawer = () => scope.Pivot?.moduleApi?.('chat.previewDrawer') || null;

    function escapeHtml(value) {
        if (safeHtml()?.escapeHtml) return safeHtml().escapeHtml(value);
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function peekRawTitle(source) {
        const match = String(source || '').match(/"title"\s*:\s*"((?:\\.|[^"\\])*)"/);
        if (!match) return '';
        try {
            return String(JSON.parse(`"${match[1]}"`) || '').trim();
        } catch (_) {
            return match[1].replace(/\\"/g, '"').trim();
        }
    }

    function sanitizeFilenameBase(raw) {
        return String(raw || '')
            .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/\.(?:docx?|xlsx?|pdf)$/i, '')
            .slice(0, 48)
            .trim();
    }

    function deriveOfficeFileMeta(source, format, { pending = false, data = null } = {}) {
        const info = FORMAT_META[format] || FORMAT_META.docx;
        const extracted = sanitizeFilenameBase(data?.title || peekRawTitle(source));
        const base = extracted || info.label;
        const filename = `${base}${info.ext}`;
        const displayTitle = pending && !extracted ? `正在生成 ${info.label}…` : filename;
        let description;
        if (pending) {
            description = `正在接收${info.label}内容，完成后点击在右侧预览`;
        } else if (data && format === 'xlsx') {
            description = `${data.sheets.length} 张工作表 · 点击在右侧抽屉预览`;
        } else if (data && format === 'pdf') {
            const pages = 1 + (data.blocks || []).filter(block => block.type === 'page_break').length;
            description = `共 ${pages} 页 PDF 文档 · 点击在右侧抽屉预览`;
        } else {
            description = `${info.desc} · 点击在右侧抽屉预览`;
        }
        return {
            format,
            badge: info.badge,
            iconKey: info.iconKey,
            label: info.label,
            filename,
            displayTitle,
            description
        };
    }

    function buildTriggerInnerHtml(meta, pending = false) {
        const safeFilename = escapeHtml(meta.filename);
        const safeTitle = escapeHtml(meta.displayTitle);
        const safeDesc = escapeHtml(meta.description);
        const actionLabel = pending ? '生成中' : '预览';
        return `<span class="chat-preview-file-icon" data-file-icon="${meta.iconKey}" aria-hidden="true"></span>`
            + `<span class="chat-preview-file-meta">`
            + `<span class="chat-preview-file-name" title="${safeFilename}">${safeTitle}</span>`
            + `<span class="chat-preview-file-desc">${safeDesc}</span>`
            + `</span>`
            + `<span class="chat-preview-file-badge">${meta.badge}</span>`
            + `<span class="chat-preview-file-action" aria-hidden="true">${actionLabel}</span>`;
    }

    function cardMarkup(source, { language = 'pivot-word', incomplete = false, pending = false } = {}) {
        const format = formats[language];
        const safeCode = escapeHtml(source);
        if (!format) {
            return `<div class="chat-office-block" data-chat-office="${escapeHtml(language)}" data-incomplete="${incomplete}" data-code-pending="${pending}"><p role="status">不支持的文稿格式。</p><pre><code>${safeCode}</code></pre></div>`;
        }
        if (pending) {
            const meta = deriveOfficeFileMeta(source, format, { pending: true });
            const safeTitle = escapeHtml(meta.displayTitle);
            const safeFilename = escapeHtml(meta.filename);
            return `<section class="chat-office-block chat-preview-file-card" data-chat-office="${escapeHtml(language)}" data-incomplete="${incomplete}" data-code-pending="true" data-preview-filename="${safeFilename}" aria-label="${safeTitle}">`
                + `<button type="button" class="btn-secondary chat-preview-file-trigger" data-chat-office-open="1" aria-expanded="false" disabled aria-busy="true">`
                + buildTriggerInnerHtml(meta, true)
                + `</button>`
                + `<pre hidden><code>${safeCode}</code></pre>`
                + `</section>`;
        }
        try {
            if (incomplete) throw new Error('文稿未接收完整，请重新生成。');
            const data = parse(source, format);
            const meta = deriveOfficeFileMeta(source, format, { pending: false, data });
            const safeTitle = escapeHtml(meta.displayTitle);
            const safeFilename = escapeHtml(meta.filename);
            return `<section class="chat-office-block chat-preview-file-card" data-chat-office="${escapeHtml(language)}" data-incomplete="false" data-code-pending="false" data-preview-filename="${safeFilename}" aria-label="${safeTitle}">`
                + `<button type="button" class="btn-secondary chat-preview-file-trigger" data-chat-office-open="1" aria-expanded="false">`
                + buildTriggerInnerHtml(meta, false)
                + `</button>`
                + `<pre hidden><code>${safeCode}</code></pre>`
                + `</section>`;
        } catch (error) {
            return `<div class="chat-office-block" data-chat-office="${escapeHtml(language)}" data-incomplete="${incomplete}" data-code-pending="false">`
                + `<p role="status">${escapeHtml(error.message || '文稿数据不完整，请重新生成。')}</p>`
                + `<pre><code>${safeCode}</code></pre>`
                + `</div>`;
        }
    }

    function syncCompactCard(card, meta, { expanded = false } = {}) {
        card.classList.add('chat-preview-file-card');
        card.dataset.previewFilename = meta.filename;
        card.setAttribute('aria-label', meta.displayTitle);
        card.querySelector(':scope > [role="status"]')?.remove();
        let trigger = card.querySelector(':scope > [data-chat-office-open]');
        if (!trigger) {
            trigger = document.createElement('button');
            trigger.type = 'button';
            trigger.className = 'btn-secondary chat-preview-file-trigger';
            trigger.dataset.chatOfficeOpen = '1';
            card.prepend(trigger);
        }
        trigger.disabled = false;
        trigger.removeAttribute('aria-busy');
        trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        safeHtml()?.setHtml?.(trigger, buildTriggerInnerHtml(meta, false));
    }

    function showCardError(card, pre, message) {
        card.classList.remove('chat-preview-file-card', 'is-preview-active');
        card.querySelector(':scope > [data-chat-office-open]')?.remove();
        let status = card.querySelector(':scope > [role="status"]');
        if (!status) {
            status = document.createElement('p');
            status.setAttribute('role', 'status');
            card.prepend(status);
        }
        status.textContent = message || '文稿数据不完整，请重新生成。';
        if (pre) pre.hidden = false;
    }

    function isDrawerCurrent(state) {
        if (!state || active !== state || state.disposed) return false;
        if (!state.drawer?.isCurrent?.()) return false;
        if (state.userId !== user() || state.sessionId !== currentSession()) return false;
        if (state.card?.isConnected) {
            const pre = state.card.querySelector('pre');
            return state.card.dataset.chatOffice === state.language
                && Boolean(pre && state.card.contains(pre))
                && pre.querySelector('code')?.textContent === state.source;
        }
        return Boolean(
            state.virtualMessageKey
            && scope.Pivot?.moduleApi?.('chat.messageVirtualizer')?.isActive?.()
            && currentSession() === state.sessionId
        );
    }

    function resolveMessageId(state) {
        if (state.card?.isConnected) {
            const found = Number(state.card.closest('.message-content[data-message-id],.message[data-message-id]')?.dataset.messageId);
            if (Number.isSafeInteger(found) && found > 0) state.messageId = found;
        }
        return state.messageId || 0;
    }

    function disposeState(state) {
        if (!state || state.disposed) return;
        state.disposed = true;
        if (active === state) active = null;
        state.pdfAbort?.abort();
        state.pdfAbort = null;
        if (state.host) dispose(state.host);
    }

    function cleanup() {
        previewDrawer()?.checkOwner?.();
        if (active && !isDrawerCurrent(active)) {
            active.drawer.close({ restoreFocus: false, reason: 'invalidated' });
        }
        for (const [card, record] of knownCards) {
            if (!card.isConnected) {
                knownCards.delete(card);
            } else if (record.userId !== user()) {
                knownCards.delete(card);
                card.textContent = '账号已切换，请重新打开当前回复。';
            }
        }
    }

    function ensureCardRecord(card) {
        if (!card || card.dataset.codePending === 'true') return null;
        const language = card.dataset.chatOffice;
        const pre = card.querySelector('pre');
        if (!pre || !Object.hasOwn(formats, language)) return null;
        const source = pre.querySelector('code')?.textContent || '';
        const existing = knownCards.get(card);
        if (existing && existing.userId === user() && existing.sessionId === currentSession()
            && existing.language === language && existing.source === source) {
            return existing;
        }
        if (card.dataset.incomplete === 'true') throw new Error('文稿未接收完整，请重新生成。');
        const format = formats[language];
        const data = parse(source, format);
        const record = {
            userId: user(),
            sessionId: currentSession(),
            rawSessionId: legacy.currentSessionId,
            language,
            format,
            source,
            data,
            cachedRendition: null
        };
        knownCards.set(card, record);
        return record;
    }

    function openDrawer(card, trigger = null) {
        if (!card || !card.isConnected) return false;
        cleanup();
        const existing = knownCards.get(card);
        if (existing && existing.userId !== user()) {
            cleanup();
            return false;
        }
        if (card.dataset.codePending === 'true') {
            legacy.showToast?.('文稿内容仍在接收中，完成后即可预览。', 'info');
            return false;
        }
        if (active?.card === card && isDrawerCurrent(active)) {
            active.drawer.closeBtn?.focus?.({ preventScroll: true });
            return true;
        }
        const drawerApi = previewDrawer();
        if (!drawerApi?.open) {
            legacy.showToast?.('右侧预览抽屉模块尚未就绪，请刷新后重试。', 'warning');
            return false;
        }

        let record;
        try {
            record = ensureCardRecord(card);
        } catch (error) {
            showCardError(card, card.querySelector('pre'), error.message);
            return false;
        }
        if (!record) return false;

        const { language, format, source, data } = record;
        const meta = deriveOfficeFileMeta(source, format, { pending: false, data });
        const triggerBtn = trigger || card.querySelector('[data-chat-office-open]');
        const drawer = drawerApi.open({
            kind: `office-${format}`,
            title: meta.filename,
            badge: meta.badge,
            iconHtml: ICONS[meta.iconKey] || ICONS.docx,
            trigger: triggerBtn,
            activeCard: card,
            panelClass: 'chat-office-drawer',
            ariaLabel: `${meta.filename}预览`
        });
        drawer.panel.dataset.chatOfficeDrawer = format;

        const host = node('div', 'chat-office-host');
        drawer.body.replaceChildren(host);

        const initialMsgId = Number(card.closest('.message-content[data-message-id],.message[data-message-id]')?.dataset.messageId) || 0;
        const state = {
            card,
            drawer,
            host,
            record,
            language,
            format,
            source,
            data,
            userId: user(),
            sessionId: currentSession(),
            rawSessionId: legacy.currentSessionId,
            virtualMessageKey: drawer.virtualMessageKey,
            messageId: initialMsgId,
            pdfAbort: null,
            disposed: false
        };
        active = state;

        const view = viewer(host, format, data.title, () => isDrawerCurrent(state));
        state.view = view;
        const { actions, area, notice, signal, valid } = view;
        view.show(data);

        const code = node('pre', 'chat-office-source');
        code.hidden = true;
        const toggle = button('查看源码', () => {
            area.hidden = !area.hidden;
            code.hidden = !area.hidden;
            code.textContent = area.hidden ? source : '';
            toggle.textContent = area.hidden ? '返回预览' : '查看源码';
        });
        view.box.insertBefore(code, actions);
        actions.append(toggle);

        const name = format.toUpperCase();
        const title = data.title + (data.title.toLowerCase().endsWith('.' + format) ? '' : '.' + format);
        let busy = false;
        let pdfPreviewActive = false;
        let previewPdfBtn = null;

        signal.addEventListener('abort', () => state.pdfAbort?.abort(), { once: true });
        drawer.setOnClose(() => disposeState(state));

        async function ensureRendition(current) {
            if (record.cachedRendition) return record.cachedRendition;
            const messageId = resolveMessageId(state);
            const response = await apiFetch(API_BASE + '/agents/chat-office-renditions', {
                method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId: state.rawSessionId, messageId, source, language })
            });
            const result = await response.json().catch(() => ({}));
            if (!current()) return null;
            if (!response.ok || !result.rendition?.id || result.rendition.format !== format) {
                throw new Error(result.error?.message || result.error || '生成文件失败，请刷新会话后重试。');
            }
            record.cachedRendition = result.rendition;
            return record.cachedRendition;
        }

        function exitPdfPreview() {
            state.pdfAbort?.abort();
            state.pdfAbort = null;
            pdfPreviewActive = false;
            if (previewPdfBtn) previewPdfBtn.textContent = '预览成品 PDF';
            view.show(data);
        }

        async function togglePdfPreview() {
            if (!valid() || busy) return;
            if (pdfPreviewActive) {
                exitPdfPreview();
                notice.textContent = '已返回版式预览。';
                return;
            }
            const messageId = resolveMessageId(state);
            if (!state.rawSessionId || !messageId) {
                notice.textContent = '请等待回复保存后再操作，或在原会话中打开文稿。';
                return;
            }
            const current = () => valid() && resolveMessageId(state) === messageId;
            busy = true;
            const buttons = Array.from(actions.querySelectorAll('button'));
            buttons.forEach(item => { item.disabled = true; });
            state.pdfAbort?.abort();
            const controller = state.pdfAbort = new AbortController();
            try {
                notice.textContent = '正在生成并加载真实 PDF 分页…';
                const rendition = await ensureRendition(current);
                if (!rendition || !current()) return;
                const file = await api('chat.codeDelivery').readRenditionFile(rendition, current, 20 * 1024 * 1024);
                if (!file || !current()) return;
                if (!scope.Pivot.moduleApi?.('apps.pdfPreview')?.load) {
                    await scope.Pivot.loadScriptOnce('/chat/apps-workbench-pdf-preview.js');
                    if (!current()) return;
                }
                const pdfPreview = scope.Pivot.moduleApi('apps.pdfPreview');
                const pdf = await pdfPreview.load(file.blob, controller.signal);
                if (!current() || state.pdfAbort !== controller) return;
                const wrap = node('div', 'chat-office-pdf-rendered');
                const toolbar = node('div', 'chat-office-pdf-toolbar');
                const pager = node('span', 'chat-office-pdf-pager', '1 / ' + pdf.numPages);
                const canvasHost = node('div', 'chat-office-pdf-canvas-wrap');
                let pageNum = 1;
                let rendering = false;
                const prevBtn = button('上一页', () => void renderPage(pageNum - 1));
                const nextBtn = button('下一页', () => void renderPage(pageNum + 1));
                const renderPage = async target => {
                    if (!current() || state.pdfAbort !== controller || rendering || target < 1 || target > pdf.numPages) return;
                    rendering = true;
                    pageNum = target;
                    prevBtn.disabled = pageNum <= 1;
                    nextBtn.disabled = pageNum >= pdf.numPages;
                    pager.textContent = pageNum + ' / ' + pdf.numPages;
                    try {
                        const width = Math.max(280, Math.min(820, (area.clientWidth || 720) - 32));
                        const canvas = await pdfPreview.renderPage(pdf, pageNum, width, data.title + ' 第 ' + pageNum + ' 页', controller.signal);
                        if (!current() || state.pdfAbort !== controller) return;
                        canvasHost.replaceChildren(canvas);
                    } catch (error) {
                        if (current() && state.pdfAbort === controller) notice.textContent = error.message || '渲染 PDF 页面失败。';
                    } finally {
                        rendering = false;
                    }
                };
                toolbar.append(prevBtn, pager, nextBtn);
                wrap.append(toolbar, canvasHost);
                area.hidden = false;
                code.hidden = true;
                toggle.textContent = '查看源码';
                area.replaceChildren(wrap);
                pdfPreviewActive = true;
                if (previewPdfBtn) previewPdfBtn.textContent = '返回版式预览';
                await renderPage(1);
                if (current() && state.pdfAbort === controller) notice.textContent = '已加载真实 PDF 分页成品（共 ' + pdf.numPages + ' 页）。';
            } catch (error) {
                if (current() && state.pdfAbort === controller) notice.textContent = error.message || '无法预览真实 PDF，请尝试直接下载。';
            } finally {
                busy = false;
                buttons.forEach(item => { item.disabled = false; });
            }
        }

        async function deliver() {
            if (!valid() || busy) return;
            const messageId = resolveMessageId(state);
            if (!state.rawSessionId || !messageId) {
                notice.textContent = '请等待回复保存后再操作，或在原会话中打开文稿。';
                return;
            }
            const current = () => valid() && resolveMessageId(state) === messageId;
            busy = true;
            const buttons = Array.from(actions.querySelectorAll('button'));
            buttons.forEach(item => { item.disabled = true; });
            try {
                await view.exit();
                if (!current()) return;
                if (!await legacy.showConfirm('导出 ' + name + ' 文件', '由本站生成《' + data.title + '》并下载？',
                    null, { confirmVariant: 'primary', confirmText: '下载' })) {
                    notice.textContent = '已取消导出。';
                    return;
                }
                if (!current()) return;
                notice.textContent = '正在核对原回复并生成文件…';
                const rendition = await ensureRendition(current);
                if (!rendition || !current()) return;
                const delivery = api('chat.codeDelivery');
                const submitted = await delivery.downloadRendition(rendition, title, current);
                if (current()) notice.textContent = submitted ? '已提交下载请求。' : '未提交文件，请重试。';
            } catch (error) {
                if (current()) notice.textContent = error.message || '导出未完成，请检查网络和文件权限后重试。';
            } finally {
                busy = false;
                buttons.forEach(item => { item.disabled = false; });
            }
        }

        if (format === 'pdf') {
            previewPdfBtn = button('预览成品 PDF', () => void togglePdfPreview());
            actions.append(previewPdfBtn);
        }
        actions.append(button('下载 ' + name, () => deliver(), true));
        notice.textContent = format === 'docx'
            ? '公文标准排版 · 下载后按二号方正小标宋标题、三号方正仿宋/黑体/楷体、22行×28字及固定28磅行距输出（本机未装方正字体时以相近字体显示）。'
            : format === 'pdf'
                ? '公文标准实时预览 · 可点击“预览成品 PDF”查看嵌入原字体的真实分页成品或直接下载。'
                : '按原值导出，公式仅作为文本保存。';
        return true;
    }

    function render(root = document) {
        cleanup();
        const cards = [...(root.querySelectorAll?.('[data-chat-office]') || [])];
        if (root.matches?.('[data-chat-office]')) cards.unshift(root);
        for (const card of cards) {
            if (card.dataset.codePending === 'true') continue;
            const language = card.dataset.chatOffice;
            const pre = card.querySelector('pre');
            if (!pre || !Object.hasOwn(formats, language)) continue;
            card.querySelector('.chat-office-host')?.remove();
            try {
                const record = ensureCardRecord(card);
                if (!record) continue;
                pre.hidden = true;
                const meta = deriveOfficeFileMeta(record.source, record.format, { pending: false, data: record.data });
                syncCompactCard(card, meta, { expanded: active?.card === card && isDrawerCurrent(active) });
            } catch (error) {
                knownCards.delete(card);
                showCardError(card, pre, error.message);
            }
        }
    }

    async function sandbox(frame, file, name, current, download, format) {
        const { root, back } = sandboxHost(frame);
        const view = viewer(root, format, name, current);
        view.actions.append(back, button('下载 ' + format.toUpperCase(), async () => {
            try {
                await view.exit();
                if (view.valid()) await download(view.valid);
            } catch (_) { if (view.valid()) view.notice.textContent = '下载失败，请返回网页后重新生成。'; }
        }, true));
        view.notice.textContent = '正在本地读取文件…';
        back.focus({ preventScroll: true });
        try {
            const data = await api('chat.sandboxDocuments').read(file, format, view.signal);
            if (!view.valid()) return;
            view.show(data);
            view.notice.textContent = data.notice;
        } catch (_) {
            if (view.valid()) view.notice.textContent = '无法轻量预览该文件，请下载原文件查看或返回网页重新生成。';
        }
    }

    document.addEventListener('click', event => {
        const trigger = event.target?.closest?.('[data-chat-office-open]');
        if (!trigger) return;
        const card = trigger.closest('[data-chat-office]');
        if (!card) return;
        event.preventDefault();
        openDrawer(card, trigger);
    });

    function startObserver() {
        if (observer || typeof scope.MutationObserver !== 'function' || !document.body) return;
        observer = new scope.MutationObserver(() => {
            if (active && !isDrawerCurrent(active)) {
                active.drawer.close({ restoreFocus: false, reason: 'card-removed' });
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }
    if (document.body) startObserver();
    else document.addEventListener('DOMContentLoaded', startObserver, { once: true });

    scope.addEventListener?.('pagehide', () => {
        observer?.disconnect();
        if (active) active.drawer.close({ restoreFocus: false, reason: 'pagehide' });
        knownCards.clear();
    });

    scope.Pivot.exposeModule('chat.office', {
        cardMarkup,
        render,
        sandbox,
        openDrawer,
        cleanup,
        deriveOfficeFileMeta
    });
})(window);
