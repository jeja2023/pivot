'use strict';

const runtime = require('./runtime');
const { getRunnableModelForUserAsync, getModelDailyUsageAsync } = require('../../models');
const { callModelJson, recordAgentModelUsage, AGENT_MODEL_REQUEST_TIMEOUT_MS } = require('../../agent-model');
const { readTypedEnv } = require('../../../config/env-registry');
const { normalizeChatError } = require('../../chat-errors');
const { estimateMessagesTokens } = require('../../context-budget');
const { estimateTokens } = require('../../../llm');
const { ensureModelQuota } = require('../../model-daily-quota');
const { requestLimits, usageRecord } = require('./context');
const { getBeijingTimestamp } = require('../../../time');
const { DECLARED_TYPOGRAPHY } = require('./outline-layout');
const { canonicalPageRole, normalizeAuthoringSvg } = require('./outline-ai-svg-normalizer');
const { paletteFor, minimumBodyPx, toneFor, compositionFor, componentLayout } = require('./outline-visual-contract');

const MAX_PAGE_OUTPUT_TOKENS = 10240;
const COMPACT_PAGE_OUTPUT_TOKENS = 4096;
const COMPACT_OUTPUT_LIMIT_THRESHOLD = 4096;
const MAX_VISUAL_PLAN_OUTPUT_TOKENS = 3200;
const MAX_SPEC_CHARS = 26000;
const DECLARED_SIZES = Object.values(DECLARED_TYPOGRAPHY).sort((a, b) => a - b);

const RUN_LEVEL_MODEL_ERRORS = new Set([
    'PPT_MASTER_MODEL_UNAVAILABLE',
    'PPT_MASTER_QUOTA_EXCEEDED',
    'PPT_MASTER_MODEL_PROVIDER_QUOTA',
    'PPT_MASTER_MODEL_AUTH',
    'PPT_MASTER_BUDGET_EXHAUSTED',
    'AI_ENDPOINT_CIRCUIT_OPEN',
    'PPT_MASTER_MODEL_CONNECTION'
]);

const TRANSIENT_MODEL_ERRORS = new Set([
    'PPT_MASTER_MODEL_TIMEOUT',
    'PPT_MASTER_MODEL_RATE_LIMIT',
    'AI_QUEUE_FULL',
    'AI_QUEUE_TIMEOUT'
]);

const MODEL_FAILURE_CODES = new Set([
    ...RUN_LEVEL_MODEL_ERRORS,
    ...TRANSIENT_MODEL_ERRORS,
    'PPT_MASTER_MODEL_REQUEST_REJECTED',
    'PPT_MASTER_UPSTREAM_CONTEXT_LIMIT'
]);

function normalizeModelError(error, timeoutMs) {
    if (error?.code === 'AI_ENDPOINT_CIRCUIT_OPEN') {
        return runtime.error('所选模型端点因连续故障已触发熔断保护，请在“确认演示大纲”页面切换其他可用模型或稍后重试。', 'AI_ENDPOINT_CIRCUIT_OPEN', 503);
    }
    if (error?.code === 'AI_QUEUE_FULL' || error?.code === 'AI_QUEUE_TIMEOUT') {
        return runtime.error('模型请求队列繁忙，请稍后重试或切换其他可用模型。', error.code, 503);
    }
    if (error?.code && MODEL_FAILURE_CODES.has(error.code) && error.expose) return error;
    const status = Number(error?.response?.status || error?.statusCode || error?.status);
    const diagnosis = normalizeChatError({
        error: error?.message,
        detail: error?.response?.data,
        statusCode: status,
        code: error?.code === 'CONTEXT_LENGTH_EXCEEDED' ? error.code : undefined
    });
    if (diagnosis.code === 'CONTEXT_LENGTH_EXCEEDED') return runtime.error('模型上下文窗口不足，请切换更大窗口的制作模型。', 'PPT_MASTER_UPSTREAM_CONTEXT_LIMIT', 422);
    if (!error?.response && error?.code === 'INSUFFICIENT_QUOTA') return runtime.error(error.message, 'PPT_MASTER_QUOTA_EXCEEDED', 429);
    if (status === 402 || diagnosis.code === 'INSUFFICIENT_QUOTA') return runtime.error('模型服务额度不足，请核对余额或切换其他可用模型。', 'PPT_MASTER_MODEL_PROVIDER_QUOTA', 429);
    if (status === 429) return runtime.error('模型服务暂时限流，请稍后重试或切换其他可用模型。', 'PPT_MASTER_MODEL_RATE_LIMIT', 429);
    if (status === 401 || status === 403) return runtime.error('模型服务鉴权失败，请检查密钥配置或切换其他可用模型。', 'PPT_MASTER_MODEL_AUTH', status);
    if (status === 504 || error?.code === 'AGENT_MODEL_FIRST_RESPONSE_TIMEOUT' || error?.code === 'ETIMEDOUT' || error?.code === 'ECONNABORTED') {
        return runtime.error(`模型精排请求超时（>${Math.ceil(timeoutMs / 1000)} 秒），请重试或切换响应更稳定的模型。`, 'PPT_MASTER_MODEL_TIMEOUT', 504);
    }
    if (status >= 500 || diagnosis.code === 'UPSTREAM_UNAVAILABLE' || ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND'].includes(error?.code)) {
        const codeHint = status >= 500 ? `（HTTP ${status}）` : '';
        return runtime.error(`所选模型服务暂不可用${codeHint}，请在“确认演示大纲”页面切换其他可用模型后重试。`, 'PPT_MASTER_MODEL_CONNECTION', 502);
    }
    if (status >= 400) return runtime.error(`模型服务拒绝了请求（HTTP ${status}），请检查模型配置或切换其他模型。`, 'PPT_MASTER_MODEL_REQUEST_REJECTED', 422);
    return error;
}

