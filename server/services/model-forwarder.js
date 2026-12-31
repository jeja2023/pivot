const { modelRequestSent, modelRequestFinished } = require('./model-request-monitor');
const axios = require('axios');
const { assertJsonOnlyPayload } = require('./safe-http-client');
const {
    assertSafeModelRuntimeUrl,
    createSafeModelHttpAgents
} = require('./model-adapter');
const { normalizeProviderRequestData } = require('./agent-provider-envelope');
const { coalesceSystemMessages, requiresSingleLeadingSystemMessage } = require('./model-response');
const { markThinkingControlUnsupported } = require('./models');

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
    signal = null,
    allowVideo = false,
    beforeProviderRequest,
    onProviderAttempt,
    allowCompatibilityRetry = true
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
    modelRequestSent(signal, stream);
    const send = async payload => {
        onProviderAttempt?.();
        const response = await axios.post(url, payload, {
            headers,
            responseType: stream ? 'stream' : 'json',
            // 转发层不设统一时限。调用方通过 signal 传递取消、任务停止、对话无进度或辅助步骤截止。
            timeout: 0,
            proxy: false,
            // 始终禁用自动重定向，防止恶意上游借 302/307 跳转到内网、回环或云元数据地址。
            maxRedirects: 0,
            signal,
            ...agents
        });
        if (!stream) modelRequestFinished(signal);
        else {
            const done = () => modelRequestFinished(signal);
            response.data.once('end', done);
            response.data.once('close', done);
        }
        return response;
    };
    const hasThinkingField = providerData && typeof providerData === 'object'
        && (Object.hasOwn(providerData, 'chat_template_kwargs')
            || Object.hasOwn(providerData, 'thinking')
            || Object.hasOwn(providerData, 'reasoning_effort')
            || Object.hasOwn(providerData, 'reasoning'));
    try {
        return await send(providerData);
    } catch (error) {
        if (!allowCompatibilityRetry || !hasThinkingField || signal?.aborted) throw error;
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

module.exports = { forwardChatCompletion };
