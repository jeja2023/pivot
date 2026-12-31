const { trackModelRequest, adminStop } = require('./model-request-monitor');
const { estimateTokens } = require('../llm');
const { recordModelTokenUsage, resolveEffectiveThinkingState, buildThinkingEffortPayload } = require('./models');
const { getScopedThinkingEffort } = require('./thinking-effort-context');
const {
    acquireModelCapacity,
    recordModelFailure,
    recordModelSuccess
} = require('./model-runtime');
const { buildChatCompletionsUrl, buildModelHeaders } = require('./model-adapter');
const { forwardChatCompletion } = require('./model-forwarder');
const { extractCompletionContent, shouldDisableThinking, applyNoThinkSoftSwitch, buildThinkingControlPayload, coalesceSystemMessages, requiresSingleLeadingSystemMessage } = require('./model-response');
const { estimateMessagesTokens, fitMessagesToContextBudget } = require('./context-budget');
const { recordSlowModelResponse } = require('./observability');
const { ensureModelQuota } = require('./model-daily-quota');

function rejectsJsonObject(error) {
    const { status, data } = error?.response || {};
    const statusCode = Number(status);
    // 自托管推理引擎（vLLM / SGLang / llama.cpp 等）在无思考模板或特定量化/分词器下，
    // 开启 response_format: { type: 'json_object' } 触发受限解码（xgrammar/outlines/grammar）失败时
    // 常直接返回 HTTP 500，允许去掉 response_format 后用纯提示词 JSON 契约安全回退一次。
    if (statusCode === 500) return true;
    const detail = typeof data === 'string' ? data : JSON.stringify(data || {});
    const text = `${error?.message || ''} ${detail}`;
    return [400, 422].includes(statusCode)
        && /response[_ ]format|json[_ ]object|guided[_ ]?decoding|xgrammar|outlines|structured[_ ]?output|grammar/i.test(text)
        && /unsupported|unrecognized|unknown|not (?:supported|allowed|available)|invalid|failed|error|不支持|失败/i.test(text);
}

/**
 * 非流式文本模型调用的公共实现。数据分析、文档审查等后台任务都复用这里，
 * 确保上下文预算、并发槽位、模型端点和用量记录保持一致。
 */
async function callModelTextWithBudget({ modelCfg, user, messages, source = 'ai', taskId, background = false, maxTokens = null, maxOutputTokensCap = 0,
    temperature = 0.2, signal = null, jsonObject = false, allowVideo = false, thinkingEffort = '', yieldController = null }) {
    if (!modelCfg || modelCfg.secret_error) {
        throw new Error(modelCfg?.secret_error || '未找到可用模型。');
    }
    const requestedEffort = thinkingEffort || getScopedThinkingEffort();
    const effectiveThinking = resolveEffectiveThinkingState(modelCfg, requestedEffort);
    const disableThinking = requestedEffort ? effectiveThinking.disableChatThinking : shouldDisableThinking(modelCfg);
    const thinkingPayload = requestedEffort
        ? (effectiveThinking.enabled
            ? (effectiveThinking.effort ? buildThinkingEffortPayload(modelCfg, effectiveThinking.effort) : {})
            : (effectiveThinking.disableChatThinking ? buildThinkingControlPayload(modelCfg) : {}))
        : buildThinkingControlPayload(modelCfg);
    const requestedOutputTokens = Math.max(1, Number.parseInt(maxTokens, 10) || Number(modelCfg.max_tokens) || 1200);
    const outputTokens = Math.min(requestedOutputTokens, Number(modelCfg.max_tokens) > 0 ? Number(modelCfg.max_tokens) : Infinity,
        maxOutputTokensCap > 0 ? Number.parseInt(maxOutputTokensCap, 10) : Infinity);
    // 仅 Qwen3.8 在预算前归并 system；其他模型维持原来的分段 system 语义。
    const orderedInputMessages = requiresSingleLeadingSystemMessage(modelCfg)
        ? coalesceSystemMessages(messages)
        : messages;
    const fitted = fitMessagesToContextBudget(orderedInputMessages, modelCfg, { maxOutputTokens: outputTokens });
    const payloadMessages = disableThinking ? applyNoThinkSoftSwitch(fitted.messages) : fitted.messages;
    const monitored = trackModelRequest(modelCfg, { user, signal, source, taskId, background });
    signal = monitored.signal;
    let releaseCapacity;
    let providerPending = false;
    let releaseQuota = () => {};
    const startedAt = Date.now();
    try {
        releaseCapacity = await acquireModelCapacity(modelCfg, { signal, queueClass: monitored.queueClass, yieldController });
        releaseQuota = await ensureModelQuota(user, modelCfg, payloadMessages, outputTokens, { signal });
        const request = {
            modelCfg,
            user,
            url: buildChatCompletionsUrl(modelCfg.url, { appendV1ForLocal: !allowVideo }),
            data: {
                model: modelCfg.model_name,
                messages: payloadMessages,
                stream: false,
                temperature,
                max_tokens: outputTokens,
                ...thinkingPayload
            },
            headers: buildModelHeaders(modelCfg),
            stream: false,
            allowVideo,
            beforeProviderRequest: () => { providerPending = true; },
            signal
        };
        let jsonObjectAccepted = jsonObject;
        if (jsonObject) request.data.response_format = { type: 'json_object' };
        let response;
        try {
            response = await forwardChatCompletion(request);
        } catch (error) {
            if (!jsonObject || !rejectsJsonObject(error)) throw error;
            signal?.throwIfAborted();
            providerPending = false;
            jsonObjectAccepted = false;
            const { response_format: _responseFormat, ...data } = request.data;
            response = await forwardChatCompletion({ ...request, data });
        }
        providerPending = false;
        const content = extractCompletionContent(response.data);
        recordSlowModelResponse(modelCfg, Date.now() - startedAt, { source });
        const inputTokens = response.data?.usage?.prompt_tokens
            || (allowVideo ? estimateMessagesTokens(fitted.messages) : estimateTokens(JSON.stringify(fitted.messages)));
        const outputUsed = response.data?.usage?.completion_tokens || estimateTokens(content);
        const usage = {
            inputTokens,
            outputTokens: outputUsed,
            totalTokens: response.data?.usage?.total_tokens || inputTokens + outputUsed
        };
        await recordModelTokenUsage(user.id, modelCfg.id, usage.totalTokens, source, usage.inputTokens, usage.outputTokens);
        recordModelSuccess(modelCfg, Date.now() - startedAt);
        const finishReason = String(response.data?.choices?.[0]?.finish_reason || '');
        const complete = require('./chat-stream-completion').isCompleteTextResponse(response.data);
        return { content, usage, contextBudget: fitted.metadata, finishReason, complete, truncated: finishReason === 'length', jsonObjectAccepted };
    } catch (err) {
        if (adminStop(signal)) throw signal.reason;
        if (providerPending) recordModelFailure(modelCfg,
            allowVideo && err.response ? { code: err.code, response: { status: err.response.status }, message: '模型视频验证请求失败' } : err,
            { signal });
        throw err;
    } finally {
        monitored.finish();
        releaseQuota();
        releaseCapacity?.();
    }
}

module.exports = { callModelTextWithBudget };
