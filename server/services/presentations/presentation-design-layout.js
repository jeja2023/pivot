'use strict';

function resolveDesignLayout(layout, slide) {
    if (!layout || !String(layout.id).startsWith('design-')) return layout;
    if ((slide.elements || []).some(element => element.type === 'diagram' && !element.locked)) {
        return { ...layout, placeholders: [
            ...(layout.placeholders || []).filter(slot => slot.role === 'title'),
            { id: 'slot_diagram', role: 'diagram', kind: 'diagram', x: 88, y: 224, width: 1112, height: 400 }
        ], decorations: (layout.decorations || []).filter(element => !/^step_|^card_|^flow_/.test(element.id)) };
    }
    if (layout.editorial) return require('./presentation-editorial-layout').resolveEditorialLayout(layout, slide);
    const kind = layout.id.slice(7);
    if (!['key-metrics', 'timeline', 'three-card', 'roadmap'].includes(kind)) return layout;
    const expression = kind === 'key-metrics' ? /^value\d+$/ : kind === 'timeline' ? /^step\d+$/ : /^card\d+$/;
    const count = Math.max(1, (slide.elements || []).filter(element => expression.test(element.id)).length);
    const width = (1112 - (count - 1) * 40) / count;
    return { ...layout, placeholders: layout.placeholders.filter(slot => !/\d+$/.test(slot.role) || Number(slot.role.match(/\d+$/)[0]) <= count).map(slot => {
        const number = slot.role.match(/\d+$/);
        return number ? { ...slot, x: 88 + (Number(number[0]) - 1) * (width + 40), width } : slot;
    }), decorations: layout.decorations.filter(element => !/^step_rule_/.test(element.id) || Number(element.id.slice(10)) < count).map(element => {
        const number = element.id.match(/^step_rule_(\d+)$/);
        return number ? { ...element, x: 88 + Number(number[1]) * (width + 40), width } : element;
    }) };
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
    if (layout.editorial) elements = elements.flatMap(element => {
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
    const scale = Number(presentation.width || (presentation.aspectRatio === '4:3' ? 960 : 1280)) / 1280;
    const slots = (layout.placeholders || []).map(slot => ({ ...slot, x: slot.x * scale, width: slot.width * scale }));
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
