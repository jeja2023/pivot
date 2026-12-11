'use strict';

const { contrast } = require('../../../../client/chat/presentation-colors');
const { isStructuralSlideToken } = require('./authoring-pages');
const { compact } = require('./citation-repair');
const { hex, compositionFor } = require('./outline-visual-contract');
const { parse: parseSvg } = require('../presentation-pptx-xml');
const runtime = require('./runtime');

const SVG_NS = 'http://www.w3.org/2000/svg';

const INSPECTABLE_TAGS = new Set([
    'svg', 'g', 'text', 'tspan', 'defs', 'lineargradient', 'radialgradient',
    'stop', 'marker', 'title', 'desc', 'metadata',
    'rect', 'circle', 'ellipse', 'path', 'line', 'polyline', 'polygon'
]);
const AUTONOMOUS_INSPECTABLE_TAGS = new Set([...INSPECTABLE_TAGS, 'image', 'clippath']);
const VISUAL_PRIMITIVE_TAGS = new Set(['rect', 'circle', 'ellipse', 'path', 'line', 'polyline', 'polygon', 'text', 'image']);
const NAMED_COLORS = {
    white: '#FFFFFF', black: '#000000', gray: '#808080', grey: '#808080',
    silver: '#C0C0C0', slate: '#64748B', navy: '#1E3A8A', blue: '#2563EB',
    cyan: '#06B6D4', teal: '#0D9488', green: '#16A34A', orange: '#F97316',
    amber: '#F59E0B', yellow: '#EAB308', red: '#DC2626', gold: '#F59E0B'
};

function localName(node) {
    return String(node?.localName || node?.nodeName || '').replace(/^.*:/u, '').toLowerCase();
}

function childElements(node) {
    const list = [];
    for (let child = node?.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1) list.push(child);
    }
    return list;
}

function walkTree(root, callback) {
    callback(root);
    for (const child of childElements(root)) walkTree(child, callback);
}

function parseColorRgb(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    if (Object.hasOwn(NAMED_COLORS, lower)) return parseColorRgb(NAMED_COLORS[lower]);
    const hex6 = hex(trimmed);
    if (hex6) {
        return { r: parseInt(hex6.slice(1, 3), 16), g: parseInt(hex6.slice(3, 5), 16), b: parseInt(hex6.slice(5, 7), 16), alpha: 1 };
    }
    if (/^#[0-9a-f]{8}$/iu.test(trimmed)) {
        return {
            r: parseInt(trimmed.slice(1, 3), 16),
            g: parseInt(trimmed.slice(3, 5), 16),
            b: parseInt(trimmed.slice(5, 7), 16),
            alpha: Math.round((parseInt(trimmed.slice(7, 9), 16) / 255) * 100) / 100
        };
    }
    const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/iu.exec(trimmed);
    if (!rgbMatch) return null;
    const alphaRaw = rgbMatch[4];
    const alpha = alphaRaw == null ? 1 : alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
    return {
        r: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1])))),
        g: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2])))),
        b: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3])))),
        alpha: Number.isFinite(alpha) ? Math.max(0, Math.min(1, Math.round(alpha * 100) / 100)) : 1
    };
}

function nearestHex(rgb, candidates) {
    let best = candidates[0], bestDist = Infinity;
    for (const candidate of candidates) {
        const cr = parseInt(candidate.slice(1, 3), 16);
        const cg = parseInt(candidate.slice(3, 5), 16);
        const cb = parseInt(candidate.slice(5, 7), 16);
        const dist = (rgb.r - cr) ** 2 * 2 + (rgb.g - cg) ** 2 * 4 + (rgb.b - cb) ** 2;
        if (dist < bestDist) { best = candidate; bestDist = dist; }
    }
    return best;
}

