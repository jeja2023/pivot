(function (factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else {
        window.Pivot.presentationGraphics = api;
        window.Pivot.exposeModule?.('apps.presentations.graphics', api);
    }
})(function () {
    'use strict';

    // 编辑器、演讲者视图及服务端导出共用的纯场景计算。
    const VERSION = '2.0.0';
    const PALETTE = ['#1769AA', '#5B8FF9', '#2E8B57', '#D89827', '#7A5AF8', '#C84A4A'];
    const n = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
    const color = (value, fallback = '#1769AA') => /^#[0-9a-f]{6}$/i.test(String(value)) ? value : fallback;
    const xml = value => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    const rounded = value => Math.round(n(value) * 1000) / 1000;
    const formatNumber = value => Math.abs(value) >= 1e6 ? `${rounded(value / 1e6)}M` : Math.abs(value) >= 1e4 ? `${rounded(value / 1e3)}k` : String(rounded(value));
    const luminance = hex => {
        const raw = color(hex, '#FFFFFF').slice(1);
        const channel = offset => {
            const c = parseInt(raw.slice(offset, offset + 2), 16) / 255;
            return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
    };
    const isDarkHex = hex => luminance(hex) < 0.18;
    const mixHex = (hexA, hexB, ratio) => {
        const a = color(hexA, '#FFFFFF').slice(1), b = color(hexB, '#000000').slice(1);
        const t = Math.max(0, Math.min(1, n(ratio)));
        const ch = offset => Math.round(parseInt(a.slice(offset, offset + 2), 16) * (1 - t) + parseInt(b.slice(offset, offset + 2), 16) * t).toString(16).padStart(2, '0');
        return `#${ch(0)}${ch(2)}${ch(4)}`.toUpperCase();
    };
    const text = (x, y, value, size, fill = '#475467', anchor = 'middle', weight = 400) => `<text x="${rounded(x)}" y="${rounded(y)}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" fill="${color(fill, '#475467')}">${xml(value)}</text>`;

    function chartScene(element, width = element.width, height = element.height) {
        width = Math.max(1, n(width, 640)); height = Math.max(1, n(height, 360));
        const rows = element.data?.rows || [], columns = element.data?.columns || [];
        const palette = element.options?.colors?.length ? element.options.colors.map(value => color(value)) : PALETTE;
        const size = Math.max(10, Math.min(32, n(element.options?.labelFontSize, 14)));
        const legend = element.options?.showLegend === true && columns.length > 2;
        const pad = { left: Math.min(72, Math.max(46, width * 0.1)), right: 24, top: (element.title ? size + 16 : 12) + (element.options?.showLabels ? size + 6 : 0), bottom: size * (legend ? 3.8 : 2) + 14 };
        const plot = { x: pad.left, y: pad.top, width: Math.max(1, width - pad.left - pad.right), height: Math.max(1, height - pad.top - pad.bottom) };
        const isHorizontal = element.chartType === 'bar' && element.options?.barOrientation === 'horizontal';
        const isStacked = element.chartType === 'bar' && element.options?.stacked === true;
        const series = columns.slice(1).map((name, index) => ({ name: String(name), index, color: palette[index % palette.length], values: rows.map(row => n(row[index + 1])) }));
        let min = 0, max = 1;
        if (isStacked) {
            const totals = rows.map((_, rowIdx) => series.reduce((sum, item) => sum + Math.max(0, item.values[rowIdx] || 0), 0));
            const negTotals = rows.map((_, rowIdx) => series.reduce((sum, item) => sum + Math.min(0, item.values[rowIdx] || 0), 0));
            min = Math.min(0, ...negTotals);
            max = Math.max(0, ...totals);
        } else {
            const values = series.flatMap(item => item.values);
            min = Math.min(0, ...values);
            max = Math.max(0, ...values);
        }
        if (min === max) max = min + 1;
        const range = max - min;
        const y = value => plot.y + (max - value) / range * plot.height;
        const zero = y(0);
        const marks = [];
        if (isHorizontal) {
            const xScale = value => plot.x + (value - min) / range * plot.width;
            const zeroX = xScale(0);
            const posAcc = rows.map(() => 0);
            const negAcc = rows.map(() => 0);
            series.forEach(item => item.values.forEach((value, row) => {
                const group = plot.height / Math.max(1, rows.length);
                const barH = isStacked ? group * 0.68 : group * 0.72 / Math.max(1, series.length);
                const barY = isStacked ? plot.y + group * row + group * 0.16 : plot.y + group * row + group * 0.14 + item.index * barH;
                const startVal = isStacked ? (value >= 0 ? posAcc[row] : negAcc[row]) : 0;
                const endVal = startVal + value;
                if (isStacked) { if (value >= 0) posAcc[row] = endVal; else negAcc[row] = endVal; }
                const x1 = xScale(startVal), x2 = xScale(endVal);
                marks.push({ series: item.index, row, value, x: Math.min(x1, x2), y: barY, width: Math.abs(x2 - x1), height: barH, zero: zeroX, horizontal: true, color: item.color });
            }));
        } else {
            const posAcc = rows.map(() => 0);
            const negAcc = rows.map(() => 0);
            series.forEach(item => item.values.forEach((value, row) => {
                const group = plot.width / Math.max(1, rows.length);
                const barWidth = isStacked ? group * 0.68 : group * 0.72 / Math.max(1, series.length);
                const x = element.chartType === 'bar'
                    ? (isStacked ? plot.x + group * row + group * 0.16 : plot.x + group * row + group * 0.14 + item.index * barWidth)
                    : plot.x + (rows.length <= 1 ? plot.width / 2 : row * plot.width / (rows.length - 1));
                const startVal = isStacked && element.chartType === 'bar' ? (value >= 0 ? posAcc[row] : negAcc[row]) : 0;
                const endVal = startVal + value;
                if (isStacked && element.chartType === 'bar') { if (value >= 0) posAcc[row] = endVal; else negAcc[row] = endVal; }
                const y1 = y(startVal), y2 = y(endVal);
                marks.push({ series: item.index, row, value, x, y: y2, width: barWidth, height: Math.abs(y1 - y2), zero: y1, color: item.color });
            }));
        }
        return { width, height, rows, series, plot, min, max, zero, size, legend, marks, palette, isHorizontal, isStacked };
    }

    function chartSvg(element, width, height) {
        const scene = chartScene(element, width, height);
        const { rows, series, plot, zero, size, palette } = scene;
        const bg = element.options?.background ? color(element.options.background, '#FFFFFF') : '#FFFFFF';
        const textFill = element.options?.textColor ? color(element.options.textColor, '#475467') : '#475467';
        const titleFill = element.options?.textColor ? color(element.options.textColor, '#1F2937') : '#1F2937';
        const axisTextFill = element.options?.textColor ? color(element.options.textColor, '#667085') : '#667085';
        const gridStroke = element.options?.gridColor ? color(element.options.gridColor, '#E4E7EC') : '#E4E7EC';
        const axisStroke = element.options?.gridColor ? color(element.options.gridColor, '#98A2B3') : '#98A2B3';
        const darkBg = isDarkHex(bg);
        const gradPrefix = 'cg_' + String(element.id || 'chart').replace(/[^A-Za-z0-9_-]/g, '_');
        const barDefs = element.chartType === 'bar' ? `<defs>${series.map(item => {
            const c = color(item.color);
            const cEnd = mixHex(c, darkBg ? '#000000' : bg, darkBg ? 0.24 : 0.14);
            const coords = scene.isHorizontal ? 'x1="0%" y1="0%" x2="100%" y2="0%"' : 'x1="0%" y1="0%" x2="0%" y2="100%"';
            return `<linearGradient id="${gradPrefix}_${item.index}" ${coords}><stop offset="0%" stop-color="${c}"/><stop offset="100%" stop-color="${cEnd}"/></linearGradient>`;
        }).join('')}</defs>` : '';
        const pieces = [barDefs, `<rect width="${scene.width}" height="${scene.height}" fill="${bg}"/>`];
        if (element.title) pieces.push(text(plot.x, size + 5, element.title, size, titleFill, 'start', 700));
        if (['pie', 'doughnut'].includes(element.chartType)) {
            const values = series[0]?.values || [], total = values.reduce((sum, value) => sum + Math.max(0, value), 0);
            const cx = plot.x + plot.width / 2, cy = plot.y + plot.height / 2, radius = Math.min(plot.width, plot.height) * 0.39;
            let start = -Math.PI / 2;
            values.forEach((value, index) => {
                const fraction = total > 0 ? Math.max(0, value) / total : 0, angle = fraction * Math.PI * 2, end = start + angle;
                const fill = color(palette[index % palette.length]);
                if (fraction >= 1 - 1e-10) pieces.push(`<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${fill}"/>`);
                else if (fraction > 0) pieces.push(`<path d="M ${cx} ${cy} L ${cx + radius * Math.cos(start)} ${cy + radius * Math.sin(start)} A ${radius} ${radius} 0 ${angle > Math.PI ? 1 : 0} 1 ${cx + radius * Math.cos(end)} ${cy + radius * Math.sin(end)} Z" fill="${fill}" stroke="${bg}" stroke-width="2"/>`);
                const middle = start + angle / 2;
                if (fraction > 0) pieces.push(text(cx + radius * 1.15 * Math.cos(middle), cy + radius * 1.15 * Math.sin(middle), `${rows[index][0]}${element.options?.showLabels ? ` ${formatNumber(value)}` : ''}`, size, textFill, 'middle', 500));
                start = end;
            });
            if (element.chartType === 'doughnut') pieces.push(`<circle cx="${cx}" cy="${cy}" r="${radius * 0.56}" fill="${bg}"/>`);
        } else if (element.chartType === 'radar') {
            const count = Math.max(3, rows.length);
            const cx = plot.x + plot.width / 2, cy = plot.y + plot.height / 2;
            const radius = Math.min(plot.width, plot.height) * 0.36;
            const maxVal = Math.max(1, scene.max);
            for (let level = 1; level <= 4; level++) {
                const lr = radius * level / 4;
                const ring = Array.from({ length: count }, (_, i) => {
                    const a = -Math.PI / 2 + (i * Math.PI * 2) / count;
                    return `${rounded(cx + lr * Math.cos(a))},${rounded(cy + lr * Math.sin(a))}`;
                }).join(' ');
                pieces.push(`<polygon points="${ring}" fill="none" stroke="${gridStroke}"/>`);
            }
            for (let i = 0; i < count; i++) {
                const a = -Math.PI / 2 + (i * Math.PI * 2) / count;
                pieces.push(`<line x1="${cx}" y1="${cy}" x2="${rounded(cx + radius * Math.cos(a))}" y2="${rounded(cy + radius * Math.sin(a))}" stroke="${gridStroke}"/>`);
                if (rows[i]) pieces.push(text(cx + (radius + size * 1.1) * Math.cos(a), cy + (radius + size * 1.1) * Math.sin(a) + size * 0.3, rows[i][0], size, textFill));
            }
            series.forEach(item => {
                const pts = Array.from({ length: count }, (_, i) => {
                    const v = Math.max(0, item.values[i] || 0);
                    const r = radius * v / maxVal;
                    const a = -Math.PI / 2 + (i * Math.PI * 2) / count;
                    return `${rounded(cx + r * Math.cos(a))},${rounded(cy + r * Math.sin(a))}`;
                }).join(' ');
                pieces.push(`<polygon data-series="${item.index}" points="${pts}" fill="${color(item.color)}" fill-opacity="0.2" stroke="${color(item.color)}" stroke-width="2"/>`);
            });
        } else if (scene.isHorizontal) {
            const xScale = value => plot.x + (value - scene.min) / Math.max(1e-9, scene.max - scene.min) * plot.width;
            const zeroX = xScale(0);
            for (let i = 0; i <= 4; i++) {
                const value = scene.min + (scene.max - scene.min) * i / 4;
                const x = plot.x + i * plot.width / 4;
                pieces.push(`<line x1="${x}" y1="${plot.y}" x2="${x}" y2="${plot.y + plot.height}" stroke="${gridStroke}" stroke-opacity="0.65" stroke-dasharray="${i === 0 ? '' : '3 3'}"/>`, text(x, plot.y + plot.height + size + 7, formatNumber(value), size, axisTextFill));
            }
            pieces.push(`<line x1="${zeroX}" y1="${plot.y}" x2="${zeroX}" y2="${plot.y + plot.height}" stroke="${axisStroke}" stroke-width="1.3"/>`);
            series.forEach(item => {
                const marks = scene.marks.filter(mark => mark.series === item.index);
                marks.forEach(mark => pieces.push(`<rect data-series="${mark.series}" data-row="${mark.row}" x="${rounded(mark.x)}" y="${rounded(mark.y)}" width="${rounded(mark.width)}" height="${rounded(mark.height)}" rx="4" fill="url(#${gradPrefix}_${item.index})"/>`));
                if (element.options?.showLabels) marks.forEach(mark => pieces.push(text(mark.x + mark.width + 6, mark.y + mark.height / 2 + size * 0.35, formatNumber(mark.value), size, textFill, 'start', 600)));
            });
            rows.forEach((row, index) => {
                const cy = plot.y + (index + 0.5) * plot.height / Math.max(1, rows.length) + size * 0.35;
                pieces.push(text(plot.x - 10, cy, row[0], size, textFill, 'end', 500));
            });
            if (scene.legend) series.forEach((item, index) => {
                const x = plot.x + index * plot.width / Math.max(1, series.length), y = scene.height - Math.max(10, size * 0.72);
                pieces.push(`<circle cx="${rounded(x + 5)}" cy="${rounded(y - size * 0.34)}" r="5" fill="${color(item.color)}"/>`, text(x + 16, y, item.name, size, textFill, 'start', 500));
            });
        } else {
            for (let i = 0; i <= 4; i++) {
                const value = scene.min + (scene.max - scene.min) * i / 4, y = plot.y + plot.height - i * plot.height / 4;
                pieces.push(`<line x1="${plot.x}" y1="${y}" x2="${plot.x + plot.width}" y2="${y}" stroke="${gridStroke}" stroke-opacity="0.65" stroke-dasharray="${i === 0 ? '' : '3 3'}"/>`, text(plot.x - 10, y + size * 0.35, formatNumber(value), size, axisTextFill, 'end'));
            }
            pieces.push(`<line x1="${plot.x}" y1="${zero}" x2="${plot.x + plot.width}" y2="${zero}" stroke="${axisStroke}" stroke-width="1.3"/>`);
            series.forEach(item => {
                const marks = scene.marks.filter(mark => mark.series === item.index);
                if (element.chartType === 'bar') marks.forEach(mark => pieces.push(`<rect data-series="${mark.series}" data-row="${mark.row}" x="${rounded(mark.x)}" y="${rounded(Math.min(mark.zero, mark.y))}" width="${rounded(mark.width * 0.9)}" height="${rounded(mark.height)}" rx="4" fill="url(#${gradPrefix}_${item.index})"/>`));
                else if (marks.length) {
                    const points = marks.map(mark => `${rounded(mark.x)},${rounded(mark.y)}`).join(' ');
                    if (element.chartType === 'area') pieces.push(`<polygon points="${marks[0].x},${zero} ${points} ${marks.at(-1).x},${zero}" fill="${color(item.color)}" fill-opacity="0.18"/>`);
                    pieces.push(`<polyline data-series="${item.index}" points="${points}" fill="none" stroke="${color(item.color)}" stroke-width="2.5"/>`);
                    marks.forEach(mark => pieces.push(`<circle data-series="${mark.series}" data-row="${mark.row}" cx="${rounded(mark.x)}" cy="${rounded(mark.y)}" r="4" fill="${color(mark.color)}" stroke="${bg}" stroke-width="1.5"/>`));
                }
                if (element.options?.showLabels) marks.forEach(mark => pieces.push(text(mark.x + (element.chartType === 'bar' ? mark.width * 0.45 : 0), mark.y + (mark.value < 0 ? size + 4 : -7), formatNumber(mark.value), size, textFill, 'middle', 600)));
            });
            rows.forEach((row, index) => {
                const x = element.chartType === 'bar' ? plot.x + (index + 0.5) * plot.width / Math.max(1, rows.length) : plot.x + (rows.length <= 1 ? plot.width / 2 : index * plot.width / (rows.length - 1));
                pieces.push(text(x, plot.y + plot.height + size + 7, row[0], size, textFill, 'middle', 500));
            });
            if (scene.legend) series.forEach((item, index) => {
                const x = plot.x + index * plot.width / Math.max(1, series.length), y = scene.height - Math.max(10, size * 0.72);
                pieces.push(`<circle cx="${rounded(x + 5)}" cy="${rounded(y - size * 0.34)}" r="5" fill="${color(item.color)}"/>`, text(x + 16, y, item.name, size, textFill, 'start', 500));
            });
        }
        return `<svg xmlns="http://www.w3.org/2000/svg" width="${scene.width}" height="${scene.height}" viewBox="0 0 ${scene.width} ${scene.height}" role="img">${pieces.join('')}</svg>`;
    }

    function diagramScene(element) {
        const width = Math.max(1, n(element.width, 800)), height = Math.max(1, n(element.height, 300));
        const source = element.graph?.nodes?.length ? element.graph.nodes : (element.items || []).map((label, index) => ({ id: `node_${index + 1}`, label }));
        const count = source.length, kind = element.diagramType || 'process';
        const generated = [];
        if (!element.graph?.edges) {
            if (kind === 'hierarchy' || kind === 'relationship') source.slice(1).forEach(node => generated.push({ from: source[0].id, to: node.id }));
            else source.slice(1).forEach((node, index) => generated.push({ from: source[index].id, to: node.id }));
            if (kind === 'cycle' && count > 1) generated.push({ from: source[count - 1].id, to: source[0].id });
        }
        const edges = (element.graph?.edges || generated).map((edge, index) => ({ ...edge, id: edge.id || `edge_${index + 1}` }));
        const inset = 12, size = Math.max(10, n(element.style?.fontSize, 16));
        let nodeWidth, nodeHeight;
        const nodes = source.map(node => ({ ...node, label: String(node.label ?? ''), x: 0, y: 0, width: 0, height: 0 }));
        if (kind === 'cycle' || kind === 'relationship') {
            nodeWidth = Math.min(width * 0.3, Math.max(88, width / Math.max(3, Math.ceil(count / 2) + 0.75)));
            nodeHeight = Math.min(height * 0.28, Math.max(40, size * 3.4));
            const rx = Math.max(0, (width - nodeWidth) / 2 - inset), ry = Math.max(0, (height - nodeHeight) / 2 - inset);
            nodes.forEach((node, index) => {
                const angle = -Math.PI / 2 + index * Math.PI * 2 / Math.max(1, count);
                node.x = width / 2 + rx * Math.cos(angle) - nodeWidth / 2; node.y = height / 2 + ry * Math.sin(angle) - nodeHeight / 2;
            });
        } else if (kind === 'hierarchy') {
            const incoming = new Map(nodes.map(node => [node.id, 0])), depth = new Map(nodes.map(node => [node.id, 0]));
            const children = new Map(nodes.map(node => [node.id, []]));
            edges.forEach(edge => { if (incoming.has(edge.to) && children.has(edge.from)) { incoming.set(edge.to, incoming.get(edge.to) + 1); children.get(edge.from).push(edge.to); } });
            const queue = nodes.filter(node => !incoming.get(node.id)).map(node => node.id);
            let visited = 0;
            while (queue.length) {
                const id = queue.shift(); visited++;
                children.get(id).forEach(next => { depth.set(next, Math.max(depth.get(next), depth.get(id) + 1)); incoming.set(next, incoming.get(next) - 1); if (!incoming.get(next)) queue.push(next); });
            }
            if (visited !== nodes.length) throw new Error('层级图包含循环，请改用关系图或修正连接。');
            const levels = Math.max(0, ...depth.values()) + 1;
            const widest = Math.max(1, ...Array.from({ length: levels }, (_, level) => nodes.filter(node => depth.get(node.id) === level).length));
            nodeWidth = Math.min(240, Math.max(1, (width - inset * 2) / widest - 16));
            nodeHeight = Math.min(size * 3, Math.max(1, (height - inset * 2) / levels - 16));
            for (let level = 0; level < levels; level++) {
                const row = nodes.filter(node => depth.get(node.id) === level);
                row.forEach((node, index) => { node.x = (index + 0.5) * width / row.length - nodeWidth / 2; node.y = inset + level * (height - inset * 2 - nodeHeight) / Math.max(1, levels - 1); });
            }
        } else if (kind === 'pyramid' || kind === 'funnel') {
            const safeCount = Math.max(1, count);
            const gap = 10;
            const tierHeight = Math.max(24, (height - inset * 2 - gap * (safeCount - 1)) / safeCount);
            const maxW = Math.max(80, width - inset * 2);
            const minW = Math.max(64, maxW * 0.34);
            nodes.forEach((node, index) => {
                const ratio = safeCount === 1 ? 1 : (kind === 'pyramid' ? index / (safeCount - 1) : (safeCount - 1 - index) / (safeCount - 1));
                const tierW = minW + (maxW - minW) * ratio;
                node.width = tierW;
                node.height = tierHeight;
                node.x = (width - tierW) / 2;
                node.y = inset + index * (tierHeight + gap);
            });
            nodeWidth = maxW;
            nodeHeight = tierHeight;
        } else if (kind === 'matrix') {
            const cols = count <= 2 ? Math.max(1, count) : 2;
            const rows = Math.max(1, Math.ceil(count / cols));
            const gap = 16;
            nodeWidth = Math.max(40, (width - inset * 2 - gap * (cols - 1)) / cols);
            nodeHeight = Math.max(32, (height - inset * 2 - gap * (rows - 1)) / rows);
            nodes.forEach((node, index) => {
                const row = Math.floor(index / cols), col = index % cols;
                node.x = inset + col * (nodeWidth + gap);
                node.y = inset + row * (nodeHeight + gap);
            });
        } else {
            const columns = Math.max(1, Math.min(count, Math.floor(width / Math.max(130, size * 6))));
            const rows = Math.ceil(count / columns);
            nodeWidth = Math.max(1, (width - inset * 2 - 36 * (columns - 1)) / columns);
            nodeHeight = Math.min(Math.max(size * 4.4, 132), Math.max(1, (height - inset * 2 - 28 * (rows - 1)) / Math.max(1, rows)));
            nodes.forEach((node, index) => {
                const row = Math.floor(index / columns), col = row % 2 ? columns - 1 - index % columns : index % columns;
                node.x = inset + col * (nodeWidth + 36); node.y = rows === 1 ? (height - nodeHeight) / 2 : inset + row * (height - inset * 2 - nodeHeight) / Math.max(1, rows - 1);
            });
        }
        nodes.forEach(node => { if (!node.width) node.width = nodeWidth; if (!node.height) node.height = nodeHeight; });
        const byId = new Map(nodes.map(node => [node.id, node]));
        const boundary = (from, to) => {
            const dx = to.x + to.width / 2 - from.x - from.width / 2, dy = to.y + to.height / 2 - from.y - from.height / 2;
            const scale = 1 / Math.max(Math.abs(dx) / Math.max(0.001, from.width / 2), Math.abs(dy) / Math.max(0.001, from.height / 2), 0.001);
            return { x: from.x + from.width / 2 + dx * scale, y: from.y + from.height / 2 + dy * scale };
        };
        return { width, height, nodes, edges: edges.flatMap(edge => {
            const from = byId.get(edge.from), to = byId.get(edge.to);
            return from && to ? [{ ...edge, start: boundary(from, to), end: boundary(to, from) }] : [];
        }) };
    }

    function diagramSvg(element) {
        const scene = diagramScene(element), style = element.style || {}, kind = element.diagramType || 'process';
        const stroke = color(style.stroke), rawFill = color(style.fill, '#EFF6FF'), font = color(style.textColor, '#1E3A8A'), size = Math.max(10, n(style.fontSize, 16));
        const dark = isDarkHex(rawFill);
        const cardFill = dark ? mixHex(rawFill, '#FFFFFF', 0.065) : (rawFill.toUpperCase() === '#FFFFFF' ? '#FFFFFF' : mixHex(rawFill, '#FFFFFF', 0.65));
        const edgeStroke = dark ? mixHex(stroke, '#FFFFFF', 0.14) : stroke;
        const badgeBg = dark ? mixHex(cardFill, stroke, 0.28) : mixHex(cardFill, stroke, 0.14);
        const badgeText = dark ? font : stroke;
        const marker = 'arrow_' + String(element.id || 'diagram').replace(/[^A-Za-z0-9_-]/g, '_');
        const pieces = [`<defs><marker id="${marker}" markerWidth="9" markerHeight="9" refX="7.5" refY="4.5" orient="auto"><path d="M1,1.5 L8,4.5 L1,7.5 z" fill="${edgeStroke}"/></marker></defs>`];
        if (kind === 'cycle' && scene.nodes.length > 1) {
            const first = scene.nodes[0];
            const rx = Math.max(12, (scene.width - first.width) / 2 - 12);
            const ry = Math.max(12, (scene.height - first.height) / 2 - 12);
            pieces.push(`<ellipse cx="${rounded(scene.width / 2)}" cy="${rounded(scene.height / 2)}" rx="${rounded(rx)}" ry="${rounded(ry)}" fill="none" stroke="${edgeStroke}" stroke-opacity="0.28" stroke-width="1.5" stroke-dasharray="6 6"/>`);
        }
        scene.edges.forEach(edge => {
            pieces.push(`<line data-edge="${xml(edge.id)}" x1="${rounded(edge.start.x)}" y1="${rounded(edge.start.y)}" x2="${rounded(edge.end.x)}" y2="${rounded(edge.end.y)}" stroke="${edgeStroke}" stroke-opacity="0.86" stroke-width="2"${edge.directed === false ? '' : ` marker-end="url(#${marker})"`}/>`);
            if (edge.directed !== false) pieces.push(`<circle cx="${rounded(edge.start.x)}" cy="${rounded(edge.start.y)}" r="3" fill="${edgeStroke}" fill-opacity="0.88"/>`);
            if (edge.label) {
                const mx = (edge.start.x + edge.end.x) / 2, my = (edge.start.y + edge.end.y) / 2 - 5;
                pieces.push(text(mx, my, edge.label, size * 0.78, font, 'middle', 500));
            }
        });
        const total = Math.max(1, scene.nodes.length);
        scene.nodes.forEach((node, idx) => {
            const stepped = kind === 'pyramid' || kind === 'funnel';
            const tierRatio = total === 1 ? 0.5 : (kind === 'pyramid' ? idx / (total - 1) : (total - 1 - idx) / (total - 1));
            const nodeFill = stepped ? mixHex(cardFill, stroke, dark ? 0.1 + tierRatio * 0.22 : 0.06 + tierRatio * 0.18) : cardFill;
            pieces.push(`<rect data-node="${xml(node.id)}" x="${rounded(node.x)}" y="${rounded(node.y)}" width="${rounded(node.width)}" height="${rounded(node.height)}" rx="12" fill="${nodeFill}" stroke="${stroke}" stroke-opacity="${dark ? '0.68' : '0.52'}" stroke-width="1.5"/>`);
            if (dark && node.height >= 48 && node.width >= 72) {
                pieces.push(`<line x1="${rounded(node.x + 12)}" y1="${rounded(node.y + 1)}" x2="${rounded(node.x + node.width - 12)}" y2="${rounded(node.y + 1)}" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="1"/>`);
            }
            const showTopBar = !stepped && node.height >= 48 && node.width >= 72;
            const showStepBadge = (kind === 'process' || kind === 'cycle' || kind === 'matrix') && node.height >= 84 && node.width >= 100;
            if (showTopBar) {
                const barW = Math.max(24, node.width - 28);
                pieces.push(`<rect x="${rounded(node.x + 14)}" y="${rounded(node.y)}" width="${rounded(barW)}" height="4" rx="2" fill="${stroke}" fill-opacity="0.92"/>`);
            }
            if (showStepBadge) {
                const badgeW = 38, badgeH = 22, bx = node.x + node.width / 2 - badgeW / 2, by = node.y + 12;
                pieces.push(`<rect x="${rounded(bx)}" y="${rounded(by)}" width="${badgeW}" height="${badgeH}" rx="11" fill="${badgeBg}"/>`);
                pieces.push(text(node.x + node.width / 2, by + badgeH / 2 + 4.5, String(idx + 1).padStart(2, '0'), 12, badgeText, 'middle', 700));
            }
            const chars = Math.max(1, Math.floor((node.width - 20) / size)), lines = [];
            String(node.label).split('\n').forEach(paragraph => {
                let current = '', units = 0;
                for (const char of paragraph) {
                    const advance = /[\u0000-\u00ff]/.test(char) ? 0.55 : 1;
                    if (units + advance > chars && current) { lines.push(current); current = ''; units = 0; }
                    current += char; units += advance;
                }
                lines.push(current);
            });
            const labelCenterY = showStepBadge ? node.y + 26 + (node.height - 32) / 2 : node.y + node.height / 2;
            const top = labelCenterY - (lines.length - 1) * size * 0.65 + size * 0.35;
            lines.forEach((line, index) => pieces.push(text(node.x + node.width / 2, top + index * size * 1.3, line, size, font, 'middle', 600)));
        });
        return `<svg xmlns="http://www.w3.org/2000/svg" width="${scene.width}" height="${scene.height}" viewBox="0 0 ${scene.width} ${scene.height}" role="img">${pieces.join('')}</svg>`;
    }

    function mountSvg(node, svg, label = '') {
        const image = node.ownerDocument.createElement('img');
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        image.alt = label; image.draggable = false;
        Object.assign(image.style, { width: '100%', height: '100%', objectFit: 'fill', pointerEvents: 'none', display: 'block' });
        node.replaceChildren(image);
    }

    return Object.freeze({ VERSION, PALETTE: Object.freeze(PALETTE), chartScene, chartSvg, diagramScene, diagramSvg, mountSvg });
});
