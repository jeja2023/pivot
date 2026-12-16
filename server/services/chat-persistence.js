const { saveAssistantMessage } = require('./chat-messages');
const { maybeGenerateTitle } = require('./chat-title');
const { scheduleMemoryExtraction } = require('./long-term-memory');
const { logger } = require('../logger');
const { mergeKnowledgeEvidence } = require('./knowledge-evidence-lineage');

async function persistAssistantTurn({
    sessionId,
    projectId = '',
    userId,
    userMessageId = null,
    user = null,
    modelCfg,
    visibleContent = '',
    assistantContent = '',
    assistantTokens = 0,
    costTime = null,
    tps = null,
    routeMetadata = null,
    skipMemoryExtraction = false,
    skipTitleGeneration = false,
    asyncTitle = false,
    historyKnowledgeEvidence = null,
    usageRecordedSeparately = false,
    conversationTurnId = null,
    replyReplacement = null,
    editedTurn = null,
    turn = null,
    interrupted = false,
    signal = null,
    scheduleContextCompaction = false
}) {
    // 继承本轮实际读取的历史证据。即使生成期间撤权，也保留引用，后续读取才能遮蔽旧正文。
    const evidence = mergeKnowledgeEvidence(historyKnowledgeEvidence, routeMetadata?.knowledgeEvidence, routeMetadata?.rag?.knowledgeEvidence);
    if (evidence) routeMetadata = { ...(routeMetadata || {}), knowledgeEvidence: evidence, knowledgeEvidenceVersion: 1 };
    const message = {
        sessionId,
        userId,
        content: assistantContent,
        tokenCount: assistantTokens,
        modelId: modelCfg.id,
        usageRecordedSeparately,
        costTime,
        tps,
        routeMetadata: routeMetadata ? JSON.stringify(routeMetadata) : null,
        conversationTurnId
    };
    if (replyReplacement?.candidate) {
        const candidateId = await require('../repositories/chat-reply-versions').saveReplyCandidate({
            ...message, ...replyReplacement,
            contextTokenCount: require('../llm').getStoredMessageContextTokens({ role: 'assistant', content: assistantContent, token_count: assistantTokens })
        });
        return { candidateId, assistantMessageId: null };
    }
    let assistantMessageResult;
    if (editedTurn) {
        assistantMessageResult = await require('../repositories/chat-edited-turns').commitEditedTurn({
            ...message, ...editedTurn, createdAt: require('../time').getBeijingTimestamp(),
            stats: { tokenCount: assistantTokens, costTime, tps,
                contextTokenCount: require('../llm').getStoredMessageContextTokens({ role: 'assistant', content: assistantContent, token_count: assistantTokens }) }
        });
        userMessageId = assistantMessageResult.userMessageId;
    } else if (replyReplacement) {
        assistantMessageResult = await require('../repositories/chat-reply-versions').replaceReply({
            ...message, ...replyReplacement, createdAt: require('../time').getBeijingTimestamp(),
            contextTokenCount: require('../llm').getStoredMessageContextTokens({ role: 'assistant', content: assistantContent, token_count: assistantTokens })
        });
    } else if (turn?.lease_token) {
        const { getStoredMessageContextTokens } = require('../llm');
        assistantMessageResult = await require('../repositories/chat-conversation-turns').saveClaimedReply(turn, {
            ...message, createdAt: require('../time').getBeijingTimestamp(),
            contextTokenCount: getStoredMessageContextTokens({ role: 'assistant', content: assistantContent, token_count: assistantTokens })
        }, { interrupted, interruptionCode: routeMetadata?.generation?.code, signal });
    } else {
        assistantMessageResult = await saveAssistantMessage(message);
    }
    const assistantMessageId = Number(assistantMessageResult?.lastInsertRowid || 0) || null;
    if (scheduleContextCompaction && assistantMessageId && modelCfg.id) {
        require('./chat-context-compaction').scheduleCompaction(sessionId, userId, modelCfg, user);
    }
    if (!skipMemoryExtraction) await scheduleMemoryExtraction({
        userId,
        sessionId,
        messageIds: [userMessageId, assistantMessageId].filter(Boolean),
        projectId,
        user,
        modelCfg
    }).catch(error => logger.warn({ sessionId, userId, code: error.code }, '自动记忆调度暂不可用，回答已保留'));

    let sessionTitle = null;
    if (!skipTitleGeneration) {
        if (asyncTitle) {
            // 后台异步生成标题，不再阻塞 message_saved 与 SSE 结束，完成后经实时事件推送前端刷新。
            void maybeGenerateTitle(sessionId, userId, visibleContent, assistantContent, modelCfg, user)
                .then(generated => {
                    if (!generated) return;
                    require('./realtime-events').publishUserEvent(userId, 'chat.session_title', {
                        sessionId: String(sessionId),
                        title: generated
                    });
                })
                .catch(error => logger.warn({ sessionId, userId, err: error?.message }, '后台异步生成会话标题失败'));
        } else {
            sessionTitle = await maybeGenerateTitle(sessionId, userId, visibleContent, assistantContent, modelCfg, user);
        }
    }
    return { assistantMessageResult, assistantMessageId, sessionTitle: sessionTitle || null };
}

module.exports = {
    persistAssistantTurn
};
