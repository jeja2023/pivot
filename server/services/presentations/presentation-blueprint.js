'use strict';

/**
 * 新一代深度策划层（Deck Blueprint）与受控并发逐页填槽流水线。
 * - 静态内置 5 套沟通模式（briefing / pyramid / narrative / showcase / instructional）；
 * - 支持受控并发度（默认 1 路适配自部署单卡模型，可调至 4–6 路云端 API）；
 * - 支持单页失败指数退避重试与即时取消传播（AbortSignal）；
 * - 草稿期允许非阻断 evidenceBadge（partial），正式核准导出继续走严格核验。
 */
const { planDeckRhythm } = require('./presentation-rhythm-planner');
const { presentationError } = require('./presentation-errors');

const COMMUNICATION_MODES = Object.freeze({
    briefing: {
        id: 'briefing',
        name: '简明汇报',
        guidance: '先交代背景与核心进展，再展开重点事项与下一步安排，节奏干练清晰。',
        preferredSequence: ['cover', 'agenda', 'executive-summary', 'key-metrics', 'two-column', 'chart', 'risk-actions', 'summary']
    },
    pyramid: {
        id: 'pyramid',
        name: '结论先行',
        guidance: '遵循金字塔原理，首页即亮明核心决策建议，随后以可核实指标和论据分层支撑。',
        preferredSequence: ['cover', 'executive-summary', 'key-metrics', 'chart', 'comparison', 'table', 'risk-actions', 'closing-cta']
    },
    narrative: {
        id: 'narrative',
        name: '故事推进',
        guidance: '以现状冲突→洞察转折→方案落地→远景收尾构建叙事张力，穿插引用与图文锚点。',
        preferredSequence: ['cover', 'quote', 'section', 'image-focus', 'comparison', 'roadmap', 'three-card', 'closing-cta']
    },
    showcase: {
        id: 'showcase',
        name: '发布展示',
        guidance: '大字号高留白强视觉冲击，突出产品核心价值、亮点卡片矩阵与行动号召。',
        preferredSequence: ['cover', 'quote', 'key-metrics', 'grid-cards', 'image-focus', 'chart', 'roadmap', 'closing-cta']
    },
    instructional: {
        id: 'instructional',
        name: '培训讲解',
        guidance: '循序渐进拆解概念、步骤、常见误区与实操要点，结尾附回顾与行动检查清单。',
        preferredSequence: ['cover', 'agenda', 'section', 'three-card', 'process', 'two-column', 'comparison', 'summary']
    }
});

const VALID_MODE_IDS = Object.freeze(Object.keys(COMMUNICATION_MODES));

function normalizeCommunicationMode(mode) {
    const key = String(mode || 'briefing').trim().toLowerCase();
    return Object.hasOwn(COMMUNICATION_MODES, key) ? key : 'briefing';
}

function readBlueprintConcurrency(override) {
    let raw = override;
    if (raw === undefined) {
        try {
            const rs = require('../runtime-settings');
            if (typeof rs.getRuntimeSetting === 'function') raw = rs.getRuntimeSetting('pptPageConcurrency');
        } catch (_) { /* 测试或独立加载时回退环境变量 */ }
    }
    if (raw === undefined || raw === null || raw === '') raw = process.env.PIVOT_PPT_PIPELINE_CONCURRENCY || 1;
    const num = Number.parseInt(String(raw), 10);
    if (!Number.isFinite(num)) return 1;
    return Math.max(1, Math.min(8, num));
}

