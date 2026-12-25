'use strict';

const { makeSlot, makeShape, makeLabel, accentOn, readableOn, styleOf } = require('./grid');

function buildCover(palette, grid, variant) {
    const { canvas, padX, contentW } = grid;
    const { primary, secondary, accent, heroBg, heroInk, heroMuted, heroRule, ink, muted, surface, surfaceAlt, tint, rule, onPrimary } = palette;

    if (variant === 'swiss-poster') {
        const leftW = Math.round(canvas.width * 0.36);
        const rightX = leftW + Math.round(canvas.width * 0.055);
        const rightW = canvas.width - rightX - padX;
        return {
            background: { fill: surface, pattern: 'none' },
            slots: [
                makeSlot('title', rightX, 206, rightW, 180, 52, ink, 800, 'left', { lineHeight: 1.16 }),
                makeSlot('subtitle', rightX, 424, rightW, 96, 22, muted, 500, 'left', { lineHeight: 1.42 })
            ],
            decorations: [
                makeShape('cover_sw_block', 0, 0, leftW, canvas.height, primary, 1, 0),
                makeShape('cover_sw_sq', 0, canvas.height - Math.round(leftW * 0.42), Math.round(leftW * 0.42), Math.round(leftW * 0.42), secondary, 1, 0, 1),
                makeLabel('cover_sw_num', '01', padX - 18, 86, leftW - padX, onPrimary || '#FFFFFF', 96, 'left', 118),
                makeShape('cover_sw_bar', padX - 18, 224, 92, 6, accent, 1, 0, 2),
                makeLabel('cover_sw_kicker', '国际网格 · 专题汇报', padX - 18, 248, leftW - padX, onPrimary || '#FFFFFF', 18, 'left', 34),
                makeShape('cover_sw_cross_h', rightX, 174, rightW, 4, primary, 1, 0),
                makeShape('cover_sw_cross_v', rightX, 558, rightW, 1, heroRule, 1, 0),
                makeShape('cover_sw_dot', canvas.width - padX - 24, 58, 24, 24, primary, 1, 0, 1, { shapeType: 'ellipse' })
            ]
        };
    }

    if (variant === 'split-panel') {
        const leftW = Math.round(canvas.width * 0.62);
        const rightW = canvas.width - leftW;
        return {
            background: { fill: heroBg, pattern: palette.backgroundPattern || 'subtle-grid' },
            slots: [
                makeSlot('title', padX, 200, leftW - padX - 48, 172, 48, heroInk, 700, 'left', { lineHeight: 1.2 }),
                makeSlot('subtitle', padX, 408, leftW - padX - 48, 96, 22, heroMuted, 400, 'left', { lineHeight: 1.45 })
            ],
            decorations: [
                makeShape('cover_sp_right', leftW, 0, rightW, canvas.height, surfaceAlt, 1, 0),
                makeShape('cover_sp_seam', leftW, 0, 6, canvas.height, accent, 1, 0, 1),
                makeShape('cover_sp_blk1', leftW + 48, 150, rightW - 96, 120, primary, 1, 0, 1),
                makeShape('cover_sp_blk2', leftW + 48, 294, Math.round((rightW - 96) * 0.72), 86, secondary, 1, 0, 1),
                makeShape('cover_sp_blk3', leftW + 48, 404, Math.round((rightW - 96) * 0.46), 64, accent, 1, 0, 1),
                makeShape('cover_sp_rule', padX, 162, 76, 5, accent, 1, 0, 1),
                makeShape('cover_sp_foot', padX, canvas.height - 88, leftW - padX - 48, 1, heroRule, 0.85)
            ]
        };
    }

    if (variant === 'cyber-hud') {
        const ringSize = Math.min(320, Math.round(canvas.width * 0.25));
        const ringX = canvas.width - padX - ringSize;
        const ringY = Math.round((canvas.height - ringSize) / 2) - 10;
        const ring2Size = Math.round(ringSize * 0.68);
        const ring2Off = Math.round((ringSize - ring2Size) / 2);
        const coreSize = Math.round(ringSize * 0.28);
        const coreOff = Math.round((ringSize - coreSize) / 2);
        const textW = ringX - padX - 52;
        return {
            background: { fill: heroBg, pattern: 'aurora-glow' },
            slots: [
                makeSlot('title', padX + 20, 218, textW, 164, 50, heroInk, 800, 'left', { lineHeight: 1.18 }),
                makeSlot('subtitle', padX + 20, 412, textW, 96, 22, heroMuted, 400, 'left', { lineHeight: 1.45 })
            ],
            decorations: [
                makeShape('cover_cy_top', 0, 0, canvas.width, 4, primary, 1, 0),
                makeShape('cover_cy_rail', padX, 220, 4, 240, primary, 1, 2),
                makeShape('cover_cy_chip', padX, 150, 164, 34, '#131F36', 1, 17, 1, { stroke: primary, strokeWidth: 1.5 }),
                makeLabel('cover_cy_chip_t', '前沿技术发布', padX, 150, 164, accentOn('#131F36', primary, heroInk), 15, 'center', 34),
                makeShape('cover_cy_ring1', ringX, ringY, ringSize, ringSize, '#0B1220', 0.45, 0, 0, { shapeType: 'ellipse', stroke: primary, strokeWidth: 2 }),
                makeShape('cover_cy_ring2', ringX + ring2Off, ringY + ring2Off, ring2Size, ring2Size, '#0B1220', 0.45, 0, 1, { shapeType: 'ellipse', stroke: accent, strokeWidth: 2 }),
                makeShape('cover_cy_core', ringX + coreOff, ringY + coreOff, coreSize, coreSize, secondary, 0.9, 0, 2, { shapeType: 'ellipse' }),
                makeShape('cover_cy_tick1', padX, canvas.height - 76, 280, 2, primary, 0.85),
                makeShape('cover_cy_tick2', padX + 292, canvas.height - 76, 64, 2, accent, 1),
                makeShape('cover_cy_tick3', padX + 368, canvas.height - 76, 22, 2, secondary, 1)
            ]
        };
    }

    if (variant === 'masthead-brief') {
        const rightW = Math.round(contentW * 0.28);
        const rightX = canvas.width - padX - rightW;
        const leftW = rightX - padX - 48;
        return {
            background: { fill: surface, pattern: 'subtle-grid' },
            slots: [
                makeSlot('title', padX, 208, leftW, 176, 48, ink, 800, 'left', { lineHeight: 1.2 }),
                makeSlot('subtitle', padX, 412, leftW, 96, 22, muted, 500, 'left', { lineHeight: 1.45 })
            ],
            decorations: [
                makeShape('cover_mb_mast', 0, 0, canvas.width, 64, primary, 1, 0),
                makeLabel('cover_mb_mast_t', '数据洞察专刊 · 深度报告', padX, 0, contentW, onPrimary || '#FFFFFF', 20, 'left', 64),
                makeShape('cover_mb_orange', 0, 64, canvas.width, 6, accent, 1, 0),
                makeShape('cover_mb_tag', padX, 146, 132, 32, surface, 1, 0, 1),
                makeLabel('cover_mb_tag_t', '核心专题', padX, 146, 132, accentOn(surface, primary, ink), 16, 'center', 32),
                makeShape('cover_mb_chart_bg', rightX, 146, rightW, 386, surfaceAlt, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                ...(() => {
                    const pad = 34;
                    const gap = 18;
                    const barW = Math.max(28, Math.floor((rightW - pad * 2 - gap * 2) / 3));
                    const startX = rightX + Math.round((rightW - (barW * 3 + gap * 2)) / 2);
                    return [
                        makeShape('cover_mb_v1', startX, 378, barW, 118, secondary, 1, 0, 1),
                        makeShape('cover_mb_v2', startX + barW + gap, 294, barW, 202, primary, 1, 0, 1),
                        makeShape('cover_mb_v3', startX + (barW + gap) * 2, 218, barW, 278, accent, 1, 0, 1),
                        makeShape('cover_mb_base', rightX + pad - 10, 496, rightW - (pad - 10) * 2, 2, ink, 1, 0, 2)
                    ];
                })(),
                makeShape('cover_mb_foot', padX, canvas.height - 86, contentW, 2, primary, 1, 0)
            ]
        };
    }

    if (variant === 'organic-frame') {
        const cardW = Math.round(contentW * 0.78);
        const cardX = padX;
        const orb1 = Math.min(260, Math.round(canvas.width * 0.22));
        const orb2 = Math.min(200, Math.round(canvas.width * 0.17));
        return {
            background: { fill: heroBg, pattern: 'corner-arcs' },
            slots: [
                makeSlot('title', cardX + 52, 224, cardW - 104, 154, 46, ink, 700, 'left', { lineHeight: 1.2 }),
                makeSlot('subtitle', cardX + 52, 404, cardW - 104, 102, 22, muted, 500, 'left', { lineHeight: 1.45 })
            ],
            decorations: [
                makeShape('cover_og_orb1', canvas.width - orb1 - 24, 28, orb1, orb1, secondary, 0.42, 0, 0, { shapeType: 'ellipse' }),
                makeShape('cover_og_orb2', canvas.width - orb2 - 48, canvas.height - orb2 - 36, orb2, orb2, accent, 0.3, 0, 0, { shapeType: 'ellipse' }),
                makeShape('cover_og_card', cardX, 134, cardW, canvas.height - 268, surface, 1, 24, 1),
                makeShape('cover_og_stripe', cardX, 134, 14, canvas.height - 268, accent, 1, 7, 2),
                makeShape('cover_og_badge', cardX + 52, 174, 128, 30, tint, 1, 15, 2),
                makeLabel('cover_og_badge_t', '可持续发展', cardX + 52, 174, 128, accentOn(tint, primary, ink), 14, 'center', 30)
            ]
        };
    }

    if (variant === 'magazine-arch') {
        const panelX = Math.round(canvas.width * 0.56);
        const panelW = canvas.width - panelX;
        return {
            background: { fill: heroBg, pattern: 'diagonal-lines' },
            slots: [
                makeSlot('title', padX, 214, panelX - padX - 52, 174, 48, heroInk, 700, 'left', { lineHeight: 1.22 }),
                makeSlot('subtitle', padX, 418, panelX - padX - 52, 96, 22, heroMuted, 400, 'left', { lineHeight: 1.48 })
            ],
            decorations: [
                makeShape('cover_mg_sheet', panelX, 62, panelW - padX, canvas.height - 124, surfaceAlt, 1, 18, 0),
                makeShape('cover_mg_inner', panelX + 36, 108, panelW - padX - 72, canvas.height - 216, surface, 1, 12, 1, { stroke: rule, strokeWidth: 1 }),
                makeShape('cover_mg_dot', panelX + Math.round((panelW - padX) / 2) - 48, 220, 96, 96, primary, 0.85, 0, 2, { shapeType: 'ellipse' }),
                makeShape('cover_mg_dot2', panelX + Math.round((panelW - padX) / 2) - 18, 290, 84, 84, accent, 0.8, 0, 3, { shapeType: 'ellipse' }),
                makeShape('cover_mg_line', panelX + 76, 444, panelW - padX - 152, 2, primary, 1, 1, 2),
                makeShape('cover_mg_top', padX, 168, 68, 4, accent, 1, 2),
                makeShape('cover_mg_foot', padX, canvas.height - 84, panelX - padX - 52, 1, heroRule, 0.8)
            ]
        };
    }

    if (variant === 'pitch-diagonal') {
        const o1 = Math.round(Math.min(340, canvas.width * 0.28));
        const o2 = Math.round(Math.min(230, canvas.width * 0.2));
        const o3 = 96;
        return {
            background: { fill: heroBg, pattern: 'dot-matrix' },
            slots: [
                makeSlot('title', padX + 20, 224, Math.round(contentW * 0.62), 160, 52, heroInk, 800, 'left', { lineHeight: 1.18 }),
                makeSlot('subtitle', padX + 20, 412, Math.round(contentW * 0.58), 96, 23, heroMuted, 400, 'left', { lineHeight: 1.44 })
            ],
            decorations: [
                makeShape('cover_pt_left', 0, 0, 18, canvas.height, accent, 1, 0, 2),
                makeShape('cover_pt_orb1', canvas.width - o1 - 28, 36, o1, o1, primary, 0.72, 0, 0, { shapeType: 'ellipse' }),
                makeShape('cover_pt_orb2', canvas.width - o2 - 64, canvas.height - o2 - 56, o2, o2, secondary, 0.62, 0, 1, { shapeType: 'ellipse' }),
                makeShape('cover_pt_orb3', canvas.width - o1 - 68, canvas.height - o3 - 92, o3, o3, accent, 0.85, 0, 2, { shapeType: 'ellipse' }),
                makeShape('cover_pt_badge', padX + 20, 152, 148, 34, secondary, 1, 17, 2),
                makeLabel('cover_pt_badge_t', '商业提案 · 路演', padX + 20, 152, 148, readableOn(secondary, '#FFFFFF'), 15, 'center', 34),
                makeShape('cover_pt_prog', padX + 20, canvas.height - 82, 220, 6, accent, 1, 3, 2)
            ]
        };
    }

    const decorations = [];
    let titleSlot, subtitleSlot;
    if (variant === 'centered-monument') {
        decorations.push(
            makeShape('cover_top_band', 0, 0, canvas.width, 10, accent),
            makeShape('cover_center_rule', Math.round((canvas.width - 120) / 2), 210, 120, 4, accent, 1, 2),
            makeShape('cover_bottom_rule', padX, canvas.height - 84, contentW, 1, heroRule, 0.7)
        );
        titleSlot = makeSlot('title', padX, 240, contentW, 138, 52, heroInk, 700, 'center');
        subtitleSlot = makeSlot('subtitle', padX + Math.round(contentW * 0.1), 406, Math.round(contentW * 0.8), 96, 24, heroMuted, 400, 'center');
    } else if (variant === 'card-showcase') {
        const cardW = Math.round(contentW * 0.82);
        const cardX = Math.round((canvas.width - cardW) / 2);
        decorations.push(
            makeShape('cover_card_bg', cardX, 130, cardW, canvas.height - 260, surface, 1, 18),
            makeShape('cover_card_bar', cardX, 130, cardW, 8, primary, 1, 4),
            makeShape('cover_pill', cardX + 48, 178, 86, 8, accent, 1, 4)
        );
        titleSlot = makeSlot('title', cardX + 48, 212, cardW - 96, 146, 48, ink, 700, 'left');
        subtitleSlot = makeSlot('subtitle', cardX + 48, 386, cardW - 96, 110, 24, muted, 400, 'left');
    } else if (variant === 'geometric-accent') {
        const sideW = Math.round(canvas.width * 0.34);
        decorations.push(
            makeShape('cover_geo_panel', canvas.width - sideW, 0, sideW, canvas.height, primary, 0.18),
            makeShape('cover_geo_stripe', canvas.width - sideW, 0, 4, canvas.height, accent, 0.85),
            makeShape('cover_geo_badge', padX, 182, 64, 6, primary, 1, 3)
        );
        titleSlot = makeSlot('title', padX, 218, canvas.width - sideW - padX - 40, 160, 50, heroInk, 700, 'left');
        subtitleSlot = makeSlot('subtitle', padX, 408, canvas.width - sideW - padX - 60, 108, 24, heroMuted, 400, 'left');
    } else {
        decorations.push(
            makeShape('cover_accent_bar', padX, 198, 6, 196, accent, 1, 3),
            makeShape('cover_right_slab', canvas.width - Math.round(canvas.width * 0.22), 0, Math.round(canvas.width * 0.22), canvas.height, secondary, 0.22),
            makeShape('cover_footer_rule', padX, canvas.height - 92, contentW, 1, heroRule, 0.7)
        );
        titleSlot = makeSlot('title', padX + 28, 198, Math.round(contentW * 0.72), 148, 50, heroInk, 700, 'left');
        subtitleSlot = makeSlot('subtitle', padX + 28, 366, Math.round(contentW * 0.68), 96, 24, heroMuted, 400, 'left');
    }
    return {
        background: { fill: heroBg, pattern: palette.backgroundPattern || 'none' },
        slots: [titleSlot, subtitleSlot],
        decorations
    };
}

function buildHeroLayout(kind, palette, grid, { coverVariant = '' } = {}) {
    const { canvas, padX, contentW } = grid;
    const { primary, accent, heroBg, heroInk, heroMuted, heroRule, ink, muted, surface, tint, onPrimary } = palette;
    const variant = coverVariant || palette.coverVariant || 'editorial-split';
    const s = styleOf(palette);

    if (kind === 'cover') return buildCover(palette, grid, variant);

    if (kind === 'section') {
        if (s === 'swiss') {
            const sideW = Math.round(canvas.width * 0.26);
            return {
                background: { fill: heroBg, pattern: 'none' },
                slots: [
                    makeSlot('section', padX, 224, sideW - padX, 64, 24, onPrimary || '#FFFFFF', 700, 'left'),
                    makeSlot('title', sideW + 52, 244, canvas.width - sideW - padX - 52, 190, 48, heroInk, 800, 'left'),
                    makeSlot('body', sideW + 52, 454, canvas.width - sideW - padX - 52, 140, 24, heroMuted, 400, 'left')
                ],
                decorations: [
                    makeShape('sec_sw_band', 0, 0, sideW, canvas.height, primary, 1, 0),
                    makeShape('sec_sw_line', sideW + 52, 214, 100, 6, accent, 1, 0)
                ]
            };
        }
        if (s === 'journalism') {
            return {
                background: { fill: heroBg, pattern: 'subtle-grid' },
                slots: [
                    makeSlot('section', padX, 200, 320, 40, 20, accentOn(heroBg, accent, heroInk), 700, 'left'),
                    makeSlot('title', padX, 260, contentW, 156, 48, heroInk, 800, 'left'),
                    makeSlot('body', padX, 468, contentW, 140, 24, heroMuted, 400, 'left')
                ],
                decorations: [
                    makeShape('sec_jrnl_top', 0, 0, canvas.width, 16, accent, 1, 0),
                    makeShape('sec_jrnl_rule', padX, 444, contentW, 2, heroRule, 1, 0)
                ]
            };
        }
        if (s === 'pitch') {
            const so = Math.round(Math.min(280, canvas.width * 0.25));
            return {
                background: { fill: heroBg, pattern: 'dot-matrix' },
                slots: [
                    makeSlot('section', padX, 208, 300, 44, 22, accentOn(heroBg, accent, heroInk), 700, 'left'),
                    makeSlot('title', padX, 266, Math.round(contentW * 0.68), 160, 50, heroInk, 800, 'left'),
                    makeSlot('body', padX, 478, Math.round(contentW * 0.68), 140, 24, heroMuted, 400, 'left')
                ],
                decorations: [
                    makeShape('sec_pt_orb', canvas.width - so - 44, Math.round((canvas.height - so) / 2), so, so, primary, 0.55, 0, 0, { shapeType: 'ellipse' }),
                    makeShape('sec_pt_bar', padX, 452, 120, 6, accent, 1, 3)
                ]
            };
        }
        return {
            background: { fill: heroBg, pattern: palette.backgroundPattern || 'none' },
            slots: [
                makeSlot('section', padX, 210, 260, 44, 22, accentOn(heroBg, accent, heroInk), 700, 'left'),
                makeSlot('title', padX, 268, Math.round(contentW * 0.85), 148, 48, heroInk, 700, 'left'),
                makeSlot('body', padX, 472, Math.round(contentW * 0.85), 140, 24, heroMuted, 400, 'left')
            ],
            decorations: [
                makeShape('section_rule', padX, 444, 160, 5, primary, 1, s === 'swiss' || s === 'consulting' ? 0 : 2)
            ]
        };
    }

    if (kind === 'quote') {
        const frameRadius = s === 'swiss' || s === 'consulting' || s === 'journalism' ? 0 : s === 'esg' ? 24 : 16;
        const align = s === 'consulting' || s === 'magazine' || s === 'tech' ? 'left' : 'center';
        return {
            background: { fill: surface, pattern: palette.backgroundPattern || 'none' },
            slots: [
                makeSlot('quote', padX + Math.round(contentW * 0.08), 196, Math.round(contentW * 0.84), 232, 32, ink, 700, align, { verticalAlign: 'middle' }),
                makeSlot('attribution', padX + Math.round(contentW * 0.08), 462, Math.round(contentW * 0.84), 56, 22, muted, 500, align, { verticalAlign: 'middle' })
            ],
            decorations: [
                makeShape('quote_tint_frame', padX + Math.round(contentW * 0.04), 128, Math.round(contentW * 0.92), 422, tint, 0.35, frameRadius, 0, s === 'tech' || s === 'swiss' ? { stroke: primary, strokeWidth: 1.5 } : {}),
                makeShape('quote_mark_bar', align === 'left' ? padX + Math.round(contentW * 0.04) : Math.round(canvas.width / 2 - 44), align === 'left' ? 128 : 148, align === 'left' ? 8 : 88, align === 'left' ? 422 : 6, primary, 1, 0)
            ]
        };
    }

    if (kind === 'closing-cta') {
        return {
            background: { fill: heroBg, pattern: palette.backgroundPattern || 'none' },
            slots: [
                makeSlot('title', padX, 198, contentW, 130, 50, heroInk, 700, 'center'),
                makeSlot('body', padX + Math.round(contentW * 0.14), 358, Math.round(contentW * 0.72), 116, 24, heroMuted, 400, 'center'),
                makeSlot('cta', padX + Math.round(contentW * 0.25), 502, Math.round(contentW * 0.5), 64, 22, palette.onPrimary || '#FFFFFF', 700, 'center', { verticalAlign: 'middle' })
            ],
            decorations: [
                makeShape('cta_button_bg', padX + Math.round(contentW * 0.25), 502, Math.round(contentW * 0.5), 64, primary, 1, s === 'swiss' || s === 'journalism' ? 0 : 32),
                makeShape('cta_top_accent', Math.round(canvas.width / 2 - 48), 160, 96, 5, accent, 1, s === 'swiss' ? 0 : 2)
            ]
        };
    }

    // 总结页
    return {
        background: { fill: heroBg, pattern: palette.backgroundPattern || 'none' },
        slots: [
            makeSlot('title', padX, 64, contentW, 108, 42, heroInk, 700, 'left'),
            makeSlot('summary', padX, 224, grid.colWidth(2), 360, 24, heroInk, 400, 'left'),
            makeSlot('nextSteps', grid.colX(1, 2), 224, grid.colWidth(2), 360, 24, heroMuted, 400, 'left')
        ],
        decorations: [
            makeShape('summary_top_rule', padX, 182, contentW, 2, heroRule, 0.8),
            makeShape('summary_divider', padX + grid.colWidth(2) + Math.round(grid.gutter / 2), 220, 1, 360, heroRule, 0.7),
            makeLabel('summary_label_left', '核心结论', padX, 192, 220, accentOn(heroBg, accent, heroInk), 18),
            makeLabel('summary_label_right', '下一步行动', grid.colX(1, 2), 192, 220, accentOn(heroBg, accent, heroInk), 18)
        ]
    };
}

module.exports = { buildHeroLayout };
