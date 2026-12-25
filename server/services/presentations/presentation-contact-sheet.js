'use strict';

/**
 * 可选 Contact Sheet 拼图审稿（单次视觉模型建议 + 结构化补丁重编译）（阶段 4）。
 * 仅允许 4 类受控结构化动作：switch_layout / split_page / shorten_copy / toggle_emphasis。
 */
const sharp = require('sharp');
const { presentationError } = require('./presentation-errors');
const { normalizePresentation } = require('./presentation-schema');
const { applyTemplateLayoutLayers } = require('./presentation-template-reflow');
const { parseAiJsonObject } = require('./presentation-ai');
const { renderPresentation } = require('./presentation-renderer');
const { readable: readableTextColor } = require('../../../client/chat/presentation-colors');
const { getAccessibleModelAsync, getRunnableModelForUserAsync, modelSupportsVision, getModelDailyUsageAsync } = require('../models');
const { callModelJson, recordAgentModelUsage } = require('../agent-model');

const ALLOWED_PATCH_ACTIONS = Object.freeze(['switch_layout', 'split_page', 'shorten_copy', 'toggle_emphasis']);

function validateVisualReviewPatch(patch = {}) {
    if (!patch || typeof patch !== 'object') {
        throw presentationError('审稿补丁必须是对象。', 400, 'PRESENTATION_REVIEW_PATCH_INVALID');
    }
    const action = String(patch.action || '').trim();
    if (!ALLOWED_PATCH_ACTIONS.includes(action)) {
        throw presentationError(`不支持的审稿补丁动作：${action}`, 400, 'PRESENTATION_REVIEW_PATCH_INVALID');
    }
    const slideIndex = Number(patch.slideIndex);
    if (!Number.isInteger(slideIndex) || slideIndex < 0) {
        throw presentationError('审稿补丁页码无效。', 400, 'PRESENTATION_REVIEW_PATCH_INVALID');
    }
    return {
        action,
        slideIndex,
        targetLayout: patch.targetLayout ? String(patch.targetLayout).replace(/^design-/, '').slice(0, 64) : '',
        maxChars: patch.maxChars ? Math.max(20, Math.min(240, Number(patch.maxChars) || 120)) : 120,
        emphasis: ['light', 'tint', 'dark'].includes(patch.emphasis) ? patch.emphasis : 'dark',
        reason: String(patch.reason || '').slice(0, 240)
    };
}

async function buildContactSheet(slidePngBuffers = [], { columns = 3, thumbWidth = 384, thumbHeight = 216, gap = 12, background = '#E2E8F0' } = {}) {
    const buffers = Array.isArray(slidePngBuffers) ? slidePngBuffers.filter(Buffer.isBuffer) : [];
    if (!buffers.length) {
        throw presentationError('没有可用于生成审稿拼图的页面图片。', 400, 'PRESENTATION_CONTACT_SHEET_EMPTY');
    }
    const cols = Math.max(1, Math.min(4, Number(columns) || 3));
    const rows = Math.ceil(buffers.length / cols);
    const totalW = cols * thumbWidth + (cols + 1) * gap;
    const totalH = rows * thumbHeight + (rows + 1) * gap;

    const composites = [];
    for (let i = 0; i < buffers.length; i++) {
        const resized = await sharp(buffers[i], { limitInputPixels: 48_000_000 })
            .resize(thumbWidth, thumbHeight, { fit: 'contain', background: '#FFFFFF' })
            .png()
            .toBuffer();
        const col = i % cols;
        const row = Math.floor(i / cols);
        composites.push({
            input: resized,
            left: gap + col * (thumbWidth + gap),
            top: gap + row * (thumbHeight + gap)
        });
    }

    return sharp({
        create: {
            width: totalW,
            height: totalH,
            channels: 4,
            background
        }
    })
        .composite(composites)
        .png({ compressionLevel: 9 })
        .toBuffer();
}

function emphasisBackgroundForTheme(emphasis, theme = {}) {
    const colors = theme?.colors || {};
    if (emphasis === 'dark') return colors.heroBg || colors.primary || '#0B253A';
    if (emphasis === 'tint') return colors.tint || colors.surfaceAlt || '#E8EFF6';
    return colors.background || colors.surface || '#FFFFFF';
}

