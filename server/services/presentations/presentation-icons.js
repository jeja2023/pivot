'use strict';

/**
 * 演示文稿统一矢量图标服务（单文件内存缓存 icons.json）。
 * - SVG / 浏览器端：直接返回内联矢量路径；
 * - PPTX / PDF 端：使用 sharp 预栅格化为 4× 高 DPI（192px）透明 PNG 装饰对象，
 *   避免挂在普通 shape 上触发 EXPORT_NATIVE_SHAPE_MISSING。
 */
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const ICONS_JSON_PATH = path.resolve(__dirname, '../../../server/assets/presentation-icons/icons.json');
let catalogCache = null;
const pngCache = new Map();
const MAX_PNG_CACHE = 128;

function loadCatalog() {
    if (catalogCache) return catalogCache;
    try {
        const raw = JSON.parse(fs.readFileSync(ICONS_JSON_PATH, 'utf8'));
        catalogCache = raw && raw.icons ? raw : { viewBox: '0 0 24 24', icons: {} };
    } catch (_) {
        catalogCache = { viewBox: '0 0 24 24', icons: {} };
    }
    return catalogCache;
}

function hasIcon(iconId) {
    if (!iconId || typeof iconId !== 'string') return false;
    return Object.hasOwn(loadCatalog().icons, iconId.trim());
}

function listIconIds() {
    return Object.keys(loadCatalog().icons);
}

function iconSvgMarkup(iconId, { size = 48, color = '#0F3D5E', strokeWidth = 2 } = {}) {
    const id = String(iconId || '').trim();
    const catalog = loadCatalog();
    if (!Object.hasOwn(catalog.icons, id)) return '';
    const safeColor = /^#[0-9a-fA-F]{6}$/.test(String(color)) ? color : '#0F3D5E';
    const body = catalog.icons[id]
        .replace(/stroke="currentColor"/g, `stroke="${safeColor}"`)
        .replace(/fill="currentColor"/g, `fill="${safeColor}"`);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${catalog.viewBox || '0 0 24 24'}" width="${size}" height="${size}" fill="none" stroke="${safeColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

function iconInlineGroup(iconId, { x = 0, y = 0, size = 24, color = '#0F3D5E', strokeWidth = 2 } = {}) {
    const id = String(iconId || '').trim();
    const catalog = loadCatalog();
    if (!Object.hasOwn(catalog.icons, id)) return '';
    const safeColor = /^#[0-9a-fA-F]{6}$/.test(String(color)) ? color : '#0F3D5E';
    const scale = (Number(size) || 24) / 24;
    const body = catalog.icons[id]
        .replace(/stroke="currentColor"/g, `stroke="${safeColor}"`)
        .replace(/fill="currentColor"/g, `fill="${safeColor}"`);
    return `<g transform="translate(${x}, ${y}) scale(${scale.toFixed(4)})" fill="none" stroke="${safeColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${body}</g>`;
}

async function iconPngBuffer(iconId, { color = '#0F3D5E', pixelSize = 192, strokeWidth = 2 } = {}) {
    const id = String(iconId || '').trim();
    if (!hasIcon(id)) return null;
    const safeColor = /^#[0-9a-fA-F]{6}$/.test(String(color)) ? color.toUpperCase() : '#0F3D5E';
    const safeSize = Math.max(24, Math.min(512, Math.round(Number(pixelSize) || 192)));
    const key = `${id}:${safeColor}:${safeSize}:${strokeWidth}`;
    if (pngCache.has(key)) return pngCache.get(key);
    const svg = iconSvgMarkup(id, { size: safeSize, color: safeColor, strokeWidth });
    const buffer = await sharp(Buffer.from(svg), { limitInputPixels: 4_000_000 }).png().toBuffer();
    if (pngCache.size >= MAX_PNG_CACHE) pngCache.delete(pngCache.keys().next().value);
    pngCache.set(key, buffer);
    return buffer;
}

module.exports = { hasIcon, listIconIds, iconSvgMarkup, iconInlineGroup, iconPngBuffer, loadCatalog };
