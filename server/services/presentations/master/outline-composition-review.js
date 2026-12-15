'use strict';

const { NS, children, all, text, parse: parseSvg } = require('../presentation-pptx-xml');
const { isStructuralSlideToken } = require('./authoring-pages');
const { compositionFor } = require('./outline-visual-contract');

const visualTransform = node => {
    if (node.localName === 'graphicFrame') return children(node, NS.p, 'xfrm')[0];
    const props = children(node, NS.p).find(child => ['spPr', 'grpSpPr'].includes(child.localName));
    return props && children(props, NS.a, 'xfrm')[0];
};

function elementBox(node, slideSize) {
    const transform = visualTransform(node);
    if (!transform) return null;
    const offset = children(transform, NS.a, 'off')[0], extent = children(transform, NS.a, 'ext')[0];
    if (!offset || !extent) return null;
    const x = Number(offset.getAttribute('x')) / slideSize.width, y = Number(offset.getAttribute('y')) / slideSize.height;
    const w = Number(extent.getAttribute('cx')) / slideSize.width, h = Number(extent.getAttribute('cy')) / slideSize.height;
    return [x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 ? { x, y, w, h } : null;
}

const compact = value => String(value || '').normalize('NFKC').replace(/\s+/gu, '');

function containsPoint(node, point) {
    const paragraphs = all(node, NS.a, 'p').map(text).map(compact);
    const expected = compact(point);
    return paragraphs.includes(expected) || paragraphs.join('').includes(expected);
}

function fontTooSmall(node, minimum, page, total) {
    return all(node, NS.p, 'sp').some(shape => {
        const value = text(shape).trim();
        if (!value || isStructuralSlideToken(value, { page: page.page, totalPages: total })) return false;
        return all(shape, NS.a, 'r').some(run => {
            if (!text(run).trim()) return false;
            const paragraph = run.parentNode;
            const explicit = children(run, NS.a, 'rPr')[0]?.getAttribute('sz');
            const inherited = all(paragraph, NS.a, 'defRPr')[0]?.getAttribute('sz');
            return !(Number(explicit || inherited) >= (minimum - 0.05) * 100);
        });
    });
}

function geometrySignature(regions) {
    // 用布局区而非文本长度比较。文本自身占宽的末端变化不构成布局差异。
    return regions.map(({ box, title }) => [title ? 'title' : 'content', Math.round(box.x * 20),
        Math.round(box.y * 20), ...(title ? [] : [Math.round(box.w * 10), Math.round(box.h * 10)])])
        .map(row => row.join(':')).sort().join('|');
}

function mergeBoxes(list) {
    const minX = Math.min(...list.map(b => b.x));
    const minY = Math.min(...list.map(b => b.y));
    const maxX = Math.max(...list.map(b => b.x + b.w));
    const maxY = Math.max(...list.map(b => b.y + b.h));
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function describeFinalComposition(tree, page, slideSize, profile, totalPages) {
    const family = compositionFor(page, totalPages);
    const topNodes = children(tree, NS.p);
    const regions = topNodes.flatMap(node => {
        const box = elementBox(node, slideSize);
        const title = containsPoint(node, page.title);
        const pointIndices = page.points.flatMap((point, index) => containsPoint(node, point) ? [index] : []);
        return box && (title || pointIndices.length) ? [{ box, title, pointIndices }] : [];
    });
    // 若要点因拆排分散在同级相邻文本 <p:sp> 中，通过滑窗合并还原对应的主体区域外包框。
    const matchedPoints = new Set(regions.flatMap(item => item.pointIndices));
    if (matchedPoints.size < page.points.length) {
        const spEntries = topNodes.map(node => ({
            node,
            box: node.localName === 'sp' ? elementBox(node, slideSize) : null,
            txt: node.localName === 'sp' ? compact(text(node)) : ''
        }));
        for (let first = 0; first < spEntries.length; first++) {
            if (!spEntries[first].txt || !spEntries[first].box) continue;
            let combined = '';
            const boxes = [];
            for (let last = first; last < spEntries.length && combined.length < 320; last++) {
                const entry = spEntries[last];
                if (entry.node.localName === 'grpSp' || entry.node.localName === 'graphicFrame') break;
                if (!entry.txt || !entry.box) continue;
                combined += entry.txt;
                boxes.push(entry.box);
                const newlyMatched = page.points.flatMap((pt, idx) => !matchedPoints.has(idx) && combined.includes(compact(pt)) ? [idx] : []);
                if (newlyMatched.length) {
                    for (const idx of newlyMatched) matchedPoints.add(idx);
                    regions.push({ box: mergeBoxes(boxes), title: false, pointIndices: newlyMatched });
                    first = last;
                    break;
                }
            }
        }
    }
    const body = regions.filter(item => item.pointIndices.length > 0);
    const boxes = body.map(item => item.box);
    const leftRight = boxes.some(a => boxes.some(b => b.x - (a.x + a.w) >= -0.025
        && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0.02));
    const minPt = profile ? Number(profile.minimumBodyFontPt || 18) : 15;
    const hardMinPt = Math.min(minPt, 13.5);
    let issue = '';
    const warnings = [];
    if (regions.some(({ box }) => box.x < -0.02 || box.y < -0.02 || box.x + box.w > 1.02 || box.y + box.h > 1.02)) {
        issue = '最终页面的内容对象超出画布';
    } else if (fontTooSmall(tree, hardMinPt, page, totalPages)) {
        issue = '最终页面的字号低于已确认的正文最小字号';
    } else {
        if (fontTooSmall(tree, minPt, page, totalPages)) {
            warnings.push(`第 ${page.page} 页存在略低于目标字号（${minPt}pt）的紧凑排版文字。`);
        }
        if (family === 'comparison' && page.points.length > 1 && !leftRight && body.length < 2) {
            warnings.push(`第 ${page.page} 页对比项未拆分为并列或分栏卡片。`);
        } else if (family === 'process' && page.points.length > 1 && body.length < 2) {
            warnings.push(`第 ${page.page} 页流程步骤集中在单个区域，如需分段展示可单页重排。`);
        }
    }
    return { page: page.page, family, regions: regions.length, signature: geometrySignature(regions), issue, warnings,
        frames: regions.map(item => item.box) };
}

const compositionGroup = family => (family === 'grid' || family === 'content') ? 'body' : family;

function describeSvgComposition(svg, page, totalPages) {
    const family = compositionFor(page, totalPages);
    let doc;
    try { doc = parseSvg(svg); } catch (_) { return { page: page.page, family, regions: 0, signature: '' }; }
    const root = doc?.documentElement;
    if (!root) return { page: page.page, family, regions: 0, signature: '' };
    const titleKey = compact(page.title);
    const pointKeys = (page.points || []).map(compact).filter(Boolean);
    const regions = [];
    for (let child = root.firstChild; child; child = child.nextSibling) {
        if (child.nodeType !== 1 || child.localName !== 'g') continue;
        const role = String(child.getAttribute('data-pptx-role') || '').trim().toLowerCase();
        if (role === 'decoration' || role === 'background' || role === 'page-number') continue;
        const parts = String(child.getAttribute('data-pptx-bounds') || '').trim().split(/[\s,]+/u).map(Number);
        if (parts.length !== 4 || parts.some(n => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) continue;
        const content = compact(child.textContent || '');
        const title = Boolean(titleKey && content.includes(titleKey));
        const hasPoint = pointKeys.some(pt => content.includes(pt));
        if (!title && !hasPoint) continue;
        regions.push({
            box: { x: parts[0] / 1280, y: parts[1] / 720, w: parts[2] / 1280, h: parts[3] / 720 },
            title
        });
    }
    return { page: page.page, family, regions: regions.length, signature: geometrySignature(regions) };
}

function repeatedComposition(pages) {
    const seen = new Map();
    for (const item of pages) {
        if (!item.signature || item.regions < 2 || item.family === 'evidence') continue;
        const group = compositionGroup(item.family);
        const first = seen.get(item.signature);
        if (first && first.group !== group) return { page: item.page, previousPage: first.page };
        seen.set(item.signature, { ...item, group });
    }
    return null;
}

module.exports = { describeFinalComposition, describeSvgComposition, repeatedComposition };