function splitSlideElements(slide) {
    const textBodies = (slide.elements || []).filter(el => el.type === 'text' && el.id !== 'title' && !el.locked && typeof el.content?.text === 'string' && el.content.text.trim());
    if (textBodies.length >= 2) {
        const half = Math.ceil(textBodies.length / 2);
        const dropFirst = new Set(textBodies.slice(half).map(el => el.id));
        const dropSecond = new Set(textBodies.slice(0, half).map(el => el.id));
        const continuation = JSON.parse(JSON.stringify(slide));
        continuation.id = `${slide.id}_part2`;
        slide.elements = (slide.elements || []).filter(el => !dropFirst.has(el.id));
        continuation.elements = (continuation.elements || []).filter(el => !dropSecond.has(el.id));
        return continuation;
    }
    if (textBodies.length === 1) {
        const lines = textBodies[0].content.text.split(/\n+/).map(v => v.trim()).filter(Boolean);
        if (lines.length >= 2) {
            const half = Math.ceil(lines.length / 2);
            const continuation = JSON.parse(JSON.stringify(slide));
            continuation.id = `${slide.id}_part2`;
            textBodies[0].content.text = lines.slice(0, half).join('\n');
            const contBody = (continuation.elements || []).find(el => el.id === textBodies[0].id);
            if (contBody) contBody.content.text = lines.slice(half).join('\n');
            return continuation;
        }
    }
    return null;
}

function applyVisualReviewPatches(slides = [], patches = [], { theme } = {}) {
    const next = JSON.parse(JSON.stringify(slides || []));
    const applied = [];
    const reflowSlideIds = new Set();
    for (const raw of (Array.isArray(patches) ? patches : [])) {
        const patch = validateVisualReviewPatch(raw);
        if (patch.slideIndex >= next.length) continue;
        const slide = next[patch.slideIndex];
        if (patch.action === 'switch_layout' && patch.targetLayout) {
            slide.layoutId = `design-${patch.targetLayout}`;
            reflowSlideIds.add(slide.id);
            applied.push({ ...patch, status: 'applied' });
        } else if (patch.action === 'toggle_emphasis') {
            slide.emphasis = patch.emphasis;
            const bgFill = emphasisBackgroundForTheme(patch.emphasis, theme);
            slide.background = { ...(slide.background || {}), fill: bgFill };
            const ink = readableTextColor(bgFill, '#FFFFFF');
            (slide.elements || []).forEach(el => {
                if (el.type === 'text' && !el.locked && el.style) {
                    el.style.color = ink;
                }
            });
            applied.push({ ...patch, status: 'applied' });
        } else if (patch.action === 'shorten_copy') {
            (slide.elements || []).forEach(el => {
                if (el.type === 'text' && el.id !== 'title' && typeof el.content?.text === 'string' && el.content.text.length > patch.maxChars) {
                    el.content.text = el.content.text.slice(0, patch.maxChars).trimEnd() + '…';
                }
            });
            applied.push({ ...patch, status: 'applied' });
        } else if (patch.action === 'split_page') {
            let continuation = null;
            if (Array.isArray(slide.points) && slide.points.length >= 2) {
                const half = Math.ceil(slide.points.length / 2);
                const firstHalf = slide.points.slice(0, half);
                const secondHalf = slide.points.slice(half);
                slide.points = firstHalf;
                continuation = { ...JSON.parse(JSON.stringify(slide)), id: `${slide.id}_part2`, points: secondHalf };
            } else {
                continuation = splitSlideElements(slide);
            }
            if (continuation) {
                next.splice(patch.slideIndex + 1, 0, continuation);
                reflowSlideIds.add(slide.id);
                reflowSlideIds.add(continuation.id);
                applied.push({ ...patch, status: 'applied' });
            }
        }
    }
    next.forEach((slide, index) => { slide.index = index; });
    return { slides: next, applied, reflowSlideIds: [...reflowSlideIds] };
}

function recompileContactSheetContent(content, patches = [], template = null) {
    const normalized = normalizePresentation(content);
    const { slides, applied, reflowSlideIds } = applyVisualReviewPatches(normalized.slides, patches, { theme: normalized.theme });
    let nextContent = { ...normalized, slides };
    if (template && reflowSlideIds.length) {
        const targetSet = new Set(reflowSlideIds);
        const reflowed = applyTemplateLayoutLayers(nextContent, template, { reflow: true, normalizePresentation });
        nextContent = {
            ...nextContent,
            slides: nextContent.slides.map((slide, idx) => (targetSet.has(slide.id) && reflowed.slides[idx] ? reflowed.slides[idx] : slide))
        };
    }
    return { content: normalizePresentation(nextContent), applied };
}

