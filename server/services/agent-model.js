const responsesProtocol = require('./agent-responses-protocol');
const { queryOne, execute } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { recordModelTokenUsage, buildThinkingControlPayload, buildThinkingEffortPayload, isChatThinkingEnabled, normalizeThinkingEffort } = require('./models');
const { normalizeTaskBudget } = require('./agent-budget');
const {
    buildChatCompletionsUrl,
    buildModelHeaders, isDeepSeekApi
} = require('./model-adapter');
const { aiSemaphore } = require('./concurrency');
const {
    acquireModelSlot,
    recordModelFailure,
    recordModelSuccess
} = require('./model-runtime');
const { createProviderEventStateMachine, createSseEventParser } = require('../streaming');
const { createToolCallAccumulator, buildOpenAiToolsPayload } = require('./streaming-tools');
const { createModelToolProtocol } = require('./model-tool-protocol');
const { forwardChatCompletion } = require('./model-forwarder');
const { assertProviderSafe, toProviderInput } = require('./agent-provider-envelope');
const { recordAgentRunResourceUsage } = require('./agent-run-resources');
const { estimateProviderUsage, recordProviderUsageCalibration } = require('./provider-usage-calibration');

// Agent 调用的输出上限：优先调用方显式值，其次模型配置的 max_tokens，最后回退 1200。
// 与 chat/openai/apps 一致地尊重模型配置，避免推理型模型（如 Qwen3）被 1200 写死后思考耗尽、正文为空。
const AGENT_DEFAULT_MAX_TOKENS = 1200;
// 显式保留思维链时，思考本身就要吃掉上千 tokens，输出预算必须同步抬高，
// 否则正式结果会被挤没——这正是"思考耗尽、正文为空"的成因。
const AGENT_THINKING_MIN_MAX_TOKENS = Math.max(2048, Math.min(16384, Number.parseInt(process.env.AGENT_THINKING_MIN_MAX_TOKENS || '4096', 10) || 4096));
// 面向用户的完整回复与"规划一步"的输出量级完全不同：1200 兜底会把综合多步观察的
// 答案直接截断。规划调用同样需要这个下限——模型经常在第一步就用
// {"action":"final","answer":"…"} 内联完整答案，那段 answer 同样受本次调用的预算限制。
const AGENT_ANSWER_MIN_MAX_TOKENS = Math.max(1024, Math.min(32768, Number.parseInt(process.env.AGENT_ANSWER_MIN_MAX_TOKENS || '4096', 10) || 4096));
// 单次模型调用不能再固定为 180 秒：运行总时限另有控制，慢模型应在剩余预算内完成。
const AGENT_MODEL_REQUEST_TIMEOUT_MS = Math.max(
    30_000,
    Math.min(Number.parseInt(process.env.AGENT_MODEL_REQUEST_TIMEOUT_MS || '600000', 10) || 600000, 60 * 60 * 1000)
);
// 等待上游真正开始响应与已建立流后的无进展时间分别约束。它们不会限制持续输出的长任务。
const AGENT_MODEL_FIRST_RESPONSE_TIMEOUT_MS = Math.max(
    30_000,
    Math.min(Number.parseInt(process.env.AGENT_MODEL_FIRST_RESPONSE_TIMEOUT_MS || '300000', 10) || 300000, AGENT_MODEL_REQUEST_TIMEOUT_MS)
);
const AGENT_MODEL_STREAM_IDLE_TIMEOUT_MS = Math.max(
    10_000,
    Math.min(Number.parseInt(process.env.AGENT_MODEL_STREAM_IDLE_TIMEOUT_MS || '120000', 10) || 120000, AGENT_MODEL_REQUEST_TIMEOUT_MS)
);
// 工具规划需要稳定的 JSON 与低延迟；默认不把思维链预算消耗在选择工具这一步。
// 最终总结仍沿用用户为模型配置的思考策略。
const AGENT_TOOL_PLANNING_THINKING = ['1', 'true', 'on', 'enabled'].includes(String(process.env.AGENT_TOOL_PLANNING_THINKING || 'false').trim().toLowerCase());