function buildBlueprint({
    title,
    subtitle = '',
    audience = '业务团队',
    purpose = 'briefing',
    communicationMode = 'briefing',
    themeId = 'executive-clean',
    aspectRatio = '16:9',
    summary = '',
    slides = []
} = {}) {
    if (!Array.isArray(slides) || !slides.length) {
        throw presentationError('演示蓝图至少需要一页内容。', 400, 'PRESENTATION_BLUEPRINT_EMPTY');
    }
    const mode = normalizeCommunicationMode(communicationMode);
    const ratio = aspectRatio === '4:3' ? '4:3' : '16:9';
    const rawSlides = slides.map((slide, idx) => ({
        index: idx + 1,
        role: String(slide.role || (idx === 0 ? 'cover' : idx === slides.length - 1 ? 'summary' : 'content')),
        layout: String(slide.layout || (idx === 0 ? 'cover' : idx === slides.length - 1 ? 'summary' : COMMUNICATION_MODES[mode].preferredSequence[idx % COMMUNICATION_MODES[mode].preferredSequence.length])).replace(/^design-/, ''),
        actionTitle: String(slide.actionTitle || slide.title || `第 ${idx + 1} 页`).trim().slice(0, 180),
        evidenceIds: Array.isArray(slide.evidenceIds) ? slide.evidenceIds.map(String).slice(0, 20) : [],
        ...(slide.chartIntent ? { chartIntent: slide.chartIntent } : {}),
        ...(Array.isArray(slide.iconHints) ? { iconHints: slide.iconHints.slice(0, 6).map(String) } : {}),
        emphasis: ['light', 'tint', 'dark'].includes(slide.emphasis) ? slide.emphasis : undefined
    }));
    const pacedSlides = planDeckRhythm(rawSlides, { communicationMode: mode });
    const coreSummary = String(summary || `${title || '演示文稿'}（受众：${audience}，沟通模式：${COMMUNICATION_MODES[mode].name}）`).trim().slice(0, 600);
    const sections = [];
    let currentSection = { id: 'sec_1', title: '主干内容', slideIndexes: [] };
    for (const slide of pacedSlides) {
        if (slide.layout === 'section' && currentSection.slideIndexes.length) {
            sections.push(currentSection);
            currentSection = { id: `sec_${sections.length + 1}`, title: slide.actionTitle.slice(0, 48), slideIndexes: [] };
        }
        currentSection.slideIndexes.push(slide.index);
    }
    if (currentSection.slideIndexes.length) sections.push(currentSection);

    return {
        title: String(title || '未命名演示文稿').trim().slice(0, 160),
        subtitle: String(subtitle || '').trim().slice(0, 240),
        audience: String(audience || '业务团队').trim().slice(0, 120),
        purpose: String(purpose || 'briefing').trim().slice(0, 120),
        communicationMode: mode,
        themeId: String(themeId || 'executive-clean').trim(),
        aspectRatio: ratio,
        summary: coreSummary,
        sections,
        slides: pacedSlides
    };
}

function buildEvidenceBadge(slideInput, availableSourceIds = new Set()) {
    const refs = Array.isArray(slideInput?.evidenceIds) ? slideInput.evidenceIds : [];
    if (!availableSourceIds.size) {
        return { status: 'user_asserted', notes: ['未提供外部来源材料，请人工核实关键结论。'] };
    }
    const valid = refs.filter(id => availableSourceIds.has(id));
    if (valid.length && valid.length === refs.length) {
        return { status: 'verified', notes: [] };
    }
    return { status: 'partial', notes: valid.length ? ['部分论据尚待关联完整来源。'] : ['本页暂未关联明确材料来源。'] };
}

async function sleepWithAbort(ms, signal) {
    if (ms <= 0) return;
    await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason || Object.assign(new Error('已取消'), { name: 'AbortError' }));
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason || Object.assign(new Error('已取消'), { name: 'AbortError' }));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

/**
 * 受控并发逐页填槽执行器。
 * 每页独立失败重试（指数退避），取消信号立即终止未开始与等待中的任务。
 */
async function fillBlueprintSlides(blueprint, fillOneSlide, {
    concurrency,
    maxRetries = 2,
    baseRetryMs = 200,
    signal,
    availableSourceIds = new Set(),
    onProgress
} = {}) {
    if (typeof fillOneSlide !== 'function') throw new Error('fillOneSlide 必须是函数。');
    const limit = readBlueprintConcurrency(concurrency);
    const slides = blueprint.slides || [];
    const results = new Array(slides.length);
    let nextIndex = 0;
    let completed = 0;

    async function runSlot(slotIndex) {
        const slideSpec = slides[slotIndex];
        let attempt = 0;
        let lastError = null;
        while (attempt <= maxRetries) {
            signal?.throwIfAborted?.();
            try {
                const output = await fillOneSlide(slideSpec, blueprint, { index: slotIndex, attempt, signal });
                signal?.throwIfAborted?.();
                const badge = output?.evidenceBadge || buildEvidenceBadge(slideSpec, availableSourceIds);
                results[slotIndex] = { ...output, evidenceBadge: badge };
                completed++;
                await onProgress?.({ completed, total: slides.length, slideIndex: slotIndex + 1, status: 'completed' });
                return;
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError') throw error;
                lastError = error;
                if (attempt >= maxRetries) break;
                const delayMs = baseRetryMs * Math.pow(2, attempt);
                attempt++;
                await sleepWithAbort(delayMs, signal);
            }
        }
        throw lastError || presentationError(`第 ${slotIndex + 1} 页生成失败。`, 502, 'PRESENTATION_BLUEPRINT_SLIDE_FAILED');
    }

    const workers = Array.from({ length: Math.min(limit, slides.length) }, async () => {
        while (true) {
            signal?.throwIfAborted?.();
            const current = nextIndex++;
            if (current >= slides.length) return;
            await runSlot(current);
        }
    });

    await Promise.all(workers);
    return {
        blueprint,
        concurrency: limit,
        slides: results
    };
}

module.exports = {
    COMMUNICATION_MODES,
    VALID_MODE_IDS,
    normalizeCommunicationMode,
    readBlueprintConcurrency,
    buildBlueprint,
    buildEvidenceBadge,
    fillBlueprintSlides
};
