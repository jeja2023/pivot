'use strict';

const sharp = require('sharp');
const { parse: parseReadableSvg, serialize } = require('../presentation-pptx-xml');
const { error } = require('./runtime');
const { isStructuralSlideToken } = require('./authoring-pages');
const { hex, minimumBodyPx } = require('./outline-visual-contract');

const paint = new Set(['rect', 'circle', 'ellipse', 'path', 'line', 'polyline', 'polygon']);
const supported = new Set(['svg', 'g', 'text', 'tspan', 'defs', 'linearGradient', 'radialGradient',
    'stop', 'clipPath', 'marker', 'title', 'desc', 'metadata', ...paint]);
const textStyle = /^(?:fill|fill-opacity|stroke|stroke-opacity|opacity|filter)$/iu;
const stageError = message => error(message, 'PPT_MASTER_OUTLINE_PAGE_READABILITY', 422);
const linear = Float64Array.from({ length: 256 }, (_, n) => {
    const v = n / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});

function elements(root) {
    return [root, ...Array.from(root.getElementsByTagName('*'))];
}

function assertInspectableSvg(root, chart) {
    const nodes = elements(root);
    const nativeObjects = nodes.filter(node => node.hasAttribute('data-pptx-replace-with'));
    if (nativeObjects.length !== (chart ? 1 : 0) || nativeObjects.some(node => node.getAttribute('data-pptx-replace-with') !== 'chart')) {
        throw stageError('页面出现了未登记的原生数据对象。');
    }
    if (nodes.length > 2400 || root.getAttribute('viewBox') !== '0 0 1280 720') throw stageError('页面超出受控画幅或对象数量。');
    for (const node of nodes) {
        if (!supported.has(node.localName)) throw stageError('页面含有无法直接核对的对象，请使用可编辑文字与受控图形。');
        for (const attr of Array.from(node.attributes)) {
            const value = attr.value;
            if (/^on/iu.test(attr.localName) || attr.localName === 'href' && !/^#[\w.-]+$/u.test(value)
                || /url\s*\(/iu.test(value) && /url\s*\(\s*(?!#[\w.-]+\s*\))/iu.test(value) || /@import/iu.test(value)) {
                throw stageError('页面使用了无法核对的外部资源。');
            }
        }
    }
}

function setMaskPaint(node) {
    for (const name of ['fill-opacity', 'stroke', 'stroke-opacity', 'opacity', 'filter']) node.removeAttribute(name);
    node.setAttribute('fill', '#FFFFFF');
    const style = node.getAttribute('style');
    if (style) node.setAttribute('style', style.split(';').filter(part => !textStyle.test(part.split(':')[0].trim())).join(';'));
}

function visibleText(node) {
    if (!node.textContent.trim()) return false;
    for (let parent = node; parent?.nodeType === 1; parent = parent.parentNode) {
        if (['defs', 'clipPath', 'marker'].includes(parent.localName) || parent.getAttribute('display') === 'none'
            || /^(hidden|collapse)$/u.test(parent.getAttribute('visibility') || '')
            || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))/iu.test(parent.getAttribute('style') || '')) return false;
    }
    return true;
}

function fontSize(node) {
    for (let current = node; current?.nodeType === 1; current = current.parentNode) {
        const size = current.getAttribute('font-size') || (current.getAttribute('style') || '').match(/(?:^|;)\s*font-size\s*:\s*(\d+)/iu)?.[1];
        if (size) return Number.parseFloat(size);
    }
    return 16;
}

function effectiveScale(node) {
    let scale = 1;
    for (let current = node; current?.nodeType === 1; current = current.parentNode) {
        for (const [, type, values] of (current.getAttribute('transform') || '').matchAll(/(scale|matrix|skewX|skewY)\s*\(([^)]+)\)/gu)) {
            const [a, b, c, d] = values.trim().split(/[\s,]+/u).map(Number);
            if (type === 'scale') scale *= Math.min(Math.abs(a), Math.abs(b ?? a));
            else if (type === 'matrix') {
                const denominator = Math.hypot(a, b, c, d);
                scale *= b === 0 && c === 0 ? Math.min(Math.abs(a), Math.abs(d)) : Math.abs(a * d - b * c) / denominator;
            } else scale *= 1 / (1 + Math.abs(Math.tan(a * Math.PI / 180)));
        }
    }
    return Number.isFinite(scale) ? scale : 0;
}