/**
 * 判断本次 Agent 调用是否保留思维链。
 *
 * Agent 靠多步规划实现推理，单次调用内的思维链会污染结构化输出并挤占有限的输出预算，
 * 因此默认关闭。需要思维链时有两条途径：
 *   1) 管理员给这次运行指定一个开启了「聊天中开启思考」的模型条目（无需改代码）；
 *   2) 调用方显式传 enableThinking，用于按步骤精确控制——例如工具参数生成必须严格 JSON
 *      时传 false 强制关闭，即便模型条目开着思考。
 */
function agentThinkingKept(modelCfg, options = {}) {
    if (typeof options.enableThinking === 'boolean') return options.enableThinking;
    return isChatThinkingEnabled(modelCfg);
}

function resolveAgentPlanningThinking(modelCfg, options = {}) {
    if (typeof options.enableThinking === 'boolean') return options.enableThinking;
    return AGENT_TOOL_PLANNING_THINKING && agentThinkingKept(modelCfg);
}

function resolveAgentMaxTokens(modelCfg, options = {}) {
    if (typeof options.maxTokens === 'number') return options.maxTokens;
    const configured = Number(modelCfg?.max_tokens);
    const base = Number.isFinite(configured) && configured > 0 ? configured : AGENT_DEFAULT_MAX_TOKENS;
    // 各场景各有自己的输出下限（面向用户的完整回复、保留思维链），取最大者；
    // 模型自身配置更高时不被压低。
    const floors = [Number.parseInt(options.minMaxTokens, 10) || 0];
    if (agentThinkingKept(modelCfg, options)) floors.push(AGENT_THINKING_MIN_MAX_TOKENS);
    return Math.max(base, ...floors);
}

function resolveAgentRequestTimeoutMs(options = {}) {
    const requested = Number.parseInt(options.timeoutMs, 10);
    const source = Number.isFinite(requested) && requested > 0 ? requested : AGENT_MODEL_REQUEST_TIMEOUT_MS;
    return Math.max(1_000, Math.min(source, 60 * 60 * 1000));
}

function budgetedMaxTokens(modelCfg, messages, options, tools = []) {
    const requested = resolveAgentMaxTokens(modelCfg, options);
    if (!options.budget?.modelOutputAllowance) return requested;
    const estimator = require('./context-budget');
    const inputTokens = estimator.estimateMessagesTokens(messages) + (tools.length ? estimator.estimateContentTokens(JSON.stringify(tools)) : 0);
    return options.budget.modelOutputAllowance(inputTokens, requested);
}

function resolveAgentFirstResponseTimeoutMs(options = {}) {
    const requested = Number.parseInt(options.firstResponseTimeoutMs, 10);
    const source = Number.isFinite(requested) && requested > 0 ? requested : AGENT_MODEL_FIRST_RESPONSE_TIMEOUT_MS;
    return Math.max(1_000, Math.min(source, resolveAgentRequestTimeoutMs(options)));
}

function resolveAgentStreamIdleTimeoutMs(options = {}) {
    const requested = Number.parseInt(options.streamIdleTimeoutMs, 10);
    const source = Number.isFinite(requested) && requested > 0 ? requested : AGENT_MODEL_STREAM_IDLE_TIMEOUT_MS;
    return Math.max(1_000, Math.min(source, resolveAgentRequestTimeoutMs(options)));
}

async function forwardStreamingWithFirstResponseDeadline(request, options = {}) {
    const timeoutMs = resolveAgentFirstResponseTimeoutMs(options);
    const controller = new AbortController();
    const sourceSignal = options.signal || null;
    const abortFromSource = () => controller.abort(sourceSignal?.reason);
    if (sourceSignal?.aborted) abortFromSource();
    else sourceSignal?.addEventListener?.('abort', abortFromSource, { once: true });

    let timer = null;
    const cleanupRequest = () => {
        if (timer) clearTimeout(timer);
        sourceSignal?.removeEventListener?.('abort', abortFromSource);
    };
    try {
        const response = await Promise.race([
            forwardChatCompletion({ ...request, stream: true, timeout: 0, signal: controller.signal }),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const error = new Error(`模型在 ${Math.ceil(timeoutMs / 1000)} 秒内未开始响应。`);
                    error.code = 'AGENT_MODEL_FIRST_RESPONSE_TIMEOUT';
                    controller.abort(error);
                    reject(error);
                }, timeoutMs);
            })
        ]);
        if (timer) clearTimeout(timer);
        // 必须持续保留 sourceSignal -> controller 的桥接直到 SSE 结束；
        // 否则首响应之后的用户取消无法中止已经建立的流。
        return { response, cleanup: cleanupRequest };
    } catch (error) {
        cleanupRequest();
        throw error;
    }
}

