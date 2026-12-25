'use strict';

/**
 * 演示文稿受控背景纹样生成器。
 * 强制约束不透明度 <= 0.08，避免影响 textBackground() 可读对比度。
 * PPTX 导出必须将底色（及可选背景图）与纹样预合成为不透明 PNG，
 * 规避 pptxgenjs@4.0.1 同时传 color + data 时丢弃 <a:solidFill> 的缺陷。
 */
const sharp = require('sharp');

const PATTERN_TYPES = Object.freeze(['none', 'subtle-grid', 'dot-matrix', 'diagonal-lines', 'aurora-glow', 'corner-arcs']);
const MAX_PATTERN_OPACITY = 0.08;

function normalizePattern(value) {
    const normalized = String(value || 'none').trim().toLowerCase();
    return PATTERN_TYPES.includes(normalized) ? normalized : 'none';
}

function isDarkHex(hex) {
    const raw = String(hex || '#FFFFFF').replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(raw)) return false;
    const r = Number.parseInt(raw.slice(0, 2), 16) / 255;
    const g = Number.parseInt(raw.slice(2, 4), 16) / 255;
    const b = Number.parseInt(raw.slice(4, 6), 16) / 255;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.35;
}

function hexToRgbObj(hex) {
    const raw = String(hex || '#FFFFFF').replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(raw)) return { r: 255, g: 255, b: 255, alpha: 1 };
    return {
        r: Number.parseInt(raw.slice(0, 2), 16),
        g: Number.parseInt(raw.slice(2, 4), 16),
        b: Number.parseInt(raw.slice(4, 6), 16),
        alpha: 1
    };
}

function patternSvgFragment(pattern, width, height, { fill = '#FFFFFF', accent = '#2B6CB0', idPrefix = 'bgPat' } = {}) {
    const type = normalizePattern(pattern);
    if (type === 'none') return '';
    const ink = isDarkHex(fill) ? '#FFFFFF' : '#0F172A';
    const op = MAX_PATTERN_OPACITY;
    const safePrefix = String(idPrefix || 'bgPat').replace(/[^A-Za-z0-9_-]/g, '_');

    if (type === 'subtle-grid') {
        const pid = `${safePrefix}_grid`;
        return `<defs><pattern id="${pid}" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M 40 0 L 0 0 0 40" fill="none" stroke="${ink}" stroke-opacity="${op}" stroke-width="1"/></pattern></defs><rect x="0" y="0" width="${width}" height="${height}" fill="url(#${pid})"/>`;
    }
    if (type === 'dot-matrix') {
        const pid = `${safePrefix}_dot`;
        return `<defs><pattern id="${pid}" width="28" height="28" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.4" fill="${ink}" fill-opacity="${op}"/></pattern></defs><rect x="0" y="0" width="${width}" height="${height}" fill="url(#${pid})"/>`;
    }
    if (type === 'diagonal-lines') {
        const pid = `${safePrefix}_diag`;
        return `<defs><pattern id="${pid}" width="24" height="24" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="24" stroke="${ink}" stroke-opacity="${(op * 0.85).toFixed(3)}" stroke-width="1.2"/></pattern></defs><rect x="0" y="0" width="${width}" height="${height}" fill="url(#${pid})"/>`;
    }
    if (type === 'aurora-glow') {
        const gid1 = `${safePrefix}_g1`;
        const gid2 = `${safePrefix}_g2`;
        const glowColor = /^#[0-9a-fA-F]{6}$/.test(String(accent)) ? accent : '#2B6CB0';
        return `<defs>` +
            `<radialGradient id="${gid1}" cx="85%" cy="15%" r="55%"><stop offset="0%" stop-color="${glowColor}" stop-opacity="${op}"/><stop offset="100%" stop-color="${glowColor}" stop-opacity="0"/></radialGradient>` +
            `<radialGradient id="${gid2}" cx="10%" cy="90%" r="48%"><stop offset="0%" stop-color="${ink}" stop-opacity="${(op * 0.7).toFixed(3)}"/><stop offset="100%" stop-color="${ink}" stop-opacity="0"/></radialGradient>` +
            `</defs><rect x="0" y="0" width="${width}" height="${height}" fill="url(#${gid1})"/><rect x="0" y="0" width="${width}" height="${height}" fill="url(#${gid2})"/>`;
    }
    if (type === 'corner-arcs') {
        return `<g fill="none" stroke="${ink}" stroke-opacity="${op}" stroke-width="1.5">` +
            `<circle cx="${width}" cy="0" r="${Math.round(height * 0.36)}"/><circle cx="${width}" cy="0" r="${Math.round(height * 0.52)}"/>` +
            `<circle cx="0" cy="${height}" r="${Math.round(height * 0.28)}"/></g>`;
    }
    return '';
}

async function renderOpaqueBackgroundPng({ width = 1280, height = 720, fill = '#FFFFFF', pattern = 'none', accent = '#2B6CB0', imageBuffer = null, imageOpacity = 1 } = {}) {
    const safeW = Math.max(64, Math.min(2560, Math.round(Number(width) || 1280)));
    const safeH = Math.max(64, Math.min(1440, Math.round(Number(height) || 720)));
    let base = sharp({ create: { width: safeW, height: safeH, channels: 4, background: hexToRgbObj(fill) } });
    const layers = [];
    if (imageBuffer && Buffer.isBuffer(imageBuffer)) {
        const clampedOp = Math.max(0, Math.min(1, Number.isFinite(Number(imageOpacity)) ? Number(imageOpacity) : 1));
        const resized = await sharp(imageBuffer, { animated: false, limitInputPixels: 48_000_000 })
            .resize(safeW, safeH, { fit: 'cover' })
            .ensureAlpha(clampedOp)
            .png()
            .toBuffer();
        layers.push({ input: resized, top: 0, left: 0 });
    }
    const fragment = patternSvgFragment(pattern, safeW, safeH, { fill, accent, idPrefix: 'pptxBg' });
    if (fragment) {
        const patSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${safeH}" viewBox="0 0 ${safeW} ${safeH}">${fragment}</svg>`;
        layers.push({ input: Buffer.from(patSvg), top: 0, left: 0 });
    }
    if (layers.length) base = base.composite(layers);
    return base.flatten({ background: hexToRgbObj(fill) }).removeAlpha().png({ compressionLevel: 9 }).toBuffer();
}

module.exports = { PATTERN_TYPES, MAX_PATTERN_OPACITY, normalizePattern, patternSvgFragment, renderOpaqueBackgroundPng };
