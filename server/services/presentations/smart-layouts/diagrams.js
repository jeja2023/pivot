'use strict';

const { makeSlot, makeShape, buildHeader, cardSurface, styleOf } = require('./grid');

function buildDiagramLayout(kind, palette, grid) {
    const { padX, contentTop, contentW, contentH, gutter } = grid;
    const { surface, primary, secondary, accent, ink } = palette;
    const radius = palette.radius?.card ?? 10;
    const s = styleOf(palette);
    const { title, decorations: header } = buildHeader(palette, grid);

    if (kind === 'matrix-2x2') {
        const w = grid.colWidth(2);
        const h = Math.floor((contentH - gutter - 16) / 2);
        const colors = [primary, secondary, accent, primary];
        const slots = [title];
        for (let i = 0; i < 4; i++) {
            const col = i % 2;
            const row = Math.floor(i / 2);
            const x = grid.colX(col, 2);
            const y = contentTop + 8 + row * (h + gutter);
            header.push(...cardSurface(`quad_bg_${i + 1}`, x, y, w, h, palette, colors[i], radius));
            slots.push(makeSlot(`quad${i + 1}`, x + 22, y + 24, w - 44, h - 40, 20, ink, 400, 'left', { lineHeight: 1.4 }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations: header };
    }

    if (kind === 'pyramid-layers') {
        const layers = 4;
        const rowH = Math.floor((contentH - (layers - 1) * 14 - 16) / layers);
        const slots = [title];
        for (let i = 0; i < layers; i++) {
            const widthRatio = 0.46 + i * 0.18;
            const layerW = Math.round(contentW * widthRatio);
            const x = padX + Math.round((contentW - layerW) / 2);
            const y = contentTop + 8 + i * (rowH + 14);
            header.push(makeShape(`pyr_layer_${i + 1}`, x, y, layerW, rowH, primary, 0.16 + i * 0.08, s === 'swiss' || s === 'journalism' ? 0 : 10, 0, { stroke: primary, strokeWidth: 1.5 }));
            slots.push(makeSlot(`layer${i + 1}`, x + 20, y + 10, layerW - 40, rowH - 20, 20, ink, 600, 'center', { verticalAlign: 'middle' }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations: header };
    }

    if (kind === 'funnel-cycle') {
        const steps = 4;
        const rowH = Math.floor((contentH - (steps - 1) * 14 - 16) / steps);
        const slots = [title];
        for (let i = 0; i < steps; i++) {
            const widthRatio = 1 - i * 0.16;
            const stepW = Math.round(contentW * widthRatio);
            const x = padX + Math.round((contentW - stepW) / 2);
            const y = contentTop + 8 + i * (rowH + 14);
            header.push(makeShape(`funnel_step_${i + 1}`, x, y, stepW, rowH, secondary, 0.24 - i * 0.03, s === 'swiss' || s === 'journalism' ? 0 : 12, 0, { stroke: secondary, strokeWidth: 1.5 }));
            slots.push(makeSlot(`step${i + 1}`, x + 20, y + 10, stepW - 40, rowH - 20, 20, ink, 600, 'center', { verticalAlign: 'middle' }));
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