function assertPalette(root, palette) {
    if (!palette) return;
    const permitted = new Set(Object.values(palette).map(hex).filter(Boolean));
    for (const node of elements(root)) {
        const attrs = ['fill', 'stroke', 'stop-color', 'color'];
        const paints = attrs.map(name => node.getAttribute(name));
        const declarations = (node.getAttribute('style') || '').split(';');
        for (const declaration of declarations) {
            const [name, value] = declaration.split(':').map(part => part.trim());
            if (attrs.includes(name)) paints.push(value);
        }
        if (paints.some(value => value && !/^(?:none|inherit|currentColor|transparent|url\(\s*#[\w.-]+\s*\))$/iu.test(value.trim())
            && !permitted.has(hex(value)))) throw stageError('页面出现锁定色板外的颜色，请沿用模板配色。');
    }
}

const pixels = (xml, alpha) => {
    const rendered = sharp(Buffer.from(xml), { limitInputPixels: 1280 * 720 });
    return (alpha ? rendered.ensureAlpha() : rendered.flatten({ background: '#FFFFFF' }).removeAlpha()).raw().toBuffer();
};
const luminance = (data, i) => linear[data[i]] * 0.2126 + linear[data[i + 1]] * 0.7152 + linear[data[i + 2]] * 0.0722;

async function assertReadableOutlineSvg(svg, { chart = false, page, profile, palette, totalPages = 0 } = {}) {
    const document = parseReadableSvg(svg), root = document.documentElement;
    assertInspectableSvg(root, chart);
    assertPalette(root, palette);
    const original = serialize(document);
    const ink = Array.from(root.getElementsByTagName('text')).filter(visibleText);
    if (!ink.length) throw stageError('页面没有可核验的可见文字。');
    if (page) {
        for (const node of ink) {
            const value = node.textContent;
            const trimmedValue = value.trim();
            const label = isStructuralSlideToken(trimmedValue, { page: page.page, totalPages }) || page.extraText?.includes(trimmedValue);
            const minimum = label ? 14 : Math.max(minimumBodyPx(profile),
                value.replace(/\s+/gu, '') === page.title.replace(/\s+/gu, '') ? 28 : 20);
            if ([node, ...Array.from(node.getElementsByTagName('tspan')).filter(visibleText)]
                .some(run => fontSize(run) * effectiveScale(run) < minimum - 0.25)) {
                throw stageError('页面文字低于当前版式的可读字号，请调整容器、合并装饰或拆页。');
            }
        }
    }
    const mask = document.cloneNode(true);
    for (const node of elements(mask.documentElement)) {
        if (paint.has(node.localName) && !['clipPath', 'marker'].includes(node.parentNode?.localName)) node.setAttribute('display', 'none');
        if (['svg', 'g', 'text', 'tspan'].includes(node.localName)) setMaskPaint(node);
    }
    for (const node of ink) node.setAttribute('display', 'none');
    const [rendered, underlay, glyphs] = await Promise.all([pixels(original), pixels(serialize(document)), pixels(serialize(mask), true)])
        .catch(() => { throw stageError('无法渲染页面以检查文字可读性，请简化页面元素后重试。'); });
    if (rendered.length !== 1280 * 720 * 3 || underlay.length !== rendered.length || glyphs.length !== 1280 * 720 * 4) {
        throw stageError('页面渲染尺寸与当前模板不一致。');
    }
    const low = new Uint16Array(40 * 23), cores = new Uint16Array(low.length);
    for (let n = 0; n < 1280 * 720; n++) {
        if (glyphs[n * 4 + 3] < 253) continue;
        const cell = Math.floor((n % 1280) / 32) + Math.floor(n / (1280 * 32)) * 40;
        cores[cell]++;
        const a = luminance(rendered, n * 3), b = luminance(underlay, n * 3);
        if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 4.45) low[cell]++;
    }
    if (!cores.some(value => value > 0)) throw stageError('页面文字无法在渲染后辨识，请检查字体和透明度。');
    if (low.some((value, i) => value >= 10 && value / cores[i] > 0.16)) {
        throw stageError('渲染发现文字与实际背景对比不足或被遮挡。请使用模板中的高对比正文颜色和纯色文字区。');
    }
}

module.exports = { assertReadableOutlineSvg };
