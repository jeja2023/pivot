const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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

function resolveColorMixFallback(prop, inner) {
    const args = splitTopLevelCommas(inner);
    if (args.length < 3) return null;
    const first = parseColorMixArg(args[1]);
    const second = parseColorMixArg(args[2]);
    const p1 = first.pct !== null ? first.pct : (second.pct !== null ? 100 - second.pct : 50);
    const isTransparent2 = /^transparent$/i.test(second.color);
    const isTransparent1 = /^transparent$/i.test(first.color);
    const propName = prop.toLowerCase();

    if (propName === 'color' || propName === 'fill' || propName === 'stroke') {
        if (!isTransparent1) return first.color;
        return isTransparent2 ? 'currentColor' : second.color;
    }
    if (propName === 'background' || propName === 'background-color') {
        if (isTransparent2) return p1 <= 25 ? 'rgba(148,163,184,0.14)' : first.color;
        if (isTransparent1) return p1 >= 75 ? 'rgba(148,163,184,0.14)' : second.color;
        return p1 <= 35 ? second.color : first.color;
    }
    if (propName.startsWith('border') || propName.startsWith('outline')) {
        if (isTransparent2) return p1 <= 35 ? 'var(--border)' : first.color;
        if (isTransparent1) return p1 >= 65 ? 'var(--border)' : second.color;
        return p1 <= 35 ? second.color : first.color;
    }
    if (propName === 'box-shadow') {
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

// 为旧版浏览器（如 Chromium < 111 / 内网常见浏览器）自动补齐 color-mix() 前置回退声明，
// 现代浏览器与桌面端仍按层叠顺序采用紧随其后的 color-mix() 精确值。
function addColorMixFallbacks(minifiedCss) {
    let out = '';
    let i = 0;
    const len = minifiedCss.length;
    while (i < len) {
        const openIdx = minifiedCss.indexOf('{', i);
        if (openIdx === -1) {
            out += minifiedCss.slice(i);
            break;
        }
        out += minifiedCss.slice(i, openIdx + 1);
        const nextOpen = minifiedCss.indexOf('{', openIdx + 1);
        const closeIdx = minifiedCss.indexOf('}', openIdx + 1);
        if (closeIdx === -1) {
            out += minifiedCss.slice(openIdx + 1);
            break;
        }
        // @media / @container / @keyframes 等嵌套规则块：先原样输出外层头，继续向内扫描。
        if (nextOpen !== -1 && nextOpen < closeIdx) {
            i = openIdx + 1;
            continue;
        }
        const block = minifiedCss.slice(openIdx + 1, closeIdx);
        if (!block.includes('color-mix(')) {
            out += block + '}';
            i = closeIdx + 1;
            continue;
        }
        const decls = [];
        let depth = 0, start = 0;
        for (let k = 0; k <= block.length; k++) {
            const ch = block[k];
            if (ch === '(') depth++;
            else if (ch === ')') depth = Math.max(0, depth - 1);
            else if ((ch === ';' || k === block.length) && depth === 0) {
                const raw = block.slice(start, k).trim();
                if (raw) {
                    const colon = raw.indexOf(':');
                    if (colon > 0 && raw.includes('color-mix(')) {
                        const prop = raw.slice(0, colon).trim();
                        const val = raw.slice(colon + 1).trim();
                        if (!prop.startsWith('--')) {
                            const fallbackVal = replaceColorMixCalls(prop, val);
                            if (fallbackVal && fallbackVal !== val) decls.push(`${prop}:${fallbackVal}`);
                        }
                    }
                    decls.push(raw);
                }
                start = k + 1;
            }
        }
        out += decls.join(';') + '}';
        i = closeIdx + 1;
    }
    return out;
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

module.exports = { BUNDLES, buildAllChatCss, buildChatCss, collectCss, entryPath, minifyCss, outputPath, resolveBundle, writeBundleIfChanged };
