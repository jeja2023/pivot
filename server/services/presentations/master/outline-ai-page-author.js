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

const MAX_PAGE_OUTPUT_TOKENS = 8192;
const MIN_PAGE_OUTPUT_TOKENS = 2048;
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
    if (page.page === totalPages && totalPages > 2 && /closing|summary|ending|conclusion|总结|结尾|致谢/iu.test(hint + ' ' + page.title)) return 'closing';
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

async function invokeModel({ user, state, messages, maxTokens, temperature, hooks, deps, modelCache }) {
    const tokenBudget = Number(state.request?.tokenBudget || 0);
    if (tokenBudget > 0 && Number(state.usedTokens || 0) >= tokenBudget) {
        throw runtime.error('当前任务模型预算已达上限，请提高预算或调整后重试。', 'PPT_MASTER_BUDGET_EXHAUSTED', 429);
    }
    const model = modelCache?.model || await (deps.resolveModel || resolveOutlineModel)(user, state.request);
    if (modelCache) modelCache.model = model;
    const limits = requestLimits(model);
    const inputEstimate = estimateMessagesTokens(messages);
    const remainingBudget = tokenBudget > 0 ? Math.max(0, tokenBudget - Number(state.usedTokens || 0)) : Infinity;
    if (Number.isFinite(remainingBudget) && inputEstimate + 1024 > remainingBudget) {
        throw runtime.error('当前任务剩余模型预算不足以继续精排。', 'PPT_MASTER_BUDGET_EXHAUSTED', 429);
    }
    const windowAvailable = Number.isFinite(limits.contextWindow) && limits.contextWindow > 0
        ? Math.max(1024, limits.contextWindow - inputEstimate - 256)
        : maxTokens;
    const effectiveMaxTokens = Math.min(
        limits.outputLimit || maxTokens,
        maxTokens,
        windowAvailable,
        Number.isFinite(remainingBudget) ? Math.max(1024, remainingBudget - inputEstimate) : maxTokens
    );

    await hooks.ensureCurrent();
    const usageRef = {};
    let releaseQuota = () => {};
    let output;
    try {
        if (!deps.callModel) {
            releaseQuota = await ensureModelQuota(user, model, messages, effectiveMaxTokens, { signal: hooks.signal, inputEstimate });
        }
        output = await (deps.callModel || callModelJson)(model, messages, {
            user,
            signal: hooks.signal,
            maxTokens: effectiveMaxTokens,
            firstResponseTimeoutMs: AGENT_MODEL_REQUEST_TIMEOUT_MS,
            temperature,
            usageRef,
            quotaManaged: true,
            enableThinking: false,
            budget: deps.budget,
            responseFormat: { type: 'json_object' }
        });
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
        closedTextMode
            ? '- 当前大纲已开启严格闭合文本模式：所有 pageBlueprints 的 eyebrow 必须为空字符串 ""，motifs 中严禁规划英文眉标、数字徽标文字、额外副标题或页脚落款，全部视觉张力须通过坐标网格、雷达环、几何插画、卡片边框与强调色条构建。'
            : '- 为每一页规划差异化的构图原型（archetype）、精炼英文大写眉标（eyebrow，2-4 词）与具体矢量视觉元素（visualElement，例如封面坐标网格与同心雷达圆、三节点横向步骤流、终端命令面板+架构箭头、双栏对比卡片、数据/要点卡片网格、收尾结论横幅），让整套 1-N 页既风格统一又有丰富节奏变化。',
        '只返回单个合法 JSON 对象：',
        '{"themeName":"简短中文视觉主题名","palette":{"bg":"#0B1220","surface":"#131F36","surfaceAlt":"#1B2A47","text":"#F1F5F9","muted":"#94A3B8","primary":"#38BDF8","accent":"#F5A623","border":"#243B5E"},"motifs":{"backgroundLayer":"背景微纹理或坐标网格说明","coverVisual":"封面主体几何/图形视觉说明","cardStyle":"卡片圆角、边框与强调色条规则","headerStyle":"装饰短线与标题层级规则","highlightRule":"正文关键词高亮规则"},"pageBlueprints":[{"page":1,"role":"cover","archetype":"asymmetric-hero-radar","eyebrow":"","visualElement":"右侧坐标网格与同心雷达圆环","emphasisNote":"高亮核心硬件与关键结论"}]}'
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
            byPage.set(num, {
                page: num,
                role: String(item.role || '').trim().slice(0, 32),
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

function buildPageSystemPrompt(closedTextMode = false) {
    return [
        '你是 Pivot 中使用 PPT Master 官方风格模板进行单页视觉精排的资深演示设计师，目标是达到旗舰级发布会/专业汇报水准。',
        '必须严格沿用 visualSystem 中已锁定的全稿配色体系（bg / surface / surfaceAlt / text / muted / primary / accent / border）和视觉母版母题（motifs），结合 pageBlueprint 的构图原型（archetype）与视觉元素（visualElement）以及 selectedTemplate.designSpec 的方法论，绘制单页 1280x720 原生矢量 SVG。',
        '【高级视觉设计要求】',
        '- 严禁把页面画成“单调纯色底 + 顶部一条线 + 普通无样式项目符号列表”。',
        closedTextMode
            ? '- 封面页（cover）：采用非对称大片感构图——左侧放强调色短横线、大号粗体主标题（48 或 56）及带高亮关键词的要点卡片；右侧 35%–45% 区域绘制与主题强相关的精致纯矢量主视觉插画（如低透明坐标网格线 + 同心圆/雷达环/架构节点/几何层叠图形，标记 data-pptx-role="decoration"，图形内不放任何文字）。'
            : '- 封面页（cover）：采用非对称大片感构图——左侧放强调色短横线、英文大写眉标（font-size="16"）、大号粗体主标题（48 或 56）、高亮关键词的副标题/核心要点卡片及底部分隔落款；右侧 35%–45% 区域绘制与主题强相关的精致矢量主视觉插画（如低透明坐标网格线 + 同心圆/雷达环/架构节点/几何层叠图形，标记 data-pptx-role="decoration"）。',
        closedTextMode
            ? '- 议程/步骤/流程/内容页：充分运用圆角矢量卡片（<rect rx="12"> + 1px 细腻边框 + 顶部或左侧强调色条）、纯几何节点圆点与图标（不带额外文字）、横向/纵向流程连接线与箭头、关键术语高亮（在同一个 <text> 内用 <tspan fill="accent" font-weight="bold"> 高亮），保持舒适留白与清晰主次层次。'
            : '- 议程/步骤/流程/内容页：充分运用圆角矢量卡片（<rect rx="12"> + 1px 细腻边框 + 顶部或左侧强调色条）、圆形或胶囊序号徽章（01 / 02 / 03）、横向/纵向流程连接线与箭头、终端命令框/架构图示区块、关键术语高亮（在同一个 <text> 内用 <tspan fill="accent" font-weight="bold"> 高亮），保持舒适留白与清晰主次层次。',
        '- 收尾/总结页（closing）：使用核心结论主横幅卡片 + 底部关键行动要点网格或几何总结条，形成完整闭环。',
        '【必须严格遵守的技术红线（违反将被 SVG 校验器拦截）】',
        '1. 根节点必须是 <svg xmlns="http://www.w3.org/2000/svg" id="页面ID" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="页面角色">。',
        closedTextMode
            ? '2. 严格闭合文本模式（最高优先级）：整页 SVG 中每一个 <text> 元素的内容都必须与 requiredTitle 或 requiredPoints 某一条一字不差完全一致（长句在该 <text> 内部用多个 <tspan x="..." dy="..."> 换行，可用 <tspan fill="..."> 高亮其中关键词，严禁拆分到两个 <text>）；严禁出现任何其他 <text> 元素（包括页码、01/02 序号文字、英文眉标、卡片副标题或落款），否则校验将直接失败。'
            : '2. 文字零篡改且单一可回读：requiredTitle 与 requiredPoints 的每一条原文必须一字不差地完整出现在同一个 <text> 元素内（长句在该 <text> 内部用多个 <tspan x="..." dy="..."> 换行，可用 <tspan fill="..."> 高亮其中关键词，但严禁把同一条原文拆到两个不同的 <text> 元素中；严禁增删数字、单位、型号或编造未提供的业务事实与“待核对”字样）。',
        `3. 字号白名单：所有 <text> 的 font-size 必须仅使用以下纯数字（不带 px）：${DECLARED_SIZES.join('、')}。`,
        '4. 模块边界与零重叠：每个可见内容模块（标题区、每张卡片、要点组、页脚等）必须包裹在带 data-pptx-bounds="x y w h" 的 <g> 中；不同内容模块的 data-pptx-bounds 严禁任何重叠（至少留出 16px 间距）；所有 <text> 必须留足内边距并完全位于所属 data-pptx-bounds 内部，中文按每字 1.05*fontSize 宽度估算并主动换行；全部可见元素保持在安全区 x∈[48,1232]、y∈[40,680]。全屏背景标 data-pptx-role="background"，纯装饰插画标 data-pptx-role="decoration"（装饰图形不得遮挡文字）。',
        '5. 禁止元素与属性：严禁使用 <style>、class 属性、外部 CSS、<mask>、<foreignObject>、textPath、@font-face、<animate*>、<set>、<script>、on* 事件属性、<iframe> 及 HTML 命名实体（如 &nbsp;、&copy;；仅允许 &amp; &lt; &gt; &quot; &apos;）。严禁将渐变用于零宽或零高的水平/垂直线条或退化 <path>。',
        '6. 输出格式：只返回单个合法 JSON 对象：{"svg":"<svg ...>...</svg>","composition":"简短中文版式说明"}，不要附带任何额外文本。'
    ].join('\n');
}

function extractSvg(output, page) {
    let source = output;
    if (typeof source === 'string') {
        const parsed = parseJsonObject(source);
        if (parsed && typeof parsed === 'object') {
            source = parsed;
        }
    }
    const raw = typeof source === 'string'
        ? source
        : typeof source?.svg === 'string'
            ? source.svg
            : typeof source?.content === 'string'
                ? source.content
                : typeof source?.text === 'string'
                    ? source.text
                    : '';
    const cleaned = raw.replace(/^```(?:svg|xml|json)?\s*/iu, '').replace(/\s*```$/iu, '').trim();
    const match = /<svg\b[\s\S]*?<\/svg>/iu.exec(cleaned);
    if (!match) throw runtime.error('模型未返回有效的单页 SVG。', 'PPT_MASTER_OUTLINE_AI_SVG_INVALID', 422);
    let svg = match[0];
    if (/<(?:script|foreignObject|iframe|style|mask)\b/iu.test(svg) || /\son[a-z]+\s*=/iu.test(svg)) {
        throw runtime.error('模型返回的 SVG 包含受限标签或脚本属性。', 'PPT_MASTER_OUTLINE_AI_SVG_FORBIDDEN', 422);
    }
    const openEnd = svg.indexOf('>');
    const head = openEnd > 0 ? svg.slice(0, openEnd + 1) : '';
    const extra = [];
    if (!/\bxmlns\s*=/iu.test(head)) extra.push('xmlns="http://www.w3.org/2000/svg"');
    if (!/\bid\s*=/iu.test(head) && page?.id) extra.push(`id="${String(page.id).replace(/"/gu, '')}"`);
    if (!/\bviewBox\s*=/iu.test(head)) extra.push('viewBox="0 0 1280 720"');
    if (!/\bwidth\s*=/iu.test(head)) extra.push('width="1280"');
    if (!/\bheight\s*=/iu.test(head)) extra.push('height="720"');
    if (!/\bfont-family\s*=/iu.test(head)) extra.push('font-family="Noto Sans CJK SC"');
    if (extra.length) svg = svg.replace(/^<svg\b/iu, '<svg ' + extra.join(' '));
    return svg;
}

function extractSvgDiagnostics(checkResult) {
    const lines = String(checkResult?.stdout || '').split(/\r?\n/u)
        .filter(line => /\[ERROR\]|overlap|bounds|font-size|overflow|exceed/iu.test(line))
        .map(line => line.trim())
        .filter(Boolean);
    return lines.slice(0, 12).join('\n').slice(0, 1200);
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
        ...(blueprint ? { pageBlueprint: closedTextMode ? { ...blueprint, eyebrow: '' } : blueprint } : {}),
        ...(closedTextMode ? { closedTextRule: '当前大纲已开启严格闭合文本模式：整页 SVG 中每一个 <text> 元素都必须精确等于 requiredTitle 或某一条 requiredPoints，严禁新增任何其他文字（包括页码、01/02 序号文字、英文眉标、副标题、卡片小标题或落款），请仅用纯矢量几何图形、卡片底板、网格、强调色条与 <tspan> 高亮打造高级视觉层次。' } : {}),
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
            role: blueprint?.role || pageRole,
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
    const messages = [
        { role: 'system', content: buildPageSystemPrompt(closedTextMode) },
        { role: 'user', content: JSON.stringify(userPayload) }
    ];
    const { output, usageRef } = await invokeModel({
        user,
        state,
        messages,
        maxTokens: Math.max(MIN_PAGE_OUTPUT_TOKENS, MAX_PAGE_OUTPUT_TOKENS),
        temperature: retryFeedback ? 0.2 : 0.38,
        hooks,
        deps,
        modelCache
    });
    if (usageRef.truncated) {
        throw runtime.error('模型输出被截断，无法生成完整单页 SVG。', 'PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED', 422);
    }
    return extractSvg(output, page);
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
