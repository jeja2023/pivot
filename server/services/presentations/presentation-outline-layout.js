'use strict';

const { presentationError } = require('./presentation-schema');
const { outlineNotes } = require('./outline/outline-notes');
const { compileDesignPlan } = require('./presentation-design-compiler');

function layoutSlots(definition = {}) {
    const masters = new Set((definition.masters || []).filter(item => item.id !== 'master_default'
        || definition.importMetadata?.sourceFormat !== 'pptx').map(item => item.id));
    return (definition.layouts || []).flatMap(layout => {
        const slots = (layout.placeholders || []).filter(slot => slot.width > 0 && slot.height > 0);
        if (!masters.has(layout.masterId) || !slots.some(slot => slot.kind === 'text' && slot.role === 'title')) return [];
        const bodies = slots.filter(slot => slot.kind === 'text' && !['title', 'footer', 'date', 'pageNumber'].includes(slot.role));
        const chart = slots.some(slot => slot.kind === 'chart' && slot.width >= 280 && slot.height >= 180);
        if (slots.some(slot => slot.kind === 'chart') && !chart) return [];
        if (new Set(bodies.map(slot => slot.role)).size !== bodies.length) return [];
        const kind = layout.id.startsWith('design-') ? layout.id.slice(7) : chart ? 'chart'
            : bodies.some(slot => slot.role === 'subtitle') ? 'cover' : bodies.length ? 'title-content' : 'section';
        return [{ id: layout.id, kind, chart, bodies, capacity: bodies.reduce((sum, slot) =>
            sum + Math.floor(slot.width / 24) * Math.floor(slot.height / 30), 0) }];
    });
}

function templateCapabilities(definition) {
    const layouts = layoutSlots(definition);
    return { supported: layouts.some(layout => layout.kind === 'title-content' && layout.capacity > 0),
        charts: layouts.some(layout => layout.chart), layouts: layouts.map(({ id, kind, capacity }) => ({ id, kind, capacity })) };
}

const STRUCTURED_HINTS = new Set([
    'two-column', 'three-card', 'grid-cards', 'numbered-list', 'icon-pillars',
    'matrix-2x2', 'pyramid-layers', 'funnel-cycle', 'executive-summary',
    'comparison', 'risk-actions', 'timeline', 'process', 'roadmap', 'agenda'
]);
const HERO_KINDS = new Set(['cover', 'section', 'summary', 'closing-cta']);

function charLen(value) {
    return Array.from(String(value || '').trim()).length;
}

