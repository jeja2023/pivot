'use strict';

const { wrapByWidth } = require('../presentation-text-metrics');
const { estimateWidth } = require('./outline-ai-svg-readability-normalizer');
const { minimumBodyPx, toneFor } = require('./outline-visual-contract');
const { contrast } = require('../../../../client/chat/presentation-colors');
const { error } = require('./runtime');

// 明确选择的组件优先。默认模板用清单的指标和段落结构判断，不根据标题中的业务词猜测数据。
function layoutChoices(page, chosen, labelled, grouped) {
    const n = page.points.length;
    if (page.page === 1) return n <= 2 ? ['cover', 'opening'] : ['opening', 'opening-columns'];
    const options = [];
    if (chosen && chosen !== 'template') options.push(chosen);
    if (page.layoutHint === 'process') options.push(n <= 4 ? 'sequence' : 'steps');
    if (page.layoutHint === 'comparison') options.push('split');
    if (labelled >= 3 && labelled >= n - 1) {
        if (grouped) options.push('rows');
        options.push('sections');
    }
    if (page.valueCount && page.valueCount < n) options.push('metrics');
    if (n <= 2 && page.points.join('').length <= 100) options.push('statement');
    if (n === 3 && page.points.every(point => point.length <= 55)) options.push('sequence');
    options.push(n >= 4 ? 'grid' : 'linear', 'linear', 'grid');
    return [...new Set(options)];
}

