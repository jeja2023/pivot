const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const postcss = require('postcss');

const root = path.resolve(__dirname, '..');
const chatDir = path.join(root, 'client', 'chat');
const BUNDLES = Object.freeze({
    shell: { entry: 'chat.css', output: 'chat.shell.css' },
    apps: { entry: 'chat.workspace.apps.entry.css', output: 'chat.workspace.apps.css' },
    agent: { entry: 'chat.workspace.agent.entry.css', output: 'chat.workspace.agent.css' },
    knowledge: { entry: 'chat.workspace.knowledge.entry.css', output: 'chat.workspace.knowledge.css' },
    mcp: { entry: 'chat.workspace.mcp.entry.css', output: 'chat.workspace.mcp.css' },
    settings: { entry: 'chat.workspace.settings.entry.css', output: 'chat.workspace.settings.css' }
});
const entryPath = path.join(chatDir, BUNDLES.shell.entry);
const outputPath = path.join(chatDir, BUNDLES.shell.output);
const IMPORT_RE = /@import\s+url\("(.+?)"\);\s*/g;

function assertInsideChat(target) {
    const relative = path.relative(chatDir, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`样式导入越出 chat 目录：${target}`);
}

function collectCss(filePath, stack = []) {
    const absolute = path.resolve(filePath);
    assertInsideChat(absolute);
    if (stack.includes(absolute)) throw new Error(`样式导入出现循环：${[...stack, absolute].map(item => path.relative(chatDir, item)).join(' -> ')}`);
    const source = fs.readFileSync(absolute, 'utf8');
    const nextStack = [...stack, absolute];
    return source.replace(IMPORT_RE, (_match, importPath) => {
        const imported = path.resolve(path.dirname(absolute), importPath);
        if (!fs.existsSync(imported)) throw new Error(`样式导入不存在：${path.relative(chatDir, absolute)} -> ${importPath}`);
        return `\n/* === ${path.relative(chatDir, imported).replace(/\\/g, '/')} === */\n${collectCss(imported, nextStack)}\n`;
    });
}

function minifyCss(css) {
    return css
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\r?\n/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\s*([{};,])\s*/g, '$1')
        .replace(/;\}/g, '}')
        .replace(/:\s+/g, ':')
        .trim();
}

function resolveBundle(name = 'shell') {
    const bundle = BUNDLES[String(name || 'shell')];
    if (!bundle) throw new Error(`未知聊天样式包：${name}`);
    return {
        ...bundle,
        entryPath: path.join(chatDir, bundle.entry),
        outputPath: path.join(chatDir, bundle.output)
    };
}

function splitTopLevelCommas(input) {
    const parts = [];
    let depth = 0, start = 0;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        else if (ch === ',' && depth === 0) {
            parts.push(input.slice(start, i).trim());
            start = i + 1;
        }
    }
    parts.push(input.slice(start).trim());
    return parts;
}

function parseColorMixArg(raw) {
    const text = String(raw || '').trim();
    const match = text.match(/^(.*?)\s+(\d+(?:\.\d+)?)%$/);
    if (match) return { color: match[1].trim(), pct: Number(match[2]) };
    return { color: text, pct: null };
}

const COLOR_MIX_TOKEN_RGB = Object.freeze({
    '--primary': '16,163,127',
    '--primary-hover': '13,138,106',
    '--success': '16,185,129',
    '--warning': '245,158,11',
    '--danger': '239,68,68',
    '--chart-blue': '59,130,246'
});

function tokenToRgb(color) {
    const match = String(color || '').trim().match(/^var\(\s*(--[a-z0-9-]+)(?:\s*,[^)]*)?\)$/i);
    return match ? (COLOR_MIX_TOKEN_RGB[match[1]] || null) : null;
}

function alphaFromPct(pct) {
    return String(Math.round(Math.max(0, Math.min(100, pct))) / 100);
}