function pageLayout(page, index, templateId = '', totalPages = 0) {
    const points = Array.isArray(page.points) ? page.points : [];
    if (page.chart) return 'chart';
    const hint = String(page.layoutHint || '').replace(/^design-/, '');
    const subject = [page.title, page.purpose].join(' ');
    const intent = [subject, hint].join(' ');
    const totalChars = points.reduce((sum, item) => sum + charLen(item), 0);
    if (!points.length) return index ? 'section' : 'cover';
    if ((!index || hint === 'cover') && points.length <= 3 && totalChars <= 240
        && points.every(item => charLen(item) < 110 && !metricParts(item))) {
        return 'cover';
    }
    if (index > 0 && hint === 'section' && points.length <= 2 && totalChars <= 160) return 'section';
    if (index > 0 && points.length === 1 && totalChars <= 60
        && /^(?:第[一二三四五六七八九十\d]+[部分章节篇]|Part\s*\d+|章节|专题)/iu.test(String(page.title || '').trim())) {
        return 'section';
    }
    if (hint === 'closing-cta' && points.length <= 3 && totalChars <= 220) return 'closing-cta';
    const isClosingPosition = totalPages >= 3 && index === totalPages - 1;
    const isClosingHint = hint === 'summary'
        || (isClosingPosition && !STRUCTURED_HINTS.has(hint) && !['chart', 'table', 'key-metrics'].includes(hint))
        || (!hint && index > 0 && /总结|展望|下一步|行动计划|责任分工|落地安排|致谢/u.test(String(page.title || '')));
    if (isClosingHint && points.length >= 1 && points.length <= 6 && totalChars <= 320) return 'summary';
    if (points.length >= 2) {
        const half = Math.ceil(points.length / 2);
        const left = points.slice(0, half).join(' '), right = points.slice(half).join(' ');
        if (/风险|隐患|问题/u.test(left) && /措施|应对|整改|对策/u.test(right)) return 'risk-actions';
        if (/现状|当前|目前/u.test(left) && /目标|期望|计划/u.test(right)) return 'comparison';
        if (/时间[轴线]|里程碑|timeline/u.test(subject) || points.every(point => /^(?:\d{4}年|第[一二三四1234]季度|\d+月)/u.test(point))) return 'timeline';
        if (/流程|操作步骤|process/u.test(subject) || points.every(point => /^第[一二三四五六七八\d]+步/u.test(point))) return 'process';
        if (/路线图|roadmap/u.test(intent)) return 'roadmap';
        if (/目录|议程|agenda/u.test(intent)) return 'agenda';
        if (STRUCTURED_HINTS.has(hint)) return hint;
        if (templateId === 'executive-clean' && points.length <= 4 && /结论|复盘|建议|决策|评估|方案/u.test(subject)) return 'executive-summary';
        if (templateId === 'learning-studio' && points.length >= 3 && points.length <= 4 && /步骤|方法|指南|操作|实操|技巧/u.test(subject)) return 'process';
    }
    if (points.length <= 4 && points.every(point => metricParts(point))) return 'key-metrics';
    const genericHint = !hint || hint === 'content' || hint === 'title-content';
    if (genericHint && points.length >= 2) {
        if (points.length === 2 && totalChars <= 220) {
            return /对比|比较|二选一|路径|路线|差异|优劣|正反/u.test(subject) ? 'comparison' : 'two-column';
        }
        if (points.length === 3 && totalChars <= 240) return 'three-card';
        if (points.length === 4 && totalChars <= 280) return 'grid-cards';
        if ((points.length === 5 || points.length === 6) && totalChars <= 320) return 'grid-cards';
    }
    return 'title-content';
}

function diagramKind(page, index) {
    if (page.chart || page.points.length < 2) return '';
    const subject = [page.title, page.purpose].join(' ');
    if (/循环流程|闭环流程|循环图/u.test(subject)) return 'cycle';
    if (/组织层级|层级图|上下级关系/u.test(subject)) return 'hierarchy';
    if (/关系图|关联网络/u.test(subject)) return 'relationship';
    return pageLayout(page, index) === 'process' ? 'process' : '';
}

function metricParts(point) {
    const match = /^(.{1,30}?[：:为达])([+\-−]?\d+(?:\.\d+)?[%‰\u4e00-\u9fa5]{1,6})$/u.exec(point);
    return match && { label: match[1], value: match[2] };
}

function emphasisForPage(plan, page, index, kind) {
    if (['light', 'tint', 'dark'].includes(String(page.emphasis || ''))) return String(page.emphasis);
    const total = Array.isArray(plan.pages) ? plan.pages.length : 0;
    if (HERO_KINDS.has(kind) || page.chart || total < 5) return '';
    if (index <= 0 || index >= total - 1) return '';
    const mid = Math.floor(total / 2);
    if (total >= 6 && index === mid) return 'dark';
    if (index > 1 && index % 3 === 2 && index !== mid) return 'tint';
    return '';
}

