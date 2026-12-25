'use strict';

const { makeSlot, makeShape, makeLabel, accentOn, readableOn, buildHeader, cardSurface, styleOf } = require('./grid');

function buildCardLayout(kind, palette, grid) {
    const { padX, contentTop, contentW, contentH, gutter } = grid;
    const { surface, surfaceAlt, tint, primary, secondary, accent, ink, muted, rule } = palette;
    const baseCardBg = () => surfaceAlt;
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
            const cardDecs = [...cardSurface(`card_bg_${i + 1}`, x, contentTop + 12, w, contentH - 24, palette, c, radius, { tint: useTint })];
            if (s === 'swiss') {
                cardDecs.push(
                    makeShape(`card_bg_${i + 1}_hdr`, x, contentTop + 12, w, 46, i === 0 ? primary : ink, 1, 0, 1),
                    makeLabel(`card_num_${i + 1}`, `0${i + 1}`, x + 22, contentTop + 12, 80, readableOn(i === 0 ? primary : ink, '#FFFFFF'), 24, 'left', 46)
                );
            } else if (s === 'journalism') {
                cardDecs.push(
                    makeShape(`card_bg_${i + 1}_tab`, x + 20, contentTop + 26, 54, 28, c, 1, 2, 1),
                    makeLabel(`card_num_${i + 1}`, `0${i + 1}`, x + 20, contentTop + 26, 54, readableOn(c, '#FFFFFF'), 15, 'center', 28),
                    makeShape(`card_bg_${i + 1}_rule`, x + 20, contentTop + 66, w - 40, 1, rule, 0.9, 0, 1)
                );
            } else if (s === 'esg') {
                cardDecs.push(
                    makeShape(`card_bg_${i + 1}_pill`, x + 20, contentTop + 24, 42, 42, tint, 1, 21, 1, { stroke: rule, strokeWidth: 1 }),
                    makeLabel(`card_num_${i + 1}`, `0${i + 1}`, x + 20, contentTop + 24, 42, accentOn(tint, c, ink), 16, 'center', 42)
                );
            } else if (s === 'consulting') {
                cardDecs.push(
                    makeLabel(`card_num_${i + 1}`, `0${i + 1}`, x + 22, contentTop + 26, 80, accentOn(cBg, c, ink), 22, 'left', 34),
                    makeShape(`card_bg_${i + 1}_div`, x + 22, contentTop + 66, w - 44, 1, rule, 0.9, 0, 1)
                );
            } else if (s === 'tech' || s === 'pitch') {
                cardDecs.push(
                    makeShape(`card_bg_${i + 1}_chip`, x + 22, contentTop + 28, 52, 28, tint, 1, 6, 1, { stroke: c, strokeWidth: 1 }),
                    makeLabel(`card_num_${i + 1}`, `0${i + 1}`, x + 22, contentTop + 28, 52, accentOn(tint, c, ink), 15, 'center', 28)
                );
            } else if (s === 'magazine') {
                cardDecs.push(
                    makeLabel(`card_num_${i + 1}`, `0${i + 1}`, x + 22, contentTop + 30, 80, accentOn(cBg, c, ink), 24, 'left', 34),
                    makeShape(`card_bg_${i + 1}_foot`, x + 22, contentTop + contentH - 36, 52, 3, c, 1, 1, 1)
                );
            } else {
                cardDecs.push(makeLabel(`card_num_${i + 1}`, `0${i + 1}`, x + 22, contentTop + 28, 80, accentOn(cBg, c, ink), 22));
            }
            decorations.push(...cardDecs);
            slots.push(makeSlot(`card${i + 1}`, x + 22, contentTop + 78, w - 44, contentH - 122, 22, ink, 400, 'left', { lineHeight: 1.44 }));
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

    const bodyExtra = [];
    const bodyTopPad = s === 'swiss' || s === 'journalism' ? 60 : s === 'magazine' ? 48 : 34;
    if (s === 'swiss') {
        bodyExtra.push(
            makeShape('body_panel_hdr', padX, contentTop + 10, contentW, 34, ink, 1, 0, 0),
            makeShape('body_panel_hdr_red', padX, contentTop + 10, 128, 34, primary, 1, 0, 1),
            makeLabel('body_panel_hdr_lbl', '核心观点', padX, contentTop + 10, 128, readableOn(primary, '#FFFFFF'), 14, 'center', 34)
        );
    } else if (s === 'journalism') {
        bodyExtra.push(
            makeShape('body_panel_hdr', padX, contentTop + 14, contentW, 30, tint, 1, 0, 0),
            makeShape('body_panel_hdr_tag', padX, contentTop + 14, 110, 30, primary, 1, 0, 1),
            makeLabel('body_panel_hdr_lbl', '分析摘要', padX, contentTop + 14, 110, readableOn(primary, '#FFFFFF'), 13, 'center', 30)
        );
    } else if (s === 'consulting') {
        bodyExtra.push(
            makeShape('body_panel_sub', padX + 28, contentTop + 26, 72, 3, accent, 1, 0, 1),
            makeShape('body_panel_foot', padX + 28, contentTop + contentH - 32, contentW - 56, 1, rule, 0.85, 0, 1)
        );
    } else if (s === 'tech') {
        bodyExtra.push(
            makeShape('body_panel_rail', padX, contentTop + 10, 4, contentH - 22, primary, 1, 2, 1),
            makeShape('body_panel_corner', padX + contentW - 108, contentTop + 22, 86, 22, tint, 1, 11, 1, { stroke: primary, strokeWidth: 1 }),
            makeLabel('body_panel_corner_lbl', '核心解析', padX + contentW - 108, contentTop + 22, 86, accentOn(tint, primary, ink), 11, 'center', 22)
        );
    } else if (s === 'esg') {
        bodyExtra.push(
            makeShape('body_panel_leaf', padX + 24, contentTop + 24, 6, contentH - 52, primary, 0.85, 3, 1),
            makeShape('body_panel_leaf_dot', padX + 24, contentTop + 24, 6, 48, accent, 1, 3, 2)
        );
    } else if (s === 'magazine') {
        bodyExtra.push(
            makeShape('body_panel_frame', padX + 18, contentTop + 26, contentW - 36, contentH - 56, surfaceAlt, 0, 8, 0, { stroke: rule, strokeWidth: 1 }),
            makeShape('body_panel_bot', padX + 28, contentTop + contentH - 34, 96, 3, accent, 1, 1, 1)
        );
    } else if (s === 'pitch') {
        bodyExtra.push(
            makeShape('body_panel_rail', padX, contentTop + 10, 6, contentH - 22, accent, 1, 3, 1),
            makeShape('body_panel_prog', padX + 28, contentTop + contentH - 32, 160, 4, primary, 1, 2, 1)
        );
    }
    return {
        background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
        slots: [
            title,
            makeSlot('body', padX + 42, contentTop + bodyTopPad, contentW - 84, contentH - bodyTopPad - 40, 24, ink, 400, 'left', { lineHeight: 1.5 }),
            makeSlot('caption', padX, grid.contentBottom - 4, contentW, 24, 14, muted, 400, 'left')
        ],
        decorations: [
            ...decorations,
            ...cardSurface('body_panel', padX, contentTop + 10, contentW, contentH - 22, palette, primary, radius),
            ...bodyExtra
        ]
    };
}

module.exports = { buildCardLayout };