function resolveColorMixFallback(prop, inner) {
    const args = splitTopLevelCommas(inner);
    if (args.length < 3) return null;
    const first = parseColorMixArg(args[1]);
    const second = parseColorMixArg(args[2]);
    const p1 = first.pct !== null ? first.pct : (second.pct !== null ? 100 - second.pct : 50);
    const p2 = 100 - p1;
    const isTransparent2 = /^transparent$/i.test(second.color);
    const isTransparent1 = /^transparent$/i.test(first.color);
    const rgb1 = tokenToRgb(first.color);
    const rgb2 = tokenToRgb(second.color);
    const isSurface1 = /^var\(\s*--surface(?:\s*,|\s*\))/i.test(first.color);
    const isSurface2 = /^var\(\s*--surface(?:\s*,|\s*\))/i.test(second.color);
    const isBorder1 = /^var\(\s*--border(?:\s*,|\s*\))/i.test(first.color);
    const isBorder2 = /^var\(\s*--border(?:\s*,|\s*\))/i.test(second.color);
    const propName = prop.toLowerCase();

    if (propName === 'color' || propName === 'fill' || propName === 'stroke') {
        if (!isTransparent1 && isTransparent2 && rgb1) return `rgba(${rgb1},${alphaFromPct(p1)})`;
        if (!isTransparent2 && isTransparent1 && rgb2) return `rgba(${rgb2},${alphaFromPct(p2)})`;
        if (!isTransparent1) return first.color;
        return isTransparent2 ? 'currentColor' : second.color;
    }
    if (propName === 'background' || propName === 'background-color') {
        if (isTransparent2 && rgb1) return `rgba(${rgb1},${alphaFromPct(p1)})`;
        if (isTransparent1 && rgb2) return `rgba(${rgb2},${alphaFromPct(p2)})`;
        if (isSurface2 && rgb1 && p1 <= 40) return `rgba(${rgb1},${alphaFromPct(p1)})`;
        if (isSurface1 && rgb2 && p2 <= 40) return `rgba(${rgb2},${alphaFromPct(p2)})`;
        if (isTransparent2) return p1 <= 25 ? 'rgba(148,163,184,0.14)' : first.color;
        if (isTransparent1) return p1 >= 75 ? 'rgba(148,163,184,0.14)' : second.color;
        return p1 <= 35 ? second.color : first.color;
    }
    if (propName.startsWith('border') || propName.startsWith('outline')) {
        if (isTransparent2 && rgb1) return `rgba(${rgb1},${alphaFromPct(Math.max(18, p1))})`;
        if (isTransparent1 && rgb2) return `rgba(${rgb2},${alphaFromPct(Math.max(18, p2))})`;
        if (isBorder2 && rgb1 && p1 <= 70) return `rgba(${rgb1},${alphaFromPct(Math.max(24, p1))})`;
        if (isBorder1 && rgb2 && p2 <= 70) return `rgba(${rgb2},${alphaFromPct(Math.max(24, p2))})`;
        if (isBorder2 && p1 <= 65) return 'var(--border)';
        if (isBorder1 && p2 <= 65) return 'var(--border)';
        if (isTransparent2) return p1 <= 35 ? 'var(--border)' : first.color;
        if (isTransparent1) return p1 >= 65 ? 'var(--border)' : second.color;
        return p1 <= 35 ? second.color : first.color;
    }
    if (propName === 'box-shadow') {
        if (isTransparent2 && rgb1) return `rgba(${rgb1},${alphaFromPct(Math.max(12, p1))})`;
        if (isTransparent1 && rgb2) return `rgba(${rgb2},${alphaFromPct(Math.max(12, p2))})`;
        return isTransparent2 ? 'rgba(15,23,42,0.12)' : (p1 <= 35 ? second.color : first.color);
    }
    return isTransparent1 ? second.color : first.color;
}

function replaceColorMixCalls(prop, value) {
    let current = value;
    let changed = false;
    // 循环展开嵌套 color-mix()，避免外层替换后仍残留旧内核无法解析的内层调用。
    for (let pass = 0; pass < 6 && current.includes('color-mix('); pass++) {
        let result = '';
        let i = 0;
        let passChanged = false;
        while (i < current.length) {
            const idx = current.indexOf('color-mix(', i);
            if (idx === -1) {
                result += current.slice(i);
                break;
            }
            result += current.slice(i, idx);
            let depth = 1;
            let j = idx + 'color-mix('.length;
            while (j < current.length && depth > 0) {
                if (current[j] === '(') depth++;
                else if (current[j] === ')') depth--;
                j++;
            }
            if (depth !== 0) {
                result += current.slice(idx);
                break;
            }
            const inner = current.slice(idx + 'color-mix('.length, j - 1);
            const fallback = resolveColorMixFallback(prop, inner);
            if (fallback) {
                result += fallback;
                passChanged = true;
                changed = true;
            } else {
                result += current.slice(idx, j);
            }
            i = j;
        }
        if (!passChanged) break;
        current = result;
    }
    return changed ? current : null;
}