async function resolveOutlineModel(user, request) {
    if (!request?.modelId) throw runtime.error('当前任务未指定制作模型。', 'PPT_MASTER_MODEL_UNAVAILABLE', 403);
    const model = await getRunnableModelForUserAsync(request.modelId, user);
    if (!model || model.secret_error) throw runtime.error('所选制作模型不可用，请在“确认演示大纲”页面切换其他可用模型。', 'PPT_MASTER_MODEL_UNAVAILABLE', 403);
    if (Number(model.daily_token_limit) > 0 && await getModelDailyUsageAsync(user.id, model.id) >= Number(model.daily_token_limit)) {
        throw runtime.error('当前模型今日额度已用完，请切换其他可用模型。', 'PPT_MASTER_QUOTA_EXCEEDED', 429);
    }
    return model;
}

function pageRoleFor(page, totalPages) {
    const hint = String(page.layoutHint || '');
    if (page.page === 1 || /cover|封面/iu.test(hint)) return 'cover';
    if (page.page === totalPages && totalPages > 2 && /closing|summary|ending|conclusion|总结|结尾|致谢/iu.test(hint + ' ' + page.title)) return 'ending';
    if (page.page === 2 && totalPages > 3 && /toc|agenda|目录|议程/iu.test(hint + ' ' + page.title)) return 'toc';
    if (/section|divider|chapter|章节|过渡/iu.test(hint)) return 'section';
    return 'content';
}

function preferredComposition(page, totalPages) {
    const composition = compositionFor(page, totalPages);
    return composition === 'content' ? '' : composition;
}

function parseJsonObject(output) {
    if (output && typeof output === 'object' && !Array.isArray(output)) return output;
    const raw = String(output || '').trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/iu, '').trim();
    const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { return JSON.parse(raw.slice(start, end + 1)); } catch (_) { return null; }
}

function trimSpecForWindow(specText, limits) {
    const raw = String(specText || '').trim();
    if (!raw) return '';
    const charCap = Number.isFinite(limits?.fullOutputInputBudget) && limits.fullOutputInputBudget > 0
        ? Math.min(MAX_SPEC_CHARS, Math.max(4000, Math.floor(limits.fullOutputInputBudget * 1.3)))
        : MAX_SPEC_CHARS;
    if (raw.length <= charCap) return raw;
    return raw.slice(0, charCap) + '\n[模板规范已按当前模型窗口截断]';
}

