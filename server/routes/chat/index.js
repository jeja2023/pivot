const { trackChatStream, chatStreamStop, readChatStream } = require('../../services/chat-stream-transport');
/* 对话接口路由 */
const express = require('express');
const { asyncHandler } = require('../../http');
const { aiSemaphore } = require('../../services/concurrency');
const {
    acquireModelCapacity,
    recordModelSuccess,
    recordModelFailure
} = require('../../services/model-runtime');
const { splitStreamTextForDisplay } = require('../../streaming');
const { createSseResponseWriter } = require('../../services/sse-response');
const { openChatModelStream } = require('../../services/model-stream-service');
const { createChatStreamUsage } = require('../../services/chat-stream-usage');
const { createChatModelStream } = require('../../services/chat-stream-completion');
const {
    buildChatQueueNotice,
    normalizeRegenerateFlag,
    resolveRagQueryContent
} = require('../../services/chat-route-helpers');
const {
    buildRagContextMessage,
    injectRagContextBeforeLatestUser,
    summarizeRagContextSources
} = require('../../services/chat-rag-context');
const { createChatRagResponseFlow } = require('../../services/chat-rag-grounding');
const { touchSession } = require('../../services/chat-messages');
const {
    buildPersistedChatErrorContent,
    handleEmptyChatResponse,
    normalizeChatError,
    readStreamErrorDetail,
    writeChatErrorSse
} = require('../../services/chat-errors');
const { handleUnsupportedChatVision } = require('../../services/chat-vision');
const {
    buildFallbackDataQueryInput,
    detectStrongDataQueryIntent,
    filterMcpToolsForChatIntent,
    filterMcpToolsForPlanner
} = require('../../services/chat-mcp-context');
const { createObservabilityTrace, withObservabilitySpan } = require('../../services/observability');
const { buildChatRequestState, validateChatPreflight } = require('../../services/chat-preflight');
const { prepareReplyRegeneration } = require('../../services/chat-reply-regeneration');
const { hasChatVideoAttachment, resolveChatVideo } = require('../../services/chat-video');
const { assembleChatContext } = require('../../services/chat-context-assembler');
const { buildRouteMetadata } = require('../../services/semantic-router');
const { persistFinalChatResponse } = require('../../services/chat-response-persistence');
const { persistAssistantTurn } = require('../../services/chat-persistence');
const { createRetainedChatResponse } = require('../../services/chat-response-retention');
const { runs: { createAgentRun } } = require('../../services/agent-runtime');
const { createChatAgentHandoff } = require('../../services/chat-agent-handoff');
const { assertChatPresentationMaterials } = require('../../services/chat-presentation-materials');
const { requestedPresentationFormats } = require('../../services/task-display-title');
const { beginChatTurn, releaseChatTurn, settleChatTurnError, chatTurnOutcome,
    setChatAuditOutcome, releaseDisconnectedTurn, settleReplyFailure } = require('../../services/chat-turn-ledger');
const conversationTurns = require('../../repositories/chat-conversation-turns');
const { decideAutomaticChatExecution, handleAutomaticTaskControl, applyAutomaticExecutionDecision } = require('../../services/chat-auto-execution-handler');
const { MAX_CHAT_AGENT_GOAL_LENGTH } = require('../../services/agent-validators');
const { resolveExistingChatTaskAction } = require('../../services/chat-existing-task-control');
const { getChatAutoRouteConfig, getChatExecutionPolicy } = require('../../services/chat-route-config');
const sessionsRepository = require('../../repositories/sessions');
const {
    assertActiveAgentVoiceSession
} = require('../../services/agent-voice-sessions');
const { registerChatAuxiliaryRoutes } = require('./auxiliary');
const { controlVoiceSessionAgentRun } = require('./voice-task-control');
const { registerChatRequestLocalBridge } = require('./local-bridge');
const { applyChatToolRestrictions } = require('../../services/chat-route-correction');

const SLOW_CHAT_TRACE_MS = Math.max(Number.parseInt(process.env.PIVOT_SLOW_CHAT_MS || '45000', 10) || 45000, 1000);
const {
    appendStreamedChartsToAssistantContent,
    buildAssistantSpeedStats,
    createChartSseCapture,
    applyChatLanguageInstruction,
    applyChatNoThinkSoftSwitch
} = require('./helpers');

