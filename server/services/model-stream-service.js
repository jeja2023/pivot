const { estimateMessagesTokens } = require('./context-budget');
const { getGlobalSamplingRuntimeConfig } = require('./runtime-settings');
const {
    buildModelHeaders,
    buildResponsesUrl,
    buildChatCompletionsUrl,
    convertChatMessagesToResponsesInput,
    normalizeModelBaseUrl,
    shouldUseResponsesApi
} = require('./model-adapter');
const { forwardChatCompletion } = require('./model-forwarder');
const { resolveEffectiveThinkingState, buildThinkingControlPayload, buildThinkingEffortPayload } = require('./models');
const { coalesceSystemMessages, requiresSingleLeadingSystemMessage } = require('./model-response');
const { getChatAutoRouteConfig } = require('./chat-route-config');
const { readStreamErrorDetail } = require('./chat-errors');

function buildChatPromptCache(modelCfg, { sessionId, userId, env = process.env } = {}) {
    const config = getChatAutoRouteConfig(env);
    if (!config.promptCacheEnabled || !sessionId || !userId || !modelCfg?.id) return null;
    return {
        prompt_cache_key: `pivot:chat:${Number(modelCfg.id)}:user:${Number(userId)}:session:${String(sessionId).slice(0, 128)}`,
        prompt_cache_options: { mode: 'implicit', ttl: config.promptCacheTtl }
    };
}

function isPromptCacheUnsupported(error, textDetail = '') {
    const status = Number(error?.response?.status || error?.status || 0);
    if (status !== 400) return false;
    let payloadText = typeof textDetail === 'string' ? textDetail : '';
    if (!payloadText) {
        const rawData = error?.response?.data;
        if (typeof rawData === 'string') {
            payloadText = rawData;
        } else if (rawData && typeof rawData === 'object' && typeof rawData.on !== 'function') {
            try {
                payloadText = JSON.stringify(rawData);
            } catch (_) {
                payloadText = '';
            }
        }
    }
    const detail = `${error?.message || ''} ${payloadText}`.toLowerCase();
    return /prompt_cache|cache[_ ]?(?:key|option|retention)|unknown.*cache|unsupported.*cache/.test(detail);
}

function buildChatRequestData(modelCfg, modelName, { thinkingEffort = '' } = {}) {
    const runtimeSampling = getGlobalSamplingRuntimeConfig();
    const requestData = {
        model: modelName,
        stream: true,
        temperature: modelCfg.temperature ?? runtimeSampling.temperature,
        top_p: runtimeSampling.topP,
        presence_penalty: runtimeSampling.presencePenalty,
        frequency_penalty: runtimeSampling.frequencyPenalty
    };
    if (modelCfg.max_tokens !== null && modelCfg.max_tokens !== undefined) {
        const numericMaxTokens = Number(modelCfg.max_tokens);
        if (Number.isFinite(numericMaxTokens) && numericMaxTokens > 0) {
            requestData.max_tokens = numericMaxTokens;
        }
    }
    // 只有管理员或本轮对话显式开启"思考"时才保留思维链，并按需附加思考档位（low / high / xhigh）；
    // 未开启时在模型端直接关闭，否则思考模型会重复输出并拖慢首字延迟。
    const effectiveThinking = resolveEffectiveThinkingState(modelCfg, thinkingEffort);
    if (!effectiveThinking.enabled) {
        Object.assign(requestData, buildThinkingControlPayload(modelCfg));
    } else if (effectiveThinking.effort) {
        Object.assign(requestData, buildThinkingEffortPayload(modelCfg, effectiveThinking.effort));
    }
    return requestData;
}

function normalizeChatStreamMessages(messages = [], modelCfg = {}) {
    return requiresSingleLeadingSystemMessage(modelCfg) ? coalesceSystemMessages(messages) : messages;
}

