'use strict';

const { StringDecoder } = require('node:string_decoder');
const { createInternalAgentScaffoldStreamFilter, createVisibleReasoningStreamFilter, sanitizeUserVisibleText } = require('../llm');
const { createProviderEventStateMachine, createSseEventParser, createStreamAccumulator } = require('../streaming');
const { extractModelTextFromRawResponse } = require('./chat-route-helpers');

const MAX_JSON_CAPTURE_CHARS = 2_000_000;
const MAX_EARLY_JSON_CHARS = 16_384;
const ERROR_EVENTS = new Set(['error', 'response.error', 'response.failed', 'response.cancelled', 'response.canceled']);

function isErrorFrame(frame, eventName) {
    return ERROR_EVENTS.has(eventName) || ERROR_EVENTS.has(frame?.type)
        || frame?.error || frame?.response?.error || frame?.object === 'error'
        || ['error', 'failed', 'cancelled', 'canceled'].includes(frame?.status);
}

function chatStreamInterruption(provider, done, validJsonResponse = false) {
    const reason = String(provider.finishReason || '').toLowerCase();
    if (reason === 'content_filter' || reason === 'safety') {
        return { code: 'CONTENT_FILTERED', error: '模型按内容策略停止生成', retryable: false };
    }
    if (reason === 'length' || reason === 'max_tokens' || provider.status === 'incomplete') {
        return { code: 'MODEL_STREAM_INCOMPLETE', error: '模型在回答完成前停止，以上为已生成内容', retryable: true };
    }
    if (provider.status === 'failed' || ['error', 'failed', 'cancelled', 'canceled', 'aborted'].includes(reason)) {
        return { code: 'MODEL_STREAM_ERROR', error: '模型生成中断，请重试。', retryable: true };
    }
    const complete = provider.protocol === 'responses' ? provider.status === 'completed'
        : (reason ? ['stop', 'end_turn', 'eos', 'eos_token', 'stop_sequence'].includes(reason) : done || validJsonResponse);
    return complete ? null : { code: 'MODEL_STREAM_INTERRUPTED', error: '模型连接在回答完成前中断，以上为已生成内容', retryable: true };
}

// 兼容未提供结束原因的完整 JSON，显式拒绝、失败或未完成的响应不能覆盖原文。
function isCompleteTextResponse(data) {
    const choice = data?.choices?.[0];
    if (!data || isErrorFrame(data) || isErrorFrame(choice) || choice?.message?.refusal || data.incomplete_details
        || choice?.message?.tool_calls?.length || choice?.message?.function_call) return false;
    if ([data.status, data.response?.status, choice?.status].some(status => status && String(status).toLowerCase() !== 'completed')) return false;
    return !chatStreamInterruption({ finishReason: choice?.finish_reason || data.finish_reason }, false, true);
}

