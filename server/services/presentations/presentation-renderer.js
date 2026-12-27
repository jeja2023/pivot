'use strict';

/** 受控 PPT IR 渲染器：PPTX、PDF 与 PNG 均从同一份已校验 IR 生成。 */
const PptxGenJS = require('pptxgenjs');
const JSZip = require('jszip');
const { PDFDocument, rgb, degrees, pushGraphicsState, popGraphicsState, rectangle, clip, endPath } = require('pdf-lib');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');
const { createCjkFontkit, getCjkFontBufferAsync, FONT_SUBSET_NAME } = require('../document-rendering/cjk-fonts');
const sharp = require('sharp');
const graphics = require('../../../client/chat/presentation-graphics');
const { contrast } = require('../../../client/chat/presentation-colors');
const geometry = require('./presentation-geometry');
const patterns = require('./presentation-patterns');
const icons = require('./presentation-icons');
const { normalizePresentation } = require('./presentation-schema');

const PRESENTATION_RENDERER_VERSION = 'ppt-studio-2.1.0';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const PDF_MIME = 'application/pdf';
const PNG_MIME = 'image/png';

function hexToRgb(color) {
    const normalized = String(color || '#000000').replace('#', '');
    return {
        r: Number.parseInt(normalized.slice(0, 2), 16) / 255,
        g: Number.parseInt(normalized.slice(2, 4), 16) / 255,
        b: Number.parseInt(normalized.slice(4, 6), 16) / 255
    };
}

function pptColor(color) {
    return String(color || '#000000').replace('#', '');
}

