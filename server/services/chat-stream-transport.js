'use strict';

const { readTypedEnv } = require('../config/env-registry');
const { trackModelRequest, modelDataReceived, adminStop } = require('./model-request-monitor');

// 只终止上游请求，保留对话自己的取消信号供错误和部分回复落库。
function trackChatStream(model, { user, taskId, signal, log, watchProgress = true }) {
    const options = { user, taskId, source: 'chat', signal };
    if (!watchProgress) return trackModelRequest(model, options);
    const controller = new AbortController();
    const modelId = model.id;
    const timeoutMs = readTypedEnv('PIVOT_CHAT_STREAM_STALL_MS');
    options.signal = AbortSignal.any([signal, controller.signal]);
    options.stall = {
        timeoutMs,
        onStall(modelRequestId) {
            const code = 'MODEL_STREAM_STALLED';
            try {
                log?.warn?.({ modelId, modelRequestId, taskId, code, timeoutMs }, '对话模型持续无有效输出，停止本轮生成');
            } catch (_) { /* 日志不可用时仍须取消请求并释放并发名额。 */ }
            controller.abort(Object.assign(new Error('模型长时间未返回新内容，已停止本轮生成，请重试。'), { code }));
        }
    };
    return trackModelRequest(model, options);
}

function chatStreamStop(signal) {
    return signal.aborted && signal.reason?.code === 'MODEL_STREAM_STALLED' ? signal.reason : adminStop(signal);
}

// SSE 结束与 HTTP 断开是两个独立事件。完成后主动回收上游连接，忽略随后到达的 close/error。
function readChatStream({ stream, modelStream, monitored }) {
    const { signal } = monitored;
    return new Promise((resolve, reject) => {
        let settled = false;
        let usageTimer;
        function settle(error) {
            if (settled) return;
            settled = true;
            clearTimeout(usageTimer);
            signal.removeEventListener('abort', onAbort);
            stream.off('data', onData);
            if (!stream.readableEnded && !stream.destroyed) stream.destroy();
            if (error) reject(error);
            else resolve();
        }
        function onAbort() { settle(signal.reason); }
        function onData(chunk) {
            modelDataReceived(signal);
            let state;
            try { state = modelStream.push(chunk); }
            catch (error) { return settle(error); }
            if (state === 'terminal') return settle();
            // Chat Completions 的用量可能单独晚一帧到达。没有 [DONE] 时也只短暂等待一次。
            if (state === 'finishing' && !usageTimer) {
                monitored.stopWaiting();
                usageTimer = setTimeout(settle, 500);
                usageTimer.unref();
            }
        }
        function onClose() {
            if (usageTimer || stream.readableEnded) return settle();
            settle(Object.assign(new Error('模型连接意外关闭'), { code: 'STREAM_INTERRUPTED' }));
        }
        stream.once('error', error => {
            if (usageTimer && !signal.aborted) return settle();
            settle(error);
        });
        stream.once('end', () => settle());
        stream.once('close', onClose);
        if (signal.aborted) return onAbort();
        if (stream.destroyed || stream.readableEnded) return onClose();
        signal.addEventListener('abort', onAbort, { once: true });
        stream.on('data', onData);
    });
}

module.exports = { trackChatStream, chatStreamStop, readChatStream };
