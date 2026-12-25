'use strict';

const { buildDesignPresentation } = require('./presentation-design-content');
const { adaptEditorialTemplateForTone } = require('./presentation-editorial-templates');
const { normalizePresentation, presentationError } = require('./presentation-schema');
const { applyTemplateLayoutLayers } = require('./presentation-template-reflow');
const { createTextMetrics, fitDesignPresentation } = require('./presentation-text-metrics');

const DATA_LAYOUTS = new Set(['cover', 'section', 'quote', 'key-metrics', 'chart', 'table', 'image-focus']);
const DOWNGRADEABLE_LAYOUTS = new Set(['three-card', 'grid-cards', 'two-column', 'comparison', 'risk-actions', 'executive-summary', 'numbered-list', 'icon-pillars']);

function downgradeDenseLayout(slide) {
    if (slide.diagram || slide._layoutDowngraded) return null;
    const kind = String(slide.layout || 'content').replace(/^design-/, '');
    if (!DOWNGRADEABLE_LAYOUTS.has(kind)) return null;
    const mergedPoints = [
        ...(Array.isArray(slide.points) ? slide.points : []),
        ...(Array.isArray(slide.left) ? slide.left : []),
        ...(Array.isArray(slide.right) ? slide.right : [])
    ].filter(Boolean);
    if (!mergedPoints.length) return null;
    const { left: _left, right: _right, ...rest } = slide;
    return { ...rest, layout: 'title-content', points: mergedPoints.slice(0, 8), _layoutDowngraded: true };
}

function splitSemanticPage(slide) {
    if (slide.diagram) return null;
    const kind = String(slide.layout || 'content').replace(/^design-/, '');
    if (DATA_LAYOUTS.has(kind)) return null;
    const arrays = ['points', 'left', 'right'].filter(key => Array.isArray(slide[key]) && slide[key].length);
    const length = Math.max(0, ...arrays.map(key => slide[key].length));
    if (length < 2) return null;
    const middle = Math.ceil(length / 2);
    return [0, 1].map(part => ({ ...slide, ...Object.fromEntries(arrays.map(key => [key, slide[key].slice(part ? middle : 0, part ? undefined : middle)])),
        speakerNotes: part ? '' : slide.speakerNotes }));
}

function preSplitOversizedSlide(slide) {
    const kind = String(slide.layout || 'content').replace(/^design-/, '');
    if (slide.diagram || DATA_LAYOUTS.has(kind)) return [slide];
    const hasLongPoints = Array.isArray(slide.points) && slide.points.length > 8;
    const hasLongLeft = Array.isArray(slide.left) && slide.left.length > 8;
    const hasLongRight = Array.isArray(slide.right) && slide.right.length > 8;
    if (hasLongPoints) {
        const chunks = [];
        const step = 8;
        for (let i = 0; i < slide.points.length; i += step) {
            chunks.push({ ...slide, points: slide.points.slice(i, i + step), speakerNotes: i === 0 ? slide.speakerNotes : '' });
        }
        return chunks;
    }
    if (hasLongLeft || hasLongRight) {
        const maxLen = Math.max(slide.left?.length || 0, slide.right?.length || 0);
        const chunks = [];
        for (let i = 0; i < maxLen; i += 8) {
            chunks.push({
                ...slide,
                left: Array.isArray(slide.left) ? slide.left.slice(i, i + 8) : slide.left,
                right: Array.isArray(slide.right) ? slide.right.slice(i, i + 8) : slide.right,
                speakerNotes: i === 0 ? slide.speakerNotes : ''
            });
        }
        return chunks;
    }
    return [slide];
}

function adaptLayoutForItemCount(slide, template) {
    if (slide.diagram || slide._layoutAdapted) return slide;
    const kind = String(slide.layout || 'content').replace(/^design-/, '');
    const points = Array.isArray(slide.points) ? slide.points.filter(Boolean) : [];
    const layouts = (template.definition || template).layouts || [];
    const hasLayout = id => layouts.some(item => item.id === `design-${id}`);
    // 1) 三栏卡片遇到 4–6 条简短要点（单条均长 <=36 字、总字数 <=180）时自动升级为多格卡片；长段落仍交由后续降级/拆页
    const totalChars = points.reduce((sum, item) => sum + Array.from(String(item || '').trim()).length, 0);
    if (kind === 'three-card' && points.length >= 4 && points.length <= 6 && totalChars <= 180 && hasLayout('grid-cards')) {
        return { ...slide, layout: 'grid-cards', _layoutAdapted: true };
    }
    // 2) 卡片/支柱/清单只有 1 条要点时退回标题正文，避免孤单巨卡
    if (['three-card', 'grid-cards', 'icon-pillars', 'numbered-list'].includes(kind) && points.length === 1 && hasLayout('title-content')) {
        return { ...slide, layout: 'title-content', _layoutAdapted: true };
    }
    return slide;
}

function spillDataLayoutInsightToNotes(slide) {
    const kind = String(slide.layout || '').replace(/^design-/, '');
    if (!['chart', 'table', 'image-focus'].includes(kind) || !Array.isArray(slide.points) || !slide.points.length) return null;
    const kept = slide.points.slice(0, -1);
    const spilled = slide.points[slide.points.length - 1];
    return {
        ...slide,
        points: kept,
        speakerNotes: [slide.speakerNotes, spilled].filter(Boolean).join('\n').slice(0, 4000)
    };
}

