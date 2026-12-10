/* 消息渲染辅助函数（拆自 render.js） */




function renderAiMessage(content, _isStreaming = false, thoughtOpenStates = [], options = {}) {
    if (!content) return '';
    // 使用全局变量传递状态给 marked 渲染器
    window.Pivot.legacy._tempThoughtCounter = options.thoughtOffset || 0;
    window.Pivot.legacy._tempThoughtStates = thoughtOpenStates;
    return renderMarkdown(content, {
        deferPivotCharts: Boolean(_isStreaming), streaming: Boolean(_isStreaming), recoverEmphasis: true,
        diagramResultFiles: Boolean(options.diagramResultFiles), fragment: options.fragment === true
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

function isStandaloneAppEnabledForHandoff(appId) {
    const menuApi = window.Pivot?.moduleApi?.('chat.inputMenu');
    if (typeof menuApi?.isStandaloneApplicationEnabled === 'function') return menuApi.isStandaloneApplicationEnabled(appId) !== false;
    return menuApi?.isChatApplicationEnabled?.(appId) !== false;
}

function isPdfAttachmentMeta(file) {
    const cleanName = String(file?.name || '').split(/[?#]/)[0];
    const cleanUrl = String(file?.url || '').split(/[?#]/)[0];
    return /\.pdf$/i.test(cleanName) || /\.pdf$/i.test(cleanUrl) || String(file?.type || '').toLowerCase() === 'application/pdf';
}

function renderMessageAttachmentTiles(attachments = []) {
    if (!Array.isArray(attachments) || attachments.length === 0) return '';
    const resolveBadge = window.Pivot?.legacy?.getAttachmentFormatBadge
        || (() => ({ text: 'FILE', type: 'other' }));

    const imageItems = [];
    const docItems = [];
    attachments.forEach(file => {
        const isImage = typeof window.Pivot.legacy.isChatImageAttachment === 'function'
            ? window.Pivot.legacy.isChatImageAttachment(file)
            : String(file.type || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif)(?:[?#].*)?$/i.test(file.url);
        if (isImage && hasAttachmentUrl(file.url)) imageItems.push(file);
        else docItems.push({ file, isImage });
    });

    const imageGroupHtml = imageItems.length ? `
        <div class="message-attachments-group message-attachments-images" data-image-count="${imageItems.length}">
            ${imageItems.map(file => {
                const displayName = window.Pivot?.moduleApi?.('chat.text')?.extractAttachmentBasename?.(file.name) || file.name;
                const safeName = escapeCodeHtml(displayName);
                const safeAttrName = escapeAttrValue(file.name);
                const safeUrl = escapeAttrValue(file.url);
                const badge = resolveBadge(displayName, 'image');
                return `
                    <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="message-image-tile is-loading" data-doc-thumb-wrap title="${safeAttrName}" data-attachment-preview data-attachment-url="${safeUrl}" data-attachment-name="${escapeAttrValue(displayName)}" data-attachment-type="image">
                        <img class="message-image-tile-img" src="${safeUrl}" alt="${safeAttrName}" loading="lazy" decoding="async" data-doc-thumb-img>
                        <span class="message-image-tile-fallback">
                            <span class="doc-format-tag doc-format-${escapeAttrValue(badge.type)}">${escapeCodeHtml(badge.text)}</span>
                            <span class="doc-name" title="${safeAttrName}">${safeName}</span>
                        </span>
                    </a>
                `;
            }).join('')}
        </div>
    ` : '';

    const docGroupHtml = docItems.length ? `
        <div class="message-attachments-group message-attachments-files" data-attachment-count="${docItems.length}">
            ${docItems.map(({ file, isImage }) => {
                const displayName = window.Pivot?.moduleApi?.('chat.text')?.extractAttachmentBasename?.(file.name) || file.name;
                const safeName = escapeCodeHtml(displayName);
                const safeAttrName = escapeAttrValue(file.name);
                const safeUrl = escapeAttrValue(file.url);
                const badge = resolveBadge(displayName, isImage ? 'image' : file.type);
                return `
                    <div class="doc-card-wrap">
                        <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="doc-card-link" title="${safeAttrName}" data-attachment-preview data-attachment-url="${safeUrl}" data-attachment-name="${escapeAttrValue(displayName)}" data-attachment-type="${escapeAttrValue(isImage ? 'image' : (file.type || ''))}">
                            <div class="doc-card">
                                <span class="doc-format-tag doc-format-${escapeAttrValue(badge.type)}">${escapeCodeHtml(badge.text)}</span>
                                <div class="doc-info"><div class="doc-name" title="${safeAttrName}">${safeName}</div></div>
                            </div>
                        </a>
                    </div>
                `;
            }).join('')}
        </div>
    ` : '';

    return `${imageGroupHtml}${docGroupHtml}`;
}

function extractAttachmentsFromMarkdown(content = '') {
    const raw = String(content || '');
    const attachments = [];
    const ATTACHMENT_LINK_RE = /(?:!\[([^\]]*)\]\(([^)]+)\)|\[(?:附件:\s*|文件:\s*)?((?:\\.|[^\]\\])+?)\]\(([^)]+)\))/g;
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
            const cleanPath = cleanUrl.split(/[?#]/)[0];
            const videoExtMatch = cleanPath.match(/\.(mp4|mkv|webm|mov|m4v|avi)$/i);
            const videoMimeMap = { mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v', avi: 'video/x-msvideo' };
            attachments.push({
                name: cleanName || (isImage ? '图片' : '附件'),
                url: cleanUrl,
                type: isImage ? 'image' : (videoExtMatch ? videoMimeMap[videoExtMatch[1].toLowerCase()] : ''),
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
    const textHtml = textContent ? `<div class="message-user-text">${renderMarkdown(textContent)}</div>` : '';
    const attachmentsHtml = renderMessageAttachmentTiles(attachments);
    return `<div class="message-user-body">${attachmentsHtml}${textHtml}</div>`;
}

function bindMessageAttachmentThumbnails(root) {
    root?.querySelectorAll?.('[data-doc-thumb-img]').forEach(img => {
        const wrap = img.closest('[data-doc-thumb-wrap]');
        if (!wrap || img.dataset.thumbBound === '1') return;
        img.dataset.thumbBound = '1';
        const markReady = () => {
            wrap.classList.remove('is-loading', 'is-error');
            wrap.classList.add('is-ready');
        };
        const markError = () => {
            wrap.classList.remove('is-loading', 'is-ready');
            wrap.classList.add('is-error');
        };
        img.addEventListener('load', markReady, { once: true });
        img.addEventListener('error', markError, { once: true });
        if (img.complete) {
            if (Number(img.naturalWidth || 0) > 0) markReady();
            else markError();
        }
    });
}

function attachMessageImageLoadPinning(root) {
    root?.querySelectorAll?.('img.message-image, img.message-image-tile-img').forEach(img => {
        img.addEventListener('load', () => {
            const container = document.getElementById('message-container');
            if (!container) return;
            const scrollApi = window.Pivot.moduleApi('chat.scroll');
            if (scrollApi?.followBottomIfPinned) {
                scrollApi.followBottomIfPinned(120);
                return;
            }
            const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
            if (distanceFromBottom < 120) window.Pivot.legacy.scrollMessagesToBottom?.();
        }, { once: true });
    });
}

function getMessageModelName(stats = {}) {
    return String(stats?.modelName || stats?.model_name || stats?.model || '').trim();
}

function formatAssistantTps(tps) {
    if (!Number.isFinite(tps) || tps <= 0) return '';
    return tps >= 0.05 ? `${tps.toFixed(1)} t/s` : '<0.1 t/s';
}

function buildAssistantStatsHtml(stats = {}) {
    const modelName = getMessageModelName(stats);
    const items = [];
    if (modelName) {
        items.push(`<span class="stat-item stat-model" title="模型：${escapeAttrValue(modelName)}">${ICONS.model}<span>${escapeCodeHtml(modelName)}</span></span>`);
    }
    if (stats && (stats.costTime !== undefined || stats.tokenCount !== undefined || stats.tps !== undefined)) {
        const safeCostTime = Number(stats.costTime);
        const safeTokens = Math.max(0, Math.round(Number(stats.tokenCount || 0)));
        const safeTps = Number(stats.tps);
        const effectiveTps = Number.isFinite(safeTps) && safeTps > 0
            ? safeTps
            : (Number.isFinite(safeCostTime) && safeCostTime > 0 && safeTokens > 0 ? safeTokens / safeCostTime : 0);
        if (Number.isFinite(safeCostTime) && safeCostTime > 0) {
            items.push(`<span class="stat-item" title="生成耗时">${safeCostTime.toFixed(1)}s</span>`);
        }
        if (safeTokens > 0) {
            items.push(`<span class="stat-item" title="输出 Token 数">${safeTokens} Tokens</span>`);
        }
        const tpsText = formatAssistantTps(effectiveTps);
        if (tpsText) {
            items.push(`<span class="stat-item" title="平均生成速度">${tpsText}</span>`);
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
        <div class="message-content"${id ? ` data-message-id="${id}"` : ''}>
            <div class="text-body">${displayHtml}</div>
            ${role === 'assistant' ? `
            <div class="${footerClass}">
                ${statsHtml}
                ${messageTimeHtml}
            </div>
            ` : ''}
            <div class="message-actions">
                <button class="action-btn" data-message-action="copy" title="复制">${ICONS.copy}</button>
                ${role === 'assistant' ? `<button type="button" class="action-btn btn-secondary" data-message-action="handoff-apps" title="带着这段内容打开应用（PPT / 思维导图 / 公文写作）"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"></rect><rect x="14" y="3" width="7" height="7" rx="1.5"></rect><rect x="3" y="14" width="7" height="7" rx="1.5"></rect><path d="M14 17.5h7M17.5 14v7"></path></svg></button>` : ''}
                ${role === 'user' && id ? `<button type="button" class="action-btn btn-secondary" data-message-action="edit" data-message-id="${id}" title="编辑并重新发送">${ICONS.edit}</button>` : ''}
                ${id ? `<button class="action-btn" data-message-action="fork" data-message-id="${id}" title="从这里分叉">${ICONS.fork}</button>` : ''}
                ${role === 'assistant' && id ? `<button class="action-btn" data-message-action="regenerate" data-message-id="${id}" title="重新回答"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><polyline points="23 20 23 14 17 14"/><path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10M23 14l-4.64 4.36A9 9 0 0 1 3.51 15"/></svg></button>` : ''}
                ${id ? `<button class="action-btn" data-message-action="delete" data-message-id="${id}" title="删除">${ICONS.delete}</button>` : ''}
                ${role === 'assistant' && Number(stats?.replyRevision) > 0 ? '<button type="button" class="btn-secondary btn-xs chat-reply-version-trigger" data-reply-versions>回答版本</button>' : ''}
                ${role === 'user' ? messageTimeHtml : ''}
            </div>
        </div>
    `);
    target.appendChild(div);
    bindMessageAttachmentThumbnails(div);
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
        const thoughtState = role === 'assistant' ? rememberThoughtStateBeforeRender(body) : null;
        if (role === 'assistant') window.Pivot.legacy.teardownPivotCharts?.(body);
        const html = role === 'assistant'
            ? renderAiMessage(displayContent, false, thoughtState?.openStates || [])
            : buildUserMessageHtml(displayContent, stats);
        PivotSafeHtml.setHtml(body, html);
        bindMessageAttachmentThumbnails(body);
        if (thoughtState) restoreThoughtStateAfterRender(body, thoughtState);
        if (!mountOptions?.disableImagePinning) attachMessageImageLoadPinning(body);
        if (role === 'assistant') window.Pivot.legacy.renderPivotCharts?.(body);
    }).catch(() => {});
    if (!deferRender) {
        if (role === 'assistant') window.Pivot.legacy.renderPivotCharts(div);
        window.Pivot.legacy.scrollMessagesToBottom?.();
    }
    const messageContent = div.querySelector('.message-content');
    if (messageContent) messageContent._rawMessageContent = displayContent;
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

    if (role === 'user' && !actions.querySelector('[data-message-action="edit"]')) {
        const editButton = document.createElement('button');
        editButton.className = 'action-btn btn-secondary';
        editButton.type = 'button';
        editButton.dataset.messageAction = 'edit';
        editButton.dataset.messageId = String(messageId);
        editButton.title = '编辑并重新发送';
        PivotSafeHtml.setHtml(editButton, ICONS.edit);
        copyButton.insertAdjacentElement('afterend', editButton);
    }

    if (!actions.querySelector('[data-message-action="fork"]')) {
        const forkButton = document.createElement('button');
        forkButton.className = 'action-btn';
        forkButton.type = 'button';
        forkButton.dataset.messageAction = 'fork';
        forkButton.dataset.messageId = String(messageId);
        forkButton.title = '从这里分叉';
        PivotSafeHtml.setHtml(forkButton, ICONS.fork);
        const anchor = actions.querySelector('[data-message-action="edit"]') || copyButton;
        anchor.insertAdjacentElement('afterend', forkButton);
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
        const metaEl = actions.querySelector('.message-meta');
        if (metaEl) actions.insertBefore(deleteButton, metaEl);
        else actions.appendChild(deleteButton);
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
        <button type="button" class="remove-preview" data-remove-attachment="${index}" aria-label="移除附件" title="移除附件">
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M4.5 4.5l7 7M11.5 4.5l-7 7"></path>
            </svg>
        </button>
    `;
    const imageIcon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"></rect><circle cx="9" cy="9" r="1.5"></circle><path d="M21 16l-5-5-4 4-2-2-5 5"></path></svg>';
    const resolveBadgeText = (file, isLocal) => {
        if (file?.status === 'uploading') return '上传中';
        if (file?.status === 'error') return '上传失败';
        if (file?.ocrOnly) return '仅文字识别';
        return isLocal ? '待上传' : '已上传';
    };
    const isAppAvailable = isStandaloneAppEnabledForHandoff;
    const isPdfFile = isPdfAttachmentMeta;
    const handoffButtons = (file, index, isImage) => {
        if (file?.status === 'uploading') return '';
        const buttons = [];
        if ((isImage || isPdfFile(file)) && isAppAvailable('ocr')) {
            buttons.push(`<button type="button" class="btn-secondary btn-xs preview-handoff-btn" data-handoff-app="ocr" data-handoff-attachment="${index}" title="带入文字识别（OCR）应用处理">文字识别</button>`);
        }
        if ((isImage || isPdfFile(file)) && isAppAvailable('pdf-tools')) {
            const pdfActionTitle = isImage ? '带入 PDF 工具转为 PDF' : '带入 PDF 工具应用处理';
            buttons.push(`<button type="button" class="btn-secondary btn-xs preview-handoff-btn" data-handoff-app="pdf-tools" data-handoff-attachment="${index}" title="${pdfActionTitle}">PDF 工具</button>`);
        }
        return buttons.length ? `<div class="preview-handoff-actions">${buttons.join('')}</div>` : '';
    };
    const retryButton = (file, index) => {
        if (file?.status !== 'error') return '';
        const errorDetail = escapeAttrValue(file.errorMessage || '重试上传');
        return `<button type="button" class="btn-secondary btn-xs preview-retry-btn" data-retry-attachment="${index}" aria-label="重试上传" title="重试上传：${errorDetail}">重试</button>`;
    };
    const renderImageCard = (file, index, previewUrl, isLocal) => {
        const name = String(file?.name || '图片');
        const hasPreviewUrl = Boolean(previewUrl);
        const fallbackTitle = hasPreviewUrl ? '正在读取图片' : (isLocal ? '图片待发送' : '图片预览不可用');
        const fallbackDetail = hasPreviewUrl ? '预览加载中' : (isLocal ? '发送时上传' : '可打开原文件');
        const stateBadge = resolveBadgeText(file, isLocal);
        return `
            <div class="preview-card image-card preview-card-local${file?.status === 'error' ? ' is-error' : ''}${file?.ocrOnly ? ' is-ocr-only' : ''}" data-image-preview-card data-preview-local="${isLocal ? 'true' : 'false'}" data-preview-state="${hasPreviewUrl ? 'loading' : 'empty'}" title="${escapeAttrValue(file?.errorMessage || name)}">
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
                    <span class="preview-state-badge${file?.ocrOnly ? ' is-ocr-only' : ''}">${stateBadge}</span>
                    ${retryButton(file, index)}
                    ${handoffButtons(file, index, true)}
                </div>
                ${removeButton(index)}
            </div>
        `;
    };
    const renderFileCard = (file, index, isLocal) => {
        const icon = `<div class="file-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>`;
        const name = String(file?.name || '附件');
        const stateBadge = resolveBadgeText(file, isLocal);
        const videoNote = window.Pivot.legacy.isChatVideoAttachment?.(file) ? '<span class="preview-state-badge">仅分析画面</span>' : '';
        return `<div class="preview-card file-card preview-card-local${file?.status === 'error' ? ' is-error' : ''}" title="${escapeAttrValue(file?.errorMessage || name)}">${icon}<div class="file-main"><div class="file-name">${escapeCodeHtml(name)}</div>${videoNote}${(isLocal || file?.status === 'error' || file?.status === 'uploading') ? `<span class="preview-state-badge">${stateBadge}</span>` : ''}${retryButton(file, index)}${handoffButtons(file, index, false)}</div>${removeButton(index)}</div>`;
    };

    const compatibleBatchItems = window.Pivot.legacy.pendingAttachments.filter(file => {
        if (!file || file.status === 'uploading') return false;
        const isImg = typeof window.Pivot.legacy.isChatImageAttachment === 'function'
            ? window.Pivot.legacy.isChatImageAttachment(file)
            : String(file.type || '').startsWith('image/');
        return isImg || isPdfFile(file);
    });
    const batchButtons = [];
    if (compatibleBatchItems.length >= 2) {
        if (isAppAvailable('ocr')) {
            batchButtons.push(`<button type="button" class="btn-secondary btn-xs preview-handoff-btn" data-handoff-batch-app="ocr">全部文字识别 (${compatibleBatchItems.length})</button>`);
        }
        if (isAppAvailable('pdf-tools')) {
            batchButtons.push(`<button type="button" class="btn-secondary btn-xs preview-handoff-btn" data-handoff-batch-app="pdf-tools">全部带入 PDF 工具 (${compatibleBatchItems.length})</button>`);
        }
    }
    const batchBarHtml = batchButtons.length
        ? `<div class="preview-batch-handoff-bar" role="region" aria-label="批量带入应用"><span class="preview-batch-handoff-label">批量处理：</span>${batchButtons.join('')}</div>`
        : '';

    PivotSafeHtml.setHtml(previewArea, batchBarHtml + window.Pivot.legacy.pendingAttachments.map((file, index) => {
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

function closeMessageHandoffPopover() {
    document.getElementById('chat-message-handoff-popover')?.remove();
}

function toggleMessageHandoffPopover(trigger) {
    const existing = document.getElementById('chat-message-handoff-popover');
    if (existing && existing._trigger === trigger) {
        existing.remove();
        return;
    }
    existing?.remove();
    const messageContent = trigger.closest('.message-content');
    const rawText = String(messageContent?._rawMessageContent || messageContent?.querySelector('.text-body')?.innerText || '').trim();
    const apps = [
        { id: 'presentations', label: '制作 PPT' },
        { id: 'mindmaps', label: '生成思维导图' },
        { id: 'official-writing', label: '公文写作' }
    ].filter(app => isStandaloneAppEnabledForHandoff(app.id));
    if (!apps.length) {
        window.Pivot.legacy.showToast?.('暂无可用的目标应用', 'warning');
        return;
    }
    const popover = document.createElement('div');
    popover.id = 'chat-message-handoff-popover';
    popover.className = 'chat-message-handoff-popover';
    popover.setAttribute('role', 'menu');
    popover._trigger = trigger;
    apps.forEach(app => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-secondary btn-xs chat-message-handoff-item';
        btn.setAttribute('role', 'menuitem');
        btn.dataset.messageHandoffApp = app.id;
        btn.textContent = app.label;
        btn.addEventListener('click', () => {
            closeMessageHandoffPopover();
            void window.Pivot.moduleApi('chat.attachments')?.handoffChatContentToApp?.(app.id, { text: rawText });
        });
        popover.appendChild(btn);
    });
    const actionsEl = trigger.closest('.message-actions') || messageContent;
    actionsEl?.appendChild(popover);
}

document.addEventListener('click', (event) => {
    if (!event.target.closest('#chat-message-handoff-popover') && !event.target.closest('[data-message-action="handoff-apps"]')) {
        closeMessageHandoffPopover();
    }
    const messageButton = event.target.closest('[data-message-action]');
    if (messageButton) {
        const action = messageButton.dataset.messageAction;
        const messageId = Number.parseInt(messageButton.dataset.messageId || '', 10);
        if (action === 'copy') window.Pivot.legacy.copyMsg(messageButton);
        if (action === 'handoff-apps') toggleMessageHandoffPopover(messageButton);
        if (action === 'edit' && Number.isSafeInteger(messageId)) window.Pivot.moduleApi('chat.messageEdit')?.startEdit?.(messageId, messageButton);
        if (action === 'fork' && Number.isSafeInteger(messageId)) window.Pivot.legacy.forkSessionFromMessage?.(messageId);
        if (action === 'regenerate' && Number.isSafeInteger(messageId)) window.Pivot.legacy.regenerateMsg(messageId, messageButton);
        if (action === 'delete' && Number.isSafeInteger(messageId)) window.Pivot.legacy.deleteMsg(messageId, messageButton);
        return;
    }

    const removeButton = event.target.closest('[data-remove-attachment]');
    if (removeButton) {
        const index = Number.parseInt(removeButton.dataset.removeAttachment || '', 10);
        if (Number.isSafeInteger(index)) window.Pivot.legacy.removeAttachment(index);
        return;
    }

    const retryButton = event.target.closest('[data-retry-attachment]');
    if (retryButton) {
        const index = Number.parseInt(retryButton.dataset.retryAttachment || '', 10);
        if (Number.isSafeInteger(index)) window.Pivot.moduleApi('chat.attachments')?.retryPendingAttachment?.(index);
        return;
    }

    const batchHandoffButton = event.target.closest('[data-handoff-batch-app]');
    if (batchHandoffButton) {
        const appId = batchHandoffButton.dataset.handoffBatchApp;
        if (appId) void window.Pivot.moduleApi('chat.attachments')?.handoffAllPendingAttachmentsToApp?.(appId);
        return;
    }

    const urlHandoffButton = event.target.closest('[data-handoff-url][data-handoff-app]');
    if (urlHandoffButton) {
        const appId = urlHandoffButton.dataset.handoffApp;
        const url = urlHandoffButton.dataset.handoffUrl;
        const name = urlHandoffButton.dataset.handoffName || '附件';
        const type = urlHandoffButton.dataset.handoffType || '';
        if (appId && url) {
            window.Pivot.moduleApi('attachmentPreview')?.closeAttachmentPreview?.();
            void window.Pivot.moduleApi('chat.attachments')?.handoffUrlAttachmentToApp?.({ url, name, type, appId });
        }
        return;
    }

    const handoffButton = event.target.closest('[data-handoff-app][data-handoff-attachment]');
    if (handoffButton) {
        const index = Number.parseInt(handoffButton.dataset.handoffAttachment || '', 10);
        const appId = handoffButton.dataset.handoffApp;
        if (Number.isSafeInteger(index) && appId) {
            void window.Pivot.moduleApi('chat.attachments')?.handoffPendingAttachmentToApp?.(index, appId);
        }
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
    const toggleThoughtBlock = (summary) => {
        const block = summary?.closest('.thought-block'); if (!block) return;
        const blocks = Array.from(root.querySelectorAll('.thought-block'));
        const index = blocks.indexOf(block);
        if (index >= 0) {
            const willBeOpen = !block.classList.contains('is-open');
            block.classList.toggle('is-open', willBeOpen);
            summary.setAttribute('aria-expanded', String(willBeOpen));
            root._thoughtOpenStates[index] = willBeOpen;
            root._thoughtScrollStates = getThoughtScrollStates(root);
        }
    };
    root.addEventListener('click', (event) => {
        const summary = event.target.closest('.thought-summary'); if (!summary) return;
        toggleThoughtBlock(summary);
    }, true);
    root.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const summary = event.target.closest?.('.thought-summary'); if (!summary) return;
        event.preventDefault();
        toggleThoughtBlock(summary);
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

// 表格快捷复制（TSV 格式，可直接粘贴到 Excel/Word）
async function copyPlainTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch (_) {}
    }
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.setAttribute('readonly', '');
    textArea.className = 'sr-only';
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
    return Boolean(success);
}

// 划词复制 KaTeX 渲染公式时提取原始 LaTeX annotation，避免粘贴出重复乱码。
if (typeof document !== 'undefined') {
    document.addEventListener('copy', (event) => {
        const selection = window.getSelection?.();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
        const container = document.getElementById('message-container');
        if (!container || !container.contains(selection.anchorNode)) return;
        const range = selection.getRangeAt(0);
        const fragment = range.cloneContents();
        const katexNodes = fragment.querySelectorAll?.('.katex');
        if (!katexNodes || katexNodes.length === 0) return;
        katexNodes.forEach(node => {
            const annotation = node.querySelector('annotation[encoding="application/x-tex"]');
            if (!annotation) return;
            const tex = String(annotation.textContent || '').trim();
            if (!tex) return;
            const isDisplay = Boolean(node.closest?.('.katex-display'));
            const replacement = document.createTextNode(isDisplay ? `$$${tex}$$` : `$${tex}$`);
            node.replaceWith(replacement);
        });
        const cleaned = (fragment.textContent || '').trim();
        if (!cleaned || !event.clipboardData) return;
        event.preventDefault();
        event.clipboardData.setData('text/plain', cleaned);
    });
}

// --- 代码块与表格复制功能实现 ---
document.addEventListener('click', async (e) => {
    const diagramDownload = e.target.closest('[data-chat-svg-download]');
    if (diagramDownload) {
        const userId = window.Pivot.legacy.currentUser?.id;
        const current = () => diagramDownload.isConnected && window.Pivot.legacy.currentUser?.id === userId;
        diagramDownload.disabled = true;
        try {
            await window.Pivot.moduleApi('chat.codeDelivery').downloadRendition({
                id: diagramDownload.dataset.chatSvgDownload, format: 'svg'
            }, '流程图.svg', current);
        } catch (error) {
            if (current()) showToast(error.message || '流程图下载失败，请稍后重试。', 'error');
        } finally {
            diagramDownload.disabled = false;
        }
        return;
    }
    const tableCopyBtn = e.target.closest('.table-copy-btn');
    if (tableCopyBtn) {
        const table = tableCopyBtn.closest('.table-wrapper')?.querySelector('table');
        if (!table) return;
        const tsv = Array.from(table.querySelectorAll('tr')).map(row => (
            Array.from(row.querySelectorAll('th, td'))
                .map(cell => String(cell.textContent || '').replace(/\s+/g, ' ').trim())
                .join('\t')
        )).join('\n');
        if (!tsv) return;
        try {
            const ok = await copyPlainTextToClipboard(tsv);
            if (!ok) throw new Error('复制表格失败');
            if (window.Pivot.legacy.showToast) showToast('表格已复制到剪贴板');
            const span = tableCopyBtn.querySelector('span') || tableCopyBtn;
            if (!tableCopyBtn.dataset.copyOriginalLabel) tableCopyBtn.dataset.copyOriginalLabel = span.textContent || '复制表格';
            if (tableCopyBtn._copyResetTimer) clearTimeout(tableCopyBtn._copyResetTimer);
            span.textContent = '已复制';
            tableCopyBtn.classList.add('copied');
            tableCopyBtn._copyResetTimer = setTimeout(() => {
                span.textContent = tableCopyBtn.dataset.copyOriginalLabel || '复制表格';
                tableCopyBtn.classList.remove('copied');
                tableCopyBtn._copyResetTimer = null;
            }, 2000);
        } catch (err) {
            console.error('复制表格失败:', err);
            if (window.Pivot.legacy.showToast) showToast('复制表格失败，请手动选择复制', 'error');
        }
        return;
    }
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

        // 按钮文字反馈（防止连续双击把“已复制”当成原始文案锁死）
        const span = btn.querySelector('span');
        if (span) {
            if (!btn.dataset.copyOriginalLabel) {
                btn.dataset.copyOriginalLabel = span.textContent || '复制';
            }
            if (btn._copyResetTimer) clearTimeout(btn._copyResetTimer);
            span.textContent = '已复制';
            btn.classList.add('copied');
            btn._copyResetTimer = setTimeout(() => {
                span.textContent = btn.dataset.copyOriginalLabel || '复制';
                btn.classList.remove('copied');
                btn._copyResetTimer = null;
            }, 2000);
        }
    } catch (err) {
        console.error('复制失败:', err);
        if (window.Pivot.legacy.showToast) showToast('复制失败，请手动选择复制', 'error');
    }
});

