// --- 数据引擎模块 Engine ---
/* global syncChatLocalMcpBridgeBeforeSend, getChatLocalMcpBridgeDebugSnapshot, estimateStreamingTokenUnits, cancelChatAgentRun, applyAssistantMessageHtml */
let currentAbortController = null;
// 任务草案创建也必须串行化，避免快速双击在创建会话期间生成两个草案。
let activeTaskDraftCreation = null;
const chatAgentStreamingTargets = new Map();

function hasSendableChatPayload() {
    const inputEl = document.getElementById('user-input');
    const text = String(inputEl?.value || '').trim();
    return Boolean(text) || window.Pivot.legacy.pendingAttachments.length > 0;
}
async function postChatAgentControl(runId, path, body = {}) {
    const response = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '连续 Agent 操作失败');
    return data;
}

async function steerChatAgentRun(runId) {
    if (!runId) return null;
    const promptFn = window.Pivot?.legacy?.showInputPrompt;
    if (typeof promptFn !== 'function') {
        showToast('输入窗口尚未加载，请刷新页面后重试。', 'error');
        return null;
    }
    const instruction = await promptFn({
        title: '调整 Agent 执行方向',
        message: '输入新的引导指令，Agent 将在下一轮规划思考前生效并调整策略。',
        placeholder: '例如：不参考其它资料，优先排查失败原因，不要重复执行已失败步骤。',
        requiredMessage: '请输入新的执行方向。', multiline: true, maxLength: 4000, width: 580, okText: '确认调整',
        suggestions: ['不参考其它资料，仅基于已有上下文回答', '优先排查上一步失败原因，不要重复失败步骤', '跳过外部检索，直接生成最终结论', '补充更详细的推理过程与数据支撑', '精简输出，只给出关键结论与行动建议']
    });
    const text = String(instruction || '').trim();
    if (!text) return null;
    if (text.length > 4000) throw new Error('新的执行方向不能超过 4000 个字符。');
    await postChatAgentControl(runId, '/control-messages', {
        type: 'steer',
        payload: { instruction: text }
    });
    showToast('已发送新指令，Agent 将在下一轮调整执行方向。', 'success');
    return true;
}

async function openChatAgentRunDetail(runId) {
    if (!runId) return null;
    await window.Pivot.loadScriptOnce('/chat/agent-run-detail-loader.js');
    return window.Pivot.moduleApi('agent.detailLoader').openFromChat(runId);
}

function parseChatAgentStepPayload(value) {
    if (value && typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(String(value || ''));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_error) {
        return {};
    }
}

function chatAgentProgressText(detail = {}, status = '') {
    const normalizedStatus = String(status || detail?.run?.status || '').toLowerCase();
    if (normalizedStatus === 'needs_input') return `连续 Agent 等待补充信息${detail?.run?.error_message ? `：${String(detail.run.error_message).slice(0, 240)}` : '，请补充要求后继续'}`;
    if (normalizedStatus === 'verifying') return '连续 Agent 正在核验答案和资料来源';
    const metadata = typeof detail?.run?.metadata === 'string'
        ? (() => { try { return JSON.parse(detail.run.metadata); } catch (_) { return {}; } })()
        : (detail?.run?.metadata || {});
    const continuation = metadata?.autoContinuation || {};
    if (normalizedStatus === 'queued' && Number(continuation.count || 0) > 0) {
        return `连续 Agent 正在从安全检查点续跑（第 ${Number(continuation.count)}/${Number(continuation.max || 0)} 次）`;
    }
    const base = normalizedStatus === 'queued'
        ? '连续 Agent 正在排队'
        : ['approval_required', 'waiting_approval', 'awaiting_approval'].includes(normalizedStatus)
            ? '连续 Agent 等待审批'
            : normalizedStatus === 'awaiting_commit'
                ? '连续 Agent 已通过验收，正在等待提交外部动作'
            : ['executing', 'observing', 'replanning', 'running'].includes(normalizedStatus)
                ? '连续 Agent 正在执行任务'
                : '连续 Agent 正在规划任务';
    const steps = Array.isArray(detail?.steps) ? detail.steps : [];
    const latest = [...steps].reverse().find(step => ['plan', 'tool'].includes(String(step?.type || '').toLowerCase()));
    if (!latest) return base;
    if (String(latest.type || '').toLowerCase() === 'plan') {
        const payload = parseChatAgentStepPayload(latest.output);
        const thought = String(payload.thought || latest.title || '').trim();
        if (thought && !['Agent plan', '智能体规划', '任务规划'].includes(thought)) {
            return `${base} · 当前判断：${thought.slice(0, 120)}${thought.length > 120 ? '…' : ''}`;
        }
    }
    const action = String(latest.title || latest.tool_name || '').trim();
    return action ? `${base} · ${action.slice(0, 120)}${action.length > 120 ? '…' : ''}` : base;
}

function chatAgentResultText(run = {}) {
    const answer = String(run.final_answer || '').trim();
    const error = String(run.error_message || '').trim();
    if (String(run.status).toLowerCase() === 'needs_input') {
        return [answer, `任务等待补充：${error || '请通过“补充要求”补充资料或要求后继续。'}`].filter(Boolean).join('\n\n');
    }
    return answer || (error ? `任务执行失败：${error}` : '任务未生成可用结果。');
}

