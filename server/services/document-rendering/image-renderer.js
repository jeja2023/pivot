'use strict';

const parse5 = require('parse5');
const sharp = require('sharp');
const { inspectAnimation } = require('../../../client/common/svg-animation-policy');
const TAGS = new Set('svg g path rect text tspan circle ellipse line polyline polygon defs marker clipPath linearGradient radialGradient stop style title desc symbol use pattern'.toLowerCase().split(' '));

// 有些离线引擎仅对流程图关闭 HTML 标签。思维导图的标准标签只提取文字，
// 重新生成居中的 SVG 文本，不复制 HTML、样式或事件属性。
function replaceDiagramLabel(node) {
    const parent = node.parentNode;
    if (parent?.tagName !== 'g' || !parent.attrs.some(attr => attr.name === 'class' && attr.value.split(/\s+/).includes('label'))) return;
    const dimension = key => Number(node.attrs.find(attr => attr.name === key)?.value);
    const width = dimension('width'), height = dimension('height');
    if (!(width >= 0 && width <= 10000 && height >= 0 && height <= 10000)) return;
    const parts = [];
    function read(part, depth) {
        if (part.nodeName === '#text') { parts.push(part.value); return true; }
        if (depth > 6 || !['div', 'span', 'p', 'br', 'b', 'strong', 'em', 'i'].includes(part.tagName)) return false;
        if (part.tagName === 'br') parts.push('\n');
        return part.childNodes.every(child => read(child, depth + 1));
    }
    if (!node.childNodes.every(child => read(child, 0))) return;
    const lines = parts.join('').trim().split(/\r?\n/);
    if (!lines[0] && width === 0 && height === 0) {
        // 没有文字的连线也会带有零尺寸标签。
        node.tagName = node.nodeName = 'g';
        node.attrs = [];
        node.childNodes = [];
        return;
    }
    if (!lines[0] || !width || !height || lines.length > 64) return;
    const tag = (name, value) => ({ name, value: String(value) });
    node.tagName = node.nodeName = 'text';
    node.attrs = [tag('text-anchor', 'middle'), tag('dominant-baseline', 'central')];
    node.childNodes = lines.map((line, index) => {
        const span = { tagName: 'tspan', nodeName: 'tspan', namespaceURI: node.namespaceURI, parentNode: node,
            attrs: [tag('x', width / 2), tag('y', height * (index + 0.5) / lines.length)] };
        span.childNodes = [{ nodeName: '#text', value: line, parentNode: span }];
        return span;
    });
}