function pageInput(plan, page, index, kind) {
    const chart = page.chart;
    const refs = [...new Set([...(page.sourceRefs || []), ...(plan.evidence || []).filter(item => item.page === index + 1).map(item => item.sourceId),
        ...(chart ? [chart.sourceId] : [])])];
    const emphasis = emphasisForPage(plan, page, index, kind);
    return { title: page.title, points: page.points, sourceRefs: refs, layout: kind, speakerNotes: outlineNotes(plan, page),
        ...(emphasis ? { emphasis } : {}),
        intent: { purpose: String(page.purpose || '').trim().slice(0, 600), takeaway: '',
            stage: index === 0 ? 'opening' : index === plan.pages.length - 1 ? 'closing' : 'content',
            relation: 'none', bridgeToNext: '', durationSeconds: 0 },
        ...(kind === 'key-metrics' ? { metrics: page.points.map(metricParts) } : {}),
        ...(chart ? { chart: { type: chart.type === 'column' ? 'bar' : chart.type,
            ...(chart.type === 'bar' ? { barOrientation: 'horizontal' } : {}),
            columns: ['类别', chart.measure + '（' + chart.unit + '）'], metric: { measure: chart.measure, unit: chart.unit },
            rows: chart.rows.map(row => [row.label, Number(row.value)]) } } : {}) };
}

function approvedParagraphs(slide) {
    const diagram = slide.elements.find(item => item.visible && item.type === 'diagram');
    if (diagram && slide.elements.every(item => item.id === 'title' || /^pivot(?:Template|Brand)_/.test(item.id) || item === diagram)) return diagram.items;
    const texts = slide.elements.filter(item => item.visible && item.type === 'text' && !/^pivot(?:Template|Brand)_/.test(item.id));
    const values = new Map(texts.map(item => [item.id, item.content.text]));
    return texts.flatMap(item => {
        if (item.id === 'title') return [];
        const match = /^label(\d+)$/.exec(item.id);
        if (match && values.has('value' + match[1])) return [item.content.text + values.get('value' + match[1])];
        if (/^value\d+$/.test(item.id) && values.has('label' + item.id.slice(5))) return [];
        return item.content.text.split(/\n\n/u);
    });
}

async function compilePage(plan, index, template, { signal, variant } = {}) {
    const page = plan.pages[index];
    const preferred = variant || pageLayout(page, index, template?.id, Array.isArray(plan.pages) ? plan.pages.length : 0);
    const layouts = layoutSlots(template.definition || template);
    const choices = [preferred];
    if (!page.points.length && !page.chart && !variant) choices.push('cover', 'section');
    if (!page.chart && page.points.length && !variant) {
        if (preferred === 'closing-cta') choices.push('summary');
        if (['grid-cards', 'icon-pillars', 'matrix-2x2', 'numbered-list'].includes(preferred)) {
            choices.push('two-column');
        }
        if (preferred === 'three-card' || preferred === 'comparison') choices.push('two-column');
        if (page.points.length >= 2 && !['cover', 'section', 'summary'].includes(preferred)) choices.push('two-column');
        choices.push('title-content');
    }
    const compile = async (kind, input, allowSplit) => {
        const layout = layouts.filter(item => item.kind === kind && (!input.points.length || item.bodies.length))
            .sort((a, b) => b.capacity - a.capacity)[0];
        if (!layout) return null;
        const result = await compileDesignPlan({ title: plan.title, productionProfile: plan.productionProfile,
            slides: [{ ...input, layout: kind, mappedLayoutId: layout.id }] }, template, plan.materials,
        { signal, preserveVisible: true, allowSplit, aspectRatio: template.aspectRatio });
        return result.presentation;
    };
    let content;
    const capacity = () => presentationError('第 ' + (index + 1) + ' 页没有足够的可读空间，请缩短长句或更换模板。', 422, 'PRESENTATION_DESIGN_CAPACITY');
    for (const kind of new Set(choices)) {
        try {
            content = await compile(kind, pageInput(plan, page, index, kind), false);
            if (content) break;
        } catch (error) {
            if (error.code !== 'PRESENTATION_DESIGN_CAPACITY') throw error;
        }
    }
    if (!content && !variant && page.points.length) {
        const body = pageInput(plan, page, index, 'title-content');
        if (page.chart) {
            const data = await compile('chart', { ...body, points: [] }, false);
            const rest = page.points.length && await compile('title-content', { ...body, chart: undefined, speakerNotes: '' }, true);
            if (data && rest) content = { ...data, slides: [...data.slides, ...rest.slides] };
        } else content = await compile('title-content', body, true);
    }
    if (!content || JSON.stringify(content.slides.flatMap(approvedParagraphs)) !== JSON.stringify(page.points)
        || content.slides.some(slide => !slide.elements.some(item => item.id === 'title' && item.content?.text === page.title))) throw capacity();
    const id = 'outline_page_' + (index + 1);
    content.slides.forEach((slide, part) => { slide.id = 'native_' + (index + 1) + '_' + (part + 1); slide.index = part; });
    return { id, content, warnings: content.slides.length > 1 ? ['第 ' + (index + 1) + ' 页拆为 ' + content.slides.length + ' 页。'] : [] };
}