function attachChatAgentControls(messageContent, runId, status = '') {
    if (!messageContent || !runId) return;
    const tasks = window.Pivot.moduleApi('chat.tasks');
    if (typeof tasks.attach === 'function' && messageContent.classList?.contains('message') && !messageContent.id?.includes('smoke')) {
        tasks.attach(messageContent, runId, { status });
        return;
    }
    messageContent.dataset.chatAgentRunId = String(runId);
    const actions = messageContent.querySelector('.message-actions');
    if (!actions) return;
    let controls = messageContent.querySelector('.chat-agent-controls');
    if (!controls) {
        controls = document.createElement('div');
        controls.className = 'chat-agent-controls';
        actions.insertAdjacentElement('beforebegin', controls);
    }
    const normalizedStatus = String(status || '').toLowerCase();
    const awaitingCommit = normalizedStatus === 'awaiting_commit';
    const isTerminal = ['completed', 'completed_with_errors', 'partial', 'error', 'failed', 'cancelled', 'deleted'].includes(normalizedStatus);
    const canResume = ['partial', 'needs_input', 'error', 'failed', 'cancelled'].includes(normalizedStatus);
    if (isTerminal && !canResume) {
        controls.remove();
        return;
    }
    while (controls.firstChild) controls.removeChild(controls.firstChild);
    const addButton = (label, className, title, handler) => {
        const key = `${label}:${runId}`;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = className;
        button.textContent = label;
        button.title = title;
        button.setAttribute('aria-label', title);
        button.dataset.chatAgentControl = key;
        button.addEventListener('click', async event => {
            event.preventDefault();
            event.stopPropagation();
            button.disabled = true;
            try { await handler(); } catch (error) { showToast(error.message || '连续 Agent 操作失败', 'error'); }
            finally { button.disabled = false; }
        });
        controls.appendChild(button);
    };
    addButton('详情', 'btn-secondary', '查看连续 Agent 任务详情', () => openChatAgentRunDetail(runId));
    if (!isTerminal && !awaitingCommit) addButton('调整方向', 'btn-secondary', '向正在运行的 Agent 发送新的执行方向', () => steerChatAgentRun(runId));
    if (!isTerminal && !awaitingCommit) addButton('停止', 'btn-danger-outline', '停止连续 Agent 任务', () => cancelChatAgentRun(runId));
    if (['approval_required', 'waiting_approval', 'awaiting_approval'].includes(normalizedStatus)) {
        addButton('批准', 'btn-primary', '批准工具调用并继续任务', () => postChatAgentControl(runId, '/approval', { approve: true }));
        addButton('拒绝', 'btn-danger-outline', '拒绝工具调用并停止任务', () => postChatAgentControl(runId, '/approval', { approve: false }));
    }
    if (canResume) {
        addButton('继续', 'btn-primary', '从上次执行位置继续任务', async () => {
            const result = await postChatAgentControl(runId, '/resume');
            if (result.run?.id && result.run.id !== runId) {
                unregisterChatAgentStreamingTarget(runId);
                messageContent.dataset.chatAgentRunId = String(result.run.id);
            }
            if (['completed', 'completed_with_errors', 'partial', 'error', 'failed', 'cancelled', 'deleted'].includes(result.run?.status)) {
                showToast('已找到最新任务结果', 'info');
                await selectSession(currentSessionId);
                return;
            }
            showToast('任务已继续执行', 'info');
            await window.Pivot.legacy.attachChatAgentRunsForSession?.(currentSessionId);
        });
    }
}

function registerChatAgentStreamingTarget(runId, messageContent, sessionId = currentSessionId) {
    const safeRunId = String(runId || '').trim();
    if (!safeRunId || !messageContent) return;
    chatAgentStreamingTargets.set(safeRunId, {
        element: messageContent,
        sessionId: String(sessionId || '')
    });
}

function unregisterChatAgentStreamingTarget(runId, element = null) {
    const key = String(runId || '').trim();
    if (element && chatAgentStreamingTargets.get(key)?.element !== element) return;
    chatAgentStreamingTargets.delete(key);
}

function handleChatAgentStreamingEvent(payload = {}) {
    const tasks = window.Pivot.moduleApi('chat.tasks');
    if (typeof tasks.handleStreaming === 'function') return tasks.handleStreaming(payload);
    const runId = String(payload.runId || '').trim();
    const target = chatAgentStreamingTargets.get(runId);
    if (!target || String(currentSessionId || '') !== target.sessionId) return;
    const step = Number(payload.step || 0);
    const hasTools = Array.isArray(payload.partialToolCalls) && payload.partialToolCalls.length > 0;
    const status = payload.controlMessage || (payload.completed
        ? (hasTools ? `连续 Agent 第 ${step || 1} 步调用参数已生成，等待实际执行` : `连续 Agent 第 ${step || 1} 步规划已完成`)
        : (hasTools ? `连续 Agent 正在处理第 ${step || 1} 步工具调用` : `连续 Agent 正在生成第 ${step || 1} 步计划`));
    const textBody = target.element?.querySelector?.('.text-body');
    if (textBody) PivotSafeHtml.setHtml(textBody, `<div class="queue-detail">${escapeChatStatusHtml(status)}</div>`);
}

async function cancelCurrentChatAgent() {
    const controller = window.Pivot.moduleApi('chat.generations').controller?.() || currentAbortController;
    // 输入区按钮只停止文字流；持久任务使用消息旁的“停止任务”明确取消。
    if (controller?.pivotAgentRunId) {
        controller.pivotSupersededBySend = true;
        showToast('已停止当前文字生成；需要结束后台工作时，请点击对应任务的“停止任务”。', 'info');
    }
    window.Pivot.moduleApi('chat.generations').stop?.();
    controller?.abort();
}

window.Pivot.exposeModule('chat.agentBridge', {
    attachChatAgentControls,
    cancelCurrentChatAgent,
    openChatAgentRunDetail,
    steerChatAgentRun,
    chatAgentProgressText,
    chatAgentResultText,
    registerChatAgentStreamingTarget,
    unregisterChatAgentStreamingTarget,
    handleChatAgentStreamingEvent
}, [
    'attachChatAgentControls',
    'cancelCurrentChatAgent',
    'openChatAgentRunDetail',
    'steerChatAgentRun',
    'chatAgentProgressText',
    'chatAgentResultText',
    'registerChatAgentStreamingTarget',
    'unregisterChatAgentStreamingTarget',
    'handleChatAgentStreamingEvent'
]);

// 同一会话的新消息串行接管；其它会话正在生成的回复继续接收。
window.Pivot.legacy.sendMessage = async function(options = false) {
    const sendOptions = options && typeof options === 'object' ? options : { regenerate: options === true };
    const shouldRegenerate = sendOptions.regenerate === true;
    const regenerateMessageId = Number.parseInt(sendOptions.regenerateMessageId, 10) || null;
    const continuationKind = ['mcp_authorized', 'mcp_skipped', 'task_fallback_direct'].includes(String(sendOptions.continuationKind || '')) ? String(sendOptions.continuationKind) : '';
    const ephemeralVoice = sendOptions.ephemeralVoice === true;
    const voiceSessionId = ephemeralVoice ? String(sendOptions.voiceSessionId || '').trim() : '';
    const chatMode = continuationKind === 'task_fallback_direct' ? 'normal' : (sendOptions.chatMode === 'agent' ? 'agent' : 'normal');
    const resumeRouteOverrides = sendOptions.routeOverrides && typeof sendOptions.routeOverrides === 'object' ? sendOptions.routeOverrides : null;
    // 空输入不应打断正在进行的生成
    if (!shouldRegenerate && !hasSendableChatPayload()) return;

    await window.Pivot.moduleApi('chat.generations').run(generation => runSendMessage(shouldRegenerate, regenerateMessageId, resumeRouteOverrides,
        { ephemeralVoice, voiceSessionId, voiceHistory: ephemeralVoice ? sendOptions.voiceHistory : [], continuationKind, chatMode, generation,
            overrideModelId: sendOptions.overrideModelId || '', replaceReplyId: shouldRegenerate ? sendOptions.replaceReplyId : null }));
};

