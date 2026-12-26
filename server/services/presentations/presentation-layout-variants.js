'use strict';

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function move(element, x, y, width, height) {
    if (!element || element.locked) return;
    element.x = Math.round(x); element.y = Math.round(y); element.width = Math.round(width); element.height = Math.round(height);
}

function titleElement(elements) {
    return elements.filter(element => !element.locked && element.type === 'text')
        .sort((a, b) => Number(b.style?.fontSize || 0) - Number(a.style?.fontSize || 0))[0] || null;
}

function buildVariant(slide, { id, name, description, arrange, width }) {
    const next = clone(slide);
    const movable = next.elements.filter(element => !element.locked && element.visible !== false);
    const title = titleElement(movable);
    const content = movable.filter(element => element.id !== title?.id);
    const padX = Math.round(width * 0.0625);
    if (title) move(title, padX, 54, width - padX * 2, 72);
    arrange(content, padX);
    return { id, name, description, slide: next };
}

function buildSlideLayoutVariants(slide = {}, { aspectRatio = '16:9' } = {}) {
    const width = aspectRatio === '4:3' ? 960 : 1280;
    const padX = Math.round(width * 0.0625);
    const contentW = width - padX * 2;
    const heroTypes = new Set(['chart', 'table', 'image', 'diagram', 'media']);
    return [
        buildVariant(slide, {
            id: 'executive-summary', name: '高管摘要', description: '左侧结论，右侧关键图表或证据，适合决策汇报。', width,
            arrange: (content) => {
                const hero = content.find(element => heroTypes.has(element.type));
                const text = content.filter(element => element !== hero);
                const rightX = Math.round(width * 0.52);
                const rightW = Math.max(120, width - padX - rightX);
                const leftW = hero ? Math.max(120, rightX - padX - 28) : contentW;
                if (hero) move(hero, rightX, 160, rightW, 360);
                text.forEach((element, index) => move(element, padX, 165 + index * 128, leftW, Math.max(60, Math.min(108, 470 - index * 20))));
            }
        }),
        buildVariant(slide, {
            id: 'evidence-focus', name: '证据聚焦', description: '放大一个核心图表、图片或表格，文字作为简短结论。', width,
            arrange: (content) => {
                const hero = content.find(element => heroTypes.has(element.type)) || content[0];
                const rest = content.filter(element => element !== hero);
                if (hero) move(hero, padX, 155, contentW, 365);
                if (rest.length) {
                    const gap = 20;
                    const count = Math.min(4, rest.length);
                    const cellW = Math.max(80, Math.floor((contentW - (count - 1) * gap) / count));
                    rest.forEach((element, index) => {
                        const col = index % count;
                        const row = Math.floor(index / count);
                        move(element, padX + col * (cellW + gap), Math.min(620, 548 + row * 72), cellW, Math.max(48, Math.min(85, 650 - (548 + row * 72))));
                    });
                }
            }
        }),
        buildVariant(slide, {
            id: 'balanced-comparison', name: '平衡对比', description: '将两个主要对象并列，适合方案、指标或前后对比。', width,
            arrange: (content) => {
                const columns = Math.min(2, Math.max(1, content.length));
                const gap = 28;
                const columnWidth = columns === 2 ? Math.floor((contentW - gap) / 2) : contentW;
                content.forEach((element, index) => {
                    const column = index % columns;
                    const row = Math.floor(index / columns);
                    move(element, padX + column * (columnWidth + gap), 165 + row * 215, columnWidth, 175);
                });
            }
        })
    ];
}

