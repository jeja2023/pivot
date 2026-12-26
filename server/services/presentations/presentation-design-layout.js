'use strict';

const { canvasFor, createGrid } = require('./smart-layouts/grid');

function resolveDesignLayout(layout, slide, aspectRatio = '16:9') {
    if (!layout || !String(layout.id).startsWith('design-')) return layout;
    const grid = createGrid(aspectRatio);
    if ((slide.elements || []).some(element => element.type === 'diagram' && !element.locked)) {
        return { ...layout, placeholders: [
            ...(layout.placeholders || []).filter(slot => slot.role === 'title'),
            { id: 'slot_diagram', role: 'diagram', kind: 'diagram', x: grid.padX, y: grid.contentTop + 16, width: grid.contentW, height: Math.max(320, grid.contentH - 36) }
        ], decorations: (layout.decorations || []).filter(element => !/^step_|^card_|^flow_/.test(element.id)) };
    }
    if (layout.editorial?.templateId) return require('./presentation-editorial-layout').resolveEditorialLayout(layout, slide);
    const kind = layout.id.slice(7);
    if (kind === 'title-content') {
        return require('./smart-layouts/cards').resolveSmartTitleContent(layout, slide, grid);
    }
    const decIndex = id => {
        const m = String(id || '').match(/^(card_bg_|card_num_|kpi_card_|kpi_div_|pillar_bg_|pillar_badge_|pillar_num_|pillar_div_|pillar_foot_|nlist_num_bg_|nlist_num_|nlist_rule_|gcard_bg_|gcard_dot_|gcard_badge_|gcard_num_|gcard_div_)(\d+)(?:_|$)/);
        return m ? Number(m[2]) : null;
    };
    if (kind === 'grid-cards') {
        const count = Math.max(1, Math.min(6, (slide.elements || []).filter(el => /^card\d+$/.test(el.id)).length));
        if (count === 6) return layout;
        const cols = count <= 3 ? count : count === 4 ? 2 : 3;
        const rows = Math.ceil(count / cols);
        const w = grid.colWidth(cols);
        const origW = grid.colWidth(3);
        const rowH = Math.floor((grid.contentH - grid.gutter * (rows - 1) - 16) / rows);
        const origRowH = Math.floor((grid.contentH - grid.gutter - 16) / 2);
        const placeholders = layout.placeholders.filter(slot => !/^card\d+$/.test(slot.role) || Number(slot.role.slice(4)) <= count).map(slot => {
            if (!/^card\d+$/.test(slot.role)) return slot;
            const i = Number(slot.role.slice(4)) - 1;
            const col = i % cols, row = Math.floor(i / cols);
            return { ...slot, x: grid.colX(col, cols) + 20, y: grid.contentTop + 8 + row * (rowH + grid.gutter) + 62, width: Math.max(1, w - 40), height: Math.max(40, rowH - 80) };
        });
        const decorations = (layout.decorations || []).filter(el => {
            const idx = decIndex(el.id);
            return idx === null || idx <= count;
        }).map(el => {
            const idx = decIndex(el.id);
            if (idx === null) return el;
            const i = idx - 1;
            const origCol = i % 3, origRow = Math.floor(i / 3);
            const origX = grid.colX(origCol, 3), origY = grid.contentTop + 8 + origRow * (origRowH + grid.gutter);
            const col = i % cols, row = Math.floor(i / cols);
            const newX = grid.colX(col, cols), newY = grid.contentTop + 8 + row * (rowH + grid.gutter);
            const isFullWidth = el.type === 'shape' && el.width >= origW - 4;
            const isInnerRule = el.id.startsWith('gcard_div_');
            const isFullHeight = el.type === 'shape' && el.height >= origRowH - 4;
            const fromRight = el.x - origX > origW / 2;
            const nextX = isFullWidth ? newX : fromRight ? (newX + w - (origX + origW - el.x)) : (newX + (el.x - origX));
            return { ...el, x: Math.round(nextX), y: Math.round(newY + (el.y - origY)), width: isFullWidth ? w : isInnerRule ? Math.max(1, w - 40) : el.width, height: isFullHeight ? rowH : el.height };
        });
        return { ...layout, placeholders, decorations };
    }
    if (kind === 'numbered-list') {
        const count = Math.max(1, Math.min(4, (slide.elements || []).filter(el => /^item\d+$/.test(el.id)).length));
        if (count === 4) return layout;
        const rowH = Math.floor((grid.contentH - Math.max(0, count - 1) * grid.gutter) / count);
        const placeholders = layout.placeholders.filter(slot => !/^item\d+$/.test(slot.role) || Number(slot.role.slice(4)) <= count).map(slot => {
            if (!/^item\d+$/.test(slot.role)) return slot;
            const i = Number(slot.role.slice(4)) - 1;
            return { ...slot, y: grid.contentTop + 8 + i * (rowH + grid.gutter), height: rowH, style: { ...slot.style, fontSize: count <= 2 ? 24 : 22, verticalAlign: 'middle' } };
        });
        const decorations = (layout.decorations || []).filter(el => {
            const idx = decIndex(el.id);
            return idx === null || idx <= count;
        }).map(el => {
            const idx = decIndex(el.id);
            if (idx === null) return el;
            const i = idx - 1;
            const y = grid.contentTop + 8 + i * (rowH + grid.gutter);
            const boxY = y + Math.round((rowH - 48) / 2);
            if (el.id.startsWith('nlist_rule_')) return { ...el, y: y + rowH - 1 };
            return { ...el, y: boxY };
        });
        return { ...layout, placeholders, decorations };
    }
    if (!['key-metrics', 'timeline', 'three-card', 'roadmap', 'process', 'icon-pillars'].includes(kind)) return layout;
    const expression = kind === 'key-metrics' ? /^value\d+$/ : (kind === 'timeline' || kind === 'process') ? /^step\d+$/ : kind === 'icon-pillars' ? /^pillar\d+$/ : /^card\d+$/;
    const origSlots = layout.placeholders.filter(slot => expression.test(slot.role));
    const origCount = Math.max(1, origSlots.length);
    const activeElements = (slide.elements || []).filter(element => expression.test(element.id)).length;
    const count = Math.max(1, Math.min(origCount, activeElements || origCount));
    const width = grid.colWidth(count);
    const origW = grid.colWidth(origCount);
    const pad = kind === 'key-metrics' ? 20 : 22;
    const placeholders = layout.placeholders.filter(slot => !/\d+$/.test(slot.role) || Number(slot.role.match(/\d+$/)[0]) <= count).map(slot => {
        const number = slot.role.match(/\d+$/);
        if (!number) return slot;
        const idx = Number(number[0]) - 1;
        return { ...slot, x: grid.colX(idx, count) + pad, width: Math.max(1, width - pad * 2) };
    });
    const decorations = (layout.decorations || []).filter(element => {
        if (/^step_rule_/.test(element.id)) return Number(element.id.slice(10)) < count;
        const idx = decIndex(element.id);
        return idx === null || idx <= count;
    }).map(element => {
        const stepNum = element.id.match(/^step_rule_(\d+)$/);
        if (stepNum) return { ...element, x: grid.colX(Number(stepNum[1]), count), width };
        const idx = decIndex(element.id);
        if (idx === null || count === origCount) return element;
        const i = idx - 1;
        const origX = grid.colX(i, origCount);
        const newX = grid.colX(i, count);
        const isFullWidth = element.type === 'shape' && element.width >= origW - 4;
        const isInnerRule = element.id.startsWith('pillar_div_');
        const fromRight = element.x - origX > origW / 2;
        const nextX = isFullWidth ? newX : fromRight ? (newX + width - (origX + origW - element.x)) : (newX + (element.x - origX));
        return { ...element, x: Math.round(nextX), width: isFullWidth ? width : isInnerRule ? Math.max(1, width - 40) : element.width };
    });
    return { ...layout, placeholders, decorations };
}

