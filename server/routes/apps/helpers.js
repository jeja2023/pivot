const { trackModelRequest, modelDataReceived, adminStop } = require('../../services/model-request-monitor');
const { getAccessibleModelAsync } = require('../../services/models');
const {
    extractCompletionContent,
    stripThinkTags,
    shouldDisableThinking,
    applyNoThinkSoftSwitch,
    buildThinkingControlPayload
} = require('../../services/model-response');

// 从模型文本中尽力解析一个 JSON 对象：剥离 ```json 代码围栏后取首个 { 到末个 }。
// 解析失败返回 null（调用方据此把整段文本当作普通回答兜底）。
function parseJsonObject(text) {
    const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
    try {
        const direct = JSON.parse(raw);
        return direct && typeof direct === 'object' && !Array.isArray(direct) ? direct : null;
    } catch (_e) { /* fall through to brace extraction */ }
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
        try {
            const parsed = JSON.parse(raw.slice(start, end + 1));
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch (_e2) { /* not JSON */ }
    }
    return null;
}

function clampText(value, max = 4000) {
    const text = String(value ?? '');
    return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}

function buildModelSecretErrorPayload(modelCfg) {
    return {
        error: {
            message: `${modelCfg.secret_error}，请在模型管理中重新保存该模型的 API Key，或恢复原 DATA_ENCRYPTION_KEY/JWT_SECRET 后重启服务。`,
            type: 'invalid_request_error',
            code: 'api_key_decrypt_failed'
        }
    };
}

// Qwen3 的思考模式控制实现在 services/models.js，那里是模型能力判定的归属地；
// 聊天流式路径与后台文本调用共用同一份实现，避免模型名匹配范围出现两套口径。

// 解析公文写作可用模型：优先显式选择，其次个人默认模型，最后系统默认模型。
async function resolveOfficialWritingModel(requestedModel, user) {
    if (requestedModel) {
        const selected = await getAccessibleModelAsync(requestedModel, user);
        if (selected) return selected;
    }
    if (user?.default_model_id) {
        const personal = await getAccessibleModelAsync(user.default_model_id, user);
        if (personal) return personal;
    }
    return await getAccessibleModelAsync(null, user);
}

async function resolveAppsModel(requestedModel, user) {
    return await resolveOfficialWritingModel(requestedModel, user);
}


const { estimateTokens } = require('../../llm');
const { getModelDailyUsageAsync, recordModelTokenUsage } = require('../../services/models');
const { acquireModelCapacity, recordModelSuccess, recordModelFailure } = require('../../services/model-runtime');
const { createSseEventParser, createStreamAccumulator } = require('../../streaming');
const { createSseResponseWriter } = require('../../services/sse-response');
const { buildChatCompletionsUrl, buildModelHeaders } = require('../../services/model-adapter');
const { forwardChatCompletion } = require('../../services/model-forwarder');
const { normalizeTokenUsage } = require('../../services/token-accounting');
const { ContextLengthExceededError, fitMessagesToContextBudget } = require('../../services/context-budget');
const { logger } = require('../../logger');

async function applyCompletionTransform(transformCompletion, content, metadata) {
    if (typeof transformCompletion !== 'function') {
        return { content, metadata, extraPayload: null };
    }
    const transformed = await transformCompletion(content, metadata);
    if (typeof transformed === 'string') {
        return { content: transformed, metadata, extraPayload: null };
    }
    if (!transformed || typeof transformed !== 'object') {
        throw new Error('AI 完成结果核验器未返回有效结果。');
    }
    return {
        content: typeof transformed.content === 'string' ? transformed.content : content,
        metadata: { ...metadata, ...(transformed.metadata && typeof transformed.metadata === 'object' ? transformed.metadata : {}) },
        extraPayload: transformed.extraPayload && typeof transformed.extraPayload === 'object' ? transformed.extraPayload : null
    };
}

// 先监听取消，再排队。请求体读取完成也可能触发 req.close，只有回复未完成时断连才取消推理。
function createAppModelRequest(req, res, modelCfg, source) {
    const controller = new AbortController();
    const monitored = trackModelRequest(modelCfg, { signal: controller.signal, user: req.user, source: source || 'application' });
    const { signal } = monitored;
    let releaseCapacity;
    const release = () => {
        monitored.finish();
        req.removeListener?.('aborted', onDisconnect);
        res.removeListener?.('close', onDisconnect);
        releaseCapacity?.();
    };
    const onDisconnect = () => {
        if (!res.writableFinished) controller.abort();
        release();
    };
    req.once?.('aborted', onDisconnect);
    res.once?.('close', onDisconnect);
    if (req.aborted || res.destroyed) onDisconnect();

    async function acquire() {
        releaseCapacity = await acquireModelCapacity(modelCfg, { signal, queueClass: monitored.queueClass });
        signal.throwIfAborted();
    }

    function stopped(sse) {
        const reason = adminStop(signal);
        if (!reason) return false;
        if (req.operationAudit) req.operationAudit.reason = reason.code;
        if (res.destroyed || res.writableEnded) return true;
        const payload = { error: { code: reason.code, message: reason.message, type: 'request_stopped' } };
        if (!res.headersSent) res.status(409).json(payload);
        else { sse?.writeData(payload); res.end(); }
        return true;
    }
    return { signal, acquire, release, stopped };
}