function revisedOutline(plan, content, generation) {
    const pages = new Map(content.slides.map(slide => [slide.id, slide]));
    const expected = generation.roster.flatMap(item => generation.pages[item.id] || []);
    if (JSON.stringify([...pages.keys()]) !== JSON.stringify(expected)) {
        throw presentationError('页序与大纲不一致。请从最近大纲调整页序，当前文稿仍保留。', 409);
    }
    const slides = plan.pages.map((page, index) => {
        const ids = generation.pages['outline_page_' + (index + 1)] || [];
        const physical = ids.map(id => pages.get(id)).filter(Boolean);
        const title = physical[0]?.elements.find(item => item.id === 'title')?.content?.text;
        const chart = physical[0]?.elements.find(item => item.type === 'chart' && item.visible);
        const proposed = page.proposedChart || page.chart;
        const notes = physical[0]?.speakerNotes;
        const points = physical.flatMap(approvedParagraphs);
        const issues = plan.issues.filter(item => item.page === index + 1);
        const changed = physical.length && JSON.stringify(points) !== JSON.stringify(page.points);
        if (changed && (points.length > 8 || points.some(point => point.length > 120))) {
            throw presentationError('第 ' + (index + 1) + ' 页超出大纲容量，请先拆分或精简长要点。原稿已保存。', 422);
        }
        const generatedNotes = outlineNotes(plan, page).trim();
        const suffix = generatedNotes.indexOf('\n\n来源\n');
        const citation = suffix < 0 ? '' : generatedNotes.slice(suffix);
        const script = notes !== undefined && notes !== generatedNotes
            ? (citation && notes.endsWith(citation) ? notes.slice(0, -citation.length) : notes) : page.originalSpeakerNotes || '';
        if (script.length > 600) throw presentationError('第 ' + (index + 1) + ' 页讲稿超过大纲上限，请调整后再确认。', 422);
        let data = proposed;
        if (chart && proposed && !issues.some(item => item.field === 'visual')) {
            if (chart.data.columns.length !== 2 || chart.data.rows.length > 6) {
                throw presentationError('此图表超出大纲支持的单系列六行范围，请调整后确认。', 422);
            }
            const metric = /^(.+?)[（(]([^（）()]+)[）)]$/u.exec(chart.data.columns[1]);
            data = { ...proposed, measure: metric?.[1] || chart.data.columns[1], unit: metric?.[2] || '',
                rows: chart.data.rows.map(([label, value]) => ({ label, value, quote: proposed.rows.find(row =>
                    row.label === label && Number(row.value) === value)?.quote || '' })) };
        }
        return { id: page.id, title: title && title !== page.title ? title : page.originalTitle, purpose: page.purpose,
            keyPoints: changed ? points : page.originalPoints, layoutHint: page.layoutHint,
            sourceRefs: page.sourceRefs, speakerNotes: script, ...(data ? { chart: data } : {}) };
    });
    return { title: content.title !== plan.title ? content.title : plan.originalTitle, slides };
}

module.exports = { compilePage, pageLayout, diagramKind, templateCapabilities, approvedParagraphs, revisedOutline };
