/* 消息渲染辅助函数（拆自 render.js） */




function renderAiMessage(content, _isStreaming = false, thoughtOpenStates = [], options = {}) {
    if (!content) return '';
    // 使用全局变量传递状态给 marked 渲染器
    window.Pivot.legacy._tempThoughtCounter = 0;
    window.Pivot.legacy._tempThoughtStates = thoughtOpenStates;
    return renderMarkdown(content, {
        deferPivotCharts: Boolean(_isStreaming), streaming: Boolean(_isStreaming), recoverEmphasis: true, diagramResultFiles: Boolean(options.diagramResultFiles)
    });
}

function hasAttachmentUrl(value = '') {
    return /^\/uploads\//.test(String(value || '').trim());
}

function normalizeAttachmentSnapshot(items = []) {
    if (!Array.isArray(items)) return [];
    return items.map(item => {
        if (!item || typeof item !== 'object') return null;
        const url = String(item.url || '').trim();
        if (!hasAttachmentUrl(url)) return null;
        const type = String(item.type || '');
        return {
            name: String(item.name || '附件'),
            url,
            type,
            markdown: String(item.markdown || '')
        };
    }).filter(Boolean);
}

function getAttachmentFormatBadge(filename = '', mimeType = '') {
    const rawName = String(filename || '').split('?')[0].split('#')[0];
    const ext = rawName.includes('.') ? rawName.split('.').pop().toLowerCase() : '';
    const mime = String(mimeType || '').toLowerCase();

    if (/^(png|jpe?g|gif|webp|bmp|avif|svg)$/.test(ext) || mime.startsWith('image/')) {
        return { text: ext ? ext.toUpperCase() : 'IMG', type: 'image' };
    }
    if (/^(docx?|dotx?)$/.test(ext) || mime.includes('word') || mime === 'application/msword') {
        return { text: ext ? ext.toUpperCase() : 'DOC', type: 'doc' };
    }
    if (/^pdf$/.test(ext) || mime === 'application/pdf') {
        return { text: 'PDF', type: 'pdf' };
    }
    if (/^(xlsx?|xls|csv|xlsm|tsv)$/.test(ext) || mime.includes('excel') || mime.includes('spreadsheet')) {
        return { text: ext ? ext.toUpperCase() : 'XLS', type: 'excel' };
    }
    if (/^(pptx?|ppt|potx?)$/.test(ext) || mime.includes('powerpoint') || mime.includes('presentation')) {
        return { text: ext ? ext.toUpperCase() : 'PPT', type: 'ppt' };
    }
    if (/^(txt|text|log|ini|conf)$/.test(ext) || mime.startsWith('text/plain')) {
        return { text: ext ? ext.toUpperCase() : 'TXT', type: 'text' };
    }
    if (/^(md|markdown)$/.test(ext)) {
        return { text: 'MD', type: 'md' };
    }
    if (/^(zip|rar|7z|tar|gz|bz2|xz)$/.test(ext) || mime.includes('zip') || mime.includes('compressed') || mime.includes('archive')) {
        return { text: ext ? ext.toUpperCase() : 'ZIP', type: 'zip' };
    }
    if (/^(js|ts|jsx|tsx|py|java|c|cpp|cs|go|rs|php|rb|swift|kt|sh|bat|cmd|sql|html?|css|json|xml|yaml|yml)$/.test(ext)) {
        return { text: ext.toUpperCase().slice(0, 4), type: 'code' };
    }
    if (ext && ext.length <= 4) {
        return { text: ext.toUpperCase(), type: 'other' };
    }
    return { text: 'FILE', type: 'other' };
}

