'use strict';

/**
 * 演示文稿节奏规划器（Deck Rhythm Planner）。
 * 约束整稿避免连续 3 页同版式、保证长稿拥有视觉锚点页，并平衡深浅强调节奏。
 */
const VISUAL_ANCHOR_LAYOUTS = new Set(['section', 'key-metrics', 'quote', 'chart', 'table', 'image-focus']);
const ALTERNATING_CONTENT_POOL = Object.freeze(['two-column', 'three-card', 'grid-cards', 'executive-summary', 'comparison', 'title-content']);

function planDeckRhythm(slides = [], { communicationMode = 'briefing' } = {}) {
    if (!Array.isArray(slides) || !slides.length) return [];
    const planned = slides.map((slide, idx) => ({
        ...slide,
        index: idx + 1,
        layout: String(slide.layout || (idx === 0 ? 'cover' : idx === slides.length - 1 ? 'summary' : 'title-content')).replace(/^design-/, ''),
        emphasis: slide.emphasis || (idx === 0 || idx === slides.length - 1 ? 'dark' : 'light')
    }));

    // 1. 消除连续 3 页相同版式（跳过封面、章节、收尾等固定锚点）。
    let streak = 1;
    let lastLayout = planned[0]?.layout || '';
    for (let i = 1; i < planned.length - 1; i++) {
        const current = planned[i];
        if (current.layout === lastLayout && !['cover', 'section', 'closing-cta'].includes(current.layout)) {
            streak++;
            if (streak >= 3) {
                const candidate = ALTERNATING_CONTENT_POOL.find(item => item !== lastLayout && item !== planned[i + 1]?.layout) || 'two-column';
                current.layout = candidate;
                current.rhythmAdjusted = true;
                streak = 1;
                lastLayout = candidate;
                continue;
            }
        } else {
            streak = 1;
            lastLayout = current.layout;
        }
    }

    // 2. 6 页及以上文稿检查是否存在视觉锚点页；若缺失，在中段提升一页为关键锚点。
    if (planned.length >= 6) {
        const body = planned.slice(1, -1);
        const hasAnchor = body.some(item => VISUAL_ANCHOR_LAYOUTS.has(item.layout));
        if (!hasAnchor) {
            const pivotIndex = Math.floor(planned.length / 2);
            const target = planned[pivotIndex];
            if (target && !['cover', 'summary', 'closing-cta'].includes(target.layout)) {
                target.layout = communicationMode === 'showcase' ? 'quote'
                    : communicationMode === 'pyramid' ? 'key-metrics'
                        : 'executive-summary';
                target.emphasis = communicationMode === 'showcase' || communicationMode === 'narrative' ? 'dark' : 'light';
                target.rhythmAdjusted = true;
            }
        }
    }

    // 3. 长稿（>=10 页）控制每 4~5 页出现一次深色或高强调锚点，避免视觉疲劳。
    let lightRun = 0;
    for (let i = 1; i < planned.length - 1; i++) {
        const item = planned[i];
        if (item.emphasis === 'dark' || VISUAL_ANCHOR_LAYOUTS.has(item.layout)) {
            lightRun = 0;
        } else {
            lightRun++;
            if (lightRun >= 5 && item.role !== 'data') {
                item.emphasis = 'tint';
                lightRun = 0;
            }
        }
    }

    return planned;
}

module.exports = { planDeckRhythm, VISUAL_ANCHOR_LAYOUTS, ALTERNATING_CONTENT_POOL };
