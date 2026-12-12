'use strict';

const { StringDecoder } = require('node:string_decoder');
const { createInternalAgentScaffoldStreamFilter, createVisibleReasoningStreamFilter, sanitizeUserVisibleText } = require('../llm');
const { createProviderEventStateMachine, createSseEventParser, createStreamAccumulator } = require('../streaming');
const { extractModelTextFromRawResponse } = require('./chat-route-helpers');

const MAX_JSON_CAPTURE_CHARS = 2_000_000;

function chatStreamInterruption(provider, done, validJsonResponse = false) {
    const reason = String(provider.finishReason || '').toLowerCase();
    if (reason === 'content_filter' || reason === 'safety') {
        return { code: 'CONTENT_FILTERED', error: '模型按内容策略停止生成', retryable: false };
    }
    if (reason === 'length' || reason === 'max_tokens' || provider.status === 'incomplete') {
        return { code: 'MODEL_STREAM_INCOMPLETE', error: '模型在回答完成前停止，以上为已生成内容', retryable: true };
    }
    if (provider.status === 'failed') return { code: 'MODEL_STREAM_ERROR', error: '模型生成中断', retryable: true };
    const complete = provider.protocol === 'responses' ? provider.status === 'completed'
        : (reason ? ['stop', 'end_turn', 'eos', 'eos_token', 'stop_sequence'].includes(reason) : done || validJsonResponse);
    return complete ? null : { code: 'MODEL_STREAM_INTERRUPTED', error: '模型连接在回答完成前中断，以上为已生成内容', retryable: true };
}

function createChatModelStream({ disableChatThinking, usage, writeContent, onJsonFallback }) {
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
    const writeFiltered = content => {
        const text = visible ? visible.push(content) : content;
        if (text) writeContent(text);
    };
    const accumulator = createStreamAccumulator({
        includeThoughtTags: keepThought,
        includeThoughtContent: keepThought,
        onSegment: usage.count,
        onContent(content) { writeFiltered(internal.push(content)); }
    });
    const parser = createSseEventParser({
        onData(payload) {
            let frame;
            try { frame = JSON.parse(payload); } catch (_) { frame = null; }
            if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
                terminalError ||= { code: 'MODEL_STREAM_INTERRUPTED', error: '模型响应数据不完整，以上为已生成内容', retryable: true };
                return;
            }
            sawFrame = true;
            raw = '';
            const state = provider.ingest(frame);
            if (state?.status === 'failed' || state?.status === 'incomplete'
                || ['content_filter', 'safety', 'length', 'max_tokens'].includes(state?.finishReason?.toLowerCase())) {
                terminalError ||= chatStreamInterruption(state, false);
            }
            accumulator.pushJson(frame);
            usage.observe(accumulator.getUsage());
        },
        onDone() { done = true; }
    });

    function push(chunk) {
        if (!sawFrame && !truncated) {
            const text = Buffer.isBuffer(chunk) ? jsonDecoder.write(chunk) : String(chunk || '');
            const remaining = MAX_JSON_CAPTURE_CHARS - raw.length;
            raw += text.slice(0, remaining);
            truncated = text.length > remaining;
        }
        parser.write(chunk);
    }

    function finish() {
        parser.end();
        let validJson = false;
        if (!sawFrame && !done && !truncated) {
            const { frame, content } = extractModelTextFromRawResponse(raw + jsonDecoder.end());
            if (frame) {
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

module.exports = { createChatModelStream };