function renderMessageAttachmentTiles(attachments = []) {
    if (!Array.isArray(attachments) || attachments.length === 0) return '';
    const resolveBadge = typeof getAttachmentFormatBadge === 'function'
        ? getAttachmentFormatBadge
        : (window.Pivot?.legacy?.getAttachmentFormatBadge || (() => ({ text: 'FILE', type: 'other' })));

    return `
        <div class="message-attachments-group message-attachments-files" data-attachment-count="${attachments.length}">
            ${attachments.map(file => {
                const safeName = escapeCodeHtml(file.name);
                const safeAttrName = escapeAttrValue(file.name);
                const safeUrl = escapeAttrValue(file.url);
                const isImage = typeof window.Pivot.legacy.isChatImageAttachment === 'function'
                    ? window.Pivot.legacy.isChatImageAttachment(file)
                    : String(file.type || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif)(?:[?#].*)?$/i.test(file.url);
                const badge = resolveBadge(file.name, isImage ? 'image' : file.type);
                return `
                    <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="doc-card-link" title="${safeAttrName}" data-attachment-preview data-attachment-url="${safeUrl}" data-attachment-name="${safeAttrName}" data-attachment-type="${escapeAttrValue(isImage ? 'image' : (file.type || ''))}">
                        <div class="doc-card">
                            <span class="doc-format-tag doc-format-${escapeAttrValue(badge.type)}">${escapeCodeHtml(badge.text)}</span>
                            <div class="doc-info"><div class="doc-name" title="${safeAttrName}">${safeName}</div></div>
                        </div>
                    </a>
                `;
            }).join('')}
        </div>
    `;
}

function extractAttachmentsFromMarkdown(content = '') {
    const raw = String(content || '');
    const attachments = [];
    const ATTACHMENT_LINK_RE = /(?:!\[([^\]]*)\]\(([^)]+)\)|\[(?:附件:\s*|文件:\s*)?([^\]]+)\]\(([^)]+)\))/g;
    let match;
    while ((match = ATTACHMENT_LINK_RE.exec(raw)) !== null) {
        const full = match[0];
        const isImg = full.startsWith('!');
        const name = isImg ? match[1] : match[3];
        const url = isImg ? match[2] : match[4];
        const cleanName = String(name || '').replace(/\\([\[\]])/g, '$1').trim();
        const cleanUrl = String(url || '').trim();
        const isDoc = /\.(docx?|pdf|xlsx?|xls|csv|pptx?|ppt|txt|log|md|markdown|zip|rar|7z|tar|gz|json|ya?ml|py|js|ts|sh|sql)$/i.test(cleanName)
            || /\.(docx?|pdf|xlsx?|xls|csv|pptx?|ppt|txt|log|md|markdown|zip|rar|7z|tar|gz|json|ya?ml|py|js|ts|sh|sql)$/i.test(cleanUrl)
            || full.includes('附件:') || full.includes('文件:');
        const isImage = isImg || String(name || '').startsWith('图片') || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(cleanName) || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(cleanUrl);
        if (cleanUrl && (isDoc || isImage)) {
            attachments.push({
                name: cleanName || (isImage ? '图片' : '附件'),
                url: cleanUrl,
                type: isImage ? 'image' : '',
                markdown: full
            });
        }
    }
    return attachments;
}

function stripSnapshotAttachmentMarkdown(content, attachments = []) {
    let output = String(content || '');
    for (const attachment of attachments) {
        if (attachment.markdown) {
            output = output.replace(attachment.markdown, '');
        }
        if (attachment.url) {
            const escapedUrl = String(attachment.url).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const pattern = new RegExp(`(?:\\[[^\\]]*\\]|!\\[[^\\]]*\\])\\(${escapedUrl}\\)`, 'g');
            output = output.replace(pattern, '');
        }
    }
    output = output.replace(/\*?本审计包由\s*Pivot\s*自动化控制面于[^*]*?受控于平台访问审计。\*?/g, '');
    return output.replace(/\n{3,}/g, '\n\n').trim();
}

