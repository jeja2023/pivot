'use strict';

const crypto = require('crypto');
const repository = require('../repositories/chat-conversation-turns');
const { resolveChatProject } = require('./chat-preference-context');

async function beginChatTurn({ req, res, state, modelCfg, writeSse }) {
    if (state.ephemeralVoice) return null;
    // 重新生成请求仅在显式携带 clientRequestId 且存在原用户消息时接入幂等租约，兼容无 key 的旧调用方。
    if (state.regenerate && (!req.body?.clientRequestId || !state.regenerationUserMessageId)) return null;
    state.projectId = (await resolveChatProject(req.user, state.sessionId, state.ragScope)).projectId;
    const requestKey = String(req.body.clientRequestId || crypto.randomUUID());
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestKey)) throw Object.assign(new Error('请求标识无效，请重新发送。'), { code: 'CHAT_REQUEST_INVALID' });
    const inputHash = crypto.createHash('sha256').update(JSON.stringify({
        regenerate: Boolean(state.regenerate),
        regenerationUserMessageId: state.regenerate ? Number(state.regenerationUserMessageId || 0) : null,
        ...(state.replyTarget ? { replaceReplyId: Number(state.replyTarget.id) } : {}),
        content: state.modelContent, modelId: modelCfg.id, mode: state.chatMode, ragScope: state.ragScope, routeOverrides: state.routeOverrides, mcpToolAllowlist: state.mcpToolAllowlist, ragEnabled: state.ragEnabled, mcpEnabled: state.mcpEnabled
    })).digest('hex');
    const turn = await repository.claimTurn({
        userId: state.userId,
        sessionId: state.sessionId,
        requestKey,
        inputHash,
        content: state.modelContent,
        modelId: modelCfg.id,
        usageRecordedSeparately: true,
        existingUserMessageId: state.regenerate ? state.regenerationUserMessageId : null
    });
    if (!state.regenerate) {
        writeSse(JSON.stringify({ type: 'message_saved', role: 'user', messageId: Number(turn.user_message_id), requestId: requestKey }));
    }
    if (turn.replay || turn.busy) {
        if (turn.assistant_message_id) {
            const message = await repository.replayTurn(turn, req.user);
            const outcome = typeof turn.outcome === 'string' ? JSON.parse(turn.outcome) : turn.outcome || {};
            if (outcome.status === 'error' && outcome.code === 'MODEL_EMPTY_RESPONSE' && message) {
                writeSse(JSON.stringify({ type: 'assistant_error', error: '模型返回空回复', code: outcome.code, retryable: true, messageId: message.id, content: message.content }));
            } else {
                writeSse(JSON.stringify({ type: 'message_saved', role: 'assistant', messageId: message?.id, content: message?.content || '该回答已移除。' }));
            }
        } else if (turn.run_id) writeSse(JSON.stringify({ type: 'agent_handoff', runId: turn.run_id, automatic: true, message: '已恢复这项任务的处理状态。' }));
        else writeSse(JSON.stringify({ error: '同一请求正在处理中，请稍后刷新会话查看。', code: 'CHAT_REQUEST_IN_PROGRESS' }));
        writeSse('[DONE]');
        return { ...turn, handled: true };
    }
    const timer = setInterval(() => { repository.renewTurn(turn).catch(error => req.log.warn({ code: error.code }, '聊天请求租约续期失败')); }, 30000);
    timer.unref?.();
    res.once('close', () => {
        clearInterval(timer);
        // 已交接/完成/失败/释放的回合立即释放租约，避免中途报错把原 clientRequestId 锁死 2 分钟。
        if (['completed', 'handed_off', 'failed', 'released'].includes(turn.status)) {
            repository.releaseTurn(turn).catch(error => req.log.warn({ code: error.code }, '聊天请求租约释放失败'));
        }
    });
    return turn;
}

async function releaseChatTurn(turn, log = null, outcome = null) {
    if (!turn || turn.handled) return;
    try {
        if (outcome) await repository.updateTurn(turn, { status: 'failed', outcome });
        else turn.status = 'released';
        await repository.releaseTurn(turn);
    } catch (error) {
        log?.warn?.({ code: error?.code, turnId: turn.id }, '释放聊天回合租约失败');
    }
}

async function settleChatTurnError(turn, { saved = null, code = '', log = null } = {}) {
    if (!turn || turn.handled) return;
    try {
        await repository.updateTurn(turn, {
            ...(saved?.messageId ? { assistant_message_id: saved.messageId } : {}),
            status: saved?.messageId ? 'completed' : 'failed',
            outcome: { status: 'error', code: code || 'CHAT_ERROR' }
        });
        await repository.releaseTurn(turn);
    } catch (error) {
        log?.warn?.({ code: error?.code, turnId: turn.id }, '结清聊天失败回合租约失败');
    }
}

module.exports = { beginChatTurn, releaseChatTurn, settleChatTurnError };
