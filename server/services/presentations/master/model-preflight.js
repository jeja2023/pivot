'use strict';

const { createHash } = require('node:crypto');
const sharp = require('sharp');
const { error } = require('./runtime');
const { getRunnableModelForUserAsync, modelSupportsVision } = require('../../models');
const { callModelJson, recordAgentModelUsage } = require('../../agent-model');
const { initialMessages, hostGuidance } = require('./host-protocol');
const { prepareRevisionSources } = require('./user-supplements');
const { runtimeTemplate } = require('../presentation-template-catalog');
const { ensureModelQuota } = require('../../model-daily-quota');
const { estimateMessagesTokens } = require('../../context-budget');
const { requestLimits } = require('./context');
const { parsedOutput } = require('./actions');

const successful = new Map();
const probing = new Map();
// 缓存键已覆盖账号、模型标识、地址、密钥与窗口参数，延长 TTL 至 20 分钟避免每次创建任务阻塞探活。
const TTL_MS = 20 * 60_000;

async function sendCompatibilityProbe(user, model, vision, deps = {}) {
    const marker = 'PPT_MASTER_PREFLIGHT_V1';
    const invoke = deps.callModel || callModelJson;
    const reserveQuota = deps.reserveQuota || ensureModelQuota;
    const recordUsage = deps.recordUsage || recordAgentModelUsage;
    const signal = deps.signal || new AbortController().signal;
    signal.throwIfAborted();
    const prompt = `这是不含业务资料的 PPT 模型兼容性预检。只输出 JSON 对象，result 写 "${marker}"。`
        + (vision ? 'color 填图片主色，选项为红、绿、蓝。' : '');
    let content = prompt;
    if (vision) {
        const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#164bcc' } }).png().toBuffer();
        content = [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png.toString('base64') } }];
    }
    const messages = [{ role: 'system', content: '你是 JSON 兼容性诊断器。' }, { role: 'user', content }];
    const usageRef = {};
    let releaseQuotaReservation;
    let raw;
    try {
        try {
            releaseQuotaReservation = await reserveQuota(user, model, messages, 512, { signal, inputEstimate: estimateMessagesTokens(messages) });
            const probeOpts = withJsonFormat => ({
                user, signal, monitorSource: 'ppt_master_preflight', maxTokens: 512, enableThinking: false,
                temperature: 0, usageRef, quotaManaged: true,
                ...(withJsonFormat ? { responseFormat: { type: 'json_object' } } : {})
            });
            try {
                raw = await invoke(model, messages, probeOpts(true));
            } catch (firstErr) {
                const status = Number(firstErr?.response?.status || firstErr?.statusCode || firstErr?.status);
                if ((status === 400 || status === 422 || status === 500) && !signal.aborted) {
                    raw = await invoke(model, messages, probeOpts(false));
                } else {
                    throw firstErr;
                }
            }
        } catch (cause) {
            signal.throwIfAborted();
            if (cause?.code === 'MODEL_ADMIN_STOPPED') throw cause;
            if (['ECONNABORTED', 'ETIMEDOUT', 'AGENT_MODEL_FIRST_RESPONSE_TIMEOUT'].includes(cause?.code) || cause?.response?.status === 504) {
                throw error('预检连接超时，请核对模型服务和上游网关后重试。',
                    'PPT_MASTER_MODEL_PREFLIGHT_TIMEOUT', 504);
            }
            if (['AI_ENDPOINT_CIRCUIT_OPEN', 'AI_QUEUE_TIMEOUT', 'AI_QUEUE_FULL', 'INSUFFICIENT_QUOTA'].includes(cause?.code)) throw cause;
            throw error('模型端点未通过 JSON 或图片兼容性预检，请核对服务状态、接口协议与模型能力。', 'PPT_MASTER_MODEL_PREFLIGHT_FAILED', 422);
        }
        await recordUsage(user, model, messages, raw, 'ppt_master_preflight', '', { usageRef });
    } finally { releaseQuotaReservation?.(); }
    let parsed;
    try { parsed = parsedOutput(raw); } catch (_) {}
    const color = typeof parsed?.color === 'string' ? parsed.color.normalize('NFKC').trim().toLowerCase() : '';
    const blueSemantic = /(?:蓝|藍|blue)/iu.test(color) && !/(?:红|紅|red|绿|綠|green)/iu.test(color);
    const resultOk = typeof parsed?.result === 'string' && parsed.result.trim() === marker;
    if (!resultOk || (vision && !blueSemantic) || (usageRef.truncated && !resultOk)) {
        throw error('模型未返回完整的预检 JSON，请选择能稳定输出 JSON 的模型。', 'PPT_MASTER_MODEL_PREFLIGHT_FAILED', 422);
    }
}