const COLOR_MIX_SUPPORT = '(color:color-mix(in srgb,red,blue))';

function cssPropertyMayOverlap(earlierProp, laterProp) {
    const a = String(earlierProp || '').toLowerCase();
    const b = String(laterProp || '').toLowerCase();
    if (!a || !b) return true;
    if (a === b || a === 'all' || b === 'all') return true;
    if (a.startsWith('--') || b.startsWith('--')) return false;
    const normA = a.replace(/^-(?:webkit|moz|ms|o)-/, '');
    const normB = b.replace(/^-(?:webkit|moz|ms|o)-/, '');
    if (normA === normB) return true;
    return normA.split('-')[0] === normB.split('-')[0];
}

function pruneSupportsBlock(originalBlock) {
    // 关键帧必须整体切换；普通规则仅保留 color-mix() 声明及其后可能产生级联冲突的同族声明，
    // 消除整块克隆带来的大量无关属性冗余。
    if (originalBlock.type !== 'rule') return originalBlock;
    const earlierColorMixProps = [];
    for (const child of [...originalBlock.nodes]) {
        if (child.type !== 'decl') continue;
        if (child.value.includes('color-mix(')) {
            earlierColorMixProps.push(child.prop);
            continue;
        }
        if (earlierColorMixProps.some(prop => cssPropertyMayOverlap(prop, child.prop))) continue;
        child.remove();
    }
    return originalBlock;
}

function addColorMixFallbacks(minifiedCss) {
    const root = postcss.parse(minifiedCss);
    const originals = new Map();
    root.walkDecls(decl => {
        if (!decl.value.includes('color-mix(')) return;
        let block = decl.parent;
        for (let parent = block.parent; parent; parent = parent.parent) {
            if (parent.name === 'supports' && parent.params === COLOR_MIX_SUPPORT) return;
            // 关键帧内部不能放 @supports，必须按整段动画切换。
            if (parent.name === 'keyframes') block = parent;
        }
        // 含 var() 的声明可能直到计算时才失效，旧内核不会重新选择前一条声明。
        // 在原位置按需保留混色声明及后续同族覆盖声明，避免简写属性覆盖单边边框等设置。
        if (!originals.has(block)) originals.set(block, block.clone());
        const fallback = replaceColorMixCalls(decl.prop, decl.value);
        if (!fallback || fallback.includes('color-mix(')) {
            throw new Error(`无法为 ${decl.prop} 生成兼容颜色，请检查混色表达式：${decl.value}`);
        }
        decl.value = fallback;
    });
    for (const [block, original] of originals) {
        const guard = postcss.atRule({ name: 'supports', params: COLOR_MIX_SUPPORT, raws: { before: '', between: '', after: '' } });
        block.after(guard.append(pruneSupportsBlock(original)));
    }
    return root.toString();
}

function buildChatCss(name = 'shell') {
    const bundle = resolveBundle(name);
    const collected = collectCss(bundle.entryPath);
    const body = addColorMixFallbacks(minifyCss(collected));
    const digest = crypto.createHash('sha256').update(body).digest('hex');
    return `/* 此文件由 scripts/build_chat_css.js 生成；请勿手工编辑。source-sha256=${digest} */\n${body}\n`;
}

function buildAllChatCss() {
    return Object.fromEntries(Object.keys(BUNDLES).map(name => [name, buildChatCss(name)]));
}

function writeBundleIfChanged(target, output) {
    let previous;
    try { previous = fs.readFileSync(target, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (previous === output) return false;
    const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, output, { encoding: 'utf8', flag: 'wx' });
        fs.renameSync(temporary, target);
        return true;
    } finally { fs.rmSync(temporary, { force: true }); }
}

function main() {
    Object.entries(buildAllChatCss()).forEach(([name, output]) => {
        const bundle = resolveBundle(name);
        writeBundleIfChanged(bundle.outputPath, output);
        console.log(`聊天样式已合并并压缩：${path.relative(root, bundle.outputPath)}（${Buffer.byteLength(output)} bytes）`);
    });
}

if (require.main === module) main();

module.exports = { BUNDLES, addColorMixFallbacks, buildAllChatCss, buildChatCss, collectCss, entryPath, minifyCss, outputPath, resolveBundle, writeBundleIfChanged };
