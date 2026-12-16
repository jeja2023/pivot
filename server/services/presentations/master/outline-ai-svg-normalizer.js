'use strict';

const runtime = require('./runtime');
const { parse: parseXml, serialize: serializeXml } = require('../presentation-pptx-xml');
const { compact } = require('./citation-repair');
const { joinPageTextLines } = require('./authoring-pages');
const { DECLARED_TYPOGRAPHY } = require('./outline-layout');
const { hex } = require('./outline-visual-contract');
const {
    stripUnsupportedInspectableNodes,
    quantizePaletteColors,
    enforceMinimumTypography,
    unwrapMultiCardWrappers,
    estimateWidth, splitTextLines, textProperty, textTracking,
    rewrapMultiTspanTextToWidth,
    extendCardRectForText
} = require('./outline-ai-svg-readability-normalizer');
const { resolvedBold, fitModuleTextToBounds, shiftVerticalCascade } = require('./outline-ai-svg-bounds-fit');

const SVG_NS = 'http://www.w3.org/2000/svg';
const CANVAS_W = 1280;
const CANVAS_H = 720;
const DECLARED_SIZES = Object.values(DECLARED_TYPOGRAPHY).sort((a, b) => a - b);

const CANONICAL_PAGE_ROLES = new Set(['cover', 'toc', 'section', 'content', 'ending']);
const PAGE_ROLE_ALIASES = {
    closing: 'ending', summary: 'ending', conclusion: 'ending', outro: 'ending', thankyou: 'ending',
    agenda: 'toc', contents: 'toc', directory: 'toc',
    divider: 'section', chapter: 'section', transition: 'section',
    hero: 'cover', title: 'cover', opening: 'cover'
};

const STRUCTURAL_ROLES = new Set([
    'background', 'chrome', 'decoration', 'footer', 'header', 'logo', 'page-number', 'watermark'
]);
const STRUCTURAL_ROLE_ALIASES = {
    bg: 'background',
    decorative: 'decoration', ornament: 'decoration', illustration: 'decoration', visual: 'decoration',
    pagenumber: 'page-number', 'slide-number': 'page-number'
};

const NON_VISUAL_TAGS = new Set([
    'defs', 'desc', 'metadata', 'style', 'title', 'clippath',
    'lineargradient', 'radialgradient', 'filter', 'pattern', 'symbol', 'marker', 'mask'
]);
const DEFINITION_TAGS = new Set(['lineargradient', 'radialgradient', 'filter', 'clippath', 'pattern', 'marker', 'symbol']);
const FORBIDDEN_TAGS = new Set(['script', 'foreignobject', 'iframe', 'style', 'textpath']);
const ROOT_PAINT_ATTRS = [
    'clip-path', 'color', 'fill', 'fill-opacity', 'fill-rule', 'marker-end', 'marker-mid', 'marker-start',
    'mask', 'opacity', 'paint-order', 'filter', 'stroke', 'stroke-dasharray', 'stroke-linecap',
    'stroke-linejoin', 'stroke-opacity', 'stroke-width'
];
const FLAT_FORBIDDEN_ATTRS = [
    'data-pptx-master', 'data-pptx-master-name', 'data-pptx-layout', 'data-pptx-layout-name',
    'data-pptx-show-master-shapes', 'data-pptx-show-inherited-shapes', 'data-pptx-layer',
    'data-pptx-layout-kind', 'data-pptx-placeholder', 'data-pptx-binding', 'data-pptx-carrier', 'data-pptx-idx'
];
const SUPPORTED_STYLE_PROPS = new Set([
    'cx', 'cy', 'display', 'fill', 'fill-opacity', 'filter', 'flood-color', 'flood-opacity',
    'font-family', 'font-size', 'font-style', 'font-weight', 'height', 'letter-spacing',
    'opacity', 'r', 'rx', 'ry', 'shape-rendering', 'stop-color', 'stop-opacity', 'stroke',
    'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'stroke-opacity', 'stroke-width',
    'text-anchor', 'text-decoration', 'vector-effect', 'visibility', 'width', 'x', 'y'
]);
const HTML_ENTITIES = {
    nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
    mdash: '—', ndash: '–', minus: '−', bull: '•', middot: '·', hellip: '…',
    rarr: '→', larr: '←', uarr: '↑', darr: '↓', harr: '↔',
    times: '×', divide: '÷', plusmn: '±', le: '≤', ge: '≥', ne: '≠', approx: '≈',
    copy: '©', reg: '®', trade: '™', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
    laquo: '«', raquo: '»'
};

function canonicalPageRole(raw, fallback = 'content') {
    const token = String(raw || '').trim().toLowerCase();
    if (CANONICAL_PAGE_ROLES.has(token)) return token;
    if (Object.hasOwn(PAGE_ROLE_ALIASES, token)) return PAGE_ROLE_ALIASES[token];
    const fb = String(fallback || 'content').trim().toLowerCase();
    return CANONICAL_PAGE_ROLES.has(fb) ? fb : (Object.hasOwn(PAGE_ROLE_ALIASES, fb) ? PAGE_ROLE_ALIASES[fb] : 'content');
}

function snapFontSize(raw, declaredSizes = DECLARED_SIZES) {
    const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(px|pt)?$/iu.exec(String(raw || '').trim());
    if (!match) return null;
    const rawNum = Number(match[1]);
    if (!Number.isFinite(rawNum) || rawNum <= 0) return null;
    const value = match[2] && match[2].toLowerCase() === 'pt' ? (rawNum * 4) / 3 : rawNum;
    let best = declaredSizes[0] || 20;
    let bestDist = Math.abs(value - best);
    for (const candidate of declaredSizes) {
        const dist = Math.abs(value - candidate);
        if (dist < bestDist || (dist === bestDist && candidate > best)) {
            best = candidate;
            bestDist = dist;
        }
    }
    return String(best);
}

function sanitizeSvgSourceText(raw) {
    const cleaned = String(raw || '').replace(/^```(?:svg|xml|json)?\s*/iu, '').replace(/\s*```$/iu, '').trim();
    if (/<!DOCTYPE|<!ENTITY/iu.test(cleaned)) {
        throw runtime.error('模型返回的 SVG 包含受限的外部声明。', 'PPT_MASTER_OUTLINE_AI_SVG_FORBIDDEN', 422);
    }
    const match = /<svg\b[\s\S]*?<\/svg>/iu.exec(cleaned);
    if (!match) throw runtime.error('模型未返回有效的单页 SVG。', 'PPT_MASTER_OUTLINE_AI_SVG_INVALID', 422);
    let svg = match[0];
    svg = svg.replace(/&(?:amp;)?([a-zA-Z]{2,12});/gu, (full, name) => {
        const lower = name.toLowerCase();
        if (['amp', 'lt', 'gt', 'quot', 'apos'].includes(lower)) return full.startsWith('&amp;') ? full : `&${lower};`;
        return Object.hasOwn(HTML_ENTITIES, lower) ? HTML_ENTITIES[lower] : full;
    });
    svg = svg.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/gu, '&amp;');
    return svg;
}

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

