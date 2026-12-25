'use strict';

/**
 * 从已安装的 @tabler/icons 提取商业汇报高频矢量图标至单一 JSON 文件，
 * 规避运行时同步扫目录与 Electron ASAR 碎文件问题。
 * 支持 --extended（阶段 4 扩充至 400 图标）。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const TABLER_DIR = path.join(ROOT, 'node_modules', '@tabler', 'icons');
const OUTLINE_DIR = path.join(TABLER_DIR, 'icons', 'outline');
const OUT_FILE = path.join(ROOT, 'server', 'assets', 'presentation-icons', 'icons.json');

const CORE_ICONS = [
    'trending-up', 'trending-down', 'chart-bar', 'chart-line', 'chart-pie', 'chart-donut', 'chart-area', 'chart-dots',
    'target', 'target-arrow', 'flag', 'rocket', 'bulb', 'bolt', 'flame', 'sparkles',
    'shield', 'shield-check', 'shield-lock', 'lock', 'key', 'alert-triangle', 'alert-circle', 'info-circle',
    'check', 'circle-check', 'x', 'circle-x', 'plus', 'minus', 'arrow-right', 'arrow-up-right',
    'users', 'user', 'user-check', 'user-plus', 'building', 'building-skyscraper', 'briefcase', 'tie',
    'currency-yuan', 'currency-dollar', 'coin', 'coins', 'wallet', 'receipt', 'calculator', 'percentage',
    'clock', 'calendar', 'calendar-event', 'hourglass', 'history', 'refresh', 'repeat', 'timeline',
    'layers-linked', 'stack-2', 'layout-grid', 'layout-columns', 'list-check', 'checklist', 'clipboard-check', 'file-text',
    'file-analytics', 'file-spreadsheet', 'database', 'server', 'cloud', 'cpu', 'code', 'git-branch',
    'settings', 'adjustments', 'tool', 'wrench', 'puzzle', 'compass', 'map', 'map-pin',
    'globe', 'world', 'network', 'link', 'share', 'send', 'mail', 'message',
    'phone', 'headphones', 'video', 'photo', 'presentation', 'award', 'trophy', 'star',
    'thumb-up', 'heart', 'leaf', 'sun', 'search', 'zoom-in', 'filter', 'eye',
    'bookmark', 'tag', 'folder', 'archive', 'download', 'upload', 'scale', 'balance',
    'activity', 'gauge', 'dashboard', 'route', 'milestone', 'sitemap', 'hierarchy', 'growth'
];

function extractInnerSvg(rawSvg) {
    const match = rawSvg.match(/<svg[^>]*>([\s\S]*?)<\/svg>/i);
    if (!match) return '';
    return match[1]
        .replace(/<path[^>]*d="M0 0h24v24H0z"[^>]*\/?>/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function main() {
    const extended = process.argv.includes('--extended');
    const pkg = JSON.parse(fs.readFileSync(path.join(TABLER_DIR, 'package.json'), 'utf8'));
    if (!['MIT', 'ISC'].includes(String(pkg.license || '').toUpperCase())) {
        throw new Error(`源图标包许可不符合要求：${pkg.license}`);
    }

    const available = fs.readdirSync(OUTLINE_DIR)
        .filter(name => name.endsWith('.svg'))
        .map(name => name.slice(0, -4))
        .sort();
    const availableSet = new Set(available);

    const chosen = [];
    const seen = new Set();
    for (const id of CORE_ICONS) {
        if (availableSet.has(id) && !seen.has(id)) {
            chosen.push(id);
            seen.add(id);
        }
    }
    const targetCount = extended ? 400 : 120;
    if (chosen.length < targetCount) {
        for (const id of available) {
            if (chosen.length >= targetCount) break;
            if (!seen.has(id)) {
                chosen.push(id);
                seen.add(id);
            }
        }
    }

    const icons = {};
    for (const id of chosen) {
        const raw = fs.readFileSync(path.join(OUTLINE_DIR, `${id}.svg`), 'utf8');
        const body = extractInnerSvg(raw);
        if (body) icons[id] = body;
    }

    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    const payload = {
        schemaVersion: '1.0',
        source: '@tabler/icons',
        version: pkg.version,
        license: pkg.license,
        viewBox: '0 0 24 24',
        count: Object.keys(icons).length,
        icons
    };
    fs.writeFileSync(OUT_FILE, `${JSON.stringify(payload)}\n`, 'utf8');
    console.log(`已提取 ${payload.count} 个图标至 ${path.relative(ROOT, OUT_FILE)}（许可：${payload.license}）`);
}

main();