function buildUserMessageHtml(content, stats = null) {
    let attachments = normalizeAttachmentSnapshot(stats?.attachments || stats?.pendingAttachments || []);
    const userContent = getDisplayContent('user', content);

    const extracted = extractAttachmentsFromMarkdown(userContent);
    if (extracted.length > 0) {
        if (attachments.length === 0) {
            attachments = extracted;
        } else {
            const knownUrls = new Set(attachments.map(a => a.url));
            for (const item of extracted) {
                if (!knownUrls.has(item.url)) {
                    attachments.push(item);
                    knownUrls.add(item.url);
                }
            }
        }
    }

    if (attachments.length === 0) return renderMarkdown(content);

    const textContent = stripSnapshotAttachmentMarkdown(userContent, attachments);
    const textHtml = textContent ? renderMarkdown(textContent) : '';
    const attachmentsHtml = renderMessageAttachmentTiles(attachments);
    return `<div class="message-user-body">${attachmentsHtml}${textHtml}</div>`;
}

function attachMessageImageLoadPinning(root) {
    root?.querySelectorAll?.('img.message-image').forEach(img => {
        img.addEventListener('load', () => window.Pivot.legacy.scrollMessagesToBottom?.(), { once: true });
    });
}

function getMessageModelName(stats = {}) {
    return String(stats?.modelName || stats?.model_name || stats?.model || '').trim();
}

function buildAssistantStatsHtml(stats = {}) {
    const modelName = getMessageModelName(stats);
    const items = [];
    if (modelName) {
        items.push(`<span class="stat-item stat-model" title="模型：${escapeAttrValue(modelName)}">${ICONS.model}<span>${escapeCodeHtml(modelName)}</span></span>`);
    }
    if (stats && stats.costTime !== undefined) {
        items.push(`<span class="stat-item">${ICONS.time}${Number(stats.costTime).toFixed(1)}s</span>`);
        if (stats.agentRunId) {
            items.push('<span class="stat-item">连续任务</span>');
        } else {
            items.push(`<span class="stat-item">${ICONS.token}${stats.tokenCount || 0} Tokens</span>`);
            items.push(`<span class="stat-item">${ICONS.speed}${Number(stats.tps).toFixed(1)} t/s</span>`);
        }
    }
    if (!items.length) return '';
    return `<div class="message-stats"${modelName ? ` data-model-name="${escapeAttrValue(modelName)}"` : ''}>${items.join('')}</div>`;
}