function applyAgentThinkingControls(data, modelCfg, options = {}) {
    if (agentThinkingKept(modelCfg, options)) {
        const effort = normalizeThinkingEffort(options.thinkingEffort ?? modelCfg?.thinking_effort);
        if (effort) Object.assign(data, buildThinkingEffortPayload(modelCfg, effort));
        return data;
    }
    const control = buildThinkingControlPayload(modelCfg);
    if (Object.keys(control).length > 0) return Object.assign(data, control);
    if (options.enableThinking === false && isDeepSeekApi(modelCfg.url)) return Object.assign(data, { thinking: { type: 'disabled' } });
    return data;
}

async function withAgentModelConcurrency(modelCfg, operation, options = {}) {
    let globalAcquired = false;
    let endpointRelease = null;
    const startedAt = Date.now();
    let providerStartedAt = null;
    if (options.usageRef) Object.assign(options.usageRef, { queueStartedAt: startedAt, providerStartedAt: null, inFlight: true });
    try {
        // 决策器等短时调用会用 signal 取消排队；必须把信号继续传给全局和
        // 端点两层信号量，否则超时请求仍可能在队列中占住后续模型吞吐。
        await aiSemaphore.acquire({ signal: options.signal || null });
        globalAcquired = true;
        endpointRelease = await acquireModelSlot(modelCfg, { signal: options.signal || null });
        providerStartedAt = Date.now();
        if (options.usageRef) options.usageRef.providerStartedAt = providerStartedAt;
        const result = await operation();
        recordModelSuccess(modelCfg, Date.now() - startedAt);
        return result;
    } catch (err) {
        if (endpointRelease && err.code !== 'INSUFFICIENT_QUOTA') recordModelFailure(modelCfg, err, { signal: options.signal });
        throw err;
    } finally {
        if (options.usageRef && typeof options.usageRef === 'object') {
            options.usageRef.queueMs = (Number(options.usageRef.queueMs) || 0) + (providerStartedAt || Date.now()) - startedAt;
            options.usageRef.providerMs = (Number(options.usageRef.providerMs) || 0) + (providerStartedAt ? Date.now() - providerStartedAt : 0);
            options.usageRef.inFlight = false;
        }
        if (endpointRelease) endpointRelease();
        if (globalAcquired) aiSemaphore.release();
    }
}

const quotaCharges = new WeakSet();

async function withAgentDailyQuota(model, messages, payload, maxTokens, options, invoke) {
    if (options.quotaManaged || !(Number(model.daily_token_limit) > 0)) return await invoke();
    const user = options.user;
    if (!user?.id) throw Object.assign(new Error('模型日额度需要有效的用户身份。'), { code: 'INSUFFICIENT_QUOTA', status: 429 });
    const { estimateMessagesTokens, estimateContentTokens } = require('./context-budget');
    const inputEstimate = estimateMessagesTokens(messages) + estimateContentTokens(JSON.stringify(payload.tools || payload.response_format || payload.text?.format || ''));
    const releaseQuota = await require('./model-daily-quota').ensureModelQuota(user, model, messages, maxTokens, { signal: options.signal, inputEstimate });
    let settled = false;
    async function settle(output, usage) {
        if (settled) return;
        settled = true;
        const estimated = estimateProviderUsage(messages, output);
        const input = usage?.input_tokens ?? usage?.prompt_tokens ?? usage?.inputTokens ?? estimated.inputTokens;
        const completion = usage?.output_tokens ?? usage?.completion_tokens ?? usage?.outputTokens ?? estimated.outputTokens;
        await recordModelTokenUsage(user.id, model.id, Number(input) + Number(completion), options.source || 'agent', input, completion, extractPromptCacheUsage(usage));
        if (options.usageRef && typeof options.usageRef === 'object') quotaCharges.add(options.usageRef);
    }
    try { return await invoke(settle); } finally { releaseQuota(); }
}

