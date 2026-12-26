'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const fontkit = require('@pdf-lib/fontkit');

const FALLBACK_FONT_PATH = path.resolve(__dirname, '../../../assets/fonts/cjk/NotoSansSC-VF.ttf');
const WEIGHT_FALLBACK_RATIO = 1.05;
let fallbackPromise;
let fallbackFontSyncCache;
const variantCache = new WeakMap();

async function fallbackFont() {
    if (fallbackFontSyncCache !== undefined) return fallbackFontSyncCache;
    fallbackPromise ||= fsp.readFile(FALLBACK_FONT_PATH)
        .then(buffer => {
            const font = fontkit.create(buffer);
            fallbackFontSyncCache = font;
            return font;
        })
        .catch(() => {
            fallbackFontSyncCache = null;
            return null;
        });
    return fallbackPromise;
}

function fallbackFontSync() {
    if (fallbackFontSyncCache !== undefined) return fallbackFontSyncCache;
    try {
        fallbackFontSyncCache = fontkit.create(fs.readFileSync(FALLBACK_FONT_PATH));
    } catch (_) {
        fallbackFontSyncCache = null;
    }
    return fallbackFontSyncCache;
}

function fontForWeight(font, weight) {
    if (!font) return { font: null, scale: 1 };
    const numericWeight = Number(weight || 400);
    if (!Number.isFinite(numericWeight) || numericWeight < 600) return { font, scale: 1 };
    if (font.variationAxes && font.variationAxes.wght && typeof font.getVariation === 'function') {
        const clamped = Math.max(font.variationAxes.wght.min || 100, Math.min(font.variationAxes.wght.max || 900, Math.round(numericWeight)));
        let byWeight = variantCache.get(font);
        if (!byWeight) { byWeight = new Map(); variantCache.set(font, byWeight); }
        if (!byWeight.has(clamped)) {
            try {
                byWeight.set(clamped, font.getVariation({ wght: clamped }));
            } catch (_) {
                byWeight.set(clamped, null);
            }
        }
        const varied = byWeight.get(clamped);
        if (varied) return { font: varied, scale: 1 };
    }
    return { font, scale: WEIGHT_FALLBACK_RATIO };
}

function measureWithFont(font, text, size, weight = 400) {
    if (!font) return Array.from(String(text || '')).reduce((width, character) => width + (character.charCodeAt(0) <= 255 ? 0.58 : 1) * size, 0);
    const resolved = fontForWeight(font, weight);
    const active = resolved.font;
    return active.layout(String(text || '')).positions.reduce((width, position) => width + position.xAdvance, 0) * size / active.unitsPerEm * resolved.scale;
}

function buildMetricsObject(fallback, fonts) {
    function measure(text, size, family, weight = 400) {
        const font = fonts.get(family) || fallback;
        return measureWithFont(font, text, size, weight);
    }
    function lines(element) {
        const size = Number(element.style?.fontSize || 24);
        const weight = Number(element.style?.fontWeight || 400);
        return wrapByWidth(element.content?.text || '', Math.max(1, (element.width - Number(element.style?.padding || 0) * 2) * 0.97), text => measure(text, size, element.style?.fontFamily, weight));
    }
    return { measured: Boolean(fallback), measure, lines };
}

function createSyncTextMetrics(presentation = {}) {
    const fallback = fallbackFontSync();
    const fonts = new Map();
    for (const role of ['heading', 'body']) {
        const family = presentation.theme?.fonts?.[role];
        if (family) fonts.set(family, fallback);
    }
    return buildMetricsObject(fallback, fonts);
}

