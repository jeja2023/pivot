(function () {
    'use strict';

    /**
     * 历史 PPT-Master / 原生 PPTX 只读查看器（纯 Node + CAS 兜底，无容器依赖）。
     * 仅保留详情展示、已存快照鉴权预览（缺失时提示下载原 PPTX）、下载与归档管理。
     */
    const byId = id => document.getElementById(id);
    const API = '/api/apps/presentations';
    const STATUS_META = {
        completed: { label: '已完成', tone: 'passed' },
        working: { label: '处理中', tone: 'working' },
        failed: { label: '未完成', tone: 'blocked' },
        cancelled: { label: '已取消', tone: 'muted' },
        expired: { label: '已过期', tone: 'warning' }
    };

    let activeCleanup = null;

    function node(tag, className, text) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text !== undefined && text !== null) element.textContent = String(text);
        return element;
    }

    function createSvgIcon(paths, size = 15) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        for (const [tag, attrs] of paths) {
            const shape = document.createElementNS(ns, tag);
            for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, String(value));
            svg.appendChild(shape);
        }
        return svg;
    }

    const fetchApi = (url, options) => {
        const apiFetch = window.Pivot?.legacy?.apiFetch || (typeof window.apiFetch === 'function' ? window.apiFetch : fetch);
        return apiFetch(url, options);
    };

    async function requestJson(url, options) {
        const response = await fetchApi(url, options);
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(data.error || '请求失败，请稍后重试。');
            error.status = response.status;
            error.code = data.code || '';
            throw error;
        }
        return data;
    }

    function notify(message, type = 'info') {
        if (typeof window.Pivot?.legacy?.showToast === 'function') window.Pivot.legacy.showToast(message, type);
    }

    async function downloadRendition(renditionId, filename) {
        const tokenRes = await requestJson(`/api/agents/renditions/${encodeURIComponent(renditionId)}/download-token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
        });
        const fileRes = await fetchApi(`/api/agents/renditions/${encodeURIComponent(renditionId)}/download?token=${encodeURIComponent(tokenRes.token)}`);
        if (!fileRes.ok) throw new Error('下载原 PPTX 失败，请稍后重试。');
        const blob = await fileRes.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename || '历史演示文稿.pptx';
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function closeViewer() {
        if (activeCleanup) {
            const cleanup = activeCleanup;
            activeCleanup = null;
            cleanup();
        }
        byId('presentation-legacy-lightbox')?.remove();
        byId('presentation-legacy-viewer-modal')?.remove();
    }

    function createModalShell(titleText) {
        closeViewer();
        const objectUrls = new Set();
        const controller = new AbortController();
        const overlay = node('div', 'modal-overlay presentation-legacy-overlay');
        overlay.id = 'presentation-legacy-viewer-modal';
        const dialog = node('section', 'workspace-modal presentation-legacy-dialog');
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', titleText);

        const header = node('header', 'workspace-modal-header presentation-legacy-header');
        const titleWrap = node('div', 'presentation-legacy-title-wrap');
        titleWrap.append(
            node('h3', '', titleText),
            node('span', 'presentation-legacy-readonly-badge', '只读兼容')
        );
        const closeBtn = node('button', 'btn-danger-outline workspace-modal-close presentation-legacy-close-btn', '关闭');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', closeViewer);
        header.append(titleWrap, closeBtn);

        const body = node('div', 'workspace-modal-body presentation-legacy-body');
        dialog.append(header, body);
        overlay.appendChild(dialog);
        overlay.addEventListener('click', event => { if (event.target === overlay) closeViewer(); });

        const onKeydown = event => {
            if (event.key === 'Escape' && !byId('presentation-legacy-lightbox')) closeViewer();
        };
        document.addEventListener('keydown', onKeydown);
        activeCleanup = () => {
            controller.abort();
            document.removeEventListener('keydown', onKeydown);
            for (const url of objectUrls) URL.revokeObjectURL(url);
            objectUrls.clear();
        };

        document.body.appendChild(overlay);
        closeBtn.focus();
        return {
            overlay,
            body,
            signal: controller.signal,
            trackUrl(url) { objectUrls.add(url); return url; }
        };
    }

    function createBanner(text) {
        const banner = node('div', 'presentation-legacy-banner');
        banner.append(
            createSvgIcon([
                ['circle', { cx: 12, cy: 12, r: 10 }],
                ['line', { x1: 12, y1: 16, x2: 12, y2: 12 }],
                ['line', { x1: 12, y1: 8, x2: 12.01, y2: 8 }]
            ], 15),
            node('span', '', text)
        );
        return banner;
    }

    function openLightbox(items, startIndex) {
        byId('presentation-legacy-lightbox')?.remove();
        let index = startIndex;
        const overlay = node('div', 'modal-overlay presentation-legacy-lightbox-overlay');
        overlay.id = 'presentation-legacy-lightbox';
        const dialog = node('div', 'presentation-legacy-lightbox-dialog');
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', '幻灯片快照大图预览');

        const head = node('div', 'presentation-legacy-lightbox-head');
        const caption = node('strong', 'presentation-legacy-lightbox-title', '');
        const closeBtn = node('button', 'btn-danger-outline workspace-modal-close presentation-legacy-btn', '关闭预览');
        closeBtn.type = 'button';
        head.append(caption, closeBtn);

        const stage = node('div', 'presentation-legacy-lightbox-stage');
        const img = document.createElement('img');
        img.className = 'presentation-legacy-lightbox-img';
        stage.appendChild(img);

        const footer = node('div', 'presentation-legacy-lightbox-footer');
        const prevBtn = node('button', 'btn-secondary presentation-legacy-btn', '上一页');
        prevBtn.type = 'button';
        const pageInfo = node('span', 'presentation-legacy-lightbox-page', '');
        const nextBtn = node('button', 'btn-secondary presentation-legacy-btn', '下一页');
        nextBtn.type = 'button';
        footer.append(prevBtn, pageInfo, nextBtn);

        const render = () => {
            const current = items[index];
            if (!current) return;
            caption.textContent = current.title || `第 ${current.page} 页`;
            img.src = current.url;
            img.alt = current.title || `第 ${current.page} 页`;
            pageInfo.textContent = `${index + 1} / ${items.length}`;
            prevBtn.disabled = index <= 0;
            nextBtn.disabled = index >= items.length - 1;
        };
        const close = () => {
            document.removeEventListener('keydown', onKeydown);
            overlay.remove();
        };
        const onKeydown = event => {
            if (event.key === 'Escape') { event.stopPropagation(); close(); }
            if (event.key === 'ArrowLeft' && index > 0) { index -= 1; render(); }
            if (event.key === 'ArrowRight' && index < items.length - 1) { index += 1; render(); }
        };
        prevBtn.addEventListener('click', () => { if (index > 0) { index -= 1; render(); } });
        nextBtn.addEventListener('click', () => { if (index < items.length - 1) { index += 1; render(); } });
        closeBtn.addEventListener('click', close);
        overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
        document.addEventListener('keydown', onKeydown);

        dialog.append(head, stage, footer);
        overlay.appendChild(dialog);
        document.body.appendChild(overlay);
        render();
        closeBtn.focus();
    }

    async function loadSlidePreview({ taskId, page, frame, signal, trackUrl, onLoaded }) {
        try {
            const res = await fetchApi(`${API}/master/tasks/${encodeURIComponent(taskId)}/review-pages/${encodeURIComponent(page.file)}`, {
                cache: 'no-store',
                signal
            });
            if (!res.ok) throw new Error('快照读取失败');
            const blob = await res.blob();
            if (signal.aborted || !frame.isConnected) return;
            const url = trackUrl(URL.createObjectURL(blob));
            const img = document.createElement('img');
            img.className = 'presentation-legacy-slide-img';
            img.src = url;
            img.alt = page.title || `第 ${page.page} 页`;
            img.addEventListener('error', () => {
                frame.replaceChildren(node('span', 'presentation-legacy-slide-fallback', '快照无法显示'));
            }, { once: true });
            frame.classList.remove('is-loading');
            frame.replaceChildren(img);
            onLoaded(url);
        } catch (_) {
            if (signal.aborted || !frame.isConnected) return;
            frame.classList.remove('is-loading');
            frame.classList.add('is-unavailable');
            frame.replaceChildren(
                createSvgIcon([
                    ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }],
                    ['circle', { cx: 8.5, cy: 8.5, r: 1.5 }],
                    ['polyline', { points: '21 15 16 10 5 21' }]
                ], 20),
                node('span', 'presentation-legacy-slide-fallback', '快照暂不可用，请下载原 PPTX')
            );
        }
    }

    async function openLegacyMaster(taskId) {
        const { body, signal, trackUrl } = createModalShell('历史演示文稿（只读）');
        const loading = node('div', 'presentation-legacy-state', '正在读取历史文稿信息…');
        body.appendChild(loading);
        try {
            const data = await requestJson(`${API}/master/tasks/${encodeURIComponent(taskId)}`, { cache: 'no-store', signal });
            if (signal.aborted) return;
            const task = data.task || {};
            body.replaceChildren();
            body.appendChild(createBanner('该文稿由旧版引擎生成。当前为离线只读兼容模式，仅提供已存快照预览与原 PPTX 下载，不再支持重新渲染或旧版编辑。'));

            const statusInfo = STATUS_META[task.status] || { label: task.status || '未知', tone: 'muted' };
            const hero = node('div', 'presentation-legacy-hero');
            const meta = node('div', 'presentation-legacy-meta');
            const title = node('h4', 'presentation-legacy-doc-title', task.title || task.request?.title || '历史 PPT 文稿');
            const tags = node('div', 'presentation-legacy-tags');
            tags.append(
                node('span', `presentation-legacy-status is-${statusInfo.tone}`, statusInfo.label),
                node('span', 'presentation-legacy-task-id', `任务编号：${taskId}`)
            );
            meta.append(title, tags);

            const actions = node('div', 'presentation-legacy-actions');
            const pptxFile = (task.result?.files || []).find(item => item.format === 'pptx');
            if (pptxFile?.renditionId) {
                const downloadBtn = node('button', 'btn-primary presentation-legacy-btn');
                downloadBtn.type = 'button';
                downloadBtn.append(
                    createSvgIcon([
                        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
                        ['polyline', { points: '7 10 12 15 17 10' }],
                        ['line', { x1: 12, y1: 15, x2: 12, y2: 3 }]
                    ], 14),
                    node('span', '', '下载原 PPTX')
                );
                downloadBtn.addEventListener('click', async () => {
                    downloadBtn.disabled = true;
                    try {
                        await downloadRendition(pptxFile.renditionId, pptxFile.filename || `${task.title || '历史演示文稿'}.pptx`);
                    } catch (error) {
                        notify(error.message || '下载原 PPTX 失败。', 'error');
                    } finally {
                        downloadBtn.disabled = false;
                    }
                });
                actions.appendChild(downloadBtn);
            }
            const archiveBtn = node('button', 'btn-secondary presentation-legacy-btn', task.library?.archived ? '恢复归档' : '归档');
            archiveBtn.type = 'button';
            archiveBtn.addEventListener('click', async () => {
                archiveBtn.disabled = true;
                try {
                    await requestJson(`${API}/master/tasks/${encodeURIComponent(taskId)}/library`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ archived: !task.library?.archived })
                    });
                    notify(task.library?.archived ? '已恢复历史文稿。' : '已归档历史文稿。', 'success');
                    closeViewer();
                } catch (error) {
                    notify(error.message, 'error');
                    archiveBtn.disabled = false;
                }
            });
            actions.appendChild(archiveBtn);
            hero.append(meta, actions);
            body.appendChild(hero);

            const previewSection = node('section', 'presentation-legacy-preview-section');
            const previewHead = node('div', 'presentation-legacy-preview-head');
            const previewTitle = node('strong', '', '已存快照预览');
            const previewHint = node('span', 'presentation-legacy-preview-hint', '点击任意已加载页面可查看大图');
            previewHead.append(previewTitle, previewHint);
            const previewArea = node('div', 'presentation-legacy-preview');
            previewSection.append(previewHead, previewArea);
            body.appendChild(previewSection);

            try {
                const saved = await requestJson(`${API}/master/tasks/${encodeURIComponent(taskId)}/review-pages`, { cache: 'no-store', signal });
                if (signal.aborted) return;
                const pages = Array.isArray(saved.pages) ? saved.pages : [];
                if (!pages.length) {
                    previewHint.textContent = '';
                    previewArea.classList.add('is-empty');
                    previewArea.appendChild(node('p', 'presentation-legacy-state', '未找到已保存的快照预览图片，请直接下载原 PPTX 文件查看。'));
                } else {
                    const countPill = node('span', 'presentation-legacy-count-pill', `共 ${pages.length} 页`);
                    tags.insertBefore(countPill, tags.children[1] || null);
                    const loadedItems = [];
                    pages.forEach((page, idx) => {
                        const pageNum = page.page || idx + 1;
                        const label = page.title || `第 ${pageNum} 页`;
                        const figure = node('figure', 'presentation-legacy-slide');
                        const frame = node('div', 'presentation-legacy-slide-frame is-loading');
                        frame.appendChild(node('span', 'presentation-legacy-slide-fallback', '正在加载快照…'));
                        const badge = node('span', 'presentation-legacy-page-badge', String(pageNum).padStart(2, '0'));
                        const captionWrap = node('figcaption', 'presentation-legacy-slide-caption');
                        captionWrap.title = label;
                        captionWrap.append(
                            node('span', 'presentation-legacy-slide-title', label)
                        );
                        figure.append(frame, badge, captionWrap);
                        previewArea.appendChild(figure);

                        void loadSlidePreview({
                            taskId,
                            page: { ...page, page: pageNum, title: label },
                            frame,
                            signal,
                            trackUrl,
                            onLoaded: url => {
                                const entry = { page: pageNum, title: label, url };
                                loadedItems.push(entry);
                                loadedItems.sort((a, b) => a.page - b.page);
                                figure.classList.add('is-zoomable');
                                figure.tabIndex = 0;
                                figure.setAttribute('role', 'button');
                                figure.setAttribute('aria-label', `放大预览第 ${pageNum} 页：${label}`);
                                const open = () => {
                                    const pos = loadedItems.findIndex(item => item.page === pageNum && item.url === url);
                                    openLightbox(loadedItems, Math.max(0, pos));
                                };
                                figure.addEventListener('click', open);
                                figure.addEventListener('keydown', event => {
                                    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
                                });
                            }
                        });
                    });
                }
            } catch (_) {
                if (signal.aborted) return;
                previewHint.textContent = '';
                previewArea.classList.add('is-empty');
                previewArea.appendChild(node('p', 'presentation-legacy-state', '当前历史文稿无可用快照预览，请直接下载原 PPTX 文件查看。'));
            }
        } catch (error) {
            if (signal.aborted) return;
            body.replaceChildren(node('p', 'presentation-legacy-state is-error', error.message || '无法加载历史文稿。'));
        }
    }

    async function openLegacyNative(documentId) {
        const { body, signal } = createModalShell('历史原稿文稿（只读）');
        body.appendChild(node('div', 'presentation-legacy-state', '正在读取原稿信息…'));
        try {
            const data = await requestJson(`${API}/native/documents/${encodeURIComponent(documentId)}`, { cache: 'no-store', signal });
            if (signal.aborted) return;
            const doc = data.document || {};
            body.replaceChildren();
            body.appendChild(createBanner('当前为离线只读兼容模式，历史原稿仅保留只读预览、原 PPTX 下载与归档管理。'));
            const hero = node('div', 'presentation-legacy-hero');
            const meta = node('div', 'presentation-legacy-meta');
            meta.append(
                node('h4', 'presentation-legacy-doc-title', doc.title || '历史 PPTX 原稿'),
                node('div', 'presentation-legacy-tags')
            );
            meta.lastChild.appendChild(node('span', 'presentation-legacy-task-id', `原稿编号：${documentId}`));
            const actions = node('div', 'presentation-legacy-actions');
            const downloadBtn = node('button', 'btn-primary presentation-legacy-btn', '下载原 PPTX');
            downloadBtn.type = 'button';
            downloadBtn.addEventListener('click', async () => {
                downloadBtn.disabled = true;
                try {
                    const res = await fetchApi(`${API}/native/documents/${encodeURIComponent(documentId)}/download`);
                    if (!res.ok) throw new Error('下载原 PPTX 失败，请稍后重试。');
                    const blob = await res.blob();
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `${doc.title || '历史原稿'}.pptx`;
                    document.body.appendChild(link);
                    link.click();
                    link.remove();
                    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                } catch (error) {
                    notify(error.message || '下载原 PPTX 失败。', 'error');
                } finally {
                    downloadBtn.disabled = false;
                }
            });
            actions.appendChild(downloadBtn);
            hero.append(meta, actions);
            body.appendChild(hero);
        } catch (error) {
            if (signal.aborted) return;
            body.replaceChildren(node('p', 'presentation-legacy-state is-error', error.message || '无法加载历史原稿。'));
        }
    }

    window.Pivot?.exposeModule?.('apps.presentations.legacyViewer', {
        openLegacyMaster,
        openLegacyNative,
        closeViewer
    });
})();
