'use strict';

const { estimateTokens, sanitizeUserVisibleText } = require('../llm');

function closeUnclosedThoughtTags(text = '') {
    const source = String(text || '');
    const openMatch = source.match(/<(thought|think|thinking)\b[^>]*>(?![\s\S]*<\/\1>)/i);
    if (!openMatch) return source;
    return `${source}</${openMatch[1]}>`;
}

// 只保留已通过公开输出链路的正文；未核验的知识库回答、内部状态和工具参数不进入中止记录。
function createRetainedChatResponse({ res, enabled = true, preserveThought = false, keepAfterDisconnect = () => false, options, persist, log }) {
    let chunks = [];
    let closed = false;
    let persistence = null;
    const write = input => {
        if (!persistence) {
            persistence = Promise.resolve().then(() => persist(input)).then(result => {
                chunks = [];
                return result;
            }).catch(error => {
                if (!input.interrupted && (error.code === 'CHAT_CANCELLED' || error.name === 'AbortError')) persistence = null;
                throw error;
            });
        }
        return persistence;
    };
    const capture = (payload, parsedEvent) => {
        if (!enabled || closed || persistence) return;
        try {
            const event = parsedEvent !== undefined ? parsedEvent
                : (typeof payload === 'string' && payload.startsWith('{') ? JSON.parse(payload) : null);
            if (event && !event.type && !event.error && typeof event.content === 'string') chunks.push(event.content);
        } catch (_) { /* 非正文协议帧不参与部分回复恢复。 */ }
    };
    const readBufferedContent = () => {
        const keepThought = typeof preserveThought === 'function' ? Boolean(preserveThought()) : Boolean(preserveThought);
        const raw = chunks.join('');
        const cleaned = sanitizeUserVisibleText(raw, { preserveThought: keepThought }).trim();
        return keepThought ? closeUnclosedThoughtTags(cleaned) : cleaned;
    };
    const close = () => {
        if (keepAfterDisconnect() && !res.writableEnded) return;
        closed = true;
        res.removeListener('finish', finish);
        if (!enabled || res.writableEnded || persistence) { chunks = []; return; }
        const content = readBufferedContent();
        chunks = [];
        if (!content) return;
        const context = options();
        const assistantContent = `${content}\n\n[生成已中止，以上为未完成回复]`;
        write({ ...context, assistantContent, assistantTokens: estimateTokens(assistantContent), interrupted: true,
            skipMemoryExtraction: true, skipTitleGeneration: true, routeMetadata: { generation: { status: 'interrupted', partial: true } } })
            .catch(error => {
                if (error.code !== 'CHAT_SESSION_DELETED') log?.warn?.({ sessionId: context.sessionId, userId: context.userId, code: error.code }, '中止回复保存失败，用户已收到的正文暂未写入历史');
            });
    };
    // 流式超时或传输中断时若已有部分正文，复用同一持久化通道单次落库，避免丢正文或双写。
    const persistPartialOnError = async ({ reasonText = '连接中断，以上为已生成内容', code = 'MODEL_STREAM_ERROR', retryable = true, writeSse } = {}) => {
        if (!enabled || persistence) return null;
        const content = readBufferedContent();
        chunks = [];
        if (!content) return null;
        const context = options();
        const assistantContent = `${content}\n\n[${reasonText}]`;
        const assistantTokens = estimateTokens(assistantContent);
        const saved = await write({
            ...context,
            assistantContent,
            assistantTokens,
            interrupted: true,
            skipMemoryExtraction: true,
            skipTitleGeneration: true,
            routeMetadata: { generation: { status: 'interrupted', partial: true, code } }
        });
        if (typeof writeSse === 'function' && !res.writableEnded) {
            writeSse(JSON.stringify({
                type: 'assistant_error',
                error: reasonText,
                code,
                retryable,
                partial: true,
                content: assistantContent,
                messageId: saved?.assistantMessageId || saved?.assistantMessageResult?.lastInsertRowid || null,
                tokenCount: assistantTokens
            }));
        }
        return saved;
    };
    const finish = () => { closed = true; chunks = []; res.removeListener('close', close); };
    res.once('close', close);
    res.once('finish', finish);
    write.capture = capture;
    write.persistPartialOnError = persistPartialOnError;
    write.settled = () => persistence || Promise.resolve();
    return write;
}

module.exports = { closeUnclosedThoughtTags, createRetainedChatResponse };
