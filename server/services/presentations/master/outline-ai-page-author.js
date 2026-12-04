'use strict';

const runtime = require('./runtime');
const { getRunnableModelForUserAsync, getModelDailyUsageAsync } = require('../../models');
const { callModelJson, recordAgentModelUsage, AGENT_MODEL_REQUEST_TIMEOUT_MS } = require('../../agent-model');
const { normalizeChatError } = require('../../chat-errors');
const { estimateMessagesTokens } = require('../../context-budget');
const { estimateTokens } = require('../../../llm');
const { ensureModelQuota } = require('../../model-daily-quota');
const { requestLimits } = require('./context');
const { DECLARED_TYPOGRAPHY } = require('./outline-layout');
const { canonicalPageRole, normalizeAuthoringSvg } = require('./outline-ai-svg-normalizer');

const MAX_PAGE_OUTPUT_TOKENS = 10240;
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
    'PPT_MASTER_MODEL_CONNECTION',
    'PPT_MASTER_MODEL_TIMEOUT',
    'PPT_MASTER_MODEL_RATE_LIMIT',
    'AI_QUEUE_FULL',
    'AI_QUEUE_TIMEOUT'
]);

const MODEL_FAILURE_CODES = new Set([
    ...RUN_LEVEL_MODEL_ERRORS,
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

function validHex(value) {
    const raw = typeof value === 'string' ? value.trim().toUpperCase() : '';
    return /^#[0-9A-F]{6}$/u.test(raw) ? raw : '';
}

function relativeLuminance(hex) {
    const rgb = [1, 3, 5].map(offset => {
        const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function contrastRatio(firstHex, secondHex) {
    const a = relativeLuminance(firstHex), b = relativeLuminance(secondHex);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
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

function outputCapacity(state, limits, inputEstimate, maxTokens) {
    const window = limits.unbounded ? Infinity : limits.contextWindow - inputEstimate - 256;
    const budget = Number(state.request?.tokenBudget || 0);
    const remaining = budget > 0 ? budget - Number(state.usedTokens || 0) - inputEstimate : Infinity;
    return { window, remaining, maxTokens: Math.min(limits.outputLimit, maxTokens, window, remaining) };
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
    const effectiveMaxTokens = capacity.maxTokens;

    await hooks.ensureCurrent();
    const usageRef = {};
    let releaseQuota = () => {};
    let output;
    const callFn = deps.callModel || callModelJson;
    const buildOptions = withJsonFormat => ({
        user,
        signal: hooks.signal,
        maxTokens: effectiveMaxTokens,
        firstResponseTimeoutMs: AGENT_MODEL_REQUEST_TIMEOUT_MS,
        temperature,
        usageRef,
        quotaManaged: true,
        enableThinking: false,
        budget: deps.budget,
        ...(withJsonFormat ? { responseFormat: { type: 'json_object' } } : {})
    });
    try {
        if (!deps.callModel) {
            releaseQuota = await ensureModelQuota(user, model, messages, effectiveMaxTokens, { signal: hooks.signal, inputEstimate });
        }
        const preferJsonFormat = !modelCache?.disableJsonResponseFormat;
        try {
            output = await callFn(model, messages, buildOptions(preferJsonFormat));
        } catch (firstErr) {
            const status = Number(firstErr?.response?.status || firstErr?.statusCode || firstErr?.status);
            if (preferJsonFormat && status === 400 && !hooks.signal?.aborted) {
                if (modelCache) modelCache.disableJsonResponseFormat = true;
                output = await callFn(model, messages, buildOptions(false));
            } else {
                throw firstErr;
            }
        }
    } catch (error) {
        releaseQuota();
        hooks.signal?.throwIfAborted();
        throw normalizeModelError(error, AGENT_MODEL_REQUEST_TIMEOUT_MS);
    }
    try {
        const estimatedOut = estimateTokens(typeof output === 'string' ? output : JSON.stringify(output || ''));
        const usage = usageRef.usage && typeof usageRef.usage === 'object' ? usageRef.usage : {};
        const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? usageRef.inputTokens) || inputEstimate;
        const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? usageRef.outputTokens) || estimatedOut;
        const used = Number(usage.total_tokens ?? usageRef.totalTokens) || (promptTokens + completionTokens);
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
    return { output, usageRef, limits };
}

function buildVisualPlanPrompt(closedTextMode = false) {
    return [
        '你是 Pivot 中驱动 PPT Master 官方模板的视觉总监。你的任务是在开始逐页绘制 SVG 之前，为整份演示文稿制定一套高质感、全稿统一且高度契合主题的视觉系统与逐页构图蓝图。',
        '请仔细阅读所选 PPT Master 模板规范（selectedTemplate.designSpec）的沟通方法与风格原则，并结合演示主题自主确定专业配色方案：',
        '- 若模板未限定固定色板，应按主题气质挑选真正高级的配色：例如 AI/机房/工程/硬科技/算力类汇报优先采用深海暗夜科技系（如 #0B1220 底板 + #131F36 卡片底 + #F1F5F9 高对比白字 + #38BDF8 科技青辅助 + #F5A623 琥珀金强调），政企/咨询/经营汇报采用高对比冷静浅色系或深石板蓝系，切忌千篇一律退回单调米黄白底。',
        '- 保证 palette.bg 与 palette.text 具有极高对比度（至少 7:1），且 surface 与 bg 之间有清晰层次。',
        '- role 仅允许使用 PPT Master 标准角色：cover、toc、section、content、ending。',
        closedTextMode
            ? '- 当前大纲已开启严格闭合文本模式：所有 pageBlueprints 的 eyebrow 必须为空字符串 ""，motifs 中严禁规划英文眉标、额外副标题或未确认说明词句；允许使用纯数字序号徽章（01 / 02 / 03）、精确页码（如 01 / 08）以及坐标网格、雷达环、几何插画、卡片边框与强调色条构建高级视觉张力。'
            : '- 为每一页规划差异化的构图原型（archetype）、精炼英文大写眉标（eyebrow，2-4 词）与具体矢量视觉元素（visualElement，例如封面坐标网格与同心雷达圆、三节点横向步骤流、终端架构面板+流程箭头、双栏对比卡片、Bento 卡片网格、收尾结论横幅），让整套 1-N 页既风格统一又有丰富节奏变化。',
        '只返回单个合法 JSON 对象：',
        '{"themeName":"简短中文视觉主题名","palette":{"bg":"#0B1220","surface":"#131F36","surfaceAlt":"#1B2A47","text":"#F1F5F9","muted":"#94A3B8","primary":"#38BDF8","accent":"#F5A623","border":"#243B5E"},"motifs":{"backgroundLayer":"背景微纹理或坐标网格说明","coverVisual":"封面主体几何/图形视觉说明","cardStyle":"卡片圆角、边框与强调色条规则","headerStyle":"装饰短线与标题层级规则","highlightRule":"正文关键词与首句分层高亮规则"},"pageBlueprints":[{"page":1,"role":"cover","archetype":"asymmetric-hero-radar","eyebrow":"","visualElement":"右侧坐标网格与同心雷达圆环","emphasisNote":"高亮核心硬件与关键结论"}]}'
    ].join('\n');
}

function sanitizeVisualSystem(raw, baseDesign, outline) {
    const parsed = parseJsonObject(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const p = parsed.palette && typeof parsed.palette === 'object' ? parsed.palette : {};
    const bg = validHex(p.bg) || baseDesign.bg;
    const isDark = relativeLuminance(bg) < 0.22;
    let text = validHex(p.text) || (isDark ? '#F1F5F9' : baseDesign.text);
    if (contrastRatio(bg, text) < 4.5) text = isDark ? '#F1F5F9' : '#0F172A';
    const accent = validHex(p.accent) || baseDesign.accent;
    const primary = validHex(p.primary) || accent;
    const surface = validHex(p.surface) || (isDark ? '#142038' : '#FFFFFF');
    const surfaceAlt = validHex(p.surfaceAlt) || (isDark ? '#1C2C4A' : '#F8FAFC');
    const muted = validHex(p.muted) || (isDark ? '#94A3B8' : '#475569');
    const border = validHex(p.border) || (isDark ? '#263B5E' : '#CBD5E1');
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
            const defaultRole = pageRoleFor(outline.pages[num - 1] || { page: num }, outline.pages.length);
            byPage.set(num, {
                page: num,
                role: canonicalPageRole(item.role, defaultRole),
                archetype: String(item.archetype || '').trim().slice(0, 80),
                eyebrow: String(item.eyebrow || '').trim().slice(0, 60),
                visualElement: String(item.visualElement || '').trim().slice(0, 200),
                emphasisNote: String(item.emphasisNote || '').trim().slice(0, 160)
            });
        }
    }
    const pageBlueprints = outline.pages.map(page => byPage.get(page.page) || {
        page: page.page,
        role: pageRoleFor(page, outline.pages.length),
        archetype: page.page === 1 ? 'asymmetric-hero-visual' : 'structured-cards',
        eyebrow: '',
        visualElement: '',
        emphasisNote: ''
    });
    return {
        themeName: String(parsed.themeName || outline.template?.name || '主题视觉系统').trim().slice(0, 80),
        palette: { bg, surface, surfaceAlt, text, muted, primary, accent, border },
        motifs,
        pageBlueprints
    };
}

async function planOutlineVisualSystem({ user, state, outline, baseDesign, templateSpec, hooks, deps = {}, modelCache }) {
    const model = modelCache?.model || await (deps.resolveModel || resolveOutlineModel)(user, state.request);
    if (modelCache) modelCache.model = model;
    const limits = requestLimits(model);
    const closedTextMode = outline.availableMaterials === true;
    const payload = {
        selectedTemplate: {
            id: templateSpec?.id || outline.template?.id || '',
            name: outline.template?.name || '',
            visualStyle: baseDesign.visualStyle,
            mode: baseDesign.mode,
            fallbackPalette: { bg: baseDesign.bg, text: baseDesign.text, accent: baseDesign.accent, ...(baseDesign.palette || {}) },
            designSpec: trimSpecForWindow(templateSpec?.text, limits)
        },
        closedTextMode,
        deck: {
            title: outline.title,
            totalPages: outline.pages.length,
            audience: outline.productionProfile?.audience || '',
            purpose: outline.productionProfile?.purpose || '',
            style: outline.productionProfile?.style || ''
        },
        outlinePages: outline.pages.map(page => ({
            page: page.page,
            id: page.id,
            role: pageRoleFor(page, outline.pages.length),
            section: page.section || '',
            title: page.title,
            purpose: page.purpose || '',
            layoutHint: page.layoutHint || '',
            pointCount: page.points.length
        }))
    };
    const messages = [
        { role: 'system', content: buildVisualPlanPrompt(closedTextMode) },
        { role: 'user', content: JSON.stringify(payload) }
    ];
    const { output } = await invokeModel({
        user, state, messages, maxTokens: MAX_VISUAL_PLAN_OUTPUT_TOKENS, temperature: 0.35, hooks, deps, modelCache
    });
    return sanitizeVisualSystem(output, baseDesign, outline);
}

function buildPageSystemPrompt({ closedTextMode = false, compactBudget = false } = {}) {
    return [
        '你是 Pivot 中使用 PPT Master 官方风格模板进行单页视觉精排的资深演示设计师，目标是达到旗舰级发布会/专业咨询汇报水准。',
        '必须严格沿用 visualSystem 中已锁定的全稿配色体系（bg / surface / surfaceAlt / text / muted / primary / accent / border）和视觉母版母题（motifs），结合 pageBlueprint 的构图原型（archetype）与视觉元素（visualElement）以及 selectedTemplate.designSpec 的方法论，绘制单页 1280x720 原生矢量 SVG。',
        '【旗舰级视觉构图规范】',
        '- 严禁退回“单调纯色底 + 顶部一条线 + 无框纯文本列表”的低配样貌；每页必须具备明确的视觉锚点、容器层次与色彩主次对比。',
        closedTextMode
            ? '- 封面页（cover）：采用非对称大片感构图——左侧（x∈[80,700]）放强调色短横线、大号粗体主标题（48 或 56）及带圆角边框的要点摘要卡片；右侧（x∈[760,1200]）在独立 <g id="hero-deco" data-pptx-bounds="760 110 440 500" data-pptx-role="decoration"> 内绘制与主题契合的精致矢量主视觉（同心雷达环、节点拓扑或几何层叠卡片，不写额外说明词句）。'
            : '- 封面页（cover）：采用非对称大片感构图——左侧（x∈[80,700]）放强调色短横线、英文大写眉标（font-size="16"）、大号粗体主标题（48 或 56）、带高亮关键词的摘要卡片及底部分隔落款；右侧（x∈[760,1200]）在独立 <g id="hero-deco" data-pptx-bounds="760 110 440 500" data-pptx-role="decoration"> 内绘制与主题强相关的精致矢量主视觉（同心雷达环、坐标网格、架构节点或几何层叠图形）。',
        '- 内容/步骤/对比页（content / toc / section）：按要点数灵活采用双栏卡片、三列步骤流、2x2 Bento 矩阵或“主结论横幅 + 下方分栏卡片”（<rect rx="12" fill="surface" stroke="border" stroke-width="1"/> + 4px 顶部/左侧强调色条 + 胶囊或圆形序号徽章 01/02/03 + 流程箭头 →）。',
        '- 卡片内双层排版技巧（兼顾高级层次与原文零篡改）：在同一个 <text> 内，可将每条要点的前半句或冒号前短语放在首行粗体高亮 <tspan x="卡片文字X" dy="0" font-size="22" font-weight="bold" fill="primary">核心短语：</tspan>，后半句紧接在次行 <tspan x="卡片文字X" dy="32" font-size="18" fill="text">详细说明正文</tspan>，严禁增删任何原文字句或标点。',
        '- 收尾总结页（ending）：使用顶部/居中核心结论主横幅卡片（surfaceAlt 底 + accent 侧边条）配合下方行动要点卡片网格，形成完整视觉闭环。',
        '【必须严格遵守的 PPT Master 引擎红线（违反将被 SVG 校验器拦截）】',
        '1. 根节点必须是 <svg xmlns="http://www.w3.org/2000/svg" id="页面ID" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="cover|toc|section|content|ending">（注意收尾页角色固定写 ending，切勿写 closing）。',
        closedTextMode
            ? '2. 严格闭合文本模式（最高优先级）：requiredTitle 与每条 requiredPoints 必须一字不差地完整出现在各自单个 <text> 内（长句在该 <text> 内用直接子级 <tspan x="..." dy="..."> 换行或高亮，严禁拆到两个 <text>）；除标题、确认要点、纯数字序号徽章（01 / 02 / 03）和本页页码（如 01）外，严禁出现任何其他中文词句、英文眉标、副标题或落款文字。'
            : '2. 文字零篡改且单一可回读：requiredTitle 与每条 requiredPoints 必须一字不差地完整出现在各自单个 <text> 元素内（长句在该 <text> 内用直接子级 <tspan x="..." dy="..."> 换行或用内联 <tspan fill="..."> 高亮关键词，严禁将同一条要点拆成两个无连接标点的 <text>；严禁增删数字、单位、型号或编造未提供的事实与“待核对”字样）。',
        `3. 字号白名单：所有 font-size 仅允许使用以下无单位纯数字：${DECLARED_SIZES.join('、')}。`,
        '4. 唯一 id 与顶层模块边界（极其重要）：① 凡带 data-pptx-role="background|decoration|footer|header|page-number" 的任何元素（如背景 <rect id="bg" ... data-pptx-role="background"/>、装饰线、装饰组）都必须同时写上全页唯一的 id="..."；② <svg> 下每一个直接子级 <g>（包括 data-pptx-role="decoration" 的装饰插画组）都必须声明根坐标系 data-pptx-bounds="x y w h"；非 decoration 顶层 <g> 之间的 data-pptx-bounds 严禁重叠（至少留 16px 间距）。',
        '5. SVG 文本基线与折行（防止越界报错）：SVG <text y="..."> 是文字基线而非顶部！必须保证首行 y >= 所属模块 boundsY + fontSize + 10，末行 y + 0.45*fontSize + 10 <= boundsY + boundsH；中文按每字 1.12*fontSize 估算像素宽度并提前用直接子级 <tspan x="同X" dy="行高"> 换行（严禁在嵌套二层 <tspan> 上写 x/y/dy）；全部可见元素保持在 x∈[48,1232]、y∈[40,680]。',
        '6. 禁用属性：全部样式直接写 SVG 标准属性（fill、stroke、stroke-width、fill-opacity、stroke-opacity、font-size、font-weight），严禁使用 <style>、class、style="line-height:..."、<mask>、<foreignObject>、textPath、<script>、on* 事件属性及 HTML 命名实体（如 &nbsp;）；严禁对水平或垂直直线使用 url(#...) 渐变。',
        compactBudget
            ? '7. 紧凑输出预算：请输出单行紧凑 SVG（省略多余缩进换行与注释），装饰插画用 3-6 个精炼几何图元表达，避免大量重复网格线，确保整段 SVG 控制在 4500 字符以内并完整闭合 </svg>。'
            : '7. 输出要求：保持 SVG 结构整洁紧凑，避免数十条重复的冗余背景细线，确保完整闭合 </svg>。',
        '8. 只返回单个合法 JSON 对象：{"svg":"<svg ...>...</svg>","composition":"简短中文版式说明"}，不要附带任何额外说明。'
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
    return typeof source === 'string'
        ? source
        : typeof source?.svg === 'string'
            ? source.svg
            : typeof source?.content === 'string'
                ? source.content
                : typeof source?.text === 'string'
                    ? source.text
                    : '';
}

function extractSvg(output, page, options = {}) {
    const raw = extractRawSvgCandidate(output);
    const defaultPageRole = options.defaultPageRole || (page ? pageRoleFor(page, options.totalPages || page.page || 1) : 'content');
    return normalizeAuthoringSvg(raw, {
        page,
        defaultPageRole,
        declaredSizes: DECLARED_SIZES,
        contract: options.contract || null
    });
}

function extractSvgDiagnostics(checkResult) {
    const lines = String(checkResult?.stdout || '').split(/\r?\n/u)
        .filter(line => /\[ERROR\]|overlap|bounds|font-size|overflow|exceed|stable id|unique ids|nested <tspan>|unsupported inline style/iu.test(line))
        .map(line => line.trim())
        .filter(Boolean);
    return lines.slice(0, 14).join('\n').slice(0, 1400);
}

async function authorOutlinePage({ user, state, outline, page, contract, design, visualSystem, templateSpec, retryFeedback, hooks, deps = {}, modelCache }) {
    const model = modelCache?.model || await (deps.resolveModel || resolveOutlineModel)(user, state.request);
    if (modelCache) modelCache.model = model;
    const limits = requestLimits(model);
    const pageRole = pageRoleFor(page, outline.pages.length);
    const prevPage = outline.pages[page.page - 2];
    const nextPage = outline.pages[page.page];
    const blueprint = visualSystem?.pageBlueprints?.find(item => item.page === page.page) || null;
    const closedTextMode = outline.availableMaterials === true;
    const compactBudget = limits.outputLimit < COMPACT_OUTPUT_LIMIT_THRESHOLD || retryFeedback?.truncated || retryFeedback?.timedOut;
    const resolvedRole = canonicalPageRole(blueprint?.role || pageRole, pageRole);
    const userPayload = {
        selectedTemplate: {
            id: templateSpec?.id || outline.template?.id || '',
            name: outline.template?.name || '',
            visualStyle: design.visualStyle,
            mode: design.mode,
            designSpec: trimSpecForWindow(templateSpec?.text, limits)
        },
        visualSystem: visualSystem ? {
            themeName: visualSystem.themeName,
            palette: visualSystem.palette,
            motifs: visualSystem.motifs
        } : {
            themeName: outline.template?.name || design.visualStyle,
            palette: { bg: design.bg, text: design.text, accent: design.accent, ...(design.palette || {}) }
        },
        ...(blueprint ? { pageBlueprint: { ...(closedTextMode ? { ...blueprint, eyebrow: '' } : blueprint), role: resolvedRole } } : {}),
        ...(closedTextMode ? { closedTextRule: '当前大纲已开启严格闭合文本模式：requiredTitle 与每条 requiredPoints 必须逐字完整出现在各自单个 <text> 中；除纯数字序号徽章（01 / 02 / 03）和当前页码外，严禁新增任何其他中文词句、英文眉标、副标题或落款文字，请用卡片层次、几何插画、强调色条与同 <text> 内双层 <tspan> 打造高级版式。' } : {}),
        deck: {
            title: outline.title,
            totalPages: outline.pages.length,
            audience: outline.productionProfile?.audience || '',
            purpose: outline.productionProfile?.purpose || '',
            style: outline.productionProfile?.style || ''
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
            requiredPoints: contract.values.map(item => item.text),
            previousPageTitle: prevPage?.title || '',
            nextPageTitle: nextPage?.title || ''
        },
        ...(retryFeedback ? { retryFeedback } : {})
    };
    const buildMessages = compact => [
        { role: 'system', content: buildPageSystemPrompt({ closedTextMode, compactBudget: compact }) },
        { role: 'user', content: JSON.stringify(compact ? {
            ...userPayload,
            selectedTemplate: { ...userPayload.selectedTemplate, designSpec: userPayload.selectedTemplate.designSpec.slice(0, 5000) },
            compactSvgRule: '优先保留所有已确认标题和要点；先减少装饰与重复节点，再缩短 SVG，确保完整闭合 </svg>。'
        } : userPayload) }
    ];
    let messages = buildMessages(compactBudget);
    if (!compactBudget && outputCapacity(state, limits, estimateMessagesTokens(messages), MAX_PAGE_OUTPUT_TOKENS).maxTokens < COMPACT_OUTPUT_LIMIT_THRESHOLD) {
        messages = buildMessages(true);
    }
    const { output, usageRef } = await invokeModel({
        user,
        state,
        messages,
        maxTokens: MAX_PAGE_OUTPUT_TOKENS,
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
        return extractSvg(output, page, { defaultPageRole: resolvedRole, totalPages: outline.pages.length, contract });
    } catch (err) {
        if (usageRef.truncated && (err?.code === 'PPT_MASTER_OUTLINE_AI_SVG_INVALID' || err?.code === 'PPT_MASTER_OUTLINE_SOURCE_XML')) {
            throw runtime.error('模型输出被截断，无法生成完整单页 SVG。', 'PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED', 422);
        }
        throw err;
    }
}

module.exports = {
    RUN_LEVEL_MODEL_ERRORS,
    MODEL_FAILURE_CODES,
    planOutlineVisualSystem,
    sanitizeVisualSystem,
    authorOutlinePage,
    extractSvg,
    extractSvgDiagnostics,
    pageRoleFor
};
