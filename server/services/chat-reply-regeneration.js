'use strict';

const { getReplyTarget } = require('../repositories/chat-reply-versions');

async function prepareReplyRegeneration(body, state) {
    const messageId = Number(body.replaceReplyId);
    if (!state.regenerate || !Number.isSafeInteger(messageId) || messageId <= 0 || !body.clientRequestId
        || state.continuationKind || state.ephemeralVoice || state.chatMode !== 'normal') {
        return { error: '重答参数无效，请从原回复重新发起。', code: 'CHAT_REPLY_INVALID' };
    }
    const target = await getReplyTarget({ messageId, sessionId: state.sessionId, userId: state.userId });
    if (!target?.user_message_id) return { error: '未找到可重答的原回复。', code: 'CHAT_REPLY_NOT_FOUND' };

    state.replyTarget = target;
    state.regenerateMessageId = target.user_message_id;
    state.mcpEnabled = false;
    state.routeOverrides = { ...state.routeOverrides, excludeTools: true };
    if (target.knowledge_scope) {
        state.ragScope = target.knowledge_scope;
        state.routeOverrides.excludeRag = target.knowledge_scope.cleared === true;
        state.ragEnabled = !state.routeOverrides.excludeRag;
        state.ragPreference = state.ragEnabled ? 'enabled' : 'disabled';
    }
    return null;
}

module.exports = { prepareReplyRegeneration };
