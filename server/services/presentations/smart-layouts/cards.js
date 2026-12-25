'use strict';

const { makeSlot, makeShape, makeLabel, accentOn, buildHeader, cardSurface, styleOf } = require('./grid');

function buildCardLayout(kind, palette, grid) {
    const { padX, contentTop, contentW, contentH, gutter } = grid;
    const { surface, surfaceAlt, tint, primary, secondary, accent, ink, muted, rule } = palette;
    const baseCardBg = (s) => (s === 'swiss' || s === 'journalism' || s === 'esg') ? surface : surfaceAlt;
    const radius = palette.radius?.card ?? 10;
    const s = styleOf(palette);
    const { title, decorations } = buildHeader(palette, grid);

    if (kind === 'agenda') {
        const w = grid.colWidth(2);
        const col1X = grid.colX(0, 2);
        const col2X = grid.colX(1, 2);
        const r = s === 'swiss' || s === 'journalism' ? 0 : s === 'esg' ? 18 : 8;
        return {
            background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
            slots: [
                title,
                makeSlot('left', col1X + 24, contentTop + 62, w - 48, contentH - 86, 22, ink, 400, 'left', { lineHeight: 1.55 }),
                makeSlot('right', col2X + 24, contentTop + 62, w - 48, contentH - 86, 22, ink, 400, 'left', { lineHeight: 1.55 })
            ],
            decorations: [
                ...decorations,
                ...cardSurface('agenda_col_1', col1X, contentTop + 12, w, contentH - 24, palette, primary, radius),
                makeShape('agenda_tag_1', col1X + 24, contentTop + 26, 46, 28, primary, 1, r, 1),
                makeLabel('agenda_tag_lbl_1', '01', col1X + 24, contentTop + 26, 46, accentOn(primary, palette.onPrimary || '#FFFFFF', ink), 15, 'center', 28),
                makeLabel('agenda_col_title_1', '上半场议程', col1X + 82, contentTop + 26, w - 106, accentOn(baseCardBg(s), primary, ink), 17, 'left', 28),
                ...cardSurface('agenda_col_2', col2X, contentTop + 12, w, contentH - 24, palette, secondary, radius, { tint: s === 'magazine' }),
                makeShape('agenda_tag_2', col2X + 24, contentTop + 26, 46, 28, secondary, 1, r, 1),
                makeLabel('agenda_tag_lbl_2', '02', col2X + 24, contentTop + 26, 46, accentOn(secondary, palette.onPrimary || '#FFFFFF', ink), 15, 'center', 28),
                makeLabel('agenda_col_title_2', '下半场议程', col2X + 82, contentTop + 26, w - 106, accentOn(s === 'magazine' ? tint : baseCardBg(s), secondary, ink), 17, 'left', 28)
            ]
        };
    }

    if (kind === 'executive-summary' || kind === 'two-column' || kind === 'comparison' || kind === 'risk-actions') {
        const w = grid.colWidth(2);
        const leftLabel = kind === 'comparison' ? '当前方案' : kind === 'risk-actions' ? '主要风险' : kind === 'executive-summary' ? '核心结论' : '要点一';
        const rightLabel = kind === 'comparison' ? '目标方案' : kind === 'risk-actions' ? '应对措施' : kind === 'executive-summary' ? '支撑依据' : '要点二';
        const leftColor = kind === 'risk-actions' ? accent : primary;
        const rightColor = kind === 'comparison' ? accent : secondary;
        const leftRole = kind === 'executive-summary' ? 'conclusion' : 'left';
        const rightRole = kind === 'executive-summary' ? 'evidence' : 'right';
        const cardBg = baseCardBg(s);
        const rightBg = kind === 'comparison' ? tint : cardBg;
        return {
            background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
            slots: [
                title,
                makeSlot(leftRole, padX + 24, contentTop + 56, w - 48, contentH - 80, 22, ink, 400, 'left', { lineHeight: 1.48 }),
                makeSlot(rightRole, grid.colX(1, 2) + 24, contentTop + 56, w - 48, contentH - 80, 22, ink, 400, 'left', { lineHeight: 1.48 })
            ],
            decorations: [
                ...decorations,
                ...cardSurface('col_left_card', padX, contentTop + 8, w, contentH - 16, palette, leftColor, radius),
                makeLabel('col_left_label', leftLabel, padX + 24, contentTop + 26, w - 48, accentOn(cardBg, leftColor, ink), 17),
                ...cardSurface('col_right_card', grid.colX(1, 2), contentTop + 8, w, contentH - 16, palette, rightColor, radius, { tint: kind === 'comparison', highlight: true }),
                makeLabel('col_right_label', rightLabel, grid.colX(1, 2) + 24, contentTop + 26, w - 48, accentOn(rightBg, rightColor, ink), 17)
            ]
        };
    }

    if (kind === 'three-card') {
        const w = grid.colWidth(3);
        const paletteBar = palette.chartPalette || [primary, secondary, accent];
        const slots = [title];
        for (let i = 0; i < 3; i++) {
            const x = grid.colX(i, 3);
            const c = paletteBar[i % paletteBar.length];
            const useTint = s === 'magazine' && i === 1;
            const cBg = useTint ? tint : baseCardBg(s);
            decorations.push(
                ...cardSurface(`card_bg_${i + 1}`, x, contentTop + 12, w, contentH - 24, palette, c, radius, { tint: useTint }),
                makeLabel(`card_num_${i + 1}`, `0${i + 1}`, x + 22, contentTop + (s === 'magazine' ? 32 : 28), 80, accentOn(cBg, c, ink), s === 'swiss' ? 28 : 22)
            );
            slots.push(makeSlot(`card${i + 1}`, x + 22, contentTop + 78, w - 44, contentH - 112, 22, ink, 400, 'left', { lineHeight: 1.44 }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations };
    }

    if (kind === 'grid-cards') {
        const w = grid.colWidth(3);
        const rowH = Math.floor((contentH - gutter - 16) / 2);
        const paletteBar = palette.chartPalette || [primary, secondary, accent];
        const slots = [title];
        for (let i = 0; i < 6; i++) {
            const col = i % 3;
            const row = Math.floor(i / 3);
            const x = grid.colX(col, 3);
            const y = contentTop + 8 + row * (rowH + gutter);
            const c = paletteBar[i % paletteBar.length];
            decorations.push(
                ...cardSurface(`gcard_bg_${i + 1}`, x, y, w, rowH, palette, c, radius),
                makeShape(`gcard_dot_${i + 1}`, x + 20, y + 20, 10, 10, c, 1, s === 'swiss' || s === 'journalism' ? 0 : 5, 1, s === 'esg' ? { shapeType: 'ellipse' } : {})
            );
            slots.push(makeSlot(`card${i + 1}`, x + 20, y + 40, w - 40, rowH - 54, 19, ink, 400, 'left', { lineHeight: 1.38 }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations };
    }

    if (kind === 'numbered-list') {
        const rowH = Math.floor((contentH - 3 * gutter) / 4);
        const slots = [title];
        const usePrimaryBg = s === 'swiss' || s === 'pitch';
        for (let i = 0; i < 4; i++) {
            const y = contentTop + 8 + i * (rowH + gutter);
            const boxY = y + Math.round((rowH - 48) / 2);
            const boxBg = usePrimaryBg ? primary : palette.tint;
            const numFg = usePrimaryBg ? (palette.onPrimary || '#FFFFFF') : accentOn(boxBg, primary, ink);
            decorations.push(
                makeShape(`nlist_num_bg_${i + 1}`, padX, boxY, 48, 48, boxBg, 1, s === 'swiss' || s === 'journalism' ? 0 : s === 'esg' ? 24 : 10),
                makeLabel(`nlist_num_${i + 1}`, `0${i + 1}`, padX, boxY, 48, numFg, 20, 'center', 48),
                makeShape(`nlist_rule_${i + 1}`, padX + 68, y + rowH - 1, contentW - 68, s === 'swiss' ? 2 : 1, s === 'swiss' ? ink : rule, 0.75)
            );
            slots.push(makeSlot(`item${i + 1}`, padX + 68, y, contentW - 68, rowH, 21, ink, 400, 'left', { lineHeight: 1.38, verticalAlign: 'middle' }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations };
    }

    if (kind === 'icon-pillars') {
        const w = grid.colWidth(4);
        const paletteBar = palette.chartPalette || [primary, secondary, accent, primary];
        const slots = [title];
        for (let i = 0; i < 4; i++) {
            const x = grid.colX(i, 4);
            const c = paletteBar[i % paletteBar.length];
            decorations.push(
                ...cardSurface(`pillar_bg_${i + 1}`, x, contentTop + 12, w, contentH - 24, palette, c, radius),
                makeShape(`pillar_badge_${i + 1}`, x + 20, contentTop + 34, 46, 46, c, 1, s === 'swiss' || s === 'journalism' ? 0 : s === 'esg' ? 23 : 12, 1),
                makeLabel(`pillar_num_${i + 1}`, `0${i + 1}`, x + 20, contentTop + 34, 46, accentOn(c, '#FFFFFF', ink), 18, 'center', 46)
            );
            slots.push(makeSlot(`pillar${i + 1}`, x + 20, contentTop + 98, w - 40, contentH - 130, 19, ink, 400, 'left', { lineHeight: 1.42 }));
        }
        return { background: { fill: surface, pattern: palette.backgroundPattern || 'none' }, slots, decorations };
    }

    return {
        background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
        slots: [
            title,
            makeSlot('body', padX, contentTop + 12, contentW, contentH - 24, 24, ink, 400, 'left', { lineHeight: 1.5 }),
            makeSlot('caption', padX, grid.contentBottom + 8, contentW, 32, 14, muted, 400, 'left')
        ],
        decorations
    };
}

module.exports = { buildCardLayout };