function wrapByWidth(text, width, measure, { office = false } = {}) {
    const lines = [];
    const tokenPattern = office
        ? /(?:[A-Za-z0-9]+(?:[.,/+-][A-Za-z0-9]+)*(?:\+\+|#|(?<=\d)[ \t]*(?:万元|亿元|元|万|亿|%|年|月|日|周|人|项|个|路|台|套))?|.)[，。！？、；：）」』】》”’.,!?;:\]]*/gu
        : /(?:\d+(?:[.,]\d+)*(?:万元|亿元|元|万|亿|%|年|月|日|周|人|项|个|路|台|套)?|[a-zA-Z]+|.)[，。！？、；：）」』】》”’.,!?;:\]]*/gu;
    for (const paragraph of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
        let line = '';
        const tokens = paragraph.match(tokenPattern) || [];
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

const fontAssetCache = new Map();
const MAX_FONT_ASSET_CACHE = 8;

async function createTextMetrics(presentation = {}, { assetResolver } = {}) {
    const fallback = await fallbackFont();
    const fonts = new Map();
    for (const role of ['heading', 'body']) {
        const family = presentation.theme?.fonts?.[role];
        let font = fallback;
        const ref = presentation.theme?.fontAssets?.[role];
        if (ref && assetResolver) {
            if (fontAssetCache.has(ref)) {
                font = fontAssetCache.get(ref);
            } else {
                try {
                    const asset = await assetResolver(ref);
                    if (asset?.buffer) {
                        font = fontkit.create(asset.buffer);
                        if (fontAssetCache.size >= MAX_FONT_ASSET_CACHE) fontAssetCache.delete(fontAssetCache.keys().next().value);
                        fontAssetCache.set(ref, font);
                    }
                } catch (_) { /* 缺失字体沿用受控中文回退，质量检查仍保留字体风险。 */ }
            }
        }
        if (family) fonts.set(family, font);
    }
    return buildMetricsObject(fallback, fonts);
}

async function fitDesignPresentation(content, options = {}) {
    const shouldFit = slide => options.preserveVisible || String(slide.layoutId).startsWith('design-');
    if (!content.slides?.some(shouldFit)) return content;
    const metrics = options.metrics || await createTextMetrics(content, options);
    const next = JSON.parse(JSON.stringify(content));
    const profile = content.metadata?.productionProfile || options.productionProfile || null;
    const strictMinPx = profile?.minimumBodyFontPt
        ? Math.max(12, Math.min(48, Math.ceil(Number(profile.minimumBodyFontPt) / 0.75)))
        : 0;
    const bodyPreferred = strictMinPx || 24;
    const titleMin = Math.max(34, bodyPreferred + 4);
    const titleFloor = Math.max(26, strictMinPx || 26);
    const compactSlotRe = /^(?:label\d+|caption|quad\d+|pillar\d+|layer\d+|item\d+)$/;
    const denseLayouts = new Set(['design-grid-cards', 'design-icon-pillars', 'design-matrix-2x2', 'design-pyramid-layers', 'design-funnel-cycle', 'design-kpi-chart-split']);
    const { diagramScene } = require('../../../client/chat/presentation-graphics');
    for (const slide of next.slides.filter(shouldFit)) {
        const isDenseLayout = denseLayouts.has(String(slide.layoutId || ''));
        for (const element of slide.elements.filter(element => element.type === 'text' && !element.locked)) {
            const isTitle = element.id === 'title';
            const isMetricValue = /^value\d+$/.test(element.id);
            const isDenseText = isDenseLayout || compactSlotRe.test(element.id);
            const isStandardCardOrCol = /^design-(?:three-card|two-column|comparison|risk-actions|executive-summary)$/.test(String(slide.layoutId || ''));
            const originalSize = Number(element.style?.fontSize || 24);
            const preferredMin = isTitle ? titleMin
                : isMetricValue ? Math.max(26, strictMinPx || 26)
                    : isDenseText ? (strictMinPx || Math.min(originalSize, 18))
                        : bodyPreferred;
            // 多栏/三栏卡片保持 >=24px(18pt) 首选下限，超密时优先交由编译器降级为正文版式或拆页，避免窄卡里塞满小字墙
            const emergencyMin = isTitle ? titleFloor
                : isMetricValue ? Math.max(22, strictMinPx || 22)
                    : isDenseText ? (strictMinPx || 16)
                        : isStandardCardOrCol ? (strictMinPx || Math.min(originalSize, 22))
                            : (strictMinPx || 18);
            if (!isDenseText && !isMetricValue && Number(element.style?.fontSize || 0) < preferredMin) {
                element.style.fontSize = preferredMin;
            }
            const overflowsHeight = () => metrics.lines(element).length * element.style.fontSize * element.style.lineHeight + element.style.padding * 2 > element.height;
            const hasOrphan = () => String(element.content?.text || '').split('\n').some(paragraph => {
                const wrapped = metrics.lines({ ...element, content: { text: paragraph } });
                return wrapped.length > 1 && Array.from(wrapped[wrapped.length - 1].trim()).length < 3;
            });
            // KPI 大数字优先保证单行显示，避免 "+128.4\n%" 断行
            if (isMetricValue) {
                while (element.style.fontSize > emergencyMin && (metrics.lines(element).length > 1 || overflowsHeight())) {
                    element.style.fontSize--;
                }
                continue;
            }
            // 第一阶段：温和缩字至首选可读下限（兼顾孤字避让）
            while (element.style.fontSize > preferredMin && (overflowsHeight() || (element.style.fontSize > preferredMin + 2 && hasOrphan()))) {
                element.style.fontSize--;
            }
            // 第二阶段：仍轻度溢出时先轻微收紧行距（保留较大字号）
            if (overflowsHeight() && Number(element.style?.lineHeight || 1.32) > 1.24) {
                for (const lh of [1.28, 1.24]) {
                    if (!overflowsHeight()) break;
                    if (Number(element.style.lineHeight) > lh) element.style.lineHeight = lh;
                }
            }
            // 第三阶段：仍溢出时下探至应急可读下限（正文 >=18px/13.5pt，紧凑卡 >=16px/12pt，长标题 >=26px）
            if (overflowsHeight()) {
                while (element.style.fontSize > emergencyMin && overflowsHeight()) element.style.fontSize--;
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

module.exports = { createTextMetrics, createSyncTextMetrics, fitDesignPresentation, wrapByWidth, WEIGHT_FALLBACK_RATIO };