function escapeXml(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function elementFontSizePx(element) {
    return Number(element.style?.fontSize || 18);
}

const { mixHex } = require('./smart-layouts/grid');

function tableRowFill(style, rowIndex) {
    if (rowIndex === 0) return style.headerFill;
    const base = style.cellFill || '#FFFFFF';
    if (rowIndex % 2 === 1) return base;
    const isDarkCell = contrast(base, '#FFFFFF') >= 4.5;
    return mixHex(base, isDarkCell ? '#FFFFFF' : '#000000', isDarkCell ? 0.045 : 0.03);
}

function themedChartElement(element, slideBg, theme, templateId) {
    const baseBg = slideBg || theme?.colors?.background || '#FFFFFF';
    const isDark = contrast(baseBg, '#FFFFFF') >= 4.5;
    const baseTheme = templateId ? require('./themes').getTheme(templateId) : null;
    const resolved = baseTheme ? require('./themes/tones').resolveThemePaletteForTone(baseTheme, isDark ? 'dark' : 'light') : null;
    const palette = resolved && ((contrast(resolved.surface, '#FFFFFF') >= 4.5) === isDark) ? resolved : null;
    if (!isDark) {
        return {
            ...element,
            options: {
                background: palette?.surfaceAlt || '#FFFFFF',
                textColor: theme?.colors?.text || '#1F2937',
                gridColor: palette?.rule || '#E4E7EC',
                ...(element.options || {})
            }
        };
    }
    return {
        ...element,
        options: {
            background: palette?.surfaceAlt || mixHex(baseBg, '#FFFFFF', 0.055),
            textColor: theme?.colors?.text || '#F1F5F9',
            gridColor: palette?.rule || mixHex(baseBg, '#FFFFFF', 0.16),
            ...(element.options || {})
        }
    };
}

const createChartSvg = graphics.chartSvg;

function rawDataUri(asset) {
    if (!asset?.buffer || !asset?.mimeType) return '';
    return 'data:' + asset.mimeType + ';base64,' + Buffer.from(asset.buffer).toString('base64');
}

function mediaExtension(mimeType, fallback = 'mp4') {
    const type = String(mimeType || '').toLowerCase();
    if (type.includes('mpeg')) return 'mp3';
    if (type.includes('wav')) return 'wav';
    if (type.includes('ogg')) return 'ogg';
    if (type.includes('webm')) return 'webm';
    if (type.includes('quicktime')) return 'mov';
    return fallback;
}

const diagramSvg = graphics.diagramSvg;

function transitionXml(transition) {
    if (!transition || transition.type === 'none') return '';
    const speed = transition.durationMs <= 400 ? 'fast' : transition.durationMs >= 1200 ? 'slow' : 'med';
    const directionMap = { left: 'l', right: 'r', up: 'u', down: 'd', in: 'in', out: 'out' };
    const type = transition.type;
    const requested = String(transition.direction || '').toLowerCase();
    const allowed = type === 'split' ? ['in', 'out'] : ['left', 'right', 'up', 'down'];
    const direction = allowed.includes(requested) ? directionMap[requested] : '';
    const inner = type === 'fade' ? '<p:fade/>' : type === 'split' ? '<p:split' + (direction ? ' dir="' + direction + '"' : '') + '/>' : '<p:' + type + (direction ? ' dir="' + direction + '"' : '') + '/>';
    return '<p:transition spd="' + speed + '" advClick="1">' + inner + '</p:transition>';
}

function exportedAnimationName(element) {
    return 'pivotAnim_' + String(element?.id || '').replace(/[^A-Za-z0-9_-]/g, '_');
}

function animationFilter(type) {
    return ({ fade: 'fade', zoom: 'zoom', wipe: 'wipe', fly: 'fly' })[String(type || '')] || '';
}

function animationPresetId(type) {
    return ({ fade: 10, zoom: 24, wipe: 23, fly: 12 })[String(type || '')] || 0;
}

function animationTimingXml(animations) {
    if (!animations.length) return '';
    let nextId = 3;
    const items = animations.map((animation, index) => {
        const outerId = nextId++; const innerId = nextId++; const effectId = nextId++; const setId = nextId++; const behaviorId = nextId++;
        const delay = Math.max(0, Math.min(10000, Number(animation.delayMs) || 0));
        const duration = Math.max(100, Math.min(10000, Number(animation.durationMs) || 500));
        const filter = animationFilter(animation.type);
        const presetId = animationPresetId(animation.type);
        return '<p:par><p:cTn id="' + outerId + '" fill="hold"><p:stCondLst><p:cond delay="' + (index === 0 ? 'indefinite' : '0') + '"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="' + innerId + '" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="' + effectId + '" presetID="' + presetId + '" presetClass="entr" presetSubtype="0" fill="hold" grpId="0" nodeType="clickEffect"><p:stCondLst><p:cond delay="' + delay + '"/></p:stCondLst><p:childTnLst><p:set><p:cBhvr><p:cTn id="' + setId + '" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="' + animation.shapeId + '"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set><p:animEffect transition="in" filter="' + filter + '"><p:cBhvr><p:cTn id="' + behaviorId + '" dur="' + duration + '"/><p:tgtEl><p:spTgt spid="' + animation.shapeId + '"/></p:tgtEl></p:cBhvr></p:animEffect></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>';
    }).join('');
    const builds = animations.map(animation => '<p:bldP spid="' + animation.shapeId + '" grpId="0"/>').join('');
    return '<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>' + items + '</p:childTnLst></p:cTn><p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst><p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst><p:bldLst>' + builds + '</p:bldLst></p:timing>';
}

function exportedAnimationTargets(xml, slide) {
    const idsByName = new Map();
    const matcher = /<p:cNvPr\s+id="(\d+)"\s+name="(pivotAnim_[A-Za-z0-9_-]+)"/g;
    let match;
    while ((match = matcher.exec(xml))) idsByName.set(match[2], match[1]);
    return (slide.elements || []).filter(element => element.visible && element.animation?.type && element.animation.type !== 'none')
        .map(element => ({ ...element.animation, shapeId: idsByName.get(exportedAnimationName(element)) }))
        .filter(animation => animation.shapeId && animationFilter(animation.type));
}

async function applyPptxMotion(buffer, presentation) {
    const needsMotion = presentation.slides.some(slide => (slide.transition?.type && slide.transition.type !== 'none') || (slide.elements || []).some(element => element.visible && element.animation?.type && element.animation.type !== 'none'));
    if (!needsMotion) return buffer;
    const zip = await JSZip.loadAsync(buffer);
    const parser = new DOMParser();
    const serializer = new XMLSerializer();
    for (let index = 0; index < presentation.slides.length; index += 1) {
        const name = 'ppt/slides/slide' + (index + 1) + '.xml'; const file = zip.file(name); if (!file) continue;
        const xml = await file.async('string'); const slide = presentation.slides[index];
        const transition = transitionXml(slide.transition);
        const timing = animationTimingXml(exportedAnimationTargets(xml, slide));
        if (!transition && !timing) continue;
        const doc = parser.parseFromString(xml, 'application/xml');
        const root = doc.documentElement;
        if (!root) continue;
        for (const tag of ['p:transition', 'p:timing']) {
            const existing = [...root.childNodes].filter(node => node.nodeType === 1 && node.nodeName === tag);
            existing.forEach(node => root.removeChild(node));
        }
        const extLst = [...root.childNodes].find(node => node.nodeType === 1 && (node.localName === 'extLst' || node.nodeName === 'p:extLst')) || null;
        const nsAttr = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
        for (const snippet of [transition, timing].filter(Boolean)) {
            const wrapper = parser.parseFromString(`<root ${nsAttr}>${snippet}</root>`, 'application/xml');
            const node = wrapper.documentElement?.firstChild;
            if (!node) continue;
            const imported = doc.importNode ? doc.importNode(node, true) : node;
            root.insertBefore(imported, extLst);
        }
        zip.file(name, serializer.serializeToString(doc));
    }
    return await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

async function resolveDataUri(ref, assetResolver) {
    if (!ref || typeof assetResolver !== 'function') return '';
    const asset = await assetResolver(ref);
    if (!asset?.buffer || !asset?.mimeType) return '';
    // WebP/GIF 等对 pdf-lib 与 Office 的支持不一致；统一为 PNG，确保 PDF、
    // PNG 预览与 PPTX 的视觉结果一致。sharp 仅读取内存 Buffer，不接受外部路径。
    if (!/^image\/(?:png|jpe?g)$/i.test(asset.mimeType)) {
        const converted = await sharp(asset.buffer, { animated: false, limitInputPixels: 48_000_000 }).png().toBuffer();
        return `data:image/png;base64,${converted.toString('base64')}`;
    }
    return `data:${asset.mimeType};base64,${Buffer.from(asset.buffer).toString('base64')}`;
}

function svgCropPreserveAspectRatio(element) {
    if (element.fit === 'contain') return 'xMidYMid meet';
    if (element.fit === 'stretch') return 'none';
    const cx = Number(element.cropX ?? 50);
    const cy = Number(element.cropY ?? 50);
    const ax = cx < 33 ? 'xMin' : cx > 67 ? 'xMax' : 'xMid';
    const ay = cy < 33 ? 'YMin' : cy > 67 ? 'YMax' : 'YMid';
    return `${ax}${ay} slice`;
}

async function prepareImageBuffer(asset, element) {
    if (!asset?.buffer) return null;
    const fit = element.fit || 'cover';
    const cropX = Number.isFinite(Number(element.cropX)) ? Number(element.cropX) : 50;
    const cropY = Number.isFinite(Number(element.cropY)) ? Number(element.cropY) : 50;
    const scrim = Math.max(0, Math.min(0.85, Number(element.scrim || 0)));
    const isPngOrJpg = /^image\/(?:png|jpe?g)$/i.test(String(asset.mimeType || ''));
    const needsCrop = fit === 'cover' && (Math.abs(cropX - 50) > 0.5 || Math.abs(cropY - 50) > 0.5);
    if (!needsCrop && scrim <= 0 && isPngOrJpg) {
        return { buffer: asset.buffer, mimeType: asset.mimeType };
    }
    let pipeline = sharp(asset.buffer, { animated: false, limitInputPixels: 48_000_000 });
    const meta = (needsCrop || scrim > 0) ? await pipeline.metadata() : null;
    if (needsCrop && meta) {
        const iw = Number(meta.width || 0);
        const ih = Number(meta.height || 0);
        const targetRatio = Number(element.width || 1) / Math.max(1, Number(element.height || 1));
        if (iw > 0 && ih > 0) {
            const srcRatio = iw / ih;
            let cw = iw, ch = ih;
            if (srcRatio > targetRatio) cw = Math.max(1, Math.round(ih * targetRatio));
            else if (srcRatio < targetRatio) ch = Math.max(1, Math.round(iw / targetRatio));
            const left = Math.max(0, Math.min(iw - cw, Math.round((iw - cw) * (cropX / 100))));
            const top = Math.max(0, Math.min(ih - ch, Math.round((ih - ch) * (cropY / 100))));
            if (cw < iw || ch < ih) pipeline = pipeline.extract({ left, top, width: cw, height: ch });
        }
    }
    if (scrim > 0) {
        const w = Math.max(1, Math.round(meta?.width || element.width || 800));
        const h = Math.max(1, Math.round(meta?.height || element.height || 450));
        const overlaySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#0F172A" fill-opacity="${scrim.toFixed(2)}"/></svg>`;
        const basePng = await pipeline.png().toBuffer();
        const outMeta = await sharp(basePng).metadata();
        const scaledOverlay = outMeta.width !== w || outMeta.height !== h
            ? `<svg xmlns="http://www.w3.org/2000/svg" width="${outMeta.width}" height="${outMeta.height}"><rect width="${outMeta.width}" height="${outMeta.height}" fill="#0F172A" fill-opacity="${scrim.toFixed(2)}"/></svg>`
            : overlaySvg;
        return { buffer: await sharp(basePng).composite([{ input: Buffer.from(scaledOverlay), top: 0, left: 0 }]).png().toBuffer(), mimeType: 'image/png' };
    }
    return { buffer: await pipeline.png().toBuffer(), mimeType: 'image/png' };
}

function rotatedTopLeft(element) {
    const angle = Number(element.rotation || 0) * Math.PI / 180;
    const cx = element.width / 2;
    const cy = element.height / 2;
    return {
        left: element.x + cx - Math.cos(angle) * cx + Math.sin(angle) * cy,
        top: element.y + cy - Math.sin(angle) * cx - Math.cos(angle) * cy
    };
}

function computeTableRowHeights(rows, colWidths, totalHeight, fontSize, lineHeight, measureFn) {
    const equalHeight = totalHeight / Math.max(1, rows.length);
    const wrap = require('./presentation-text-metrics').wrapByWidth;
    const minHeights = rows.map(row => {
        let maxLines = 1;
        row.forEach((cell, colIndex) => {
            const usableW = Math.max(8, colWidths[colIndex] - 12);
            const wrapped = wrap(String(cell ?? ''), usableW, measureFn);
            if (wrapped.length > maxLines) maxLines = wrapped.length;
        });
        return Math.max(fontSize * 1.5 + 8, maxLines * fontSize * lineHeight + 10);
    });
    const totalMin = minHeights.reduce((sum, h) => sum + h, 0);
    if (totalMin <= totalHeight) {
        const extra = totalHeight - totalMin;
        return minHeights.map(h => h + extra / Math.max(1, rows.length));
    }
    if (minHeights.every(h => h <= equalHeight)) return rows.map(() => equalHeight);
    return minHeights.map(h => h * (totalHeight / totalMin));
}

async function slideSvg(slide, presentation, options = {}) {
    const metrics = await require('./presentation-text-metrics').createTextMetrics(presentation, options);
    const pieces = [`<rect x="0" y="0" width="${presentation.width}" height="${presentation.height}" fill="${slide.background.fill}"/>`];
    const backgroundData = await resolveDataUri(slide.background.imageAssetRef, options.assetResolver);
    if (backgroundData) pieces.push(`<image href="${backgroundData}" x="0" y="0" width="${presentation.width}" height="${presentation.height}" opacity="${slide.background.opacity}" preserveAspectRatio="xMidYMid slice"/>`);
    if (slide.background.pattern && slide.background.pattern !== 'none') {
        const pat = patterns.patternSvgFragment(slide.background.pattern, presentation.width, presentation.height, {
            fill: slide.background.fill,
            accent: presentation.theme?.colors?.accent || presentation.theme?.colors?.primary,
            idPrefix: `pat_${slide.id}`
        });
        if (pat) pieces.push(pat);
    }
    let previous;
    const wrap = body => `<svg xmlns="http://www.w3.org/2000/svg" width="${presentation.width}" height="${presentation.height}" viewBox="0 0 ${presentation.width} ${presentation.height}">${body}</svg>`;
    function finishLayer() {
        if (options.layers && pieces.length) options.layers.push({ svg: wrap(pieces.splice(0).join('')), item: previous });
    }
    for (const element of slide.elements.filter(item => item.visible)) {
        finishLayer();
        previous = element;
        if (element.iconId && icons.hasIcon(element.iconId)) {
            const iconSize = Math.min(28, Math.max(16, Math.round(Math.min(element.width, element.height) * 0.45)));
            const iconColor = element.style?.color || element.style?.stroke || presentation.theme?.colors?.primary || '#0F3D5E';
            const group = icons.iconInlineGroup(element.iconId, { x: element.x + 8, y: element.y + 8, size: iconSize, color: iconColor });
            if (group) pieces.push(group);
        }
        if (element.type === 'shape') {
            const svg = geometry.shapeSvg(element).replace(/^<svg[^>]*>|<\/svg>$/g, '');
            pieces.push(`<g transform="translate(${element.x} ${element.y}) rotate(${element.rotation} ${element.width / 2} ${element.height / 2})">${svg}</g>`);
            continue;
        }
        if (element.type === 'image') {
            const data = await resolveDataUri(element.assetRef, options.assetResolver);
            if (data) {
                const rot = element.rotation ? ` transform="rotate(${element.rotation} ${element.x + element.width / 2} ${element.y + element.height / 2})"` : '';
                pieces.push(`<image href="${data}" x="${element.x}" y="${element.y}" width="${element.width}" height="${element.height}" opacity="${element.opacity}" preserveAspectRatio="${svgCropPreserveAspectRatio(element)}"${rot}/>`);
                if (Number(element.scrim || 0) > 0) {
                    pieces.push(`<rect x="${element.x}" y="${element.y}" width="${element.width}" height="${element.height}" fill="#0F172A" fill-opacity="${Math.min(0.85, Number(element.scrim)).toFixed(2)}"${rot}/>`);
                }
            }
            continue;
        }
        const EMOJI_ICON_MAP = {
            '💡': { id: 'lightbulb', color: '#D8A23A' },
            '🎯': { id: 'target', color: '#C84A4A' },
            '✦': { id: 'sparkles', color: '#1F5EA8' },
            '★': { id: 'award', color: '#D8A23A' },
            '☑': { id: 'check-circle-2', color: '#2E8B57' },
            '□': { id: 'layers', color: '#94A3B8' },
            '🚀': { id: 'rocket', color: '#1F5EA8' },
            '📌': { id: 'flag', color: '#17A8C7' },
            '⚠️': { id: 'alert-triangle', color: '#D8A23A' },
            '🛡️': { id: 'shield-check', color: '#7A5AF8' }
        };

        if (element.type === 'media') {
            const poster = await resolveDataUri(element.posterAssetRef, options.assetResolver);
            if (poster) pieces.push('<image href="' + poster + '" x="' + element.x + '" y="' + element.y + '" width="' + element.width + '" height="' + element.height + '" preserveAspectRatio="xMidYMid meet"/>');
            pieces.push('<rect x="' + element.x + '" y="' + element.y + '" width="' + element.width + '" height="' + element.height + '" rx="10" fill="' + (poster ? '#000000' : '#0F172A') + '" fill-opacity="' + (poster ? '0.22' : '1') + '" stroke="#64748B"/>');
            const centerX = element.x + element.width / 2;
            const centerY = element.y + element.height / 2;
            if (element.mediaType === 'audio') {
                pieces.push(`<g transform="translate(${centerX - 50}, ${centerY - 12})"><polygon points="11,5 6,9 2,9 2,15 6,15 11,19 11,5" fill="#FFFFFF"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round"/></g>`);
                pieces.push(`<text x="${centerX + 8}" y="${centerY + 7}" text-anchor="middle" font-family="Microsoft YaHei, sans-serif" font-size="20" font-weight="600" fill="#FFFFFF">音频媒体</text>`);
            } else {
                pieces.push(`<g transform="translate(${centerX - 50}, ${centerY - 12})"><polygon points="5,3 19,12 5,21" fill="#FFFFFF"/></g>`);
                pieces.push(`<text x="${centerX + 8}" y="${centerY + 7}" text-anchor="middle" font-family="Microsoft YaHei, sans-serif" font-size="20" font-weight="600" fill="#FFFFFF">视频媒体</text>`);
            }
            continue;
        }
        if (element.type === 'attachment') {
            pieces.push('<rect x="' + element.x + '" y="' + element.y + '" width="' + element.width + '" height="' + element.height + '" rx="8" fill="#F8FAFC" stroke="#64748B"/>');
            pieces.push(`<g transform="translate(${element.x + 14}, ${element.y + 11})"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" fill="none" stroke="#1E293B" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></g>`);
            pieces.push('<text x="' + (element.x + 40) + '" y="' + (element.y + 28) + '" font-family="Microsoft YaHei, sans-serif" font-size="16" fill="#1E293B">' + escapeXml(element.filename) + '</text>');
            continue;
        }
        if (element.type === 'diagram') {
            const diagram = diagramSvg(element);
            pieces.push('<g transform="translate(' + element.x + ' ' + element.y + ')">' + diagram.replace(/^<svg[^>]*>|<\/svg>$/g, '') + '</g>');
            continue;
        }
        if (element.type === 'chart') {
            const chart = createChartSvg(themedChartElement(element, slide.background?.fill, presentation.theme, presentation.template?.id), element.width, element.height);
            pieces.push(`<g transform="translate(${element.x} ${element.y})">${chart.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>`);
            continue;
        }
        if (element.type === 'table') {
            const rows = [element.columns, ...element.rows];
            const columnWidth = element.width / Math.max(1, element.columns.length);
            const colWidths = element.columns.map(() => columnWidth);
            const rowHeights = computeTableRowHeights(rows, colWidths, element.height, element.style.fontSize, 1.25, value => metrics.measure(value, element.style.fontSize, presentation.theme?.fonts?.body, 400));
            const safeTableId = String(element.id || 'tbl').replace(/[^A-Za-z0-9_-]/g, '_');
            let rowY = element.y;
            rows.forEach((row, rowIndex) => {
                const rowHeight = rowHeights[rowIndex];
                row.forEach((cell, columnIndex) => {
                    const x = element.x + columnIndex * columnWidth;
                    const y = rowY;
                    const header = rowIndex === 0;
                    const clipId = `clip_${safeTableId}_${rowIndex}_${columnIndex}`;
                    const cellPadX = Math.min(14, Math.max(8, Math.floor(columnWidth * 0.08)));
                    const lineStep = element.style.fontSize * 1.25;
                    pieces.push(`<rect x="${x}" y="${y}" width="${columnWidth}" height="${rowHeight}" fill="${tableRowFill(element.style, rowIndex)}" stroke="${element.style.borderColor}"/>`);
                    const lines = require('./presentation-text-metrics').wrapByWidth(String(cell ?? ''), Math.max(8, columnWidth - cellPadX * 2), value => metrics.measure(value, element.style.fontSize, presentation.theme?.fonts?.body, header ? 700 : 400));
                    const textSpan = Math.max(0, lines.length - 1) * lineStep + element.style.fontSize * 0.78;
                    const startY = y + Math.max(element.style.fontSize + 4, (rowHeight - textSpan) / 2 + element.style.fontSize * 0.76);
                    pieces.push(`<defs><clipPath id="${clipId}"><rect x="${x + 2}" y="${y + 2}" width="${Math.max(1, columnWidth - 4)}" height="${Math.max(1, rowHeight - 4)}"/></clipPath></defs>`);
                    pieces.push(`<g clip-path="url(#${clipId})">${lines.map((line, lineIndex) => `<text x="${x + cellPadX}" y="${startY + lineIndex * lineStep}" font-family="Microsoft YaHei, Noto Sans SC, sans-serif" font-size="${element.style.fontSize}" font-weight="${header ? '700' : '400'}" fill="${header ? element.style.headerColor : element.style.cellColor}">${escapeXml(line)}</text>`).join('')}</g>`);
                });
                rowY += rowHeight;
            });
            continue;
        }
        const lines = metrics.lines(element);
        const align = element.style.align === 'center' ? 'middle' : element.style.align === 'right' ? 'end' : 'start';
        const pad = Number(element.style.padding || 0);
        const fontSize = Number(element.style.fontSize || 16);
        const lineStep = fontSize * Number(element.style.lineHeight || 1.25);
        const textSpan = Math.max(0, lines.length - 1) * lineStep + fontSize * 0.78;
        const availH = Math.max(0, Number(element.height || 0) - pad * 2);
        const textX = element.style.align === 'center' ? element.x + element.width / 2 : element.style.align === 'right' ? element.x + element.width - pad : element.x + pad;
        const startY = element.style.verticalAlign === 'middle'
            ? element.y + pad + (availH - textSpan) / 2 + fontSize * 0.76
            : element.style.verticalAlign === 'bottom'
                ? element.y + element.height - pad - Math.max(0, lines.length - 1) * lineStep - fontSize * 0.2
                : element.y + pad + fontSize;
        const weight = element.style.fontWeight >= 600 ? '700' : '400';
        const hasIcons = lines.some(l => Object.keys(EMOJI_ICON_MAP).some(k => l.includes(k)));
        if (!hasIcons) {
            pieces.push(`<text x="${textX}" y="${startY}" text-anchor="${align}" font-family="${escapeXml(element.style.fontFamily)}, Microsoft YaHei, Noto Sans SC, sans-serif" font-size="${element.style.fontSize}" font-weight="${weight}" fill="${element.style.color}" transform="rotate(${element.rotation} ${element.x + element.width / 2} ${element.y + element.height / 2})">${lines.map((line, index) => `<tspan x="${textX}" dy="${index ? element.style.fontSize * element.style.lineHeight : 0}">${escapeXml(line || ' ')}</tspan>`).join('')}</text>`);
        } else {
            lines.forEach((line, index) => {
                const lineY = startY + index * element.style.fontSize * element.style.lineHeight;
                let foundKey = null;
                for (const k of Object.keys(EMOJI_ICON_MAP)) {
                    if (line.trim().startsWith(k)) { foundKey = k; break; }
                }
                if (foundKey) {
                    const iconDef = EMOJI_ICON_MAP[foundKey];
                    const cleanText = line.replace(foundKey, '').trim();
                    const iconSize = Math.round(element.style.fontSize * 0.95);
                    const iconY = lineY - element.style.fontSize * 0.82;
                    const group = icons.hasIcon(iconDef.id) ? icons.iconInlineGroup(iconDef.id, { x: textX, y: iconY, size: iconSize, color: iconDef.color }) : '';
                    if (group) pieces.push(group);
                    pieces.push(`<text x="${textX + element.style.fontSize * 1.35}" y="${lineY}" text-anchor="${align}" font-family="${escapeXml(element.style.fontFamily)}, Microsoft YaHei, Noto Sans SC, sans-serif" font-size="${element.style.fontSize}" font-weight="${weight}" fill="${element.style.color}">${escapeXml(cleanText)}</text>`);
                } else {
                    pieces.push(`<text x="${textX}" y="${lineY}" text-anchor="${align}" font-family="${escapeXml(element.style.fontFamily)}, Microsoft YaHei, Noto Sans SC, sans-serif" font-size="${element.style.fontSize}" font-weight="${weight}" fill="${element.style.color}">${escapeXml(line)}</text>`);
                }
            });
        }
    }
    finishLayer();
    return wrap(pieces.join(''));
}

async function renderPng(presentation, options = {}) {
    const slideIndex = Math.max(0, Math.min(Number.parseInt(options.slideIndex, 10) || 0, presentation.slides.length - 1));
    const svg = await slideSvg(presentation.slides[slideIndex], presentation, options);
    const density = options.imageQuality === 'high' ? 144 : 72;
    return sharp(Buffer.from(svg), { density }).png({ compressionLevel: 9 }).toBuffer();
}

async function loadPresentationPdfFonts(pdf, presentation, options = {}) {
    const fontBuffer = await getCjkFontBufferAsync();
    pdf.registerFontkit(createCjkFontkit());
    const fallback = await pdf.embedFont(fontBuffer, { subset: true, customName: FONT_SUBSET_NAME });
    const load = async ref => {
        if (!ref || typeof options.assetResolver !== 'function') return null;
        try { const asset = await options.assetResolver(ref); return asset?.buffer ? await pdf.embedFont(asset.buffer, { subset: true }) : null; } catch (_) { return null; }
    };
    const heading = await load(presentation.theme.fontAssets?.heading) || fallback;
    const body = await load(presentation.theme.fontAssets?.body) || heading || fallback;
    return { fallback, heading, body };
}

function pdfFontForElement(fonts, presentation, element) {
    return element?.style?.fontFamily === presentation.theme.fonts.heading ? fonts.heading : element?.style?.fontFamily === presentation.theme.fonts.body ? fonts.body : fonts.fallback;
}

function drawPdfText(page, font, text, element, pdfHeight) {
    const size = Math.max(6, elementFontSizePx(element) * 0.75);
    const pad = Number(element.style?.padding || 0) * 0.75;
    const maxWidth = Math.max(1, element.width * 0.75 - pad * 2);
    const lines = require('./presentation-text-metrics').wrapByWidth(text, maxWidth, value => font.widthOfTextAtSize(value, size));
    const color = hexToRgb(element.style.color);
    const angleRad = Number(element.rotation || 0) * Math.PI / 180;
    const centerX = (element.x + element.width / 2) * 0.75;
    const centerY = pdfHeight - (element.y + element.height / 2) * 0.75;
    const cos = Math.cos(-angleRad);
    const sin = Math.sin(-angleRad);
    const lineStepPt = size * Number(element.style.lineHeight || 1.25);
    const textSpanPt = Math.max(0, lines.length - 1) * lineStepPt + size * 0.78;
    const availHPt = Math.max(0, element.height * 0.75 - pad * 2);
    const topOffsetPt = element.style.verticalAlign === 'middle'
        ? pad + (availHPt - textSpanPt) / 2 + size * 0.76
        : element.style.verticalAlign === 'bottom'
            ? element.height * 0.75 - pad - Math.max(0, lines.length - 1) * lineStepPt - size * 0.2
            : pad + size;
    lines.forEach((line, index) => {
        const rawY = pdfHeight - (element.y * 0.75 + topOffsetPt + index * lineStepPt);
        let rawX = element.x * 0.75 + pad;
        const lineWidth = font.widthOfTextAtSize(line, size);
        if (element.style.align === 'center') rawX += Math.max(0, (maxWidth - lineWidth) / 2);
        if (element.style.align === 'right') rawX += Math.max(0, maxWidth - lineWidth);
        if (element.rotation) {
            const dx = rawX - centerX;
            const dy = rawY - centerY;
            const rx = centerX + dx * cos - dy * sin;
            const ry = centerY + dx * sin + dy * cos;
            page.drawText(line, { x: rx, y: ry, size, font, color: rgb(color.r, color.g, color.b), rotate: degrees(-element.rotation) });
        } else {
            page.drawText(line, { x: rawX, y: rawY, size, font, color: rgb(color.r, color.g, color.b) });
        }
    });
}

async function renderPdf(presentation, options = {}) {
    const pdf = await PDFDocument.create();
    const fonts = await loadPresentationPdfFonts(pdf, presentation, options);
    const width = presentation.width * 0.75;
    const height = presentation.height * 0.75;
    for (const slide of presentation.slides) {
        options.signal?.throwIfAborted();
        const page = pdf.addPage([width, height]);
        const bg = hexToRgb(slide.background.fill);
        page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(bg.r, bg.g, bg.b) });
        const bgPattern = patterns.normalizePattern(slide.background.pattern);
        if (bgPattern !== 'none') {
            const bgPng = await patterns.renderOpaqueBackgroundPng({
                width: presentation.width,
                height: presentation.height,
                fill: slide.background.fill,
                pattern: bgPattern,
                accent: presentation.theme?.colors?.accent || presentation.theme?.colors?.primary
            });
            const patImg = await pdf.embedPng(bgPng);
            page.drawImage(patImg, { x: 0, y: 0, width, height });
        }
        if (slide.background.imageAssetRef) {
            const asset = await options.assetResolver?.(slide.background.imageAssetRef);
            if (asset?.buffer) {
                try {
                    const buffer = /^image\/(?:png|jpe?g)$/i.test(asset.mimeType)
                        ? asset.buffer
                        : await sharp(asset.buffer, { animated: false, limitInputPixels: 48_000_000 }).png().toBuffer();
                    const image = /^image\/png/i.test(asset.mimeType) || !/^image\/(?:png|jpe?g)$/i.test(asset.mimeType)
                        ? await pdf.embedPng(buffer)
                        : await pdf.embedJpg(buffer);
                    page.drawImage(image, { x: 0, y: 0, width, height, opacity: slide.background.opacity });
                } catch (_) { /* 背景图损坏或不可解码时保留主题色，不终止整份导出 */ }
            }
        }
        for (const element of slide.elements.filter(item => item.visible)) {
            const y = height - (element.y + element.height) * 0.75;
            if (element.iconId && icons.hasIcon(element.iconId)) {
                try {
                    const iconColor = element.style?.color || element.style?.stroke || presentation.theme?.colors?.primary || '#0F3D5E';
                    const iconPng = await icons.iconPngBuffer(element.iconId, { color: iconColor, pixelSize: 192 });
                    if (iconPng) {
                        const iconImage = await pdf.embedPng(iconPng);
                        const iconPx = Math.min(28, Math.max(16, Math.round(Math.min(element.width, element.height) * 0.45)));
                        const iconPt = iconPx * 0.75;
                        page.drawImage(iconImage, {
                            x: (element.x + 8) * 0.75,
                            y: height - (element.y + 8 + iconPx) * 0.75,
                            width: iconPt,
                            height: iconPt
                        });
                    }
                } catch (_) { /* 图标嵌入异常不阻断正文 PDF 导出 */ }
            }
            if (element.type === 'shape') {
                const scene = geometry.shapeScene(element.shapeType, element.width, element.height, geometry.effectiveAdjustments(element));
                const angle = element.rotation * Math.PI / 180, cx = element.width / 2, cy = element.height / 2;
                const left = element.x + cx - Math.cos(angle) * cx + Math.sin(angle) * cy;
                const top = element.y + cy - Math.sin(angle) * cx - Math.cos(angle) * cy;
                for (const path of scene.paths) {
                    const fill = path.fill === 'none' ? null : hexToRgb(geometry.shade(element.style.fill, path.fill));
                    const stroke = path.stroke && element.style.strokeWidth ? hexToRgb(element.style.stroke) : null;
                    if (!fill && !stroke) continue;
                    page.drawSvgPath(path.d, { x: left * 0.75, y: height - top * 0.75, scale: 0.75, rotate: degrees(-element.rotation),
                        color: fill ? rgb(fill.r, fill.g, fill.b) : undefined, opacity: element.style.opacity,
                        borderColor: stroke ? rgb(stroke.r, stroke.g, stroke.b) : undefined, borderWidth: stroke ? element.style.strokeWidth : 0 });
                }
                continue;
            }
            if (element.type === 'text') {
                drawPdfText(page, pdfFontForElement(fonts, presentation, element), element.content.text, element, height);
                continue;
            }
            if (element.type === 'table') {
                const rows = [element.columns, ...element.rows];
                const colWidth = element.width / element.columns.length;
                const colWidths = element.columns.map(() => colWidth);
                const cellFont = fonts.body || fonts.fallback;
                const cellFontPt = Math.max(6, Number(element.style.fontSize || 14) * 0.75);
                const rowHeights = computeTableRowHeights(rows, colWidths, element.height, element.style.fontSize, 1.2, value => cellFont.widthOfTextAtSize(value, cellFontPt) / 0.75);
                let rowY = element.y;
                rows.forEach((row, rowIndex) => {
                    const rowHeight = rowHeights[rowIndex];
                    row.forEach((cell, colIndex) => {
                        const header = rowIndex === 0;
                        const fill = hexToRgb(tableRowFill(element.style, rowIndex));
                        const stroke = hexToRgb(element.style.borderColor);
                        const cellX = (element.x + colIndex * colWidth) * 0.75;
                        const cellY = height - (rowY + rowHeight) * 0.75;
                        const cellW = colWidth * 0.75;
                        const cellH = rowHeight * 0.75;
                        page.drawRectangle({ x: cellX, y: cellY, width: cellW, height: cellH, color: rgb(fill.r, fill.g, fill.b), borderColor: rgb(stroke.r, stroke.g, stroke.b), borderWidth: 0.5 });
                        // 使用图形裁剪路径保留完整 PDF 文本流，避免 verifyPdfExport PDF_TEXT 误判缺字。
                        page.pushOperators(pushGraphicsState(), rectangle(cellX + 1, cellY + 1, Math.max(1, cellW - 2), Math.max(1, cellH - 2)), clip(), endPath());
                        drawPdfText(page, cellFont, String(cell), {
                            ...element, x: element.x + colIndex * colWidth, y: rowY,
                            width: colWidth, height: rowHeight, rotation: 0, style: { ...element.style, padding: 8, lineHeight: 1.2, verticalAlign: 'middle',
                                color: header ? element.style.headerColor : element.style.cellColor }
                        }, height);
                        page.pushOperators(popGraphicsState());
                    });
                    rowY += rowHeight;
                });
                continue;
            }
            if (element.type === 'media' || element.type === 'attachment') {
                const posterRef = element.type === 'media' ? element.posterAssetRef : '';
                const asset = posterRef ? await options.assetResolver?.(posterRef) : null;
                let poster = null;
                if (asset?.buffer) {
                    try {
                        if (/^image\/jpe?g$/i.test(asset.mimeType)) poster = await pdf.embedJpg(asset.buffer);
                        else {
                            const data = /^image\/png$/i.test(asset.mimeType) ? asset.buffer
                                : await sharp(asset.buffer, { animated: false, limitInputPixels: 48_000_000 }).png().toBuffer();
                            poster = await pdf.embedPng(data);
                        }
                    } catch (_) { /* 封面无法解码时仍绘制媒体说明。 */ }
                }
                page.drawRectangle({ x: element.x * 0.75, y, width: element.width * 0.75, height: element.height * 0.75, color: rgb(0.06, 0.09, 0.16), borderColor: rgb(0.4, 0.45, 0.52), borderWidth: 1 });
                if (poster) page.drawImage(poster, { x: element.x * 0.75, y, width: element.width * 0.75, height: element.height * 0.75, opacity: 0.8 });
                const label = element.type === 'attachment' ? '附件：' + element.filename : (element.mediaType === 'audio' ? '音频媒体' : '视频媒体');
                page.drawText(label, { x: element.x * 0.75 + 10, y: y + element.height * 0.375, size: 12, font: fonts.body || fonts.fallback, color: rgb(1, 1, 1) });
                continue;
            }
            if (element.type === 'diagram') {
                const diagramPng = await sharp(Buffer.from(diagramSvg(element)), { density: 144, limitInputPixels: 48_000_000 }).png().toBuffer();
                const image = await pdf.embedPng(diagramPng); page.drawImage(image, { x: element.x * 0.75, y, width: element.width * 0.75, height: element.height * 0.75 });
                continue;
            }
            if (element.type === 'chart') {
                const chartPng = await sharp(Buffer.from(createChartSvg(themedChartElement(element, slide.background?.fill, presentation.theme, presentation.template?.id), Math.round(element.width), Math.round(element.height))), { density: 144, limitInputPixels: 48_000_000 }).png().toBuffer();
                const image = await pdf.embedPng(chartPng);
                page.drawImage(image, { x: element.x * 0.75, y, width: element.width * 0.75, height: element.height * 0.75 });
                continue;
            }
            if (element.type === 'image') {
                const asset = await options.assetResolver?.(element.assetRef);
                if (!asset?.buffer) continue;
                try {
                    const prepared = await prepareImageBuffer(asset, element);
                    if (!prepared) continue;
                    const image = /^image\/png/i.test(prepared.mimeType)
                        ? await pdf.embedPng(prepared.buffer)
                        : await pdf.embedJpg(prepared.buffer);
                    let drawX = element.x * 0.75;
                    let drawY = y;
                    let drawW = element.width * 0.75;
                    let drawH = element.height * 0.75;
                    if (element.fit === 'contain' && image.width > 0 && image.height > 0) {
                        const scale = Math.min(drawW / image.width, drawH / image.height);
                        const fw = image.width * scale;
                        const fh = image.height * scale;
                        drawX += (drawW - fw) / 2;
                        drawY += (drawH - fh) / 2;
                        drawW = fw;
                        drawH = fh;
                    }
                    if (element.rotation) {
                        const rotated = rotatedTopLeft({ x: drawX / 0.75, y: (height - drawY - drawH) / 0.75, width: drawW / 0.75, height: drawH / 0.75, rotation: element.rotation });
                        page.drawImage(image, { x: rotated.left * 0.75, y: height - (rotated.top + drawH / 0.75) * 0.75, width: drawW, height: drawH, opacity: element.opacity, rotate: degrees(-element.rotation) });
                    } else {
                        page.drawImage(image, { x: drawX, y: drawY, width: drawW, height: drawH, opacity: element.opacity });
                    }
                } catch (_) { /* unsupported image cannot compromise the whole export */ }
            }
        }
    }
    return await pdf.save();
}