function buildTemplateLayoutVariants(slide = {}, { template = null, presentation = null, aspectRatio = '16:9' } = {}) {
    const definition = template?.definition || template;
    const layouts = Array.isArray(definition?.layouts) ? definition.layouts : [];
    const hasDesign = layouts.some(layout => String(layout?.id || '').startsWith('design-'));
    if (!hasDesign || presentation?.metadata?.creationMode === 'blank_canvas') {
        return buildSlideLayoutVariants(slide, { aspectRatio });
    }
    const { adaptEditorialTemplateForTone } = require('./presentation-editorial-templates');
    const { applyTemplateLayoutLayers } = require('./presentation-template-reflow');
    const { normalizePresentation } = require('./presentation-schema');
    const toned = adaptEditorialTemplateForTone(template, presentation?.metadata?.productionProfile?.colorTone);
    const tonedLayouts = (toned?.definition || toned)?.layouts || layouts;
    const editable = (slide.elements || []).filter(el => el && !el.locked && el.visible !== false);
    const hasChart = editable.some(el => el.type === 'chart');
    const hasTable = editable.some(el => el.type === 'table');
    const hasImage = editable.some(el => el.type === 'image');
    const hasDiagram = editable.some(el => el.type === 'diagram');
    const currentKind = String(slide.layoutId || '').replace(/^design-/, '');

    const preferredKinds = hasChart
        ? ['chart', 'kpi-chart-split', 'title-content']
        : hasTable
            ? ['table', 'title-content']
            : hasImage
                ? ['image-focus', 'two-column', 'title-content']
                : hasDiagram
                    ? ['process', 'timeline', 'roadmap']
                    : ['two-column', 'executive-summary', 'three-card', 'comparison', 'title-content', 'summary'];

    const descriptions = {
        'two-column': '按当前模板双栏结构并列呈现，保留主题卡片与分隔层次。',
        'executive-summary': '左侧核心结论、右侧支撑依据，适配当前模板决策版式。',
        'three-card': '按当前模板三栏卡片网格展开要点，视觉节奏更清晰。',
        comparison: '按当前模板对比双栏呈现方案差异或前后对照。',
        'title-content': '回归当前模板标准正文版式，留白舒展且适合长段要点。',
        summary: '按当前模板总结行动页结构收束核心结论与下一步安排。',
        chart: '按当前模板数据图表页突出图表主舞台与核心解读栏。',
        'kpi-chart-split': '按当前模板左侧关键指标卡与右侧图表分栏组合呈现。',
        table: '按当前模板数据表格页展示结构化明细与右侧解读。',
        'image-focus': '按当前模板大图重点页突出画面与右侧图文解读。',
        process: '按当前模板流程版式展示阶段推进步骤。',
        timeline: '按当前模板时间线版式呈现里程碑节点。',
        roadmap: '按当前模板路线图版式呈现阶段演进规划。'
    };

    const orderedKinds = [
        ...preferredKinds.filter(kind => kind !== currentKind),
        ...preferredKinds.filter(kind => kind === currentKind)
    ];
    const basePresentation = presentation || {
        title: '演示文稿',
        aspectRatio,
        width: aspectRatio === '4:3' ? 960 : 1280,
        height: 720,
        theme: (toned?.definition || toned)?.theme || {},
        slides: [slide]
    };

    const variants = [];
    for (const kind of orderedKinds) {
        if (variants.length >= 3) break;
        const target = tonedLayouts.find(item => item.id === `design-${kind}` || item.legacyLayoutId === kind);
        if (!target) continue;
        try {
            const reflowed = applyTemplateLayoutLayers(
                { ...basePresentation, slides: [{ ...clone(slide), layoutId: target.id }] },
                toned,
                { reflow: true, recolor: true, slideNumberOffset: Number(slide.index) || 0, normalizePresentation }
            );
            const nextSlide = reflowed?.slides?.[0];
            if (!nextSlide) continue;
            variants.push({
                id: `template-${kind}`,
                name: target.name || kind,
                description: descriptions[kind] || `按当前模板「${target.name || kind}」版式重新排布并同步装饰层。`,
                slide: nextSlide
            });
        } catch (_) {
            // 个别不兼容目标版式跳过，继续尝试其余候选
        }
    }
    return variants.length ? variants : buildSlideLayoutVariants(slide, { aspectRatio });
}

module.exports = { buildSlideLayoutVariants, buildTemplateLayoutVariants };
