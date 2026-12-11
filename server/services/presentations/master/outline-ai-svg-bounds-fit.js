'use strict';

const { isStructuralSlideToken } = require('./authoring-pages');
const { compact } = require('./citation-repair');
const {
    textProperty,
    textTracking,
    rewrapMultiTspanTextToWidth
} = require('./outline-ai-svg-readability-normalizer');

function localTag(node) {
    return String(node?.localName || node?.nodeName || '').replace(/^.*:/u, '');
}

function elementChildren(node) {
    const list = [];
    for (let child = node?.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1) list.push(child);
    }
    return list;
}

function parseNum(value, fallback = null) {
    if (value == null || value === '') return fallback;
    const match = /^[\s,]*([+-]?(?:\d+(?:\.\d*)?|\.\d+))/u.exec(String(value));
    if (!match) return fallback;
    const num = Number(match[1]);
    return Number.isFinite(num) ? num : fallback;
}

function isBoldWeight(raw) {
    const value = String(raw || '').trim().toLowerCase();
    if (!value) return false;
    if (value === 'bold' || value === 'bolder') return true;
    const num = Number(value);
    return Number.isFinite(num) && num >= 600;
}

function resolvedBold(node, inherited = false) {
    const own = textProperty(node, 'font-weight');
    if (own != null && String(own).trim() !== '') return isBoldWeight(own);
    return inherited;
}

function collectNodeText(node) {
    let out = '';
    for (let child = node?.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3 || child.nodeType === 4) out += child.nodeValue || '';
        else if (child.nodeType === 1) out += collectNodeText(child);
    }
    return out;
}

function resolveTextFloor(textEl, { contract = null, minBodyPx = 0, totalPages = 0, declaredSizes = [] } = {}) {
    const pickFloor = target => declaredSizes.find(size => size >= target) || Math.ceil(target);
    const rawText = collectNodeText(textEl).trim();
    if (!rawText || isStructuralSlideToken(rawText, { page: contract?.page || 0, totalPages })) return 14;
    const bodyBase = Math.max(minBodyPx || 0, 20);
    const titleKey = contract?.title ? compact(contract.title) : '';
    const isTitle = Boolean(titleKey) && compact(rawText) === titleKey;
    return pickFloor(isTitle ? Math.max(bodyBase, 28) : bodyBase);
}

function clearInlineFontSize(node) {
    const style = node.getAttribute('style');
    if (!style || !/\bfont-size\s*:/iu.test(style)) return;
    const next = style.split(';').filter(part => !/^\s*font-size\s*:/iu.test(part)).join(';').trim();
    if (next) node.setAttribute('style', next);
    else node.removeAttribute('style');
}

function stepDownModuleFontSizes(textNodes, options = {}) {
    const declaredSizes = options.declaredSizes || [];
    if (!declaredSizes.length) return false;
    let changed = false;
    for (const textEl of textNodes) {
        const floor = resolveTextFloor(textEl, options);
        const current = parseNum(textProperty(textEl, 'font-size'), 24) || 24;
        const lower = [...declaredSizes].reverse().find(size => size < current && size >= floor);
        if (lower) {
            clearInlineFontSize(textEl);
            textEl.setAttribute('font-size', String(lower));
            changed = true;
        }
        for (const span of elementChildren(textEl)) {
            if (localTag(span).toLowerCase() !== 'tspan') continue;
            const spanSize = parseNum(textProperty(span, 'font-size'), NaN);
            if (!Number.isFinite(spanSize)) continue;
            const lowerSpan = [...declaredSizes].reverse().find(size => size < spanSize && size >= floor);
            if (lowerSpan) {
                clearInlineFontSize(span);
                span.setAttribute('font-size', String(lowerSpan));
                changed = true;
            }
        }
    }
    return changed;
}

function tightenModuleLineSpacing(textNodes) {
    let changed = false;
    for (const textEl of textNodes) {
        const baseSize = parseNum(textProperty(textEl, 'font-size'), 24) || 24;
        let prevSize = baseSize;
        for (const span of elementChildren(textEl)) {
            if (localTag(span).toLowerCase() !== 'tspan') continue;
            const spanSize = parseNum(textProperty(span, 'font-size'), baseSize) || baseSize;
            const dy = parseNum(span.getAttribute('dy'), 0);
            const effectiveLineSize = Math.max(spanSize, prevSize);
            const minDy = Math.ceil(effectiveLineSize * 1.18);
            if (dy > minDy) {
                span.setAttribute('dy', String(minDy));
                changed = true;
            }
            prevSize = spanSize;
        }
    }
    return changed;
}