async function callModelJson(modelCfg, messages, options = {}) {
    return withAgentModelConcurrency(modelCfg, async () => {
        const providerMessages = toProviderInput(await require('./agent-tool-vision').resolveToolVisionMessages(messages, modelCfg, options.user));
        assertProviderSafe(providerMessages);
        let targetUrl = buildChatCompletionsUrl(modelCfg.url, { appendV1ForLocal: false });
        const temperature = typeof options.temperature === 'number' ? options.temperature : 0.2;
        const maxTokens = budgetedMaxTokens(modelCfg, messages, options);
        let data = {
            model: modelCfg.model_name || modelCfg.name,
            messages: createModelToolProtocol([], providerMessages).messages,
            stream: false,
            temperature,
            max_tokens: maxTokens
        };
        if (options.responseFormat && typeof options.responseFormat === 'object') {
            data.response_format = options.responseFormat;
        }
        applyAgentThinkingControls(data, modelCfg, options);
        const responses = responsesProtocol.usesAgentResponses(modelCfg);
        let responseProtocol;
        if (responses) {
            responseProtocol = responsesProtocol.responsesRequest(modelCfg, providerMessages, [], { ...options, maxTokens });
            targetUrl = responseProtocol.url; data = responseProtocol.data;
        }
        return await withAgentDailyQuota(modelCfg, providerMessages, data, maxTokens, options, async settle => {
        const response = await forwardChatCompletion({
            modelCfg,
            user: options.user || null,
            url: targetUrl,
            headers: buildModelHeaders(modelCfg, { acceptJson: true }),
            data,
            timeout: resolveAgentFirstResponseTimeoutMs(options),
            signal: options.signal || null,
            beforeProviderRequest: options.beforeProviderRequest
        });
        const usage = response.data?.usage || response.data?.response?.usage || null;
        const promptCache = extractPromptCacheUsage(usage);
        const converted = responses ? responsesProtocol.responsesResult(response.data, modelCfg, responseProtocol.protocol) : null;
        const finishReason = converted?.finishReason || String(response.data?.choices?.[0]?.finish_reason || '');
        if (options.usageRef && typeof options.usageRef === 'object') {
            options.usageRef.usage = usage;
            options.usageRef.promptCache = promptCache;
            // 回传截断信号：finish_reason='length' 意味着输出预算耗尽、内容不完整。
            // 静默返回半截答案是最难排查的故障，调用方据此告警或改走更大预算重试。
            options.usageRef.finishReason = finishReason;
            options.usageRef.truncated = finishReason === 'length';
            options.usageRef.maxTokens = maxTokens;
        }
        if (usage && typeof options.onUsage === 'function') {
            try { options.onUsage(usage); } catch (_) {}
        }
        const content = converted ? converted.content : response.data?.choices?.[0]?.message?.content || response.data?.output_text || '';
        await settle?.(content, usage);
        return content;
        });
    }, options);
}

function extractPromptCacheUsage(usage = null) {
    const value = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : {};
    const details = value.prompt_tokens_details || value.input_tokens_details || value.cache_details || {};
    const readRaw = value.cache_read_input_tokens ?? value.cache_read_tokens ?? value.cached_input_tokens
        ?? details.cached_tokens ?? details.cache_read_tokens ?? details.read_tokens;
    const creationRaw = value.cache_creation_input_tokens ?? value.cache_creation_tokens
        ?? details.cache_creation_tokens ?? details.creation_tokens;
    const number = item => Math.max(0, Number(item || 0) || 0);
    const observed = [
        'cache_read_input_tokens', 'cache_read_tokens', 'cached_input_tokens', 'cache_creation_input_tokens', 'cache_creation_tokens'
    ].some(key => Object.hasOwn(value, key)) || Object.keys(details).some(key => /cache|cached/i.test(key));
    return { cacheReadTokens: number(readRaw), cacheCreationTokens: number(creationRaw), cacheObserved: observed };
}

async function callModelText(modelCfg, messages, options = {}) {
    return callModelJson(modelCfg, messages, options);
}