function stripUnsupportedInspectableNodes(root, palette, { allowImage = false } = {}) {
    const allowedTags = allowImage ? AUTONOMOUS_INSPECTABLE_TAGS : INSPECTABLE_TAGS;
    const removedIds = new Set();
    const toRemove = [];
    walkTree(root, el => {
        if (el === root) return;
        const tag = localName(el);
        if (!allowedTags.has(tag)) {
            const id = (el.getAttribute('id') || '').trim();
            if (id) removedIds.add(id);
            toRemove.push(el);
        }
    });
    let modified = toRemove.length > 0;
    for (const el of toRemove) {
        if (el.parentNode) el.parentNode.removeChild(el);
    }
    const fallbackBg = hex(palette?.bg) || 'none';
    const stripAttrs = allowImage ? ['filter', 'mask'] : ['filter', 'mask', 'clip-path'];
    const stripStyleRe = allowImage ? /^\s*(?:filter|mask)\s*:/iu : /^\s*(?:filter|mask|clip-path)\s*:/iu;
    walkTree(root, el => {
        for (const attr of stripAttrs) {
            if (el.hasAttribute(attr)) {
                el.removeAttribute(attr);
                modified = true;
            }
        }
        const style = el.getAttribute('style');
        if (style && stripStyleRe.test(style.replace(/;/gu, '\n'))) {
            const next = style.split(';').filter(part => !stripStyleRe.test(part)).join(';').trim();
            if (next) el.setAttribute('style', next);
            else el.removeAttribute('style');
            modified = true;
        }
        if (!removedIds.size) return;
        for (const attr of ['fill', 'stroke']) {
            const ref = /^url\(\s*#([^)\s'"]+)\s*\)$/iu.exec(String(el.getAttribute(attr) || '').trim())?.[1];
            if (ref && removedIds.has(ref)) {
                el.setAttribute(attr, attr === 'fill' ? fallbackBg : 'none');
                modified = true;
            }
        }
    });
    return modified;
}

function parseNum(value, fallback = NaN) {
    const n = Number.parseFloat(String(value ?? '').trim());
    return Number.isFinite(n) ? n : fallback;
}

function parseTranslateOffset(raw) {
    let tx = 0, ty = 0;
    if (!raw) return { tx, ty };
    for (const match of String(raw).matchAll(/([a-zA-Z]+)\s*\(([^)]*)\)/gu)) {
        const fn = match[1].toLowerCase();
        const nums = match[2].trim().split(/[\s,]+/u).map(Number).filter(Number.isFinite);
        if (fn === 'translate' && nums.length >= 1) {
            tx += nums[0];
            ty += nums[1] || 0;
        } else if (fn === 'matrix' && nums.length === 6) {
            tx += nums[4];
            ty += nums[5];
        }
    }
    return { tx, ty };
}

function accumulatedOffset(node) {
    let tx = 0, ty = 0;
    for (let current = node; current && current.nodeType === 1; current = current.parentNode) {
        const offset = parseTranslateOffset(current.getAttribute('transform'));
        tx += offset.tx;
        ty += offset.ty;
    }
    return { tx, ty };
}

function resolveTextAnchorPoint(node) {
    const host = localName(node) === 'tspan' && node.parentNode && localName(node.parentNode) === 'text' ? node.parentNode : node;
    const x = parseNum(node.getAttribute('x'), parseNum(host.getAttribute('x'), NaN));
    const y = parseNum(node.getAttribute('y'), parseNum(host.getAttribute('y'), NaN));
    const size = parseNum(node.getAttribute('font-size'), parseNum(host.getAttribute('font-size'), 24));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const anchor = String(host.getAttribute('text-anchor') || '').trim().toLowerCase();
    const offset = accumulatedOffset(host);
    const probeX = offset.tx + (anchor === 'middle' ? x : anchor === 'end' ? x - size * 0.5 : x + size * 0.5);
    return { x: probeX, y: offset.ty + y - size * 0.35 };
}

