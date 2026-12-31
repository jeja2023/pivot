'use strict';

const crypto = require('crypto');
const repository = require('../repositories/chat-conversation-turns');
const { sessionToolPreference } = require('./chat-request-constraints');
const { resolveChatProject } = require('./chat-preference-context');
const { writeChatErrorSse } = require('./chat-errors');

function chatTurnOutcome(code) {
    if (code === 'CHAT_SESSION_DELETED') return { status: 'cancelled', code };
    if (code === 'CHAT_CANCELLED') return { status: 'interrupted', code };
    return { status: 'error', code };
}

function setChatAuditOutcome(audit, code) {
    if (!audit || audit.closed) return;
    const { status } = chatTurnOutcome(code);
    audit.cancelled = status === 'cancelled';
    audit.interrupted = status === 'interrupted';
    audit.failed = status === 'error';
    audit.reason = audit.interrupted ? 'USER_STOPPED' : code;
}

// 只有业务定义的错误码可以直接展示。数据库等底层错误只在运行日志中记录原因码。
function chatReplyFailure({ code }, fallback = 'CHAT_SAVE_FAILED') {
    if (code === 'CHAT_SESSION_DELETED') return { code, error: '会话已删除，停止生成并放弃保存。', retryable: false };
    if (code === 'CHAT_CANCELLED') return { code, error: '生成已中止', retryable: true };
    if (code === 'CHAT_REQUEST_CHANGED') return { code, error: '原提问或生成状态已变化，请刷新会话。', retryable: false };
    if (code === 'CHAT_REPLY_CHANGED') return { code, error: '原回复已更新或移除，请刷新会话后再试。', retryable: false };
    if (code === 'CHAT_EDIT_CHANGED') return { code, error: '会话历史已变化，请刷新后重新编辑。', retryable: false };
    return { code: fallback, error: fallback === 'CHAT_SAVE_FAILED' ? '回复保存失败，请稍后重试。' : '回复处理失败，请稍后重试。', retryable: true };
}

function notifyTurn(turn) {
    if (turn?.resumable) require('./realtime-events').publishUserEvent(turn.user_id, 'chat.turn_state', {
        sessionId: turn.session_id, requestId: turn.request_key, status: turn.status
    });
}

async function beginChatTurn({ req, res, state, modelCfg, writeSse, onStopRequested }) {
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
        ...(state.candidateReply ? { candidateReply: true } : {}),
        ...(state.editMessageId ? { editMessageId: state.editMessageId } : {}),
        content: state.modelContent, modelId: modelCfg.id, mode: state.chatMode, ragScope: state.ragScope, routeOverrides: state.routeOverrides, mcpToolAllowlist: state.mcpToolAllowlist, ragEnabled: state.ragEnabled, mcpEnabled: state.mcpEnabled
    })).digest('hex');
    const turn = await repository.claimTurn({
        toolPreference: !state.regenerate && !state.editMessageId && state.chatMode === 'normal'
            ? sessionToolPreference(state.modelContent) : '',
        userId: state.userId,
        sessionId: state.sessionId,
        requestKey,
        inputHash,
        content: state.modelContent,
        modelId: modelCfg.id,
        usageRecordedSeparately: true,
        editMessageId: state.editMessageId,
        resumable: state.resumable,
        existingUserMessageId: state.regenerate ? state.regenerationUserMessageId : null
    });
    if (!state.regenerate && (!state.editMessageId || (turn.replay && turn.assistant_message_id))) {
        writeSse(JSON.stringify({ type: 'message_saved', role: 'user', messageId: Number(turn.user_message_id), requestId: requestKey }));
    }
    if (turn.replay || turn.busy) {
        if (turn.assistant_message_id) {
            const message = await repository.replayTurn(turn, req.user);
            const outcome = typeof turn.outcome === 'string' ? JSON.parse(turn.outcome) : turn.outcome || {};
            if (!message) {
                writeSse(JSON.stringify({ error: '该回答已移除。', code: 'CHAT_REPLY_NOT_FOUND', retryable: false }));
            } else if (outcome.status === 'interrupted' || outcome.status === 'error') {
                const generation = require('./agent-validators').parseJsonObject(message.route_metadata)?.generation;
                const partial = outcome.status === 'interrupted';
                const code = outcome.code || generation?.code || (partial ? 'MODEL_STREAM_INTERRUPTED' : 'CHAT_ERROR');
                const error = code === 'MODEL_EMPTY_RESPONSE' ? '模型返回空回复' : partial ? '此前生成中断，以下为未完成回复。' : '此前请求未成功。';
                writeSse(JSON.stringify({ type: 'assistant_error', error, code, partial, retryable: code !== 'CONTENT_FILTERED',
                    messageId: message.id, content: message.content }));
            } else {
                writeSse(JSON.stringify({ type: 'message_saved', role: 'assistant', messageId: message.id, content: message.content }));
            }
        } else if (turn.outcome?.candidateId) writeSse(JSON.stringify({ type: 'candidate_saved', candidateId: turn.outcome.candidateId }));
        else if (turn.run_id) writeSse(JSON.stringify({ type: 'agent_handoff', runId: turn.run_id, automatic: true, message: '已恢复这项任务的处理状态。' }));
        else writeSse(JSON.stringify({ error: '同一请求正在处理中，请稍后刷新会话查看。', code: 'CHAT_REQUEST_IN_PROGRESS' }));
        writeSse('[DONE]');
        return { ...turn, handled: true };
    }
    let renewingTurn = false;
    const timer = setInterval(() => {
        if (renewingTurn || turn.releasing || turn.status !== 'processing') return;
        renewingTurn = true;
        Promise.resolve(repository.renewTurn(turn))
            .catch(error => req.log.warn({ code: error.code }, '聊天请求租约续期失败'))
            .finally(() => { renewingTurn = false; });
    }, 30000);
    timer.unref?.();
    let checking = false;
    const stopTimer = turn.resumable ? setInterval(async () => {
        if (checking || turn.stopCode || turn.status !== 'processing') return;
        checking = true;
        try {
            const row = await repository.readTurnStopRequest(turn);
            if (turn.status !== 'processing' || turn.releasing || (row && row.status !== 'processing')) return;
            if (!row || row.session_deleted || row.stop_requested) {
                turn.stopCode = !row ? 'CHAT_REQUEST_CHANGED' : row.session_deleted ? 'CHAT_SESSION_DELETED' : 'CHAT_CANCELLED';
                onStopRequested?.(turn.stopCode);
            }
        } catch (error) { req.log.warn({ code: error.code }, '检查停止生成状态失败'); }
        finally { checking = false; }
    }, 1500) : null;
    stopTimer?.unref?.();
    turn.finishDelivery = () => {
        clearInterval(timer);
        clearInterval(stopTimer);
    };
    notifyTurn(turn);
    res.once('close', () => {
        if (turn.resumable && !res.writableEnded) return;
        turn.finishDelivery();
        // 已交接/完成/失败/释放的回合立即释放租约，避免中途报错把原 clientRequestId 锁死 2 分钟。
        if (['completed', 'handed_off', 'interrupted', 'released'].includes(turn.status)) {
            repository.releaseTurn(turn).catch(error => req.log.warn({ code: error.code }, '聊天请求租约释放失败'));
        }
    });
    return turn;
}