function appendMessage(role, content, id = null, stats = null, mountOptions = null) {
    // mountOptions 允许调用方批量追加（例如会话切换）：提供
    // 目标容器或 fragment，并延后每条消息的图表渲染和滚动。
    const target = mountOptions?.target || document.getElementById('message-container');
    const deferRender = Boolean(mountOptions?.deferRender);
    const div = document.createElement('div');
    div.className = `message ${role}`;
    if (id) div.dataset.messageId = String(id);
    const displayContent = getDisplayContent(role, content);
    div._rawMessageContent = displayContent;
    const displayHtml = role === 'assistant' ? renderAiMessage(displayContent, false) : buildUserMessageHtml(displayContent, stats);
    const createdAt = stats?.createdAt || stats?.created_at || stats?.created_at_text;
    const messageTime = window.Pivot.legacy.formatChatDateTime(createdAt);
    const messageTimeTitle = window.Pivot.legacy.formatChatDateTime(createdAt);
    const messageTimeHtml = messageTime ? `<span class="message-meta" title="${escapeAttrValue(messageTimeTitle)}">${escapeCodeHtml(messageTime)}</span>` : '';
    const statsHtml = role === 'assistant' ? buildAssistantStatsHtml(stats || {}) : '';
    const footerClass = [
        'message-footer',
        (!messageTimeHtml && !statsHtml) ? 'hidden' : '',
        (messageTimeHtml && !statsHtml) ? 'hover-time-only' : ''
    ].filter(Boolean).join(' ');

    PivotSafeHtml.setHtml(div, `
        <div class="avatar">${role === 'user' ? ICONS.user : ICONS.ai}</div>
        <div class="message-content"${id ? ` data-message-id="${id}"` : ''}>
            <div class="text-body">${displayHtml}</div>
            ${role === 'assistant' ? `
            <div class="${footerClass}">
                ${statsHtml}
                ${messageTimeHtml}
            </div>
            ` : ''}
            <div class="message-actions">
                ${role === 'user' ? messageTimeHtml : ''}
                <button class="action-btn" data-message-action="copy" title="复制">${ICONS.copy}</button>
                ${id ? `<button class="action-btn" data-message-action="fork" data-message-id="${id}" title="从这里分叉">${ICONS.fork}</button>` : ''}
                ${role === 'assistant' && id ? `<button class="action-btn" data-message-action="regenerate" data-message-id="${id}" title="重新回答"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><polyline points="23 20 23 14 17 14"/><path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10M23 14l-4.64 4.36A9 9 0 0 1 3.51 15"/></svg></button>` : ''}
                ${id ? `<button class="action-btn" data-message-action="delete" data-message-id="${id}" title="删除">${ICONS.delete}</button>` : ''}
            </div>
        </div>
    `);
    target.appendChild(div);
    if (!mountOptions?.disableImagePinning) attachMessageImageLoadPinning(div);
    if (role === 'assistant') bindThoughtStateTracking(div.querySelector('.text-body'));
    if (role === 'assistant' && stats?.routeMetadata) {
        window.Pivot.legacy.renderAssistantRouteMetadata?.(div.querySelector('.message-content'), stats.routeMetadata);
    }
    // 首次出现代码或公式时按需加载 vendor；加载后只重绘当前消息，避免全页刷新。
    const optionalVendorLoad = typeof window.Pivot.moduleApi?.('chat.markdownVendors')?.ensureOptionalMarkdownVendors === 'function'
        ? window.Pivot.moduleApi('chat.markdownVendors').ensureOptionalMarkdownVendors(displayContent)
        : Promise.resolve(false);
    optionalVendorLoad.then(loaded => {
        if (!loaded || !div.isConnected) return;
        if (div.querySelector('[data-chat-task-access="denied"]')) return;
        const body = div.querySelector('.text-body');
        if (!body) return;
        const html = role === 'assistant' ? renderAiMessage(displayContent, false) : buildUserMessageHtml(displayContent, stats);
        PivotSafeHtml.setHtml(body, html);
        attachMessageImageLoadPinning(body);
        if (role === 'assistant') window.Pivot.legacy.renderPivotCharts?.(body);
    }).catch(() => {});
    if (!deferRender) {
        if (role === 'assistant') window.Pivot.legacy.renderPivotCharts(div);
        window.Pivot.legacy.scrollMessagesToBottom?.();
    }
    const messageContent = div.querySelector('.message-content');
    if (messageContent) messageContent._rawMessageContent = displayContent;
    if (role === 'assistant' && stats?.agentRunId) {
        messageContent.dataset.chatAgentRunId = String(stats.agentRunId);
        messageContent.querySelector('[data-message-action="regenerate"]')?.remove();
        window.Pivot.moduleApi('chat.tasks').attachHistorical?.(messageContent, stats.agentRunId);
    }
    return messageContent;
}

function setMessageModelName(messageContent, modelName) {
    const name = String(modelName || '').trim();
    if (!messageContent || !name) return;
    let statsEl = messageContent.querySelector('.message-stats');
    if (!statsEl) {
        const footerEl = messageContent.querySelector('.message-footer');
        if (!footerEl) return;
        footerEl.classList.remove('hidden');
        footerEl.classList.remove('hover-time-only');
        statsEl = document.createElement('div');
        statsEl.className = 'message-stats';
        footerEl.insertBefore(statsEl, footerEl.querySelector('.message-meta'));
    }
    statsEl.dataset.modelName = name;
    if (statsEl.querySelector('.stat-model')) return;
    const modelItem = document.createElement('span');
    modelItem.className = 'stat-item stat-model';
    modelItem.title = `模型：${name}`;
    PivotSafeHtml.setHtml(modelItem, `${ICONS.model}<span>${escapeCodeHtml(name)}</span>`);
    statsEl.insertAdjacentElement('afterbegin', modelItem);
}

function setMessageActionId(messageContent, id) {
    const messageId = Number.parseInt(id, 10);
    if (!messageContent || !Number.isSafeInteger(messageId)) return;

    const message = messageContent.closest('.message');
    const role = message?.classList.contains('assistant') ? 'assistant' : 'user';
    const actions = messageContent.querySelector('.message-actions');
    const copyButton = actions?.querySelector('[data-message-action="copy"]');
    if (!actions || !copyButton) return;

    message.dataset.messageId = String(messageId);
    messageContent.dataset.messageId = String(messageId);
    actions.querySelectorAll('[data-message-id]').forEach(button => {
        button.dataset.messageId = String(messageId);
    });

    if (!actions.querySelector('[data-message-action="fork"]')) {
        const forkButton = document.createElement('button');
        forkButton.className = 'action-btn';
        forkButton.type = 'button';
        forkButton.dataset.messageAction = 'fork';
        forkButton.dataset.messageId = String(messageId);
        forkButton.title = '从这里分叉';
        PivotSafeHtml.setHtml(forkButton, ICONS.fork);
        copyButton.insertAdjacentElement('afterend', forkButton);
    }

    if (role === 'assistant' && !messageContent.dataset.chatAgentRunId && !actions.querySelector('[data-message-action="regenerate"]')) {
        const regenerateButton = document.createElement('button');
        regenerateButton.className = 'action-btn';
        regenerateButton.type = 'button';
        regenerateButton.dataset.messageAction = 'regenerate';
        regenerateButton.dataset.messageId = String(messageId);
        regenerateButton.title = '重新回答';
        PivotSafeHtml.setHtml(regenerateButton, '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><polyline points="23 20 23 14 17 14"/><path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10M23 14l-4.64 4.36A9 9 0 0 1 3.51 15"/></svg>');
        const forkButton = actions.querySelector('[data-message-action="fork"]') || copyButton;
        forkButton.insertAdjacentElement('afterend', regenerateButton);
    }

    if (!actions.querySelector('[data-message-action="delete"]')) {
        const deleteButton = document.createElement('button');
        deleteButton.className = 'action-btn';
        deleteButton.type = 'button';
        deleteButton.dataset.messageAction = 'delete';
        deleteButton.dataset.messageId = String(messageId);
        deleteButton.title = '删除';
        PivotSafeHtml.setHtml(deleteButton, ICONS.delete);
        actions.appendChild(deleteButton);
    }
}

window.Pivot.legacy.setMessageActionId = setMessageActionId;

/* Legacy attachment renderer kept as a compatibility reference. The modern renderer below is canonical.
function renderAttachmentPreviews() {
    if (typeof renderAttachmentPreviewsModern === 'function') return renderAttachmentPreviewsModern();
    const previewArea = document.getElementById('attachment-preview');
    if (pendingAttachments.length === 0) {
        previewArea.classList.add('hidden');
        PivotSafeHtml.setHtml(previewArea, '');
        previewArea.title = '';
        previewArea.removeAttribute('aria-label');
        return;
    }
    const maxAttachments = typeof window.getMaxPendingAttachments === 'function'
        ? window.getMaxPendingAttachments()
        : (window.MAX_PENDING_ATTACHMENTS || 5);
    if (pendingAttachments.length > maxAttachments) pendingAttachments.splice(maxAttachments);
    if (typeof window.syncPendingAttachmentsGlobal === 'function') window.syncPendingAttachmentsGlobal();
    previewArea.classList.remove('hidden');
    const hasImage = pendingAttachments.some(file => typeof window.isChatImageAttachment === 'function' ? window.isChatImageAttachment(file) : String(file.type || '').startsWith('image/'));
    const imageCount = pendingAttachments.filter(file => typeof window.isChatImageAttachment === 'function' ? window.isChatImageAttachment(file) : String(file.type || '').startsWith('image/')).length;
    const fileCount = Math.max(0, pendingAttachments.length - imageCount);
    const summaryItems = [
        `附件 ${pendingAttachments.length}`,
        `图片 ${imageCount}`,
        `文件 ${fileCount}`
    ];
    if (hasImage) summaryItems.push('图片解析数量受模型上限限制');
    previewArea.title = summaryItems.join(' · ');
    previewArea.setAttribute('aria-label', previewArea.title);
    const removeButton = index => `
        <button type="button" class="remove-preview" data-remove-attachment="${index}" aria-label="移除附件" title="移除附件">
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M4.5 4.5l7 7M11.5 4.5l-7 7"></path>
            </svg>
        </button>
    `;
    PivotSafeHtml.setHtml(previewArea, pendingAttachments.map((file, index) => {
        const isImage = typeof window.isChatImageAttachment === 'function' ? window.isChatImageAttachment(file) : String(file.type || '').startsWith('image/');
        const isLocal = file?.kind === 'local' || file?.status === 'local';
        const previewUrl = isLocal ? String(file.previewUrl || '') : String(file.url || '');
        const icon = isImage
            ? `<div class="file-icon file-icon-image"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="3"></rect><circle cx="9" cy="9" r="1.5"></circle><path d="M21 16l-5-5-4 4-2-2-5 5"></path></svg></div>`
            : `<div class="file-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>`;
        const badge = isLocal ? '<span class="preview-state-badge">待上传</span>' : '';
        if (isImage && previewUrl) {
            return `<div class="preview-card preview-card-local"><img src="${escapeAttrValue(previewUrl)}" alt="${escapeAttrValue(file.name)}">${badge}${removeButton(index)}</div>`;
        }
        return `<div class="preview-card file-card preview-card-local">${icon}<div class="file-main"><div class="file-name">${escapeCodeHtml(file.name)}</div>${badge}</div>${removeButton(index)}</div>`;
    }).join(''));
}

