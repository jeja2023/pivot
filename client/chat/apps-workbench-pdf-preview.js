(function () {
    'use strict';

    async function load(blob, signal, password = '') {
        const revision = typeof APP_VERSION === 'string' ? encodeURIComponent(APP_VERSION) : 'dev';
        const pdfjs = await import('/common/vendor/pdfjs/pdf.mjs?v=' + revision);
        pdfjs.GlobalWorkerOptions.workerSrc = '/common/vendor/pdfjs/pdf.worker.mjs?v=' + revision;
        const data = new Uint8Array(await blob.arrayBuffer());
        signal?.throwIfAborted();
        const task = pdfjs.getDocument({ data, ...(password ? { password } : {}), isEvalSupported: false, useSystemFonts: true });
        const destroy = () => { void task.destroy().catch(() => {}); };
        signal?.addEventListener('abort', destroy, { once: true });
        try {
            return await task.promise;
        } catch (error) {
            signal?.removeEventListener('abort', destroy);
            if (!signal?.aborted) destroy();
            throw error;
        }
    }

    async function renderPage(pdf, number, width, label, signal, rotation = 0) {
        const page = await pdf.getPage(number);
        let render;
        const cancel = () => render.cancel();
        try {
            signal?.throwIfAborted();
            const displayRotation = (page.rotate + rotation) % 360;
            const base = page.getViewport({ scale: 1, rotation: displayRotation });
            const scale = Math.min(1.7, Math.max(0.02, width / base.width), 4096 / Math.max(base.width, base.height));
            const viewport = page.getViewport({ scale, rotation: displayRotation });
            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            canvas.setAttribute('role', 'img');
            canvas.setAttribute('aria-label', label);
            render = page.render({ canvasContext: canvas.getContext('2d'), viewport });
            signal?.addEventListener('abort', cancel, { once: true });
            await render.promise;
            return canvas;
        } finally {
            signal?.removeEventListener('abort', cancel);
            page.cleanup();
        }
    }

    // 编排只加载一次原件，按可见范围串行渲染缩略图，关闭或重排时终止旧画面。
    function observeThumbnails(list, pdf, signal) {
        let queue = Promise.resolve();
        const observer = new globalThis.IntersectionObserver(entries => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const node = entry.target;
                observer.unobserve(node);
                queue = queue.then(async () => {
                    if (signal.aborted || !node.isConnected) return;
                    const number = Number(node.dataset.sourcePage);
                    const canvas = await renderPage(pdf, number, 180, '源页 ' + number, signal, Number(node.dataset.rotation));
                    if (!signal.aborted && node.isConnected) node.replaceWith(canvas);
                }).catch(() => { if (!signal.aborted) node.textContent = '本页预览失败，请检查原件。'; });
            }
        }, { rootMargin: '180px' });
        list.querySelectorAll('[data-source-page]').forEach(node => observer.observe(node));
        signal.addEventListener('abort', () => observer.disconnect(), { once: true });
    }

    const PREVIEW_TEXT_LIMIT = 300000;

    function detectOutputPreviewKind(fileName = '', mimeType = '') {
        const ext = String(fileName || '').split('.').pop().toLowerCase();
        const mime = String(mimeType || '').toLowerCase();
        if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
        if (['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'].includes(ext) || mime.startsWith('image/')) return 'image';
        if (['docx', 'doc'].includes(ext) || mime.includes('wordprocessingml') || mime === 'application/msword') return 'word';
        if (['xlsx', 'xls'].includes(ext) || mime.includes('spreadsheetml') || mime.includes('ms-excel')) return 'excel';
        if (['md', 'markdown'].includes(ext) || mime === 'text/markdown') return 'markdown';
        if (['txt', 'json', 'csv', 'log'].includes(ext) || mime.startsWith('text/') || mime === 'application/json') return 'text';
        return '';
    }

    function renderExcelPreview(stage, excelData) {
        const sheets = Array.isArray(excelData?.sheets) ? excelData.sheets : [];
        if (!sheets.length) {
            const empty = document.createElement('div');
            empty.className = 'pdf-output-preview-status';
            empty.textContent = '工作簿中没有可展示的数据。';
            stage.replaceChildren(empty);
            return;
        }
        const container = document.createElement('div');
        container.className = 'attachment-excel-container pdf-output-preview-excel';
        const tabsBar = document.createElement('div');
        tabsBar.className = 'attachment-excel-tabs';
        const sheetWrapper = document.createElement('div');
        sheetWrapper.className = 'attachment-excel-sheet-wrapper';

        const showSheet = index => {
            tabsBar.querySelectorAll('.attachment-excel-tab').forEach((tab, i) => {
                tab.classList.toggle('is-active', i === index);
            });
            const sheet = sheets[index];
            const rows = Array.isArray(sheet?.rows) ? sheet.rows : [];
            if (!rows.length) {
                const empty = document.createElement('div');
                empty.className = 'attachment-preview-empty';
                empty.textContent = '该工作表为空';
                sheetWrapper.replaceChildren(empty);
                return;
            }
            const table = document.createElement('table');
            table.className = 'attachment-excel-table';
            const tbody = document.createElement('tbody');
            rows.forEach((row, rIdx) => {
                const tr = document.createElement('tr');
                const numCell = document.createElement('td');
                numCell.className = 'excel-row-num';
                numCell.textContent = String(rIdx + 1);
                tr.appendChild(numCell);
                const cellTag = rIdx === 0 ? 'th' : 'td';
                (Array.isArray(row) ? row : []).forEach(cell => {
                    const td = document.createElement(cellTag);
                    td.textContent = cell == null ? '' : String(cell);
                    tr.appendChild(td);
                });
                tbody.appendChild(tr);
            });
            table.appendChild(tbody);
            const nodes = [table];
            if (sheet.isTruncated) {
                const hint = document.createElement('div');
                hint.className = 'attachment-excel-truncated-hint';
                hint.textContent = `仅展示前 ${rows.length} 行数据，请点击下载查看完整工作簿`;
                nodes.push(hint);
            }
            sheetWrapper.replaceChildren(...nodes);
        };

        sheets.forEach((sheet, idx) => {
            const tabBtn = document.createElement('button');
            tabBtn.type = 'button';
            tabBtn.className = `attachment-excel-tab${idx === 0 ? ' is-active' : ''}`;
            tabBtn.textContent = sheet.name || `Sheet${idx + 1}`;
            tabBtn.addEventListener('click', () => showSheet(idx));
            tabsBar.appendChild(tabBtn);
        });
        container.appendChild(tabsBar);
        container.appendChild(sheetWrapper);
        stage.replaceChildren(container);
        showSheet(0);
    }

    function createOutputPreviewer({ panelId = 'pdf-output-preview-panel', onDownload, toast } = {}) {
        const state = {
            seq: 0,
            abort: null,
            pdfDoc: null,
            objectUrl: '',
            pageNum: 1,
            numPages: 0,
            text: '',
            outputId: '',
            fileName: ''
        };

        const el = id => document.getElementById(id);

        function cleanupResources() {
            if (state.abort) {
                state.abort.abort();
                state.abort = null;
            }
            if (state.pdfDoc) {
                const doc = state.pdfDoc;
                state.pdfDoc = null;
                void doc.destroy?.().catch(() => {});
            }
            if (state.objectUrl) {
                URL.revokeObjectURL(state.objectUrl);
                state.objectUrl = '';
            }
            state.pageNum = 1;
            state.numPages = 0;
            state.text = '';
        }

        function updateToolbar({ isPdf = false, isText = false, subtitle = '' } = {}) {
            const sub = el('pdf-output-preview-subtitle');
            if (sub && subtitle) sub.textContent = subtitle;
            const pager = el('pdf-output-preview-pager');
            if (pager) pager.classList.toggle('hidden', !(isPdf && state.numPages > 1));
            const indicator = el('pdf-output-preview-page-indicator');
            if (indicator) indicator.textContent = `${state.pageNum} / ${state.numPages}`;
            const prevBtn = el('pdf-output-preview-prev');
            const nextBtn = el('pdf-output-preview-next');
            if (prevBtn) prevBtn.disabled = state.pageNum <= 1;
            if (nextBtn) nextBtn.disabled = state.pageNum >= state.numPages;
            const copyBtn = el('pdf-output-preview-copy');
            if (copyBtn) copyBtn.classList.toggle('hidden', !isText);
        }

        function showStatusMessage(message, isError = false) {
            const stage = el('pdf-output-preview-stage');
            if (!stage) return;
            const box = document.createElement('div');
            box.className = `pdf-output-preview-status${isError ? ' is-error' : ''}`;
            box.textContent = message;
            stage.replaceChildren(box);
        }

        async function renderPdfPage(pageNumber) {
            if (!state.pdfDoc) return;
            const seq = ++state.seq;
            const signal = state.abort?.signal;
            const stage = el('pdf-output-preview-stage');
            if (!stage) return;
            state.pageNum = Math.min(Math.max(Number(pageNumber) || 1, 1), state.numPages || 1);
            updateToolbar({ isPdf: true, subtitle: `PDF 预览 · 第 ${state.pageNum} / ${state.numPages} 页` });
            showStatusMessage(`正在渲染第 ${state.pageNum} 页…`);
            try {
                const targetWidth = Math.max(Math.min((stage.clientWidth || 780) - 32, 920), 320);
                const canvas = await renderPage(state.pdfDoc, state.pageNum, targetWidth, `${state.fileName} 第 ${state.pageNum} 页`, signal);
                if (seq !== state.seq || signal?.aborted) return;
                canvas.className = 'pdf-output-preview-canvas';
                stage.replaceChildren(canvas);
                stage.scrollTop = 0;
            } catch (error) {
                if (signal?.aborted || seq !== state.seq) return;
                showStatusMessage(`页面渲染失败：${error?.message || '未知错误'}`, true);
            }
        }

        function close() {
            state.seq += 1;
            cleanupResources();
            const stage = el('pdf-output-preview-stage');
            if (stage) stage.replaceChildren();
            el(panelId)?.classList.add('hidden');
        }

        function ensurePanel() {
            let panel = el(panelId);
            if (panel) return panel;
            panel = document.createElement('section');
            panel.id = panelId;
            panel.className = 'doc-tool-detail-panel hidden';
            panel.setAttribute('role', 'dialog');
            panel.setAttribute('aria-modal', 'true');
            panel.setAttribute('aria-labelledby', 'pdf-output-preview-title');
            const safeHtml = window.Pivot?.legacy?.PivotSafeHtml;
            const markup = '<div class="workspace-modal doc-tool-dialog pdf-output-preview-dialog"><div class="workspace-modal-header pdf-output-preview-header"><div class="pdf-output-preview-heading"><h3 id="pdf-output-preview-title">产物在线预览</h3><p id="pdf-output-preview-subtitle">正在准备预览…</p></div><div class="pdf-output-preview-toolbar"><div id="pdf-output-preview-pager" class="pdf-output-preview-pager hidden"><button id="pdf-output-preview-prev" class="btn-secondary" type="button" data-pdf-output-preview-prev>上一页</button><span id="pdf-output-preview-page-indicator" class="pdf-output-preview-page-indicator">1 / 1</span><button id="pdf-output-preview-next" class="btn-secondary" type="button" data-pdf-output-preview-next>下一页</button></div><button id="pdf-output-preview-copy" class="btn-secondary hidden" type="button" data-pdf-output-preview-copy>复制文本</button><button class="btn-primary" type="button" data-pdf-output-preview-download>下载文件</button><button class="btn-secondary workspace-modal-close" type="button" data-pdf-close-output-preview>返回详情</button></div></div><div id="pdf-output-preview-stage" class="workspace-modal-body pdf-output-preview-body"></div></div>';
            if (safeHtml?.setHtml) safeHtml.setHtml(panel, markup);
            panel.addEventListener('click', event => {
                const closest = selector => event.target?.closest?.(selector);
                if (closest('[data-pdf-close-output-preview]')) return void close();
                if (closest('[data-pdf-output-preview-prev]')) return void (state.pageNum > 1 && renderPdfPage(state.pageNum - 1));
                if (closest('[data-pdf-output-preview-next]')) return void (state.pageNum < state.numPages && renderPdfPage(state.pageNum + 1));
                if (closest('[data-pdf-output-preview-copy]')) return void copyText();
                if (closest('[data-pdf-output-preview-download]')) return void triggerDownload();
            });
            (document.getElementById('pdf-tools-view') || document.body).appendChild(panel);
            return panel;
        }

        async function open({ outputId, fileName = '', mimeType = '', downloadUrl = '', previewUrl = '' } = {}) {
            const kind = detectOutputPreviewKind(fileName, mimeType);
            if (!kind) {
                toast?.('当前格式暂不支持在线预览，请点击下载查看。', 'info');
                return;
            }
            const panel = ensurePanel();
            if (!panel) return;
            cleanupResources();
            const seq = ++state.seq;
            state.abort = new AbortController();
            state.outputId = String(outputId || '');
            state.fileName = fileName || `输出文件-${outputId}`;
            const title = el('pdf-output-preview-title');
            if (title) {
                title.textContent = state.fileName;
                title.title = state.fileName;
            }
            updateToolbar({ isPdf: false, isText: false, subtitle: '正在加载预览内容…' });
            showStatusMessage('正在加载预览内容…');
            panel.classList.remove('hidden');

            try {
                if (kind === 'word' || kind === 'excel') {
                    const targetPreviewUrl = previewUrl || downloadUrl.replace(/\/download(\?.*)?$/, '/preview$1');
                    const response = await apiFetch(targetPreviewUrl, { signal: state.abort.signal });
                    const data = await response.json().catch(() => ({}));
                    if (seq !== state.seq) return;
                    if (!response.ok) throw new Error(data?.error || `预览加载失败（${response.status}）`);
                    const stage = el('pdf-output-preview-stage');
                    if (!stage) return;
                    if (data.mode === 'excel' && data.excel) {
                        renderExcelPreview(stage, data.excel);
                        const sheetCount = Array.isArray(data.excel.sheets) ? data.excel.sheets.length : 0;
                        updateToolbar({ subtitle: `Excel 电子表格预览 · 共 ${sheetCount} 个工作表` });
                        return;
                    }
                    if (data.mode === 'doc' && typeof data.html === 'string' && data.html.trim()) {
                        const frame = document.createElement('iframe');
                        frame.className = 'attachment-preview-frame pdf-output-preview-frame';
                        frame.title = `${state.fileName} 预览`;
                        frame.setAttribute('sandbox', '');
                        stage.replaceChildren(frame);
                        window.Pivot?.legacy?.PivotSafeHtml?.setSrcdoc?.(frame, data.html);
                        state.text = String(data.text || '');
                        updateToolbar({ isText: Boolean(state.text), subtitle: 'Word 文档预览' });
                        return;
                    }
                    if (typeof data.text === 'string' && data.text.trim()) {
                        state.text = data.text;
                        const pre = document.createElement('pre');
                        pre.className = 'pdf-output-preview-text';
                        pre.textContent = data.text;
                        stage.replaceChildren(pre);
                        updateToolbar({ isText: true, subtitle: 'Word 文档纯文本预览' });
                        return;
                    }
                    throw new Error('暂不支持在线预览该文档内容，请点击下载查看。');
                }

                const response = await apiFetch(downloadUrl, { signal: state.abort.signal });
                if (!response.ok) {
                    const errData = await response.clone().json().catch(() => ({}));
                    throw new Error(errData?.error || `预览加载失败（${response.status}）`);
                }
                if (seq !== state.seq) return;

                if (kind === 'pdf') {
                    const blob = await response.blob();
                    if (seq !== state.seq) return;
                    const doc = await load(blob, state.abort.signal);
                    if (seq !== state.seq) {
                        void doc.destroy?.().catch(() => {});
                        return;
                    }
                    state.pdfDoc = doc;
                    state.numPages = Number(doc.numPages || 0);
                    if (!state.numPages) {
                        showStatusMessage('该 PDF 未包含可显示的页面。', true);
                        return;
                    }
                    await renderPdfPage(1);
                    return;
                }

                if (kind === 'image') {
                    const blob = await response.blob();
                    if (seq !== state.seq) return;
                    state.objectUrl = URL.createObjectURL(blob);
                    const img = document.createElement('img');
                    img.className = 'pdf-output-preview-image';
                    img.src = state.objectUrl;
                    img.alt = state.fileName;
                    el('pdf-output-preview-stage')?.replaceChildren(img);
                    updateToolbar({ subtitle: '图片输出预览' });
                    return;
                }

                const rawText = await response.text();
                if (seq !== state.seq) return;
                let displayText = rawText;
                const isJson = String(fileName || '').toLowerCase().endsWith('.json') || String(mimeType || '').toLowerCase().includes('json');
                if (isJson && rawText.length <= PREVIEW_TEXT_LIMIT) {
                    try { displayText = JSON.stringify(JSON.parse(rawText), null, 2); } catch (_error) {}
                }
                const truncated = displayText.length > PREVIEW_TEXT_LIMIT;
                const previewBody = truncated
                    ? `${displayText.slice(0, PREVIEW_TEXT_LIMIT)}\n\n[预览内容较长，仅展示前 ${PREVIEW_TEXT_LIMIT.toLocaleString('zh-CN')} 字符，请点击下载查看完整文件]`
                    : (displayText || '（文件内容为空）');
                state.text = displayText;
                const stage = el('pdf-output-preview-stage');
                const renderMarkdown = window.Pivot?.legacy?.renderMarkdown;
                if (kind === 'markdown' && typeof renderMarkdown === 'function' && window.Pivot?.legacy?.PivotSafeHtml?.setHtml && stage) {
                    const mdBox = document.createElement('div');
                    mdBox.className = 'pdf-output-preview-markdown markdown-body';
                    window.Pivot.legacy.PivotSafeHtml.setHtml(mdBox, renderMarkdown(previewBody));
                    stage.replaceChildren(mdBox);
                    updateToolbar({
                        isText: Boolean(displayText),
                        subtitle: `Markdown 预览 · 共 ${displayText.length.toLocaleString('zh-CN')} 字符${truncated ? '（已截断展示）' : ''}`
                    });
                    return;
                }
                const pre = document.createElement('pre');
                pre.className = 'pdf-output-preview-text';
                pre.textContent = previewBody;
                stage?.replaceChildren(pre);
                updateToolbar({
                    isText: Boolean(displayText),
                    subtitle: `文本预览 · 共 ${displayText.length.toLocaleString('zh-CN')} 字符${truncated ? '（已截断展示）' : ''}`
                });
            } catch (error) {
                if (state.abort?.signal?.aborted || seq !== state.seq) return;
                const rawMessage = String(error?.message || error || '');
                const isPassword = error?.name === 'PasswordException' || /password|encrypted/i.test(rawMessage);
                const message = isPassword
                    ? '该 PDF 已加密保护，暂不支持在线预览，请点击右上角“下载文件”后使用密码查看。'
                    : (rawMessage || '在线预览加载失败，请点击下载查看。');
                updateToolbar({ subtitle: '预览不可用' });
                showStatusMessage(message, true);
            }
        }

        async function copyText() {
            if (!state.text) return;
            try {
                const writer = window.Pivot?.legacy?.chatDialogHelpers?.writeTextToClipboard;
                if (typeof writer === 'function') {
                    await writer(state.text);
                } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                    await navigator.clipboard.writeText(state.text);
                } else {
                    throw new Error('剪贴板不可用');
                }
                toast?.('已复制预览文本到剪贴板', 'success');
            } catch (_error) {
                toast?.('复制失败，请手动选中文本或下载文件查看。', 'warning');
            }
        }

        function triggerDownload() {
            if (state.outputId && typeof onDownload === 'function') {
                onDownload(state.outputId, state.fileName);
            }
        }

        return {
            open,
            close,
            prevPage: () => { if (state.pageNum > 1) void renderPdfPage(state.pageNum - 1); },
            nextPage: () => { if (state.pageNum < state.numPages) void renderPdfPage(state.pageNum + 1); },
            copyText,
            triggerDownload,
            isOpen: () => !el(panelId)?.classList.contains('hidden')
        };
    }

    window.Pivot.exposeModule('apps.pdfPreview', {
        load,
        renderPage,
        observeThumbnails,
        detectOutputPreviewKind,
        createOutputPreviewer
    });
})();