function estimatedTextWeight(element, slotWidth, fontSize) {
    if (element.type !== 'text') return 3;
    const raw = String(element.content?.text || '').trim();
    if (!raw) return 1;
    const charsPerLine = Math.max(6, Math.floor((slotWidth || 440) / Math.max(12, fontSize || 24)));
    let lines = 0;
    for (const para of raw.split('\n')) {
        const len = Array.from(para.trim()).reduce((sum, ch) => sum + (ch.charCodeAt(0) <= 255 ? 0.58 : 1), 0);
        lines += Math.max(1, Math.ceil(len / charsPerLine));
    }
    return Math.max(1, lines);
}

function prefixMatchedSlot(element, slots) {
    const id = String(element.id || '').toLowerCase();
    const role = String(element.role || '').toLowerCase();
    const key = id || role;
    if (!key) return null;
    for (const prefix of ['left', 'right', 'body', 'evidence', 'summary', 'nextsteps']) {
        if (key === prefix || key.startsWith(prefix + '_') || key.startsWith(prefix + '-')) {
            const matched = slots.find(slot => slot.kind === element.type && slot.role.toLowerCase() === prefix);
            if (matched) return matched;
        }
    }
    return null;
}

function spatialMatchedSlot(element, candidates, groups) {
    if (candidates.length < 2 || !Number.isFinite(Number(element.x))) return null;
    const distinctX = new Set(candidates.map(slot => Math.round(slot.x / 40)));
    if (distinctX.size < 2) return null;
    const center = Number(element.x) + Number(element.width || 0) / 2;
    const sorted = [...candidates].sort((a, b) => Math.abs((a.x + a.width / 2) - center) - Math.abs((b.x + b.width / 2) - center));
    const nearest = sorted[0];
    const minLoad = Math.min(...candidates.map(slot => groups.get(slot.id).length));
    // 优先保留元素原始左右分栏归属；仅在某栏明显失衡（多出 2 个以上）时才跨栏均衡。
    return groups.get(nearest.id).length <= minLoad + 1 ? nearest : null;
}