function pointOptions(element, presentation) {
    const widthIn = presentation.aspectRatio === '4:3' ? 10 : 40 / 3;
    const heightIn = 7.5;
    return { x: element.x / presentation.width * widthIn, y: element.y / presentation.height * heightIn, w: element.width / presentation.width * widthIn, h: element.height / presentation.height * heightIn };
}

async function renderPptx(presentation, options = {}) {
    const metrics = await require('./presentation-text-metrics').createTextMetrics(presentation, options);
    const pptx = new PptxGenJS();
    pptx.layout = presentation.aspectRatio === '4:3' ? 'LAYOUT_4x3' : 'LAYOUT_WIDE';
    pptx.author = 'Pivot';
    pptx.company = 'Pivot';
    pptx.subject = presentation.title;
    pptx.title = presentation.title;
    pptx.lang = presentation.metadata.language || 'zh-CN';
    pptx.theme = {
        headFontFace: presentation.theme.fonts.heading,
        bodyFontFace: presentation.theme.fonts.body,
        lang: presentation.metadata.language || 'zh-CN'
    };
    for (const slideData of presentation.slides) {
        options.signal?.throwIfAborted();
        const slide = pptx.addSlide();
        const bgFill = slideData.background.fill;
        const bgPattern = slideData.background.pattern && slideData.background.pattern !== 'none' ? slideData.background.pattern : 'none';
        if (bgPattern !== 'none' || slideData.background.imageAssetRef) {
            // pptxgenjs 同时传入 color + data 时会丢弃 <a:solidFill>，必须用 sharp 预合成为不透明 PNG。
            let bgImageBuf = null;
            if (slideData.background.imageAssetRef) {
                const bgAsset = await options.assetResolver?.(slideData.background.imageAssetRef);
                bgImageBuf = bgAsset?.buffer || null;
            }
            const opaqueBg = await patterns.renderOpaqueBackgroundPng({
                width: presentation.width,
                height: presentation.height,
                fill: bgFill,
                pattern: bgPattern,
                accent: presentation.theme?.colors?.accent || presentation.theme?.colors?.primary,
                imageBuffer: bgImageBuf,
                imageOpacity: slideData.background.opacity
            });
            slide.background = { data: `data:image/png;base64,${opaqueBg.toString('base64')}` };
        } else {
            slide.background = { color: pptColor(bgFill) };
        }
        for (const element of slideData.elements.filter(item => item.visible)) {
            const pos = pointOptions(element, presentation);
            if (element.iconId && icons.hasIcon(element.iconId)) {
                const iconColor = element.style?.color || element.style?.stroke || presentation.theme?.colors?.primary || '#0F3D5E';
                const iconPng = await icons.iconPngBuffer(element.iconId, { color: iconColor, pixelSize: 192 });
                if (iconPng) {
                    const iconSizePx = Math.min(28, Math.max(16, Math.round(Math.min(element.width, element.height) * 0.45)));
                    const iconPos = pointOptions({ x: element.x + 8, y: element.y + 8, width: iconSizePx, height: iconSizePx }, presentation);
                    slide.addImage({
                        data: `data:image/png;base64,${iconPng.toString('base64')}`,
                        ...iconPos,
                        objectName: `pivotTemplate_icon_${element.iconId}__${String(element.id).replace(/[^A-Za-z0-9_-]/g, '_')}`
                    });
                }
            }
            if (element.type === 'text') {
                const controlledText = presentation.template.version >= 2 && slideData.layoutId.startsWith('design-');
                slide.addText(controlledText ? metrics.lines(element).join('\n') : element.content.text, {
                    ...pos, margin: element.style.padding * 0.75, fontFace: element.style.fontFamily, fontSize: element.style.fontSize * 0.75,
                    bold: element.style.fontWeight >= 600, italic: element.style.italic, underline: element.style.underline,
                    color: pptColor(element.style.color), align: element.style.align, valign: element.style.verticalAlign,
                    breakLine: false, fit: controlledText ? 'none' : 'shrink', wrap: !controlledText,
                    ...(controlledText ? { lineSpacingMultiple: element.style.lineHeight } : {}), rotate: element.rotation, paraSpaceAfterPt: 0,
                    bullet: element.style.bullet ? { type: 'ul' } : undefined, objectName: exportedAnimationName(element)
                });
                continue;
            }
            if (element.type === 'shape') {
                const shape = pptx.ShapeType[element.shapeType] || pptx.ShapeType.rect;
                slide.addShape(shape, {
                    ...pos, rotate: element.rotation, fill: { color: pptColor(element.style.fill), transparency: Math.round((1 - element.style.opacity) * 100) },
                    line: { color: pptColor(element.style.stroke), width: element.style.strokeWidth }, objectName: exportedAnimationName(element)
                });
                continue;
            }
            if (element.type === 'table') {
                const rows = [element.columns, ...element.rows].map((row, index) => row.map(value => ({ text: String(value), options: {
                    fill: pptColor(tableRowFill(element.style, index)),
                    color: index === 0 ? pptColor(element.style.headerColor) : pptColor(element.style.cellColor), bold: index === 0, valign: 'mid'
                } })));
                slide.addTable(rows, {
                    ...pos, border: { type: 'solid', color: pptColor(element.style.borderColor), pt: 0.5 },
                    fontFace: presentation.theme.fonts.body, fontSize: element.style.fontSize * 0.75,
                    color: pptColor(element.style.cellColor), fill: pptColor(element.style.cellFill),
                    bold: false, valign: 'mid', margin: 0.08,
                    rowH: pos.h / Math.max(1, element.rows.length + 1),
                    autoFit: false, autoPage: false, objectName: exportedAnimationName(element)
                });
                continue;
            }
            if (element.type === 'image') {
                const asset = await options.assetResolver?.(element.assetRef);
                if (!asset?.buffer || !asset?.mimeType) throw new Error('图片素材不可读取，请重新上传或恢复素材后导出。');
                const prepared = await prepareImageBuffer(asset, element);
                const data = `data:${prepared.mimeType};base64,${Buffer.from(prepared.buffer).toString('base64')}`;
                const sizing = element.fit === 'contain' ? { type: 'contain', w: pos.w, h: pos.h } : undefined;
                slide.addImage({ data, ...pos, ...(sizing ? { sizing } : {}), ...(element.rotation ? { rotate: element.rotation } : {}), transparency: Math.round((1 - element.opacity) * 100), objectName: exportedAnimationName(element) });
                continue;
            }
            if (element.type === 'media') {
                const asset = await options.assetResolver?.(element.assetRef);
                if (!asset?.buffer || !asset?.mimeType) throw new Error('音视频素材不可读取，请重新上传或恢复素材后导出。');
                slide.addMedia({ type: element.mediaType, data: rawDataUri(asset), ext: mediaExtension(asset.mimeType, element.mediaType === 'audio' ? 'mp3' : 'mp4'), ...pos, objectName: exportedAnimationName(element) });
                continue;
            }
            if (element.type === 'attachment') {
                slide.addShape(pptx.ShapeType.roundRect, { ...pos, rectRadius: 0.08, fill: { color: 'F8FAFC' }, line: { color: '64748B', width: 1 }, objectName: `${exportedAnimationName(element)}_bg` });
                slide.addText('附件：' + element.filename, { ...pos, margin: 0.08, color: '1E293B', fontSize: 11, valign: 'mid', objectName: exportedAnimationName(element) });
                continue;
            }
            if (element.type === 'diagram') {
                require('./presentation-native-diagram').addNativeDiagram(slide, pptx, element, pos, presentation.theme.fonts.body);
                continue;
            }
            if (element.type === 'chart') {
                const categories = element.data.rows.map(row => String(row[0]));
                const series = element.data.columns.slice(1).map((name, seriesIndex) => ({ name, labels: categories, values: element.data.rows.map(row => Number(row[seriesIndex + 1]) || 0) }));
                const chartType = pptx.ChartType[element.chartType] || pptx.ChartType.bar;
                const isHorizontal = element.chartType === 'bar' && element.options?.barOrientation === 'horizontal';
                const isStacked = element.chartType === 'bar' && element.options?.stacked === true;
                const labelSize = (element.options.labelFontSize || 14) * 0.75;
                const isDark = contrast(slideData.background?.fill || presentation.theme.colors.background || '#FFFFFF', '#FFFFFF') >= 4.5;
                const axisColor = pptColor(element.options.textColor || (isDark ? '#F1F5F9' : presentation.theme.colors.text));
                const gridColor = pptColor(element.options.gridColor || (isDark ? '#334155' : '#D3DCD4'));
                slide.addChart(chartType, series, { ...pos, catAxisLabelFontFace: presentation.theme.fonts.body, valAxisLabelFontFace: presentation.theme.fonts.body,
                        catAxisLabelFontSize: labelSize, valAxisLabelFontSize: labelSize, dataLabelFontSize: labelSize,
                        catAxisLabelColor: axisColor, valAxisLabelColor: axisColor, titleColor: axisColor, legendColor: axisColor,
                        dataLabelColor: axisColor,
                        valGridLine: { color: gridColor, width: 0.5 }, showLegend: element.options.showLegend, showValue: element.options.showLabels, showTitle: Boolean(element.title), title: element.title || undefined, chartColors: (element.options.colors.length ? element.options.colors : graphics.PALETTE).map(pptColor), showCatName: false,
                        objectName: exportedAnimationName(element),
                        barDir: isHorizontal ? 'bar' : 'col',
                        ...(isStacked ? { barGrouping: 'stacked' } : {}) });
            }
        }
        if (options.includeNotes !== false && slideData.speakerNotes) slide.addNotes(slideData.speakerNotes);
    }
    const raw = await pptx.write({ outputType: 'nodebuffer' });
    const native = await require('./presentation-native-package').applyNativePresentationObjects(Buffer.from(raw), presentation);
    return await applyPptxMotion(native, presentation);
}

