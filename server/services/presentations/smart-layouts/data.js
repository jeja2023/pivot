'use strict';

const { makeSlot, makeShape, makeLabel, accentOn, readableOn, buildHeader, cardSurface, styleOf } = require('./grid');

function buildDataLayout(kind, palette, grid) {
    const { padX, contentTop, contentW, contentH, gutter } = grid;
    const { surface, surfaceAlt, primary, secondary, accent, ink, muted, onPrimary, tint } = palette;
    const radius = palette.radius?.card ?? 10;
    const s = styleOf(palette);
    const cBg = surfaceAlt;
    const { title, decorations } = buildHeader(palette, grid);

    if (kind === 'key-metrics') {
        const w = grid.colWidth(4);
        const paletteBar = palette.chartPalette || [primary, secondary, accent, primary];
        const slots = [title];
        for (let i = 0; i < 4; i++) {
            const x = grid.colX(i, 4);
            const c = paletteBar[i % paletteBar.length];
            decorations.push(...cardSurface(`kpi_card_${i + 1}`, x, contentTop + 36, w, contentH - 96, palette, c, radius));
            slots.push(makeSlot(`value${i + 1}`, x + 18, contentTop + 92, w - 36, 92, 42, accentOn(cBg, c, ink), 700, 'left', { verticalAlign: 'middle' }));
            slots.push(makeSlot(`label${i + 1}`, x + 18, contentTop + 202, w - 36, 118, 19, muted, 500, 'left', { lineHeight: 1.4 }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations };
    }

    if (kind === 'chart' || kind === 'table') {
        if (s === 'journalism') {
            const mainH = Math.round(contentH * 0.72);
            const bandY = contentTop + 8 + mainH + 14;
            const bandH = contentH - mainH - 22;
            decorations.push(
                makeShape('insight_panel', padX, bandY, contentW, bandH, tint, 1, 0),
                makeShape('insight_bar', padX, bandY, 128, bandH, primary, 1, 0, 1),
                makeLabel('insight_label', '核心解读', padX, bandY, 128, onPrimary || '#FFFFFF', 17, 'center', bandH)
            );
            return {
                background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
                slots: [
                    title,
                    makeSlot(kind, padX, contentTop + 8, contentW, mainH, 18, ink, 400, 'left', { kind }),
                    makeSlot('insight', padX + 150, bandY + 14, contentW - 172, bandH - 28, 20, ink, 400, 'left', { lineHeight: 1.42, verticalAlign: 'middle' })
                ],
                decorations
            };
        }
        const mainW = Math.round(contentW * 0.66);
        const sideW = contentW - mainW - gutter;
        const sideX = padX + mainW + gutter;
        const isPitch = s === 'pitch';
        decorations.push(
            ...(isPitch
                ? [
                    makeShape('insight_panel', sideX, contentTop + 8, sideW, contentH - 16, primary, 1, radius),
                    makeShape('insight_panel_top', sideX, contentTop + 8, sideW, 6, accent, 1, 3, 1)
                ]
                : cardSurface('insight_panel', sideX, contentTop + 8, sideW, contentH - 16, palette, accent, radius, { highlight: true })),
            makeLabel('insight_label', '核心解读', sideX + 20, contentTop + 28, sideW - 40, isPitch ? readableOn(primary, onPrimary || '#FFFFFF') : accentOn(cBg, accent, ink), 17)
        );
        return {
            background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
            slots: [
                title,
                makeSlot(kind, padX, contentTop + 8, mainW, contentH - 16, 18, ink, 400, 'left', { kind }),
                makeSlot('insight', sideX + 20, contentTop + 62, sideW - 40, contentH - 90, 21, isPitch ? readableOn(primary, onPrimary || '#FFFFFF') : ink, 400, 'left', { lineHeight: 1.46 })
            ],
            decorations
        };
    }

    if (kind === 'kpi-chart-split') {
        const kpiW = Math.round(contentW * 0.34);
        const chartW = contentW - kpiW - gutter;
        const chartX = padX + kpiW + gutter;
        const halfH = Math.floor((contentH - gutter - 16) / 2);
        decorations.push(
            ...cardSurface('kc_kpi_bg_1', padX, contentTop + 8, kpiW, halfH, palette, primary, radius),
            ...cardSurface('kc_kpi_bg_2', padX, contentTop + 8 + halfH + gutter, kpiW, halfH, palette, accent, radius)
        );
        return {
            background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
            slots: [
                title,
                makeSlot('value1', padX + 24, contentTop + 32, kpiW - 44, 72, 40, accentOn(cBg, primary, ink), 700, 'left', { verticalAlign: 'middle' }),
                makeSlot('label1', padX + 24, contentTop + 112, kpiW - 44, halfH - 120, 18, muted, 500, 'left'),
                makeSlot('value2', padX + 24, contentTop + 32 + halfH + gutter, kpiW - 44, 72, 40, accentOn(cBg, accent, ink), 700, 'left', { verticalAlign: 'middle' }),
                makeSlot('label2', padX + 24, contentTop + 112 + halfH + gutter, kpiW - 44, halfH - 120, 18, muted, 500, 'left'),
                makeSlot('chart', chartX, contentTop + 8, chartW, contentH - 16, 18, ink, 400, 'left', { kind: 'chart' })
            ],
            decorations
        };
    }

    const imgW = Math.round(contentW * 0.62);
    const capW = contentW - imgW - gutter;
    const capX = padX + imgW + gutter;
    return {
        background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
        slots: [
            title,
            makeSlot('image', padX, contentTop + 8, imgW, contentH - 16, 18, ink, 400, 'left', { kind: 'image' }),
            makeSlot('caption', capX, contentTop + 24, capW, contentH - 48, 22, ink, 400, 'left', { lineHeight: 1.5 })
        ],
        decorations
    };
}

module.exports = { buildDataLayout };