/**
 * 流式 function calling 调用：
 *   - 启用 OpenAI tools 协议（messages + tools 数组）
 *   - SSE 流式解析，工具调用增量进入累加器
 *   - 返回 { content, toolCalls, finishReason, usage } 结构
 *
 * 设计目标：
 *   - 不替换 callModelText / callModelJson，作为可选 API 暴露
 *   - 失败回退由调用方决定（agent-runtime 仍可走旧的回合制 JSON）
 *   - SSE 解析复用 server/streaming.js 的 createSseEventParser，避免重复实现
 */
async function callModelStreamingWithTools(modelCfg, messages, tools = [], options = {}) {
    return withAgentModelConcurrency(modelCfg, async () => {
        const timing = {
            requestedAt: Date.now(),
            firstByteAt: 0,
            firstFrameAt: 0,
            completedAt: 0,
            bytesReceived: 0
        };
        const snapshotTiming = () => ({
            requestedAt: timing.requestedAt,
            firstByteAt: timing.firstByteAt || null,
            firstFrameAt: timing.firstFrameAt || null,
            completedAt: timing.completedAt || null,
            bytesReceived: timing.bytesReceived,
            timeToFirstByteMs: timing.firstByteAt ? Math.max(timing.firstByteAt - timing.requestedAt, 0) : null,
            timeToFirstFrameMs: timing.firstFrameAt ? Math.max(timing.firstFrameAt - timing.requestedAt, 0) : null,
            durationMs: Math.max((timing.completedAt || Date.now()) - timing.requestedAt, 0)
        });
        const publishProgress = phase => {
            try { options.onProgress?.({ phase, timing: snapshotTiming() }); } catch (_) {}
        };
        try {
        const visionMessages = await require('./agent-tool-vision').resolveToolVisionMessages(messages, modelCfg, options.user);
        const providerMessages = toProviderInput(visionMessages);
        assertProviderSafe(providerMessages);
        const toolProtocol = createModelToolProtocol(tools, providerMessages);
        const responses = responsesProtocol.usesAgentResponses(modelCfg)
            ? responsesProtocol.responsesRequest(modelCfg, visionMessages, tools, { ...options, stream: true, maxTokens: budgetedMaxTokens(modelCfg, messages, options, tools) }) : null;
        const accumulator = responses ? responsesProtocol.responsesAccumulator(modelCfg, responses.protocol) : createToolCallAccumulator({ resolveToolName: toolProtocol.canonicalName });
        const providerState = createProviderEventStateMachine({ onEvent: options.onProviderEvent });
        const payload = {
            model: modelCfg.model_name || modelCfg.name,
            messages: toolProtocol.messages,
            stream: true,
            temperature: typeof options.temperature === 'number' ? options.temperature : 0.2,
            max_tokens: budgetedMaxTokens(modelCfg, messages, options, tools)
        };
        const toolsPayload = buildOpenAiToolsPayload(tools);
        if (toolsPayload.length > 0) {
            payload.tools = toolsPayload;
            if (options.toolChoice) payload.tool_choice = toolProtocol.toolChoice(options.toolChoice);
        }
        applyAgentThinkingControls(payload, modelCfg, options);
        const sseParser = createSseEventParser({
            onData(payload) {
                if (!payload) return;
                let frame = null;
                try {
                    frame = JSON.parse(payload);
                } catch (e) {
                    return; // 非 JSON 帧忽略，避免被注释/心跳行污染
                }
                if (frame && typeof frame === 'object') {
                    if (!timing.firstFrameAt) {
                        timing.firstFrameAt = Date.now();
                        publishProgress('first_frame');
                    }
                    accumulator.ingest(frame);
                }
                if (frame && typeof frame === 'object') providerState.ingest(frame);
                if (typeof options.onDelta === 'function') {
                    try {
                        options.onDelta(accumulator.snapshot());
                    } catch (cbErr) {
                        // 回调失败不影响主流程
                    }
                }
            }
        });
        const targetUrl = responses?.url || buildChatCompletionsUrl(modelCfg.url, { appendV1ForLocal: false });
        const requestPayload = responses?.data || payload;
        return await withAgentDailyQuota(modelCfg, providerMessages, requestPayload, payload.max_tokens, options, async settle => {
        const { response, cleanup: cleanupStreamingRequest } = await forwardStreamingWithFirstResponseDeadline({
            modelCfg,
            user: options.user || null,
            url: targetUrl,
            headers: { ...buildModelHeaders(modelCfg, { acceptJson: false }), Accept: 'text/event-stream' },
            data: requestPayload,
        }, options);
        try {
        await new Promise((resolve, reject) => {
            let settled = false;
            const idleTimeoutMs = resolveAgentStreamIdleTimeoutMs(options);
            let idleTimer = null;
            const finish = (callback, value) => {
                if (settled) return;
                settled = true;
                if (idleTimer) clearTimeout(idleTimer);
                callback(value);
            };
            const armIdleTimer = () => {
                if (idleTimer) clearTimeout(idleTimer);
                idleTimer = setTimeout(() => {
                    const error = new Error(`模型流在 ${Math.ceil(idleTimeoutMs / 1000)} 秒内没有收到新数据。`);
                    error.code = 'AGENT_MODEL_STREAM_IDLE';
                    // 必须先固定领域错误；destroy() 可能同步触发底层 "aborted"
                    // 事件，若顺序相反会掩盖超时诊断码并让恢复策略误判。
                    finish(reject, error);
                    try { response.data.destroy(error); } catch (_) {}
                }, idleTimeoutMs);
                idleTimer.unref?.();
            };
            armIdleTimer();
            response.data.on('data', chunk => {
                try {
                    if (!timing.firstByteAt) {
                        timing.firstByteAt = Date.now();
                        publishProgress('first_byte');
                    }
                    timing.bytesReceived += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk || ''), 'utf8');
                    armIdleTimer();
                    sseParser.write(chunk);
                } catch (parseErr) {
                    finish(reject, parseErr);
                }
            });
            response.data.on('end', () => {
                try { sseParser.end(); } catch (e) {}
                finish(resolve);
            });
            response.data.on('error', error => finish(reject, error));
        });
        } catch (error) {
            const snapshot = accumulator.snapshot();
            if (timing.firstFrameAt) await settle?.(snapshot.content || '', snapshot.usage);
            throw error;
        } finally {
            cleanupStreamingRequest();
        }
        const result = accumulator.finalize();
        const provider = providerState.finalize();
        timing.completedAt = Date.now();
        if (provider.usage && typeof options.onUsage === 'function') {
            try { options.onUsage(provider.usage.raw || provider.usage); } catch (_) {}
        }
        Object.assign(result, { provider, timing: snapshotTiming() });
        await settle?.(result.content || '', result.usage || provider.usage?.raw);
        return result;
        });
        } catch (error) {
            if (error?.code === 'ECONNABORTED' && !timing.firstByteAt) {
                error.code = 'AGENT_MODEL_FIRST_RESPONSE_TIMEOUT';
                error.message = `模型在 ${Math.ceil(resolveAgentFirstResponseTimeoutMs(options) / 1000)} 秒内未开始响应。`;
            }
            if (error && typeof error === 'object') error.agentModelTiming = snapshotTiming();
            throw error;
        }
    }, options);
}