async function releaseChatTurn(turn, log = null, outcome = null) {
    if (!turn || turn.handled) return;
    turn.releasing ||= (async () => {
        try {
            // 停止可能发生在模型连接建立前，此时还没有流结束回调。
            const terminal = await outcome || (turn.stopCode && chatTurnOutcome(turn.stopCode));
            if (terminal && turn.status === 'processing') await repository.updateTurn(turn, { status: 'interrupted', outcome: terminal });
            await repository.releaseTurn(turn);
            if (turn.status === 'processing') turn.status = 'interrupted';
        } catch (error) {
            log?.warn?.({ code: error?.code, turnId: turn.id }, '释放聊天回合租约失败');
        } finally {
            turn.finishDelivery?.();
            notifyTurn(turn);
        }
    })();
    return turn.releasing;
}

async function disconnectedOutcome(turn, log, persistence) {
    try {
        await persistence;
    } catch (error) {
        if (error.name !== 'AbortError') return chatTurnOutcome(chatReplyFailure(error).code);
    }
    // 还没有公开正文时不会进入保存事务，断连本身也不能证明用户删除了会话。
    if (turn?.status !== 'processing' || turn.handled) return null;
    try {
        const row = await repository.readTurnStopRequest(turn);
        if (row?.session_deleted) return chatTurnOutcome('CHAT_SESSION_DELETED');
    } catch (error) {
        log.warn({ code: error.code }, '断连后暂时无法确认会话状态，按连接中断记录');
    }
    return null;
}

async function releaseDisconnectedTurn(turn, req, persistence) {
    const audit = req.operationAudit;
    // 提前登记释放，避免上游取消回调抢先释放租约，丢失正在核对的删除原因。
    const outcome = disconnectedOutcome(turn, req.log, persistence).then(result => {
        if (result?.status === 'cancelled') setChatAuditOutcome(audit, result.code);
        return result;
    });
    await releaseChatTurn(turn, req.log, outcome);
    if (audit?.detached) audit.settle({ aborted: true });
}

async function settleReplyFailure(turn, { req, res, failure, fallback, persistError, finishTrace, writeSse, endResponse }) {
    const aborted = failure.name === 'AbortError' || failure.code === 'ERR_CANCELED';
    const payload = chatReplyFailure(aborted && turn?.stopCode ? { code: turn.stopCode } : failure, fallback);
    const outcome = chatTurnOutcome(payload.code);
    setChatAuditOutcome(req.operationAudit, payload.code);
    if (outcome.status === 'error') {
        req.log.error({ code: failure.code, reason: payload.code }, payload.code === 'CHAT_SAVE_FAILED' ? '回复保存失败' : '回复处理失败');
    }
    finishTrace(outcome.status === 'error' ? 'error' : 'closed', { phase: 'reply', code: payload.code });
    if (persistError && payload.code === 'CHAT_SAVE_FAILED') {
        await writeChatErrorSse({ ...persistError, ...payload, writeSse, persist: true, log: req.log, conversationTurnId: turn?.id,
            onPersisted: saved => settleChatTurnError(turn, { saved, code: payload.code, log: req.log }) });
    } else if (!res.destroyed && !res.writableEnded) {
        writeSse(JSON.stringify(payload));
    }
    await releaseChatTurn(turn, req.log, outcome);
    await endResponse();
}

async function settleChatTurnError(turn, { saved = null, code = '', log = null } = {}) {
    if (!turn || turn.handled) return;
    try {
        await repository.updateTurn(turn, {
            ...(saved?.messageId ? { assistant_message_id: saved.messageId } : {}),
            status: saved?.messageId ? 'completed' : 'interrupted',
            outcome: { status: 'error', code: code || 'CHAT_ERROR' }
        });
        await releaseChatTurn(turn, log);
    } catch (error) {
        log?.warn?.({ code: error?.code, turnId: turn.id }, '结清聊天失败回合租约失败');
    }
}

module.exports = { beginChatTurn, releaseChatTurn, settleChatTurnError, chatTurnOutcome, setChatAuditOutcome,
    releaseDisconnectedTurn, settleReplyFailure };