function createComponentRenderer(design, { metrics, font, sizes, textObject, labelledText, minTextBoxHeight, escapeXml }) {
    const { bg, primary, accent, text, muted, border, surface, surfaceAlt } = design.palette;
    // 旧稿续作沿用原版式。新稿的反色标题和小号编号要为缩放后的笔画留出对比度余量。
    const layered = design.componentLayoutVersion === 2;
    const inverted = toneFor(design.productionProfile) === 'template'
        && (!layered || (contrast(bg, '#000000') >= 8 && contrast(bg, primary) >= 7));
    const headingInk = paper => contrast(paper, primary) < 7 && contrast(paper, text) > contrast(paper, primary) ? text : primary;
    const minimum = minimumBodyPx(design.productionProfile);
    const fontSize = size => sizes.find(value => value >= Math.max(size, minimum));
    const cache = new Map();
    function measure(value) {
        if (!cache.has(value)) {
            // Office 主题字体和中文回退字体会增加西文宽度，并在汉字与西文间留出间距。
            const advance = metrics.measure(value, 1, font);
            const transitions = value.match(/(?<=[a-z0-9])(?=\p{sc=Han})|(?<=\p{sc=Han})(?=[a-z0-9])/giu)?.length || 0;
            const latin = value.match(/[a-z0-9]/giu)?.length || 0;
            cache.set(value, advance + latin * 0.115 + transitions * 0.25);
        }
        return cache.get(value);
    }
    const rect = (id, x, y, w, h, color) => `<rect id="${id}" x="${x}" y="${y}" width="${w}" height="${h}" fill="${color}" data-pptx-role="decoration"/>`;
    const group = (id, x, y, w, h, body) => `<g id="${id}" data-pptx-bounds="${x} ${y} ${w} ${h}">${body}</g>`;
    const label = n => String(n).padStart(2, '0');
    const height = (rows, size) => minTextBoxHeight(rows.length, size, 0);
    return function render(page, variant, chosen) {
        cache.clear();
        const n = page.points.length;
        // 导出器给中西文混排和标点额外留宽。两种度量都能放下才允许继续在当前行排字。
        const wrap = (value, width, size, bold) => {
            const factor = bold ? 0.89 : 0.95;
            const advance = layered ? line => Math.max(measure(line), estimateWidth(line, 1, 0, bold) * factor) : measure;
            return wrapByWidth(value, width * factor * (page.reflow ? 0.87 : 1) / size, advance, { office: true });
        };
        const body = fontSize([28, 24, minimum][variant]);
        const gap = [26, 16, 10][variant];
        const left = 80, width = 1120;
        const output = [];
        const labels = page.points.map(point => /^([^：:]{2,13}[：:])(.+)$/u.exec(point));
        const choices = layoutChoices(page, chosen, labels.filter(Boolean).length, design.groupedText);
        const openingPage = layered && page.page === 1;
        // 密集首页先在同一字号下试完可用构图。最后一档优先通栏，避免最小字号相同时重复提交侧栏。
        if (openingPage && n > 2) {
            if (variant === 2) choices.push('opening-split');
            else choices.unshift('opening-split');
        }
        for (const kind of variant === 0 && !openingPage ? choices.slice(0, 1) : choices) {
            if (!body || !n) break;
            const front = kind === 'opening-split';
            const cover = kind === 'cover', opening = kind.startsWith('opening'), side = kind === 'statement' || front;
            const rows = kind === 'rows', sections = kind === 'sections';
            const shortTrio = layered && !variant && n === 3 && !page.tableHeadings?.length
                && page.points.every(point => point.length <= 46);
            const horizontal = kind === 'sequence' || (shortTrio && kind === 'steps'), metricsColumn = kind === 'metrics';
            const numbered = horizontal || kind === 'steps';
            const across = horizontal || (shortTrio && kind === 'grid');
            const two = !across && ['grid', 'split', 'metrics', 'opening-columns', 'sections'].includes(kind);
            if (horizontal && (n < 2 || n > 4) || two && n < 2) continue;
            let titleSize = fontSize(cover ? [64, 56, 48][variant] : front ? 56 : side ? 48 : [44, 36, 36][variant]);
            if (!titleSize) continue;
            const titleWidth = front ? 400 : side ? 380 : width;
            let title = wrap(page.title, titleWidth, titleSize, true);
            if (!side && !cover && title.length > 1) {
                const compact = fontSize(Math.max(32, body + 4));
                if (compact && compact < titleSize) {
                    titleSize = compact;
                    title = wrap(page.title, titleWidth, titleSize, true);
                }
            }
            if (title.length > 1 && title.at(-1).length <= 3) {
                const balanced = wrap(page.title, Math.floor(titleWidth * 0.74), titleSize, true);
                if (balanced.length === title.length) title = balanced;
            }
            const titleHeight = height(title, titleSize);
            const titleY = front ? Math.max(86, Math.floor((720 - titleHeight) / 2)) : cover ? 145 : side ? 124 : 48;
            const top = side ? 130 : titleY + titleHeight + (cover ? 52 : opening ? 54 : variant ? 30 : 44);
            if (titleY + titleHeight > 630 || top > 635) continue;
            const gutter = across && !layered ? 42 : kind === 'split' ? 96 : 64;
            const colWidth = across ? Math.floor((width - gutter * (n - 1)) / n)
                : two ? (width - gutter) / 2 : side ? 642 : width;
            const indent = numbered && !horizontal ? 74 : 0;
            const labelWidth = rows ? Math.min(316, Math.max(...labels.map(match => match ? Math.ceil(measure(match[1]) * body / 0.89) : 0))) : 0;
            const items = page.points.map((point, index) => {
                const stat = metricsColumn && index < page.valueCount || page.tableHeadings?.includes(index);
                const bold = stat && point.length <= 40;
                const size = bold && !variant ? fontSize(32) : body;
                const parts = (rows || sections) && labels[index];
                const lead = parts && wrap(parts[1], rows ? labelWidth : colWidth, body, true);
                const offset = rows && parts ? labelWidth + 38 : indent;
                const lines = wrap(parts ? parts[2] : point, colWidth - offset, size, bold);
                return { index, lines, lead, offset, bold, size, stat,
                    h: lead && sections ? height([...lead, ...lines], body) : Math.max(height(lines, size), lead ? height(lead, body) : 0) };
            });
            const columnHeight = column => column.reduce((sum, item) => sum + item.h + gap, -gap);
            let columns = [items];
            if (across) columns = items.map(item => [item]);
            else if (two) {
                // 按实际行高在相邻条目间寻找切分点，保持清单顺序及指标与说明的分区。
                let split = metricsColumn ? page.valueCount : 1;
                if (!metricsColumn) {
                    let best = Infinity;
                    for (let i = 1; i < n; i++) {
                        if (page.tableHeadings?.includes(i - 1)) continue;
                        const diff = Math.abs(columnHeight(items.slice(0, i)) - columnHeight(items.slice(i)));
                        if (diff < best) { best = diff; split = i; }
                    }
                    if (best === Infinity) continue;
                }
                columns = [items.slice(0, split), items.slice(split)];
            }
            const tallest = Math.max(...columns.map(columnHeight));
            const firstY = front ? 80 : top + (horizontal ? 94 : kind === 'split' && !variant ? 54 : 0);
            if (firstY + tallest > 640) continue;
            const color = cover && inverted ? bg : text;
            const canvas = cover && inverted ? primary : bg;
            const highlight = layered ? accent : primary;
            const titleColor = (cover || opening) && inverted ? bg
                : layered ? headingInk(opening || side ? surfaceAlt : bg) : side ? primary : text;
            if (opening && !front) {
                const inset = layered && !inverted ? 24 : 0;
                output.push(rect('title-band', inset, inset, 1280 - 2 * inset, top - 24 - inset, inverted ? primary : surfaceAlt));
            }
            if (side) output.push(rect('title-panel', 0, 0, 514, 720, front && inverted ? primary : surfaceAlt));
            const extraGap = column => column.length > 1 ? Math.min(layered ? 54 : 30, Math.floor((640 - firstY - tallest) / (column.length - 1))) : 0;
            const span = Math.max(...columns.map(column => columnHeight(column) + extraGap(column) * (column.length - 1)));
            const offset = layered && !cover && (!opening || front) ? Math.floor((640 - firstY - span) / 2) : 0;
            const start = firstY + offset;
            if (layered && !opening && !cover && !side) {
                // 版块底纹按实际折行高度铺设，保留文字框右侧和下方的导出复核留白。
                const pad = Math.min(32, offset);
                const panelTop = start - (horizontal ? 94 : 0) - 14 - pad, panelHeight = start + span + 20 + pad - panelTop;
                if (kind === 'split' || metricsColumn || across) {
                    for (const index of columns.keys()) {
                        const x = left + index * (colWidth + gutter) - 24;
                        const tint = metricsColumn ? index === 0 : kind === 'split' && index === 1;
                        output.push(rect('panel-' + index, x, panelTop, colWidth + 48, panelHeight, tint ? surfaceAlt : surface),
                            rect('panel-rule-' + index, x, panelTop - 4, colWidth + 48, 4, tint ? accent : primary));
                    }
                } else {
                    output.push(rect('body-panel', left - 24, panelTop, width + 48, panelHeight, surface));
                    if (kind === 'steps') output.push(rect('step-rail', left - 24, panelTop, 76, panelHeight, inverted ? primary : surfaceAlt));
                }
            } else if (metricsColumn) output.push(rect('metrics-panel', 54, top - 16, colWidth + 50, span + 34, surfaceAlt));
            if (cover || front) output.push(rect('cover-line', left, titleY - 34, 104, 6, inverted ? bg : highlight));
            else if (layered && !opening) output.push(rect('heading-line', left, titleY - 18, 68, 5, accent));
            else if (!opening && !side) output.push(rect('heading-line', left, top - 21, width, 3, primary));
            output.push(group('heading', left, titleY, titleWidth, titleHeight,
                textObject(title, left, titleY, titleWidth, titleHeight, titleSize, true, titleColor)));
            if (two && !metricsColumn && (!layered || kind !== 'split')) output.push(rect('column-rule', left + colWidth + gutter / 2, start, 2, span, border));
            for (const [col, column] of columns.entries()) {
                const x = side ? 558 : left + col * (colWidth + gutter);
                let y = start;
                const rowGap = gap + extraGap(column);
                for (const [row, item] of column.entries()) {
                    const id = 'point-' + (item.index + 1);
                    if (row && rowGap >= 24 && !numbered && !cover) output.push(rect(id + '-line', x, y - Math.floor(rowGap / 2), colWidth, 1, border));
                    if (numbered) {
                        const size = horizontal ? 44 : body;
                        const ny = horizontal ? top + offset + 4 : y;
                        const indexColor = layered && !horizontal ? (inverted ? bg : headingInk(surfaceAlt)) : highlight;
                        output.push(group('index-' + (item.index + 1), x, ny, horizontal ? 96 : 68, height([''], size),
                            textObject([label(item.index + 1)], x, ny, horizontal ? 96 : 68, height([''], size), size, true, indexColor)));
                        if (horizontal) output.push(rect(id + '-track', x, top + offset + 74, colWidth, layered ? 1 : 3, layered ? border : primary));
                    }
                    const tx = x + item.offset, tw = colWidth - item.offset;
                    const lead = rows && item.lead ? textObject(item.lead, x, y, labelWidth, item.h, body, true, primary) : '';
                    const content = sections && item.lead ? labelledText(item.lead, item.lines, tx, y, tw, item.h, body)
                        : lead + textObject(item.lines, tx, y, tw, item.h, item.size, item.bold, item.stat && !(layered && cover && inverted) ? highlight : color);
                    output.push(group(id, x + indent, y, colWidth - indent, item.h, content));
                    y += item.h + rowGap;
                }
            }
            if (!cover) output.push(group('page-number', 1148, 666, 56, 34,
                textObject([label(page.page)], 1148, 666, 56, 34, 16, false, muted)));
            const role = page.page === 1 ? 'cover' : 'content';
            return `<svg xmlns="http://www.w3.org/2000/svg" id="${escapeXml(page.id)}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="${font}" data-pptx-page-role="${role}" data-outline-composition="${kind}">
<rect id="background" width="1280" height="720" fill="${canvas}" data-pptx-role="background"/>
${output.join('\n')}
</svg>`;
        }
        throw error('本页正文超过可读版式容量，请精简要点或增加页数。', 'PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW', 422);
    };
}

module.exports = { createComponentRenderer };