// “生成计划”入口与普通发送完全分离：它只创建可审阅的持久化草案，
// 不发送聊天消息，不进行 RAG/记忆检索，也不启动任何工具或 Agent Run。
async function createChatTaskDraft(options = {}) {
    if (activeTaskDraftCreation) return await activeTaskDraftCreation;
    const task = (async () => {
    if (window.Pivot.moduleApi('chat.inputMenu')?.isChatGenericAgentEnabled?.() !== true) {
        showToast('聊天内通用任务入口已收口，请直接发送普通问答，或通过「＋ → 打开应用」与「自动化」工作台处理。', 'info');
        return false;
    }
    if (window.Pivot.moduleApi('chat.generations').busy?.()) { showToast('请等待当前回复结束后再规划新任务。', 'warning'); return false; }
    if (window.Pivot.legacy.pendingAttachments?.length) { showToast('任务规划当前只接收文本目标；请先发送附件，或在目标中说明附件用途。', 'warning'); return false; }
    const rawGoal = String(options.goal ?? document.getElementById('user-input')?.value ?? '').trim();
    const goal = rawGoal.replace(/^\/task\s+/i, '').trim();
    if (!goal) { showToast('请先输入任务目标，再规划执行。', 'warning'); document.getElementById('user-input')?.focus(); return false; }
    if (!currentSessionId) {
        const data = await createSession(`${goal.slice(0, 15)}...`);
        if (!data?.id) return false;
        currentSessionId = data.id;
        window.Pivot.legacy.loadSessions?.();
        const titleNode = document.getElementById('current-title');
        if (titleNode) titleNode.innerText = data.title;
    }
    const planner = window.Pivot.moduleApi('chat.taskDrafts');
    if (typeof planner?.createAndOpen !== 'function') {
        showToast('任务规划界面尚未准备好，请刷新后重试。', 'error');
        return false;
    }
    try {
        await planner.createAndOpen({
            sessionId: String(currentSessionId),
            goal,
            modelId: document.getElementById('model-selector')?.value || ''
        }, {
            opener: options.opener || document.activeElement,
            onRunCreated: (draft) => {
                planner.mountInitialTaskMessage?.(draft, { clearInput: options.clearInput, sessionId: currentSessionId });
            }
        });
        return true;
    } catch (error) {
        showToast(error.message || '创建任务草案失败。', 'error');
        return false;
    }
    })();
    activeTaskDraftCreation = task;
    window.Pivot.moduleApi('chat.taskSuggestion')?.setPlanningBusy?.(true);
    try {
        return await task;
    } finally {
        if (activeTaskDraftCreation === task) activeTaskDraftCreation = null;
        window.Pivot.moduleApi('chat.taskSuggestion')?.setPlanningBusy?.(false);
    }
}