async function checkModel(user, request, { visionRequired = false, signal, probeModel = sendCompatibilityProbe, loadModel = getRunnableModelForUserAsync } = {}) {
    const operation = request?.operation || 'generate', profile = request?.profile || 'default';
    const modelId = request?.modelId;
    const mode = operation === 'generate' && ['default', 'quick', 'beautify', 'image_to_pptx'].includes(profile)
        ? profile : (['create_template', 'edit_native'].includes(operation) && profile === 'default' ? operation : '');
    if (!mode || typeof modelId !== 'string' || !modelId.trim() || modelId.length > 160) throw error('请选择有效的制作方式与模型。');
    const model = await loadModel(modelId, user);
    if (!model || model.secret_error) throw error('所选制作模型不可用，请检查当前账号授权与模型配置。', 'PPT_MASTER_MODEL_UNAVAILABLE', 403);
    const vision = visionRequired || profile === 'image_to_pptx';
    if (vision && !modelSupportsVision(model)) throw error('当前任务包含需要读取的图片，请选择支持图片输入的模型。', 'PPT_MASTER_VISION_REQUIRED', 422);
    const limits = requestLimits(model);
    if (limits.outputLimit < 2000) throw error('模型单轮输出上限至少为2000令牌，请检查所选模型。', 'PPT_MASTER_MODEL_OUTPUT_LIMIT', 422);
    // 运行包指引可分页加载，准入只计算制作请求中不可省略的内容。
    const messages = initialMessages(request);
    messages[0].content += '\n' + hostGuidance({ request: { ...request, draftFirst: operation !== 'create_template' } });
    prepareRevisionSources({ messages, previousPlan: request.previousPlan, userSupplements: request.inheritedSupplements,
        inheritedSupplementCount: request.inheritedSupplements?.length });
    let minimumInput = estimateMessagesTokens(messages);
    if (request.template?.type === 'runtime') {
        const selected = runtimeTemplate(request.template.id);
        if (!selected) throw error('所选模板不属于当前运行包，请刷新模板库。');
        const pageCount = request.pageCount ?? 8;
        if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 40) throw error('模板制作请指定一至四十页。');
        minimumInput += selected.specInputTokens;
    }
    if (!limits.unbounded && limits.inputBudget < minimumInput) {
        throw error(`当前制作要求和必要资料预计需要 ${minimumInput} 令牌输入空间，模型可用 ${limits.inputBudget}。请调整模型窗口或制作要求。`, 'PPT_MASTER_CONTEXT_LIMIT', 422);
    }
    const key = createHash('sha256').update(JSON.stringify([user.id, model.id, model.model_name, model.url, model.api_key, model.supports_vision,
        limits.contextWindow, limits.configuredInputLimit, limits.outputLimit, vision])).digest('hex');
    signal?.throwIfAborted();
    if (probeModel !== sendCompatibilityProbe) await probeModel(user, model, vision, { signal });
    else if ((successful.get(key) || 0) <= Date.now()) {
        let pending = probing.get(key);
        if (!pending) {
            const controller = new AbortController();
            pending = { controller, subscribers: 0 };
            probing.set(key, pending);
            pending.promise = sendCompatibilityProbe(user, model, vision, { signal: controller.signal }).then(() => {
                if (controller.signal.aborted) return;
                if (successful.size >= 128) successful.delete(successful.keys().next().value);
                successful.set(key, Date.now() + TTL_MS);
            }).finally(() => { if (probing.get(key) === pending) probing.delete(key); });
        }
        // 并发创建共享同一次预检，最后一个等待者离开时才取消模型请求。
        pending.subscribers++;
        let cancel;
        try {
            if (!signal) await pending.promise;
            else await Promise.race([pending.promise, new Promise((_, reject) => {
                cancel = () => reject(signal.reason);
                signal.addEventListener('abort', cancel, { once: true });
                if (signal.aborted) cancel();
            })]);
        } finally {
            if (cancel) signal.removeEventListener('abort', cancel);
            if (--pending.subscribers === 0 && probing.get(key) === pending) {
                probing.delete(key);
                pending.controller.abort();
            }
        }
    }
    return { contextWindow: limits.contextWindow, inputBudget: limits.inputBudget, outputLimit: limits.outputLimit, vision };
}

module.exports = { checkModel, sendCompatibilityProbe };
