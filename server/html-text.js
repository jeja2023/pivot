'use strict';

const fs = require('node:fs');
const { TextDecoder } = require('node:util');
const parse5 = require('parse5');

const DEFAULT_MAX_CHARS = 1_000_000;
const MAX_HTML_EXTRACT_BYTES = 16 * 1024 * 1024;

// 非正文标签：跳过脚本、样式、嵌入式媒体与矢量代码，避免污染模型上下文与检索切片。
const SKIP_TAGS = new Set([
    'script', 'style', 'noscript', 'template', 'svg', 'canvas',
    'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
    'audio', 'video', 'source', 'track', 'map', 'area', 'link', 'meta'
]);

const PARAGRAPH_BLOCK_TAGS = new Set([
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote', 'pre',
    'table', 'section', 'article', 'main', 'header', 'footer', 'aside',
    'nav', 'figure', 'figcaption', 'address', 'details', 'summary',
    'dl', 'fieldset', 'form', 'ul', 'ol'
]);

const LINE_BLOCK_TAGS = new Set([
    'div', 'li', 'tr', 'dt', 'dd', 'caption', 'thead', 'tbody', 'tfoot'
]);

const CELL_TAGS = new Set(['td', 'th']);

function normalizeCharsetLabel(label) {
    const lower = String(label || '').trim().toLowerCase();
    if (!lower) return '';
    if (['utf-8', 'utf8', 'unicode-1-1-utf-8'].includes(lower)) return 'utf-8';
    if (['gbk', 'gb2312', 'gb_2312', 'gb_2312-80', 'x-gbk', 'gb18030', 'csgb2312', 'chinese'].includes(lower)) return 'gb18030';
    if (['big5', 'big5-hkscs', 'csbig5', 'x-x-big5'].includes(lower)) return 'big5';
    if (['utf-16', 'utf-16le', 'utf16le'].includes(lower)) return 'utf-16le';
    if (['utf-16be', 'utf16be'].includes(lower)) return 'utf-16be';
    return '';
}

function sniffDeclaredCharset(buffer) {
    const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1');
    const direct = head.match(/<meta\b[^>]*\bcharset\s*=\s*["']?\s*([a-z0-9._-]+)/i);
    if (direct) return normalizeCharsetLabel(direct[1]);
    const httpEquiv = head.match(/<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([a-z0-9._-]+)/i);
    if (httpEquiv) return normalizeCharsetLabel(httpEquiv[1]);
    return '';
}

function tryDecode(buffer, encoding, fatal = false) {
    try {
        return new TextDecoder(encoding, { fatal }).decode(buffer);
    } catch (_) {
        return null;
    }
}

function decodeHtmlBuffer(buffer) {
    if (!buffer || buffer.length === 0) return '';
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        return buffer.subarray(3).toString('utf8');
    }
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
        return tryDecode(buffer.subarray(2), 'utf-16le') ?? buffer.toString('utf8');
    }
    if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
        return tryDecode(buffer.subarray(2), 'utf-16be') ?? buffer.toString('utf8');
    }

    const declared = sniffDeclaredCharset(buffer);
    if (declared && declared !== 'utf-8') {
        const decoded = tryDecode(buffer, declared, false);
        if (decoded !== null) return decoded;
    }

    const strictUtf8 = tryDecode(buffer, 'utf-8', true);
    if (strictUtf8 !== null) return strictUtf8;

    // 未声明编码且非合法 UTF-8 时，优先兼容旧版中文网页常见的 GB18030/GBK 编码。
    const gbDecoded = tryDecode(buffer, 'gb18030', false);
    if (gbDecoded !== null) return gbDecoded;

    return buffer.toString('utf8');
}

function getAttrValue(node, name) {
    if (!Array.isArray(node?.attrs)) return null;
    const found = node.attrs.find(attr => attr.name === name);
    return found ? String(found.value ?? '') : null;
}

function isHiddenElement(node) {
    if (!Array.isArray(node?.attrs) || node.attrs.length === 0) return false;
    for (const attr of node.attrs) {
        if (attr.name === 'hidden') return true;
        if (attr.name === 'style' && /(?:^|;)\s*display\s*:\s*none\b/i.test(String(attr.value || ''))) {
            return true;
        }
    }
    return false;
}

