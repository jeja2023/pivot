/* global apiFetch, API_BASE */
(function (scope) {
    'use strict';
    const api = name => scope.Pivot.moduleApi(name);
    const legacy = scope.Pivot.legacy;
    const { button, node, sandboxHost } = api('chat.presentationViewer');
    const { viewer } = api('chat.officeViewer');
    const { parse, formats } = api('chat.officeData');
    const mounted = new WeakMap();

    function init(card, language, source, data) {
        const format = formats[language];
        const owner = legacy.currentUser?.id;
        const sessionId = legacy.currentSessionId;
        const id = () => Number(card.closest('.message-content[data-message-id],.message[data-message-id]')?.dataset.messageId);
        const host = node('div', 'chat-office-host');
        card.append(host);
        const pre = card.querySelector('pre');
        const view = viewer(host, format, data.title, () => owner === legacy.currentUser?.id && sessionId === legacy.currentSessionId
            && card.dataset.chatOffice === language && card.contains(pre) && pre.querySelector('code')?.textContent === source);
        const { actions, area, notice, signal, valid } = view;
        view.show(data);
        mounted.set(card, view);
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
        let busy = false, cachedRendition = null, pdfAbort = null, pdfPreviewActive = false, previewPdfBtn = null;
        signal.addEventListener('abort', () => pdfAbort?.abort(), { once: true });
        async function ensureRendition(current) {
            if (cachedRendition) return cachedRendition;
            const messageId = id();
            const response = await apiFetch(API_BASE + '/agents/chat-office-renditions', {
                method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId, messageId, source, language })
            });
            const result = await response.json().catch(() => ({}));
            if (!current()) return null;
            if (!response.ok || !result.rendition?.id || result.rendition.format !== format) {
                throw new Error(result.error?.message || result.error || '生成文件失败，请刷新会话后重试。');
            }
            cachedRendition = result.rendition;
            return cachedRendition;
        }
        function exitPdfPreview() {
            pdfAbort?.abort();
            pdfAbort = null;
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
            const messageId = id();
            if (!sessionId || !messageId) {
                notice.textContent = '请等待回复保存后再操作，或在原会话中打开文稿。';
                return;
            }
            const current = () => valid() && id() === messageId;
            busy = true;
            const buttons = Array.from(actions.querySelectorAll('button'));
            buttons.forEach(item => { item.disabled = true; });
            pdfAbort?.abort();
            const controller = pdfAbort = new AbortController();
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
                if (!current() || pdfAbort !== controller) return;
                const wrap = node('div', 'chat-office-pdf-rendered');
                const toolbar = node('div', 'chat-office-pdf-toolbar');
                const pager = node('span', 'chat-office-pdf-pager', '1 / ' + pdf.numPages);
                const canvasHost = node('div', 'chat-office-pdf-canvas-wrap');
                let pageNum = 1, rendering = false;
                const prevBtn = button('上一页', () => void renderPage(pageNum - 1));
                const nextBtn = button('下一页', () => void renderPage(pageNum + 1));
                const renderPage = async target => {
                    if (!current() || pdfAbort !== controller || rendering || target < 1 || target > pdf.numPages) return;
                    rendering = true;
                    pageNum = target;
                    prevBtn.disabled = pageNum <= 1;
                    nextBtn.disabled = pageNum >= pdf.numPages;
                    pager.textContent = pageNum + ' / ' + pdf.numPages;
                    try {
                        const width = Math.max(280, Math.min(820, (area.clientWidth || 720) - 32));
                        const canvas = await pdfPreview.renderPage(pdf, pageNum, width, data.title + ' 第 ' + pageNum + ' 页', controller.signal);
                        if (!current() || pdfAbort !== controller) return;
                        canvasHost.replaceChildren(canvas);
                    } catch (error) {
                        if (current() && pdfAbort === controller) notice.textContent = error.message || '渲染 PDF 页面失败。';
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
                if (current() && pdfAbort === controller) notice.textContent = '已加载真实 PDF 分页成品（共 ' + pdf.numPages + ' 页）。';
            } catch (error) {
                if (current() && pdfAbort === controller) notice.textContent = error.message || '无法预览真实 PDF，请尝试直接下载。';
            } finally {
                busy = false;
                buttons.forEach(item => { item.disabled = false; });
            }
        }
        async function deliver(local) {
            if (!valid() || busy) return;
            const messageId = id();
            if (!sessionId || !messageId) {
                notice.textContent = '请等待回复保存后再操作，或在原会话中打开文稿。';
                return;
            }
            const current = () => valid() && id() === messageId;
            busy = true;
            const buttons = Array.from(actions.querySelectorAll('button'));
            buttons.forEach(item => { item.disabled = true; });
            try {
                await view.exit();
                if (!current()) return;
                const action = local ? '保存到本机' : '下载';
                if (!await legacy.showConfirm('导出 ' + name + ' 文件', '由本站生成《' + data.title + '》并' + action + '？',
                    null, { confirmVariant: 'primary', confirmText: action })) {
                    notice.textContent = '已取消导出。';
                    return;
                }
                if (!current()) return;
                notice.textContent = '正在核对原回复并生成文件…';
                const rendition = await ensureRendition(current);
                if (!rendition || !current()) return;
                const delivery = api('chat.codeDelivery');
                const submitted = await (local ? delivery.queueRenditionToDesktop : delivery.downloadRendition)(rendition, title, current);
                if (current()) notice.textContent = submitted ? (local ? '已提交本机保存请求。' : '已提交下载请求。') : '未提交文件，请重试。';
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
        if (scope.pivotDesktop?.getDeliveryStatus) actions.append(button('保存到本机', () => deliver(true)));
        actions.append(button('下载 ' + name, () => deliver(false), true));
        notice.textContent = format === 'docx'
            ? '公文标准排版 · 下载后按二号方正小标宋标题、三号方正仿宋/黑体/楷体、22行×28字及固定28磅行距输出（本机未装方正字体时以相近字体显示）。'
            : format === 'pdf'
                ? '公文标准实时预览 · 可点击“预览成品 PDF”查看嵌入原字体的真实分页成品或直接下载。'
                : '按原值导出，公式仅作为文本保存。';
    }

    function render(root) {
        for (const card of root.querySelectorAll?.('[data-chat-office]') || []) {
            if (card.dataset.codePending === 'true' || mounted.get(card)?.valid()) continue;
            const language = card.dataset.chatOffice;
            const pre = card.querySelector('pre');
            if (!pre || !Object.hasOwn(formats, language)) continue;
            const source = pre.querySelector('code')?.textContent || '';
            const status = card.querySelector('[role="status"]');
            card.querySelector('.chat-office-host')?.remove();
            try {
                if (card.dataset.incomplete === 'true') throw new Error('文稿未接收完整，请重新生成。');
                const data = parse(source, formats[language]);
                pre.hidden = true;
                init(card, language, source, data);
                status?.remove();
            } catch (error) {
                pre.hidden = false;
                if (status) status.textContent = error.message;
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

    scope.Pivot.exposeModule('chat.office', { render, sandbox });
})(window);