function walkElements(root, visitor) {
    visitor(root);
    for (const child of elementChildren(root)) walkElements(child, visitor);
}

function isHiddenNode(node) {
    const display = (node.getAttribute('display') || '').trim().toLowerCase();
    const visibility = (node.getAttribute('visibility') || '').trim().toLowerCase();
    const opacity = (node.getAttribute('opacity') || '').trim();
    const style = node.getAttribute('style') || '';
    if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return true;
    if (opacity && Number(opacity) === 0) return true;
    return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?)\s*(?:;|$)/iu.test(style);
}

function parseNumber(value, fallback = null) {
    if (value == null || value === '') return fallback;
    const match = /^[\s,]*([+-]?(?:\d+(?:\.\d*)?|\.\d+))/u.exec(String(value));
    if (!match) return fallback;
    const num = Number(match[1]);
    return Number.isFinite(num) ? num : fallback;
}

function formatCoord(value) {
    const rounded = Math.round(Number(value) * 100) / 100;
    return Object.is(rounded, -0) ? '0' : String(rounded);
}

function parseTransformOffset(raw) {
    let tx = 0, ty = 0, sx = 1, sy = 1;
    if (!raw) return { tx, ty, sx, sy };
    const regex = /([a-zA-Z]+)\s*\(([^)]*)\)/gu;
    let match;
    while ((match = regex.exec(String(raw))) !== null) {
        const fn = match[1].toLowerCase();
        const nums = match[2].trim().split(/[\s,]+/u).map(Number).filter(Number.isFinite);
        if (fn === 'translate' && nums.length >= 1) {
            tx += nums[0] * sx;
            ty += (nums[1] || 0) * sy;
        } else if (fn === 'scale' && nums.length >= 1) {
            const nx = nums[0], ny = nums.length >= 2 ? nums[1] : nums[0];
            sx *= nx;
            sy *= ny;
        } else if (fn === 'matrix' && nums.length === 6) {
            tx += nums[4] * sx;
            ty += nums[5] * sy;
            sx *= nums[0];
            sy *= nums[3];
        }
    }
    return { tx, ty, sx: sx || 1, sy: sy || 1 };
}

function combineTransform(parentTf, localRaw) {
    const local = parseTransformOffset(localRaw);
    return {
        tx: parentTf.tx + local.tx * parentTf.sx,
        ty: parentTf.ty + local.ty * parentTf.sy,
        sx: parentTf.sx * local.sx,
        sy: parentTf.sy * local.sy
    };
}

function collectNodeText(node) {
    let out = '';
    for (let child = node?.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3 || child.nodeType === 4) out += child.nodeValue || '';
        else if (child.nodeType === 1) out += collectNodeText(child);
    }
    return out;
}