function reflowDesignElements(elements, layout, presentation = {}) {
    const usedIds = new Set(elements.map(element => element.id));
    if (layout.editorial || layout.id === 'design-title-content') elements = elements.flatMap(element => {
        if (element.locked || element.type !== 'text' || !['body', 'evidence', 'left', 'right'].includes(element.id)) return [element];
        const paragraphs = String(element.content?.text || '').split('\n\n');
        let suffix = 2;
        return paragraphs.map((text, index) => {
            let id = element.id;
            if (index) {
                do { id = `${element.id}_${suffix++}`; } while (usedIds.has(id));
                usedIds.add(id);
            }
            return { ...element, id, content: { ...element.content, text } };
        });
    });
    const movable = elements.filter(element => !element.locked && element.visible !== false);
    const targetCanvas = canvasFor(presentation.aspectRatio || (Number(presentation.width) === 960 ? '4:3' : '16:9'));
    const scale = Number(presentation.width || targetCanvas.width) / 1280;
    const slots = (layout.placeholders || []).map(slot => ({ ...slot, x: Math.round(slot.x * scale), width: Math.round(slot.width * scale) }));
    const assigned = new Set();
    const groups = new Map(slots.map(slot => [slot.id, []]));
    for (const element of movable) {
        const type = element.type;
        const title = element.id === 'title';
        const candidates = slots.filter(slot => slot.kind === type && (title ? slot.role === 'title' : slot.role !== 'title'));
        const leastLoaded = candidates.length
            ? candidates.reduce((best, slot) => groups.get(slot.id).length < groups.get(best.id).length ? slot : best, candidates[0])
            : null;
        const target = slots.find(slot => slot.kind === type && (element.id === slot.role || element.id === slot.id || element.role === slot.role))
            || (!title ? prefixMatchedSlot(element, slots) : null)
            || (!title ? spatialMatchedSlot(element, candidates, groups) : null)
            || candidates.find(slot => !assigned.has(slot.id))
            || leastLoaded;
        if (target) { groups.get(target.id).push(element); assigned.add(target.id); }
    }
    for (const slot of slots) {
        const items = groups.get(slot.id);
        if (!items.length) continue;
        const gap = Math.min(items.length > 2 ? 12 : 18, Math.floor(slot.height / (items.length * 2)));
        const avail = slot.height - (items.length - 1) * gap;
        const minimum = Math.min(36, Math.floor(avail / items.length));
        const slotFont = Number(slot.style?.fontSize || 24);
        const weights = items.map(item => estimatedTextWeight(item, slot.width, slotFont));
        const totalWeight = weights.reduce((sum, w) => sum + w, 0) || items.length;
        let cursorY = slot.y;
        items.forEach((element, index) => {
            const proportional = minimum + Math.floor((avail - minimum * items.length) * weights[index] / totalWeight);
            const height = index === items.length - 1 ? slot.y + slot.height - cursorY : proportional;
            Object.assign(element, { x: slot.x, y: cursorY, width: slot.width, height, rotation: 0 });
            if (element.type === 'text') {
                element.style = { ...element.style, ...slot.style, fontFamily: slot.style?.fontFamily || element.style.fontFamily };
            }
            cursorY += height + gap;
        });
    }
    return elements;
}

module.exports = { reflowDesignElements, resolveDesignLayout };