function createChatModelStream({ disableChatThinking, usage, writeContent, onJsonFallback, refreshStallTimer }) {
    const keepThought = !disableChatThinking;
    const internal = createInternalAgentScaffoldStreamFilter();
    const visible = keepThought ? null : createVisibleReasoningStreamFilter();
    const provider = createProviderEventStateMachine({ captureText: false, maxRecentEvents: 0 });
    const jsonDecoder = new StringDecoder('utf8');
    let raw = '';
    let truncated = false;
    let sawFrame = false;
    let done = false;
    let terminalError = null;
    let finishing = false;
    const writeFiltered = content => {
        const text = visible ? visible.push(content) : content;
        if (text) writeContent(text);
    };
    const accumulator = createStreamAccumulator({
        includeThoughtTags: keepThought,
        includeThoughtContent: keepThought,
        onSegment(text) {
            usage.count(text);
            if (text.trim()) refreshStallTimer?.();
        },
        onContent(content) { writeFiltered(internal.push(content)); }
    });
    const parser = createSseEventParser({
        onData(payload, eventName) {
            if (done || terminalError) return;
            if (['ping', 'keep-alive', 'heartbeat'].includes(eventName) || (!eventName && /^(?:ping|keep-alive|heartbeat)$/i.test(payload))) return;
            let frame;
            try { frame = JSON.parse(payload); } catch (_) { frame = null; }
            if (isErrorFrame(frame, eventName)) frame = { type: 'error', usage: frame?.usage || frame?.response?.usage };
            else if (!payload) return;
            if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
                terminalError = { code: 'MODEL_STREAM_INTERRUPTED', error: '模型响应数据不完整，以上为已生成内容', retryable: true };
                return;
            }
            sawFrame = true;
            raw = '';
            if (!frame.type && eventName.startsWith('response.')) frame.type = eventName;
            // 正文已结束，只接收尾部的用量或错误，不能追加迟到的正文。
            if (finishing && frame.type !== 'error') frame = { usage: frame.usage };
            // Responses 的思考摘要不进入正文累加器，也能证明模型仍在生成。
            if (frame.type === 'response.reasoning_summary_text.delta' && typeof frame.delta === 'string' && frame.delta.trim()) {
                refreshStallTimer?.();
            }
            const state = provider.ingest(frame);
            if (state.status === 'failed' || state.status === 'incomplete' || state.finishReason) {
                terminalError = chatStreamInterruption(state, false);
                finishing = !terminalError;
            }
            if (state.type === 'response.completed') done = true;
            if (terminalError?.code === 'MODEL_STREAM_ERROR') {
                usage.observe(state.usage?.raw);
                return;
            }
            accumulator.pushJson(frame);
            usage.observe(accumulator.getUsage());
        },
        onDone() { done = true; }
    });

    function push(chunk) {
        if (done || terminalError) return 'terminal';
        if (!sawFrame && !truncated) {
            const text = Buffer.isBuffer(chunk) ? jsonDecoder.write(chunk) : String(chunk || '');
            const remaining = MAX_JSON_CAPTURE_CHARS - raw.length;
            raw += text.slice(0, remaining);
            truncated = text.length > remaining;
            // 部分兼容端点用 HTTP 200 直接返回 JSON 并保持连接。限制提前解析的大小，避免反复解析长正文。
            if (raw.length <= MAX_EARLY_JSON_CHARS && text.trimEnd().endsWith('}') && /^\s*\{/.test(raw)) {
                const { frame } = extractModelTextFromRawResponse(raw);
                if (isErrorFrame(frame) || frame?.choices?.[0]?.finish_reason || ['completed', 'incomplete'].includes(frame?.status)) return 'terminal';
            }
        }
        parser.write(chunk);
        if (done || terminalError) return 'terminal';
        if (finishing) return 'finishing';
    }

    function finish() {
        parser.end();
        let validJson = false;
        if (!sawFrame && !done && !terminalError && !truncated) {
            const { frame, content } = extractModelTextFromRawResponse(raw + jsonDecoder.end());
            if (isErrorFrame(frame)) {
                provider.ingest({ type: 'error', usage: frame.usage });
            } else if (frame) {
                const status = String(frame.status || '');
                provider.ingest(status && Array.isArray(frame.output) ? { type: `response.${status}`, response: frame } : frame);
                validJson = Boolean(content) && (!status || status === 'completed');
                if (content) onJsonFallback?.();
                accumulator.pushJson(status === 'completed' && Array.isArray(frame.output) ? { type: 'response.completed', response: frame } : frame);
                if (content && !accumulator.getContent() && !['failed', 'incomplete'].includes(status)) {
                    accumulator.pushJson({ choices: [{ message: { content } }] });
                }
            }
        }
        accumulator.finish();
        writeFiltered(internal.finish());
        if (visible) {
            const remaining = visible.finish();
            if (remaining) writeContent(remaining);
        }
        const providerSnapshot = provider.finalize();
        const apiUsage = accumulator.getUsage() || providerSnapshot.usage?.raw || null;
        usage.observe(apiUsage);
        return { assistantContent: sanitizeUserVisibleText(accumulator.getContent(), { preserveThought: keepThought }),
            apiUsage, providerSnapshot, interruption: terminalError || chatStreamInterruption(providerSnapshot, done, validJson) };
    }

    return { push, finish };
}

module.exports = { createChatModelStream, isCompleteTextResponse };