function sanitizeSvg(source, limits = {}) {
    if (Buffer.byteLength(source) > (limits.maxBytes || 1024 * 1024) || /<!ENTITY/i.test(source)) throw new Error('SVG 大小或声明不符合安全限制。');
    // Graphviz 固定的 SVG 1.1 声明不需要解析外部 DTD；仅删除此白名单声明和 XML 前导。
    source = source.replace(/^\s*<\?xml[^?]*\?>\s*/i, '')
        .replace(/<!DOCTYPE svg PUBLIC "-\/\/W3C\/\/DTD SVG 1\.1\/\/EN"\s+"http:\/\/www\.w3\.org\/Graphics\/SVG\/1\.1\/DTD\/svg11\.dtd">/i, '');
    if (/<!DOCTYPE/i.test(source)) throw new Error('SVG 文档类型声明不受支持。');
    const fragment = parse5.parseFragment(source);
    const roots = fragment.childNodes.filter(node => node.nodeName !== '#comment' && (node.nodeName !== '#text' || node.value.trim()));
    if (roots.length !== 1 || roots[0].tagName !== 'svg') throw new Error('图形必须是单个 SVG 元素。');
    let count = 0;
    let animations = 0;
    function inspectSvgNode(node, depth) {
        if (++count > (limits.maxNodes || 20000) || depth > 100) throw new Error('SVG 结构超过限制。');
        if (node.nodeName === '#text' || node.nodeName === '#comment') return;
        if (limits.diagram && node.tagName === 'foreignObject') replaceDiagramLabel(node);
        const animated = inspectAnimation(node.tagName, (node.attrs || []).map(attr => [attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name, attr.value]), limits.allowAnimation === true);
        if (animated && ++animations > 256) throw new Error('SVG 动画超过限制。');
        if ((!animated && !TAGS.has(String(node.tagName).toLowerCase())) || node.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('SVG 包含不允许的元素。');
        for (const attribute of node.attrs || []) {
            const value = attribute.value;
            if ((attribute.name === 'xmlns' && value === 'http://www.w3.org/2000/svg')
                || (attribute.prefix === 'xmlns' && attribute.name === 'xlink' && value === 'http://www.w3.org/1999/xlink')) continue;
            if (/^on/i.test(attribute.name) || attribute.name === 'base' || attribute.prefix === 'xmlns' || /\\|(?:javascript|vbscript|data|https?|file):|@|expression\s*\(/i.test(value)
                || (/href$/i.test(attribute.name) && !/^#[\w.-]+$/.test(value))
                || /(?:image-set|image|src|paint)\s*\(|url\s*\(\s*(?!#[\w.-]+\s*\))/i.test(value)) throw new Error('SVG 包含外部资源或动态内容。');
        }
        if (node.tagName === 'style') {
            const css = (node.childNodes || []).map(child => child.value || '').join('');
            const checkedCss = css.replace(/@(?:-webkit-)?keyframes\s+[\w-]+/gi, '');
            if (/\\|@|(?:javascript|vbscript|https?|data|file):|expression\s*\(|(?:image-set|image|src|paint)\s*\(|url\s*\(\s*(?!#[\w.-]+\s*\))/i.test(checkedCss)) throw new Error('SVG 样式包含外部资源。');
        }
        // 部分 Mermaid 版本会在 defs 中附带投影。仅丢弃这类装饰，滤镜及其内容均不进入产物。
        if (limits.diagram && node.tagName === 'defs') {
            node.childNodes = node.childNodes.filter(child => {
                if (child.tagName !== 'filter' || !child.attrs.some(attr => attr.name === 'id' && /-drop-shadow(?:-small)?$/.test(attr.value))) return true;
                const contents = child.childNodes.filter(part => part.nodeName !== '#text' || part.value.trim());
                return contents.length !== 1 || contents[0].tagName?.toLowerCase() !== 'fedropshadow' || contents[0].childNodes.length > 0;
            });
        }
        for (const child of node.childNodes || []) inspectSvgNode(child, depth + 1);
    }
    inspectSvgNode(roots[0], 0);
    if (!roots[0].attrs.some(attribute => attribute.name === 'xmlns')) roots[0].attrs.push({ name: 'xmlns', value: 'http://www.w3.org/2000/svg' });
    return parse5.serialize(fragment).trim();
}

async function renderImage(ir, format, options) {
    const images = ir.blocks.filter(block => block.type === 'image');
    if (images.length !== 1 || !options.imageResolver) throw new Error('此入口只能转换已有图片。生成完整 PPTX 请使用 presentation.create，导出 PPT 页面请使用 presentation.export；从 SVG 源码生成图形请使用 diagram.render_svg。');
    const bytes = await options.imageResolver(images[0].asset_ref);
    if (!bytes || bytes.length > (options.maxInputBytes || 2 * 1024 * 1024)) throw new Error('图形内容为空或超过限制。');
    if (format === 'svg') return Buffer.from(sanitizeSvg(bytes.toString('utf8'), options.svgLimits));
    const input = bytes.toString('utf8').trimStart().startsWith('<')
        ? Buffer.from(sanitizeSvg(bytes.toString('utf8'), options.svgLimits)) : bytes;
    const pipeline = sharp(input, { limitInputPixels: 16000000 });
    return (options.background ? pipeline.flatten({ background: options.background }) : pipeline).png().toBuffer();
}

module.exports = { sanitizeSvg, renderImage };