async function recordAgentModelUsage(user, modelCfg, messages, output, source = 'agent', runId = '', options = {}) {
    const usage = options.usage || options.usageRef?.usage || null;
    const usageInput = usage?.input_tokens ?? usage?.prompt_tokens ?? usage?.inputTokens;
    const usageOutput = usage?.output_tokens ?? usage?.completion_tokens ?? usage?.outputTokens;
    const estimated = options.estimatedUsage || estimateProviderUsage(messages, output);
    const valid = value => value !== undefined && value !== null && Number.isFinite(Number(value)) && Number(value) >= 0;
    const pptUsage = ['ppt_master_engine', 'ppt_master_preflight'].includes(source)
        ? require('./token-accounting').resolveGenerationUsage({ ...options.usageRef, usage }, estimated) : null;
    const inputTokens = pptUsage ? pptUsage.inputTokens : valid(usageInput) ? Number(usageInput) : estimated.inputTokens;
    const outputTokens = pptUsage ? pptUsage.outputTokens : valid(usageOutput) ? Number(usageOutput) : estimated.outputTokens;
    const promptCache = options.promptCache || options.usageRef?.promptCache || extractPromptCacheUsage(usage);
    if (!quotaCharges.delete(options.usageRef)) {
        await recordModelTokenUsage(user.id, modelCfg.id, inputTokens + outputTokens, source, inputTokens, outputTokens, promptCache);
    }
    let calibration = null;
    if (usage && !pptUsage?.zeroReport) {
        try {
            const calibrationPayload = {
                modelId: modelCfg.id,
                protocol: usage.protocol || 'unknown',
                source,
                messages,
                output,
                estimated,
                usage
            };
            // 对话路由的令牌记账已入队；非计费的校准审计不占用模型判断时限。
            // 有运行预算的 Agent 调用仍等待完整记账，不改变其额度核验顺序。
            if (options.deferCalibration === true && !runId) recordProviderUsageCalibration(calibrationPayload).catch(() => {});
            else calibration = await recordProviderUsageCalibration(calibrationPayload);
        } catch (_) {
            // Calibration is an audit metric and must not fail an otherwise valid model response.
        }
    }
    if (runId) {
        await execute(`
            UPDATE agent_runs
            SET input_tokens = COALESCE(input_tokens, 0) + ?,
                output_tokens = COALESCE(output_tokens, 0) + ?,
                total_tokens = COALESCE(total_tokens, 0) + ?,
                last_heartbeat_at = ?,
                updated_at = ?
            WHERE id = ?
        `, [inputTokens, outputTokens, inputTokens + outputTokens, getBeijingTimestamp(), getBeijingTimestamp(), runId]);
        await recordAgentRunResourceUsage(runId, inputTokens + outputTokens);
        const run = await queryOne('SELECT max_token_budget, total_tokens, budget_config FROM agent_runs WHERE id = ?', [runId]);
        let budgetExceeded = false;
        let budgetError = null;
        // 已发生的调用先同步到内存预算，再抛出持久化限额错误，防止收尾误判尚有余额。
        if (options.budget?.recordTokens) {
            try {
                options.budget.recordTokens(inputTokens + outputTokens);
            } catch (error) {
                if (error?.code !== 'AGENT_BUDGET_EXCEEDED') throw error;
                budgetExceeded = true;
                budgetError = error;
            }
            await options.budget.persistUsageSnapshot?.();
        }
        if (run && Number(run.max_token_budget || 0) > 0 && Number(run.total_tokens || 0) > Number(run.max_token_budget || 0)) {
            budgetExceeded = true;
            const err = new Error(`智能体任务已超过模型用量上限 ${run.max_token_budget}`);
            err.code = 'AGENT_BUDGET_EXCEEDED';
            budgetError ||= err;
        }
        let budgetConfig = {};
        try { budgetConfig = typeof run?.budget_config === 'string' ? JSON.parse(run.budget_config || '{}') : (run?.budget_config || {}); } catch (_) {}
        const budget = normalizeTaskBudget(budgetConfig);
        if (Number.isFinite(budget.max_tokens_total) && Number(budget.max_tokens_total) >= 0 && Number(run?.total_tokens || 0) > budget.max_tokens_total) {
            budgetExceeded = true;
            const err = new Error(`智能体任务已超过总 Token 预算 ${budget.max_tokens_total}`);
            err.code = 'AGENT_BUDGET_EXCEEDED';
            err.category = 'resource';
            budgetError ||= err;
        }
        if (budgetError && !options.allowBudgetExceeded) throw budgetError;
        if (budgetExceeded) return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, promptCache, calibration, budgetExceeded: true };
    }
    return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, promptCache, calibration };
}

module.exports = {
    callModelJson,
    callModelText,
    callModelStreamingWithTools,
    extractPromptCacheUsage,
    recordAgentModelUsage,
    withAgentModelConcurrency,
    resolveAgentMaxTokens,
    resolveAgentRequestTimeoutMs,
    resolveAgentFirstResponseTimeoutMs,
    resolveAgentStreamIdleTimeoutMs,
    applyAgentThinkingControls,
    agentThinkingKept,
    resolveAgentPlanningThinking,
    AGENT_ANSWER_MIN_MAX_TOKENS,
    AGENT_MODEL_REQUEST_TIMEOUT_MS,
    AGENT_MODEL_FIRST_RESPONSE_TIMEOUT_MS,
    AGENT_MODEL_STREAM_IDLE_TIMEOUT_MS,
    AGENT_TOOL_PLANNING_THINKING
};