*/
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
    if (window.Pivot.legacy.pendingAttachments.length > maxAttachments) window.Pivot.legacy.pendingAttachments.splice(maxAttachments);
    if (typeof window.Pivot.legacy.syncPendingAttachmentsGlobal === 'function') window.Pivot.legacy.syncPendingAttachmentsGlobal();
    previewArea.classList.remove('hidden');
    const imageCount = window.Pivot.legacy.pendingAttachments.filter(file => typeof window.Pivot.legacy.isChatImageAttachment === 'function'
        ? window.Pivot.legacy.isChatImageAttachment(file)
        : String(file.type || '').startsWith('image/')).length;
    const fileCount = Math.max(0, window.Pivot.legacy.pendingAttachments.length - imageCount);
    previewArea.title = [`附件 ${window.Pivot.legacy.pendingAttachments.length}`, `图片 ${imageCount}`, `文件 ${fileCount}`].join(' · ');
    previewArea.setAttribute('aria-label', previewArea.title);

    const removeButton = index => `
        <button type="button" class="remove-preview" data-remove-attachment="${index}" aria-label="移除附件" title="移除附件">
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M4.5 4.5l7 7M11.5 4.5l-7 7"></path>
            </svg>
        </button>
    `;
    const imageIcon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"></rect><circle cx="9" cy="9" r="1.5"></circle><path d="M21 16l-5-5-4 4-2-2-5 5"></path></svg>';
    const renderImageCard = (file, index, previewUrl, isLocal) => {
        const name = String(file?.name || '图片');
        const hasPreviewUrl = Boolean(previewUrl);
        const fallbackTitle = hasPreviewUrl ? '正在读取图片' : (isLocal ? '图片待发送' : '图片预览不可用');
        const fallbackDetail = hasPreviewUrl ? '预览加载中' : (isLocal ? '发送时上传' : '可打开原文件');
        return `
            <div class="preview-card image-card preview-card-local" data-image-preview-card data-preview-local="${isLocal ? 'true' : 'false'}" data-preview-state="${hasPreviewUrl ? 'loading' : 'empty'}" title="${escapeAttrValue(name)}">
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
                <div class="file-main">
                    <div class="file-name">${escapeCodeHtml(name)}</div>
                    <span class="preview-state-badge">${isLocal ? '待上传' : '已上传'}</span>
                </div>
                ${removeButton(index)}
            </div>
        `;
    };
    const renderFileCard = (file, index, isLocal) => {
        const icon = `<div class="file-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>`;
        const name = String(file?.name || '附件');
        return `<div class="preview-card file-card preview-card-local">${icon}<div class="file-main"><div class="file-name">${escapeCodeHtml(name)}</div>${isLocal ? '<span class="preview-state-badge">待上传</span>' : ''}</div>${removeButton(index)}</div>`;
    };

    PivotSafeHtml.setHtml(previewArea, window.Pivot.legacy.pendingAttachments.map((file, index) => {
        const isImage = typeof window.Pivot.legacy.isChatImageAttachment === 'function'
            ? window.Pivot.legacy.isChatImageAttachment(file)
            : String(file.type || '').startsWith('image/');
        const isLocal = file?.kind === 'local' || file?.status === 'local';
        const previewUrl = isLocal ? String(file.previewUrl || '') : String(file.url || '');
        return isImage ? renderImageCard(file, index, previewUrl, isLocal) : renderFileCard(file, index, isLocal);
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

document.addEventListener('click', (event) => {
    const messageButton = event.target.closest('[data-message-action]');
    if (messageButton) {
        const action = messageButton.dataset.messageAction;
        const messageId = Number.parseInt(messageButton.dataset.messageId || '', 10);
        if (action === 'copy') window.Pivot.legacy.copyMsg(messageButton);
        if (action === 'fork' && Number.isSafeInteger(messageId)) window.Pivot.legacy.forkSessionFromMessage?.(messageId);
        if (action === 'regenerate' && Number.isSafeInteger(messageId)) window.Pivot.legacy.regenerateMsg(messageId);
        if (action === 'delete' && Number.isSafeInteger(messageId)) window.Pivot.legacy.deleteMsg(messageId, messageButton);
        return;
    }

    const removeButton = event.target.closest('[data-remove-attachment]');
    if (removeButton) {
        const index = Number.parseInt(removeButton.dataset.removeAttachment || '', 10);
        if (Number.isSafeInteger(index)) window.Pivot.legacy.removeAttachment(index);
    }
});

// --- 思考块状态深度追踪 ---
function getThoughtOpenStates(root) {
    if (!root) return [];
    return Array.from(root.querySelectorAll('.thought-block')).map(block => block.classList.contains('is-open'));
}
function getThoughtScrollStates(root) {
    if (!root) return [];
    return Array.from(root.querySelectorAll('.thought-content-inner')).map(wrapper => ({
        top: wrapper.scrollTop,
        nearBottom: wrapper.scrollHeight - wrapper.scrollTop - wrapper.clientHeight < 24
    }));
}
function restoreThoughtScrollStates(root, states = []) {
    if (!root || !states.length) return;
    const wrappers = Array.from(root.querySelectorAll('.thought-content-inner'));
    wrappers.forEach((wrapper, index) => {
        const state = states[index]; if (!state) return;
        wrapper.scrollTop = state.nearBottom ? wrapper.scrollHeight : state.top;
    });
}
function bindThoughtStateTracking(root) {
    if (!root || root.dataset.thoughtTrackingBound === '1') return;
    root.dataset.thoughtTrackingBound = '1'; root._thoughtOpenStates = []; root._thoughtScrollStates = [];
    root.addEventListener('click', (event) => {
        const summary = event.target.closest('.thought-summary'); if (!summary) return;
        const block = summary.closest('.thought-block'); if (!block) return;
        const blocks = Array.from(root.querySelectorAll('.thought-block'));
        const index = blocks.indexOf(block);
        if (index >= 0) {
            const willBeOpen = !block.classList.contains('is-open');
            block.classList.toggle('is-open', willBeOpen);
            root._thoughtOpenStates[index] = willBeOpen;
            root._thoughtScrollStates = getThoughtScrollStates(root);
        }
    }, true);
    root.addEventListener('scroll', (event) => {
        if (!event.target.closest?.('.thought-content-inner')) return;
        root._thoughtScrollStates = getThoughtScrollStates(root);
    }, true);
}
function rememberThoughtStateBeforeRender(root) {
    if (!root) return { openStates: [], scrollStates: [] };
    const openStates = getThoughtOpenStates(root);
    const scrollStates = getThoughtScrollStates(root);
    root._thoughtOpenStates = openStates; root._thoughtScrollStates = scrollStates;
    return { openStates, scrollStates };
}
function restoreThoughtStateAfterRender(root, state) {
    if (!root || !state) return;
    root._thoughtOpenStates = state.openStates || [];
    root._thoughtScrollStates = state.scrollStates || [];
    restoreThoughtScrollStates(root, root._thoughtScrollStates);
}

// --- 代码块复制功能实现 ---
document.addEventListener('click', async (e) => {
    const downloadCodeButton = e.target.closest('.code-download-btn');
    if (downloadCodeButton) {
        e.preventDefault();
        await window.Pivot.moduleApi('chat.codeDelivery').downloadCodeBlock(downloadCodeButton);
        return;
    }
    const saveCodeButton = e.target.closest('.code-save-local-btn');
    if (saveCodeButton) {
        e.preventDefault();
        await window.Pivot.moduleApi('chat.codeDelivery').saveCodeBlockToDesktop(saveCodeButton);
        return;
    }
    const btn = e.target.closest('.code-copy-btn');
    if (!btn) return;

    const codeBlock = btn.closest('.code-block');
    const code = codeBlock ? codeBlock.querySelector('code')?.textContent : '';
    if (!code) return;

    try {
        let copied = false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(code);
                copied = true;
            } catch (_) {}
        }
        if (!copied) {
            // 回退方案：使用隐藏 textarea 降级复制
            const textArea = document.createElement("textarea");
            textArea.value = code;
            textArea.setAttribute('readonly', '');
            textArea.style.position = "fixed";
            textArea.style.left = "-9999px";
            textArea.style.top = "0";
            textArea.style.opacity = "0";
            textArea.style.pointerEvents = "none";
            const selection = document.getSelection();
            const originalRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
            document.body.appendChild(textArea);
            textArea.focus();
            textArea.select();
            textArea.setSelectionRange(0, textArea.value.length);
            const success = document.execCommand('copy');
            document.body.removeChild(textArea);
            if (originalRange && selection) {
                selection.removeAllRanges();
                selection.addRange(originalRange);
            }
            if (!success) throw new Error('执行命令复制失败');
        }

        if (window.Pivot.legacy.showToast) showToast('代码已复制到剪贴板');

        // 按钮文字反馈
        const span = btn.querySelector('span');
        if (span) {
            const oldText = span.innerText;
            span.innerText = '已复制';
            btn.classList.add('copied');
            setTimeout(() => {
                span.innerText = oldText;
                btn.classList.remove('copied');
            }, 2000);
        }
    } catch (err) {
        console.error('复制失败:', err);
        if (window.Pivot.legacy.showToast) showToast('复制失败，请手动选择复制', 'error');
    }
});

