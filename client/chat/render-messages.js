/* 消息渲染辅助函数（拆自 render.js） */




function inspectThoughtOnlyAssistantContent(content) {
    const raw = String(content || '');
    if (!/<(thought|think|thinking)\b[^>]*>/i.test(raw)) return null;
    const unclosed = /<(thought|think|thinking)\b[^>]*>(?![\s\S]*<\/\1>)/i.test(raw);
    const visible = raw
        .replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*$/gi, '')
        .replace(/PIVOT_(WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*?PIVOT_\1_END/gi, '')
        .replace(/PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*$/gi, '')
        .replace(/^\s*PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_(?:BEGIN|END)\s*$/gim, '')
        .trim();
    return visible ? null : { unclosed };
}

function buildThoughtOnlyNoticeHtml(info, noticeOptions = {}) {
    const code = String(noticeOptions?.code || '').trim();
    const rawReason = String(noticeOptions?.reason || '').trim();
    const retryable = noticeOptions?.retryable !== false && code !== 'CONTENT_FILTERED';
    let message = '';
    if (code === 'CONTENT_FILTERED') {
        message = '模型在思考阶段按内容策略停止生成，未输出正式回答。';
    } else if (code === 'MODEL_STREAM_INCOMPLETE') {
        message = '模型在思考阶段达到最大输出长度，尚未生成正式回答。可展开上方查看思考过程，或调低思考档位重试。';
    } else if (code === 'USER_ABORTED') {
        message = '已停止生成，尚未输出正式回答。可展开上方查看已生成的思考内容。';
    } else if (rawReason) {
        message = rawReason.includes('正式回答')
            ? rawReason
            : `${rawReason.replace(/[。！!]+$/, '')}，尚未生成正式回答。可展开上方查看思考内容，或重新生成。`;
    } else if (info?.unclosed) {
        message = '模型在思考阶段中断，尚未生成正式回答。可展开上方查看已思考内容，或重新生成。';
    } else {
        message = '模型仅输出了思考过程，尚未生成正式回答。可展开上方查看思考内容，或调低思考档位重试。';
    }
    const actionsHtml = retryable ? `
        <div class="chat-thought-only-notice-actions">
            <button type="button" class="btn-secondary btn-sm" data-thought-retry="regenerate">重新回答</button>
            <button type="button" class="btn-secondary btn-sm" data-thought-retry="lower-effort">调低思考档位重答</button>
        </div>
    ` : '';
    return `<div class="chat-thought-only-notice" role="status" data-thought-only-notice="1"><div class="chat-thought-only-notice-text">${escapeCodeHtml(message)}</div>${actionsHtml}</div>`;
}

function resolveLowerThinkingEffort(current) {
    const normalized = String(current || '').trim().toLowerCase();
    if (normalized === 'xhigh') return 'high';
    if (normalized === 'low') return 'off';
    if (normalized === 'off') return 'off';
    return 'low';
}