function cleanControlChars(value) {
    return String(value || '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
        .replace(/\u00a0/g, ' ');
}

function normalizeInlineText(value) {
    return cleanControlChars(value).replace(/[ \t\r\n\f]+/g, ' ').trim();
}

function finalizeExtractedText(rawText) {
    const cleaned = cleanControlChars(rawText).replace(/\r\n?/g, '\n');
    const lines = cleaned.split('\n').map(line => line.replace(/[ \t]+$/g, ''));
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function extractHtmlText(html, options = {}) {
    const source = String(html ?? '');
    if (!source.trim()) return '';

    const maxChars = Math.max(1, Number.parseInt(options.maxChars, 10) || DEFAULT_MAX_CHARS);
    const softBudget = maxChars + 4096;
    const doc = parse5.parse(source);

    const titleParts = [];
    let titleChars = 0;
    const bodyParts = [];
    let approxBodyChars = 0;
    let trailingNewlines = 0;
    let endsWithSpaceOrTab = true;

    const appendRaw = (chunk) => {
        if (!chunk) return;
        bodyParts.push(chunk);
        approxBodyChars += chunk.length;
        let newlines = 0;
        for (let i = chunk.length - 1; i >= 0 && chunk[i] === '\n'; i -= 1) {
            newlines += 1;
        }
        if (newlines === chunk.length) {
            trailingNewlines = Math.min(2, trailingNewlines + newlines);
        } else {
            trailingNewlines = Math.min(2, newlines);
        }
        const lastChar = chunk[chunk.length - 1];
        endsWithSpaceOrTab = lastChar === ' ' || lastChar === '\t' || lastChar === '\n';
    };

    const ensureNewlines = (count) => {
        if (bodyParts.length === 0 || trailingNewlines >= count) return;
        appendRaw('\n'.repeat(count - trailingNewlines));
    };

    const appendSpace = () => {
        if (bodyParts.length === 0 || endsWithSpaceOrTab) return;
        appendRaw(' ');
    };

    let headDepth = 0;
    let titleDepth = 0;
    let preDepth = 0;
    let cellDepth = 0;
    const rowCellCounts = [];

    // 使用显式栈做迭代深度优先遍历，避免恶意超深 DOM 嵌套导致调用栈溢出。
    const stack = [{ type: 'enter', node: doc }];

    while (stack.length > 0 && approxBodyChars < softBudget) {
        const frame = stack.pop();
        if (frame.type === 'exit') {
            if (frame.isHead) headDepth = Math.max(0, headDepth - 1);
            if (frame.isTitle) titleDepth = Math.max(0, titleDepth - 1);
            if (frame.isPre) {
                preDepth = Math.max(0, preDepth - 1);
                if (cellDepth > 0) appendSpace();
                else ensureNewlines(2);
            }
            if (frame.isCell) {
                cellDepth = Math.max(0, cellDepth - 1);
            }
            if (frame.isRow) {
                rowCellCounts.pop();
                if (cellDepth > 0) appendSpace();
                else ensureNewlines(1);
            } else if (!frame.isPre && !frame.isCell && !frame.isHead && !frame.isTitle) {
                if (PARAGRAPH_BLOCK_TAGS.has(frame.tag)) {
                    if (cellDepth > 0) appendSpace();
                    else ensureNewlines(2);
                } else if (LINE_BLOCK_TAGS.has(frame.tag)) {
                    if (cellDepth > 0) appendSpace();
                    else ensureNewlines(1);
                }
            }
            continue;
        }

        const node = frame.node;
        if (!node) continue;

        if (node.nodeName === '#text') {
            const raw = String(node.value || '');
            if (titleDepth > 0) {
                if (titleChars < 512) {
                    titleParts.push(raw);
                    titleChars += raw.length;
                }
                continue;
            }
            if (headDepth > 0) continue;

            if (preDepth > 0) {
                const text = cleanControlChars(raw).replace(/\r\n?/g, '\n');
                if (text) appendRaw(text);
            } else {
                let text = cleanControlChars(raw).replace(/[ \t\r\n\f]+/g, ' ');
                if (endsWithSpaceOrTab && text.startsWith(' ')) {
                    text = text.slice(1);
                }
                if (text) appendRaw(text);
            }
            continue;
        }

        if (node.nodeName === '#comment' || node.nodeName === '#documentType') continue;

        const tag = String(node.tagName || '').toLowerCase();
        const children = Array.isArray(node.childNodes) ? node.childNodes : [];

        if (!tag) {
            for (let i = children.length - 1; i >= 0; i -= 1) {
                stack.push({ type: 'enter', node: children[i] });
            }
            continue;
        }

        if (tag === 'head') {
            headDepth += 1;
            stack.push({ type: 'exit', tag, isHead: true });
            for (let i = children.length - 1; i >= 0; i -= 1) {
                stack.push({ type: 'enter', node: children[i] });
            }
            continue;
        }

        if (headDepth > 0) {
            if (tag === 'title') {
                titleDepth += 1;
                stack.push({ type: 'exit', tag, isTitle: true });
                for (let i = children.length - 1; i >= 0; i -= 1) {
                    stack.push({ type: 'enter', node: children[i] });
                }
            }
            continue;
        }

        if (SKIP_TAGS.has(tag) || isHiddenElement(node)) continue;

        if (tag === 'br') {
            if (cellDepth > 0) appendSpace();
            else appendRaw('\n');
            continue;
        }

        if (tag === 'hr') {
            if (cellDepth > 0) appendSpace();
            else ensureNewlines(2);
            continue;
        }

        if (tag === 'img') {
            const alt = normalizeInlineText(getAttrValue(node, 'alt'));
            if (alt) appendRaw(`[图片：${alt}]`);
            continue;
        }

        const isPre = tag === 'pre';
        const isCell = CELL_TAGS.has(tag);
        const isRow = tag === 'tr';

        if (isRow) {
            if (cellDepth > 0) appendSpace();
            else ensureNewlines(1);
            rowCellCounts.push(0);
        } else if (isCell) {
            if (rowCellCounts.length > 0) {
                rowCellCounts[rowCellCounts.length - 1] += 1;
                if (rowCellCounts[rowCellCounts.length - 1] > 1) {
                    if (bodyParts.length > 0 && bodyParts[bodyParts.length - 1].endsWith(' ')) {
                        bodyParts[bodyParts.length - 1] = bodyParts[bodyParts.length - 1].replace(/ +$/, '');
                    }
                    appendRaw('\t');
                }
            } else {
                appendSpace();
            }
            cellDepth += 1;
        } else if (isPre) {
            if (cellDepth > 0) appendSpace();
            else ensureNewlines(2);
            preDepth += 1;
        } else if (PARAGRAPH_BLOCK_TAGS.has(tag)) {
            if (cellDepth > 0) appendSpace();
            else ensureNewlines(2);
        } else if (LINE_BLOCK_TAGS.has(tag)) {
            if (cellDepth > 0) appendSpace();
            else ensureNewlines(1);
        }

        stack.push({ type: 'exit', tag, isPre, isCell, isRow });
        for (let i = children.length - 1; i >= 0; i -= 1) {
            stack.push({ type: 'enter', node: children[i] });
        }
    }

    const bodyText = finalizeExtractedText(bodyParts.join(''));
    const docTitle = normalizeInlineText(titleParts.join(''));

    let result = bodyText;
    if (docTitle) {
        if (!bodyText) {
            result = docTitle;
        } else {
            const compactTitle = docTitle.replace(/\s+/g, '');
            const compactHead = bodyText.slice(0, docTitle.length + 64).replace(/\s+/g, '');
            if (!compactHead.startsWith(compactTitle)) {
                result = `${docTitle}\n\n${bodyText}`;
            }
        }
    }

    return result.slice(0, maxChars);
}

async function extractHtmlFileText(filePath, options = {}) {
    const maxBytes = Math.max(1024, Number.parseInt(options.maxBytes, 10) || MAX_HTML_EXTRACT_BYTES);
    const stat = await fs.promises.stat(filePath);
    if (stat.size > maxBytes) {
        const error = new Error(`HTML 文档大小超过正文解析上限 ${Math.round(maxBytes / 1024 / 1024)}MB。`);
        error.code = 'DOCUMENT_BUFFER_LIMIT_EXCEEDED';
        error.status = 413;
        throw error;
    }
    const buffer = await fs.promises.readFile(filePath);
    return extractHtmlText(decodeHtmlBuffer(buffer), options);
}

module.exports = {
    MAX_HTML_EXTRACT_BYTES,
    decodeHtmlBuffer,
    extractHtmlText,
    extractHtmlFileText
};