async function openChatModelStream({ modelCfg, user, visionHistory, log, sessionId, userId, signal = null, thinkingEffort = '' }) {
    const orderedVisionHistory = normalizeChatStreamMessages(visionHistory, modelCfg);
    const baseUrl = normalizeModelBaseUrl(modelCfg.url, { appendV1ForLocal: false });
    const modelName = modelCfg.model_name || 'default';
    const isResponsesApi = shouldUseResponsesApi(modelName, modelCfg);
    let targetUrl = isResponsesApi
        ? buildResponsesUrl(modelCfg.url, { appendV1ForLocal: false })
        : buildChatCompletionsUrl(modelCfg.url, { appendV1ForLocal: false });
    const headers = buildModelHeaders(modelCfg, { acceptJson: true });
    let requestData = buildChatRequestData(modelCfg, modelName, { thinkingEffort });
    const effectiveThinking = resolveEffectiveThinkingState(modelCfg, thinkingEffort);
    const promptCache = isResponsesApi ? buildChatPromptCache(modelCfg, { sessionId, userId }) : null;

    log.info({
        userId,
        model: modelCfg.name,
        modelName,
        targetUrl,
        mode: isResponsesApi ? 'Responses API' : 'Chat Completions API'
    }, '发起对话请求');
    log.info({
        sessionId,
        userId,
        modelId: modelCfg.id,
        estimatedInputTokens: estimateMessagesTokens(orderedVisionHistory)
    }, '准备发送模型请求');

    if (isResponsesApi) {
        log.info('正在建立连接 (Responses API, 流式)');
        const responsesHistory = convertChatMessagesToResponsesInput(orderedVisionHistory);
        const inputSummary = responsesHistory.map(m => ({
            role: m.role,
            contentType: Array.isArray(m.content) ? m.content.map(p => p.type).join('+') : 'text'
        }));
        log.info({ inputSummary }, '请求体结构');
        try {
            const responsesTemp = Number.isFinite(Number(modelCfg.temperature)) ? Number(modelCfg.temperature) : null;
            requestData = {
                model: modelName,
                stream: true,
                store: false,
                input: responsesHistory,
                ...(responsesTemp !== null ? { temperature: responsesTemp } : {}),
                ...(Number(modelCfg.max_tokens) > 0 ? { max_output_tokens: Number(modelCfg.max_tokens) } : {})
            };
            if (effectiveThinking.enabled && effectiveThinking.effort) {
                Object.assign(requestData, buildThinkingEffortPayload(modelCfg, effectiveThinking.effort, { api: 'responses' }));
            }
            if (promptCache) Object.assign(requestData, promptCache);
            const response = await forwardChatCompletion({
                modelCfg, user, url: targetUrl, headers,
                data: requestData, stream: true, timeout: 180000,
                signal
            });
            log.info('连接成功 (Responses API)');
            return { response, modelName, targetUrl, mode: 'responses', requestData };
        } catch (err) {
            const status = err.response?.status;
            let streamDetail = '';
            if (status === 400 && promptCache && err.response?.data && typeof err.response.data.on === 'function') {
                try {
                    streamDetail = await readStreamErrorDetail(err.response.data);
                    if (streamDetail) err.streamErrorDetail = streamDetail;
                } catch (_) {}
            }
            if (promptCache && isPromptCacheUnsupported(err, streamDetail)) {
                log.warn({ status }, '模型端点不支持 Prompt Cache，已在同一 Responses API 安全降级重试');
                delete requestData.prompt_cache_key;
                delete requestData.prompt_cache_options;
                const response = await forwardChatCompletion({
                    modelCfg, user, url: targetUrl, headers,
                    data: requestData, stream: true, timeout: 180000,
                    signal
                });
                return { response, modelName, targetUrl, mode: 'responses_cache_fallback', requestData };
            }
            if (![404, 405, 502, 503].includes(status)) throw err;
            log.warn({ status }, 'Responses API 暂不可用，正在自动回退到常规接口');
            targetUrl = buildChatCompletionsUrl(baseUrl, { appendV1ForLocal: false });
            requestData = buildChatRequestData(modelCfg, modelName, { thinkingEffort });
            requestData.messages = orderedVisionHistory;
            const response = await forwardChatCompletion({
                modelCfg, user, url: targetUrl, headers,
                data: requestData, stream: true, timeout: 300000,
                signal
            });
            log.info('降级连接成功 (Chat Completions)');
            return { response, modelName, targetUrl, mode: 'chat_completions_fallback', requestData };
        }
    }

    log.info('正在建立连接 (Chat Completions API, 流式)');
    requestData.messages = orderedVisionHistory;
    const response = await forwardChatCompletion({
        modelCfg, user, url: targetUrl, headers,
        data: requestData, stream: true, timeout: 300000,
        allowVideo: Number(modelCfg.supports_video) === 1 && orderedVisionHistory.some(message =>
            Array.isArray(message.content) && message.content.some(part => part?.type === 'video_url')),
        signal
    });
    log.info('连接成功');
    return { response, modelName, targetUrl, mode: 'chat_completions', requestData };
}

module.exports = {
    buildChatPromptCache,
    buildChatRequestData,
    isPromptCacheUnsupported,
    normalizeChatStreamMessages,
    openChatModelStream
};
