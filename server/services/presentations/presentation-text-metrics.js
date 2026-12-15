'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const fontkit = require('@pdf-lib/fontkit');

let fallbackPromise;
async function fallbackFont() {
    fallbackPromise ||= fs.readFile(path.resolve(__dirname, '../../../assets/fonts/cjk/NotoSansSC-VF.ttf')).then(buffer => fontkit.create(buffer)).catch(() => null);
    return fallbackPromise;
}

function wrapByWidth(text, width, measure, { office = false } = {}) {
    const lines = [];
    for (const paragraph of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
        let line = '';
        const tokens = office
            ? paragraph.match(/(?:[A-Za-z0-9]+(?:[.,/+-][A-Za-z0-9]+)*(?:\+\+|#|(?<=\d)[ \t]*(?:万元|亿元|元|万|亿|%|年|月|日|周|人|项|个|路|台|套))?|.)[，。！？、；：）】》”’.,!?;:]*/gu) || []
            : paragraph.match(/\d+(?:[.,]\d+)*(?:万元|亿元|元|万|亿|%|年|月|日|人|项|个)?|[a-zA-Z]+|./gu) || [];
        for (const token of tokens) {
            const pieces = measure(token) > width ? Array.from(token) : [token];
            for (const piece of pieces) {
                if (line && measure(line + piece) > width) { lines.push(line); line = ''; }
                line += piece;
            }
        }
        lines.push(line);
    }
    return lines;
}

async function createTextMetrics(presentation = {}, { assetResolver } = {}) {
    const fallback = await fallbackFont();
    const fonts = new Map();
    for (const role of ['heading', 'body']) {
        const family = presentation.theme?.fonts?.[role];
        let font = fallback;
        const ref = presentation.theme?.fontAssets?.[role];
        if (ref && assetResolver) {
            try { const asset = await assetResolver(ref); if (asset?.buffer) font = fontkit.create(asset.buffer); } catch (_) { /* 缺失字体沿用受控中文回退，质量检查仍保留字体风险。 */ }
        }
        if (family) fonts.set(family, font);
    }
    function measure(text, size, family) {
        const font = fonts.get(family) || fallback;
        if (!font) return Array.from(text).reduce((width, character) => width + (character.charCodeAt(0) <= 255 ? 0.58 : 1) * size, 0);
        return font.layout(String(text)).positions.reduce((width, position) => width + position.xAdvance, 0) * size / font.unitsPerEm;
    }
    function lines(element) {
        const size = Number(element.style?.fontSize || 24);
        return wrapByWidth(element.content?.text || '', Math.max(1, (element.width - Number(element.style?.padding || 0) * 2) * 0.97), text => measure(text, size, element.style?.fontFamily));
    }
    return { measured: Boolean(fallback), measure, lines };
}

async function fitDesignPresentation(content, options = {}) {
    const shouldFit = slide => options.preserveVisible || String(slide.layoutId).startsWith('design-');
    if (!content.slides?.some(shouldFit)) return content;
    const metrics = await createTextMetrics(content, options);
    const next = JSON.parse(JSON.stringify(content));
    const profile = content.metadata?.productionProfile || options.productionProfile || null;
    const bodyMin = profile?.minimumBodyFontPt
        ? Math.max(12, Math.min(48, Math.ceil(Number(profile.minimumBodyFontPt) / 0.75)))
        : 24;
    const titleMin = Math.max(36, bodyMin + 4);
    const titleFloor = Math.max(26, bodyMin);
    const { diagramScene } = require('../../../client/chat/presentation-graphics');
    for (const slide of next.slides.filter(shouldFit)) {
        for (const element of slide.elements.filter(element => element.type === 'text' && !element.locked)) {
            const minimum = element.id === 'title' ? titleMin : bodyMin;
            if (Number(element.style?.fontSize || 0) < minimum) element.style.fontSize = minimum;
            const overflowsHeight = () => metrics.lines(element).length * element.style.fontSize * element.style.lineHeight + element.style.padding * 2 > element.height;
            const hasOrphan = () => String(element.content?.text || '').split('\n').some(paragraph => {
                const wrapped = metrics.lines({ ...element, content: { text: paragraph } });
                return wrapped.length > 1 && Array.from(wrapped[wrapped.length - 1].trim()).length < 3;
            });
            while (element.style.fontSize > minimum && (overflowsHeight() || (element.style.fontSize > minimum + 2 && hasOrphan()))) {
                element.style.fontSize--;
            }
            // 长标题或 4:3 画幅下标题仍溢出时，温和下探至 titleFloor（不低于正文下限且 >=26px）避免整稿 422 失败。
            if (element.id === 'title' && overflowsHeight()) {
                while (element.style.fontSize > titleFloor && overflowsHeight()) element.style.fontSize--;
            }
        }
        for (const diagram of slide.elements.filter(element => element.type === 'diagram' && element.visible && !element.locked)) {
            const fitsDiagram = () => {
                const scene = diagramScene(diagram);
                return scene.nodes.every(node => {
                    const proxy = { width: node.width, content: { text: node.label }, style: { fontSize: diagram.style.fontSize, fontFamily: next.theme.fonts.body, padding: 6 } };
                    return metrics.lines(proxy).length * diagram.style.fontSize * 1.3 + 12 <= node.height + 2;
                });
            };
            while (Number(diagram.style?.fontSize || 24) > 14 && !fitsDiagram()) diagram.style.fontSize--;
        }
        for (const table of slide.elements.filter(element => element.type === 'table' && element.visible && !element.locked)) {
            const rows = [table.columns, ...table.rows];
            const colWidth = table.width / Math.max(1, table.columns.length);
            const rowHeight = table.height / Math.max(1, rows.length);
            const fitsTable = () => {
                const style = { fontFamily: next.theme.fonts.body, fontSize: table.style.fontSize, padding: 8 };
                return !rows.some(row => row.some(cell => metrics.lines({ width: colWidth, content: { text: cell }, style }).length * style.fontSize * 1.25 + 5 > rowHeight));
            };
            while (Number(table.style?.fontSize || 24) > 14 && !fitsTable()) table.style.fontSize--;
        }
    }
    return next;
}

module.exports = { createTextMetrics, fitDesignPresentation, wrapByWidth };
