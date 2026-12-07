const { saveAssistantMessage, updateAssistantStats, updateLastAssistantStats } = require('./chat-messages');
const { maybeGenerateTitle } = require('./chat-title');
const { scheduleMemoryExtraction } = require('./long-term-memory');
const { logger } = require('../logger');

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
    conversationTurnId = null
}) {
    // 仅读取来源元数据而非整会话正文，避免单轮保存时重复全量扫描消息内容。
    const knowledgeHistory = require('./chat-knowledge-history');
    const previousMeta = await require('../repositories/sessions').listMessageKnowledgeMetadata(sessionId, userId);
    const previous = previousMeta.length ? await knowledgeHistory.presentKnowledgeMessages(previousMeta, user || { id: userId }) : [];
    const evidence = knowledgeHistory.collectMessageKnowledgeEvidence(previous);
    if (evidence) routeMetadata = { ...(routeMetadata || {}), knowledgeEvidence: require('./knowledge-evidence-lineage').mergeKnowledgeEvidence(evidence, routeMetadata?.rag?.knowledgeEvidence) };
    const assistantMessageResult = await saveAssistantMessage({
        sessionId,
        userId,
        content: assistantContent,
        tokenCount: assistantTokens,
        modelId: modelCfg.id,
        routeMetadata: routeMetadata ? JSON.stringify(routeMetadata) : null,
        conversationTurnId
    });
    const assistantMessageId = Number(assistantMessageResult?.lastInsertRowid || 0) || null;
    if (costTime !== null || tps !== null) {
        if (assistantMessageId) {
            await updateAssistantStats({ messageId: assistantMessageId, costTime, tps });
        } else {
            await updateLastAssistantStats({ sessionId, userId, costTime, tps });
        }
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