async function reviewContactSheetWithModel(content, user, options = {}, deps = {}) {
    const presentation = normalizePresentation(content);
    const model = await (deps.resolveModel || (id => id ? getRunnableModelForUserAsync(id, user) : getAccessibleModelAsync(null, user)))(options.modelId);
    if (!model || !modelSupportsVision(model)) {
        return { status: 'unavailable', summary: '', patches: [], checkedSlides: 0, message: '请选择当前账号可用且已开启视觉输入能力的模型后执行拼图审稿。' };
    }
    if (model.secret_error) {
        return { status: 'unavailable', summary: '', patches: [], checkedSlides: 0, message: '视觉模型凭据不可用，请在模型设置中修复后重试。' };
    }
    if (Number(model.daily_token_limit) > 0 && await (deps.dailyUsage || getModelDailyUsageAsync)(user.id, model.id) >= Number(model.daily_token_limit)) {
        throw presentationError('今日视觉模型额度已用尽，请切换模型或稍后重试。', 429, 'PRESENTATION_MODEL_QUOTA');
    }
    options.signal?.throwIfAborted();
    const maxPages = Math.min(18, presentation.slides.length);
    const pngs = [];
    const render = deps.render || renderPresentation;
    for (let i = 0; i < maxPages; i++) {
        options.signal?.throwIfAborted();
        const rendered = await render(presentation, 'png', { slideIndex: i, assetResolver: options.assetResolver });
        pngs.push(rendered.buffer);
    }
    const sheet = await buildContactSheet(pngs, { columns: Number(options.columns) || 3 });
    const slideManifest = presentation.slides.slice(0, maxPages).map((slide, idx) => ({
        slideIndex: idx,
        layoutId: slide.layoutId,
        emphasis: slide.emphasis || 'light',
        title: (slide.elements || []).find(el => el.id === 'title')?.content?.text || ''
    }));
    const messages = [
        {
            role: 'system',
            content: '你是专业演示文稿整稿视觉节奏审稿专家。查看拼图（从左到右、从上到下编号 0 起）并识别版式重复、拥挤、层次单调问题。只返回严格 JSON：{"summary":"50字内整稿节奏评价","patches":[{"action":"switch_layout|split_page|shorten_copy|toggle_emphasis","slideIndex":0,"targetLayout":"two-column|three-card|key-metrics|grid-cards|comparison|roadmap|timeline|process|chart|table|quote|summary","emphasis":"dark|tint|light","maxChars":120,"reason":"简短原因"}]}。最多返回 8 条可执行补丁；若整体良好返回空 patches 数组。'
        },
        {
            role: 'user',
            content: [
                { type: 'text', text: JSON.stringify({ title: presentation.title, slideCount: maxPages, slides: slideManifest }) },
                { type: 'image_url', image_url: { url: `data:image/png;base64,${sheet.toString('base64')}` } }
            ]
        }
    ];
    const usageRef = {};
    const output = await (deps.callModel || callModelJson)(model, messages, {
        user,
        monitorSource: 'ppt_contact_sheet_review',
        signal: options.signal,
        usageRef,
        maxTokens: 1600,
        temperature: 0,
        enableThinking: false
    });
    if (!deps.callModel) await recordAgentModelUsage(user, model, messages, output, 'presentation_contact_sheet_review', '', { usageRef });
    options.signal?.throwIfAborted();
    let parsed;
    try {
        parsed = typeof output === 'string' ? parseAiJsonObject(output, '拼图审稿返回格式无效，请重试。') : output;
    } catch (_) {
        throw presentationError('拼图审稿返回格式无效，请重试。', 422, 'PRESENTATION_REVIEW_PATCH_INVALID');
    }
    const rawPatches = Array.isArray(parsed?.patches) ? parsed.patches.slice(0, 12) : [];
    const patches = [];
    for (const item of rawPatches) {
        try {
            const valid = validateVisualReviewPatch(item);
            if (valid.slideIndex < maxPages) patches.push(valid);
        } catch (_) { /* 跳过非法补丁项，保留其余受控建议 */ }
    }
    const summary = String(parsed?.summary || '').trim().slice(0, 300);
    return {
        status: 'reviewed',
        modelId: model.id,
        modelName: model.name,
        checkedSlides: maxPages,
        summary: summary || (patches.length ? `已分析前 ${maxPages} 页拼图，提出 ${patches.length} 条结构化优化建议。` : `已分析前 ${maxPages} 页拼图，整体节奏与版式良好。`),
        patches,
        message: patches.length ? `已生成 ${patches.length} 条拼图审稿建议，请确认后应用。` : '拼图审稿完成，未发现需要调整的页面。'
    };
}

module.exports = {
    ALLOWED_PATCH_ACTIONS,
    validateVisualReviewPatch,
    buildContactSheet,
    applyVisualReviewPatches,
    recompileContactSheetContent,
    reviewContactSheetWithModel
};
