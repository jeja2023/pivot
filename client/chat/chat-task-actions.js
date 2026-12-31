/* global DocsAPI */
// 聊天内控制只作用于明确的运行，审批同时绑定当前请求摘要。
(function initializeChatTaskActions() {
    let previewSequence = 0;
    let activePreview = null;

    function closeResultPreview() {
        previewSequence++;
        if (!activePreview) return;
        const preview = activePreview;
        activePreview = null;
        if (preview.drawerHandle) {
            preview.drawerHandle.close({ restoreFocus: true, reason: 'result-close' });
            return;
        }
        document.removeEventListener('keydown', preview.onKeydown);
        preview.cleanup?.();
        preview.panel.remove();
        if (typeof document.querySelector !== 'function' || !document.querySelector('.chat-result-preview, #pivot-artifact-modal-overlay.active')) {
            document.body.classList.remove('chat-result-preview-open');
        }
        if (preview.trigger?.isConnected) preview.trigger.focus();
    }

    function setSafeMarkup(element, markup) {
        if (!element) return;
        const safeHtml = typeof PivotSafeHtml !== 'undefined' ? PivotSafeHtml : window.Pivot?.legacy?.PivotSafeHtml;
        if (safeHtml?.setHtml) {
            safeHtml.setHtml(element, markup);
            return;
        }
        if (typeof DOMParser !== 'undefined') {
            const parsed = new DOMParser().parseFromString(markup, 'text/html');
            if (element.replaceChildren) {
                element.replaceChildren(...parsed.body.childNodes);
            }
            return;
        }
        if (element.replaceChildren) {
            element.replaceChildren();
        }
    }

    function createNoticeElement(text) {
        const notice = document.createElement('div');
        notice.className = 'chat-result-preview-notice';
        setNoticeText(notice, text, false);
        return notice;
    }

    function setNoticeText(notice, text, isError = false) {
        if (!notice) return;
        notice.className = `chat-result-preview-notice${isError ? ' chat-result-preview-notice-error' : ''}`;
        const iconWrap = document.createElement('span');
        iconWrap.className = 'chat-result-preview-notice-icon';
        setSafeMarkup(iconWrap, isError
            ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
            : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>');
        const textSpan = document.createElement('span');
        textSpan.className = 'chat-result-preview-notice-text';
        textSpan.textContent = text;
        notice.textContent = text;
        if (notice.replaceChildren) {
            notice.replaceChildren(iconWrap, textSpan);
        }
    }

    function currentUserKey() {
        return String(window.Pivot?.legacy?.currentUser?.id || '');
    }

    function createResultPreview(artifact, trigger, runId) {
        closeResultPreview();
        const sequence = previewSequence;
        const owner = currentUserKey();
        const iconSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>';
        const format = String(artifact.rendition?.format || '').toUpperCase();
        const drawerApi = window.Pivot?.moduleApi?.('chat.previewDrawer');
        if (drawerApi?.open) {
            const handle = drawerApi.open({
                kind: 'result',
                title: artifact.title || '结果文件预览',
                badge: format,
                iconHtml: iconSvg,
                trigger,
                owner,
                ariaLabel: `${artifact.title || '结果文件'}预览`,
                onClose: () => {
                    if (activePreview?.drawerHandle === handle) {
                        const prev = activePreview;
                        activePreview = null;
                        previewSequence++;
                        prev.cleanup?.();
                    }
                }
            });
            if (artifact.rendition?.ready) {
                const dlBtn = document.createElement('button');
                dlBtn.type = 'button';
                dlBtn.className = 'btn-secondary chat-result-preview-download-btn';
                setSafeMarkup(dlBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>下载</span>');
                dlBtn.title = '下载原文件';
                dlBtn.addEventListener('click', () => {
                    const delivery = window.Pivot.moduleApi('chat.codeDelivery');
                    delivery?.downloadRendition?.(artifact.rendition, artifact.title, () => activePreview?.panel === handle.panel && owner === currentUserKey());
                });
                handle.actions.insertBefore(dlBtn, handle.closeBtn);
            }
            activePreview = { panel: handle.panel, body: handle.body, trigger, onKeydown: null, cleanup: null, runId, owner, drawerHandle: handle };
            return { panel: handle.panel, body: handle.body, sequence };
        }
        const panel = document.createElement('aside');
        panel.className = 'chat-result-preview';
        panel.setAttribute('data-preview-owner', owner);
        panel.setAttribute('role', 'region');
        panel.setAttribute('aria-label', `${artifact.title || '结果文件'}预览`);

        const header = document.createElement('div');
        header.className = 'chat-result-preview-header';

        const main = document.createElement('div');
        main.className = 'chat-result-preview-header-main';

        const icon = document.createElement('span');
        icon.className = 'chat-result-preview-header-icon';
        setSafeMarkup(icon, iconSvg);

        const title = document.createElement('strong');
        title.className = 'chat-result-preview-title';
        title.textContent = artifact.title || '结果文件预览';
        title.title = artifact.title || '结果文件预览';

        main.append(icon, title);
        if (format) {
            const badge = document.createElement('span');
            badge.className = 'chat-result-preview-meta-badge';
            badge.textContent = format;
            main.appendChild(badge);
        }

        const actions = document.createElement('div');
        actions.className = 'chat-result-preview-header-actions';

        if (artifact.rendition?.ready) {
            const dlBtn = document.createElement('button');
            dlBtn.type = 'button';
            dlBtn.className = 'btn-secondary chat-result-preview-download-btn';
            setSafeMarkup(dlBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>下载</span>');
            dlBtn.title = '下载原文件';
            dlBtn.addEventListener('click', () => {
                const delivery = window.Pivot.moduleApi('chat.codeDelivery');
                delivery?.downloadRendition?.(artifact.rendition, artifact.title, () => activePreview?.panel === panel && owner === currentUserKey());
            });
            actions.appendChild(dlBtn);
        }

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'btn-secondary btn-danger-outline chat-result-preview-close';
        close.textContent = '关闭预览';
        close.title = '关闭预览 (Esc)';
        close.addEventListener('click', closeResultPreview);
        actions.appendChild(close);

        header.append(main, actions);

        const body = document.createElement('div');
        body.className = 'chat-result-preview-body';
        panel.append(header, body);
        document.body.appendChild(panel);
        document.body.classList.add('chat-result-preview-open');
        const onKeydown = event => { if (event.key === 'Escape' && activePreview?.panel === panel) closeResultPreview(); };
        document.addEventListener('keydown', onKeydown);
        activePreview = { panel, body, trigger, onKeydown, cleanup: null, runId, owner, drawerHandle: null };
        return { panel, body, sequence };
    }

    function previewIsCurrent(preview) {
        return activePreview?.panel === preview.panel && preview.sequence === previewSequence && activePreview.owner === currentUserKey();
    }

    function closeRunPreview(runId, artifactIds) {
        if (activePreview?.runId === runId) closeResultPreview();
        const viewer = window.Pivot.ArtifactViewer;
        if (viewer && artifactIds.includes(viewer.openedId)) viewer.close();
    }
    async function request(runId, path, body = {}, requestKey = '') {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}${path}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json', ...(requestKey ? { 'Idempotency-Key': requestKey } : {}) }, body: JSON.stringify(body), signal: controller.signal
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || '任务操作未完成，请刷新状态后重试。');
            return data;
        } catch (error) {
            if (error.name === 'AbortError') throw new Error('操作确认超时，请重新读取任务状态后再决定是否重试。');
            throw error;
        } finally { clearTimeout(timeout); }
    }

    async function artifactAction(entry, action, button) {
        const artifact = entry.state.artifacts.find(item => item.id === button.dataset.taskArtifact && String(item.rendition?.id || '') === String(button.dataset.taskRendition || ''));
        if (!artifact) throw new Error('结果记录已变化，请刷新任务状态。');
        if (action === 'open-presentation') {
            if (!artifact.presentationId) throw new Error('关联文稿已不可用，请刷新任务状态。');
            return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations', presentationId: artifact.presentationId });
        }
        if (action === 'open-mindmap' && artifact.type === 'mindmap') return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'mindmaps', artifactId: artifact.id });
        if (action === 'open-official' && artifact.officialDocumentId) return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'official-writing', docId: artifact.officialDocumentId });
        if (action === 'preview') {
            if (artifact.rendition?.ready && String(artifact.rendition.format).toLowerCase() === 'pptx') {
                return await previewPresentationRendition(artifact, button, entry.runId);
            }
            if (artifact.rendition?.ready && String(artifact.rendition.format || '').toLowerCase() === 'pdf') {
                return await previewPdfRendition(artifact, button, entry.runId);
            }
            if (artifact.rendition?.ready && ['svg', 'png', 'jpg', 'jpeg', 'webp', 'gif'].includes(String(artifact.rendition.format || '').toLowerCase())) {
                return await previewImageRendition(artifact, button, entry.runId);
            }
            if (artifact.rendition?.ready && ['docx', 'xlsx'].includes(String(artifact.rendition.format || '').toLowerCase())) {
                return await previewDocumentRendition(artifact, button, entry.runId);
            }
            if (typeof window.Pivot.openArtifact === 'function') return window.Pivot.openArtifact(artifact.id);
            throw new Error('结果查看模块尚未加载，请刷新页面后重试。');
        }
        if (!artifact.rendition?.ready) throw new Error('文件尚未就绪或已经过期。');
        const delivery = window.Pivot.moduleApi('chat.codeDelivery');
        return delivery.downloadRendition(artifact.rendition, artifact.title);
    }

    async function jobAction(entry, action, button) {
        const job = entry.state.applicationJobs?.find(item => item.id === button.dataset.taskJob);
        if (!job || !['ocr', 'pdf-tools'].includes(job.application) || !/^\d+$/.test(job.id)) throw new Error('任务记录已变化，请刷新后重试。');
        if (action === 'open-app-job') return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: job.application, jobId: job.id });
        if (action === 'cancel-app-job') {
            const response = await apiFetch(`${API_BASE}/apps/${job.application}/jobs/${job.id}/cancel`, { method: 'POST' });
            if (!response.ok) throw new Error('未能取消处理，请在应用工作台中查看状态。');
            return window.Pivot.moduleApi('chat.tasks').refresh(entry);
        }
        const file = job.files.find(item => item.id === button.dataset.taskOutput);
        if (!file || !/^\d+$/.test(file.id)) throw new Error('结果文件已失效，请刷新后重试。');
        const response = await apiFetch(`${API_BASE}/apps/${job.application}/outputs/${file.id}/download`);
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            throw new Error(payload.error || '下载处理结果失败，请稍后重试。');
        }
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = file.title || '处理结果';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function previewPresentationRendition(artifact, trigger, runId) {
        const preview = createResultPreview(artifact, trigger, runId);
        const owner = currentUserKey();
        const current = () => previewIsCurrent(preview) && currentUserKey() === owner;
        const notice = createNoticeElement('正在核对演示文件…');
        preview.body.appendChild(notice);
        try {
            const { readRenditionFile } = window.Pivot.moduleApi('chat.codeDelivery');
            const file = await readRenditionFile(artifact.rendition, current, 16 * 1024 * 1024);
            if (!file || !current()) return;
            const office = window.Pivot.moduleApi('chat.sandboxOffice');
            if (!await office.validate(file.blob, 'pptx')) throw new Error('该文件不支持轻量预览，请在 PPT 制作中打开或下载原文件。');
            const deck = await window.Pivot.moduleApi('chat.sandboxPresentation').read(file.blob);
            if (!current()) return;
            const { viewer, dispose } = window.Pivot.moduleApi('chat.presentationViewer');
            const view = viewer(preview.body, current);
            activePreview.cleanup = () => dispose(preview.body);
            await view.show({ ...deck, title: artifact.title, badge: 'PPTX 本地预览' });
            view.notice.textContent = '本地近似预览 · 字体、母版、复杂对象和动画以原文件为准。';
        } catch (error) {
            if (current()) setNoticeText(notice, error.message || '演示文稿预览失败，请稍后重试。', true);
        }
    }

    async function previewDocumentRendition(artifact, trigger, runId) {
        const preview = createResultPreview(artifact, trigger, runId);
        const notice = createNoticeElement('正在加载文档预览…');
        preview.body.appendChild(notice);
        try {
            const configResponse = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(artifact.rendition.id)}/onlyoffice-preview`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
            });
            const configData = await configResponse.json().catch(() => ({}));
            if (!configResponse.ok) throw new Error(configData.error || '无法准备文档预览。');
            if (!previewIsCurrent(preview)) return;
            if (configData.onlyoffice) {
                try { return await previewWithOnlyOffice(artifact, configData.onlyoffice, preview, notice); }
                catch (_) {
                    if (!previewIsCurrent(preview)) return;
                    preview.body.replaceChildren(notice);
                    setNoticeText(notice, '文档服务连接失败，正在读取内容预览…');
                }
            }
            if (String(artifact.rendition.format).toLowerCase() === 'xlsx') {
                const current = () => previewIsCurrent(preview);
                const { readRenditionFile } = window.Pivot.moduleApi('chat.codeDelivery');
                const file = await readRenditionFile(artifact.rendition, current, 16 * 1024 * 1024);
                if (!file || !current()) return;
                if (!await window.Pivot.moduleApi('chat.sandboxOffice').validate(file.blob, 'xlsx')) throw new Error('工作簿不支持轻量预览，请下载原文件查看。');
                if (!current()) return;
                const controller = new AbortController();
                activePreview.cleanup = () => controller.abort();
                const book = await window.Pivot.moduleApi('chat.sandboxDocuments').read(file.blob, 'xlsx', controller.signal);
                if (!current()) return;
                window.Pivot.moduleApi('chat.officeViewer').workbook(preview.body, book);
                setNoticeText(notice, book.notice);
                preview.body.prepend(notice);
                return;
            }
            const response = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(artifact.rendition.id)}/document-preview`);
            const data = await response.json().catch(() => ({}));
            if (!response.ok || typeof data.html !== 'string') throw new Error(data.error || '文档预览暂不可用，请稍后重试。');
            if (!previewIsCurrent(preview)) return;
            setNoticeText(notice, data.imagePlaceholders ? '文档内容预览，分页和图片可能与原文件不同；图片请下载原文件查看。' : '文档内容预览，分页与字体可能与原文件不同。');
            const frame = document.createElement('iframe');
            frame.className = 'chat-result-preview-frame';
            frame.title = artifact.title || '文档内容预览';
            frame.setAttribute('sandbox', '');
            PivotSafeHtml.setSrcdoc(frame, data.html);
            preview.body.appendChild(frame);
        } catch (error) {
            if (!previewIsCurrent(preview)) return;
            setNoticeText(notice, error.message || '文档预览加载失败。', true);
            throw error;
        }
    }

    function resolveDocsApi() {
        return typeof DocsAPI !== 'undefined' ? DocsAPI : null;
    }

    async function previewWithOnlyOffice(artifact, config, preview, notice) {
        if (!/^\/[A-Za-z0-9_-]+\/web-apps\/apps\/api\/documents\/api\.js$/.test(String(config.scriptUrl || ''))) throw new Error('文档服务地址无效。');
        let docsApi = resolveDocsApi();
        if (!docsApi?.DocEditor) {
            await new Promise((resolve, reject) => {
                const script = document.createElement('script');
                script.src = config.scriptUrl;
                script.onload = resolve;
                script.onerror = () => { script.remove(); reject(new Error('文档服务无法连接，请检查文档预览配置。')); };
                document.head.appendChild(script);
            });
            docsApi = resolveDocsApi();
        }
        if (!previewIsCurrent(preview)) return;
        if (!docsApi?.DocEditor) throw new Error('文档服务初始化失败。');
        notice.remove();
        const host = document.createElement('div');
        host.className = 'chat-result-preview-office';
        host.id = 'onlyoffice-preview-' + Date.now() + '-' + Math.random().toString(36).slice(2);
        preview.body.appendChild(host);
        const editor = new docsApi.DocEditor(host.id, config.editor);
        if (previewIsCurrent(preview)) activePreview.cleanup = () => editor.destroyEditor?.();
        else editor.destroyEditor?.();
    }

    async function previewPdfRendition(artifact, trigger, runId) {
        const preview = createResultPreview(artifact, trigger, runId);
        const current = () => previewIsCurrent(preview);
        const notice = createNoticeElement('正在加载 PDF 预览…');
        preview.body.appendChild(notice);
        try {
            const rendition = artifact.rendition;
            const delivery = window.Pivot?.moduleApi?.('chat.codeDelivery');
            let blob;
            if (typeof delivery?.readRenditionFile === 'function') {
                const file = await delivery.readRenditionFile(rendition, current, 32 * 1024 * 1024);
                if (!file || !current()) return;
                blob = file.blob;
            } else {
                const tokenRes = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(rendition.id)}/download-token`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
                });
                const issued = await tokenRes.json().catch(() => ({}));
                if (!tokenRes.ok || !issued.token) throw new Error(issued.error || '获取预览许可失败，请刷新后重试。');
                if (!current()) return;
                const file = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(rendition.id)}/download?token=${encodeURIComponent(issued.token)}`);
                if (!file.ok) throw new Error('读取预览文件失败，请刷新后重试。');
                blob = await file.blob();
            }
            if (!current()) return;
            const mime = String(blob?.type || '').split(';')[0].toLowerCase();
            if (mime !== 'application/pdf') throw new Error('结果文件不是受支持的 PDF 格式。');

            let pdfPreview = window.Pivot?.moduleApi?.('apps.pdfPreview');
            if (!pdfPreview?.load && typeof window.Pivot?.loadScriptOnce === 'function') {
                try {
                    await window.Pivot.loadScriptOnce('/chat/apps-workbench-pdf-preview.js');
                    pdfPreview = window.Pivot?.moduleApi?.('apps.pdfPreview');
                } catch (_) { pdfPreview = null; }
            }
            if (!current()) return;

            if (typeof pdfPreview?.load === 'function' && typeof pdfPreview?.renderPage === 'function') {
                const controller = new AbortController();
                let pdfDoc = null;
                activePreview.cleanup = () => {
                    controller.abort();
                    void pdfDoc?.destroy?.().catch(() => {});
                };
                pdfDoc = await pdfPreview.load(blob, controller.signal);
                if (!current()) {
                    void pdfDoc?.destroy?.().catch(() => {});
                    return;
                }
                const wrap = document.createElement('div');
                wrap.className = 'chat-office-pdf-rendered chat-result-preview-pdf';
                const toolbar = document.createElement('div');
                toolbar.className = 'chat-office-pdf-toolbar';
                const prevBtn = document.createElement('button');
                prevBtn.type = 'button';
                prevBtn.className = 'btn-secondary btn-sm';
                prevBtn.textContent = '上一页';
                const pager = document.createElement('span');
                pager.className = 'chat-office-pdf-pager';
                pager.textContent = `1 / ${pdfDoc.numPages}`;
                const nextBtn = document.createElement('button');
                nextBtn.type = 'button';
                nextBtn.className = 'btn-secondary btn-sm';
                nextBtn.textContent = '下一页';
                const canvasHost = document.createElement('div');
                canvasHost.className = 'chat-office-pdf-canvas-wrap';
                let pageNum = 1;
                let rendering = false;
                const renderPage = async target => {
                    if (!current() || controller.signal.aborted || rendering || target < 1 || target > pdfDoc.numPages) return;
                    rendering = true;
                    pageNum = target;
                    prevBtn.disabled = pageNum <= 1;
                    nextBtn.disabled = pageNum >= pdfDoc.numPages;
                    pager.textContent = `${pageNum} / ${pdfDoc.numPages}`;
                    try {
                        const width = Math.max(280, Math.min(820, (preview.body.clientWidth || 720) - 36));
                        const canvas = await pdfPreview.renderPage(pdfDoc, pageNum, width, `${artifact.title || 'PDF 文档'} 第 ${pageNum} 页`, controller.signal);
                        if (!current() || controller.signal.aborted) return;
                        canvasHost.replaceChildren(canvas);
                    } catch (error) {
                        if (current() && !controller.signal.aborted) setNoticeText(notice, error.message || '渲染 PDF 页面失败。', true);
                    } finally {
                        rendering = false;
                    }
                };
                prevBtn.addEventListener('click', () => void renderPage(pageNum - 1));
                nextBtn.addEventListener('click', () => void renderPage(pageNum + 1));
                toolbar.append(prevBtn, pager, nextBtn);
                wrap.append(toolbar, canvasHost);
                setNoticeText(notice, `PDF 预览（共 ${pdfDoc.numPages} 页）· 可点击右上角下载原文件。`);
                preview.body.appendChild(wrap);
                await renderPage(1);
                return;
            }

            const url = URL.createObjectURL(blob);
            activePreview.cleanup = () => URL.revokeObjectURL(url);
            notice.remove();
            const frame = document.createElement('iframe');
            frame.className = 'chat-result-preview-frame';
            frame.title = artifact.title || 'PDF 预览';
            frame.src = url;
            preview.body.appendChild(frame);
        } catch (error) {
            if (!current()) return;
            setNoticeText(notice, error.message || 'PDF 预览加载失败。', true);
            throw error;
        }
    }

    async function previewImageRendition(artifact, trigger, runId) {
        const preview = createResultPreview(artifact, trigger, runId);
        const notice = createNoticeElement('正在加载图片预览…');
        preview.body.appendChild(notice);
        try {
            const rendition = artifact.rendition;
            const tokenRes = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(rendition.id)}/download-token`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
            });
            const issued = await tokenRes.json().catch(() => ({}));
            if (!tokenRes.ok || !issued.token) throw new Error(issued.error || '获取预览许可失败，请刷新后重试。');
            if (!previewIsCurrent(preview)) return;
            const file = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(rendition.id)}/download?token=${encodeURIComponent(issued.token)}`);
            if (!file.ok) throw new Error('读取预览文件失败，请刷新后重试。');
            const blob = await file.blob();
            const mime = String(blob.type || '').split(';')[0].toLowerCase();
            if (!['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) throw new Error('结果文件不是受支持的图片格式。');
            if (!previewIsCurrent(preview)) return;
            const url = URL.createObjectURL(blob);
            activePreview.cleanup = () => URL.revokeObjectURL(url);
            notice.remove();
            const wrap = document.createElement('div');
            wrap.className = 'chat-result-preview-image-wrap';
            const image = document.createElement('img');
            image.className = 'chat-result-preview-image';
            image.alt = artifact.title || '生成的图形';
            image.src = url;
            wrap.appendChild(image);
            preview.body.appendChild(wrap);
        } catch (error) {
            if (!previewIsCurrent(preview)) return;
            setNoticeText(notice, error.message || '图片预览加载失败。', true);
            throw error;
        }
    }

    function resolveSourceUserMessageId(entry) {
        const fromRun = Number.parseInt(entry?.state?.run?.userMessageId, 10);
        if (Number.isSafeInteger(fromRun) && fromRun > 0) return fromRun;
        let cursor = entry?.element?.closest?.('.message')?.previousElementSibling || null;
        while (cursor) {
            if (cursor.classList?.contains('user')) {
                const candidate = Number.parseInt(cursor.dataset?.messageId, 10);
                if (Number.isSafeInteger(candidate) && candidate > 0) return candidate;
            }
            cursor = cursor.previousElementSibling;
        }
        return null;
    }

    async function perform(entry, action, button) {
        if (entry.disposed || entry.state.connection === 'forbidden') return;
        const mutation = ['pause', 'resume', 'reverify', 'cancel', 'approve', 'reject', 'renew-approval', 'steer', 'rerun', 'retry-direct', 'cancel-app-job'].includes(action);
        if (mutation && entry.actionInFlight) return;
        if (mutation) entry.actionInFlight = true;
        entry.busyAction = action;
        if (button) button.disabled = true;
        const tasks = window.Pivot.moduleApi('chat.tasks');
        tasks.renderEntry?.(entry);
        try {
            if (action === 'details') {
                if (typeof window.Pivot.legacy.openChatAgentRunDetail !== 'function') throw new Error('任务详情模块尚未就绪，请刷新页面后重试。');
                return await window.Pivot.legacy.openChatAgentRunDetail(entry.runId);
            }
            if (action === 'older') return await tasks.loadOlder(entry);
            if (action === 'refresh') return await tasks.refresh(entry);
            if (action === 'retry-direct') {
                if (String(currentSessionId || '') !== String(entry.state.sessionId || '')) {
                    throw new Error('请先切回该任务所属会话后再改用普通问答重试。');
                }
                if (window.Pivot.moduleApi('chat.generations')?.busy?.()) {
                    throw new Error('当前会话正在生成回复，请等待结束后再重试。');
                }
                const sourceUserMessageId = resolveSourceUserMessageId(entry);
                if (!sourceUserMessageId) {
                    throw new Error('未找到对应的原用户消息，请直接重新发送问题进行普通问答。');
                }
                if (typeof window.Pivot.legacy.sendMessage !== 'function') {
                    throw new Error('聊天发送模块尚未就绪，请刷新页面后重试。');
                }
                entry.state.actionFeedback = '已保留原任务记录，正在改用普通问答重试…';
                tasks.renderEntry?.(entry);
                await window.Pivot.legacy.sendMessage({
                    regenerate: true,
                    regenerateMessageId: sourceUserMessageId,
                    chatMode: 'normal',
                    continuationKind: 'task_fallback_direct'
                });
                return;
            }
            if (action === 'rerun') {
                entry.rerunRequestKey ||= globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
                const { run } = await request(entry.runId, '/rerun', { expectedNextRunGoal: null }, entry.rerunRequestKey);
                if (!run?.id) throw new Error('未收到新任务标识，请重试。');
                entry.rerunRequestKey = '';
                if (entry.disposed || entry.state.connection === 'forbidden' || String(currentSessionId || '') !== entry.state.sessionId) return;
                entry.state.actionFeedback = '';
                if (![...document.querySelectorAll('[data-chat-agent-run-id]')].some(node => node.dataset.chatAgentRunId === String(run.id))) {
                    window.Pivot.moduleApi('chat.messageVirtualizer').prepareForLiveAppend?.();
                    const element = appendMessage('assistant', '正在等待制作 PPT…', null, { createdAt: run.created_at, modelName: run.model_name });
                    tasks.attach?.(element, run.id, { sessionId: entry.state.sessionId, title: run.title, status: run.status });
                }
                showToast('已启动新的 PPT 制作任务，原结果仍在当前会话。', 'success');
                return;
            }
            if (['open-presentation', 'open-mindmap', 'open-official'].includes(action)) return await artifactAction(entry, action, button);
            if (['open-app-job', 'download-job-file', 'cancel-app-job'].includes(action)) return await jobAction(entry, action, button);
            if (['preview', 'download'].includes(action)) {
                await artifactAction(entry, action, button);
                return await tasks.refresh(entry);
            }
            if (action === 'create-schedule' || action === 'save-template') {
                await window.Pivot?.legacy?.ensureWorkspaceStyles?.('agent');
                await window.Pivot?.legacy?.ensureWorkspaceScripts?.('agent');
                const runActions = window.Pivot?.moduleApi?.('agent.runActions');
                const fn = action === 'create-schedule'
                    ? (runActions?.createScheduleFromAgentRun || window.Pivot?.legacy?.createScheduleFromAgentRun)
                    : (runActions?.saveTemplateFromAgentRun || window.Pivot?.legacy?.saveTemplateFromAgentRun);
                if (typeof fn !== 'function') throw new Error(action === 'create-schedule' ? '计划任务模块尚未就绪，请刷新页面后重试。' : '模板保存模块尚未就绪，请刷新页面后重试。');
                return await fn(entry.runId, entry.state.run);
            }
            if (action === 'steer') {
                const sent = await window.Pivot.legacy.steerChatAgentRun?.(entry.runId);
                if (sent && entry.state.run.recovery?.action === 'supplement') {
                    const resumed = await request(entry.runId, '/resume');
                    tasks.applyControlResult?.(entry, resumed, '已补充信息，正在继续原任务。');
                }
                return await tasks.refresh(entry);
            }
            let result;
            if (['approve', 'reject', 'renew-approval'].includes(action)) {
                const binding = entry.state.approval?.binding;
                if (!binding?.inputHash) throw new Error('授权请求已变化，请刷新状态后重新确认。');
                const dockCard = document.querySelector(`#chat-task-approval-dock [data-task-run-id="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(String(entry.runId)) : String(entry.runId)}"]`);
                const rememberEl = dockCard?.querySelector('[data-task-approval-remember]') || entry.element?.querySelector('[data-task-approval-remember]');
                const rememberForRun = action === 'approve' && Boolean(rememberEl?.checked);
                result = await request(entry.runId, action === 'renew-approval' ? '/approval/refresh' : '/approval', {
                    approve: action === 'approve',
                    ...binding,
                    ...(rememberForRun ? entry.state.approval?.projectRead ? { allowProjectReads: true } : { rememberForRun: true } : {})
                });
            } else if (['pause', 'resume', 'reverify', 'cancel'].includes(action)) {
                result = await request(entry.runId, `/${action}`, action === 'reverify' ? { token: entry.state.run.recovery?.token } : {});
                if (entry.disposed || entry.state.connection === 'forbidden') return;
                const nextRun = result?.run;
                if (action === 'resume' && nextRun?.id && String(nextRun.id) !== String(entry.runId) && typeof appendMessage === 'function') {
                    const nextId = String(nextRun.id);
                    if (![...document.querySelectorAll('[data-chat-agent-run-id]')].some(node => node.dataset.chatAgentRunId === nextId)) {
                        window.Pivot.moduleApi('chat.messageVirtualizer').prepareForLiveAppend?.();
                        const element = appendMessage('assistant', '', null, {
                            createdAt: nextRun.created_at || new Date().toISOString(),
                            modelName: nextRun.model_name || entry.state.run.model_name || ''
                        });
                        const nextEntry = tasks.attach?.(element, nextId, {
                            sessionId: entry.state.sessionId,
                            title: nextRun.title || entry.state.run.title,
                            status: nextRun.status || 'queued'
                        });
                        if (nextEntry) tasks.renderEntry?.(nextEntry);
                    }
                    window.Pivot.moduleApi('chat.taskRender')?.syncControlDock?.();
                    window.Pivot.moduleApi('chat.generations')?.syncControls?.();
                    showToast('已创建续跑任务，原记录保留在上方。', 'info');
                    return;
                }
                const feedback = action === 'cancel' && result.run?.status !== 'cancelled'
                    ? `当前状态：${window.Pivot.moduleApi('chat.taskState').labels[result.run?.status] || '已更新'}。`
                    : ({ pause: '已暂停任务，可以随后继续。', resume: '已请求继续任务。', reverify: '已请求重新核验，保留原有结果。', cancel: '已停止后续处理，已完成操作保留记录。' })[action];
                tasks.applyControlResult?.(entry, result, feedback);
                showToast(feedback, 'info');
            } else return;
            if (!['pause', 'resume', 'reverify', 'cancel'].includes(action)) {
                const approvalFeedback = action === 'renew-approval' ? '已重新发起授权请求。' : '操作决定已保存。';
                tasks.applyControlResult?.(entry, result, approvalFeedback);
            }
            await tasks.refresh(entry, { reset: true });
        } catch (error) {
            if (entry.disposed || entry.state.connection === 'forbidden') return;
            showToast(error.message || '任务操作未完成，请刷新状态后重试。', 'error');
            entry.state.actionFeedback = error.message || '操作未完成，请重试。';
            void tasks.refresh(entry).catch(() => {});
        } finally {
            if (mutation) entry.actionInFlight = false;
            if (entry.busyAction === action) entry.busyAction = '';
            tasks.renderEntry?.(entry);
            if (button?.isConnected) button.disabled = false;
        }
    }

    window.addEventListener?.('pagehide', closeResultPreview);
    document.addEventListener?.('pivot:chat-session-changing', closeResultPreview);
    document.addEventListener?.('pivot:app-shown', () => {
        if (activePreview && activePreview.owner !== currentUserKey()) closeResultPreview();
    });
    window.Pivot.exposeModule('chat.taskActions', { perform, request, closeRunPreview, closeResultPreview });
})();