function shapeCoversPoint(shape, point) {
    const tag = localName(shape);
    const offset = accumulatedOffset(shape);
    if (tag === 'rect') {
        const x = offset.tx + parseNum(shape.getAttribute('x'), 0), y = offset.ty + parseNum(shape.getAttribute('y'), 0);
        const w = parseNum(shape.getAttribute('width'), 0), h = parseNum(shape.getAttribute('height'), 0);
        if (w < 16 || h < 16) return false;
        return !point || (point.x >= x - 4 && point.x <= x + w + 4 && point.y >= y - 4 && point.y <= y + h + 4);
    }
    if (tag === 'circle' || tag === 'ellipse') {
        const cx = offset.tx + parseNum(shape.getAttribute('cx'), NaN), cy = offset.ty + parseNum(shape.getAttribute('cy'), NaN);
        const rx = parseNum(shape.getAttribute(tag === 'circle' ? 'r' : 'rx'), 0);
        const ry = tag === 'circle' ? rx : parseNum(shape.getAttribute('ry'), 0);
        if (!Number.isFinite(cx) || !Number.isFinite(cy) || rx < 8 || ry < 8) return false;
        if (!point) return true;
        return ((point.x - cx) / rx) ** 2 + ((point.y - cy) / ry) ** 2 <= 1.25;
    }
    if (tag === 'polygon' || tag === 'path') {
        const rawCoords = tag === 'path' ? (shape.getAttribute('d') || '') : (shape.getAttribute('points') || '');
        const nums = [...rawCoords.matchAll(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)/gu)].map(m => Number(m[0]));
        if (nums.length < 6) return false;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i + 1 < nums.length; i += 2) {
            const px = offset.tx + nums[i], py = offset.ty + nums[i + 1];
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
        }
        if (maxX - minX < 16 || maxY - minY < 16) return false;
        return !point || (point.x >= minX - 4 && point.x <= maxX + 4 && point.y >= minY - 4 && point.y <= maxY + 4);
    }
    return false;
}

function collectGradientStops(root) {
    const map = new Map();
    walkTree(root, el => {
        const tag = localName(el);
        if (tag !== 'lineargradient' && tag !== 'radialgradient') return;
        const id = (el.getAttribute('id') || '').trim();
        if (!id) return;
        for (const child of childElements(el)) {
            if (localName(child) !== 'stop') continue;
            const stopHex = hex(child.getAttribute('stop-color'));
            if (stopHex) { map.set(id, stopHex); break; }
        }
    });
    return map;
}