function rewrapModuleTextNodesToBounds(group, bounds, {
    isHiddenNode,
    combineTransform,
    measureTextElement,
    wrapSingleLineTextToWidth,
    canvasW = 1280
}) {
    let changed = false;
    const containerLeft = Math.max(10, bounds.left + 8);
    const containerRight = Math.min(canvasW - 10, bounds.right - 8);
    function visit(node, parentTf, inheritedSize, inheritedAnchor, inheritedTracking, inheritedBold) {
        if (isHiddenNode(node)) return;
        const tag = localTag(node).toLowerCase();
        const tf = combineTransform(parentTf, node.getAttribute('transform'));
        const curSize = parseNum(textProperty(node, 'font-size'), inheritedSize) || inheritedSize;
        const curAnchor = textProperty(node, 'text-anchor') || inheritedAnchor;
        const tracking = textTracking(node, curSize, inheritedTracking);
        const bold = resolvedBold(node, inheritedBold);
        if (tag === 'text') {
            if (Math.abs(tf.sx - 1) >= 1e-3) return;
            const measured = measureTextElement(node, tf, curSize, curAnchor, tracking, bold);
            if (!measured) return;
            const overflowsHoriz = measured.maxX > containerRight + 1 || measured.minX < containerLeft - 1;
            if (!overflowsHoriz) return;
            const localTextX = tf.tx + parseNum(node.getAttribute('x'), 0);
            const maxLineWidth = measured.anchor === 'middle'
                ? Math.min(localTextX - containerLeft, containerRight - localTextX) * 2
                : measured.anchor === 'end'
                    ? localTextX - containerLeft
                    : containerRight - localTextX;
            if (measured.singleLine) {
                if (maxLineWidth >= curSize * 3 && wrapSingleLineTextToWidth(node, maxLineWidth, curSize, tracking, bold)) {
                    changed = true;
                }
            } else if (rewrapMultiTspanTextToWidth(node, containerRight, tf.tx, curSize, {
                anchor: measured.anchor,
                containerLeft,
                tracking,
                bold
            })) {
                changed = true;
            }
            return;
        }
        for (const child of elementChildren(node)) {
            visit(child, tf, curSize, curAnchor, tracking, bold);
        }
    }
    visit(group, { tx: 0, ty: 0, sx: 1, sy: 1 }, 20, 'start', 0, false);
    return changed;
}

function fitModuleTextToBounds(group, bounds, helpers, options = {}) {
    const {
        walkElements,
        isHiddenNode,
        measureGroupGeometry,
        parseTransformOffset,
        shiftGroupVertically
    } = helpers;
    const textNodes = [];
    walkElements(group, node => {
        if (localTag(node).toLowerCase() !== 'text' || isHiddenNode(node)) return;
        textNodes.push(node);
    });
    if (!textNodes.length) return false;

    let changed = false;
    const fitsVertically = tb => tb && tb.minY >= bounds.top + 1 && tb.maxY <= bounds.bottom - 1;
    const fitsHorizontally = tb => tb && tb.minX >= bounds.left + 1 && tb.maxX <= bounds.right - 1;

    const tryShiftVertically = () => {
        const { textBox } = measureGroupGeometry(group);
        if (!textBox) return false;
        const minShift = Math.ceil(bounds.top + 2 - textBox.minY);
        const maxShift = Math.floor(bounds.bottom - 2 - textBox.maxY);
        if (minShift > maxShift || (minShift <= 0 && maxShift >= 0)) return false;
        const movement = textNodes.map(node => {
            let scaleY = 1;
            if (node.hasAttribute('data-pptx-frame')) return null;
            for (let parent = node.parentNode; parent?.nodeType === 1; parent = parent.parentNode) {
                const transform = parent.getAttribute('transform') || '';
                if (/\b(?:rotate|skew[xy])\s*\(/iu.test(transform) || /\bmatrix\s*\(/iu.test(transform)) return null;
                scaleY *= parseTransformOffset(transform).sy;
            }
            return { node, delta: (minShift > 0 ? minShift : maxShift) / scaleY };
        });
        if (movement.some(item => !item || !Number.isFinite(item.delta))) return false;
        for (const { node, delta } of movement) shiftGroupVertically(node, delta);
        changed = true;
        return true;
    };

    if (tightenModuleLineSpacing(textNodes)) changed = true;
    if (rewrapModuleTextNodesToBounds(group, bounds, helpers)) changed = true;
    tryShiftVertically();

    // 若压缩行距与重折行后仍越出被相邻卡片限制住的边界，则在可读字号下限内逐档回退字号再收口。
    for (let step = 0; step < 3; step++) {
        const { textBox } = measureGroupGeometry(group);
        if (fitsVertically(textBox) && fitsHorizontally(textBox)) break;
        if (!stepDownModuleFontSizes(textNodes, options)) break;
        changed = true;
        tightenModuleLineSpacing(textNodes);
        rewrapModuleTextNodesToBounds(group, bounds, helpers);
        tryShiftVertically();
    }

    return changed;
}

function shiftVerticalCascade(active, upper, lower, delta, {
    canvasH = 720,
    boxesOverlap,
    shiftVertically,
    writeBoundsAttr,
    measureGroupGeometry
}) {
    if (!(delta > 0)) return false;
    const chain = [lower];
    const inChain = new Set(chain);
    for (let cursor = 0; cursor < chain.length; cursor++) {
        const item = chain[cursor];
        const shifted = { ...item.bounds, top: item.bounds.top + delta, bottom: item.bounds.bottom + delta };
        if (shifted.bottom > canvasH - 40) return false;
        for (const other of active) {
            if (other === upper || inChain.has(other)) continue;
            if (!boxesOverlap(shifted, other.bounds, 0.5)) continue;
            // 只把位于当前模块下方的非装饰模块纳入顺移链；若撞到上方或同排模块则放弃顺移。
            if (other.bounds.top < item.bounds.top - 2) return false;
            inChain.add(other);
            chain.push(other);
        }
    }
    for (const item of chain) {
        const shifted = { ...item.bounds, top: item.bounds.top + delta, bottom: item.bounds.bottom + delta };
        shiftVertically(item.group, delta);
        item.bounds = writeBoundsAttr(item.group, shifted);
        item.geom = measureGroupGeometry(item.group);
    }
    return true;
}

module.exports = {
    resolvedBold,
    fitModuleTextToBounds,
    shiftVerticalCascade
};