function compactPageSpec(specText, limits) {
    const raw = String(specText || '').trim();
    if (!raw) return '';
    // 单页精排阶段移除初始化、目录与命令行脚本等非版式章节，显著降低长文稿重复 Token 消耗并提升注意力集中度。
    const skipHeading = /^(?:#{1,4}\s+)?(?:project\s+init|quick\s*start|directory|file\s+structure|cli|command|script|export|validation|workflow|checklist|初始化|目录结构|命令行|脚本|导出|项目结构)/iu;
    const sections = raw.split(/(?=^#{1,4}\s+)/mu);
    const kept = [];
    for (const section of sections) {
        const firstLine = section.split(/\r?\n/u, 1)[0] || '';
        if (skipHeading.test(firstLine.trim())) continue;
        kept.push(section.trim());
    }
    const filtered = (kept.length ? kept.join('\n\n') : raw).trim();
    const charCap = Number.isFinite(limits?.fullOutputInputBudget) && limits.fullOutputInputBudget > 0
        ? Math.min(4800, Math.max(2400, Math.floor(limits.fullOutputInputBudget * 0.45)))
        : 4800;
    if (filtered.length <= charCap) return filtered;
    return filtered.slice(0, charCap) + '\n[单页精排模板规范已精简]';
}

function outputCapacity(state, limits, inputEstimate, maxTokens) {
    const window = limits.unbounded ? Infinity : limits.contextWindow - inputEstimate - 256;
    const budget = Number(state.request?.tokenBudget || 0);
    const remaining = budget > 0 ? budget - Number(state.usedTokens || 0) - inputEstimate : Infinity;
    return { window, remaining, maxTokens: Math.min(limits.outputLimit, maxTokens, window, remaining) };
}

function pageTimeoutLimits() {
    const configured = Number(readTypedEnv('PIVOT_PPT_MASTER_PAGE_TIMEOUT_MS')) || 150_000;
    const timeoutMs = Math.max(30_000, Math.min(configured, AGENT_MODEL_REQUEST_TIMEOUT_MS));
    const firstResponseTimeoutMs = Math.max(20_000, Math.min(Math.floor(timeoutMs * 0.55), 90_000, timeoutMs));
    return { timeoutMs, firstResponseTimeoutMs };
}

async function invokeModel({ user, state, messages, maxTokens, temperature, hooks, deps, modelCache }) {
    const tokenBudget = Number(state.request?.tokenBudget || 0);
    if (tokenBudget > 0 && Number(state.usedTokens || 0) >= tokenBudget) {
        throw runtime.error('当前任务模型预算已达上限，请提高预算或调整后重试。', 'PPT_MASTER_BUDGET_EXHAUSTED', 429);
    }
    const model = modelCache?.model || await (deps.resolveModel || resolveOutlineModel)(user, state.request);
    if (modelCache) modelCache.model = model;
    const limits = requestLimits(model);
    const inputEstimate = estimateMessagesTokens(messages);
    const capacity = outputCapacity(state, limits, inputEstimate, maxTokens);
    if (capacity.remaining < 1024) {
        throw runtime.error('当前任务剩余模型预算不足以继续精排。', 'PPT_MASTER_BUDGET_EXHAUSTED', 429);
    }
    if (capacity.window < 1024) throw runtime.error('当前提示与模板超出模型上下文窗口，请切换更大窗口的制作模型。', 'PPT_MASTER_UPSTREAM_CONTEXT_LIMIT', 422);
    let effectiveMaxTokens = capacity.maxTokens;
    const { timeoutMs, firstResponseTimeoutMs } = pageTimeoutLimits();

    await hooks.ensureCurrent();
    const startedAt = Date.now();
    let usageRef;
    let releaseQuota = () => {};
    let output;
    const callFn = deps.callModel || callModelJson;
    const buildOptions = withJsonFormat => ({
        user,
        signal: hooks.signal,
        maxTokens: effectiveMaxTokens,
        timeoutMs,
        firstResponseTimeoutMs,
        temperature,
        usageRef,
        quotaManaged: true,
        enableThinking: false,
        budget: deps.budget,
        ...(withJsonFormat ? { responseFormat: { type: 'json_object' } } : {})
    });
    // 同一模型的兼容重发也独立记账。并发时使用页面开始前分配的步骤，不依赖最后一条记录。
    const attempt = async withJsonFormat => {
        usageRef = {};
        const start = Date.now(), timestamp = getBeijingTimestamp();
        let response, failure;
        try {
            response = await callFn(model, messages, buildOptions(withJsonFormat));
        } catch (error) { failure = error; }
        if (state.request.pageStrategy) {
            const estimatedUsage = usageRecord(state, { inputEstimate, originalEstimate: inputEstimate }, usageRef, response, 0, estimateTokens,
                { startedAt: timestamp, durationMs: Date.now() - start, failed: Boolean(failure) });
            const entry = state.usageDiagnostics.at(-1);
            entry.step = hooks.modelStep || state.steps;
            entry.turnSummary = { outcome: failure ? 'model_failed' : 'progressed',
                ...(failure ? { errorCode: normalizeModelError(failure, firstResponseTimeoutMs).code } : {}),
                ...(hooks.modelPage ? { precisionPage: hooks.modelPage } : { visualPlan: true }) };
            if (!deps.callModel && (!failure || entry.inputTokens || entry.outputTokens || entry.reportedTotal)) {
                await recordAgentModelUsage(user, model, messages, response || '', 'ppt_master_engine', state.request.runId || '', {
                    usageRef, budget: deps.budget, estimatedUsage: failure ? { inputTokens: 0, outputTokens: 0 } : estimatedUsage
                });
            }
            if (tokenBudget > 0 && state.usedTokens > tokenBudget) {
                throw runtime.error('本次调用已超过累计预算，已暂停制作，请提高预算后继续。', 'PPT_MASTER_BUDGET_EXHAUSTED', 429);
            }
        }
        if (failure) throw failure;
        return response;
    };
    try {
        if (!deps.callModel) {
            releaseQuota = await ensureModelQuota(user, model, messages, effectiveMaxTokens, { signal: hooks.signal, inputEstimate });
        }
        const preferJsonFormat = !modelCache?.disableJsonResponseFormat;
        try {
            output = await attempt(preferJsonFormat);
        } catch (firstErr) {
            const status = Number(firstErr?.response?.status || firstErr?.statusCode || firstErr?.status);
            if (preferJsonFormat && !MODEL_FAILURE_CODES.has(firstErr?.code)
                && (status === 400 || status === 422 || status === 500) && !hooks.signal?.aborted) {
                if (modelCache && status !== 500) modelCache.disableJsonResponseFormat = true;
                await hooks.ensureCurrent();
                const retry = outputCapacity(state, limits, inputEstimate, maxTokens);
                if (retry.remaining < 1024) throw runtime.error('剩余预算不足以重试，请提高预算后继续。', 'PPT_MASTER_BUDGET_EXHAUSTED', 429);
                effectiveMaxTokens = retry.maxTokens;
                output = await attempt(false);
            } else {
                throw firstErr;
            }
        }
    } catch (error) {
        releaseQuota();
        hooks.signal?.throwIfAborted();
        throw normalizeModelError(error, firstResponseTimeoutMs);
    }
    const durationMs = Date.now() - startedAt;
    try {
        if (state.request.pageStrategy) return { output, usageRef, limits, durationMs };
        const estimatedOut = estimateTokens(typeof output === 'string' ? output : JSON.stringify(output || ''));
        const { totalTokens: used } = require('../../token-accounting').resolveGenerationUsage(usageRef,
            { inputTokens: inputEstimate, outputTokens: estimatedOut });
        state.usedTokens = Number(state.usedTokens || 0) + used;
        if (!deps.callModel) {
            await recordAgentModelUsage(user, model, messages, output, 'ppt_master_engine', state.request?.runId || '', {
                usageRef,
                budget: deps.budget,
                estimatedUsage: { inputTokens: inputEstimate, outputTokens: estimatedOut }
            });
        }
    } finally {
        releaseQuota();
    }
    return { output, usageRef, limits, durationMs };
}

function buildVisualPlanPrompt(precision) {
    return [
        '你是 Pivot 中驱动 PPT Master 官方模板的视觉总监。你的任务是在开始逐页绘制 SVG 之前，为整份演示文稿制定一套高质感、全稿统一且高度契合主题的视觉系统与逐页构图蓝图。',
        '请仔细阅读所选 PPT Master 模板规范（selectedTemplate.designSpec）的沟通方法与风格原则，并结合演示主题自主确定专业配色方案：',
        '- 若模板未限定固定色板，应按主题气质挑选真正高级的配色：例如 AI/机房/工程/硬科技/算力类汇报优先采用深海暗夜科技系（如 #0B1220 底板 + #131F36 卡片底 + #F1F5F9 高对比白字 + #38BDF8 科技青辅助 + #F5A623 琥珀金强调），政企/咨询/经营汇报采用高对比冷静浅色系或深石板蓝系，切忌千篇一律退回单调米黄白底。',
        '- 保证 palette.bg 与 palette.text 具有极高对比度（至少 7:1），且 surface 与 bg 之间有清晰层次。',
        '- role 仅允许使用 PPT Master 标准角色：cover、toc、section、content、ending。',
        precision ? '- 每页都由模型独立绘制，layout 只表达构图意图。逐页给出主视觉、内容层级、背景分区和强调对象，避免整稿反复套用同一套卡片。区分主色和强调色，保证正文区清晰。'
            : '- 每页指定 layout。普通页面优先按内容选择 template（按模板用途排版）、split（左标题右要点）、grid（对比矩阵）、sequence（横向步骤）、steps（纵向步骤）或 linear（分行叙述）。这些页面由宿主按已确认原文生成矢量对象。仅需专门图解或复杂构图时选 custom 逐页精排。',
        '- 依据 expectedComposition 和每页任务变化构图。封面、步骤、方案对比、行动与总结应有各自的视觉层次。页眉、色板和字体可以统一，禁止给所有页复刻同一套大横条或角落插图。',
        '- eyebrow 留空。只在图形承担关系、顺序、对照或引导阅读时使用图形。禁止角落悬空圆环、假徽章以及在不同用途页上重复放置纯装饰。',
        '只返回单个合法 JSON 对象：',
        '{"themeName":"简短中文视觉主题名","palette":{"bg":"#0B1220","surface":"#131F36","surfaceAlt":"#1B2A47","text":"#F1F5F9","muted":"#94A3B8","primary":"#38BDF8","accent":"#F5A623","border":"#243B5E"},"motifs":{"backgroundLayer":"背景层次","coverVisual":"封面主视觉","cardStyle":"内容分区","headerStyle":"标题层级","highlightRule":"强调方式"},"pageBlueprints":[{"page":1,"role":"cover","layout":"template","archetype":"cover","eyebrow":"","visualElement":"主题色块","emphasisNote":"突出主标题"}]}',
        'pageBlueprints 按页序完整返回。普通版式只填 page、role、layout，custom 页再补充 visualElement 和 emphasisNote。'
    ].join('\n');
}

function sanitizeVisualSystem(raw, baseDesign, outline) {
    const parsed = parseJsonObject(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const palette = paletteFor(baseDesign, parsed.palette || {}, outline.productionProfile);
    const m = parsed.motifs && typeof parsed.motifs === 'object' ? parsed.motifs : {};
    const motifs = {
        backgroundLayer: String(m.backgroundLayer || '').trim().slice(0, 200),
        coverVisual: String(m.coverVisual || '').trim().slice(0, 200),
        cardStyle: String(m.cardStyle || '').trim().slice(0, 200),
        headerStyle: String(m.headerStyle || '').trim().slice(0, 200),
        highlightRule: String(m.highlightRule || '').trim().slice(0, 200)
    };
    const byPage = new Map();
    if (Array.isArray(parsed.pageBlueprints)) {
        for (const item of parsed.pageBlueprints) {
            const num = Number(item?.page);
            if (!Number.isInteger(num) || num < 1 || num > outline.pages.length) continue;
            const page = outline.pages[num - 1] || { page: num };
            const defaultRole = pageRoleFor(page, outline.pages.length);
            const role = defaultRole === 'content' ? canonicalPageRole(item.role, defaultRole) : defaultRole;
            byPage.set(num, {
                page: num,
                role,
                ...(componentLayout(item.layout) ? { layout: item.layout } : {}),
                archetype: preferredComposition(page, outline.pages.length) || String(item.archetype || '').trim().slice(0, 80),
                eyebrow: String(item.eyebrow || '').trim().slice(0, 60),
                visualElement: String(item.visualElement || '').trim().slice(0, 200),
                emphasisNote: String(item.emphasisNote || '').trim().slice(0, 160)
            });
        }
    }
    const pageBlueprints = outline.pages.map(page => byPage.get(page.page) || {
        page: page.page,
        role: pageRoleFor(page, outline.pages.length),
        archetype: preferredComposition(page, outline.pages.length) || 'content',
        eyebrow: '',
        visualElement: '',
        emphasisNote: ''
    });
    return {
        themeName: String(parsed.themeName || outline.template?.name || '主题视觉系统').trim().slice(0, 80),
        palette,
        motifs,
        pageBlueprints
    };
}

async function planOutlineVisualSystem({ user, state, outline, baseDesign, templateSpec, hooks, deps = {}, modelCache }) {
    const model = modelCache?.model || await (deps.resolveModel || resolveOutlineModel)(user, state.request);
    if (modelCache) modelCache.model = model;
    const limits = requestLimits(model);
    const payload = {
        selectedTemplate: {
            id: templateSpec?.id || outline.template?.id || '',
            name: outline.template?.name || '',
            visualStyle: baseDesign.visualStyle,
            mode: baseDesign.mode,
            fallbackPalette: { bg: baseDesign.bg, text: baseDesign.text, accent: baseDesign.accent, ...(baseDesign.palette || {}) },
            designSpec: trimSpecForWindow(templateSpec?.text, limits)
        },
        closedTextMode: true,
        deck: {
            title: outline.title,
            totalPages: outline.pages.length,
            audience: outline.productionProfile?.audience || '',
            purpose: outline.productionProfile?.purpose || '',
            style: outline.productionProfile?.style || '',
            colorTone: toneFor(outline.productionProfile),
            minimumBodyFontPt: outline.productionProfile?.minimumBodyFontPt || 18
        },
        outlinePages: outline.pages.map(page => ({
            page: page.page,
            id: page.id,
            role: pageRoleFor(page, outline.pages.length),
            section: page.section || '',
            title: page.title,
            purpose: page.purpose || '',
            layoutHint: page.layoutHint || '',
            expectedComposition: preferredComposition(page, outline.pages.length),
            pointCount: page.points.length,
            pointLengths: page.points.map(point => Array.from(point).length)
        }))
    };
    const messages = [
        { role: 'system', content: buildVisualPlanPrompt(state.request?.pageStrategy === 'precision') },
        { role: 'user', content: JSON.stringify(payload) }
    ];
    const { output } = await invokeModel({
        user, state, messages, maxTokens: MAX_VISUAL_PLAN_OUTPUT_TOKENS, temperature: 0.35, hooks, deps, modelCache
    });
    return sanitizeVisualSystem(output, baseDesign, outline);
}

function buildPageSystemPrompt({ minBodyPx = 24, singleTextObject } = {}) {
    const minBody = DECLARED_SIZES.find(size => size >= minBodyPx) || Math.max(20, Math.ceil(minBodyPx));
    const cardTitleSize = DECLARED_SIZES.find(size => size > minBody) || Math.max(minBody, 28);
    const minTitle = DECLARED_SIZES.find(size => size >= Math.max(28, minBody)) || Math.max(28, minBody);
    const lineDy = Math.ceil(minBody * 1.35);
    return [
        '你是 Pivot 中使用 PPT Master 官方风格模板进行单页视觉精排的资深演示设计师，目标是达到旗舰级发布会/专业咨询汇报水准。',
        '必须遵守 visualRequirements 的正文字号和风格要求，并严格沿用 visualSystem 中已锁定的全稿配色体系（bg / surface / surfaceAlt / text / muted / primary / accent / border）和视觉母版母题（motifs），结合 pageBlueprint 的构图原型（archetype）与视觉元素（visualElement）以及 selectedTemplate.designSpec 的方法论，绘制单页 1280x720 原生矢量 SVG。',
        '【旗舰级视觉构图规范】',
        '- 严禁退回“单调纯色底 + 顶部一条线 + 无框纯文本列表”的低配样貌；每页必须具备明确的视觉锚点、容器层次与色彩主次对比。',
        '- 落实本页构图和信息关系。对比把信息放在同一行并列，流程用顺序或连接，收尾用专用结论区。面对相邻的不同用途页，改变标题或内容区域的位置及结构，不能只改变卡片数量。禁止角落的孤立空圆、空容器和无内容的装饰标记。',
        '- 封面页：用大号主标题及少量已确认的摘要，形成独立封面构图。可采用非对称色块或与主题相关的完整矢量主视觉。',
        '- 内容/步骤/对比页（content / toc / section）：按要点数灵活采用双栏卡片、三列步骤流、2x2 Bento 矩阵或“主结论横幅 + 下方分栏卡片”（<rect rx="12" fill="surface" stroke="border" stroke-width="1"/> + 4px 顶部/左侧强调色条 + 胶囊或圆形序号徽章 01/02/03 + 流程箭头 →）；可在卡片左上角或节点旁点缀 1 个简洁的 20x20 受控单色矢量语义图标（仅用 <path>/<circle>/<rect> 与锁定色板 primary/accent HEX，禁止外部图与 <use>）；每张卡片/每一栏/每一步必须是 <svg> 的直接子级 <g>，严禁用一个外层大 <g> 把多张卡片整体套在一起。',
        `- 卡片内双层排版技巧（兼顾高级层次与原文零篡改）：在同一个 <text> 内，可将每条要点的前半句或冒号前短语放在首行粗体高亮 <tspan x="卡片文字X" dy="0" font-size="${cardTitleSize}" font-weight="bold" fill="primary的HEX">核心短语：</tspan>，后半句紧接在次行 <tspan x="卡片文字X" dy="${lineDy}" font-size="${minBody}" fill="text的HEX">详细说明正文</tspan>，严禁增删任何原文字句或标点。`,
        '- 收尾总结页（ending）：使用顶部/居中核心结论主横幅卡片（surfaceAlt 底 + accent 侧边条）配合下方行动要点卡片网格，形成完整视觉闭环。',
        '【必须严格遵守的 PPT Master 引擎红线（违反将被 SVG 校验器拦截）】',
        '1. 根节点必须是 <svg xmlns="http://www.w3.org/2000/svg" id="页面ID" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="cover|toc|section|content|ending">（注意收尾页角色固定写 ending，切勿写 closing）。',
        singleTextObject
            ? '2. 标题和每条要点各用一个完整的 <text>，换行使用同一对象内的 <tspan>。不得拆成多个文本框。只允许额外加入结构性序号和当前页码。'
            : '2. 已确认标题与要点完整保留。长句可在同一文字对象中分行，或有明确分隔符时在同一卡片内拆排。只允许额外加入结构性序号和当前页码。',
        `3. 字号与可读性：主标题至少 ${minTitle}，所有正文及卡片内全部 <text>/<tspan> 至少 ${minBody}（严禁写 20 或 22 等低于 ${minBody} 的正文字号，也严禁对文字或文字父级 <g> 使用 transform="scale(...)" 缩小字号），结构编号与页码至少 14。font-size 只使用以下无单位纯数字：${DECLARED_SIZES.join('、')}。`,
        '4. 锁定色板与文字对比度（极其重要）：页面中所有 fill、stroke、stop-color 只能严格使用 visualSystem.palette 里给出的 8 个精确 HEX 值（禁止自行编造 #FFFFFF/#000000/rgba(...)/命名色等色板外颜色）；所有文字必须放置在纯色卡片或背景区之上，确保渲染后与底色对比度 >= 4.5:1，禁止任何装饰图形、网格线、水印或强调色条穿过或遮挡文字区域。',
        '5. 唯一 id 与顶层模块边界（极其重要）：① 凡带 data-pptx-role="background|decoration|footer|header|page-number" 的任何元素（如背景 <rect id="bg" ... data-pptx-role="background"/>、装饰线、装饰组）都必须同时写上全页唯一的 id="..."；② <svg> 下每一个直接子级 <g>（包括 data-pptx-role="decoration" 的装饰插画组）都必须声明根坐标系 data-pptx-bounds="x y w h"；非 decoration 顶层 <g> 之间的 data-pptx-bounds 严禁重叠（至少留 16px 间距）。',
        '6. SVG 文本基线与折行（防止越界报错）：SVG <text y="..."> 是文字基线而非顶部！必须保证首行 y >= 所属模块 boundsY + fontSize + 10，末行 y + 0.45*fontSize + 10 <= boundsY + boundsH；中文按每字 1.12*fontSize 估算像素宽度并提前用直接子级 <tspan x="同X" dy="行高"> 换行（严禁在嵌套二层 <tspan> 上写 x/y/dy）；全部可见元素保持在 x∈[48,1232]、y∈[40,680]。',
        '7. 禁用标签与属性：全部样式直接写 SVG 标准属性（fill、stroke、stroke-width、fill-opacity、stroke-opacity、font-size、font-weight），只使用 svg/g/text/tspan/defs/linearGradient/radialGradient/stop/marker/rect/circle/ellipse/path/line/polyline/polygon；严禁使用 <clipPath>/clip-path/<filter>/<fe*>/<pattern>/<symbol>/<use>/<style>/class/style="line-height:..."/<mask>/<foreignObject>/textPath/<script>/on* 事件属性及 HTML 命名实体（如 &nbsp;）；严禁对水平或垂直直线使用 url(#...) 渐变。',
        '8. 紧凑输出要求：请输出紧凑单行 SVG（省略多余缩进、换行与注释），避免数十条重复的冗余背景细线，以加快生成并确保完整闭合 </svg>。',
        '9. 只返回单个合法 JSON 对象：{"svg":"<svg ...>...</svg>","composition":"简短中文版式说明"}，不要附带任何额外说明。'
    ].filter(Boolean).join('\n');
}

function extractRawSvgCandidate(output) {
    let source = output;
    if (typeof source === 'string') {
        const parsed = parseJsonObject(source);
        if (parsed && typeof parsed === 'object') {
            source = parsed;
        }
    }
    const candidate = typeof source === 'string'
        ? source
        : typeof source?.svg === 'string'
            ? source.svg
            : typeof source?.content === 'string'
                ? source.content
                : typeof source?.text === 'string'
                    ? source.text
                    : '';
    // 外层 JSON 偶发语法瑕疵导致 parseJsonObject 失败时，若内嵌 SVG 带 JSON 转义引号，先反转义还原。
    if (candidate && /<svg\b[^>]*\\"/iu.test(candidate)) {
        return candidate
            .replace(/\\"/gu, '"')
            .replace(/\\n/gu, '\n')
            .replace(/\\r/gu, '\r')
            .replace(/\\t/gu, '\t')
            .replace(/\\\\/gu, '\\');
    }
    return candidate;
}

function extractSvg(output, page, options = {}) {
    const raw = extractRawSvgCandidate(output);
    const defaultPageRole = options.defaultPageRole || (page ? pageRoleFor(page, options.totalPages || page.page || 1) : 'content');
    return normalizeAuthoringSvg(raw, {
        page,
        defaultPageRole,
        declaredSizes: DECLARED_SIZES,
        contract: options.contract || null,
        singleTextObject: options.singleTextObject,
        palette: options.palette || null,
        minBodyPx: options.minBodyPx || 0,
        totalPages: options.totalPages || 0
    });
}

function extractSvgDiagnostics(checkResult) {
    const lines = String(checkResult?.stdout || '').split(/\r?\n/u)
        .filter(line => /\[ERROR\]|overlap|bounds|font-size|overflow|exceed|stable id|unique ids|nested <tspan>|unsupported inline style|clip-path|gradient|marker/iu.test(line))
        .map(line => line.trim())
        .filter(Boolean);
    return lines.slice(0, 14).join('\n').slice(0, 1400);
}

async function authorOutlinePage({ user, state, outline, page, contract, design, visualSystem, templateSpec, retryFeedback, hooks, deps = {}, modelCache }) {
    const model = modelCache?.model || await (deps.resolveModel || resolveOutlineModel)(user, state.request);
    if (modelCache) modelCache.model = model;
    const limits = requestLimits(model);
    const pageRole = pageRoleFor(page, outline.pages.length);
    const blueprint = visualSystem?.pageBlueprints?.find(item => item.page === page.page) || null;
    let compactBudget = limits.outputLimit <= COMPACT_OUTPUT_LIMIT_THRESHOLD || retryFeedback?.truncated || retryFeedback?.timedOut || retryFeedback?.invalidSvg;
    const resolvedRole = pageRole === 'content' ? canonicalPageRole(blueprint?.role, pageRole) : pageRole;
    const expectedComposition = preferredComposition(page, outline.pages.length) || blueprint?.archetype || 'content';
    const minBody = minimumBodyPx(outline.productionProfile);
    const singleTextObject = state.engine?.checklistGroupedValues !== 1;
    const activePalette = outline.productionProfile ? (design?.palette || visualSystem?.palette || null) : null;
    const userPayload = {
        selectedTemplate: {
            id: templateSpec?.id || outline.template?.id || '',
            name: outline.template?.name || '',
            visualStyle: design.visualStyle,
            mode: design.mode,
            designSpec: compactPageSpec(templateSpec?.text, limits)
        },
        visualSystem: visualSystem ? {
            themeName: visualSystem.themeName,
            palette: visualSystem.palette,
            motifs: visualSystem.motifs
        } : {
            themeName: outline.template?.name || design.visualStyle,
            palette: { bg: design.bg, text: design.text, accent: design.accent, ...(design.palette || {}) }
        },
        pageBlueprint: { ...blueprint, eyebrow: '', role: resolvedRole, archetype: expectedComposition },
        visualRequirements: { minimumBodyFontPx: minimumBodyPx(outline.productionProfile),
            lockedPalette: true, style: outline.productionProfile?.style || '' },
        adjacentCompositions: (visualSystem?.pageBlueprints || []).filter(item => Math.abs(item.page - page.page) === 1)
            .map(({ page, archetype }) => ({ page, archetype })),
        closedTextRule: '可见文字只用本页 requiredTitle 和 requiredPoints 的原文、结构编号及当前页码。模板示例、栏目标签、章节名、页面用途和风格说明只指导版式。遇到 retryFeedback.unexpectedItems 时移除对应的新增文字，保留完整的已确认原文。',
        deck: {
            title: outline.title,
            totalPages: outline.pages.length,
            audience: outline.productionProfile?.audience || '',
            purpose: outline.productionProfile?.purpose || '',
            style: outline.productionProfile?.style || '',
            colorTone: toneFor(outline.productionProfile),
            minimumBodyFontPt: outline.productionProfile?.minimumBodyFontPt || 18
        },
        page: {
            page: page.page,
            totalPages: outline.pages.length,
            id: page.id,
            role: resolvedRole,
            section: page.section || '',
            layoutHint: page.layoutHint || '',
            purpose: page.purpose || '',
            requiredTitle: contract.title,
            requiredPoints: contract.values.map(item => item.text)
        },
        ...(retryFeedback ? { retryFeedback } : {})
    };
    const buildMessages = compact => [
        { role: 'system', content: compact ? [
            '只输出一个 JSON 对象 {"svg":"完整 SVG"}。仅使用已确认的 requiredTitle、requiredPoints 原文，不加新字。不要输出说明或注释。',
            '根 svg 使用 xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC"，声明 id 和 data-pptx-page-role。',
            '用纯色背景和少量图形表达关系。仅用 svg、g、rect、line、text、tspan，统一使用锁定色板的 HEX 色值，文字对比度至少 4.5。背景要有 id 和 data-pptx-role="background"。',
            '标题和每条要点分置于互不重叠的顶层 g，带唯一 id 和 data-pptx-bounds="x y w h"。文字置于框内并用 tspan 折行，字号至少 ' + minBody + '，使用 ' + DECLARED_SIZES.filter(n => n >= minBody).join('、') + '。'
        ].join('\n') : buildPageSystemPrompt({ minBodyPx: minBody, singleTextObject }) },
        { role: 'user', content: JSON.stringify(compact ? {
            ...userPayload,
            selectedTemplate: { ...userPayload.selectedTemplate, designSpec: userPayload.selectedTemplate.designSpec.slice(0, 1000) },
            visualSystem: { palette: userPayload.visualSystem.palette },
            adjacentCompositions: undefined,
            compactSvgRule: '优先保留所有已确认标题和要点；先减少装饰与重复节点，再缩短 SVG，确保完整闭合 </svg>。'
        } : userPayload) }
    ];
    let messages = buildMessages(compactBudget);
    if (!compactBudget && outputCapacity(state, limits, estimateMessagesTokens(messages), MAX_PAGE_OUTPUT_TOKENS).maxTokens < COMPACT_OUTPUT_LIMIT_THRESHOLD) {
        compactBudget = true;
        messages = buildMessages(true);
    }
    const { output, usageRef } = await invokeModel({
        user,
        state,
        messages,
        maxTokens: compactBudget ? COMPACT_PAGE_OUTPUT_TOKENS : MAX_PAGE_OUTPUT_TOKENS,
        temperature: retryFeedback ? 0.2 : 0.35,
        hooks,
        deps,
        modelCache
    });
    const rawCandidate = extractRawSvgCandidate(output);
    if (usageRef.truncated && !/<\/svg>/iu.test(rawCandidate)) {
        throw runtime.error('模型输出被截断，无法生成完整单页 SVG。', 'PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED', 422);
    }
    try {
        return extractSvg(output, page, {
            defaultPageRole: resolvedRole,
            singleTextObject,
            totalPages: outline.pages.length,
            contract,
            palette: activePalette,
            minBodyPx: minBody
        });
    } catch (err) {
        if (usageRef.truncated && (err?.code === 'PPT_MASTER_OUTLINE_AI_SVG_INVALID' || err?.code === 'PPT_MASTER_OUTLINE_SOURCE_XML')) {
            throw runtime.error('模型输出被截断，无法生成完整单页 SVG。', 'PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED', 422);
        }
        throw err;
    }
}

module.exports = {
    RUN_LEVEL_MODEL_ERRORS,
    TRANSIENT_MODEL_ERRORS,
    MODEL_FAILURE_CODES,
    planOutlineVisualSystem,
    sanitizeVisualSystem,
    authorOutlinePage,
    extractSvg,
    extractSvgDiagnostics,
    pageRoleFor
};