async function renderPresentation(input, format, options = {}) {
    options.signal?.throwIfAborted();
    const presentation = normalizePresentation(input, { strictChartCategories: true });
    const normalizedFormat = String(format || '').trim().toLowerCase();
    const startedAt = Date.now();
    let buffer;
    let mimeType;
    if (normalizedFormat === 'pptx') {
        buffer = await renderPptx(presentation, options);
        mimeType = PPTX_MIME;
    } else if (normalizedFormat === 'pdf') {
        buffer = await renderPdf(presentation, options);
        mimeType = PDF_MIME;
    } else if (normalizedFormat === 'html') {
        buffer = await require('./presentation-html').renderHtml(presentation, options, slideSvg);
        mimeType = 'text/html; charset=utf-8';
    } else if (normalizedFormat === 'svg') {
        const slideIndex = Number(options.slideIndex || 0);
        if (!Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= presentation.slides.length) throw new Error('要导出的 PPT 页码不存在。');
        buffer = Buffer.from(await slideSvg(presentation.slides[slideIndex], presentation, options));
        mimeType = 'image/svg+xml';
    } else if (normalizedFormat === 'png') {
        buffer = await renderPng(presentation, options);
        mimeType = PNG_MIME;
    } else {
        const error = new Error('仅支持导出 PPTX、PDF、HTML、PNG 或单页 SVG。');
        error.status = 400;
        error.code = 'PRESENTATION_EXPORT_FORMAT_INVALID';
        throw error;
    }
    return { buffer: Buffer.from(buffer), format: normalizedFormat, mimeType, rendererVersion: PRESENTATION_RENDERER_VERSION, durationMs: Date.now() - startedAt };
}

module.exports = {
    PRESENTATION_RENDERER_VERSION,
    renderPresentation
};
