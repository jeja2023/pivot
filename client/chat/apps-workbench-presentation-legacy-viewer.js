(function () {
    'use strict';

    /**
     * 历史 PPT-Master / 原生 PPTX 只读查看器（纯 Node + CAS 兜底，无容器依赖）。
     * 仅保留详情展示、已存快照预览（缺失时提示下载原 PPTX）、下载、归档与彻底删除。
     */
    const byId = id => document.getElementById(id);
    const API = '/api/apps/presentations';

    function node(tag, className, text) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text !== undefined && text !== null) element.textContent = String(text);
        return element;
    }

    async function requestJson(url, options) {
        const apiFetch = window.Pivot?.legacy?.apiFetch || fetch;
        const response = await apiFetch(url, options);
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

    function closeViewer() {
        byId('presentation-legacy-viewer-modal')?.remove();
    }

    function createModalShell(titleText) {
        closeViewer();
        const overlay = node('div', 'modal-overlay');
        overlay.id = 'presentation-legacy-viewer-modal';
        const dialog = node('section', 'workspace-modal');
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', titleText);
        const header = node('header', 'workspace-modal-header');
        header.appendChild(node('h3', '', titleText));
        const closeBtn = node('button', 'btn-secondary', '关闭');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', closeViewer);
        header.appendChild(closeBtn);
        const body = node('div', 'workspace-modal-body');
        dialog.append(header, body);
        overlay.appendChild(dialog);
        overlay.addEventListener('click', event => { if (event.target === overlay) closeViewer(); });
        document.body.appendChild(overlay);
        closeBtn.focus();
        return { overlay, body };
    }

    async function openLegacyMaster(taskId) {
        const { body } = createModalShell('历史演示文稿（只读）');
        const status = node('p', 'presentation-empty-note', '正在读取历史文稿信息…');
        body.appendChild(status);
        try {
            const data = await requestJson(`${API}/master/tasks/${encodeURIComponent(taskId)}`, { cache: 'no-store' });
            const task = data.task || {};
            body.replaceChildren();
            body.appendChild(node('p', 'presentation-empty-note', '该文稿由旧版引擎生成。当前为离线只读兼容模式，仅提供已存快照预览与原 PPTX 下载，不再支持重新渲染或旧版编辑。'));
            const statusLabels = { completed: '已完成', working: '处理中', failed: '未完成', cancelled: '已取消', expired: '已过期' };
            const meta = node('div', 'presentation-legacy-meta');
            meta.append(
                node('strong', '', task.title || task.request?.title || '历史 PPT 文稿'),
                node('p', '', `状态：${statusLabels[task.status] || task.status || '未知'} · 任务编号：${taskId}`)
            );
            body.appendChild(meta);

            const actions = node('div', 'presentation-legacy-actions');
            const pptxFile = (task.result?.files || []).find(item => item.format === 'pptx');
            if (pptxFile?.renditionId) {
                const downloadBtn = node('button', 'btn-primary', '下载原 PPTX');
                downloadBtn.type = 'button';
                downloadBtn.addEventListener('click', () => {
                    window.open(`/api/agent/artifacts/renditions/${encodeURIComponent(pptxFile.renditionId)}/download`, '_blank', 'noopener');
                });
                actions.appendChild(downloadBtn);
            }
            const archiveBtn = node('button', 'btn-secondary', task.library?.archived ? '恢复归档' : '归档');
            archiveBtn.type = 'button';
            archiveBtn.addEventListener('click', async () => {
                try {
                    await requestJson(`${API}/master/tasks/${encodeURIComponent(taskId)}/library`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ archived: !task.library?.archived })
                    });
                    notify(task.library?.archived ? '已恢复历史文稿。' : '已归档历史文稿。', 'success');
                    closeViewer();
                } catch (error) { notify(error.message, 'error'); }
            });
            actions.appendChild(archiveBtn);
            body.appendChild(actions);

            const previewArea = node('div', 'presentation-legacy-preview');
            body.appendChild(previewArea);
            try {
                const saved = await requestJson(`${API}/master/tasks/${encodeURIComponent(taskId)}/review-pages`, { cache: 'no-store' });
                const pages = Array.isArray(saved.pages) ? saved.pages : [];
                if (!pages.length) {
                    previewArea.appendChild(node('p', 'presentation-empty-note', '未找到已保存的快照预览图片，请直接下载原 PPTX 文件查看。'));
                } else {
                    pages.forEach(page => {
                        const figure = node('figure', 'presentation-legacy-slide');
                        const img = document.createElement('img');
                        img.src = `${API}/master/tasks/${encodeURIComponent(taskId)}/review-pages/${encodeURIComponent(page.file)}`;
                        img.alt = page.title || `第 ${page.page} 页`;
                        img.loading = 'lazy';
                        figure.append(img, node('figcaption', '', page.title || `第 ${page.page} 页`));
                        previewArea.appendChild(figure);
                    });
                }
            } catch (_) {
                previewArea.appendChild(node('p', 'presentation-empty-note', '当前历史文稿无可用快照预览，请直接下载原 PPTX 文件查看。'));
            }
        } catch (error) {
            body.replaceChildren(node('p', 'presentation-empty-note', error.message || '无法加载历史文稿。'));
        }
    }

    async function openLegacyNative(documentId) {
        const { body } = createModalShell('历史原稿文稿（只读）');
        body.appendChild(node('p', 'presentation-empty-note', '正在读取原稿信息…'));
        try {
            const data = await requestJson(`${API}/native/documents/${encodeURIComponent(documentId)}`, { cache: 'no-store' });
            const doc = data.document || {};
            body.replaceChildren();
            body.appendChild(node('p', 'presentation-empty-note', '当前为离线只读兼容模式，历史原稿仅保留只读预览、原 PPTX 下载与归档管理。'));
            body.appendChild(node('strong', '', doc.title || '历史 PPTX 原稿'));
            const actions = node('div', 'presentation-legacy-actions');
            const downloadBtn = node('button', 'btn-primary', '下载原 PPTX');
            downloadBtn.type = 'button';
            downloadBtn.addEventListener('click', () => {
                window.open(`${API}/native/documents/${encodeURIComponent(documentId)}/download`, '_blank', 'noopener');
            });
            actions.appendChild(downloadBtn);
            body.appendChild(actions);
        } catch (error) {
            body.replaceChildren(node('p', 'presentation-empty-note', error.message || '无法加载历史原稿。'));
        }
    }

    window.Pivot?.exposeModule?.('apps.presentations.legacyViewer', {
        openLegacyMaster,
        openLegacyNative,
        closeViewer
    });
})();