function renderAiMessage(content, _isStreaming = false, thoughtOpenStates = [], options = {}) {
    if (!content) return '';
    // 使用全局变量传递状态给 marked 渲染器
    window.Pivot.legacy._tempThoughtCounter = options.thoughtOffset || 0;
    window.Pivot.legacy._tempThoughtStates = thoughtOpenStates;
    const html = renderMarkdown(content, {
        deferPivotCharts: Boolean(_isStreaming), streaming: Boolean(_isStreaming), recoverEmphasis: true,
        diagramResultFiles: Boolean(options.diagramResultFiles), fragment: options.fragment === true
    });
    if (!_isStreaming && !options.fragment && options.suppressThoughtOnlyNotice !== true) {
        const thoughtOnly = inspectThoughtOnlyAssistantContent(content);
        if (thoughtOnly) return `${html}${buildThoughtOnlyNoticeHtml(thoughtOnly, options.thoughtOnlyNotice)}`;
    }
    return html;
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
    const textHtml = textContent ? `<div class="message-user-text"><div class="user-message-text-body">${renderMarkdown(textContent)}</div></div>` : '';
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
                <button type="button" class="action-btn btn-secondary" data-message-action="copy" title="复制" aria-label="复制">${ICONS.copy}</button>
                ${role === 'assistant' ? `<button type="button" class="action-btn btn-secondary" data-message-action="handoff-apps" title="带着这段内容打开应用（PPT / 思维导图 / 公文写作）" aria-label="带着这段内容打开应用">${ICONS.handoffApps}</button>` : ''}
                ${role === 'user' && id ? `<button type="button" class="action-btn btn-secondary" data-message-action="edit" data-message-id="${id}" title="编辑并重新发送" aria-label="编辑并重新发送">${ICONS.edit}</button>` : ''}
                ${id ? `<button type="button" class="action-btn btn-secondary" data-message-action="fork" data-message-id="${id}" title="从这里创建分支" aria-label="从这里创建分支">${ICONS.fork}</button>` : ''}
                ${role === 'assistant' && id ? `<button type="button" class="action-btn btn-secondary" data-message-action="regenerate" data-message-id="${id}" title="重新回答" aria-label="重新回答">${ICONS.regenerate}</button>` : ''}
                ${role === 'assistant' && Number(stats?.replyRevision) > 0 ? `<button type="button" class="action-btn btn-secondary chat-reply-version-trigger" data-reply-versions title="回答版本" aria-label="回答版本">${ICONS.replyVersions}</button>` : ''}
                ${id ? `<button type="button" class="action-btn btn-secondary" data-message-action="delete" data-message-id="${id}" title="删除" aria-label="删除">${ICONS.delete}</button>` : ''}
                ${role === 'user' ? messageTimeHtml : ''}
            </div>
        </div>
    `);
    target.appendChild(div);
    if (role === 'user') window.Pivot.moduleApi?.('chat.uxAdvanced')?.syncUserMessageCollapse?.(div);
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
        if (role === 'user') window.Pivot.moduleApi?.('chat.uxAdvanced')?.syncUserMessageCollapse?.(div);
    }).catch(() => {});
    if (!deferRender) {
        if (role === 'assistant') window.Pivot.legacy.renderPivotCharts(div);
        window.Pivot.legacy.scrollMessagesToBottom?.();
    }
    const messageContent = div.querySelector('.message-content');
    if (messageContent) messageContent._rawMessageContent = displayContent;
    if (role === 'assistant' && stats?.agentRunId && messageContent) {
        const tasks = window.Pivot.moduleApi?.('chat.tasks');
        if (typeof tasks?.attach === 'function') {
            tasks.attach(messageContent, stats.agentRunId, {
                sessionId: window.Pivot.legacy.currentSessionId || '',
                historical: true,
                deferFeed: Boolean(mountOptions?.deferHistoryTaskFeed)
            });
        } else {
            messageContent.dataset.chatAgentRunId = String(stats.agentRunId);
        }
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
    window.Pivot?.moduleApi?.('chat.presentations')?.render?.(messageContent);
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
        editButton.setAttribute('aria-label', editButton.title);
        PivotSafeHtml.setHtml(editButton, ICONS.edit);
        copyButton.insertAdjacentElement('afterend', editButton);
    }

    if (!actions.querySelector('[data-message-action="fork"]')) {
        const forkButton = document.createElement('button');
        forkButton.className = 'action-btn btn-secondary';
        forkButton.type = 'button';
        forkButton.dataset.messageAction = 'fork';
        forkButton.dataset.messageId = String(messageId);
        forkButton.title = '从这里创建分支';
        forkButton.setAttribute('aria-label', forkButton.title);
        PivotSafeHtml.setHtml(forkButton, ICONS.fork);
        const anchor = actions.querySelector('[data-message-action="edit"], [data-message-action="handoff-apps"]') || copyButton;
        anchor.insertAdjacentElement('afterend', forkButton);
    }

    if (role === 'assistant' && !messageContent.dataset.chatAgentRunId && !actions.querySelector('[data-message-action="regenerate"]')) {
        const regenerateButton = document.createElement('button');
        regenerateButton.className = 'action-btn btn-secondary';
        regenerateButton.type = 'button';
        regenerateButton.dataset.messageAction = 'regenerate';
        regenerateButton.dataset.messageId = String(messageId);
        regenerateButton.title = '重新回答';
        regenerateButton.setAttribute('aria-label', regenerateButton.title);
        PivotSafeHtml.setHtml(regenerateButton, ICONS.regenerate);
        const forkButton = actions.querySelector('[data-message-action="fork"]') || copyButton;
        forkButton.insertAdjacentElement('afterend', regenerateButton);
    }

    if (!actions.querySelector('[data-message-action="delete"]')) {
        const deleteButton = document.createElement('button');
        deleteButton.className = 'action-btn btn-secondary';
        deleteButton.type = 'button';
        deleteButton.dataset.messageAction = 'delete';
        deleteButton.dataset.messageId = String(messageId);
        deleteButton.title = '删除';
        deleteButton.setAttribute('aria-label', deleteButton.title);
        PivotSafeHtml.setHtml(deleteButton, ICONS.delete);
        // 统一让删除按钮位于末尾（用户消息在时间之前，助手消息在“更多”按钮之前）
        const anchor = actions.querySelector('.message-meta, [data-ux-adv-action="more"]');
        if (anchor) actions.insertBefore(deleteButton, anchor);
        else actions.appendChild(deleteButton);
    }
}

window.Pivot.legacy.setMessageActionId = setMessageActionId;
window.Pivot.exposeModule?.('chat.thoughtNotice', {
    inspect: inspectThoughtOnlyAssistantContent,
    resolveLowerThinkingEffort
});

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
        { id: 'presentations', label: '制作 PPT', icon: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>' },
        { id: 'mindmaps', label: '生成思维导图', icon: '<rect x="3" y="9" width="5" height="6" rx="1"/><rect x="16" y="4" width="5" height="5" rx="1"/><rect x="16" y="15" width="5" height="5" rx="1"/><path d="M8 12h4v-5.5h4M12 12v5.5h4"/>' },
        { id: 'official-writing', label: '公文写作', icon: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>' }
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
        PivotSafeHtml.setHtml(btn, `<svg class="chat-message-handoff-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${app.icon}</svg><span>${escapeCodeHtml(app.label)}</span>`);
        btn.addEventListener('click', () => {
            closeMessageHandoffPopover();
            void window.Pivot.moduleApi('chat.attachments')?.handoffChatContentToApp?.(app.id, { text: rawText });
        });
        popover.appendChild(btn);
    });
    const actionsEl = trigger.closest('.message-actions') || messageContent;
    actionsEl?.appendChild(popover);
    if (actionsEl && actionsEl.classList.contains('message-actions')) {
        const triggerRect = trigger.getBoundingClientRect();
        const actionsRect = actionsEl.getBoundingClientRect();
        popover.style.left = `${Math.max(0, Math.round(triggerRect.left - actionsRect.left))}px`;
    }
}