async function runSendMessage(shouldRegenerate, regenerateMessageId = null, resumeRouteOverrides = null, options = {}) {
    const generation = options.generation;
    const generations = window.Pivot.moduleApi('chat.generations');
    if (!generations.owned(generation) || generation.sessionId !== String(currentSessionId || '')) return;
    const ephemeralVoice = options.ephemeralVoice === true;
    const voiceSessionId = ephemeralVoice ? String(options.voiceSessionId || '').trim() : '';
    const continuationKind = String(options.continuationKind || '');
    const replaceReplyId = options.replaceReplyId || null;
    const ignorePendingAttachments = Boolean(replaceReplyId) || continuationKind === 'task_fallback_direct';
    const requestedChatMode = options.chatMode;
    if (ephemeralVoice && (!voiceSessionId || shouldRegenerate)) {
        showToast('临时语音会话参数无效，已拒绝发送。', 'error');
        return;
    }
    if (ephemeralVoice && window.Pivot.legacy.pendingAttachments.length) {
        showToast('请先发送或移除待发送附件，再开始临时语音对话。', 'warning');
        return;
    }
    const rawInputText = replaceReplyId ? '' : document.getElementById('user-input').value.trim();
    const quotePrefix = (!shouldRegenerate && !ephemeralVoice && rawInputText)
        ? String(window.Pivot?.moduleApi?.('chat.uxInteractions')?.getQuotePrefix?.() || '')
        : '';
    const userVisibleContent = quotePrefix ? `${quotePrefix}${rawInputText}` : rawInputText;
    let content = userVisibleContent;
    let displayContent = userVisibleContent;
    const modelId = String(options.overrideModelId || document.getElementById('model-selector').value || '');
    const model = (window.Pivot.legacy._cachedModels || []).find(m => String(m.id) === String(modelId));
    
    if (!ignorePendingAttachments && window.Pivot.legacy.pendingAttachments.length > 0) {
        const hasPendingImages = window.Pivot.legacy.pendingAttachments.some(file =>
            typeof window.Pivot.legacy.isChatImageAttachment === 'function'
                ? window.Pivot.legacy.isChatImageAttachment(file)
                : String(file.type || '').startsWith('image/')
        );
        if (hasPendingImages && (!model || Number(model.supports_vision || 0) !== 1)) {
            showToast('当前模型不支持图片视觉分析，请点击图片上的「文字识别」在 OCR 应用中处理，或移除图片 / 切换视觉模型', 'error');
            return;
        }
        if (window.Pivot.legacy.pendingAttachments.some(file => window.Pivot.legacy.isChatVideoAttachment?.(file))
            && Number(model?.supports_video) !== 1) {
            showToast('当前模型未启用视频输入，请切换到支持视频的模型或移除附件。', 'warning');
            return;
        }
    }
    
    if (!content && (ignorePendingAttachments || window.Pivot.legacy.pendingAttachments.length === 0) && !shouldRegenerate) return;

    if (!ignorePendingAttachments && window.Pivot.legacy.pendingAttachments.length > 0) {
        const sessionMismatches = window.Pivot.legacy.pendingAttachments.some(item => item?.kind === 'uploaded' && !attachmentBelongsToSession(item, currentSessionId));
        if (sessionMismatches) {
            clearPendingAttachments('附件属于其他会话，请重新上传后发送');
            return;
        }
    }

    if (!currentSessionId) {
        const draftTitle = ephemeralVoice ? '临时语音会话' : (userVisibleContent
            ? `${userVisibleContent.slice(0, 15)}...`
            : (window.Pivot.legacy.pendingAttachments.find(item => item?.file)?.name || '新对话'));
        const data = await createSession(draftTitle);
        if (data && data.id) {
            if (String(currentSessionId || '') !== generation.sessionId || generation.superseded || generation.stopped || generation.controller?.signal.aborted) return;
            currentSessionId = data.id;
            generation.sessionId = String(data.id);
            window.Pivot.legacy.persistActiveChatSession?.(data.id);
            window.Pivot.legacy.markActiveSessionInList?.(data.id);
            if (window.Pivot.legacy.loadSessions) window.Pivot.legacy.loadSessions();
            document.getElementById('current-title').innerText = data.title;
        } else return;
    }

    if (!ignorePendingAttachments && window.Pivot.legacy.pendingAttachments.length > 0) {
        const uploadSessionId = String(currentSessionId || '').trim() || null;
        try {
            const uploadResult = await window.Pivot.legacy.preparePendingAttachmentsForSend?.(uploadSessionId, { signal: generation.controller?.signal });
            if (uploadResult?.aborted || generation.stopped || generation.controller?.signal.aborted) return;
            if (uploadResult?.skippedCount > 0) showToast(`有 ${uploadResult.skippedCount} 个附件超出数量上限，已跳过`, 'warning');
        } catch (e) {
            if (generation.stopped || generation.controller?.signal.aborted) return;
            showToast(e.message || '附件上传失败', 'error');
            return;
        }
        const attachmentLinks = window.Pivot.legacy.pendingAttachments.map(a => a.markdown).join('\n');
        content = (content ? content + '\n\n' : '') + attachmentLinks;
        displayContent = (displayContent ? displayContent + '\n\n' : '') + attachmentLinks;
        const docTexts = window.Pivot.legacy.pendingAttachments
            .filter(a => a.extractedText)
            .map(a => '\n\n---\n【参考文档: ' + a.name + '】\n' + a.extractedText + '\n---')
            .join('');
        if (docTexts) content += docTexts;
    }
    const sentAttachments = ignorePendingAttachments ? [] : window.Pivot.legacy.pendingAttachments.map(item => ({ ...item }));

    const chatInputMenu = window.Pivot.modules['chat.inputMenu'];
    const autoRouteEnabled = chatInputMenu?.isAutoRouteAvailable?.() !== false
        && chatInputMenu?.getAutoRouteEnabled?.() !== false;
    const ragPreference = chatInputMenu?.getRagPreference?.() || 'auto';
    const ragEnabled = ragPreference === 'disabled' ? false : (ragPreference === 'enabled' || autoRouteEnabled);
    const routeOverrides = ephemeralVoice || replaceReplyId ? {} : (resumeRouteOverrides || chatInputMenu?.getRouteOverrides?.(rawInputText) || {});
    const chatMode = ephemeralVoice ? 'normal' : requestedChatMode;
    const shouldOfferTaskPromotion = !shouldRegenerate && !ephemeralVoice && chatMode === 'normal';
    // 旧版本保存的工具启用状态不应绕过本会话的明确授权。
    // 只有用户在路由提示中完成授权后，才将 MCP 候选交给执行链路。
    let mcpEnabled = !ephemeralVoice && !replaceReplyId && window.Pivot.legacy.hasChatMcpConsent?.() === true
        && isChatToolEnabled('chat-mcp-enabled', 'pivot_chat_mcp_enabled');
    let mcpConfirmed = false;
    let localMcpBridge = null;
    let localMcpBridgeDebug = null;
    if (mcpEnabled) {
        mcpConfirmed = mcpConfirmed || await window.Pivot.legacy.ensureChatMcpConsent();
        if (!mcpConfirmed) return;
        localMcpBridge = await syncChatLocalMcpBridgeBeforeSend();
        localMcpBridgeDebug = getChatLocalMcpBridgeDebugSnapshot();
    }

    if (!generations.owned(generation) || generation.superseded || generation.stopped || generation.controller?.signal.aborted || String(currentSessionId || '') !== generation.sessionId) return;
    if (!replaceReplyId && continuationKind !== 'task_fallback_direct') {
        if (quotePrefix) window.Pivot.moduleApi('chat.uxInteractions')?.consumeQuotePrefix?.();
        document.getElementById('user-input').value = '';
        window.Pivot.moduleApi('chat.sessions')?.clearSessionDraft?.(currentSessionId);
        if (window.Pivot.legacy.resizeUserInput) window.Pivot.legacy.resizeUserInput();
        clearPendingAttachments();
    }

    const requestSessionId = String(currentSessionId);
    const isViewingRequestSession = () => String(currentSessionId || '') === requestSessionId && generations.owned(generation);
    const isRequestMessageVisible = () => isViewingRequestSession() && document.body.contains(aiMsgEl);
    const assistantModelName = model?.name || model?.model_name || '';

    const messageVirtualizer = window.Pivot?.modules?.['chat.messageVirtualizer'];
    const resumeVirtualizerAfterReply = Boolean(messageVirtualizer?.isActive?.());
    if (!replaceReplyId) messageVirtualizer?.prepareForLiveAppend?.();

    let userMsgEl = null;
    if (!shouldRegenerate) {
        userMsgEl = appendMessage('user', displayContent, null, { createdAt: new Date(), attachments: sentAttachments });
    }
    let aiMsgEl = appendMessage('assistant', '...', null, { createdAt: new Date(), modelName: assistantModelName },
        replaceReplyId ? { target: document.createDocumentFragment(), deferRender: true, disableImagePinning: true } : null);
    const textBody = aiMsgEl.querySelector('.text-body');
    let serverPlanOnly = false;
    const showTaskPromotionForResponse = () => {
        if (serverPlanOnly || !shouldOfferTaskPromotion || !isRequestMessageVisible()) return;
        window.Pivot.moduleApi('chat.taskSuggestion')?.showForResponse?.({
            messageContent: aiMsgEl,
            goal: userVisibleContent,
            sessionId: requestSessionId
        });
    };
    const updateAssistantStatus = (message, type = 'queue') => {
        if (aiMsgEl.dataset.chatAgentTaskManaged === 'true') return;
        if (!textBody) return;
        const cls = type === 'error' ? 'error-detail' : 'queue-detail';
        PivotSafeHtml.setHtml(textBody, `<div class="${cls}">${escapeChatStatusHtml(message)}</div>`);
    };
    let fullAiContent = '';
    let tokenCount = 0;
    let tokenUnits = 0;
    let startTime = Date.now();
    let hasShownQueueToast = false;
    let renderTimer = null;
    let localReplayTimer = null;
    let pendingStreamChunks = [];
    let reader = null;
    let hasServerFinalStats = false;
    let savedAssistantMessageId = null;
    let agentRunId = '';
    let agentTrackingPromise = null;
    let awaitingMcpConsent = false;

    const getElapsedSeconds = () => Math.max((Date.now() - startTime) / 1000, 0.001);
    const getAverageTps = (count = tokenCount) => {
        const safeCount = Number.isFinite(Number(count)) ? Number(count) : 0;
        const elapsed = getElapsedSeconds();
        return safeCount > 0 && elapsed > 0 ? safeCount / elapsed : 0;
    };

    let terminalError = '';
    const myController = generation.controller || new AbortController();
    myController.pivotVoiceRequestId = ephemeralVoice ? voiceSessionId : '';
    generations.bind(generation, {
        sessionId: requestSessionId, controller: myController, user: userMsgEl, userText: displayContent, assistant: replaceReplyId ? null : aiMsgEl, ephemeralVoice, regenerate: shouldRegenerate,
        restore() {
            if (agentRunId) return;
            if (fullAiContent) applyAssistantMessageHtml(textBody, renderAiMessage(fullAiContent, !generation.finished));
            else if (terminalError) updateAssistantStatus(terminalError, 'error');
        }
    });

    try {
        const response = await apiFetch(API_BASE + '/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
            body: JSON.stringify({
                sessionId: requestSessionId,
                clientRequestId: typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
                content,
                displayContent: stripInternalReferenceText(displayContent || content),
                modelId,
                thinkingEffort: window.Pivot?.moduleApi?.('chat.thinkingEffort')?.getSelected?.() || undefined,
                chatMode,
                ephemeralVoice,
                voiceSessionId: ephemeralVoice ? voiceSessionId : undefined,
                voiceHistory: ephemeralVoice ? options.voiceHistory : undefined,
                regenerate: shouldRegenerate,
                regenerateMessageId,
                replaceReplyId: replaceReplyId || undefined,
                continuationKind: continuationKind || undefined,
                autoRouteEnabled: ephemeralVoice ? false : autoRouteEnabled,
                ragPreference: ephemeralVoice ? 'disabled' : ragPreference,
                routeOverrides,
                ragEnabled: ephemeralVoice ? false : ragEnabled,
                ragScope: replaceReplyId ? {} : window.Pivot.legacy.getRagScopeSelection?.('chat') || {},
                mcpEnabled,
                mcpConfirmed,
                mcpToolAllowlist: window.Pivot.modules['chat.inputMenu']?.getMcpToolAllowlist?.() ?? null,
                localMcpBridge,
                localMcpBridgeDebug
            }),
            signal: myController.signal
        });
        if (!replaceReplyId) chatInputMenu?.clearRouteOverrides?.();

        if (!response.ok) throw new Error(await readChatErrorMessage(response));

        const responseType = response.headers.get('content-type') || '';
        if (responseType.includes('application/json')) {
            const data = await response.json();
            if (replaceReplyId) throw new Error(data.error || '未收到已保存的新回复，仍可查看原回复。');
            fullAiContent = data.content || data.error || '';
            aiMsgEl._rawMessageContent = fullAiContent;
            if (textBody && isRequestMessageVisible()) PivotSafeHtml.setHtml(textBody, renderAiMessage(fullAiContent, false));
            if (isViewingRequestSession()) window.Pivot.moduleApi('chat.scroll')?.followBottomIfPinned?.(80);
            if (window.Pivot.legacy.loadSessions) window.Pivot.legacy.loadSessions();
            showTaskPromotionForResponse();
            return;
        }

        reader = response.body.getReader();
        const decoder = new TextDecoder();
        const statsEl = aiMsgEl.querySelector('.message-stats') || document.createElement('div');
        statsEl.className = 'message-stats';
        if (!aiMsgEl.querySelector('.message-stats')) {
            const footerEl = aiMsgEl.querySelector('.message-footer');
            if (footerEl) {
                footerEl.classList.remove('hidden');
                footerEl.classList.remove('hover-time-only');
                footerEl.insertBefore(statsEl, footerEl.querySelector('.message-meta'));
            } else {
                aiMsgEl.insertBefore(statsEl, aiMsgEl.querySelector('.message-actions'));
            }
        }
        let renderPending = false;
        const scheduleStreamRender = () => {
            if (renderPending) return;
            renderPending = true;
            const interval = resolveStreamInterval((fullAiContent || '').length);
            renderTimer = setTimeout(() => {
                renderPending = false;
                renderTimer = null;
                if (!isRequestMessageVisible()) return;
                const wasNearBottom = isMessageContainerNearBottom();
                renderStreamingAssistantContent(textBody, statsEl, fullAiContent, tokenCount, startTime);
                keepLatestCodeBlockPinned(textBody, wasNearBottom);
                keepMessageContainerPinnedToBottom(wasNearBottom);
            }, interval);
        };
        const flushStreamRender = () => {
            if (renderTimer) clearTimeout(renderTimer);
            renderPending = false;
            renderTimer = null;
            if (!isRequestMessageVisible()) return;
            const wasNearBottom = isMessageContainerNearBottom(48);
            renderStreamingAssistantContent(textBody, statsEl, fullAiContent, tokenCount, startTime);
            keepLatestCodeBlockPinned(textBody, wasNearBottom);
            keepMessageContainerPinnedToBottom(wasNearBottom);
        };
        let hasRenderedFirstStreamContent = false;
        const appendStreamContent = (content) => {
            if (!content) return;
            fullAiContent += content;
            if (ephemeralVoice) window.Pivot?.moduleApi?.('chat.realtimeVoice')?.handleAssistantDelta?.(content, voiceSessionId);
            tokenUnits += estimateStreamingTokenUnits(content);
            tokenCount = Math.ceil(tokenUnits / 2);
            if (!hasRenderedFirstStreamContent) {
                hasRenderedFirstStreamContent = true;
                flushStreamRender();
                return;
            }
            scheduleStreamRender();
        };
        const runLocalReplayTick = () => {
            localReplayTimer = null;
            if (!pendingStreamChunks.length) return;
            const burstSize = pendingStreamChunks.length > 120 ? 6
                : pendingStreamChunks.length > 60 ? 4
                    : pendingStreamChunks.length > 20 ? 2
                        : 1;
            for (let i = 0; i < burstSize && pendingStreamChunks.length; i += 1) {
                appendStreamContent(pendingStreamChunks.shift());
            }
            if (pendingStreamChunks.length) {
                localReplayTimer = setTimeout(runLocalReplayTick, STREAM_LOCAL_REPLAY_INTERVAL_MS);
            }
        };
        const enqueueStreamContent = (content) => {
            const chunks = splitAssistantStreamDelta(content);
            if (!chunks.length) return;
            pendingStreamChunks.push(...chunks);
            if (!localReplayTimer) {
                localReplayTimer = setTimeout(runLocalReplayTick, hasRenderedFirstStreamContent ? STREAM_LOCAL_REPLAY_INTERVAL_MS : 0);
            }
        };
        const waitForLocalReplay = () => new Promise(resolve => {
            const startedAt = Date.now();
            const settle = () => {
                if (!pendingStreamChunks.length && !localReplayTimer) {
                    resolve();
                    return;
                }
                if (Date.now() - startedAt >= STREAM_LOCAL_REPLAY_MAX_WAIT_MS) {
                    if (localReplayTimer) clearTimeout(localReplayTimer);
                    localReplayTimer = null;
                    while (pendingStreamChunks.length) appendStreamContent(pendingStreamChunks.shift());
                    resolve();
                    return;
                }
                setTimeout(settle, 40);
            };
            settle();
        });
        let hasRenderedPersistedAssistantContent = false;
        const renderPersistedAssistantContent = (content) => {
            if (typeof content !== 'string' || !content) return;
            if (localReplayTimer) clearTimeout(localReplayTimer);
            if (renderTimer) clearTimeout(renderTimer);
            pendingStreamChunks = [];
            localReplayTimer = null;
            renderTimer = null;
            fullAiContent = content;
            aiMsgEl._rawMessageContent = content;
            tokenUnits = estimateStreamingTokenUnits(fullAiContent);
            tokenCount = Math.ceil(tokenUnits / 2);
            hasRenderedPersistedAssistantContent = true;
            if (ephemeralVoice) window.Pivot?.moduleApi?.('chat.realtimeVoice')?.flushAssistantSpeech?.(content, voiceSessionId);
            if (textBody && isRequestMessageVisible()) {
                applyAssistantMessageHtml(textBody, renderAiMessage(fullAiContent, false));
                const renderedSource = fullAiContent;
                window.Pivot.moduleApi('chat.markdownVendors')?.ensureOptionalMarkdownVendors?.(renderedSource)?.then(loaded => {
                    if (loaded && fullAiContent === renderedSource && isRequestMessageVisible()) applyAssistantMessageHtml(textBody, renderAiMessage(fullAiContent, false));
                });
            }
        };
        const trackChatAgentRun = async (runId) => {
            const tasks = window.Pivot.moduleApi('chat.tasks');
            if (typeof tasks.attach === 'function') {
                tasks.attach(aiMsgEl, runId, { sessionId: requestSessionId });
                return;
            }
            aiMsgEl.dataset.chatAgentTracking = 'active';
            const terminalStatuses = new Set(['completed', 'completed_with_errors', 'partial', 'error', 'failed', 'cancelled', 'deleted']);
            try {
            for (let attempt = 0; attempt < 43200; attempt += 1) {
                if (!isRequestMessageVisible()) return;
                try {
                    const response = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}`);
                    if (!isRequestMessageVisible()) return;
                    if (!response.ok) throw new Error(`Agent 任务查询失败（${response.status}）`);
                    const detail = await response.json();
                    if (!isRequestMessageVisible()) return;
                    const run = detail?.run || detail?.data?.run || detail?.data || detail;
                    const status = String(run?.status || '').toLowerCase();
                    if (terminalStatuses.has(status) || status === 'needs_input') {
                        const metadata = typeof run?.metadata === 'string'
                            ? (() => { try { return JSON.parse(run.metadata); } catch (_) { return {}; } })()
                            : (run?.metadata || {});
                        const bridge = metadata?.chatBridge || {};
                        const answer = chatAgentResultText(run);
                        if (answer) renderPersistedAssistantContent(answer);
                        if (bridge.messageId) window.Pivot.legacy.setMessageActionId?.(aiMsgEl, bridge.messageId);
                        unregisterChatAgentStreamingTarget(runId);
                        attachChatAgentControls(aiMsgEl, runId, status);
                        if (isViewingRequestSession()) {
                            const runStartedAt = Date.parse(String(run?.started_at || ''));
                            const runCompletedAt = Date.parse(String(run?.completed_at || ''));
                            const elapsed = Number.isFinite(runStartedAt) && Number.isFinite(runCompletedAt)
                                ? Math.max((runCompletedAt - runStartedAt) / 1000, 0.001)
                                : Math.max((Date.now() - startTime) / 1000, 0.001);
                            const renderAgentStats = window.Pivot.moduleApi('chat.streaming').renderAgentTaskStats;
                            if (typeof renderAgentStats === 'function') {
                                renderAgentStats(statsEl, {
                                    modelName: run?.model_name || assistantModelName,
                                    costTime: elapsed,
                                    outputTokens: run?.output_tokens,
                                    inputTokens: run?.input_tokens,
                                    totalTokens: run?.total_tokens,
                                    status
                                });
                            }
                            window.Pivot.legacy.refreshCurrentContextUsage?.(requestSessionId);
                            window.Pivot.moduleApi('chat.scroll')?.followBottomIfPinned?.(80);
                        } else {
                            showToast(status === 'needs_input' ? '原会话的 Agent 任务需要补充信息，可切回查看。' : '原会话的 Agent 任务已完成，可切回查看。', 'info');
                        }
                        if (window.Pivot.legacy.loadSessions) window.Pivot.legacy.loadSessions();
                        return;
                    }
                    if (isViewingRequestSession()) {
                        const statusText = chatAgentProgressText(detail, status);
                        updateAssistantStatus(statusText);
                        attachChatAgentControls(aiMsgEl, runId, status);
                    }
                } catch (error) {
                    if (isViewingRequestSession()) updateAssistantStatus('暂时无法确认任务最新状态，正在重新连接');
                }
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
            } finally {
                delete aiMsgEl.dataset.chatAgentTracking;
                unregisterChatAgentStreamingTarget(runId, aiMsgEl);
            }
        };
        const sseParser = createBrowserSseParser({
            onData(payload) {
                let data = null;
                try {
                    data = JSON.parse(payload);
                } catch (e) {
                    console.warn('忽略格式异常的 SSE 事件', e);
                    return;
                }
                if (data.type === 'agent_handoff') {
                    agentRunId = String(data.runId || '').trim();
                    myController.pivotAgentRunId = agentRunId;
                    registerChatAgentStreamingTarget(agentRunId, aiMsgEl, requestSessionId);
                    updateAssistantStatus(data.message || '已切换为连续 Agent，任务会在后台继续执行。');
                    attachChatAgentControls(aiMsgEl, agentRunId, data.status || 'queued');
                    if (agentRunId && !agentTrackingPromise) {
                        agentTrackingPromise = trackChatAgentRun(agentRunId).catch(error => {
                            if (isViewingRequestSession()) updateAssistantStatus(error.message || '连续 Agent 状态跟踪失败', 'error');
                        });
                    }
                    return;
                }
                if (data.type === 'queue') {
                    updateAssistantStatus(data.message || '正在排队，请稍候');
                    if (!hasShownQueueToast && data.status !== 'ready') {
                        showToast(data.message || '请求已进入排队', 'info');
                        hasShownQueueToast = true;
                    }
                    return;
                }
                if (data.type === 'route') {
                    if (data.status === 'plan_only') serverPlanOnly = true;
                    window.Pivot.legacy.renderAssistantTraceEvent?.(aiMsgEl, data);
                    if (['automatic_execution', 'understanding'].includes(data.status)) {
                        updateAssistantStatus(data.message || '正在安排处理');
                    }
                    return;
                }
                if (data.type === 'mcp_consent_required') {
                    awaitingMcpConsent = true;
                    window.Pivot.legacy.renderAssistantTraceEvent?.(aiMsgEl, data);
                    // 授权卡本身已经包含状态与两个动作。不要再把同一段文案写入
                    // 助手正文，避免出现截图中的重复提示。
                    if (textBody) {
                        PivotSafeHtml.setHtml(textBody, '');
                        textBody.classList.add('hidden');
                    }
                    return;
                }
                if (data.type === 'mcp') {
                    window.Pivot.legacy.renderAssistantTraceEvent?.(aiMsgEl, data);
                    updateAssistantStatus(data.message || '正在处理工具库工具');
                    if (data.status === 'error') showToast(data.message || '工具库工具调用失败', 'warning');
                    return;
                }
                if (data.type === 'chart') {
                    return;
                }
                if (data.type === 'rag' || data.type === 'rag_grounding') {
                    window.Pivot.legacy.renderAssistantTraceEvent?.(aiMsgEl, data);
                    updateAssistantStatus(data.type === 'rag_grounding'
                        ? (data.accepted ? '知识库依据已核验' : '知识库回答需要补充依据')
                        : (data.message || '正在检索知识库'));
                    return;
                }
                if (data.type === 'memory') {
                    // 个人记忆属于后台增强，不占用回答的可视状态。
                    return;
                }
                if (data.type === 'context_budget') {
                    updateAssistantStatus(data.message || '本次请求内容较长，已自动裁剪上下文后继续生成。');
                    if (data.status === 'trimmed') showToast(data.message || '已自动裁剪较早上下文后继续生成', 'info');
                    return;
                }
                if (data.type === 'message_saved') {
                    if (data.role === 'user') {
                        generation.userMessageId = data.messageId;
                        window.Pivot.legacy.setMessageActionId?.(userMsgEl, data.messageId);
                        window.Pivot.legacy.refreshCurrentContextUsage?.(requestSessionId);
                    }
                    if (data.role === 'assistant') {
                        savedAssistantMessageId = Number.parseInt(data.messageId, 10) || null;
                        window.Pivot.legacy.setMessageActionId?.(aiMsgEl, data.messageId);
                        window.Pivot.legacy.setMessageModelName?.(aiMsgEl, data.modelName || data.model_name || '');
                        renderPersistedAssistantContent(data.content);
                        if (data.routeMetadata) window.Pivot.legacy.renderAssistantRouteMetadata?.(aiMsgEl, data.routeMetadata);
                        if (data.tokenCount !== undefined || data.costTime !== undefined || data.tps !== undefined) {
                            hasServerFinalStats = data.costTime !== undefined && data.tps !== undefined;
                            renderFinalAssistantStats(statsEl, {
                                modelName: data.modelName || data.model_name || assistantModelName,
                                costTime: data.costTime ?? getElapsedSeconds(),
                                tokenCount: data.tokenCount ?? tokenCount,
                                tps: data.tps ?? getAverageTps()
                            });
                        }
                        if (data.sessionTitle) {
                            if (isViewingRequestSession()) {
                                const titleEl = document.getElementById('current-title');
                                if (titleEl) titleEl.innerText = data.sessionTitle;
                            }
                            const sessionItem = document.querySelector(`.session-item[data-id="${requestSessionId}"] .session-title-content, .session-item[data-session-id="${requestSessionId}"] .session-title-content`);
                            if (sessionItem) {
                                sessionItem.innerText = data.sessionTitle;
                                sessionItem.title = data.sessionTitle;
                            }
                            if (window.Pivot.legacy.loadSessions) window.Pivot.legacy.loadSessions();
                        }
                        window.Pivot.legacy.refreshCurrentContextUsage?.(requestSessionId);
                    }
                    return;
                }
                if (data.error) {
                    if (data.messageId) window.Pivot.legacy.setMessageActionId?.(aiMsgEl, data.messageId);
                    if (data.content) {
                        fullAiContent = data.content;
                        tokenUnits = estimateStreamingTokenUnits(fullAiContent);
                        tokenCount = Math.ceil(tokenUnits / 2);
                        if (textBody && isRequestMessageVisible()) PivotSafeHtml.setHtml(textBody, renderAiMessage(fullAiContent, false));
                    }
                    const elapsed = getElapsedSeconds();
                    const finalTokenCount = data.tokenCount ?? (data.content ? estimateStreamingTokenCount(data.content) : tokenCount);
                    const finalTps = getAverageTps(finalTokenCount);
                    renderFinalAssistantStats(statsEl, {
                        modelName: data.modelName || data.model_name || assistantModelName,
                        costTime: elapsed,
                        tokenCount: finalTokenCount,
                        tps: finalTps
                    });
                    if (data.messageId) {
                        apiFetch(API_BASE + '/chat/stats', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ sessionId: requestSessionId, messageId: data.messageId, costTime: elapsed, tps: finalTps })
                        }).catch(() => {});
                    }
                    const err = new Error(data.detail || data.error);
                    err.persistedContent = data.content || '';
                    err.messageId = data.messageId || null;
                    err.tokenCount = finalTokenCount;
                    err.costTime = elapsed;
                    err.tps = finalTps;
                    throw err;
                }
                if (data.messageId) window.Pivot.legacy.setMessageActionId?.(aiMsgEl, data.messageId);
                if (data.content) {
                    enqueueStreamContent(data.content);
                }
            }
        });

        while (!sseParser.isDone()) {
            const { done, value } = await reader.read();
            if (done) {
                sseParser.write(decoder.decode());
                sseParser.end();
                break;
            }
            sseParser.write(decoder.decode(value, { stream: true }));
            if (isViewingRequestSession()) window.Pivot.moduleApi('chat.scroll')?.followBottomIfPinned?.(48);
        }
        await waitForLocalReplay();
        if (agentRunId) {
            if (isViewingRequestSession()) updateAssistantStatus('连续 Agent 已接管，任务会在后台继续执行');
            return;
        }
        if (replaceReplyId) {
            await window.Pivot.moduleApi('chat.replyVersions').finishRegeneration({ sessionId: requestSessionId,
                savedMessageId: savedAssistantMessageId, messageId: replaceReplyId, viewing: isViewingRequestSession(), owned: generations.owned(generation) });
            return;
        }
        if (awaitingMcpConsent) return;
        if (!hasRenderedPersistedAssistantContent) flushStreamRender();
        if (ephemeralVoice) window.Pivot?.moduleApi?.('chat.realtimeVoice')?.flushAssistantSpeech?.(fullAiContent, voiceSessionId);
        if (isViewingRequestSession()) window.Pivot.moduleApi('chat.scroll')?.followBottomIfPinned?.(48);

        const finalElapsed = getElapsedSeconds();
        const finalTps = getAverageTps();
        // 成功后的收尾记录失败时不应显示为聊天错误。
        try {
            if (!ephemeralVoice && !hasServerFinalStats) {
                await apiFetch(API_BASE + '/chat/stats', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: requestSessionId, messageId: savedAssistantMessageId, costTime: finalElapsed, tps: finalTps })
                });
            }
            if (!ephemeralVoice) await window.Pivot.legacy.refreshCurrentContextUsage?.(requestSessionId);
        } catch (statsError) { console.warn('更新会话统计失败', statsError); }

        const shouldRestoreVirtualizer = resumeVirtualizerAfterReply && savedAssistantMessageId && !ephemeralVoice && document.body?.dataset.activeWorkspace === 'chat' && isMessageContainerNearBottom(260);
        if (isViewingRequestSession() && (shouldRestoreVirtualizer || !isMessageContentInDocument(aiMsgEl) || (!shouldRegenerate && !isMessageContentInDocument(userMsgEl)))) {
            await selectSession(requestSessionId);
            if (isViewingRequestSession() && savedAssistantMessageId) aiMsgEl = document.querySelector(`.message.assistant[data-message-id="${savedAssistantMessageId}"] .message-content`) || aiMsgEl;
        } else if (!isViewingRequestSession()) {
            showToast('原会话的回答已生成完成，可切回查看。', 'info');
        }
        showTaskPromotionForResponse();
        
        // 结束时立即同步侧边栏（如果已由 message_saved 刷新则只做兜底，不再空等 1.5 秒）
        if (!ephemeralVoice && window.Pivot.legacy.loadSessions) {
            window.Pivot.legacy.loadSessions();
        }
    } catch (e) {
        if (localReplayTimer) clearTimeout(localReplayTimer);
        if (renderTimer) clearTimeout(renderTimer);
        const remainingStreamContent = pendingStreamChunks.join('');
        pendingStreamChunks = [];
        localReplayTimer = null;
        renderTimer = null;
        if (myController.signal.aborted || e.name === 'AbortError') {
            if (replaceReplyId) return;
            if (remainingStreamContent) {
                fullAiContent += remainingStreamContent;
                tokenUnits += estimateStreamingTokenUnits(remainingStreamContent);
                tokenCount = Math.ceil(tokenUnits / 2);
            }
            // 被新消息打断时不追加提示文字，干净截断即可
            if (!myController.pivotSupersededBySend) {
                const unclosedThought = fullAiContent.match(/<(thought|think|thinking)\b[^>]*>(?![\s\S]*<\/\1>)/i);
                if (unclosedThought) fullAiContent += `</${unclosedThought[1]}>`;
                fullAiContent += '\n\n[生成已中止，以上为未完成回复]';
            }
            if (textBody && isRequestMessageVisible()) applyAssistantMessageHtml(textBody, renderAiMessage(fullAiContent, false));
            if (isViewingRequestSession()) window.Pivot.moduleApi('chat.scroll')?.followBottomIfPinned?.(48);
        } else {
            if (e.messageId) window.Pivot.legacy.setMessageActionId?.(aiMsgEl, e.messageId);
            if (e.persistedContent) {
                fullAiContent = e.persistedContent;
                if (textBody && isRequestMessageVisible()) applyAssistantMessageHtml(textBody, renderAiMessage(fullAiContent, false));
            } else {
                terminalError = e.message || '生成失败';
                const retryable = !ephemeralVoice && e.retryable !== false && !['FORBIDDEN', 'INVALID_API_KEY', 'CONTENT_FILTERED'].includes(e.code);
                const retryFn = retryable && textBody && window.Pivot.moduleApi('chat.streaming')?.renderRetryableChatError;
                if (isRequestMessageVisible()) {
                    if (retryFn) retryFn(textBody, terminalError, { sessionId: requestSessionId, regenerateMessageId: Number(userMsgEl?.dataset?.messageId || options.regenerateMessageId || 0) || null, retryable: true });
                    else updateAssistantStatus(terminalError, 'error');
                }
            }
            if (isViewingRequestSession()) window.Pivot.moduleApi('chat.scroll')?.followBottomIfPinned?.(48);
            if (generations.owned(generation)) showToast(e.message, 'error');
        }
    } finally {
        if (reader) {
            try { await reader.cancel(); } catch (_e) { /* reader already closed */ }
            try { reader.releaseLock(); } catch (_e) { /* lock already released */ }
            reader = null;
        }
        generations.syncControls();
    }
}

async function continueMcpRouteMessage(messageId, routeOverrides = null, continuationKind = 'mcp_authorized') {
    const regenerateMessageId = Number.parseInt(messageId, 10);
    if (!Number.isSafeInteger(regenerateMessageId) || regenerateMessageId <= 0) {
        throw new Error('未找到可继续处理的原始消息。');
    }
    return window.Pivot.legacy.sendMessage({ regenerate: true, regenerateMessageId, routeOverrides, continuationKind });
}

window.Pivot.exposeModule('chat.execution', {
    stopVoiceRequest(id) { window.Pivot.moduleApi('chat.generations').stopVoiceRequest?.(id); },
    syncController() { currentAbortController = window.Pivot.moduleApi('chat.generations').controller?.() || null; },
    continueMcpRouteMessage,
    createTaskDraft: createChatTaskDraft
});