async function compileDesignPlan(input, template, sources = [], options = {}) {
    if (!Array.isArray(input.slides) || !input.slides.length || input.slides.length > 60) throw presentationError('请提供一至六十页完整内容。');
    if (typeof input.title !== 'string' || !input.title.trim() || input.slides.some(slide => !slide || typeof slide !== 'object' || Array.isArray(slide))) throw presentationError('请提供有效标题与逐页内容对象。');
    sources = require('./presentation-evidence').bindPresentationEvidence(sources, input.slides);
    const activeProfile = input.productionProfile || options.productionProfile;
    const effectiveTemplate = adaptEditorialTemplateForTone(template, activeProfile?.colorTone);
    const metrics = await createTextMetrics({ theme: (effectiveTemplate.definition || effectiveTemplate).theme }, options);
    const slides = [], warnings = [], plannedPages = input.slides.length, splitPages = new Set();
    let last;
    for (let index = 0; index < input.slides.length; index++) {
        const startPage = slides.length;
        const rawSlide = { ...input.slides[index], layout: input.slides[index].layout || input.slides[index].layoutId || (index ? 'content' : 'cover') };
        const initialSlide = options.preserveVisible ? rawSlide : adaptLayoutForItemCount(rawSlide, effectiveTemplate);
        if (initialSlide._layoutAdapted && initialSlide.layout !== rawSlide.layout) {
            warnings.push(`原第 ${index + 1} 页条数与原版式槽位不匹配，已自动切换为更合适的“${initialSlide.layout === 'grid-cards' ? '多格卡片' : '标题与正文'}”版式。`);
        }
        const pending = (options.allowSplit === false ? [initialSlide] : preSplitOversizedSlide(initialSlide)).map(slide => ({ slide, depth: 0 }));
        let parts = 0;
        let spilledNotes = false;
        while (pending.length) {
            options.signal?.throwIfAborted();
            const current = pending.shift();
            let content = buildDesignPresentation({ title: input.title, slides: [current.slide], productionProfile: activeProfile }, effectiveTemplate, sources);
            if (options.aspectRatio === '4:3') content = { ...content, aspectRatio: '4:3', width: 960 };
            content = applyTemplateLayoutLayers(content, effectiveTemplate, { reflow: true, slideNumberOffset: slides.length, normalizePresentation });
            content = await fitDesignPresentation(content, { ...options, metrics, productionProfile: activeProfile });
            const overflow = content.slides[0].elements.some(element => element.type === 'text' && !element.locked && element.visible
                && metrics.lines(element).length * element.style.fontSize * element.style.lineHeight + element.style.padding * 2 > element.height + 2);
            if (overflow) {
                const downgraded = current.depth < 2 ? downgradeDenseLayout(current.slide) : null;
                if (downgraded) {
                    warnings.push(`原第 ${index + 1} 页在当前多栏/卡片版式下内容偏密，已先降级为标准正文版式以保证可读字号。`);
                    pending.unshift({ slide: downgraded, depth: current.depth + 1 });
                    continue;
                }
                const split = options.allowSplit !== false && current.depth < 4 ? splitSemanticPage(current.slide) : null;
                if (split) {
                    pending.unshift(...split.map(slide => ({ slide, depth: current.depth + 1 })));
                    continue;
                }
                const spilled = !options.preserveVisible && current.depth < 6 ? spillDataLayoutInsightToNotes(current.slide) : null;
                if (spilled) {
                    spilledNotes = true;
                    pending.unshift({ slide: spilled, depth: current.depth + 1 });
                    continue;
                }
                throw presentationError(`第 ${index + 1} 页正文无法在可读字号下完整显示，请拆分长要点或选择更合适的布局。`, 422, 'PRESENTATION_DESIGN_CAPACITY');
            }
            if (slides.length >= 60) throw presentationError('保持可读字号需要超过六十页，请分成多份文稿。', 422, 'PRESENTATION_DESIGN_PAGE_LIMIT');
            parts++;
            slides.push({ ...content.slides[0], id: `slide_${index + 1}_part_${parts}`, index: slides.length });
            last = content;
        }
        if (spilledNotes) warnings.push(`原第 ${index + 1} 页数据解读要点较多，超出解读槽的部分已完整转入演讲备注。`);
        if (parts > 1) {
            warnings.push(`原第 ${index + 1} 页为完整保留内容与可读字号，已拆为 ${parts} 页。`);
            for (const slide of slides.slice(startPage)) splitPages.add(slide.id);
            if (input.slides[index].claims?.length) warnings.push(`原第 ${index + 1} 页拆分后，请核对各页论点归属；证据保留，页面内容绑定待复核。`);
        }
    }
    for (const slide of slides) if (slide.claims?.length) {
        if (splitPages.has(slide.id)) { slide.claims = slide.claims.map(({ basisDigest: _basisDigest, ...claim }) => claim); continue; }
        const basisDigest = require('./presentation-semantics').slideContentDigest(slide);
        slide.claims = slide.claims.map(claim => ({ ...claim, basisDigest }));
    }
    return { presentation: normalizePresentation({ ...last, title: input.title, slides, metadata: { ...last.metadata, language: options.language || last.metadata.language, designSkillVersion: '3.0.0', aiGenerated: true } }),
        warnings, plannedPages, generatedPages: slides.length };
}

module.exports = { compileDesignPlan };
