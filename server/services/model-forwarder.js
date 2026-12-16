const axios = require('axios');
const { assertJsonOnlyPayload } = require('./safe-http-client');
const {
    assertSafeModelRuntimeUrl,
    createSafeModelHttpAgents
} = require('./model-adapter');
const { normalizeProviderRequestData } = require('./agent-provider-envelope');
const { coalesceSystemMessages, requiresSingleLeadingSystemMessage } = require('./model-response');
const { markThinkingControlUnsupported } = require('./models');
const { withTimeout, TimeoutError } = require('./concurrency');
const { getRuntimeSettingValue, RUNTIME_SETTING_KEYS } = require('./runtime-settings');

// 模型补全转发的默认超时（毫秒）。聊天链路对常规补全使用更长超时，按需在调用处覆盖。
const DEFAULT_FORWARD_TIMEOUT_MS = 180000;
const MAX_ERROR_STREAM_BYTES = 4096;

async function readErrorBodyForRetry(error) {
    const raw = error?.response?.data;
    if (!raw) return '';
    if (typeof raw === 'string') return raw;
    if (typeof raw.on === 'function') {
        const text = await require('./chat-errors').readStreamErrorDetail(raw, { maxLength: MAX_ERROR_STREAM_BYTES });
        // 回填解析后的错误体，避免下游错误处理器再次读取已排空的响应流。
        try {
            error.response.data = JSON.parse(text);
        } catch (_) {
            error.response.data = text;
        }
        return text;
    }
    try {
        return JSON.stringify(raw);
    } catch (_) {
        return String(raw);
    }
}

function detectRejectedThinkingField(providerData, status, errorText) {
    if (![400, 422].includes(Number(status))) return '';
    const text = String(errorText || '');
    const isFieldRejection = /unknown|unrecognized|extra[_ ]?forbidden|extra inputs|unexpected|unsupported|not (?:allowed|supported|permitted)|additional properties|invalid|不支持|未知|多余/i.test(text);
    if (!isFieldRejection) return '';
    if (Object.hasOwn(providerData, 'chat_template_kwargs') && /chat_template_kwargs|enable_thinking|reasoning_effort/i.test(text)) {
        return 'chat_template_kwargs';
    }
    if (Object.hasOwn(providerData, 'reasoning_effort') && /reasoning_effort|\breasoning\b/i.test(text)) {
        return 'reasoning_effort';
    }
    if (Object.hasOwn(providerData, 'reasoning') && /\breasoning\b/i.test(text)) {
        return 'reasoning';
    }
    if (Object.hasOwn(providerData, 'thinking') && /\bthinking\b/i.test(text)) {
        return 'thinking';
    }
    return '';
}

// 统一的上游模型补全转发：先做 SSRF/出网主机安全校验，再用受限 HTTP agent 发起 axios POST。
// 聊天（/api/chat）、OpenAI 兼容（/v1/chat/completions）与应用中心（公文写作）三处共用，
// 确保安全校验不会被遗漏、超时与禁用系统代理（proxy:false）等出站口径保持一致。
// 仅负责“发起请求并返回 axios 响应”；URL 构建、payload 组装、流式/非流式的响应消费由调用方处理。
async function forwardChatCompletion({
    modelCfg,
    user = null,
    url,
    data,
    headers,
    stream = false,
    timeout = DEFAULT_FORWARD_TIMEOUT_MS,
    signal = null,
    allowVideo = false,
    beforeProviderRequest
} = {}) {
    if (!modelCfg) throw new Error('模型转发失败：缺少必需的 modelCfg 配置');
    if (!url) throw new Error('模型转发失败：缺少必需的 url 地址');
    await assertSafeModelRuntimeUrl(modelCfg, url, user);
    const providerData = normalizeProviderRequestData(data, { allowVideo });
    // 最终转发兜底仅对 Qwen3.8 生效；Responses API 使用 input，不受该字段改写影响。
    if (requiresSingleLeadingSystemMessage(modelCfg) && Array.isArray(providerData?.messages)) {
        providerData.messages = coalesceSystemMessages(providerData.messages);
    }
    assertJsonOnlyPayload(providerData);
    const agents = createSafeModelHttpAgents(modelCfg, user);
    signal?.throwIfAborted?.();
    beforeProviderRequest?.();
    const send = payload => axios.post(url, payload, {
        headers,
        responseType: stream ? 'stream' : 'json',
        timeout,
        proxy: false,
        ...(allowVideo ? { maxRedirects: 0 } : {}),
        signal,
        ...agents
    });
    const hasThinkingField = providerData && typeof providerData === 'object'
        && (Object.hasOwn(providerData, 'chat_template_kwargs')
            || Object.hasOwn(providerData, 'thinking')
            || Object.hasOwn(providerData, 'reasoning_effort')
            || Object.hasOwn(providerData, 'reasoning'));
    try {
        return await send(providerData);
    } catch (error) {
        if (!hasThinkingField || signal?.aborted) throw error;
        const status = Number(error?.response?.status);
        if (![400, 422].includes(status)) throw error;
        const bodyText = await readErrorBodyForRetry(error);
        const rejectedField = detectRejectedThinkingField(providerData, status, `${error?.message || ''} ${bodyText}`);
        if (!rejectedField) throw error;
        markThinkingControlUnsupported(modelCfg, rejectedField);
        const fallbackData = { ...providerData };
        delete fallbackData[rejectedField];
        signal?.throwIfAborted?.();
        return await send(fallbackData);
    }
}

async function forwardOpenAICompletion(options) {
    if (options.stream) return forwardChatCompletion(options);
    const timeoutMs = getRuntimeSettingValue(RUNTIME_SETTING_KEYS.openaiNonStreamTimeoutMs);
    try {
        // 排队结束后才计时。兼容重发和读取完整 JSON 共用一次截止，客户端断开仍立即取消。
        return await withTimeout(deadline => forwardChatCompletion({
            ...options,
            timeout: timeoutMs,
            signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
        }), timeoutMs, '非流式模型请求');
    } catch (error) {
        if (!(error instanceof TimeoutError)) throw error;
        throw new TimeoutError(`模型未在 ${timeoutMs / 1000} 秒内返回完整结果，请缩短输出或联系管理员调整非流式超时。`, 'OPENAI_NON_STREAM_TIMEOUT');
    }
}

module.exports = { forwardChatCompletion, forwardOpenAICompletion, DEFAULT_FORWARD_TIMEOUT_MS };