function createChatRouter({
    authMiddleware,
    chatLimiter,
    logAction,
    retrieveContext,
    isRagEnabled,
    publicUrl = '',
    agentExecutionEnabled = undefined,
    autoExecutionEnabled = undefined,
    legacyAutomationEnabled = undefined,
    autoAgent = undefined,
    agentRunFactory = createAgentRun
}) {
    const router = express.Router();

    const readAgentExecutionEnabled = () => {
        if (typeof agentExecutionEnabled === 'function') return agentExecutionEnabled() === true;
        if (agentExecutionEnabled !== undefined && agentExecutionEnabled !== null) return agentExecutionEnabled === true;
        return typeof autoAgent === 'function' ? autoAgent() === true : autoAgent === true;
    };
    const readChatExecutionPolicy = routeConfig => getChatExecutionPolicy({
        agentExecutionEnabled: readAgentExecutionEnabled(),
        autoExecutionEnabled: typeof autoExecutionEnabled === 'function' ? autoExecutionEnabled() : (autoExecutionEnabled ?? routeConfig.autoExecutionEnabled)
    }, { ...routeConfig, legacyAutomationEnabled: legacyAutomationEnabled ?? routeConfig.legacyAutomationEnabled });

    registerChatAuxiliaryRoutes(router, {
        authMiddleware,
        logAction,
        readChatExecutionPolicy
    });

    router.post('/chat', authMiddleware, chatLimiter, asyncHandler(async (req, res) => {
        const chatState = buildChatRequestState(req);
        let {
            regenerate,
            mcpEnabled,
            ragEnabled,
            sessionId,
            modelId,
            userId,
            modelContent,
            visibleContent,
            mcpToolAllowlist,
            ragScope,
            chatMode,
            regenerateMessageId,
            continuationKind,
            ephemeralVoice,
            voiceSessionId
        } = chatState;
        if (continuationKind === 'task_fallback_direct') {
            chatMode = 'normal';
            chatState.chatMode = 'normal';
        }
        const routeConfig = getChatAutoRouteConfig();
        const {
            agentExecutionEnabled: agentExecutionAllowed,
            autoExecutionEnabled: autoExecutionAllowed,
            chatGenericAgentEnabled,
            legacyAutomationEnabled: legacyAutomationAllowed
        } = readChatExecutionPolicy(routeConfig);
        let regenerationUserMessageId = null;
        let userMessagePersisted = false;
        const isReplyReplacement = req.body?.replaceReplyId != null;
        const isCandidate = isReplyReplacement && req.body.candidateReply === true;
        const isEdit = req.body?.editMessageId != null;
        const stagesHistoryChange = isEdit || isReplyReplacement;
        const shouldPersistError = () => !stagesHistoryChange && (userMessagePersisted || regenerate);
        const chatTrace = createObservabilityTrace({
            type: 'chat',
            source: 'api.chat',
            thresholdMs: SLOW_CHAT_TRACE_MS,
            message: 'Chat generation trace',
            details: { sessionId, userId, modelId, regenerate, mcpEnabled, ragEnabled, chatMode }
        });
        let chatTraceStatus = 'open';
        const finishChatTrace = (status = 'closed', details = {}) => {
            chatTraceStatus = status;
            if (status === 'error' && (details.code || !req.operationAudit?.reason)) {
                setChatAuditOutcome(req.operationAudit, details.code || conversationTurn?.stopCode || 'CHAT_ERROR');
            }
            return chatTrace.finish({
                status,
                severity: status === 'error' ? 'warning' : 'info',
                message: status === 'error' ? 'Chat generation failed' : 'Chat generation completed',
                details
            });
        };
        let conversationTurn = null;
        let retainPreserveThought = false;
        let readCurrentModelUsage = () => null;
        let historyKnowledgeEvidence = null;
        let activeResponseStream = null;
        let releaseActiveSlots = () => {};
        let settleResponseResources = () => {};
        let stopActiveStream = null;
        let finalizingFinalReply = false;
        const explicitStopController = new AbortController();
        const canDetach = () => conversationTurn?.resumable && !conversationTurn.handled;
        const isDisconnected = () => !canDetach() && (res.destroyed || res.writableEnded);
        const endResponse = async () => {
            if (conversationTurn?.lease_token && !conversationTurn.handled) await releaseChatTurn(conversationTurn, req.log);
            settleResponseResources();
            if (!res.destroyed && !res.writableEnded) res.end();
            else req.operationAudit?.settle?.({ aborted: !canDetach() });
        };
        const completedTools = new Set();
        const persistAssistantResponse = createRetainedChatResponse({ res, enabled: !ephemeralVoice && !stagesHistoryChange, preserveThought: () => retainPreserveThought, keepAfterDisconnect: canDetach, log: req.log,
            options: () => ({ sessionId, userId, userMessageId, modelCfg, user: req.user, visibleContent, modelUsage: readCurrentModelUsage() }), persist: async options => {
            if (ephemeralVoice) return { assistantMessageResult: null, assistantMessageId: null };
            const routeMetadata = { ...(options.routeMetadata || {}), ...(options.modelUsage ? { modelUsage: options.modelUsage } : {}) };
            if (completedTools.size) routeMetadata.completedTools = [...completedTools];
            // 进入最终完整回复落库阶段后，仅响应用户显式停止/会话删除信号，不再因客户端瞬断回滚已完整生成的回答。
            const persistSignal = finalizingFinalReply && !options.interrupted ? explicitStopController.signal : abortController.signal;
            const result = await persistAssistantTurn({ ...options, projectId: chatState.projectId || '', routeMetadata,
                ...(isReplyReplacement ? { skipTitleGeneration: true, replyReplacement: { target: chatState.replyTarget, turn: conversationTurn, signal: persistSignal, candidate: isCandidate } } : {}),
                ...(isEdit ? { skipTitleGeneration: true, editedTurn: { turn: conversationTurn, prompt: modelContent, signal: persistSignal } } : {}),
                historyKnowledgeEvidence,
                conversationTurnId: conversationTurn?.id || null, turn: conversationTurn, signal: persistSignal,
                usageRecordedSeparately: true, scheduleContextCompaction: !regenerate && !options.interrupted });
            if (isEdit && result.assistantMessageResult?.userMessageId) {
                writeSse(JSON.stringify({ type: 'message_saved', role: 'user', messageId: result.assistantMessageResult.userMessageId, requestId: req.body.clientRequestId }));
            }
            if (result.candidateId) writeSse(JSON.stringify({ type: 'candidate_saved', candidateId: result.candidateId }));
            await conversationTurns.updateTurn(conversationTurn, { assistant_message_id: result.assistantMessageId, status: 'completed', outcome: { ...(result.candidateId ? { candidateId: result.candidateId } : {}),
                ...(options.interrupted ? { status: 'interrupted', partial: true, code: options.routeMetadata?.generation?.code } : {}), durationMs: Date.now() - chatState.timing.startedAt, firstContentMs: chatState.timing.firstContentMs, routerModelCalls: chatState.intentDecision?.modelCalls || 0, totalTokens: options.modelUsage?.totalTokens ?? null } });
            return result;
        } });
        const abortController = new AbortController();
        const onClientDisconnect = () => {
            if (!finalizingFinalReply) {
                try { abortController.abort(); } catch (_) {}
            }
            try { activeResponseStream?.destroy?.(); } catch (_) {}
        };
        res.once('close', () => {
            if (!res.writableEnded) {
                if (canDetach()) return;
                onClientDisconnect();
                releaseActiveSlots();
                void releaseDisconnectedTurn(conversationTurn, req, persistAssistantResponse.settled());
            }
            finishChatTrace(chatTraceStatus === 'open' ? 'closed' : chatTraceStatus, { writableEnded: res.writableEnded });
        });

        req.log.info({ sessionId, userId, modelId, regenerate, continuationKind, contentLength: modelContent.length }, '处理对话请求');

        const sse = createSseResponseWriter(res, { contentType: 'text/event-stream; charset=utf-8' });

        const chartSseCapture = createChartSseCapture(payload => sse.isWritable() ? sse.writeData(payload) : Boolean(canDetach()));
        const streamedChartSpecs = chartSseCapture.streamedChartSpecs;
        const writeSse = (payload) => {
            if (res.writableEnded) return;
            let event = payload;
            if (typeof payload === 'string') {
                try { event = payload[0] === '{' ? JSON.parse(payload) : null; } catch (_) { event = null; }
            }
            if (!chartSseCapture.writeSse(payload, event)) return;
            if (event?.type === 'mcp' && event.status === 'done' && event.actionName && completedTools.size < 12) {
                completedTools.add(String(event.actionName).slice(0, 120));
            }
            persistAssistantResponse.capture(payload, event);
            if (chatState.timing.firstContentMs === null && !event?.type && !event?.error && event?.content) {
                chatState.timing.firstContentMs = Date.now() - chatState.timing.startedAt;
            }
        };

        const endReplyFailure = (failure, { fallback, persistError } = {}) => settleReplyFailure(conversationTurn, {
            req, res, failure, fallback, persistError, finishTrace: finishChatTrace, writeSse, endResponse
        });

        // 重新生成请求不会再次提交 user content。先从当前用户自己的会话
        // 中解析最近一条用户消息，使它与普通发送拥有相同的 Agent 上下文。
        if (isEdit) {
            const editMessageId = Number(req.body.editMessageId);
            if (!Number.isSafeInteger(editMessageId) || editMessageId <= 0 || !req.body.clientRequestId || !modelContent
                || regenerate || isReplyReplacement || ephemeralVoice || continuationKind || chatMode !== 'normal') {
                writeSse(JSON.stringify({ error: '编辑重发参数无效，请从原提问重试。', code: 'CHAT_EDIT_INVALID' }));
                return endResponse();
            }
            chatState.editMessageId = editMessageId;
            chatState.mcpEnabled = mcpEnabled = false;
            chatState.routeOverrides = { ...chatState.routeOverrides, excludeTools: true };
        }
        if (isReplyReplacement) {
            const error = await prepareReplyRegeneration(req.body, chatState);
            if (error) {
                writeSse(JSON.stringify(error));
                return endResponse();
            }
            ({ regenerateMessageId, mcpEnabled, ragEnabled, ragScope } = chatState);
            chatState.candidateReply = isCandidate;
        }
        if (regenerate && sessionId) {
            try {
                const sourceMessage = await sessionsRepository.getRegenerationSource(sessionId, userId, regenerateMessageId);
                if (sourceMessage) {
                    regenerationUserMessageId = Number(sourceMessage.id || 0) || null;
                    chatState.regenerationUserMessageId = regenerationUserMessageId;
                    modelContent = typeof sourceMessage.content === 'string'
                        ? sourceMessage.content.trim()
                        : String(sourceMessage.content || '').trim();
                    visibleContent = modelContent;
                    chatState.content = modelContent;
                    chatState.displayContent = visibleContent;
                    chatState.modelContent = modelContent;
                    chatState.visibleContent = visibleContent;
                }
            } catch (error) {
                req.log.error({ sessionId, userId, err: error.message }, '重新生成读取原用户消息失败');
                writeSse(JSON.stringify({ error: '无法读取待重新生成的用户消息', code: 'REGENERATE_SOURCE_UNAVAILABLE' }));
                return endResponse();
            }
        }

        const writeQueueNotice = (scope, info) => writeSse(JSON.stringify(buildChatQueueNotice(scope, info)));

        sse.writeComment('stream-ready');

        if (chatMode === 'agent' && !chatGenericAgentEnabled) {
            writeSse(JSON.stringify({
                error: '聊天内通用任务入口已收口，请直接发送普通问答，或通过「＋ → 打开应用」与「自动化」工作台处理。',
                code: 'AGENT_EXECUTION_DISABLED',
                chatMode: 'normal'
            }));
            finishChatTrace('completed', { mode: 'agent_disabled' });
            return endResponse();
        }

        if (ephemeralVoice) {
            if (regenerate || chatMode !== 'normal' || mcpEnabled || ragEnabled || !voiceSessionId) {
                writeSse(JSON.stringify({ error: '临时语音仅支持活动语音会话中的普通无工具对话。', code: 'EPHEMERAL_VOICE_INVALID' }));
                return endResponse();
            }
            try {
                await assertActiveAgentVoiceSession(req.user, voiceSessionId, sessionId);
            } catch (error) {
                writeSse(JSON.stringify({ error: error.message || '临时语音会话不可用。', code: error.code || 'EPHEMERAL_VOICE_UNAVAILABLE' }));
                return endResponse();
            }
        }

        // --- 业务逻辑检查 ---
        const hasVideo = hasChatVideoAttachment(modelContent);
        const newMessage = !regenerate && !stagesHistoryChange && !ephemeralVoice && chatMode !== 'agent';
        const taskControl = newMessage
            ? await resolveExistingChatTaskAction({ prompt: modelContent, sessionId, userId, requestKey: req.body?.clientRequestId,
                legacyAutomationEnabled: autoExecutionAllowed && chatState.autoRouteEnabled })
            : null;
        const preflight = await withObservabilitySpan(chatTrace, 'preflight', () => validateChatPreflight({
            state: chatState,
            taskControl: Boolean(taskControl),
            user: req.user,
            req,
            logAction
        }), { modelId });
        if (preflight.error) {
            writeSse(JSON.stringify(preflight.error));
            return endResponse();
        }
        if (regenerate && !regenerationUserMessageId) {
            writeSse(JSON.stringify({ error: '没有可重新生成的用户消息', code: 'REGENERATE_SOURCE_NOT_FOUND' }));
            return endResponse();
        }
        const { modelCfg } = preflight;
        let chatVideo = null;
        if (hasVideo && !taskControl) {
            if (ephemeralVoice || chatMode !== 'normal') {
                writeSse(JSON.stringify({ error: '视频附件请在普通对话中发送。', code: 'CHAT_VIDEO_MODE_UNSUPPORTED' }));
                return endResponse();
            }
            try {
                chatVideo = await resolveChatVideo({ content: modelContent, model: modelCfg, userId, sessionId, signal: abortController.signal });
            } catch (error) {
                if (abortController.signal.aborted) return endResponse();
                const expected = error.code?.startsWith('CHAT_VIDEO_') || error.code?.startsWith('AI_QUEUE_');
                if (!expected) req.log.warn({ code: error.code, modelId: modelCfg.id }, '读取视频附件失败');
                writeSse(JSON.stringify({
                    error: expected ? error.message : '暂时无法读取视频附件，请稍后重试。',
                    code: expected ? error.code : 'CHAT_VIDEO_UNAVAILABLE'
                }));
                return endResponse();
            }
        }
        if (chatMode === 'agent' && (modelContent.length < 4 || modelContent.length > MAX_CHAT_AGENT_GOAL_LENGTH)) {
            writeSse(JSON.stringify({
                error: modelContent.length > MAX_CHAT_AGENT_GOAL_LENGTH
                    ? `Agent 执行消息不能超过 ${MAX_CHAT_AGENT_GOAL_LENGTH} 个字符，请拆分任务后重试。`
                    : 'Agent 执行需要至少 4 个字符的明确目标。',
                code: modelContent.length > MAX_CHAT_AGENT_GOAL_LENGTH ? 'AGENT_GOAL_TOO_LONG' : 'AGENT_GOAL_TOO_SHORT',
                chatMode: 'agent'
            }));
            finishChatTrace('completed', { mode: 'agent_validation' });
            return endResponse();
        }
        let userMessageId = regenerationUserMessageId;
        try {
            chatState.resumable = req.body.resumeOnDisconnect === true && !regenerate && !isEdit && !ephemeralVoice
                && !mcpEnabled && !taskControl && chatMode === 'normal';
            conversationTurn = await beginChatTurn({ req, res, state: chatState, modelCfg, writeSse, onStopRequested(code) {
                if (abortController.signal.aborted) return;
                setChatAuditOutcome(req.operationAudit, code);
                stopActiveStream?.(code);
                onClientDisconnect();
            } });
            if (abortController.signal.aborted) return endResponse();
            if (conversationTurn?.id && req.operationAudit) {
                req.operationAudit.operationId = conversationTurn.id;
                req.operationAudit.deferOnDisconnect = () => canDetach() || (!conversationTurn.handled && conversationTurn.status === 'processing');
                require('../../services/request-context').getRequestContext().operationId = conversationTurn.id;
            }
            if (conversationTurn?.handled) return endResponse();
            mcpEnabled = applyChatToolRestrictions(chatState, conversationTurn?.sessionToolsDisabled ?? preflight.session?.chat_tools_disabled);
            if (mcpEnabled && !taskControl) {
                const localBridgeDevice = registerChatRequestLocalBridge(req);
                if (localBridgeDevice) {
                    req.log.info({ deviceId: localBridgeDevice.deviceId, grants: localBridgeDevice.grants }, '聊天请求已同步桌面端本机执行器');
                }
            }
            if (conversationTurn?.user_message_id) {
                userMessageId = Number(conversationTurn.user_message_id);
                userMessagePersisted = true;
            }
        } catch (error) {
            const schemaUnavailable = ['42703', '42P01', '42P10'].includes(error.code);
            if (schemaUnavailable) req.log.error({ code: error.code }, '聊天数据库结构不完整，需要执行版本化修复');
            writeSse(JSON.stringify({ error: schemaUnavailable ? '聊天数据库升级尚未完成，请管理员更新服务并执行数据库修复后重试。' : error.message,
                code: schemaUnavailable ? 'CHAT_SCHEMA_UNAVAILABLE' : error.code || 'CHAT_REQUEST_UNAVAILABLE' }));
            return endResponse();
        }
        try {
        const mcpAuthorized = mcpEnabled;
        let knowledgeSelection;
        try {
            if (!taskControl) knowledgeSelection = await require('../../services/chat-knowledge-selection').resolveChatKnowledgeSelection(chatState, req.user, userMessageId);
            if (knowledgeSelection && !knowledgeSelection.scope.cleared) {
                ragScope = knowledgeSelection.scope;
                chatState.ragScope = ragScope;
                chatState.continuesKnowledgeScope = knowledgeSelection.inherited || knowledgeSelection.sameScope;
            }
        } catch (error) {
            await releaseChatTurn(conversationTurn, req.log, { status: 'error', code: error.code || 'KNOWLEDGE_SCOPE_DENIED' });
            writeSse(JSON.stringify({ error: error.message, code: error.code || 'KNOWLEDGE_SCOPE_DENIED' }));
            writeSse('[DONE]');
            return endResponse();
        }
        let decisionTenant;
        chatState.getDecisionTenantId = () => decisionTenant ??= Promise.resolve(req.user.tenant_id || require('../../services/enterprise-access').getPrimaryTenantId(userId));
        const observeOnly = !routeConfig.enabled || routeConfig.shadowMode || !chatState.autoRouteEnabled;
        let automaticExecution = taskControl || (stagesHistoryChange || chatVideo ? { action: 'direct_answer', reasonCode: stagesHistoryChange ? 'history_revision' : 'video_attachment' } : await decideAutomaticChatExecution({
            routeOverrides: chatState.routeOverrides, mcpToolAllowlist, requestScope: chatState.requestScope, getDecisionTenantId: chatState.getDecisionTenantId,
            regenerate, ephemeralVoice, chatMode, agentExecutionAllowed,
            autoExecutionEnabled: chatState.autoRouteEnabled && autoExecutionAllowed, legacyAutomationEnabled: legacyAutomationAllowed, observeOnly, modelContent,
            maxGoalLength: MAX_CHAT_AGENT_GOAL_LENGTH, sessionId, userId,
            user: req.user, userMessageId, modelCfg, signal: abortController.signal,
            projectId: chatState.projectId, writeSse, sessionsRepository, log: req.log
        }));
        if (chatState.routeOverrides?.excludeTools && ['continue_run', 'agent_run'].includes(automaticExecution.action)) {
            automaticExecution = { action: 'clarify', reasonCode: 'tools_excluded', question: '工具调用已关闭，未启动或续接任务。需要恢复时，请说“重新允许使用工具”。' };
        }
        automaticExecution.projectId = chatState.projectId;
        automaticExecution.modelId = modelCfg.id;
        if (knowledgeSelection) automaticExecution.knowledgeScope = knowledgeSelection.scope;
        await conversationTurns.updateTurnDecision(conversationTurn, automaticExecution);
        ({ mcpEnabled, ragEnabled } = applyAutomaticExecutionDecision(chatState, automaticExecution, routeConfig));
        if (automaticExecution.action === 'agent_run') {
            writeSse(JSON.stringify({
                type: 'route',
                status: 'automatic_execution',
                message: automaticExecution.application === 'presentations' ? '正在启动 PPT 制作任务。' : '已识别为明确任务，正在建立受控执行。',
                execution: {
                    mode: 'automatic',
                    reasonCode: automaticExecution.reasonCode,
                    confidence: automaticExecution.confidence
                }
            }));
        }

        await touchSession(sessionId);
        const controlResult = await handleAutomaticTaskControl({
            routeOverrides: chatState.routeOverrides, rawKnowledgeOverrides: chatState.rawKnowledgeOverrides, mcpToolAllowlist,
            decision: automaticExecution,
            sessionId,
            userId,
            user: req.user,
            userMessageId,
            modelCfg,
            visibleContent,
            persistAssistantResponse,
            writeSse,
            finishChatTrace,
            turn: conversationTurn,
            projectId: chatState.projectId,
            modelContent,
            sessionsRepository,
            signal: abortController.signal,
            log: req.log
        });
        automaticExecution = controlResult.decision || automaticExecution;
        if (controlResult.handled) return endResponse();
        chatState.intentDecision = automaticExecution;
        await conversationTurns.updateTurnDecision(conversationTurn, automaticExecution);
        if (automaticExecution.action === 'plan_only') {
            chatState.mcpEnabled = mcpEnabled = false;
            chatState.ragEnabled = ragEnabled = false;
            chatState.routeOverrides = { ...chatState.routeOverrides, excludeTools: true, excludeRag: true };
        }
        const audit = continuationKind === 'mcp_authorized'
            ? { action: '工具授权后继续处理', detail: `用户授权工具库后继续处理会话: ${sessionId}` }
            : continuationKind === 'mcp_skipped'
                ? { action: '跳过工具后继续回答', detail: `用户选择直接回答后继续处理会话: ${sessionId}` }
                : continuationKind === 'task_fallback_direct'
                    ? { action: '任务失败转普通问答重试', detail: `任务失败后改用普通问答重试会话: ${sessionId}` }
                    : { action: regenerate ? '重新生成回答' : '发送消息', detail: `${regenerate ? '重新生成' : '发送消息到'}会话: ${sessionId}` };
        logAction(req, audit.action, audit.detail, { result: 'accepted', objectType: 'sessions', objectId: sessionId,
            operationId: conversationTurn?.id, immediate: true });

        const useChatAgent = !chatState.routeOverrides?.excludeTools && (chatMode === 'agent' || automaticExecution.action === 'agent_run');
        const chatDocument = !useChatAgent && !ephemeralVoice && !automaticExecution.textOnlyFallback
            && (require('../../services/chat-presentation-intent').chatPresentationIntent(modelContent) === 'slides'
                || require('../../services/chat-office-intent').chatOfficeIntent(modelContent));
        if (chatDocument || (useChatAgent && (['presentations', 'mindmaps', 'official-writing'].includes(automaticExecution.application) || requestedPresentationFormats(modelContent).length))) {
            try { await assertChatPresentationMaterials(modelContent, userId, sessionId); }
            catch (error) {
                const incomplete = error.code === 'CHAT_PPT_INCOMPLETE_MATERIAL';
                const message = incomplete ? error.message : '暂时无法核对附件材料，请稍后重试。';
                const code = incomplete ? error.code : 'CHAT_PPT_MATERIAL_UNAVAILABLE';
                await writeChatErrorSse({ writeSse, sessionId, userId, modelId: modelCfg.id, error: message,
                    statusCode: incomplete ? 422 : 503, code, retryable: !incomplete, persist: userMessagePersisted, log: req.log,
                    onPersisted: saved => conversationTurns.updateTurn(conversationTurn, { assistant_message_id: saved.messageId,
                        status: 'completed', outcome: { status: 'error', code } }) });
                finishChatTrace('error', { mode: 'presentation_materials', code });
                return endResponse();
            }
        }

        if (await handleUnsupportedChatVision({ state: chatState, modelCfg, application: automaticExecution.application,
            user: req.user, userMessageId, turn: conversationTurn, persist: persistAssistantResponse, writeSse,
            log: req.log, audit: (action, detail) => logAction(req, action, detail) })) return endResponse();

        // 显式 Agent 请求保持兼容。在普通对话中，
        // 服务端高置信度决策可直接接入同一治理运行时，无需手动模式选择或指令。
        if (useChatAgent) {
            try {
                const sessionMessages = regenerate
                    ? await sessionsRepository.listContextMessages(sessionId, userId, { maxMessageId: regenerationUserMessageId })
                        .then(rows => require('../../services/chat-knowledge-history').presentKnowledgeMessages(rows, req.user))
                    : await sessionsRepository.listMessages(sessionId, userId, { maxMessageId: userMessageId });
                const handoff = await createChatAgentHandoff({
                    userId,
                    user: req.user,
                    sessionId,
                    userMessageId,
                    modelCfg,
                    modelContent,
                    visibleContent,
                    sessionMessages,
                    sessionSystemPrompt: sessionMessages.some(message => message.knowledge_access?.current === false) ? '' : preflight.session?.system_prompt || '',
                    mcpEnabled,
                    mcpToolAllowlist,
                    routeOverrides: chatState.routeOverrides,
                    ragEnabled,
                    ragScope,
                    retrieveContext,
                    isRagEnabled,
                    agentRunFactory,
                    automaticExecution,
                    turn: conversationTurn,
                    regenerate,
                    requestKey: req.body.clientRequestId || ''
                });
                const { run, agentContext } = handoff;
                await conversationTurns.updateTurn(conversationTurn, { run_id: run.id, conversation_task_id: run.metadata?.conversationTaskId || automaticExecution.conversationTaskId || run.id, status: 'handed_off' });
                if (agentContext.memoryCount > 0) {
                    writeSse(JSON.stringify({
                        type: 'memory',
                        status: 'hit',
                        message: `已检索到 ${agentContext.memoryCount} 条相关长期记忆`,
                        memoryCount: agentContext.memoryCount,
                        usageReasons: agentContext.memoryUsageReasons || []
                    }));
                }
                if (ragEnabled) {
                    const sourceCount = Number(agentContext.ragSummary?.sourceCount || 0);
                    const citationCount = Number(agentContext.ragSummary?.citationCount || 0);
                    writeSse(JSON.stringify({
                        type: 'rag',
                        status: agentContext.ragContext ? 'hit' : 'empty',
                        message: agentContext.ragContext
                            ? `知识库已找到 ${sourceCount || citationCount || 1} 条相关资料，正在基于来源执行任务`
                            : '知识库未检索到足够相关内容，将按普通上下文继续',
                        sourceCount,
                        citationCount,
                        sources: agentContext.ragSummary?.sources || [],
                        citationKeys: agentContext.ragSummary?.citationKeys || []
                    }));
                }
                const automatic = automaticExecution.action === 'agent_run';
                finishChatTrace('completed', { mode: automatic ? 'automatic_agent_handoff' : 'agent_handoff', runId: run.id, modelId: modelCfg.id, reasonCode: automaticExecution.reasonCode });
                writeSse(JSON.stringify({
                    type: 'agent_handoff',
                    runId: run.id,
                    status: run.status,
                    automatic,
                    executionReason: automatic ? automaticExecution.reasonCode : 'explicit_agent_mode',
                    message: automatic
                        ? '已理解为需要持续处理的任务，正在受控执行。'
                        : '已切换为连续 Agent，任务会在后台继续执行。'
                }));
                writeSse('[DONE]');
                return endResponse();
            } catch (error) {
                req.log.error({ sessionId, userId, err: error.message }, '普通聊天 Agent 接管失败');
                await writeChatErrorSse({
                    writeSse, sessionId, userId, modelId: modelCfg.id, conversationTurnId: conversationTurn?.id || null,
                    error: '连续 Agent 启动失败', detail: error.message || '启动受控执行任务时发生内部错误，请稍后重试。',
                    code: error.code || 'AGENT_HANDOFF_FAILED', persist: shouldPersistError(), log: req.log,
                    onPersisted: saved => settleChatTurnError(conversationTurn, { saved, code: error.code || 'AGENT_HANDOFF_FAILED', log: req.log })
                });
                await releaseChatTurn(conversationTurn, req.log);
                finishChatTrace('error', { mode: 'agent_handoff', error: error.message });
                return endResponse();
            }
        }


        let monitored;
        let releaseCapacity;
        const releaseSemaphore = () => {
            monitored?.finish();
            releaseCapacity?.();
        };
        releaseActiveSlots = releaseSemaphore;


        const chatApproval = req.body.inlineToolApproval === true && mcpAuthorized && !stagesHistoryChange
            ? require('../../services/chat-tool-approval').createChatApproval({
                turn: conversationTurn, user: req.user, signal: abortController.signal, writeSse
            }) : null;
        const toolTurn = !stagesHistoryChange && await require('../../services/chat-direct-tools').resolveDirectToolTurn({
            chatApproval,
            state: chatState, user: req.user, userMessageId, mcpAuthorized, signal: abortController.signal, writeSse, log: req.log
        });
        const contextResult = toolTurn || await withObservabilitySpan(chatTrace, 'context_assembly', () => assembleChatContext({
            chatApproval,
            req,
            state: chatState,
            modelCfg,
            chatVideo,
            trace: chatTrace,
            session: preflight.session,
            retrieveContext,
            isRagEnabled,
            publicUrl,
            writeSse,
            releaseSemaphore,
            writeChatErrorSse,
            persistOnError: shouldPersistError(),
            maxMessageId: chatState.editMessageId || userMessageId,
            signal: abortController.signal
        }), { ragEnabled, mcpEnabled });
        if (contextResult.errorEnded) { await releaseChatTurn(conversationTurn, req.log); return endResponse(); }
        historyKnowledgeEvidence = contextResult.historyKnowledgeEvidence || null;
        let { visionHistory, disableChatThinking, routePlan } = contextResult;
        const directAnswer = toolTurn?.answer ?? contextResult.toolAnswer ?? contextResult.catalogAnswer;
        if (typeof directAnswer === 'string') {
            if (isCandidate || (stagesHistoryChange && contextResult.catalogUnavailable)) {
                const code = contextResult.catalogUnavailable ? 'CHAT_KNOWLEDGE_UNAVAILABLE' : 'CHAT_CANDIDATE_CATALOG';
                writeSse(JSON.stringify({ error: contextResult.catalogUnavailable ? directAnswer : '知识库目录由系统直接列出。请选择一条模型回答生成对比候选。', code }));
                await releaseChatTurn(conversationTurn, req.log, { status: 'error', code });
                return endResponse();
            }
            const mode = toolTurn || contextResult.toolAnswer ? 'direct_tool' : 'knowledge_catalog';
            try {
                const assistantContent = directAnswer;
                const { assistantMessageResult, assistantMessageId, sessionTitle } = await persistFinalChatResponse({
                    persistAssistantResponse, sessionId, userId, userMessageId, user: req.user, modelCfg,
                    visibleContent, assistantContent, assistantTokens: 0, costTime: 0, tokensPerSec: 0, routePlan,
                    providerUsage: null, asyncTitle: mode === 'direct_tool'
                });
                writeSse(JSON.stringify({ content: assistantContent }));
                writeSse(JSON.stringify({ type: 'message_saved', role: 'assistant', ephemeral: false,
                    messageId: assistantMessageId || assistantMessageResult?.lastInsertRowid, modelName: '', tokenCount: 0,
                    costTime: 0, tps: 0, content: assistantContent, routeMetadata: routePlan ? buildRouteMetadata(routePlan) : null, sessionTitle: sessionTitle || null }));
                finishChatTrace('completed', { mode });
                writeSse('[DONE]');
                return endResponse();
            } catch (error) {
                return endReplyFailure(error, { persistError: shouldPersistError() ? { sessionId, userId, modelId: modelCfg.id } : null });
            } finally {
                releaseSemaphore();
            }
        }
        if (contextResult.mcpConsentRequired) {
            releaseSemaphore();
            await releaseChatTurn(conversationTurn, req.log, { status: 'awaiting_consent' });
            finishChatTrace('completed', {
                mode: 'mcp_consent_required',
                toolCandidates: routePlan?.tools?.candidates?.length || 0
            });
            writeSse(JSON.stringify({
                type: 'mcp_consent_required',
                message: '发现可辅助本轮请求的工具。确认后会自动继续处理当前消息。',
                userMessageId,
                routeOverrides: routePlan?.overrides || {},
                routeMetadata: buildRouteMetadata(routePlan)
            }));
            writeSse('[DONE]');
            return endResponse();
        }

        // --- 进入并发控制 ---
        monitored = trackChatStream(modelCfg, {
            user: req.user, taskId: conversationTurn?.id || sessionId, signal: abortController.signal,
            log: req.log, watchProgress: chatMode === 'normal' && !ephemeralVoice
        });
        const modelSignal = monitored.signal;
        const endStoppedRequest = async () => {
            const { code, message } = modelSignal.reason;
            releaseSemaphore();
            await writeChatErrorSse({ writeSse, sessionId, userId, modelId: modelCfg.id, conversationTurnId: conversationTurn?.id || null,
                error: message, code, retryable: true, persist: shouldPersistError(), log: req.log,
                onPersisted: saved => settleChatTurnError(conversationTurn, { saved, code, log: req.log }) });
            await releaseChatTurn(conversationTurn, req.log, { status: 'error', code });
            finishChatTrace('error', { phase: 'model', code });
            return endResponse();
        };
        // 先校验并预留当日额度，再申请昂贵的 AI 推理槽位，避免持槽位空等配额/写队列磁盘刷盘。
        const streamModel = modelCfg.daily_token_limit > 0 && !(Number(modelCfg.max_tokens) > 0) ? { ...modelCfg, max_tokens: 1200 } : modelCfg;
        const inputEstimate = contextResult.budget?.inputTokensAfter ?? require('../../services/context-budget').estimateMessagesTokens(visionHistory);
        let releaseQuota = () => {};
        try {
            releaseQuota = await require('../../services/model-daily-quota').ensureModelQuota(req.user, streamModel, visionHistory, streamModel.max_tokens || 1200, { signal: modelSignal, inputEstimate });
        } catch (e) {
            releaseSemaphore();
            if (chatStreamStop(modelSignal)) return endStoppedRequest();
            if (e.code === 'REQUEST_ABORTED') { await releaseChatTurn(conversationTurn, req.log); return endResponse(); }
            const code = e.code || 'INSUFFICIENT_QUOTA';
            await writeChatErrorSse({ writeSse, sessionId, userId, modelId: modelCfg.id, conversationTurnId: conversationTurn?.id || null, error: e.message || '模型今日额度不足以继续调用，请提高额度或切换模型。', code, retryable: Number(e.status || 0) >= 500, persist: shouldPersistError(), log: req.log, onPersisted: saved => settleChatTurnError(conversationTurn, { saved, code, log: req.log }) });
            await releaseChatTurn(conversationTurn, req.log);
            return endResponse();
        }
        let queuedScope;
        try {
            releaseCapacity = await acquireModelCapacity(modelCfg, {
                signal: modelSignal,
                queueClass: monitored.queueClass,
                onQueued(scope, info) {
                    queuedScope = scope;
                    writeQueueNotice(scope, info);
                }
            });
            if (queuedScope) {
                const { active, max } = aiSemaphore.getStatus();
                writeQueueNotice(queuedScope, { status: 'ready', active, max });
            }
        } catch (e) {
            releaseQuota();
            releaseSemaphore();
            if (chatStreamStop(modelSignal)) return endStoppedRequest();
            if (e.code === 'REQUEST_ABORTED') { await releaseChatTurn(conversationTurn, req.log); return endResponse(); }
            const message = e.message || '模型服务当前繁忙，请稍后重试。';
            logAction(req, '模型服务繁忙', `${message} 会话: ${sessionId}`);
            await writeChatErrorSse({
                writeSse, sessionId, userId, modelId: modelCfg.id, conversationTurnId: conversationTurn?.id || null,
                error: message, code: e.code || 'AI_OVERLOADED', retryable: true,
                persist: shouldPersistError(), log: req.log,
                onPersisted: saved => settleChatTurnError(conversationTurn, { saved, code: e.code || 'AI_OVERLOADED', log: req.log })
            });
            await releaseChatTurn(conversationTurn, req.log);
            return endResponse();
        }

        try {
            retainPreserveThought = !disableChatThinking;
            const usage = createChatStreamUsage({ userId, modelId: modelCfg.id, inputEstimate, log: req.log });
            readCurrentModelUsage = usage.snapshot;
            let opening;
            let quotaSettled = false;
            const settleQuota = () => {
                if (quotaSettled) return;
                quotaSettled = true;
                const settlement = Promise.resolve(opening).catch(() => {}).then(() => usage.settle());
                void Promise.allSettled([settlement, persistAssistantResponse.settled()]).then(releaseQuota);
            };
            res.once('finish', settleQuota);
            res.once('close', () => { if (!canDetach()) settleQuota(); });
            settleResponseResources = settleQuota;
            if (isDisconnected()) { settleQuota(); releaseSemaphore(); await releaseChatTurn(conversationTurn, req.log); return; }
            const streamStartedAt = Date.now();
            opening = withObservabilitySpan(chatTrace, 'model_stream_open', () => openChatModelStream({
                modelCfg: streamModel, user: req.user, visionHistory, log: req.log, sessionId, userId, signal: modelSignal, thinkingEffort: chatState.thinkingEffort
            }), { modelId: modelCfg.id, messageCount: visionHistory.length }).then(result => {
                usage.accept();
                return result;
            });
            const { response } = await opening;
            activeResponseStream = response.data;
            if (abortController.signal.aborted || isDisconnected()) {
                activeResponseStream.destroy?.();
                releaseSemaphore();
                return endResponse();
            }

            const ragResponse = createChatRagResponseFlow({ contextResult, routePlan, modelCfg, user: req.user, userId, sessionId, question: modelContent, signal: abortController.signal, releaseSemaphore, writeSse, splitStreamTextForDisplay, log: req.log });
            const modelStream = createChatModelStream({
                disableChatThinking, usage, writeContent: ragResponse.writeContent, refreshStallTimer: monitored.progress,
                onJsonFallback: () => req.log.warn({ sessionId }, '上游未按 SSE 流式返回，已按完整 JSON 内容回放')
            });
            const endInterruptedStream = async ({ error, code, retryable = true, content = '' }) => {
                try {
                    const saved = await persistAssistantResponse.persistPartialOnError({ reasonText: error, code, retryable, writeSse });
                    if (!saved && stagesHistoryChange && content) {
                        writeSse(JSON.stringify({ type: 'assistant_error', error, code, retryable, partial: true, content }));
                    } else if (!saved && code === 'CHAT_CANCELLED') {
                        writeSse(JSON.stringify({ error: '生成已中止', code, retryable: true }));
                    } else if (!saved) {
                        await writeChatErrorSse({ writeSse, sessionId, userId, modelId: modelCfg.id,
                            conversationTurnId: conversationTurn?.id || null, error, code, retryable, persist: shouldPersistError(), log: req.log,
                            onPersisted: result => settleChatTurnError(conversationTurn, { saved: result, code, log: req.log }) });
                    }
                    await releaseChatTurn(conversationTurn, req.log, saved ? null : chatTurnOutcome(code));
                } catch (failure) {
                    return endReplyFailure(failure);
                }
                if (code === 'CHAT_CANCELLED') setChatAuditOutcome(req.operationAudit, code);
                finishChatTrace(code === 'CHAT_CANCELLED' ? 'closed' : 'error', { phase: 'stream', code });
                await sse.waitForDrain();
                await endResponse();
            };
            const cancelled = { error: '生成已中止，以上为未完成回复', code: 'CHAT_CANCELLED' };
            let settling = false;
            const claimSettlement = () => {
                if (settling) return false;
                settling = true;
                releaseSemaphore();
                return true;
            };
            stopActiveStream = code => {
                if (code === 'CHAT_CANCELLED' || code === 'CHAT_SESSION_DELETED') {
                    try { explicitStopController.abort(); } catch (_) {}
                }
                if (!claimSettlement()) return;
                if (code === 'CHAT_CANCELLED') void endInterruptedStream(cancelled);
                else void endReplyFailure({ code });
            };

            const finishStream = async (stop = null) => {
                if (!claimSettlement() || abortController.signal.aborted || isDisconnected()) return;
                let savingReply = false;
                try {
                    const final = modelStream.finish();
                    let { assistantContent } = final;
                    const { apiUsage, providerSnapshot } = final;
                    const interruption = stop ? { error: stop.message, code: stop.code } : final.interruption;
                    const modelUsage = await usage.settle();
                    abortController.signal.throwIfAborted();
                    if (interruption) {
                        // 知识库流有待核验内容时，只能留存真正发给客户端的片段。
                        await endInterruptedStream(interruption);
                        return;
                    }
                    if (await handleEmptyChatResponse({ content: assistantContent, charts: streamedChartSpecs, writeSse, sessionId, userId, modelCfg, persist: shouldPersistError(), log: req.log, res, release: releaseSemaphore, recordFailure: recordModelFailure, finishTrace: finishChatTrace, onPersisted: saved => settleChatTurnError(conversationTurn, { saved, code: 'MODEL_EMPTY_RESPONSE', log: req.log }) })) return endResponse();
                    const groundedRagAnswer = await ragResponse.ground(assistantContent);
                    abortController.signal.throwIfAborted();
                    if (isDisconnected()) return;
                    if (stagesHistoryChange && groundedRagAnswer.ragGrounding?.grounding?.accepted === false) {
                        await releaseChatTurn(conversationTurn, req.log, { status: 'error', code: 'CHAT_REPLY_GROUNDING_FAILED' });
                        writeSse(JSON.stringify({ error: '新回复未通过来源核验，已保留原回复。', code: 'CHAT_REPLY_GROUNDING_FAILED' }));
                        return endResponse();
                    }
                    assistantContent = groundedRagAnswer.assistantContent;
                    const ragGrounding = groundedRagAnswer.ragGrounding;
                    const endedAt = Date.now();
                    const stats = buildAssistantSpeedStats({
                        assistantContent, streamedChartSpecs, apiUsage, requestStartedAt: streamStartedAt, endedAt
                    });
                    assistantContent = stats.assistantContent;
                    const { assistantTokens, costTime, tokensPerSec } = stats;
                    savingReply = true;
                    finalizingFinalReply = true;
                    const { assistantMessageResult, assistantMessageId, sessionTitle } = await persistFinalChatResponse({
                        persistAssistantResponse, sessionId, userId, userMessageId, user: req.user, modelCfg,
                        visibleContent, assistantContent, assistantTokens, costTime, tokensPerSec, routePlan,
                        providerUsage: apiUsage || providerSnapshot.usage?.raw || null, modelUsage,
                        asyncTitle: !ephemeralVoice
                    });
                    savingReply = false;

                    await ragResponse.audit(assistantContent, ragGrounding, apiUsage || providerSnapshot.usage?.raw || {});

                    req.log.info({ length: assistantContent.length }, '生成结束');
                    recordModelSuccess(modelCfg, endedAt - streamStartedAt);
                    finishChatTrace('completed', {
                        modelId: modelCfg.id, assistantTokens, costTime, tps: tokensPerSec,
                        provider: { status: providerSnapshot.status, protocol: providerSnapshot.protocol, responseId: providerSnapshot.responseId, eventCount: providerSnapshot.eventCount, finishReason: providerSnapshot.finishReason, usage: providerSnapshot.usage }
                    });
                    writeSse(JSON.stringify({
                        type: 'message_saved', role: 'assistant', ephemeral: ephemeralVoice,
                        messageId: assistantMessageId || assistantMessageResult?.lastInsertRowid,
                        modelName: modelCfg.name || modelCfg.model_name || '',
                        tokenCount: assistantTokens, costTime, tps: tokensPerSec, content: assistantContent,
                        routeMetadata: { ...(routePlan ? buildRouteMetadata(routePlan) : {}), ...(modelUsage ? { modelUsage } : {}) },
                        ragGrounding: ragGrounding?.grounding || null, sessionTitle: sessionTitle || null
                    }));
                    writeSse('[DONE]');
                    await sse.waitForDrain();
                    await endResponse();
                    releaseSemaphore();
                } catch (e) {
                    if (isDisconnected()) return;
                    const aborted = e.name === 'AbortError' || e.code === 'ERR_CANCELED';
                    if (e.code === 'CHAT_CANCELLED' || (aborted && conversationTurn?.stopCode === 'CHAT_CANCELLED')) return endInterruptedStream(cancelled);
                    return endReplyFailure(e, { fallback: savingReply ? 'CHAT_SAVE_FAILED' : 'CHAT_FINALIZE_FAILED' });
                }
            };

            const failStream = err => {
                const stop = chatStreamStop(modelSignal);
                if (stop?.code === 'MODEL_STREAM_STALLED') return finishStream(stop);
                if (!claimSettlement() || abortController.signal.aborted || isDisconnected()) return;
                if (stop) return endInterruptedStream({ error: stop.message, code: stop.code });
                if (err.code === 'ECONNRESET' || err.message.includes('aborted')) req.log.warn('流传输提醒: 连接被重置或中止，但可能已完成大部分接收');
                else req.log.error({ err: err.message }, '流传输错误');
                recordModelFailure(modelCfg, err, { signal: abortController.signal });
                return endInterruptedStream({ error: '流传输中断，以上为已生成内容', code: err.code || 'STREAM_INTERRUPTED' });
            };
            return readChatStream({ stream: response.data, modelStream, monitored }).then(finishStream, failStream);
        } catch (e) {
            monitored.stopWaiting();
            if (chatStreamStop(modelSignal)) return endStoppedRequest();
            if (['INSUFFICIENT_QUOTA', 'MODEL_USAGE_RECOVERING', 'MODEL_USAGE_SNAPSHOT_BUSY', 'AI_QUEUE_FULL', 'AI_QUEUE_TIMEOUT'].includes(e.code)) {
                const quotaQueueBusy = e.code === 'AI_QUEUE_FULL' || e.code === 'AI_QUEUE_TIMEOUT';
                finishChatTrace('error', { phase: 'quota', code: e.code });
                await writeChatErrorSse({ writeSse, sessionId, userId, modelId: modelCfg.id, conversationTurnId: conversationTurn?.id || null,
                    error: e.message, code: e.code, statusCode: quotaQueueBusy ? 503 : e.statusCode || e.status,
                    ...(quotaQueueBusy ? { retryable: true } : {}), persist: false, log: req.log });
                await releaseChatTurn(conversationTurn, req.log, { status: 'error', code: e.code });
                releaseSemaphore();
                return endResponse();
            }
            if (abortController.signal.aborted || e.name === 'AbortError' || e.name === 'CanceledError' || e.code === 'ERR_CANCELED') {
                if (conversationTurn?.stopCode) {
                    releaseSemaphore();
                    return endReplyFailure({ code: conversationTurn.stopCode });
                }
                req.log.warn({ sessionId }, '客户端主动断开连接，已中止上游模型生成');
                finishChatTrace('closed', { aborted: true });
                await releaseChatTurn(conversationTurn, req.log);
                releaseSemaphore();
                if (!res.writableEnded) endResponse();
                return;
            }
            if (chatVideo) e.response?.data?.destroy?.();
            const errorData = chatVideo ? null : e.response?.data;
            const statusCode = e.response?.status;
            const requestError = chatVideo ? '视频模型请求失败' : e.message;
            recordModelFailure(modelCfg, chatVideo && e.response ? { code: e.code, response: { status: statusCode }, message: requestError } : e);
            req.log.error({ statusCode, err: requestError }, '模型响应错误');
            let streamErrorDetail = chatVideo ? '' : e.streamErrorDetail || '';
            if (!streamErrorDetail && errorData && typeof errorData.on === 'function') {
                streamErrorDetail = await readStreamErrorDetail(errorData);
                if (streamErrorDetail) req.log.error({ streamError: streamErrorDetail }, '模型流式报错详情');
            }
            let safeDetail = requestError;
            if (streamErrorDetail) safeDetail = streamErrorDetail;
            else if (errorData) {
                if (typeof errorData === 'string') safeDetail = errorData;
                else if (typeof errorData.on === 'function') safeDetail = '上游服务返回了流式错误，请检查 API 配置或余额';
                else { try { safeDetail = JSON.stringify(errorData); } catch (_) { safeDetail = '无法解析的错误对象'; } }
            }
            finishChatTrace('error', { phase: 'model_request', error: requestError, statusCode });
            await writeChatErrorSse({
                writeSse, sessionId, userId, modelId: modelCfg.id, conversationTurnId: conversationTurn?.id || null,
                error: '模型响应异常', detail: safeDetail, statusCode, persist: shouldPersistError(), log: req.log,
                onPersisted: saved => settleChatTurnError(conversationTurn, { saved, code: e.code || 'MODEL_REQUEST_ERROR', log: req.log })
            });
            await releaseChatTurn(conversationTurn, req.log);
            await endResponse();
            releaseSemaphore();
        }
        } catch (error) {
            releaseActiveSlots();
            if (conversationTurn?.stopCode && abortController.signal.aborted) return endReplyFailure({ code: conversationTurn.stopCode });
            await releaseChatTurn(conversationTurn, req.log, { status: 'error', code: error.code || 'CHAT_REQUEST_FAILED' });
            req.log.warn({ code: error.code }, '聊天请求处理失败');
            if (!isDisconnected()) writeSse(JSON.stringify({ error: '对话处理失败，请重试。', code: error.code || 'CHAT_REQUEST_FAILED', retryable: true }));
            await endResponse();
        }
    }));

    return router;
}

module.exports = {
    appendStreamedChartsToAssistantContent,
    applyChatLanguageInstruction,
    applyChatNoThinkSoftSwitch,
    buildAssistantSpeedStats,
    buildFallbackDataQueryInput,
    buildPersistedChatErrorContent,
    buildRagContextMessage,
    createChartSseCapture,
    createChatRouter,
    controlVoiceSessionAgentRun,
    detectStrongDataQueryIntent,
    filterMcpToolsForChatIntent,
    filterMcpToolsForPlanner,
    injectRagContextBeforeLatestUser,
    normalizeChatError,
    normalizeRegenerateFlag,
    resolveRagQueryContent,
    summarizeRagContextSources
};
