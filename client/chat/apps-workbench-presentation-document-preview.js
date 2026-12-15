(function () {
    'use strict';

    let dismissWorkspace;

    function editingSource(task) {
        const file = (task?.status === 'completed' || task?.hasPriorDelivery) && task.result?.files?.find(item => item.format === 'pptx');
        return file && { sourceRenditionId: String(file.renditionId), title: task.request?.title || '演示文稿', modelId: task.request?.modelId, reuseSource: true };
    }

    async function openEditor(id, { requestJson, isCurrent, ...options }) {
        const { task } = await requestJson('/api/apps/presentations/master/tasks/' + encodeURIComponent(id));
        if (!isCurrent()) return true;
        const source = editingSource(task);
        if (!source) return false;
        await window.Pivot.moduleApi('apps.presentations.native').open(source, options);
        return true;
    }

    function createPager(dialog, node, step) {
        const footer = node('footer', 'presentation-document-preview-nav');
        const slideTitle = node('span', 'presentation-document-preview-slide-title');
        const pager = node('div', 'presentation-document-preview-pager');
        const control = (label, direction) => {
            const button = node('button', 'btn-secondary presentation-document-preview-nav-btn ' + (direction < 0 ? 'is-prev' : 'is-next'), label);
            button.type = 'button';
            button.disabled = true;
            button.addEventListener('click', () => step(direction));
            return button;
        };
        const previous = control('上一页', -1), next = control('下一页', 1);
        const position = node('span', 'presentation-document-preview-position');
        position.setAttribute('aria-live', 'polite');
        pager.append(previous, position, next);
        footer.append(slideTitle, pager, node('span', 'presentation-document-preview-shortcut', '支持 ← / → 方向键翻页'));
        dialog.addEventListener('keydown', event => {
            event.stopPropagation();
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault();
                const button = event.key === 'ArrowLeft' ? previous : next;
                if (!button.disabled) button.click();
            }
        });
        function update(index, count, title, number = index + 1, total = count) {
            slideTitle.title = slideTitle.textContent = title;
            const focused = document.activeElement;
            previous.disabled = index === 0;
            next.disabled = index === count - 1;
            if (focused === previous && previous.disabled) next.focus();
            if (focused === next && next.disabled) previous.focus();
            position.textContent = `第 ${number} / ${total} 页`;
        }
        return { footer, update };
    }

    function open(task, { node, requestJson, isCurrent, showError, edit, download, onClose, trigger, modal = false }) {
        if (document.getElementById('presentation-document-preview')) return;
        const library = !modal && onClose && document.getElementById('presentation-library');
        const process = document.getElementById('presentation-master-process-modal');
        const editor = library && document.getElementById('presentation-editor');
        const dialog = library ? node('section', 'presentation-document-preview is-workbench')
            : node('dialog', 'workspace-modal presentation-document-preview');
        const current = () => dialog.isConnected && isCurrent() && (library || dialog.open);
        const closePreview = action => {
            if (!library) { dialog.close(action); return; }
            dismissWorkspace();
            if (action === 'details') trigger?.focus?.();
            else if (action !== 'edit') onClose();
        };
        dialog.id = 'presentation-document-preview';
        dialog.setAttribute('aria-labelledby', 'presentation-document-preview-title');
        const button = (label, handler, style = 'btn-secondary') => {
            const control = Object.assign(node('button', style, label), { type: 'button' });
            control.addEventListener('click', handler);
            return control;
        };
        const title = node('h3', '', task.request?.title || '演示文稿');
        title.id = 'presentation-document-preview-title';
        const badge = node('span', 'presentation-document-preview-badge', '交付稿预览');
        const controls = node('div', 'presentation-document-preview-controls');
        const history = button('制作记录', () => closePreview('details'));
        const close = button(library ? '返回文稿库' : '关闭', () => closePreview(''), library ? 'btn-secondary' : 'btn-secondary presentation-document-preview-close');
        const downloadButton = button('下载 PPTX', async () => {
            downloadButton.disabled = true;
            feedback.textContent = '';
            try { await download(); }
            catch (error) { if (current()) feedback.textContent = showError(error); }
            finally { downloadButton.disabled = false; }
        }, 'btn-primary');
        controls.append(history, button('编辑页面', () => { closePreview('edit'); edit.click(); }), downloadButton);
        const header = node('header', library ? 'presentation-editor-head' : 'workspace-modal-header');
        if (library) {
            const titleGroup = node('div', 'presentation-editor-title-wrap');
            titleGroup.append(close, title, badge);
            header.append(titleGroup, controls);
        } else {
            const titleGroup = node('div', 'presentation-document-preview-title-group');
            titleGroup.append(title, badge);
            const divider = node('span', 'presentation-document-preview-divider');
            divider.setAttribute('aria-hidden', 'true');
            controls.append(divider, close);
            header.append(titleGroup, controls);
        }
        const body = node('div', 'workspace-modal-body presentation-document-preview-body');
        const rail = node('div', 'presentation-document-preview-rail');
        rail.setAttribute('aria-label', '页面缩略图');
        const stage = node('div', 'presentation-document-preview-stage');
        const picture = node('img', 'presentation-document-preview-page');
        picture.hidden = true;
        const message = node('p', 'presentation-document-preview-message');
        message.setAttribute('role', 'status');
        const feedback = node('p', 'presentation-document-preview-message');
        feedback.setAttribute('role', 'alert');
        const retry = button('重试预览', () => load());
        retry.hidden = true;
        stage.append(picture, message, retry, feedback);
        body.append(rail, stage);
        const pager = createPager(dialog, node, delta => select(index + delta));
        dialog.append(header, body, pager.footer);
        const url = '/api/apps/presentations/master/tasks/' + encodeURIComponent(task.id) + '/review-pages';
        const imageUrl = file => url + '/' + encodeURIComponent(file);
        let index = 0, pages = [], thumbnails = [];
        function select(target) {
            if (target < 0 || target >= pages.length) return;
            index = target;
            const page = pages[index];
            picture.alt = `第 ${page.page} 页 · ${page.title}`;
            pager.update(index, pages.length, page.title ? picture.alt : `第 ${page.page} 页`, page.page, task.result?.slideCount || pages.length);
            retry.hidden = true;
            message.textContent = '正在加载页面…';
            picture.hidden = true;
            picture.src = imageUrl(page.file);
            if (picture.complete && picture.naturalWidth) showImage();
            thumbnails.forEach((item, count) => item.setAttribute('aria-current', count === index ? 'page' : 'false'));
            thumbnails[index].scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
        function showImage() {
            picture.hidden = false;
            message.textContent = '';
        }
        picture.addEventListener('load', showImage);
        picture.addEventListener('error', () => {
            picture.hidden = true;
            message.textContent = '本页预览暂不可用。';
            retry.hidden = false;
        });
        async function load() {
            retry.hidden = true;
            message.textContent = '正在准备页面预览…';
            try {
                const result = await requestJson(url, { method: 'POST', timeoutMs: 150000 });
                if (!current()) return;
                pages = result.pages || [];
                if (!pages.length) throw new Error('此文稿暂无可预览的页面。');
                thumbnails = pages.map((page, count) => {
                    const thumb = button('', () => select(count), 'presentation-document-preview-thumbnail');
                    thumb.setAttribute('aria-label', `第 ${page.page} 页 · ${page.title}`);
                    const img = node('img');
                    img.alt = ''; img.loading = 'lazy'; img.src = imageUrl(page.file);
                    thumb.append(img, node('span', '', `第 ${page.page} 页`));
                    return thumb;
                });
                rail.replaceChildren(...thumbnails);
                select(Math.min(index, pages.length - 1));
            } catch (error) {
                if (!current()) return;
                message.textContent = showError(error);
                retry.hidden = false;
            }
        }
        if (library) dialog.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.preventDefault(); closePreview(''); }
        });
        dialog.addEventListener('click', event => { if (event.target === dialog) event.stopPropagation(); });
        dialog.addEventListener('close', () => {
            dialog.remove();
            if (dialog.returnValue === 'edit') return;
            if (dialog.returnValue === 'details') trigger.focus();
            else if (onClose) onClose();
            else trigger.focus();
        });
        if (library) {
            const wasHidden = editor?.classList.contains('hidden');
            if (editor) {
                editor.appendChild(dialog);
                editor.classList.remove('hidden');
                editor.classList.add('is-delivered-preview');
            } else library.after(dialog);
            library.classList.add('hidden');
            process?.classList.add('is-preview-background');
            dismissWorkspace = () => {
                dialog.remove();
                editor?.classList.remove('is-delivered-preview');
                if (wasHidden) editor.classList.add('hidden');
                library.classList.remove('hidden');
                process?.classList.remove('is-preview-background');
                dismissWorkspace = null;
            };
        } else { document.body.appendChild(dialog); dialog.showModal(); }
        close.focus();
        void load();
    }

    function mountFileActions(row, task, { node, requestJson, capture, showError, showDownloadError, openNative, closePreview, modalPreview = false }) {
        for (const file of task.result?.files || []) {
            const isPptx = file.format === 'pptx', delivered = isPptx && (task.status === 'completed' || task.hasPriorDelivery);
            const label = task.hasPriorDelivery ? (isPptx ? '下载原交付稿（.pptx）' : '下载原项目源包')
                : isPptx ? (task.draftFirst ? '下载初稿（.pptx）' : '下载演示文件（.pptx）') : '下载完整项目源包';
            const download = Object.assign(node('button', delivered ? 'btn-primary' : 'btn-secondary', label), { type: 'button' });
            async function downloadRendition(current) {
                const url = '/api/agents/renditions/' + encodeURIComponent(file.renditionId);
                const { token } = await requestJson(url + '/download-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
                if (!current()) return;
                const link = Object.assign(node('a'), { href: url + '/download?token=' + encodeURIComponent(token), download: file.filename });
                document.body.appendChild(link);
                link.click();
                link.remove();
            }
            download.addEventListener('click', () => {
                const context = capture();
                void downloadRendition(context.isCurrent).catch(error => showDownloadError(error, context.sequence));
            });
            row.appendChild(download);
            if (!isPptx) continue;
            const edit = Object.assign(node('button', 'btn-secondary', task.hasPriorDelivery ? '编辑原交付稿' : '编辑已生成页面'), { type: 'button' });
            edit.addEventListener('click', () => openNative(editingSource(task)));
            row.appendChild(edit);
            if (!delivered) continue;
            const preview = Object.assign(node('button', 'btn-secondary', task.hasPriorDelivery ? '预览原交付稿' : task.draftFirst ? '预览初稿' : '预览演示文稿'), { type: 'button' });
            preview.dataset.masterDocumentPreview = 'true';
            preview.addEventListener('click', () => {
                const { isCurrent } = capture();
                open(task, { node, requestJson, showError, isCurrent, edit, download: () => downloadRendition(isCurrent), trigger: preview, onClose: closePreview, modal: Boolean(modalPreview) });
            });
            row.prepend(preview);
        }
    }

    window.Pivot.exposeModule('apps.presentations.documentPreview', { openEditor, mountFileActions, createPager, dismissWorkspace: () => dismissWorkspace?.() });
})();