function resolveShapeFillHex(shape, gradientStops) {
    let raw = (shape.getAttribute('fill') || '').trim();
    if (!raw) {
        const style = shape.getAttribute('style') || '';
        raw = /(?:^|;)\s*fill\s*:\s*([^;]+)/iu.exec(style)?.[1]?.trim() || '';
    }
    const direct = hex(raw);
    if (direct) return direct;
    const gradId = /^url\(\s*#([^)\s'"]+)\s*\)$/iu.exec(raw)?.[1];
    return gradId && gradientStops ? (gradientStops.get(gradId) || '') : '';
}

function findBackgroundInNode(node, point, gradientStops) {
    const tag = localName(node);
    if (tag === 'g') {
        const kids = childElements(node);
        for (let i = kids.length - 1; i >= 0; i--) {
            const found = findBackgroundInNode(kids[i], point, gradientStops);
            if (found) return found;
        }
        return '';
    }
    const fillHex = resolveShapeFillHex(node, gradientStops);
    if (!fillHex || parseNum(node.getAttribute('fill-opacity'), 1) < 0.7 || parseNum(node.getAttribute('opacity'), 1) < 0.7) return '';
    return shapeCoversPoint(node, point) ? fillHex : '';
}

function resolveLocalBackgroundHex(node, palette, gradientStops = null) {
    const fallbackBg = hex(palette?.bg) || '#FFFFFF';
    const point = resolveTextAnchorPoint(node);
    const host = localName(node) === 'tspan' && node.parentNode && localName(node.parentNode) === 'text' ? node.parentNode : node;
    let current = host;
    let parent = host.parentNode;
    while (parent && parent.nodeType === 1) {
        if (localName(parent) === 'g' || localName(parent) === 'svg') {
            const siblings = childElements(parent);
            const idx = siblings.indexOf(current);
            const limit = idx >= 0 ? idx : siblings.length;
            for (let i = limit - 1; i >= 0; i--) {
                const found = findBackgroundInNode(siblings[i], point, gradientStops);
                if (found) return found;
            }
        }
        current = parent;
        parent = parent.parentNode;
    }
    return fallbackBg;
}

function effectiveInheritedFill(node) {
    for (let current = node; current && current.nodeType === 1; current = current.parentNode) {
        const direct = (current.getAttribute('fill') || '').trim();
        if (direct && !/^(?:inherit|currentColor)$/iu.test(direct)) return direct;
        const style = current.getAttribute('style') || '';
        const match = /(?:^|;)\s*fill\s*:\s*([^;]+)/iu.exec(style);
        if (match && match[1].trim()) return match[1].trim();
    }
    return '#000000';
}

function quantizePaletteColors(root, palette) {
    if (!palette || typeof palette !== 'object') return;
    const candidates = [...new Set(Object.values(palette).map(hex).filter(Boolean))];
    if (!candidates.length) return;
    const allowed = new Set(candidates);
    const inkHex = hex(palette.text) || candidates[0];
    const paintAttrs = ['fill', 'stroke', 'stop-color', 'color'];
    const alphaAttr = { fill: 'fill-opacity', stroke: 'stroke-opacity', 'stop-color': 'stop-opacity' };

    let gradientStops = null;
    const pickReadableTextHex = (rawRgb, el) => {
        const localBg = resolveLocalBackgroundHex(el, palette, gradientStops);
        const readablePool = candidates.filter(c => contrast(localBg, c) >= 4.5);
        if (!readablePool.length) return inkHex;
        return rawRgb ? nearestHex(rawRgb, readablePool) : (readablePool.includes(inkHex) ? inkHex : readablePool[0]);
    };

    const mapPaintValue = (raw, el, attrName) => {
        const trimmed = String(raw || '').trim();
        if (!trimmed || /^(?:none|inherit|currentColor|transparent|url\(\s*#[\w.-]+\s*\))$/iu.test(trimmed)) return null;
        const tag = localName(el);
        const directHex = hex(trimmed);
        if ((tag === 'text' || tag === 'tspan') && attrName === 'fill') {
            const localBg = resolveLocalBackgroundHex(el, palette, gradientStops);
            if (directHex && allowed.has(directHex) && contrast(localBg, directHex) >= 4.5) {
                return { color: directHex, alpha: 1 };
            }
            const rgb = parseColorRgb(trimmed);
            return { color: pickReadableTextHex(rgb, el), alpha: 1 };
        }
        if (directHex && allowed.has(directHex)) return { color: directHex, alpha: 1 };
        const rgb = parseColorRgb(trimmed);
        if (!rgb) return { color: hex(palette.surface) || hex(palette.bg) || inkHex, alpha: 1 };
        return { color: nearestHex(rgb, candidates), alpha: rgb.alpha };
    };

    // 先量化图形与容器的配色，确保后续核验文字局部背景时拿到的是锁定色板 HEX。
    walkTree(root, el => {
        const tag = localName(el);
        if (tag === 'text' || tag === 'tspan') return;
        for (const attr of paintAttrs) {
            const raw = el.getAttribute(attr);
            if (!raw) continue;
            const mapped = mapPaintValue(raw, el, attr);
            if (!mapped) continue;
            if (mapped.color !== raw) el.setAttribute(attr, mapped.color);
            if (mapped.alpha < 1 && alphaAttr[attr] && el.getAttribute(alphaAttr[attr]) == null) {
                el.setAttribute(alphaAttr[attr], String(mapped.alpha));
            }
        }
        const style = el.getAttribute('style');
        if (!style) return;
        const parts = style.split(';').map(item => item.trim()).filter(Boolean);
        let changed = false;
        const nextParts = parts.map(part => {
            const colon = part.indexOf(':');
            if (colon < 0) return part;
            const prop = part.slice(0, colon).trim().toLowerCase();
            const val = part.slice(colon + 1).trim();
            if (!paintAttrs.includes(prop)) return part;
            const mapped = mapPaintValue(val, el, prop);
            if (!mapped || mapped.color === val) return part;
            changed = true;
            return `${prop}:${mapped.color}`;
        });
        if (changed) el.setAttribute('style', nextParts.join(';'));
    });

    // 量化完图形与渐变色标后建立渐变首色映射，供文字局部背景检测使用。
    gradientStops = collectGradientStops(root);

    // 再量化文字与 tspan，确保所有文字色均在锁定色板内且与局部背景对比度不低于 4.5。
    walkTree(root, el => {
        const tag = localName(el);
        if (tag !== 'text' && tag !== 'tspan') return;
        for (const attr of paintAttrs) {
            const raw = el.getAttribute(attr);
            if (!raw) continue;
            const mapped = mapPaintValue(raw, el, attr);
            if (!mapped) continue;
            if (mapped.color !== raw) el.setAttribute(attr, mapped.color);
        }
        const style = el.getAttribute('style');
        if (style) {
            const parts = style.split(';').map(item => item.trim()).filter(Boolean);
            let changed = false;
            const nextParts = parts.map(part => {
                const colon = part.indexOf(':');
                if (colon < 0) return part;
                const prop = part.slice(0, colon).trim().toLowerCase();
                const val = part.slice(colon + 1).trim();
                if (!paintAttrs.includes(prop)) return part;
                const mapped = mapPaintValue(val, el, prop);
                if (!mapped || mapped.color === val) return part;
                changed = true;
                return `${prop}:${mapped.color}`;
            });
            if (changed) el.setAttribute('style', nextParts.join(';'));
        }
        if (tag === 'text' && !el.getAttribute('fill') && !/(?:^|;)\s*fill\s*:/iu.test(el.getAttribute('style') || '')) {
            const inherited = effectiveInheritedFill(el);
            const inheritedHex = hex(inherited);
            const localBg = resolveLocalBackgroundHex(el, palette, gradientStops);
            if (!inheritedHex || !allowed.has(inheritedHex) || contrast(localBg, inheritedHex) < 4.5) {
                el.setAttribute('fill', pickReadableTextHex(parseColorRgb(inherited), el));
            }
        }
        // 文字或 tspan 若设置了偏低透明度，渲染后易低于 4.5:1 对比度；收口至不透明确保清晰可读。
        for (const opAttr of ['opacity', 'fill-opacity']) {
            const opVal = parseNum(el.getAttribute(opAttr), NaN);
            if (Number.isFinite(opVal) && opVal > 0 && opVal < 0.92) el.setAttribute(opAttr, '1');
        }
    });
}

function readNodeFontSize(node) {
    const direct = parseNum(node.getAttribute('font-size'), NaN);
    if (Number.isFinite(direct)) return direct;
    const style = node.getAttribute('style') || '';
    const match = /(?:^|;)\s*font-size\s*:\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))/iu.exec(style);
    return match ? parseNum(match[1], NaN) : NaN;
}

function clearInlineFontSize(node) {
    const style = node.getAttribute('style');
    if (!style || !/\bfont-size\s*:/iu.test(style)) return;
    const next = style.split(';').filter(part => !/^\s*font-size\s*:/iu.test(part)).join(';').trim();
    if (next) node.setAttribute('style', next);
    else node.removeAttribute('style');
}

function effectiveAncestorScale(node) {
    let scale = 1;
    for (let current = node; current && current.nodeType === 1; current = current.parentNode) {
        for (const [, type, values] of (current.getAttribute('transform') || '').matchAll(/(scale|matrix)\s*\(([^)]+)\)/gu)) {
            const nums = values.trim().split(/[\s,]+/u).map(Number);
            if (type === 'scale' && Number.isFinite(nums[0])) scale *= Math.min(Math.abs(nums[0]), Math.abs(nums[1] ?? nums[0]));
            else if (type === 'matrix' && nums.length === 6 && nums.every(Number.isFinite)) {
                const denom = Math.hypot(nums[0], nums[1], nums[2], nums[3]) || 1;
                scale *= nums[1] === 0 && nums[2] === 0 ? Math.min(Math.abs(nums[0]), Math.abs(nums[3])) : Math.abs(nums[0] * nums[3] - nums[1] * nums[2]) / denom;
            }
        }
    }
    return Number.isFinite(scale) && scale > 0.05 ? scale : 1;
}

function enforceMinimumTypography(root, { contract = null, minBodyPx = 0, totalPages = 0, declaredSizes = [] } = {}) {
    if (!minBodyPx || minBodyPx <= 0) return;
    const pickFloor = target => declaredSizes.find(size => size >= target) || Math.ceil(target);
    const bodyFloor = pickFloor(minBodyPx);
    const titleFloor = pickFloor(Math.max(minBodyPx, 28));
    const titleKey = contract?.title ? compact(contract.title) : '';

    const collectText = node => {
        let out = '';
        for (let c = node?.firstChild; c; c = c.nextSibling) {
            if (c.nodeType === 3 || c.nodeType === 4) out += c.nodeValue || '';
            else if (c.nodeType === 1) out += collectText(c);
        }
        return out;
    };

    for (const textEl of Array.from(root.getElementsByTagName('text'))) {
        const rawText = collectText(textEl).trim();
        if (!rawText) continue;
        if (isStructuralSlideToken(rawText, { page: contract?.page || 0, totalPages })) continue;
        const isTitle = Boolean(titleKey) && compact(rawText) === titleKey;
        const scale = effectiveAncestorScale(textEl);
        const floor = pickFloor((isTitle ? titleFloor : bodyFloor) / scale);
        const current = readNodeFontSize(textEl);
        let lifted = false;
        if (!Number.isFinite(current) || current < floor) {
            clearInlineFontSize(textEl);
            textEl.setAttribute('font-size', String(floor));
            lifted = true;
        }
        const effectiveBase = Math.max(Number.isFinite(current) ? current : 0, floor);
        for (const tspan of Array.from(textEl.getElementsByTagName('tspan'))) {
            const sub = readNodeFontSize(tspan);
            if (Number.isFinite(sub) && sub < floor) {
                clearInlineFontSize(tspan);
                tspan.setAttribute('font-size', String(floor));
                lifted = true;
            }
            if (lifted && tspan.hasAttribute('dy')) {
                const dy = parseNum(tspan.getAttribute('dy'), 0);
                const minDy = Math.ceil(effectiveBase * 1.28);
                if (Number.isFinite(dy) && dy > 0 && dy < minDy) {
                    tspan.setAttribute('dy', String(minDy));
                }
            }
        }
    }
}

function unwrapMultiCardWrappers(root) {
    const inheritable = ['fill', 'stroke', 'font-size', 'font-weight', 'font-family', 'text-anchor', 'opacity'];
    const doc = root.ownerDocument;
    for (const group of childElements(root)) {
        if (localName(group) !== 'g') continue;
        const role = (group.getAttribute('data-pptx-role') || '').trim().toLowerCase();
        if (role === 'decoration' || role === 'background') continue;
        const children = childElements(group);
        if (children.length < 2) continue;
        // 含直接文字子节点说明自身是单个复合卡片，不解包；若仅含多个子卡片 <g> 与纯图形连接线/分隔线，则解包并将装饰单独成组。
        if (children.some(c => localName(c) === 'text' || (localName(c) !== 'g' && !VISUAL_PRIMITIVE_TAGS.has(localName(c))))) continue;
        const childGroups = children.filter(c => localName(c) === 'g');
        const textGroups = childGroups.filter(c => c.getElementsByTagName('text').length > 0);
        if (textGroups.length < 2) continue;
        const strayPrimitives = children.filter(c => localName(c) !== 'g');

        const parentTf = (group.getAttribute('transform') || '').trim();
        if (strayPrimitives.length) {
            const decorGroup = doc.createElementNS(SVG_NS, 'g');
            decorGroup.setAttribute('data-pptx-role', 'decoration');
            if (parentTf) decorGroup.setAttribute('transform', parentTf);
            for (const prim of strayPrimitives) decorGroup.appendChild(prim);
            root.insertBefore(decorGroup, group);
        }
        for (const child of childGroups) {
            if (parentTf) {
                const ownTf = (child.getAttribute('transform') || '').trim();
                child.setAttribute('transform', ownTf ? `${parentTf} ${ownTf}` : parentTf);
            }
            for (const attr of inheritable) {
                if (group.hasAttribute(attr) && !child.hasAttribute(attr)) {
                    child.setAttribute(attr, group.getAttribute(attr));
                }
            }
            root.insertBefore(child, group);
        }
        root.removeChild(group);
    }
}

function estimateWidth(text, fontSize, tracking = 0, bold = false) {
    const characters = Array.from(String(text || ''));
    let units = 0;
    for (const ch of characters) {
        const code = ch.codePointAt(0) || 0;
        if (/\s/u.test(ch)) units += 0.32;
        else if (code <= 0x7f) units += /[A-Z0-9@%&WM]/u.test(ch) ? 0.68 : 0.56;
        else if (code <= 0x036f) units += 0.62;
        else units += 1.06;
    }
    const weightFactor = bold ? 1.07 : 1;
    const raw = units * fontSize * weightFactor + Math.max(0, characters.length - 1) * Math.max(0, tracking);
    return raw + Math.max(fontSize * 0.36, raw * 0.06);
}

function splitTextLines(raw, maxPixelWidth, fontSize, tracking = 0, bold = false) {
    const safeWidth = Math.max(fontSize * 3, maxPixelWidth * 0.92);
    if (estimateWidth(raw, fontSize, tracking, bold) <= maxPixelWidth) return [raw];
    const tokens = raw.match(/\d+(?:[.,]\d+)*(?:万元|亿元|千元|元|%|GB|TB|MB|ms|s|Hz)?|[A-Za-z0-9_./+-]+|./gu) || [];
    const lines = [];
    let current = '';
    for (const token of tokens) {
        if (current && estimateWidth(current + token, fontSize, tracking, bold) > safeWidth) {
            lines.push(current);
            current = token;
        } else {
            current += token;
        }
    }
    if (current) lines.push(current);
    return lines.length ? lines : [raw];
}

function textProperty(node, name) {
    const inline = (node.getAttribute('style') || '').split(';').findLast(part => part.split(':', 1)[0].trim() === name);
    return inline?.slice(inline.indexOf(':') + 1).trim() || node.getAttribute(name);
}

function textTracking(node, size, inherited = 0) {
    const raw = textProperty(node, 'letter-spacing');
    if (raw == null) return inherited;
    const amount = parseNum(raw, 0);
    if (/em$/iu.test(raw)) return amount * size;
    return /pt$/iu.test(raw) ? amount * 4 / 3 : amount;
}

function rewrapMultiTspanTextToWidth(textEl, containerRight, parentTx, baseFontSize, options = {}) {
    const direct = childElements(textEl);
    if (!direct.length || direct.some(node => localName(node) !== 'tspan')) return false;
    // 仅处理每行独立定位（或首行续行）的扁平 tspan，保留嵌套内联样式不破坏。
    if (direct.some(node => childElements(node).length > 0)) return false;
    const baseX = parseNum(textEl.getAttribute('x'), 80);
    const anchor = String(options.anchor || textEl.getAttribute('text-anchor') || 'start').trim().toLowerCase();
    const containerLeft = Number.isFinite(options.containerLeft) ? options.containerLeft : 24;
    let changed = false;
    const doc = textEl.ownerDocument;
    const copyAttrs = ['fill', 'font-size', 'font-weight', 'font-style', 'fill-opacity', 'letter-spacing', 'text-anchor', 'style'];

    const childList = Array.from(textEl.childNodes || []);
    const firstSpanPos = childList.indexOf(direct[0]);
    const hasLeadingText = childList.slice(0, firstSpanPos).some(node => (node.nodeType === 3 || node.nodeType === 4) && Boolean(String(node.nodeValue || '').trim()));
    const isBoldAttr = raw => {
        const v = String(raw || '').trim().toLowerCase();
        return v === 'bold' || v === 'bolder' || (Number.isFinite(Number(v)) && Number(v) >= 600);
    };
    const baseBold = options.bold != null ? Boolean(options.bold) : isBoldAttr(textProperty(textEl, 'font-weight'));

    let extraYShift = 0;
    let currentX = baseX;
    for (let spanIndex = 0; spanIndex < direct.length; spanIndex++) {
        const span = direct[spanIndex];
        if (extraYShift > 0 && span.hasAttribute('y')) {
            const oldY = parseNum(span.getAttribute('y'), NaN);
            if (Number.isFinite(oldY)) span.setAttribute('y', String(Math.round((oldY + extraYShift) * 100) / 100));
        }
        const ownText = String(span.textContent || '');
        const hasPos = ['x', 'y', 'dy'].some(name => span.hasAttribute(name));
        const isFirstStandaloneLine = spanIndex === 0 && !hasLeadingText && (direct.length === 1 || ['x', 'y', 'dy'].some(name => direct[1].hasAttribute(name)));
        currentX = parseNum(span.getAttribute('x'), currentX) + parseNum(span.getAttribute('dx'), 0);
        if (!ownText.trim() || (!hasPos && !isFirstStandaloneLine)) continue;
        const spanX = currentX;
        const absX = parentTx + spanX;
        const spanAnchor = textProperty(span, 'text-anchor') || anchor;
        const maxWidth = spanAnchor === 'middle'
            ? Math.min(absX - containerLeft, containerRight - absX) * 2
            : spanAnchor === 'end'
                ? absX - containerLeft
                : containerRight - absX;
        const size = parseNum(textProperty(span, 'font-size'), baseFontSize || 24);
        const tracking = textTracking(span, size, options.tracking);
        const spanWeight = textProperty(span, 'font-weight');
        const bold = spanWeight != null && String(spanWeight).trim() !== '' ? isBoldAttr(spanWeight) : baseBold;
        if (maxWidth < size * 3 || estimateWidth(ownText, size, tracking, bold) <= maxWidth + 2) continue;
        const lines = splitTextLines(ownText, maxWidth, size, tracking, bold);
        if (lines.length <= 1) continue;
        const lineStep = Math.ceil(size * 1.28);
        const origDy = span.getAttribute('dy');
        const origY = span.getAttribute('y');
        lines.forEach((line, idx) => {
            const nextSpan = doc.createElementNS(SVG_NS, 'tspan');
            nextSpan.setAttribute('x', String(spanX));
            if (idx === 0 && origY != null) nextSpan.setAttribute('y', origY);
            nextSpan.setAttribute('dy', idx === 0 ? (origDy ?? '0') : String(lineStep));
            for (const attr of copyAttrs) {
                if (span.hasAttribute(attr)) nextSpan.setAttribute(attr, span.getAttribute(attr));
            }
            nextSpan.appendChild(doc.createTextNode(line));
            textEl.insertBefore(nextSpan, span);
        });
        extraYShift += (lines.length - 1) * lineStep;
        textEl.removeChild(span);
        changed = true;
    }
    return changed;
}

function extendCardRectForText(group, textBox, bounds) {
    if (!textBox || !bounds) return;
    const desiredBottom = Math.min(bounds.bottom, textBox.maxY + 14);
    for (const child of childElements(group)) {
        if (localName(child) !== 'rect') continue;
        const y = parseNum(child.getAttribute('y'), NaN);
        const h = parseNum(child.getAttribute('height'), NaN);
        const w = parseNum(child.getAttribute('width'), NaN);
        if (!Number.isFinite(y) || !Number.isFinite(h) || !Number.isFinite(w)) continue;
        // 仅顺延主体卡片底框（宽>=120、高>=60），按根坐标系换算以兼容带 transform 的父级 <g>。
        if (w < 120 || h < 60) continue;
        const ty = accumulatedOffset(child).ty;
        const rootY = ty + y;
        const curBottom = rootY + h;
        if (rootY <= textBox.minY + 12 && curBottom < desiredBottom && curBottom >= textBox.minY + 24) {
            child.setAttribute('height', String(Math.ceil(desiredBottom - rootY)));
        }
    }
}

function assertPageCompositionIntent(svg, pageData, totalPages) {
    if (!pageData || !Array.isArray(pageData.points) || pageData.points.length < 2) return;
    const family = compositionFor(pageData, totalPages);
    if (family !== 'comparison' && family !== 'process') return;
    let doc;
    try { doc = parseSvg(svg); } catch (_) { return; }
    const root = doc?.documentElement;
    if (!root) return;
    const pointKeys = pageData.points.map(p => compact(p)).filter(Boolean);
    const modules = [];
    for (const child of childElements(root)) {
        if (localName(child) !== 'g') continue;
        const role = (child.getAttribute('data-pptx-role') || '').trim().toLowerCase();
        if (role === 'decoration' || role === 'background' || role === 'page-number') continue;
        const textContent = compact(child.textContent || '');
        if (!pointKeys.some(key => textContent.includes(key))) continue;
        const parts = String(child.getAttribute('data-pptx-bounds') || '').trim().split(/[\s,]+/u).map(Number);
        if (parts.length !== 4 || parts.some(n => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) continue;
        modules.push({ x: parts[0] / 1280, y: parts[1] / 720, w: parts[2] / 1280, h: parts[3] / 720 });
    }
    if (family === 'comparison') {
        const leftRight = modules.some(a => modules.some(b => b.x - (a.x + a.w) >= -0.025
            && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0.02));
        if (!leftRight) {
            throw runtime.error('对比页缺少在同一视区并列的比较对象，请将左右两栏卡片作为独立的顶层 <g> 并列排布。', 'PPT_MASTER_OUTLINE_PAGE_COMPOSITION', 422);
        }
    } else if (family === 'process' && modules.length < 2) {
        throw runtime.error('流程页缺少分开的步骤对象，请将每个步骤卡片作为独立的顶层 <g> 依次排布。', 'PPT_MASTER_OUTLINE_PAGE_COMPOSITION', 422);
    }
}

module.exports = {
    stripUnsupportedInspectableNodes,
    quantizePaletteColors,
    enforceMinimumTypography,
    unwrapMultiCardWrappers,
    estimateWidth,
    splitTextLines,
    textProperty,
    textTracking,
    rewrapMultiTspanTextToWidth,
    extendCardRectForText,
    assertPageCompositionIntent
};