async function runAppsAiCompletion({ req, res, logAction, source, auditAction, messages, maxTokens = 1200, temperature = 0.35, stream = false, extraPayload = null, onComplete = null, transformCompletion = null }) {
    const modelCfg = await resolveAppsModel(String(req.body?.model || '').trim(), req.user);
    if (!modelCfg) {
        return res.status(404).json({
            error: {
                message: '未找到可用模型，请在当前应用中选择模型或设置默认模型后再使用 AI 功能。',
                type: 'invalid_request_error',
                code: 'model_not_found'
            }
        });
    }
    if (modelCfg.secret_error) {
        return res.status(400).json(buildModelSecretErrorPayload(modelCfg));
    }

    const userId = req.user.id;
    let upstreamMessages = messages;
    const outputTokens = Math.max(maxTokens, Number(modelCfg.max_tokens) || 0);
    try {
        const budgetResult = fitMessagesToContextBudget(messages, modelCfg, { maxOutputTokens: outputTokens });
        upstreamMessages = budgetResult.messages;
    } catch (e) {
        if (e instanceof ContextLengthExceededError || e.code === 'CONTEXT_LENGTH_EXCEEDED') {
            return res.status(400).json({
                error: {
                    message: e.message,
                    type: 'invalid_request_error',
                    code: 'context_length_exceeded',
                    context_budget: e.metadata || {}
                }
            });
        }
        throw e;
    }

    if (modelCfg.daily_token_limit > 0) {
        const usedToday = await getModelDailyUsageAsync(userId, modelCfg.id);
        if (usedToday >= modelCfg.daily_token_limit) {
            return res.status(429).json({ error: { message: '今日模型调用额度已用尽。', type: 'insufficient_quota' } });
        }
    }

    logAction(req, auditAction, `模型: ${modelCfg.name}`);

    const { signal, acquire, release: releaseSlots, stopped } = createAppModelRequest(req, res, modelCfg, source);
    let providerPending = false;
    const requestStartedAt = Date.now();
    const upstreamPayloadMessages = shouldDisableThinking(modelCfg) ? applyNoThinkSoftSwitch(upstreamMessages) : upstreamMessages;
    try {
        await acquire();
        const response = await forwardChatCompletion({
            modelCfg,
            user: req.user,
            url: buildChatCompletionsUrl(modelCfg.url, { appendV1ForLocal: true }),
            data: {
                model: modelCfg.model_name,
                messages: upstreamPayloadMessages,
                stream,
                temperature,
                max_tokens: outputTokens,
                ...buildThinkingControlPayload(modelCfg)
            },
            headers: buildModelHeaders(modelCfg),
            stream,
            signal,
            beforeProviderRequest: () => { providerPending = true; }
        });
        providerPending = false;

        if (stream) {
            const sse = createSseResponseWriter(res);
            // 业务模块的引用、范围等结构化元数据在上游文本增量之前发出，
            // 使前端流式渲染结束后仍可精确回溯来源，而无需第二次检索。
            if (extraPayload && typeof extraPayload === 'object') {
                sse.writeData({ type: 'apps.extra', ...extraPayload });
            }
            const accumulator = createStreamAccumulator();
            const parser = createSseEventParser({ onData(p) { accumulator.pushPayload(p); } });
            response.data.once('close', releaseSlots);
            const mustVerifyBeforeDelivery = typeof transformCompletion === 'function';
            response.data.on('data', chunk => {
                modelDataReceived(signal);
                parser.write(chunk);
                // 受法规依据核验保护的回答必须在完成后统一交付。否则上游模型可能先
                // 输出一个无法被后续校验撤回的虚构法条，造成短暂但真实的错误展示。
                if (!mustVerifyBeforeDelivery) sse.writeRaw(chunk);
            });
            response.data.on('end', async () => {
                if (signal.aborted) return;
                try {
                    parser.end();
                    accumulator.finish();
                    const totalContent = accumulator.getContent();
                    const apiUsage = accumulator.getUsage();
                    const usage = normalizeTokenUsage({
                        inputTokens: apiUsage?.prompt_tokens || estimateTokens(JSON.stringify(upstreamMessages)),
                        outputTokens: apiUsage?.completion_tokens || estimateTokens(totalContent),
                        totalTokens: apiUsage?.total_tokens
                    });
                    await recordModelTokenUsage(userId, modelCfg.id, usage.totalTokens, source, usage.inputTokens, usage.outputTokens);
                    recordModelSuccess(modelCfg, Date.now() - requestStartedAt);
                    let completion;
                    try {
                        completion = await applyCompletionTransform(transformCompletion, totalContent, { model: modelCfg.model_name, usage });
                    } catch (transformError) {
                        logger.error({ err: transformError.message, model: modelCfg.name, source }, '应用中心 AI 完成结果核验失败');
                        if (!res.writableEnded) {
                            sse.writeData({ error: { message: '回答依据核验失败，未展示未经核验的内容。', type: 'grounding_verification_error', code: 'AI_GROUNDING_VERIFICATION_FAILED' } });
                            sse.writeData('[DONE]');
                            res.end();
                        }
                        return;
                    }
                    if (mustVerifyBeforeDelivery && !res.writableEnded) {
                        if (completion.extraPayload) sse.writeData({ type: 'apps.completion', ...completion.extraPayload });
                        if (completion.content) sse.writeData({ choices: [{ delta: { content: completion.content } }] });
                        sse.writeData('[DONE]');
                    }
                    if (typeof onComplete === 'function') {
                        Promise.resolve(onComplete(completion.content, completion.metadata)).catch(err => logger.warn({ err: err.message, source }, '保存应用中心 AI 结果失败'));
                    }
                    if (!res.writableEnded) res.end();
                } catch (error) {
                    logger.error({ code: error.code, source }, '应用模型结果未能完成结算');
                    if (sse.isWritable()) {
                        sse.writeData({ error: { message: '模型结果未能确认，请刷新后重试。', code: 'MODEL_USAGE_UNCONFIRMED' } });
                        res.end();
                    }
                } finally { releaseSlots(); }
            });
            response.data.on('error', err => {
                // 已取消的流不再重复发送错误。
                if (signal.aborted) {
                    stopped(sse);
                    releaseSlots();
                    return;
                }
                logger.error({ err: err.message, model: modelCfg.name, source }, '应用中心 AI 流式转发中断');
                recordModelFailure(modelCfg, err, { signal });
                if (!res.writableEnded) res.end();
                releaseSlots();
            });
            return undefined;
        }

        const content = extractCompletionContent(response.data);
        const usage = normalizeTokenUsage({
            inputTokens: response.data?.usage?.prompt_tokens || estimateTokens(JSON.stringify(upstreamMessages)),
            outputTokens: response.data?.usage?.completion_tokens || estimateTokens(content),
            totalTokens: response.data?.usage?.total_tokens
        });
        await recordModelTokenUsage(userId, modelCfg.id, usage.totalTokens, source, usage.inputTokens, usage.outputTokens);
        recordModelSuccess(modelCfg, Date.now() - requestStartedAt);
        const completion = await applyCompletionTransform(transformCompletion, content, { model: modelCfg.model_name, usage });
        releaseSlots();
        if (typeof onComplete === 'function') {
            try { await onComplete(completion.content, completion.metadata); } catch (err) {
                logger.warn({ err: err.message, source }, '保存应用中心 AI 结果失败');
            }
        }
        // extraPayload 用于让具体应用附带额外字段（如法规问答的引用来源），不影响其它调用方
        return res.json({
            content: completion.content,
            model: modelCfg.model_name,
            ...(extraPayload && typeof extraPayload === 'object' ? extraPayload : {}),
            ...(completion.extraPayload || {})
        });
    } catch (e) {
        releaseSlots();
        if (stopped()) return;
        if (signal.aborted || res.destroyed || e.name === 'AbortError' || e.name === 'CanceledError' || e.code === 'ERR_CANCELED') {
            if (!res.headersSent && !res.writableEnded) {
                return res.status(499).json({ error: { message: '客户端请求已取消。', type: 'client_closed_request' } });
            }
            return undefined;
        }
        let errorMsg = e.response?.data?.error?.message || e.message;
        const status = e.response?.status || e.statusCode || 500;
        if (!providerPending && e.statusCode) {
            return res.status(status).json({ error: { message: e.message, type: 'server_overloaded', code: e.code } });
        }
        if (status === 524 || String(errorMsg).includes('524')) {
            errorMsg = `上游 AI 模型服务网关响应超时（HTTP 524，等待超过 2 分钟未返回数据）。这通常是由于当前第三方模型提供商（${modelCfg?.name || '当前模型'}）排队严重或服务器过载导致。建议在弹窗右上角切换其他可用模型后重试。`;
        } else if ((status === 504 || e.code === 'ECONNABORTED' || String(errorMsg).includes('timeout'))) {
            errorMsg = `上游 AI 模型服务连接超时。建议在弹窗右上角切换其他可用模型后重试。`;
        } else if (status === 502 || status === 503) {
            errorMsg = `上游 AI 模型服务暂时不可用（HTTP ${status}）。建议切换其他模型后重试。`;
        }
        logger.error({ err: errorMsg, model: modelCfg.name, source }, '应用中心 AI 调用失败');
        if (providerPending) recordModelFailure(modelCfg, e, { signal });
        if (!res.headersSent) {
            return res.status(status).json({ error: { message: errorMsg, type: 'api_error' } });
        }
        if (!res.writableEnded) res.end();
        return undefined;
    }
}

module.exports = {
    stripThinkTags,
    extractCompletionContent,
    parseJsonObject,
    clampText,
    buildModelSecretErrorPayload,
    shouldDisableThinking,
    applyNoThinkSoftSwitch,
    buildThinkingControlPayload,
    resolveOfficialWritingModel,
    resolveAppsModel,
    createAppModelRequest,
    runAppsAiCompletion
};