function sanitizeInlineStyle(styleRaw, isContainer, declaredSizes) {
    if (!styleRaw) return { cleaned: '', promoted: {} };
    const kept = [];
    const promoted = {};
    for (const part of String(styleRaw).split(';')) {
        const trimmed = part.trim();
        if (!trimmed || !trimmed.includes(':')) continue;
        const colon = trimmed.indexOf(':');
        const prop = trimmed.slice(0, colon).trim().toLowerCase();
        let val = trimmed.slice(colon + 1).trim().replace(/\s*!important\s*$/iu, '').trim();
        if (!prop || !val) continue;
        if (/@import|@font-face|url\s*\(\s*['"]?(?:https?:|javascript:|data:text)/iu.test(val)) {
            throw runtime.error('模型返回的 SVG 包含受限的外部样式引用。', 'PPT_MASTER_OUTLINE_AI_SVG_FORBIDDEN', 422);
        }
        if (!SUPPORTED_STYLE_PROPS.has(prop)) continue;
        if (prop === 'font-size') {
            const snapped = snapFontSize(val, declaredSizes);
            if (!snapped) continue;
            val = snapped;
        }
        if (isContainer) promoted[prop] = val;
        else kept.push(`${prop}:${val}`);
    }
    return { cleaned: kept.join(';'), promoted };
}

function normalizeNestedTspans(textEl) {
    for (const direct of elementChildren(textEl)) {
        if (localTag(direct).toLowerCase() !== 'tspan') continue;
        const subTspans = elementChildren(direct).filter(c => localTag(c).toLowerCase() === 'tspan');
        if (!subTspans.length) continue;
        const directOwnText = Array.from(direct.childNodes || [])
            .filter(n => n.nodeType === 3 || n.nodeType === 4)
            .map(n => n.nodeValue || '')
            .join('')
            .trim();
        const allSubPositional = !directOwnText && subTspans.every(sub => sub.getAttribute('x') != null || sub.getAttribute('y') != null || parseNumber(sub.getAttribute('dy'), 0) !== 0);
        if (allSubPositional) {
            for (const sub of subTspans) {
                for (const attr of ['fill', 'font-size', 'font-weight', 'font-style', 'fill-opacity', 'letter-spacing']) {
                    if (direct.getAttribute(attr) != null && sub.getAttribute(attr) == null) {
                        sub.setAttribute(attr, direct.getAttribute(attr));
                    }
                }
                textEl.insertBefore(sub, direct);
            }
            textEl.removeChild(direct);
            continue;
        }
        walkElements(direct, desc => {
            if (desc === direct || localTag(desc).toLowerCase() !== 'tspan') return;
            desc.removeAttribute('x');
            desc.removeAttribute('y');
            if (parseNumber(desc.getAttribute('dy'), 0) !== 0) desc.removeAttribute('dy');
        });
    }
}

function healSplitPointSeparators(root, contract) {
    if (!contract) return;
    const expectedList = [contract.title, ...(contract.values || []).map(item => item.text)].filter(Boolean);
    if (!expectedList.length) return;
    const allTexts = [];
    walkElements(root, node => {
        if (localTag(node).toLowerCase() === 'text' && !isHiddenNode(node)) allTexts.push(compact(collectNodeText(node)));
    });
    const missing = expectedList.filter(target => {
        const key = compact(target);
        return key && !allTexts.some(fragment => fragment.includes(key));
    });
    if (!missing.length) return;
    const separators = ['：', ':', '—', '–', '-', '、', '，', '；'];
    walkElements(root, group => {
        if (localTag(group).toLowerCase() !== 'g' || isHiddenNode(group)) return;
        // 忽略卡片标题与正文之间的分隔线/底框等纯图形兄弟节点，仅按文档顺序配对可见 <text>。
        const texts = elementChildren(group).filter(node => localTag(node).toLowerCase() === 'text' && !isHiddenNode(node));
        if (texts.length < 2) return;
        for (let i = 0; i < texts.length - 1; i++) {
            const firstText = collectNodeText(texts[i]);
            const secondText = collectNodeText(texts[i + 1]);
            const c1 = compact(firstText), c2 = compact(secondText);
            if (!c1 || !c2) continue;
            for (const target of missing) {
                const targetCompact = compact(target);
                const matchedSep = separators.find(sep => c1 + compact(sep) + c2 === targetCompact);
                if (matchedSep && !firstText.trimEnd().endsWith(matchedSep)) {
                    const lastChild = texts[i].lastChild;
                    if (lastChild && lastChild.nodeType === 3) {
                        lastChild.nodeValue = lastChild.nodeValue.replace(/\s*$/u, '') + matchedSep;
                    } else {
                        texts[i].appendChild(root.ownerDocument.createTextNode(matchedSep));
                    }
                    break;
                }
            }
        }
    });
}

function fixDegenerateGradients(root, fallbackColor = '#38BDF8') {
    const doc = root.ownerDocument;
    let defs = elementChildren(root).find(el => localTag(el).toLowerCase() === 'defs') || null;
    const gradStops = new Map();
    const strayDefs = [];
    walkElements(root, el => {
        const tag = localTag(el).toLowerCase();
        if (DEFINITION_TAGS.has(tag) && el.parentNode && localTag(el.parentNode).toLowerCase() !== 'defs') {
            strayDefs.push(el);
        }
        if (tag === 'lineargradient' || tag === 'radialgradient') {
            const id = (el.getAttribute('id') || '').trim();
            if (!id) return;
            const stops = elementChildren(el).filter(c => localTag(c).toLowerCase() === 'stop');
            for (const stop of stops) {
                const color = (stop.getAttribute('stop-color') || '').trim();
                if (/^#[0-9a-fA-F]{3,8}$/u.test(color)) { gradStops.set(id, color); break; }
            }
            if (!gradStops.has(id)) gradStops.set(id, fallbackColor);
        }
    });
    if (strayDefs.length) {
        if (!defs) {
            defs = doc.createElementNS(SVG_NS, 'defs');
            root.insertBefore(defs, root.firstChild);
        }
        for (const item of strayDefs) defs.appendChild(item);
    }
    if (!gradStops.size) return;

    const urlId = val => /^url\(\s*#([^)\s'"]+)\s*\)$/iu.exec(String(val || '').trim())?.[1] || '';
    walkElements(root, el => {
        const tag = localTag(el).toLowerCase();
        let degenerate = false;
        if (tag === 'line') {
            const x1 = parseNumber(el.getAttribute('x1'), 0), y1 = parseNumber(el.getAttribute('y1'), 0);
            const x2 = parseNumber(el.getAttribute('x2'), 0), y2 = parseNumber(el.getAttribute('y2'), 0);
            degenerate = Math.abs(x1 - x2) < 0.5 || Math.abs(y1 - y2) < 0.5;
        } else if (tag === 'rect') {
            const w = parseNumber(el.getAttribute('width'), 0), h = parseNumber(el.getAttribute('height'), 0);
            degenerate = w <= 0.5 || h <= 0.5;
        } else if (tag === 'path') {
            const d = (el.getAttribute('d') || '').trim();
            if (/^M\s*[+-]?\d+(?:\.\d+)?[\s,]+[+-]?\d+(?:\.\d+)?\s*[HV]\s*[+-]?\d+(?:\.\d+)?\s*$/iu.test(d)) {
                degenerate = true;
            } else {
                const coords = [...d.matchAll(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)/gu)].map(m => Number(m[0]));
                if (coords.length >= 4) {
                    const xs = coords.filter((_, idx) => idx % 2 === 0);
                    const ys = coords.filter((_, idx) => idx % 2 === 1);
                    if (xs.length && ys.length && (Math.max(...xs) - Math.min(...xs) < 0.5 || Math.max(...ys) - Math.min(...ys) < 0.5)) {
                        degenerate = true;
                    }
                }
            }
        }
        if (!degenerate) return;
        for (const attr of ['stroke', 'fill']) {
            const ref = urlId(el.getAttribute(attr));
            if (ref && gradStops.has(ref)) el.setAttribute(attr, gradStops.get(ref));
        }
    });
}

function measureTextElement(textEl, tf, fontSize, anchor, tracking, inheritedBold = false) {
    const baseX = parseNumber(textEl.getAttribute('x'), 0);
    const baseY = parseNumber(textEl.getAttribute('y'), fontSize);
    const textBold = resolvedBold(textEl, inheritedBold);
    const children = elementChildren(textEl).filter(c => localTag(c).toLowerCase() === 'tspan');
    const lineSpecs = [];
    const hasPositionalChild = children.some(c => c.getAttribute('x') != null || c.getAttribute('y') != null || parseNumber(c.getAttribute('dy'), 0) !== 0);

    if (!hasPositionalChild) {
        const content = collectNodeText(textEl).replace(/\s+/gu, ' ').trim();
        if (!content) return null;
        const spanSize = Math.max(fontSize, ...children.map(child => parseNumber(textProperty(child, 'font-size'), fontSize)));
        const spanTracking = Math.max(tracking, ...children.map(child => textTracking(child, spanSize, tracking)));
        const spanBold = textBold || children.some(child => resolvedBold(child, false));
        lineSpecs.push({ x: baseX, y: baseY, size: spanSize, anchor, tracking: spanTracking, bold: spanBold, text: content });
    } else {
        let curX = baseX, curY = baseY;
        const lead = Array.from(textEl.childNodes || [])
            .filter(n => n.nodeType === 3 || n.nodeType === 4)
            .map(n => n.nodeValue || '')
            .join('')
            .replace(/\s+/gu, ' ')
            .trim();
        if (lead) lineSpecs.push({ x: curX, y: curY, size: fontSize, anchor, tracking, bold: textBold, text: lead });
        for (const child of children) {
            const isNewLine = child.getAttribute('x') != null || child.getAttribute('y') != null || parseNumber(child.getAttribute('dy'), 0) !== 0;
            const childSize = parseNumber(textProperty(child, 'font-size'), fontSize) || fontSize;
            const childTracking = textTracking(child, childSize, tracking);
            const childBold = resolvedBold(child, textBold);
            const text = collectNodeText(child).replace(/\s+/gu, ' ').trim();
            const tail = (child.nextSibling && child.nextSibling.nodeType === 3 ? child.nextSibling.nodeValue || '' : '').replace(/\s+/gu, ' ').trim();
            if (isNewLine || !lineSpecs.length) {
                if (child.getAttribute('x') != null) curX = parseNumber(child.getAttribute('x'), curX);
                if (child.getAttribute('y') != null) curY = parseNumber(child.getAttribute('y'), curY);
                if (child.getAttribute('dx') != null) curX += parseNumber(child.getAttribute('dx'), 0);
                if (child.getAttribute('dy') != null) curY += parseNumber(child.getAttribute('dy'), 0);
                lineSpecs.push({ x: curX, y: curY, size: childSize, anchor: textProperty(child, 'text-anchor') || anchor,
                    tracking: childTracking, bold: childBold, text: [text, tail].filter(Boolean).join(' ') });
            } else {
                const prev = lineSpecs[lineSpecs.length - 1];
                prev.size = Math.max(prev.size, childSize);
                prev.tracking = Math.max(prev.tracking, childTracking);
                prev.bold = prev.bold || childBold;
                prev.text = [prev.text, text, tail].filter(Boolean).join('');
            }
        }
    }
    const valid = lineSpecs.filter(line => line.text);
    if (!valid.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const line of valid) {
        const effSize = line.size * Math.abs(tf.sy || 1);
        const width = estimateWidth(line.text, line.size, line.tracking, line.bold) * Math.abs(tf.sx);
        const rx = tf.tx + line.x * tf.sx;
        const ry = tf.ty + line.y * tf.sy;
        const left = line.anchor === 'middle' ? rx - width / 2 : line.anchor === 'end' ? rx - width : rx;
        const right = line.anchor === 'middle' ? rx + width / 2 : line.anchor === 'end' ? rx : rx + width;
        const top = ry - effSize * 0.96;
        const bottom = ry + effSize * 0.44;
        minX = Math.min(minX, left);
        maxX = Math.max(maxX, right);
        minY = Math.min(minY, top);
        maxY = Math.max(maxY, bottom);
    }
    return { minX, minY, maxX, maxY, anchor, singleLine: !hasPositionalChild };
}

function wrapSingleLineTextToWidth(textEl, maxPixelWidth, fontSize, tracking, bold = false) {
    const raw = collectNodeText(textEl);
    if (!raw) return false;
    const kids = elementChildren(textEl);
    // 兼容单行内联样式 <tspan>（不含嵌套子元素）超宽时的自动折行。
    if (kids.length > 0 && kids.some(c => localTag(c).toLowerCase() !== 'tspan' || elementChildren(c).length > 0)) return false;
    const trimmed = raw.trim();
    if (trimmed.length < 6) return false;
    const lines = splitTextLines(trimmed, maxPixelWidth, fontSize, tracking, bold);
    if (lines.length <= 1) return false;
    while (textEl.firstChild) textEl.removeChild(textEl.firstChild);
    const doc = textEl.ownerDocument;
    const baseX = textEl.getAttribute('x') || '80';
    const lineStep = Math.ceil(fontSize * 1.32);
    lines.forEach((line, index) => {
        const tspan = doc.createElementNS(SVG_NS, 'tspan');
        tspan.setAttribute('x', baseX);
        tspan.setAttribute('dy', index === 0 ? '0' : String(lineStep));
        tspan.appendChild(doc.createTextNode(line));
        textEl.appendChild(tspan);
    });
    return true;
}

function unionBox(target, box) {
    if (!box) return target;
    if (!target) return { minX: box.minX, minY: box.minY, maxX: box.maxX, maxY: box.maxY };
    return {
        minX: Math.min(target.minX, box.minX),
        minY: Math.min(target.minY, box.minY),
        maxX: Math.max(target.maxX, box.maxX),
        maxY: Math.max(target.maxY, box.maxY)
    };
}

function measureGroupGeometry(group) {
    let shapeBox = null, textBox = null, textCount = 0;
    const hasNativeMarker = (group.getAttribute('data-pptx-native') || group.getAttribute('data-pptx-replace-with') || '').trim() !== '';

    function measureNode(node, parentTf, inheritedSize, inheritedAnchor, inheritedTracking, inheritedBold) {
        if (isHiddenNode(node)) return;
        const tag = localTag(node).toLowerCase();
        if (NON_VISUAL_TAGS.has(tag)) return;
        const tf = combineTransform(parentTf, node.getAttribute('transform'));
        const curSize = parseNumber(textProperty(node, 'font-size'), inheritedSize);
        const curAnchor = textProperty(node, 'text-anchor') || inheritedAnchor;
        const tracking = textTracking(node, curSize, inheritedTracking);
        const curBold = resolvedBold(node, inheritedBold);

        if (tag === 'rect' || tag === 'image') {
            const x = parseNumber(node.getAttribute('x'), 0), y = parseNumber(node.getAttribute('y'), 0);
            const w = parseNumber(node.getAttribute('width'), 0), h = parseNumber(node.getAttribute('height'), 0);
            if (w > 0 && h > 0) {
                const x1 = tf.tx + x * tf.sx, y1 = tf.ty + y * tf.sy;
                const x2 = tf.tx + (x + w) * tf.sx, y2 = tf.ty + (y + h) * tf.sy;
                shapeBox = unionBox(shapeBox, { minX: Math.min(x1, x2), minY: Math.min(y1, y2), maxX: Math.max(x1, x2), maxY: Math.max(y1, y2) });
            }
        } else if (tag === 'circle' || tag === 'ellipse') {
            const cx = parseNumber(node.getAttribute('cx'), 0), cy = parseNumber(node.getAttribute('cy'), 0);
            const rx = tag === 'circle' ? parseNumber(node.getAttribute('r'), 0) : parseNumber(node.getAttribute('rx'), 0);
            const ry = tag === 'circle' ? rx : parseNumber(node.getAttribute('ry'), 0);
            if (rx > 0 && ry > 0) {
                const x1 = tf.tx + (cx - rx) * tf.sx, y1 = tf.ty + (cy - ry) * tf.sy;
                const x2 = tf.tx + (cx + rx) * tf.sx, y2 = tf.ty + (cy + ry) * tf.sy;
                shapeBox = unionBox(shapeBox, { minX: Math.min(x1, x2), minY: Math.min(y1, y2), maxX: Math.max(x1, x2), maxY: Math.max(y1, y2) });
            }
        } else if (tag === 'line') {
            const x1 = tf.tx + parseNumber(node.getAttribute('x1'), 0) * tf.sx;
            const y1 = tf.ty + parseNumber(node.getAttribute('y1'), 0) * tf.sy;
            const x2 = tf.tx + parseNumber(node.getAttribute('x2'), 0) * tf.sx;
            const y2 = tf.ty + parseNumber(node.getAttribute('y2'), 0) * tf.sy;
            shapeBox = unionBox(shapeBox, { minX: Math.min(x1, x2) - 2, minY: Math.min(y1, y2) - 2, maxX: Math.max(x1, x2) + 2, maxY: Math.max(y1, y2) + 2 });
        } else if (tag === 'polygon' || tag === 'polyline' || tag === 'path') {
            const rawCoords = tag === 'path' ? (node.getAttribute('d') || '') : (node.getAttribute('points') || '');
            const nums = [...rawCoords.matchAll(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)/gu)].map(m => Number(m[0]));
            for (let i = 0; i + 1 < nums.length; i += 2) {
                const px = tf.tx + nums[i] * tf.sx, py = tf.ty + nums[i + 1] * tf.sy;
                if (px >= -200 && px <= CANVAS_W + 200 && py >= -200 && py <= CANVAS_H + 200) {
                    shapeBox = unionBox(shapeBox, { minX: px, minY: py, maxX: px, maxY: py });
                }
            }
        } else if (tag === 'text') {
            const measured = measureTextElement(node, tf, curSize || 20, curAnchor, tracking, curBold);
            if (measured) {
                textCount++;
                textBox = unionBox(textBox, measured);
            }
            return;
        }
        for (const child of elementChildren(node)) measureNode(child, tf, curSize, curAnchor, tracking, curBold);
    }

    const parent = group.parentNode;
    const size = parseNumber(textProperty(parent, 'font-size'), 20);
    measureNode(group, parseTransformOffset(parent.getAttribute('transform')), size,
        textProperty(parent, 'text-anchor') || 'start', textTracking(parent, size), resolvedBold(parent, false));
    return { shapeBox, textBox, combinedBox: unionBox(shapeBox, textBox), textCount, hasNativeMarker };
}

function parseBoundsAttr(raw) {
    if (!raw) return null;
    const parts = String(raw).trim().split(/[\s,]+/u).map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) return null;
    return { left: parts[0], top: parts[1], right: parts[0] + parts[2], bottom: parts[1] + parts[3] };
}

function writeBoundsAttr(group, box) {
    const left = Math.max(0, Math.min(CANVAS_W - 8, Math.floor(box.left * 10) / 10));
    const top = Math.max(0, Math.min(CANVAS_H - 8, Math.floor(box.top * 10) / 10));
    const right = Math.max(left + 8, Math.min(CANVAS_W, Math.ceil(box.right * 10) / 10));
    const bottom = Math.max(top + 8, Math.min(CANVAS_H, Math.ceil(box.bottom * 10) / 10));
    group.setAttribute('data-pptx-bounds', `${formatCoord(left)} ${formatCoord(top)} ${formatCoord(right - left)} ${formatCoord(bottom - top)}`);
    return { left, top, right, bottom };
}

function boxesOverlap(a, b, gap = 0) {
    return Math.min(a.right, b.right) - Math.max(a.left, b.left) > gap
        && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > gap;
}

function clampExpansionAgainstPeers(current, desired, peers) {
    const result = {
        left: Math.max(0, Math.min(current.left, desired.left)),
        top: Math.max(0, Math.min(current.top, desired.top)),
        right: Math.min(CANVAS_W, Math.max(current.right, desired.right)),
        bottom: Math.min(CANVAS_H, Math.max(current.bottom, desired.bottom))
    };
    const margin = 2;
    for (const peer of peers) {
        const horizOverlap = Math.min(result.right, peer.right) - Math.max(result.left, peer.left) > 0;
        if (horizOverlap) {
            if (peer.bottom <= current.top + 1 && result.top < peer.bottom + margin) {
                result.top = Math.min(current.top, peer.bottom + margin);
            }
            if (peer.top >= current.bottom - 1 && result.bottom > peer.top - margin) {
                result.bottom = Math.max(current.bottom, peer.top - margin);
            }
        }
        const vertOverlap = Math.min(result.bottom, peer.bottom) - Math.max(result.top, peer.top) > 0;
        if (vertOverlap) {
            if (peer.right <= current.left + 1 && result.left < peer.right + margin) {
                result.left = Math.min(current.left, peer.right + margin);
            }
            if (peer.left >= current.right - 1 && result.right > peer.left - margin) {
                result.right = Math.max(current.right, peer.left - margin);
            }
        }
    }
    return result;
}

function shiftVertically(node, deltaY) {
    if (!Number.isFinite(deltaY) || deltaY === 0) return;
    const current = (node.getAttribute('transform') || '').trim();
    const translation = `translate(0 ${formatCoord(deltaY)})`;
    node.setAttribute('transform', current ? `${translation} ${current}` : translation);
}

function normalizeCanvasTextAndModules(root, fitOptions = {}) {
    // 1. 可见 <text> 的字形顶端高于 y=4 或底端低于 y=716 时整体平移回画布；
    // 单行或多行 <text> 超出所在卡片或画布宽度时自动按估算字宽折行（兼容左对齐、居中与右对齐）。
    function adjustTextNodes(node, parentTf, inheritedSize, inheritedAnchor, owningBounds, inheritedTracking, inheritedBold) {
        if (isHiddenNode(node)) return;
        const tag = localTag(node).toLowerCase();
        if (NON_VISUAL_TAGS.has(tag)) return;
        const tf = combineTransform(parentTf, node.getAttribute('transform'));
        const curSize = parseNumber(textProperty(node, 'font-size'), inheritedSize);
        const curAnchor = textProperty(node, 'text-anchor') || inheritedAnchor;
        const tracking = textTracking(node, curSize, inheritedTracking);
        const curBold = resolvedBold(node, inheritedBold);
        let ownBounds = owningBounds;
        if (tag === 'g' && node.parentNode === root) {
            ownBounds = parseBoundsAttr(node.getAttribute('data-pptx-bounds'));
            if (!ownBounds) {
                for (const rect of elementChildren(node)) {
                    if (localTag(rect).toLowerCase() !== 'rect') continue;
                    const rx = parseNumber(rect.getAttribute('x'), NaN), ry = parseNumber(rect.getAttribute('y'), NaN);
                    const rw = parseNumber(rect.getAttribute('width'), NaN), rh = parseNumber(rect.getAttribute('height'), NaN);
                    if (Number.isFinite(rx) && Number.isFinite(ry) && rw >= 120 && rh >= 60) {
                        ownBounds = { left: tf.tx + rx, top: tf.ty + ry, right: tf.tx + rx + rw, bottom: tf.ty + ry + rh };
                        break;
                    }
                }
            }
        }

        if (tag === 'text') {
            const measured = measureTextElement(node, tf, curSize || 20, curAnchor, tracking, curBold);
            if (!measured) return;
            if (Math.abs(tf.sx - 1) < 1e-3) {
                const containerLeft = ownBounds ? Math.max(12, ownBounds.left + 12) : 24;
                const containerRight = ownBounds ? Math.min(CANVAS_W - 12, ownBounds.right - 12) : CANVAS_W - 24;
                const localTextX = tf.tx + parseNumber(node.getAttribute('x'), 0);
                const maxLineWidth = measured.anchor === 'middle'
                    ? Math.min(localTextX - containerLeft, containerRight - localTextX) * 2
                    : measured.anchor === 'end'
                        ? localTextX - containerLeft
                        : containerRight - localTextX;
                const overflowsHoriz = measured.maxX > containerRight + 2 || measured.minX < containerLeft - 2;
                if (measured.singleLine) {
                    if (maxLineWidth >= curSize * 3 && overflowsHoriz) {
                        wrapSingleLineTextToWidth(node, maxLineWidth, curSize, tracking, curBold);
                    }
                } else if (overflowsHoriz) {
                    rewrapMultiTspanTextToWidth(node, containerRight, tf.tx, curSize, {
                        anchor: measured.anchor,
                        containerLeft, tracking, bold: curBold
                    });
                }
            }
            const afterWrap = measureTextElement(node, tf, curSize || 20, curAnchor, tracking, curBold);
            if (afterWrap && Math.abs(tf.sy - 1) < 1e-3 && node.getAttribute('y') != null) {
                const curY = parseNumber(node.getAttribute('y'), 0);
                if (afterWrap.minY < 4) {
                    node.setAttribute('y', formatCoord(curY + Math.ceil(4 - afterWrap.minY)));
                } else if (afterWrap.maxY > CANVAS_H - 4 && afterWrap.minY - (afterWrap.maxY - (CANVAS_H - 4)) >= 4) {
                    node.setAttribute('y', formatCoord(curY - Math.ceil(afterWrap.maxY - (CANVAS_H - 4))));
                }
            }
            return;
        }
        for (const child of elementChildren(node)) adjustTextNodes(child, tf, curSize, curAnchor, ownBounds, tracking, curBold);
    }
    adjustTextNodes(root, { tx: 0, ty: 0, sx: 1, sy: 1 }, 20, 'start', null, 0, false);

    // 2. 测量全部可见顶层 <g> 模块，识别与文字模块重叠的纯图形组，并为缺失的模块补齐边界。
    const rootGroups = elementChildren(root).filter(el => localTag(el).toLowerCase() === 'g' && !isHiddenNode(el));
    const records = rootGroups.map(group => {
        const geom = measureGroupGeometry(group);
        let bounds = parseBoundsAttr(group.getAttribute('data-pptx-bounds'));
        if (!bounds) {
            const src = geom.combinedBox || { minX: 48, minY: 40, maxX: 248, maxY: 120 };
            bounds = writeBoundsAttr(group, { left: src.minX - 6, top: src.minY - 6, right: src.maxX + 6, bottom: src.maxY + 6 });
        }
        const role = (group.getAttribute('data-pptx-role') || '').trim().toLowerCase();
        return { group, geom, bounds, exempt: STRUCTURAL_ROLES.has(role) };
    });

    // 不含文字、图表或表格标记且未声明角色的顶层 <g>，若与文字模块重叠则视为背景或插画装饰层。
    const textModules = records.filter(r => r.geom.textCount > 0 || r.geom.hasNativeMarker);
    for (const rec of records) {
        if (rec.exempt || rec.geom.textCount > 0 || rec.geom.hasNativeMarker) continue;
        if (textModules.some(other => boxesOverlap(rec.bounds, other.bounds, 1))) {
            rec.group.setAttribute('data-pptx-role', 'decoration');
            rec.exempt = true;
        }
    }

    // 3. 在不与其他模块重叠的空间内扩展顶层 <g> 的 data-pptx-bounds；若仍超出边界则重折行、压行距并在允许字号下限内收口。
    const fitHelpers = {
        walkElements,
        isHiddenNode,
        combineTransform,
        measureTextElement,
        wrapSingleLineTextToWidth,
        measureGroupGeometry,
        parseTransformOffset,
        shiftGroupVertically: shiftVertically,
        canvasW: CANVAS_W
    };
    for (const rec of records) {
        const tb = rec.geom.textBox;
        if (!tb) continue;
        const needsExpand = tb.minX < rec.bounds.left + 1 || tb.minY < rec.bounds.top + 1
            || tb.maxX > rec.bounds.right - 1 || tb.maxY > rec.bounds.bottom - 1;
        if (needsExpand) {
            const desired = { left: tb.minX - 6, top: tb.minY - 6, right: tb.maxX + 8, bottom: tb.maxY + 6 };
            const peers = rec.exempt ? [] : records.filter(other => other !== rec && !other.exempt).map(other => other.bounds);
            rec.bounds = writeBoundsAttr(rec.group, clampExpansionAgainstPeers(rec.bounds, desired, peers));
            const stillOverflows = tb.minX < rec.bounds.left + 1 || tb.maxX > rec.bounds.right - 1
                || tb.maxY > rec.bounds.bottom - 1 || tb.minY < rec.bounds.top + 1;
            if (!rec.exempt && !rec.geom.hasNativeMarker && stillOverflows
                && fitModuleTextToBounds(rec.group, rec.bounds, fitHelpers, fitOptions)) {
                rec.geom = measureGroupGeometry(rec.group);
            }
        }
        if (!rec.exempt) extendCardRectForText(rec.group, rec.geom.textBox || tb, rec.bounds);
    }

    // 4. 两个非装饰顶层模块的声明边界重叠时，优先在共享留白处收紧；若纵向仍挤占且下方有余量，则顺移下方模块。
    const active = records.filter(r => !r.exempt);
    for (let i = 0; i < active.length; i++) {
        for (let j = i + 1; j < active.length; j++) {
            const a = active[i], b = active[j];
            if (!boxesOverlap(a.bounds, b.bounds, 0.5)) continue;
            const overlapX = Math.min(a.bounds.right, b.bounds.right) - Math.max(a.bounds.left, b.bounds.left);
            const overlapY = Math.min(a.bounds.bottom, b.bounds.bottom) - Math.max(a.bounds.top, b.bounds.top);
            if (overlapY <= overlapX) {
                const upper = a.bounds.top <= b.bounds.top ? a : b;
                const lower = upper === a ? b : a;
                const upperMinBottom = upper.geom.textBox ? upper.geom.textBox.maxY + 2 : upper.bounds.top + 12;
                const lowerMaxTop = lower.geom.textBox ? lower.geom.textBox.minY - 2 : lower.bounds.bottom - 12;
                if (upperMinBottom + 2 <= lowerMaxTop) {
                    const mid = Math.round(((upperMinBottom + lowerMaxTop) / 2) * 10) / 10;
                    upper.bounds = writeBoundsAttr(upper.group, { ...upper.bounds, bottom: mid - 1 });
                    lower.bounds = writeBoundsAttr(lower.group, { ...lower.bounds, top: mid + 1 });
                } else {
                    const delta = Math.ceil(upper.bounds.bottom + 6 - lower.bounds.top);
                    shiftVerticalCascade(active, upper, lower, delta, {
                        canvasH: CANVAS_H,
                        boxesOverlap,
                        shiftVertically,
                        writeBoundsAttr,
                        measureGroupGeometry
                    });
                }
            } else {
                const leftMod = a.bounds.left <= b.bounds.left ? a : b;
                const rightMod = leftMod === a ? b : a;
                const leftMinRight = leftMod.geom.textBox ? leftMod.geom.textBox.maxX + 2 : leftMod.bounds.left + 12;
                const rightMaxLeft = rightMod.geom.textBox ? rightMod.geom.textBox.minX - 2 : rightMod.bounds.right - 12;
                if (leftMinRight + 2 <= rightMaxLeft) {
                    const mid = Math.round(((leftMinRight + rightMaxLeft) / 2) * 10) / 10;
                    leftMod.bounds = writeBoundsAttr(leftMod.group, { ...leftMod.bounds, right: mid - 1 });
                    rightMod.bounds = writeBoundsAttr(rightMod.group, { ...rightMod.bounds, left: mid + 1 });
                }
            }
        }
    }
}

function ensureUniqueIds(root) {
    const used = new Set(), retained = new Set();
    const counters = Object.create(null);
    walkElements(root, el => {
        const id = (el.getAttribute('id') || '').trim();
        if (id) used.add(id);
    });
    const nextId = prefix => {
        const cleanPrefix = String(prefix || 'node').replace(/[^A-Za-z0-9_-]/gu, '-') || 'node';
        let n = (counters[cleanPrefix] || 0) + 1;
        while (used.has(`${cleanPrefix}-${n}`)) n++;
        counters[cleanPrefix] = n;
        const assigned = `${cleanPrefix}-${n}`;
        used.add(assigned);
        return assigned;
    };

    walkElements(root, el => {
        const rawId = (el.getAttribute('id') || '').trim();
        if (!rawId) return;
        if (retained.has(rawId)) {
            el.setAttribute('id', nextId(rawId));
        } else {
            retained.add(rawId);
        }
    });

    walkElements(root, el => {
        if (el === root) return;
        const role = (el.getAttribute('data-pptx-role') || '').trim();
        if (role && !(el.getAttribute('id') || '').trim()) {
            el.setAttribute('id', nextId(role));
        }
    });

    for (const child of elementChildren(root)) {
        if (localTag(child).toLowerCase() === 'g' && !isHiddenNode(child) && !(child.getAttribute('id') || '').trim()) {
            child.setAttribute('id', nextId('module'));
        }
    }
}

function frameSequenceLabels(root) {
    for (const node of Array.from(root.getElementsByTagName('text'))) {
        const text = node.textContent.trim();
        if (!/^(?:(?:STEP|PART|PHASE|STAGE)\s*)?0?[1-9]\d?$/iu.test(text)
            || node.hasAttribute('data-pptx-frame') || elementChildren(node).length
            || node.hasAttribute('transform') || (node.getAttribute('text-anchor') || 'start') !== 'start') continue;
        const [x, y, size] = ['x', 'y', 'font-size'].map(name => parseNumber(node.getAttribute(name)));
        if (![x, y, size].every(Number.isFinite)) continue;
        const width = Math.ceil(Math.max(text.length * 0.85 + 0.9, 2.2) * size);
        const top = Math.floor(y - size * 0.86);
        const height = Math.ceil(size * 1.45);
        if (x < 0 || x + width > CANVAS_W || top < 0 || top + height > CANVAS_H) continue;
        node.setAttribute('data-pptx-frame', [x, top, width, height].join(' '));
        node.setAttribute('data-pptx-text-baseline', 'metrics-v1');
    }
}

function removeEmptyCornerRings(root) {
    const source = serializeXml(root.ownerDocument);
    const referenced = node => {
        const id = node.getAttribute('id');
        return id && (source.includes('url(#' + id + ')') || source.includes('href="#' + id + '"'));
    };
    for (const layer of elementChildren(root)) {
        if (layer.getAttribute('data-pptx-role') !== 'decoration' || layer.hasAttribute('transform') || referenced(layer)) continue;
        const children = elementChildren(layer);
        const ring = layer.localName === 'g' && children.length === 1 ? children[0] : layer;
        if (!['circle', 'ellipse'].includes(ring.localName) || ring.hasAttribute('transform') || referenced(ring)) continue;
        const fill = ring.getAttribute('fill') || layer.getAttribute('fill');
        const stroke = ring.getAttribute('stroke') || layer.getAttribute('stroke');
        const cx = parseNumber(ring.getAttribute('cx'), -1), cy = parseNumber(ring.getAttribute('cy'), -1);
        const radiusX = parseNumber(ring.getAttribute(ring.localName === 'circle' ? 'r' : 'rx'), 0);
        const radiusY = ring.localName === 'circle' ? radiusX : parseNumber(ring.getAttribute('ry'), 0);
        if (fill !== 'none' || !stroke || stroke === 'none' || radiusX <= 0 || radiusY <= 0
            || cx - radiusX < 960 || cx + radiusX > 1280 || cy - radiusY < 0 || cy + radiusY > 168) continue;
        root.removeChild(layer);
    }
}

function normalizeAuthoringSvg(rawInput, options = {}) {
    const {
        page = null,
        defaultPageRole = 'content',
        declaredSizes = DECLARED_SIZES,
        contract = null,
        palette = null,
        minBodyPx = 0,
        totalPages = 0
    } = options;
    const sanitized = sanitizeSvgSourceText(rawInput);
    const withDefaultNs = /^<svg\b[^>]*\bxmlns\s*=/iu.test(sanitized)
        ? sanitized
        : sanitized.replace(/^<svg\b/iu, `<svg xmlns="${SVG_NS}"`);

    let doc;
    try {
        doc = parseXml(withDefaultNs);
    } catch (_) {
        throw runtime.error('模型返回的 SVG XML 结构无效，请闭合标签并转义特殊字符。', 'PPT_MASTER_OUTLINE_SOURCE_XML', 422);
    }
    const root = doc?.documentElement;
    if (root?.localName !== 'svg' || root.namespaceURI !== SVG_NS) {
        throw runtime.error('模型未返回有效的单页 SVG 根节点。', 'PPT_MASTER_OUTLINE_AI_SVG_INVALID', 422);
    }

    // 在解析后的节点树上执行安全黑名单检查（纯视觉不兼容标签如 mask/animate/set 交由下游安全剥离）。
    walkElements(root, el => {
        const tag = localTag(el).toLowerCase();
        if (FORBIDDEN_TAGS.has(tag)) {
            throw runtime.error('模型返回的 SVG 包含受限标签或脚本元素。', 'PPT_MASTER_OUTLINE_AI_SVG_FORBIDDEN', 422);
        }
        const attrs = Array.from(el.attributes || []);
        for (const attr of attrs) {
            const attrName = String(attr.localName || attr.name || '').toLowerCase();
            if (/^on[a-z]+$/u.test(attrName)) {
                throw runtime.error('模型返回的 SVG 包含受限事件属性。', 'PPT_MASTER_OUTLINE_AI_SVG_FORBIDDEN', 422);
            }
        }
    });

    // 统一根节点 <svg> 的画布、字体与页面角色属性。
    const fallbackRootId = String(page?.id || `slide-${page?.page || 1}`).replace(/[^\w.-]/gu, '-') || 'slide-1';
    if (!(root.getAttribute('id') || '').trim()) root.setAttribute('id', fallbackRootId);
    root.setAttribute('width', String(CANVAS_W));
    root.setAttribute('height', String(CANVAS_H));
    root.setAttribute('viewBox', `0 0 ${CANVAS_W} ${CANVAS_H}`);
    root.setAttribute('lang', 'zh-CN');
    root.setAttribute('font-family', 'Noto Sans CJK SC');
    root.setAttribute('data-pptx-page-role', canonicalPageRole(root.getAttribute('data-pptx-page-role'), defaultPageRole));
    root.removeAttribute('data-pptx-role');
    root.removeAttribute('class');
    for (const paintAttr of ROOT_PAINT_ATTRS) root.removeAttribute(paintAttr);

    // 逐个元素规范化样式、字号、角色与旧版属性。
    walkElements(root, el => {
        const tag = localTag(el).toLowerCase();
        const isContainer = tag === 'svg' || tag === 'g';
        el.removeAttribute('class');
        if (el !== root) el.removeAttribute('data-pptx-page-role');
        for (const legacy of ['data-pptx-module-bounds', 'data-pptx-placeholder-bounds']) {
            if (el.getAttribute(legacy) != null) {
                if (el.getAttribute('data-pptx-bounds') == null) el.setAttribute('data-pptx-bounds', el.getAttribute(legacy));
                el.removeAttribute(legacy);
            }
        }
        if (tag !== 'g' && el.getAttribute('data-pptx-bounds') != null) {
            el.removeAttribute('data-pptx-bounds');
        }
        for (const flatForbidden of FLAT_FORBIDDEN_ATTRS) el.removeAttribute(flatForbidden);

        if (el.getAttribute('style') != null) {
            const { cleaned, promoted } = sanitizeInlineStyle(el.getAttribute('style'), isContainer, declaredSizes);
            if (cleaned) el.setAttribute('style', cleaned);
            else el.removeAttribute('style');
            for (const [k, v] of Object.entries(promoted)) {
                if (el === root && ROOT_PAINT_ATTRS.includes(k)) continue;
                if (el.getAttribute(k) == null) el.setAttribute(k, v);
            }
        }

        if (el.getAttribute('font-size') != null) {
            const snapped = snapFontSize(el.getAttribute('font-size'), declaredSizes);
            if (snapped) el.setAttribute('font-size', snapped);
            else el.removeAttribute('font-size');
        }

        if (el.getAttribute('data-pptx-role') != null) {
            if (el === root || NON_VISUAL_TAGS.has(tag)) {
                el.removeAttribute('data-pptx-role');
            } else {
                const rawRole = el.getAttribute('data-pptx-role').trim().toLowerCase();
                const mapped = STRUCTURAL_ROLES.has(rawRole) ? rawRole
                    : Object.hasOwn(STRUCTURAL_ROLE_ALIASES, rawRole) ? STRUCTURAL_ROLE_ALIASES[rawRole] : '';
                if (mapped) el.setAttribute('data-pptx-role', mapped);
                else el.removeAttribute('data-pptx-role');
            }
        }

        if (tag === 'text') normalizeNestedTspans(el);
    });

    stripUnsupportedInspectableNodes(root, palette);
    fixDegenerateGradients(root, hex(palette?.primary) || hex(palette?.accent) || '#38BDF8');
    removeEmptyCornerRings(root);
    unwrapMultiCardWrappers(root);
    quantizePaletteColors(root, palette);
    healSplitPointSeparators(root, contract);
    if (contract && options.singleTextObject) joinPageTextLines(root, contract);
    enforceMinimumTypography(root, { contract, minBodyPx, totalPages, declaredSizes });
    normalizeCanvasTextAndModules(root, { contract, minBodyPx, totalPages, declaredSizes });
    frameSequenceLabels(root);
    ensureUniqueIds(root);

    return serializeXml(doc);
}

// 自主稿保留原生对象、手工指派的标识与字体层次，仅把相近的非规范字号吸附到已声明值。
function fitManagedPage(root, options) {
    const { declaredSizes, minBodyPx } = options;
    if (declaredSizes.length) {
        for (const tag of ['text', 'tspan']) {
            for (const node of Array.from(root.getElementsByTagName(tag))) {
                const raw = node.getAttribute('font-size');
                if (!raw || !/^\d+(?:\.\d+)?(?:px)?$/iu.test(raw)) continue;
                const value = parseFloat(raw);
                const size = Number(snapFontSize(raw, declaredSizes));
                if (size >= minBodyPx && Math.abs(size - value) <= Math.max(2, value * 0.1)) node.setAttribute('font-size', String(size));
            }
        }
    }
    normalizeCanvasTextAndModules(root, options);
    ensureUniqueIds(root);
}

module.exports = { canonicalPageRole, normalizeAuthoringSvg, fitManagedPage };
