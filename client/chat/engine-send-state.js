// 固定发送设置并按原请求标识恢复发送。
(function () {
    'use strict';
    let inputRevision = 0;
    document.getElementById('user-input')?.addEventListener('input', () => { inputRevision += 1; });

    const newRequestId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    function capture({ rawText, includeComposer = true, routeOverrides, overrideModelId, overrideThinkingEffort } = {}) {
        const inputValue = String(rawText ?? document.getElementById('user-input')?.value ?? '');
        const text = inputValue.trim();
        const inputMenu = window.Pivot.modules['chat.inputMenu'];
        const quote = includeComposer && text ? window.Pivot.moduleApi('chat.uxInteractions')?.getQuotePrefix?.() || '' : '';
        const explicitEffort = ['off', 'low', 'high', 'xhigh'].includes(String(overrideThinkingEffort || '').trim().toLowerCase())
            ? String(overrideThinkingEffort).trim().toLowerCase()
            : '';
        const routing = window.Pivot.moduleApi('chat.autoRoute');
        const blenderMode = includeComposer && !quote && !/^[/@]/.test(text) && routing?.blenderActive?.() === true;
        const settings = JSON.parse(JSON.stringify({
            blenderMode, modelingScene: blenderMode ? routing?.sceneDraft?.() : undefined,
            thinkingEffort: explicitEffort || window.Pivot.moduleApi?.('chat.thinkingEffort')?.getSelected?.() || undefined,
            autoRouteEnabled: inputMenu?.isAutoRouteAvailable?.() !== false && inputMenu?.getAutoRouteEnabled?.() !== false,
            ragPreference: inputMenu?.getRagPreference?.() || 'auto',
            routeOverrides: routeOverrides || inputMenu?.getRouteOverrides?.(text) || {},
            ragScope: window.Pivot.legacy.getRagScopeSelection?.('chat') || {},
            mcpToolAllowlist: inputMenu?.getMcpToolAllowlist?.() ?? null
        }));
        return {
            ...settings, inputValue, inputRevision, quote, content: quote + text, requestId: newRequestId(), createdAt: Date.now(),
            ownerId: String(window.Pivot.legacy.currentUser?.id || 'current-page'),
            sessionId: String(window.Pivot.legacy.currentSessionId || ''),
            modelId: String(overrideModelId || document.getElementById('model-selector')?.value || ''),
            attachments: includeComposer ? window.Pivot.legacy.pendingAttachments.map(item => ({ ...item })) : [],
            mcpEnabled: includeComposer && window.Pivot.legacy.hasChatMcpConsent?.() === true && isChatToolEnabled('chat-mcp-enabled', 'pivot_chat_mcp_enabled'),
            documentApp: /^\s*\/(?:ocr|pdf)(?:\s|$)/i.test(text)
        };
    }

    function consume(snapshot, usedAttachments = snapshot.attachments) {
        const { legacy } = window.Pivot;
        if (snapshot.ownerId !== String(legacy.currentUser?.id || 'current-page')) return;
        if (snapshot.sessionId !== String(legacy.currentSessionId || '')) {
            window.Pivot.moduleApi('chat.sessions')?.clearSessionDraft?.(snapshot.sessionId, snapshot.inputValue);
            window.Pivot.moduleApi('chat.continuity')?.clearBackgroundDraft?.(snapshot);
            return;
        }
        const input = document.getElementById('user-input');
        const clearInput = input?.value === snapshot.inputValue && inputRevision === snapshot.inputRevision;
        if (clearInput) {
            input.value = '';
            window.Pivot.moduleApi('chat.sessions')?.clearSessionDraft?.(window.Pivot.legacy.currentSessionId);
            window.Pivot.legacy.resizeUserInput?.();
        }
        window.Pivot.moduleApi('chat.attachments')?.removeSentAttachments?.(usedAttachments);
        const interactions = window.Pivot.moduleApi('chat.uxInteractions');
        if (clearInput && snapshot.quote && interactions?.getQuotePrefix?.() === snapshot.quote) interactions.consumeQuotePrefix?.();
        const inputMenu = window.Pivot.modules['chat.inputMenu'];
        if (clearInput && JSON.stringify(inputMenu?.getRouteOverrides?.(snapshot.inputValue.trim()) || {}) === JSON.stringify(snapshot.routeOverrides)) inputMenu?.clearRouteOverrides?.();
        if (clearInput) input.dispatchEvent(new Event('input', { bubbles: true }));
        else window.Pivot.moduleApi('chat.continuity')?.composerChanged?.();
    }

    function sameDraft(snapshot, draft) {
        if (!draft || draft.sessionId !== snapshot.sessionId || draft.ownerId !== snapshot.ownerId) return false;
        const fingerprint = item => JSON.stringify([item.content, item.modelId, item.thinkingEffort, item.autoRouteEnabled,
            item.ragPreference, item.routeOverrides, item.ragScope, item.mcpEnabled, item.mcpToolAllowlist, item.blenderMode === true,
            item.modelingScene, item.attachments.map(file => file.attachmentId || file.id)]);
        return fingerprint(snapshot) === fingerprint(draft);
    }

    function acknowledge(generation) {
        const draft = generation.pendingDraft;
        if (!draft) return;
        generation.pendingDraft = null;
        void window.Pivot.moduleApi('chat.sendRecovery')?.remove?.(draft);
        consume(draft);
        if (!generation.finished && generation.phase === 'sending') {
            window.Pivot.moduleApi('chat.generations').bind(generation, { phase: 'generating' });
        }
    }

    function createRequest({ requestSessionId, content, displayContent, modelId, snapshot, chatMode, shouldRegenerate,
        staged, mcpEnabled, ephemeralVoice, voiceSessionId, options, regenerateMessageId, replaceReplyId, editMessageId,
        continuationKind, autoRouteEnabled, ragPreference, routeOverrides, ragEnabled, mcpConfirmed, localMcpBridgeDebug }) {
        return {
            sessionId: requestSessionId,
            clientRequestId: snapshot.requestId,
            content,
            displayContent: stripInternalReferenceText(displayContent || content),
            modelId,
            thinkingEffort: snapshot.thinkingEffort,
            chatMode,
            ...(snapshot.blenderMode && !ephemeralVoice && !shouldRegenerate && !staged && chatMode === 'normal'
                ? { blenderMode: true, modelingScene: snapshot.modelingScene } : {}),
            resumeOnDisconnect: !shouldRegenerate && !staged && !ephemeralVoice && chatMode === 'normal' && !mcpEnabled,
            ephemeralVoice,
            voiceSessionId: ephemeralVoice ? voiceSessionId : undefined,
            voiceHistory: ephemeralVoice ? options.voiceHistory : undefined,
            regenerate: shouldRegenerate,
            regenerateMessageId,
            replaceReplyId: replaceReplyId || undefined,
            editMessageId: editMessageId || undefined,
            candidateReply: options.candidateReply || undefined,
            continuationKind: continuationKind || undefined,
            autoRouteEnabled: ephemeralVoice ? false : autoRouteEnabled,
            ragPreference: ephemeralVoice ? 'disabled' : ragPreference,
            routeOverrides,
            ragEnabled: ephemeralVoice ? false : ragEnabled,
            ragScope: replaceReplyId ? {} : snapshot.ragScope,
            mcpEnabled,
            mcpConfirmed,
            inlineToolApproval: Boolean(mcpConfirmed && !staged && !ephemeralVoice && chatMode === 'normal'),
            mcpToolAllowlist: snapshot.mcpToolAllowlist,
            localMcpBridgeDebug
        };
    }

    async function retry(request, generation, onRequest, retryOverrides = null) {
        const { legacy } = window.Pivot;
        const generations = window.Pivot.moduleApi('chat.generations');
        const stillViewing = () => generations.owned(generation) && String(legacy.currentSessionId || '') === request.sessionId;
        if (!stillViewing() || generations.busy?.()) return false;
        const overrideEffort = ['off', 'low', 'high', 'xhigh'].includes(String(retryOverrides?.overrideThinkingEffort || '').trim().toLowerCase())
            ? String(retryOverrides.overrideThinkingEffort).trim().toLowerCase()
            : '';
        const statusHint = String(retryOverrides?.statusHint || '').trim();
        const effectiveRequest = overrideEffort ? { ...request, thinkingEffort: overrideEffort } : request;
        const path = `/chat/turns/${encodeURIComponent(request.clientRequestId)}?sessionId=${encodeURIComponent(request.sessionId)}`;
        const response = await legacy.apiFetch(`${legacy.API_BASE || '/api'}${path}`);
        if (!response.ok) throw new Error('暂时无法确认原请求，请稍后重试。');
        const { turn } = await response.json();
        if (!stillViewing() || generations.busy?.()) return false;
        if (turn?.user_message_id) acknowledge(generation);
        if (turn?.status === 'processing') throw new Error('原请求仍在处理中，请稍后查看。');
        if (turn?.run_id || (turn?.assistant_message_id && turn.status === 'completed' && !['error', 'interrupted'].includes(turn.outcome_status))) {
            generations.forget(generation, !generation.user?.dataset.messageId);
            await legacy.selectSession(request.sessionId);
            return true;
        }
        if (turn && !turn.user_message_id) throw new Error('原提问已移除，无法重新尝试。');
        if (!turn?.assistant_message_id || request.editMessageId || request.replaceReplyId) {
            return legacy.sendMessage({ ...effectiveRequest, replayRequest: effectiveRequest, retryView: generation,
                acceptedUserId: turn?.user_message_id, onRequest, statusHint });
        }
        // 工具续接已有失败记录时，用户再次选择同一操作会创建新的续接回合，不能与原位换版混用。
        if (request.continuationKind?.startsWith('mcp_')) {
            const continuation = { ...effectiveRequest, clientRequestId: newRequestId() };
            return legacy.sendMessage({ ...continuation, replayRequest: continuation, onRequest, statusHint });
        }
        const replacement = { ...effectiveRequest, clientRequestId: newRequestId(), resumeOnDisconnect: false,
            regenerate: true, regenerateMessageId: turn.user_message_id, replaceReplyId: turn.assistant_message_id, mcpEnabled: false };
        generations.forget(generation, false, true);
        return legacy.sendMessage({ ...replacement, replayRequest: replacement, onRequest, statusHint });
    }

    async function continueMcpRouteMessage(messageId, routeOverrides = null, continuationKind = 'mcp_authorized', onRequest) {
        const regenerateMessageId = Number.parseInt(messageId, 10);
        if (!Number.isSafeInteger(regenerateMessageId) || regenerateMessageId <= 0) throw new Error('未找到可继续处理的原始消息。');
        return window.Pivot.legacy.sendMessage({ regenerate: true, regenerateMessageId, routeOverrides, continuationKind, onRequest });
    }

    // 同一会话的新消息串行接管；其它会话正在生成的回复继续接收。
    async function run(options, submit) {
        const sendOptions = options && typeof options === 'object' ? options : { regenerate: options === true };
        const shouldRegenerate = sendOptions.regenerate === true;
        const regenerateMessageId = Number.parseInt(sendOptions.regenerateMessageId, 10) || null;
        const continuationKind = ['mcp_authorized', 'mcp_skipped', 'task_fallback_direct'].includes(String(sendOptions.continuationKind || '')) ? String(sendOptions.continuationKind) : '';
        const ephemeralVoice = sendOptions.ephemeralVoice === true;
        const voiceSessionId = ephemeralVoice ? String(sendOptions.voiceSessionId || '').trim() : '';
        const chatMode = continuationKind === 'task_fallback_direct' ? 'normal' : (sendOptions.chatMode === 'agent' ? 'agent' : 'normal');
        const resumeRouteOverrides = sendOptions.routeOverrides && typeof sendOptions.routeOverrides === 'object' ? sendOptions.routeOverrides : null;
        // 空输入不应打断正在进行的生成
        const editMessageId = sendOptions.editMessageId || null;
        const preserveComposer = shouldRegenerate || Boolean(editMessageId || sendOptions.snapshot || sendOptions.replayRequest);
        const snapshot = sendOptions.snapshot || capture({ includeComposer: !preserveComposer,
            rawText: sendOptions.editedText ?? sendOptions.replayRequest?.content ?? (shouldRegenerate ? '' : undefined),
            routeOverrides: resumeRouteOverrides,
            overrideModelId: sendOptions.replayRequest?.modelId ?? sendOptions.overrideModelId,
            overrideThinkingEffort: sendOptions.replayRequest?.thinkingEffort ?? sendOptions.overrideThinkingEffort });
        if (snapshot.ownerId !== String(window.Pivot.legacy.currentUser?.id || 'current-page') || snapshot.sessionId !== String(window.Pivot.legacy.currentSessionId || '')) return false;
        if (!shouldRegenerate && !snapshot.content && !snapshot.attachments.length) return false;

        const generations = window.Pivot.moduleApi('chat.generations');
        if (!preserveComposer && !ephemeralVoice) {
            const pending = generations.pendingSend?.(snapshot);
            if (pending) {
                if (!pending.finished) return false;
                try { return await pending.retry(); }
                catch (error) { window.Pivot.legacy.showToast?.(error.message, 'warning'); return false; }
            }
            const restored = window.Pivot.moduleApi('chat.uxComposer')?.retryRestored?.(snapshot);
            if (restored) return restored;
            if (chatMode === 'normal' && !continuationKind && !generations.busy?.()) {
                const revision = window.Pivot.moduleApi('chat.presentations')?.pageRevision?.(snapshot);
                if (revision) {
                    if (!await revision) return false;
                    consume(snapshot);
                    return true;
                }
            }
        }
        return generations.run(async generation => {
            const statusHint = String(sendOptions.statusHint || '').trim();
            const previewOptions = { ...sendOptions, snapshot, generation, statusHint };
            const preview = !sendOptions.candidateReply && (editMessageId || sendOptions.replaceReplyId)
                ? window.Pivot.moduleApi('chat.replyVersions')?.beginPreview?.(previewOptions) : null;
            let saved = false;
            try {
                saved = await submit(shouldRegenerate, regenerateMessageId,
            { ephemeralVoice, voiceSessionId, voiceHistory: ephemeralVoice ? sendOptions.voiceHistory : [], continuationKind, chatMode, generation,
                snapshot, preserveComposer, editMessageId, replayRequest: sendOptions.replayRequest, recoverDraft: sendOptions.recoverDraft,
                retryView: sendOptions.retryView, acceptedUserId: sendOptions.acceptedUserId, onRequest: sendOptions.onRequest,
                replaceReplyId: shouldRegenerate ? sendOptions.replaceReplyId : null, candidateReply: sendOptions.candidateReply === true, preview, statusHint });
                return saved;
            } finally { preview?.finish(saved); }
        });
    }

    async function prepareDraft(options, requestSessionId, canSubmit) {
        const { snapshot, generation, replayRequest } = options;
        snapshot.sessionId = requestSessionId;
        if (options.retryView?.pendingDraft) {
            generation.pendingDraft = options.retryView.pendingDraft;
            options.retryView.pendingDraft = null;
            return true;
        }
        if (options.preserveComposer && !options.recoverDraft && (!options.onRequest || replayRequest)) return true;
        const queued = Boolean(options.onRequest && !options.recoverDraft);
        if (!queued) {
            window.Pivot.moduleApi('chat.sessions')?.saveLocalDraft?.(requestSessionId);
            window.Pivot.moduleApi('chat.continuity')?.rememberDraft?.(snapshot);
        }
        const recovery = window.Pivot.moduleApi('chat.sendRecovery');
        if (recovery?.save) {
            const stored = await recovery.save(snapshot, queued);
            if (!stored && queued) return false;
            if (!canSubmit()) {
                if (!queued) void recovery.remove(snapshot);
                return false;
            }
        }
        if (!queued) generation.pendingDraft = snapshot;
        return true;
    }

    window.Pivot.exposeModule('chat.sendState', { run, capture, consume, revision: () => inputRevision, sameDraft,
        prepareDraft, acknowledge, createRequest, retry, continueMcpRouteMessage });
})();