document.addEventListener('click', (event) => {
    if (!event.target.closest('#chat-message-handoff-popover') && !event.target.closest('[data-message-action="handoff-apps"]')) {
        closeMessageHandoffPopover();
    }
    const thoughtRetryButton = event.target.closest('[data-thought-retry]');
    if (thoughtRetryButton) {
        const mode = thoughtRetryButton.dataset.thoughtRetry;
        const msgEl = thoughtRetryButton.closest('.message.assistant');
        const messageId = Number.parseInt(msgEl?.dataset.messageId || '', 10);
        let overrideThinkingEffort = '';
        let statusHint = '正在重新生成回答…';
        if (mode === 'lower-effort') {
            const thinkingApi = window.Pivot.moduleApi?.('chat.thinkingEffort');
            const currentEffort = thinkingApi?.getSelected?.() || 'high';
            overrideThinkingEffort = resolveLowerThinkingEffort(currentEffort);
            thinkingApi?.setSelected?.(overrideThinkingEffort, { persist: true });
            const tierLabel = thinkingApi?.getLabel?.(overrideThinkingEffort)
                || ({ off: '无', low: '低', high: '高', xhigh: '极高' }[overrideThinkingEffort] || overrideThinkingEffort);
            statusHint = overrideThinkingEffort === 'off'
                ? (String(currentEffort || '').trim().toLowerCase() === 'off'
                    ? '当前已关闭思考，正在重新生成回答…'
                    : '已关闭思考，正在重新生成回答…')
                : `已将思考档位调低至「${tierLabel}」，正在重新生成回答…`;
        }
        if (Number.isSafeInteger(messageId) && messageId > 0) {
            const retryOptions = mode === 'lower-effort'
                ? { overrideThinkingEffort, statusHint }
                : { statusHint };
            window.Pivot.legacy.regenerateMsg?.(messageId, thoughtRetryButton, retryOptions);
        } else if (typeof thoughtRetryButton._retryChatRequest === 'function') {
            thoughtRetryButton.disabled = true;
            const retryOverrides = mode === 'lower-effort'
                ? { overrideThinkingEffort, statusHint }
                : { statusHint };
            void Promise.resolve().then(() => thoughtRetryButton._retryChatRequest(retryOverrides)).catch(error => {
                window.Pivot.legacy.showToast?.(error?.message || '重试失败，请稍后重试。', 'warning');
            }).finally(() => {
                if (thoughtRetryButton.isConnected) thoughtRetryButton.disabled = false;
            });
        } else {
            const fallbackRetry = msgEl?.querySelector?.('[data-chat-retry-session-id]');
            if (fallbackRetry) fallbackRetry.click();
            else window.Pivot.legacy.showToast?.('当前回复尚未保存，请重新发送提问。', 'info');
        }
        return;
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

// --- 代码块更多操作浮层与代码块/表格复制功能实现 ---
let activeCodeMoreMenu = null;

function restoreCodeMoreMenu(menu, block) {
    menu.hidden = true;
    menu.classList.remove('is-open');
    menu.style.left = '';
    menu.style.top = '';
    delete menu._codeBlock;
    if (block?.isConnected) {
        const toolbar = block.querySelector(':scope > .code-toolbar');
        if (toolbar) toolbar.after(menu);
        else block.prepend(menu);
    } else {
        menu.remove();
    }
}

function closeCodeMoreMenu({ restoreFocus = false } = {}) {
    if (!activeCodeMoreMenu) return;
    const { menu, block, trigger } = activeCodeMoreMenu;
    activeCodeMoreMenu = null;
    restoreCodeMoreMenu(menu, block);
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
}

function openCodeMoreMenu(trigger, block) {
    if (!trigger || !block) return;
    if (activeCodeMoreMenu?.trigger === trigger) {
        closeCodeMoreMenu({ restoreFocus: true });
        return;
    }
    closeCodeMoreMenu();
    const menu = block.querySelector(':scope > .code-more-menu');
    if (!menu) return;

    const isPreviewBlock = block.classList.contains('code-preview-block');
    const wrapBtn = menu.querySelector('[data-code-ux="wrap"]');
    if (wrapBtn) {
        const showWrap = !isPreviewBlock || !block.querySelector('.code-preview-source')?.classList.contains('hidden');
        wrapBtn.hidden = !showWrap;
        const wrapped = block.classList.contains('is-soft-wrap');
        wrapBtn.setAttribute('aria-pressed', String(wrapped));
        const hint = wrapBtn.querySelector('.code-more-hint');
        if (hint) hint.textContent = wrapped ? '已开启' : '';
    }
    const offlineBtn = menu.querySelector('.code-download-offline-btn');
    if (offlineBtn) {
        offlineBtn.hidden = block.dataset.codeOfflineReady !== '1';
    }

    menu._codeBlock = block;
    document.body.appendChild(menu);
    menu.hidden = false;
    menu.classList.add('is-open');

    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const left = Math.max(12, Math.min(window.innerWidth - menuRect.width - 12, triggerRect.right - menuRect.width));
    const below = triggerRect.bottom + 6;
    const fitsBelow = below + menuRect.height <= window.innerHeight - 12;
    const top = fitsBelow ? below : Math.max(12, triggerRect.top - menuRect.height - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    activeCodeMoreMenu = { menu, block, trigger };
    trigger.setAttribute('aria-expanded', 'true');
    menu.querySelector('button:not([hidden])')?.focus({ preventScroll: true });
}

function flashCopyButtonState(btn, fallbackLabel) {
    const isIconOnly = btn.classList.contains('code-icon-btn') || btn.classList.contains('table-icon-btn');
    if (btn._copyResetTimer) clearTimeout(btn._copyResetTimer);
    btn.classList.add('copied');
    if (!isIconOnly) {
        const span = btn.querySelector('span') || btn;
        if (!btn.dataset.copyOriginalLabel) btn.dataset.copyOriginalLabel = span.textContent || fallbackLabel;
        span.textContent = '已复制';
    }
    btn._copyResetTimer = setTimeout(() => {
        if (!isIconOnly) {
            const span = btn.querySelector('span') || btn;
            span.textContent = btn.dataset.copyOriginalLabel || fallbackLabel;
        }
        btn.classList.remove('copied');
        btn._copyResetTimer = null;
    }, 2000);
}

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeCodeMoreMenu) {
        event.preventDefault();
        closeCodeMoreMenu({ restoreFocus: true });
    }
});
document.addEventListener('pivot:chat-session-changing', () => closeCodeMoreMenu());
document.addEventListener('pivot:app-shown', () => closeCodeMoreMenu());
window.addEventListener('resize', () => closeCodeMoreMenu());
document.addEventListener('scroll', (event) => {
    if (activeCodeMoreMenu && event.target !== activeCodeMoreMenu.menu) closeCodeMoreMenu();
}, true);

document.addEventListener('click', async (e) => {
    const target = e.target;
    const moreBtn = target?.closest?.('[data-code-more]');
    if (moreBtn) {
        e.preventDefault();
        openCodeMoreMenu(moreBtn, moreBtn.closest('.code-block'));
        return;
    }

    const wrapItem = target?.closest?.('.code-more-menu [data-code-ux="wrap"]');
    if (wrapItem) {
        const block = wrapItem.closest('.code-block') || wrapItem.closest('.code-more-menu')?._codeBlock;
        if (block) {
            const next = !block.classList.contains('is-soft-wrap');
            block.classList.toggle('is-soft-wrap', next);
            wrapItem.setAttribute('aria-pressed', String(next));
            const hint = wrapItem.querySelector('.code-more-hint');
            if (hint) hint.textContent = next ? '已开启' : '';
        }
        closeCodeMoreMenu({ restoreFocus: true });
        return;
    }

    if (target?.closest?.('.code-more-menu [data-code-sandbox="download-offline"]')) {
        closeCodeMoreMenu();
        return;
    }

    if (activeCodeMoreMenu && !activeCodeMoreMenu.menu.contains(target)) {
        closeCodeMoreMenu();
    }

    const diagramDownload = target?.closest?.('[data-chat-svg-download]');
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
    const tableCopyBtn = target?.closest?.('.table-copy-btn');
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
            flashCopyButtonState(tableCopyBtn, '复制表格');
        } catch (err) {
            console.error('复制表格失败:', err);
            if (window.Pivot.legacy.showToast) showToast('复制表格失败，请手动选择复制', 'error');
        }
        return;
    }
    const downloadCodeButton = target?.closest?.('.code-download-btn');
    if (downloadCodeButton) {
        e.preventDefault();
        closeCodeMoreMenu();
        await window.Pivot.moduleApi('chat.codeDelivery').downloadCodeBlock(downloadCodeButton);
        return;
    }
    const saveCodeButton = target?.closest?.('.code-save-local-btn');
    if (saveCodeButton) {
        e.preventDefault();
        closeCodeMoreMenu();
        await window.Pivot.moduleApi('chat.codeDelivery').saveCodeBlockToDesktop(saveCodeButton);
        return;
    }
    const btn = target?.closest?.('.code-copy-btn');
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

        // 按钮状态反馈（纯图标切换勾选图标，兼容旧版文本按钮防连击锁死）
        flashCopyButtonState(btn, '复制');
    } catch (err) {
        console.error('复制失败:', err);
        if (window.Pivot.legacy.showToast) showToast('复制失败，请手动选择复制', 'error');
    }
});

