// 由聊天附件上传、重试和移除流程共同调用。
/* exported renderAttachmentPreviews -- 供聊天附件流程使用 */

function renderAttachmentPreviews() {
    const previewArea = document.getElementById('attachment-preview');
    if (!previewArea) return;
    if (window.Pivot.legacy.pendingAttachments.length === 0) {
        previewArea.classList.add('hidden');
        PivotSafeHtml.setHtml(previewArea, '');
        previewArea.title = '';
        previewArea.removeAttribute('aria-label');
        return;
    }

    const maxAttachments = typeof window.Pivot.legacy.getMaxPendingAttachments === 'function'
        ? window.Pivot.legacy.getMaxPendingAttachments()
        : (window.Pivot.legacy.MAX_PENDING_ATTACHMENTS || 5);
    if (window.Pivot.legacy.pendingAttachments.length > maxAttachments) {
        const overflowed = window.Pivot.legacy.pendingAttachments.splice(maxAttachments);
        overflowed.forEach(item => {
            const url = String(item?.previewUrl || '');
            if (url.startsWith('blob:') && typeof URL?.revokeObjectURL === 'function') {
                try { URL.revokeObjectURL(url); } catch (_) {}
            }
        });
    }
    if (typeof window.Pivot.legacy.syncPendingAttachmentsGlobal === 'function') window.Pivot.legacy.syncPendingAttachmentsGlobal();
    previewArea.classList.remove('hidden');
    const imageCount = window.Pivot.legacy.pendingAttachments.filter(file => typeof window.Pivot.legacy.isChatImageAttachment === 'function'
        ? window.Pivot.legacy.isChatImageAttachment(file)
        : String(file.type || '').startsWith('image/')).length;
    const fileCount = Math.max(0, window.Pivot.legacy.pendingAttachments.length - imageCount);
    previewArea.title = [`附件 ${window.Pivot.legacy.pendingAttachments.length}`, `图片 ${imageCount}`, `文件 ${fileCount}`].join(' · ');
    previewArea.setAttribute('aria-label', previewArea.title);

    const removeButton = index => `
        <button type="button" class="btn-secondary remove-preview" data-remove-attachment="${index}" aria-label="移除附件" title="移除附件">
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M4.5 4.5l7 7M11.5 4.5l-7 7"></path>
            </svg>
        </button>
    `;
    const imageIcon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"></rect><circle cx="9" cy="9" r="1.5"></circle><path d="M21 16l-5-5-4 4-2-2-5 5"></path></svg>';
    const retryButton = (file, index) => {
        if (file?.status !== 'error') return '';
        return `<button type="button" class="btn-secondary btn-xs preview-retry-btn" data-retry-attachment="${index}" title="重新发送当前提问和附件">重新发送</button>`;
    };
    const renderImageCard = (file, index, previewUrl, isLocal) => {
        const name = String(file?.name || '图片');
        const hasPreviewUrl = Boolean(previewUrl);
        const fallbackTitle = hasPreviewUrl ? '正在读取图片' : (isLocal ? '图片待发送' : '图片预览不可用');
        const fallbackDetail = hasPreviewUrl ? '预览加载中' : (isLocal ? '发送时上传' : '可打开原文件');
        const failed = file.status === 'error';
        const progress = file.status === 'uploading'
            ? `<div class="upload-progress-ring" data-image-upload="${index}" role="progressbar" aria-label="正在上传图片" aria-valuenow="0"><span>0%</span></div>`
            : '';
        return `
            <div class="preview-card image-card preview-card-local${failed ? ' is-error' : ''}" data-image-preview-card data-preview-local="${isLocal ? 'true' : 'false'}" data-preview-state="${hasPreviewUrl ? 'loading' : 'empty'}" role="group" tabindex="-1" aria-label="图片附件：${escapeAttrValue(name)}" title="${escapeAttrValue(file.errorMessage)}">
                <div class="preview-image-frame${hasPreviewUrl ? ' is-loading' : ' is-empty'}" data-preview-image-frame>
                    ${hasPreviewUrl ? `<img class="preview-image" data-preview-image data-preview-src="${escapeAttrValue(previewUrl)}" alt="" decoding="async">` : ''}
                    <div class="preview-image-fallback" data-preview-fallback aria-live="polite">
                        <span class="preview-image-fallback-icon">${imageIcon}</span>
                        <span class="preview-image-fallback-copy">
                            <strong data-preview-fallback-title>${fallbackTitle}</strong>
                            <small data-preview-fallback-detail>${fallbackDetail}</small>
                        </span>
                    </div>
                </div>
                ${progress}
                ${failed ? `<div class="preview-image-error"><span role="alert">上传失败</span>${retryButton(file, index)}</div>` : ''}
                ${removeButton(index)}
            </div>
        `;
    };
    const resolveBadge = window.Pivot?.legacy?.getAttachmentFormatBadge
        || (() => ({ text: 'FILE', type: 'other' }));
    const renderFileCard = (file, index) => {
        const name = String(file?.name || '附件');
        const badge = resolveBadge(name, file?.type);
        const icon = `<span class="doc-format-tag doc-format-${escapeAttrValue(badge.type)}" aria-hidden="true">${escapeCodeHtml(badge.text)}</span>`;
        const stateBadge = file.status === 'uploading' ? '上传中' : file.status === 'error' ? '上传失败' : '';
        const videoNote = window.Pivot.legacy.isChatVideoAttachment?.(file) ? '<span class="preview-state-badge">仅分析画面</span>' : '';
        return `<div class="preview-card file-card preview-card-local${file.status === 'error' ? ' is-error' : ''}" role="group" tabindex="-1" aria-label="文件附件：${escapeAttrValue(name)}" title="${escapeAttrValue(file.errorMessage || name)}">
            ${icon}<div class="file-main">
                <div class="file-name">${escapeCodeHtml(name)}</div>
                ${videoNote}
                ${stateBadge ? `<span class="preview-state-badge" role="status">${stateBadge}</span>` : ''}
                ${retryButton(file, index)}
            </div>${removeButton(index)}
        </div>`;
    };

    PivotSafeHtml.setHtml(previewArea, window.Pivot.legacy.pendingAttachments.map((file, index) => {
        const isImage = typeof window.Pivot.legacy.isChatImageAttachment === 'function'
            ? window.Pivot.legacy.isChatImageAttachment(file)
            : String(file.type || '').startsWith('image/');
        const isLocal = file?.kind === 'local' || file?.status === 'local';
        const previewUrl = isLocal ? String(file.previewUrl || '') : String(file.url || '');
        return isImage ? renderImageCard(file, index, previewUrl, isLocal) : renderFileCard(file, index);
    }).join(''));

    previewArea.querySelectorAll('[data-preview-image]').forEach(image => {
        const frame = image.closest('[data-preview-image-frame]');
        const card = image.closest('[data-image-preview-card]');
        const fallbackTitle = frame?.querySelector('[data-preview-fallback-title]');
        const fallbackDetail = frame?.querySelector('[data-preview-fallback-detail]');
        const setReady = () => {
            if (!frame || !card) return;
            frame.classList.remove('is-loading', 'is-error');
            frame.classList.add('is-ready');
            card.dataset.previewState = 'ready';
        };
        const setError = () => {
            if (!frame || !card) return;
            frame.classList.remove('is-loading', 'is-ready');
            frame.classList.add('is-error');
            card.dataset.previewState = 'error';
            const isLocal = card.dataset.previewLocal === 'true';
            if (fallbackTitle) fallbackTitle.textContent = isLocal ? '图片已添加' : '图片预览不可用';
            if (fallbackDetail) fallbackDetail.textContent = isLocal ? '预览不可用，发送时上传' : '可打开原文件';
        };
        image.addEventListener('load', setReady, { once: true });
        image.addEventListener('error', setError, { once: true });
        const previewSrc = image.dataset.previewSrc || '';
        if (previewSrc) image.src = previewSrc;
        if (image.complete) {
            if (Number(image.naturalWidth || 0) > 0) setReady();
            else setError();
        }
    });
}
