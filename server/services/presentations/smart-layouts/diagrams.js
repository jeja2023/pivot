'use strict';

const { makeSlot, makeShape, makeLabel, accentOn, readableOn, mixHex, buildHeader, cardSurface, styleOf } = require('./grid');

function buildDiagramLayout(kind, palette, grid) {
    const { padX, contentTop, contentW, contentH, gutter } = grid;
    const { surface, tint, rule, primary, secondary, accent, ink } = palette;
    const radius = palette.radius?.card ?? 10;
    const s = styleOf(palette);
    const sharp = s === 'swiss' || s === 'journalism';
    const { title, decorations: header } = buildHeader(palette, grid);

    if (kind === 'matrix-2x2') {
        const w = grid.colWidth(2);
        const h = Math.floor((contentH - gutter - 16) / 2);
        const colors = [primary, secondary, accent, primary];
        const slots = [title];
        const midX = padX + w + Math.floor(gutter / 2);
        const midY = contentTop + 8 + h + Math.floor(gutter / 2);
        header.push(
            makeShape('quad_cross_v', midX, contentTop + 8, 1, h * 2 + gutter, rule, 0.72, 0, 1),
            makeShape('quad_cross_h', padX, midY, contentW, 1, rule, 0.72, 0, 1)
        );
        for (let i = 0; i < 4; i++) {
            const col = i % 2;
            const row = Math.floor(i / 2);
            const x = grid.colX(col, 2);
            const y = contentTop + 8 + row * (h + gutter);
            const c = colors[i];
            const badgeBg = sharp || s === 'pitch' ? c : tint;
            const badgeFg = sharp || s === 'pitch' ? readableOn(c, '#FFFFFF') : accentOn(badgeBg, c, ink);
            header.push(
                ...cardSurface(`quad_bg_${i + 1}`, x, y, w, h, palette, c, radius),
                makeShape(`quad_badge_${i + 1}`, x + 22, y + 18, 42, 24, badgeBg, 1, sharp ? 0 : s === 'esg' ? 12 : 6, 1, sharp || s === 'pitch' ? {} : { stroke: rule, strokeWidth: 1 }),
                makeLabel(`quad_num_${i + 1}`, `Q${i + 1}`, x + 22, y + 18, 42, badgeFg, 13, 'center', 24),
                makeShape(`quad_div_${i + 1}`, x + 22, y + 52, w - 44, 1, rule, 0.65, 0, 1)
            );
            slots.push(makeSlot(`quad${i + 1}`, x + 22, y + 62, w - 44, h - 80, 21, ink, 400, 'left', { lineHeight: 1.46 }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations: header };
    }

    if (kind === 'pyramid-layers') {
        const layers = 4;
        const rowH = Math.floor((contentH - (layers - 1) * 14 - 16) / layers);
        const slots = [title];
        for (let i = 0; i < layers; i++) {
            const widthRatio = 0.48 + i * 0.17;
            const layerW = Math.round(contentW * widthRatio);
            const x = padX + Math.round((contentW - layerW) / 2);
            const y = contentTop + 8 + i * (rowH + 14);
            const layerFill = mixHex(surface, primary, 0.14 + i * 0.11);
            const badgeBg = i === 0 ? accent : primary;
            const textColor = readableOn(layerFill, ink);
            header.push(
                makeShape(`pyr_layer_${i + 1}`, x, y, layerW, rowH, layerFill, 1, sharp ? 0 : 10, 0, { stroke: primary, strokeWidth: 1.5 }),
                makeShape(`pyr_badge_${i + 1}`, x + 14, y + Math.round((rowH - 28) / 2), 40, 28, badgeBg, 1, sharp ? 0 : 6, 1),
                makeLabel(`pyr_num_${i + 1}`, `0${i + 1}`, x + 14, y + Math.round((rowH - 28) / 2), 40, readableOn(badgeBg, '#FFFFFF'), 14, 'center', 28)
            );
            slots.push(makeSlot(`layer${i + 1}`, x + 64, y + 10, Math.max(80, layerW - 128), rowH - 20, 21, textColor, 600, 'center', { verticalAlign: 'middle' }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations: header };
    }

    if (kind === 'funnel-cycle') {
        const steps = 4;
        const rowH = Math.floor((contentH - (steps - 1) * 14 - 16) / steps);
        const slots = [title];
        for (let i = 0; i < steps; i++) {
            const widthRatio = 1 - i * 0.15;
            const stepW = Math.round(contentW * widthRatio);
            const x = padX + Math.round((contentW - stepW) / 2);
            const y = contentTop + 8 + i * (rowH + 14);
            const stepFill = mixHex(surface, secondary, 0.34 - i * 0.06);
            const badgeBg = i === steps - 1 ? accent : secondary;
            const textColor = readableOn(stepFill, ink);
            header.push(
                makeShape(`funnel_step_${i + 1}`, x, y, stepW, rowH, stepFill, 1, sharp ? 0 : 12, 0, { stroke: secondary, strokeWidth: 1.5 }),
                makeShape(`funnel_badge_${i + 1}`, x + 14, y + Math.round((rowH - 28) / 2), 40, 28, badgeBg, 1, sharp ? 0 : 6, 1),
                makeLabel(`funnel_num_${i + 1}`, `0${i + 1}`, x + 14, y + Math.round((rowH - 28) / 2), 40, readableOn(badgeBg, '#FFFFFF'), 14, 'center', 28)
            );
            slots.push(makeSlot(`step${i + 1}`, x + 64, y + 10, Math.max(80, stepW - 128), rowH - 20, 21, textColor, 600, 'center', { verticalAlign: 'middle' }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations: header };
    }

    return {
        background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
        slots: [
            title,
            makeSlot('diagram', padX, contentTop + 16, contentW, contentH - 32, 20, ink, 400, 'center', { kind: 'diagram' })
        ],
        decorations: header
    };
}

module.exports = { buildDiagramLayout };
