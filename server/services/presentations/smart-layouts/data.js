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
        const cardY = contentTop + 56;
        const cardH = contentH - 130;
        const slots = [title];
        for (let i = 0; i < 4; i++) {
            const x = grid.colX(i, 4);
            const c = paletteBar[i % paletteBar.length];
            decorations.push(
                ...cardSurface(`kpi_card_${i + 1}`, x, cardY, w, cardH, palette, c, radius),
                makeShape(`kpi_div_${i + 1}`, x + 20, cardY + 174, 40, 3, c, 0.9, s === 'swiss' || s === 'journalism' ? 0 : 2, 1)
            );
            slots.push(makeSlot(`value${i + 1}`, x + 20, cardY + 68, w - 40, 88, 46, accentOn(cBg, c, ink), 700, 'left', { verticalAlign: 'middle' }));
            slots.push(makeSlot(`label${i + 1}`, x + 20, cardY + 194, w - 40, 108, 18, muted, 500, 'left', { lineHeight: 1.42 }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations };
    }

    if (kind === 'chart' || kind === 'table') {
        if (s === 'journalism') {
            const mainH = Math.round(contentH * 0.72);
            const bandY = contentTop + 8 + mainH + 14;
            const bandH = contentH - mainH - 22;
            const isChart = kind === 'chart';
            decorations.push(
                ...(isChart ? cardSurface('visual_stage_bg', padX, contentTop + 8, contentW, mainH, palette, primary, radius) : []),
                makeShape('insight_panel', padX, bandY, contentW, bandH, tint, 1, 0),
                makeShape('insight_bar', padX, bandY, 128, bandH, primary, 1, 0, 1),
                makeLabel('insight_label', '核心解读', padX, bandY, 128, onPrimary || '#FFFFFF', 17, 'center', bandH)
            );
            return {
                background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
                slots: [
                    title,
                    makeSlot(kind, padX + (isChart ? 16 : 0), contentTop + (isChart ? 22 : 8), contentW - (isChart ? 32 : 0), mainH - (isChart ? 28 : 0), 18, ink, 400, 'left', { kind }),
                    makeSlot('insight', padX + 150, bandY + 14, contentW - 172, bandH - 28, 20, ink, 400, 'left', { lineHeight: 1.42, verticalAlign: 'middle' })
                ],
                decorations
            };
        }
        const mainW = Math.round(contentW * 0.66);
        const sideW = contentW - mainW - gutter;
        const sideX = padX + mainW + gutter;
        const isPitch = s === 'pitch';
        const isChart = kind === 'chart';
        decorations.push(
            ...(isChart ? cardSurface('visual_stage_bg', padX, contentTop + 8, mainW, contentH - 16, palette, primary, radius) : []),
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
                makeSlot(kind, padX + (isChart ? 18 : 0), contentTop + (isChart ? 24 : 8), mainW - (isChart ? 36 : 0), contentH - (isChart ? 48 : 16), 18, ink, 400, 'left', { kind }),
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
        const barR = s === 'swiss' || s === 'journalism' ? 0 : 2;
        decorations.push(
            ...cardSurface('kc_kpi_bg_1', padX, contentTop + 8, kpiW, halfH, palette, primary, radius),
            makeShape('kc_kpi_div_1', padX + 24, contentTop + 104, 40, 3, primary, 0.9, barR, 1),
            ...cardSurface('kc_kpi_bg_2', padX, contentTop + 8 + halfH + gutter, kpiW, halfH, palette, accent, radius),
            makeShape('kc_kpi_div_2', padX + 24, contentTop + 104 + halfH + gutter, 40, 3, accent, 0.9, barR, 1),
            ...cardSurface('kc_chart_bg', chartX, contentTop + 8, chartW, contentH - 16, palette, secondary, radius)
        );
        return {
            background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
            slots: [
                title,
                makeSlot('value1', padX + 24, contentTop + 26, kpiW - 44, 68, 40, accentOn(cBg, primary, ink), 700, 'left', { verticalAlign: 'middle' }),
                makeSlot('label1', padX + 24, contentTop + 118, kpiW - 44, halfH - 126, 18, muted, 500, 'left', { lineHeight: 1.4 }),
                makeSlot('value2', padX + 24, contentTop + 26 + halfH + gutter, kpiW - 44, 68, 40, accentOn(cBg, accent, ink), 700, 'left', { verticalAlign: 'middle' }),
                makeSlot('label2', padX + 24, contentTop + 118 + halfH + gutter, kpiW - 44, halfH - 126, 18, muted, 500, 'left', { lineHeight: 1.4 }),
                makeSlot('chart', chartX + 18, contentTop + 26, chartW - 36, contentH - 52, 18, ink, 400, 'left', { kind: 'chart' })
            ],
            decorations
        };
    }

    const imgW = Math.round(contentW * 0.62);
    const capW = contentW - imgW - gutter;
    const capX = padX + imgW + gutter;
    decorations.push(
        ...cardSurface('img_cap_bg', capX, contentTop + 8, capW, contentH - 16, palette, accent, radius),
        makeLabel('img_cap_lbl', '图文解读', capX + 22, contentTop + 28, capW - 44, accentOn(cBg, accent, ink), 17)
    );
    return {
        background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
        slots: [
            title,
            makeSlot('image', padX, contentTop + 8, imgW, contentH - 16, 18, ink, 400, 'left', { kind: 'image' }),
            makeSlot('caption', capX + 22, contentTop + 66, capW - 44, contentH - 96, 21, ink, 400, 'left', { lineHeight: 1.52 })
        ],
        decorations
    };
}

module.exports = { buildDataLayout };
