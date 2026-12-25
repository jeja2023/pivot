'use strict';

const { makeSlot, makeShape, makeLabel, accentOn, readableOn, styleOf } = require('./grid');

function buildCover(palette, grid, variant) {
    const { canvas, padX, contentW } = grid;
    const { primary, secondary, accent, heroBg, heroInk, heroMuted, heroRule, ink, muted, surface, onPrimary } = palette;

    if (variant === 'swiss-poster') {
        const leftW = Math.round(canvas.width * 0.36);
        const rightX = leftW + Math.round(canvas.width * 0.055);
        const rightW = canvas.width - rightX - padX;
        return {
            background: { fill: heroBg, pattern: 'none' },
            slots: [
                makeSlot('title', rightX, 198, rightW, 180, 52, heroInk, 800, 'left', { lineHeight: 1.16 }),
                makeSlot('subtitle', rightX, 404, rightW, 144, 22, heroMuted, 400, 'left', { lineHeight: 1.44 })
            ],
            decorations: [
                makeShape('cover_sw_block', 0, 0, leftW, canvas.height, primary, 1, 0, 0),
                makeLabel('cover_sw_num', '01', padX - 18, 76, leftW - padX, onPrimary || '#FFFFFF', 96, 'left', 118),
                makeShape('cover_sw_bar', padX - 18, 214, 92, 6, accent, 1, 0, 2),
                makeLabel('cover_sw_kicker', '瑞士红黑 · 品牌专刊', padX - 18, 238, leftW - padX, onPrimary || '#FFFFFF', 18, 'left', 34),
                makeShape('cover_sw_foot_rule', padX - 18, canvas.height - 96, leftW - padX * 2 + 18, 1, onPrimary || '#FFFFFF', 0.4, 0, 1),
                makeShape('cover_sw_foot_bar', padX - 18, canvas.height - 72, 48, 4, onPrimary || '#FFFFFF', 0.85, 0, 1),
                makeShape('cover_sw_cross_h', rightX, 166, rightW, 4, primary, 1, 0, 1),
                makeShape('cover_sw_cross_v', rightX, 562, rightW, 1, heroRule, 0.9, 0, 1),
                makeShape('cover_sw_dot_ring', canvas.width - padX - 42, 42, 56, 56, heroBg, 0, 0, 0, { shapeType: 'ellipse', stroke: heroRule, strokeWidth: 1 }),
                makeShape('cover_sw_dot', canvas.width - padX - 28, 56, 28, 28, primary, 1, 0, 1, { shapeType: 'ellipse' })
            ]
        };
    }

    if (variant === 'split-panel') {
        const leftW = Math.round(canvas.width * 0.62);
        const rightW = canvas.width - leftW;
        return {
            background: { fill: heroBg, pattern: palette.backgroundPattern || 'subtle-grid' },
            slots: [
                makeSlot('title', padX, 198, leftW - padX - 48, 174, 48, heroInk, 700, 'left', { lineHeight: 1.2 }),
                makeSlot('subtitle', padX, 396, leftW - padX - 48, 150, 22, heroMuted, 400, 'left', { lineHeight: 1.45 })
            ],
            decorations: [
                makeShape('cover_sp_top', 0, 0, canvas.width, 6, accent, 1, 0, 2),
                makeShape('cover_sp_right', leftW, 0, rightW, canvas.height, '#1D2930', 1, 0, 0),
                makeShape('cover_sp_seam', leftW, 0, 4, canvas.height, accent, 1, 0, 1),
                makeShape('cover_sp_badge', padX, 126, 176, 32, primary, 1, 0, 1, { stroke: accent, strokeWidth: 1 }),
                makeLabel('cover_sp_badge_t', '石板智库 · 战略分析', padX, 126, 176, readableOn(primary, onPrimary || '#FFFFFF'), 14, 'center', 32),
                makeShape('cover_sp_blk1', leftW + 44, 152, rightW - 88, 112, '#2B3B45', 1, 0, 1, { stroke: heroRule, strokeWidth: 1 }),
                makeShape('cover_sp_blk1_rail', leftW + 44, 152, 5, 112, accent, 1, 0, 2),
                makeShape('cover_sp_blk2', leftW + 44, 286, Math.round((rightW - 88) * 0.74), 84, secondary, 1, 0, 1, { stroke: heroRule, strokeWidth: 1 }),
                makeShape('cover_sp_blk3', leftW + 44, 392, Math.round((rightW - 88) * 0.48), 64, accent, 1, 0, 1),
                makeShape('cover_sp_grid1', leftW + 44, 496, rightW - 88, 1, heroRule, 0.8),
                makeShape('cover_sp_grid2', leftW + 44, 526, Math.round((rightW - 88) * 0.68), 1, heroRule, 0.55),
                makeShape('cover_sp_rule', padX, 174, 84, 4, accent, 1, 0, 1),
                makeShape('cover_sp_foot', padX, canvas.height - 84, leftW - padX - 48, 1, heroRule, 0.85)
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
                makeSlot('title', padX + 20, 210, textW, 168, 50, heroInk, 800, 'left', { lineHeight: 1.18 }),
                makeSlot('subtitle', padX + 20, 400, textW, 150, 22, heroMuted, 400, 'left', { lineHeight: 1.45 })
            ],
            decorations: [
                makeShape('cover_cy_top', 0, 0, Math.round(canvas.width * 0.65), 4, primary, 1, 0),
                makeShape('cover_cy_top_r', Math.round(canvas.width * 0.65), 0, canvas.width - Math.round(canvas.width * 0.65), 4, accent, 1, 0),
                makeShape('cover_cy_rail', padX, 214, 4, 286, primary, 1, 2),
                makeShape('cover_cy_chip', padX, 144, 176, 34, '#101D35', 1, 17, 1, { stroke: primary, strokeWidth: 1.5 }),
                makeLabel('cover_cy_chip_t', '极夜科技 · 架构发布', padX, 144, 176, accentOn('#101D35', primary, heroInk), 14, 'center', 34),
                makeShape('cover_cy_ring1', ringX, ringY, ringSize, ringSize, '#0B1220', 0.45, 0, 0, { shapeType: 'ellipse', stroke: primary, strokeWidth: 2 }),
                makeShape('cover_cy_ring2', ringX + ring2Off, ringY + ring2Off, ring2Size, ring2Size, '#0B1220', 0.45, 0, 1, { shapeType: 'ellipse', stroke: accent, strokeWidth: 2 }),
                makeShape('cover_cy_cross_h', ringX + 18, ringY + Math.round(ringSize / 2), ringSize - 36, 1, heroRule, 0.7, 0, 1),
                makeShape('cover_cy_cross_v', ringX + Math.round(ringSize / 2), ringY + 18, 1, ringSize - 36, heroRule, 0.7, 0, 1),
                makeShape('cover_cy_core', ringX + coreOff, ringY + coreOff, coreSize, coreSize, secondary, 0.92, 0, 2, { shapeType: 'ellipse' }),
                makeShape('cover_cy_tick1', padX, canvas.height - 76, 280, 2, primary, 0.85),
                makeShape('cover_cy_tick2', padX + 292, canvas.height - 76, 64, 2, accent, 1),
                makeShape('cover_cy_tick3', padX + 368, canvas.height - 76, 22, 2, secondary, 1)
            ]
        };
    }

    if (variant === 'masthead-brief') {
        const rightW = Math.round(contentW * 0.29);
        const rightX = canvas.width - padX - rightW;
        const leftW = rightX - padX - 44;
        return {
            background: { fill: heroBg, pattern: 'subtle-grid' },
            slots: [
                makeSlot('title', padX, 198, leftW, 180, 48, heroInk, 800, 'left', { lineHeight: 1.2 }),
                makeSlot('subtitle', padX, 400, leftW, 150, 22, heroMuted, 400, 'left', { lineHeight: 1.45 })
            ],
            decorations: [
                makeShape('cover_mb_mast', 0, 0, canvas.width, 62, '#071E27', 1, 0),
                makeLabel('cover_mb_mast_t', '油青研报 · 深度数据专刊', padX, 0, contentW, '#FAF8F4', 19, 'left', 62),
                makeShape('cover_mb_orange', 0, 62, canvas.width, 6, accent, 1, 0),
                makeShape('cover_mb_tag', padX, 134, 136, 32, accent, 1, 0, 1),
                makeLabel('cover_mb_tag_t', '核心专题', padX, 134, 136, readableOn(accent, '#FFFFFF'), 15, 'center', 32),
                makeShape('cover_mb_chart_bg', rightX, 134, rightW, 412, '#113A4A', 1, 0, 0, { stroke: heroRule, strokeWidth: 1 }),
                makeShape('cover_mb_chart_hdr', rightX, 134, rightW, 4, accent, 1, 0, 1),
                ...(() => {
                    const pad = 32;
                    const gap = 18;
                    const barW = Math.max(28, Math.floor((rightW - pad * 2 - gap * 2) / 3));
                    const startX = rightX + Math.round((rightW - (barW * 3 + gap * 2)) / 2);
                    return [
                        makeShape('cover_mb_v1', startX, 384, barW, 122, '#2889A0', 1, 0, 1),
                        makeShape('cover_mb_v2', startX + barW + gap, 298, barW, 208, '#E0A93B', 1, 0, 1),
                        makeShape('cover_mb_v3', startX + (barW + gap) * 2, 220, barW, 286, accent, 1, 0, 1),
                        makeShape('cover_mb_base', rightX + pad - 10, 506, rightW - (pad - 10) * 2, 2, heroMuted, 0.85, 0, 2)
                    ];
                })(),
                makeShape('cover_mb_foot', padX, canvas.height - 82, contentW, 2, accent, 0.9, 0)
            ]
        };
    }

    if (variant === 'organic-frame') {
        const cardW = Math.round(contentW * 0.76);
        const cardX = padX;
        const orb1 = Math.min(260, Math.round(canvas.width * 0.22));
        const orb2 = Math.min(200, Math.round(canvas.width * 0.17));
        return {
            background: { fill: heroBg, pattern: 'corner-arcs' },
            slots: [
                makeSlot('title', cardX + 52, 212, cardW - 104, 158, 46, heroInk, 700, 'left', { lineHeight: 1.2 }),
                makeSlot('subtitle', cardX + 52, 392, cardW - 104, 148, 22, heroMuted, 400, 'left', { lineHeight: 1.45 })
            ],
            decorations: [
                makeShape('cover_og_orb1', canvas.width - orb1 - 24, 28, orb1, orb1, secondary, 0.45, 0, 0, { shapeType: 'ellipse' }),
                makeShape('cover_og_orb2', canvas.width - orb2 - 48, canvas.height - orb2 - 36, orb2, orb2, accent, 0.38, 0, 0, { shapeType: 'ellipse' }),
                makeShape('cover_og_card', cardX, 134, cardW, canvas.height - 268, '#114025', 1, 24, 1, { stroke: heroRule, strokeWidth: 1.5 }),
                makeShape('cover_og_stripe', cardX, 134, 12, canvas.height - 268, accent, 1, 6, 2),
                makeShape('cover_og_badge', cardX + 52, 166, 136, 30, primary, 1, 15, 2, { stroke: accent, strokeWidth: 1 }),
                makeLabel('cover_og_badge_t', '森翠永续 · ESG', cardX + 52, 166, 148, readableOn(primary, onPrimary || '#FFFFFF'), 14, 'center', 30)
            ]
        };
    }

    if (variant === 'magazine-arch') {
        const panelX = Math.round(canvas.width * 0.56);
        const panelW = canvas.width - panelX;
        const gold = '#D49653';
        return {
            background: { fill: heroBg, pattern: 'diagonal-lines' },
            slots: [
                makeSlot('title', padX, 206, panelX - padX - 52, 174, 48, heroInk, 700, 'left', { lineHeight: 1.22 }),
                makeSlot('subtitle', padX, 404, panelX - padX - 52, 148, 22, heroMuted, 400, 'left', { lineHeight: 1.48 })
            ],
            decorations: [
                makeShape('cover_mg_top_band', 0, 0, canvas.width, 6, gold, 1, 0),
                makeShape('cover_mg_badge', padX, 130, 176, 32, primary, 1, 16, 1, { stroke: gold, strokeWidth: 1 }),
                makeLabel('cover_mg_badge_t', '陶金叙事 · 品牌画册', padX, 130, 176, readableOn(primary, '#FFFFFF'), 14, 'center', 32),
                makeShape('cover_mg_sheet', panelX, 64, panelW - padX, canvas.height - 128, '#3B1B10', 1, 18, 0, { stroke: heroRule, strokeWidth: 1 }),
                makeShape('cover_mg_inner', panelX + 34, 108, panelW - padX - 68, canvas.height - 216, '#4C2416', 1, 12, 1, { stroke: gold, strokeWidth: 1 }),
                makeShape('cover_mg_dot', panelX + Math.round((panelW - padX) / 2) - 52, 212, 104, 104, primary, 0.9, 0, 2, { shapeType: 'ellipse' }),
                makeShape('cover_mg_dot2', panelX + Math.round((panelW - padX) / 2) - 18, 286, 86, 86, accent, 0.88, 0, 3, { shapeType: 'ellipse' }),
                makeShape('cover_mg_dot3', panelX + Math.round((panelW - padX) / 2) + 36, 204, 34, 34, gold, 0.92, 0, 3, { shapeType: 'ellipse' }),
                makeShape('cover_mg_line', panelX + 74, 444, panelW - padX - 148, 2, gold, 0.9, 1, 2),
                makeShape('cover_mg_top', padX, 180, 72, 4, gold, 1, 2),
                makeShape('cover_mg_foot', padX, canvas.height - 82, panelX - padX - 52, 1, heroRule, 0.85)
            ]
        };
    }

    if (variant === 'pitch-diagonal') {
        const o1 = Math.round(Math.min(320, canvas.width * 0.27));
        const o2 = Math.round(Math.min(220, canvas.width * 0.19));
        const o3 = 96;
        return {
            background: { fill: heroBg, pattern: 'dot-matrix' },
            slots: [
                makeSlot('title', padX + 20, 212, Math.round(contentW * 0.62), 166, 52, heroInk, 800, 'left', { lineHeight: 1.18 }),
                makeSlot('subtitle', padX + 20, 400, Math.round(contentW * 0.58), 150, 23, heroMuted, 400, 'left', { lineHeight: 1.44 })
            ],
            decorations: [
                makeShape('cover_pt_left', 0, 0, 18, canvas.height, accent, 1, 0, 2),
                makeShape('cover_pt_top', 18, 0, canvas.width - 18, 4, primary, 1, 0, 1),
                makeShape('cover_pt_ring', canvas.width - o1 - 38, 26, o1 + 20, o1 + 20, heroBg, 0, 0, 0, { shapeType: 'ellipse', stroke: heroRule, strokeWidth: 1.5 }),
                makeShape('cover_pt_orb1', canvas.width - o1 - 28, 36, o1, o1, primary, 0.78, 0, 0, { shapeType: 'ellipse' }),
                makeShape('cover_pt_orb2', canvas.width - o2 - 64, canvas.height - o2 - 56, o2, o2, secondary, 0.68, 0, 1, { shapeType: 'ellipse' }),
                makeShape('cover_pt_orb3', canvas.width - o1 - 68, canvas.height - o3 - 92, o3, o3, accent, 0.9, 0, 2, { shapeType: 'ellipse' }),
                makeShape('cover_pt_badge', padX + 20, 142, 160, 34, secondary, 1, 17, 2, { stroke: accent, strokeWidth: 1 }),
                makeLabel('cover_pt_badge_t', '星蓝路演 · 商业提案', padX + 20, 142, 160, readableOn(secondary, '#FFFFFF'), 15, 'center', 34),
                makeShape('cover_pt_prog', padX + 20, canvas.height - 82, 220, 6, accent, 1, 3, 2),
                makeShape('cover_pt_prog_bg', padX + 248, canvas.height - 80, 140, 2, heroRule, 0.8, 1, 2)
            ]
        };
    }

    const decorations = [];
    let titleSlot, subtitleSlot;
    if (variant === 'centered-monument') {
        decorations.push(
            makeShape('cover_top_band', 0, 0, canvas.width, 10, accent),
            makeShape('cover_center_rule', Math.round((canvas.width - 120) / 2), 204, 120, 4, accent, 1, 2),
            makeShape('cover_bottom_rule', padX, canvas.height - 84, contentW, 1, heroRule, 0.7)
        );
        titleSlot = makeSlot('title', padX, 232, contentW, 144, 52, heroInk, 700, 'center');
        subtitleSlot = makeSlot('subtitle', padX + Math.round(contentW * 0.1), 400, Math.round(contentW * 0.8), 144, 24, heroMuted, 400, 'center');
    } else if (variant === 'card-showcase') {
        const cardW = Math.round(contentW * 0.82);
        const cardX = Math.round((canvas.width - cardW) / 2);
        decorations.push(
            makeShape('cover_card_bg', cardX, 124, cardW, canvas.height - 248, surface, 1, 18),
            makeShape('cover_card_bar', cardX, 124, cardW, 8, primary, 1, 4),
            makeShape('cover_pill', cardX + 48, 170, 86, 8, accent, 1, 4)
        );
        titleSlot = makeSlot('title', cardX + 48, 204, cardW - 96, 146, 48, ink, 700, 'left');
        subtitleSlot = makeSlot('subtitle', cardX + 48, 376, cardW - 96, 146, 24, muted, 400, 'left');
    } else if (variant === 'geometric-accent') {
        const sideW = Math.round(canvas.width * 0.34);
        decorations.push(
            makeShape('cover_geo_panel', canvas.width - sideW, 0, sideW, canvas.height, primary, 0.18),
            makeShape('cover_geo_stripe', canvas.width - sideW, 0, 4, canvas.height, accent, 0.85),
            makeShape('cover_geo_badge', padX, 182, 64, 6, primary, 1, 3)
        );
        titleSlot = makeSlot('title', padX, 214, canvas.width - sideW - padX - 40, 160, 50, heroInk, 700, 'left');
        subtitleSlot = makeSlot('subtitle', padX, 398, canvas.width - sideW - padX - 60, 144, 24, heroMuted, 400, 'left');
    } else {
        decorations.push(
            makeShape('cover_accent_bar', padX, 198, 6, 196, accent, 1, 3),
            makeShape('cover_right_slab', canvas.width - Math.round(canvas.width * 0.22), 0, Math.round(canvas.width * 0.22), canvas.height, secondary, 0.22),
            makeShape('cover_footer_rule', padX, canvas.height - 92, contentW, 1, heroRule, 0.7)
        );
        titleSlot = makeSlot('title', padX + 28, 198, Math.round(contentW * 0.72), 148, 50, heroInk, 700, 'left');
        subtitleSlot = makeSlot('subtitle', padX + 28, 366, Math.round(contentW * 0.68), 144, 24, heroMuted, 400, 'left');
    }
    return {
        background: { fill: heroBg, pattern: palette.backgroundPattern || 'none' },
        slots: [titleSlot, subtitleSlot],
        decorations
    };
}

function buildHeroLayout(kind, palette, grid, { coverVariant = '' } = {}) {
    const { canvas, padX, contentW } = grid;
    const { primary, secondary, accent, heroBg, heroInk, heroMuted, heroRule, onPrimary } = palette;
    const variant = coverVariant || palette.coverVariant || 'editorial-split';
    const s = styleOf(palette);
    const sharp = s === 'swiss' || s === 'consulting' || s === 'journalism';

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
                    makeShape('sec_jrnl_rule', padX, 444, contentW, 2, heroRule, 1, 0),
                    makeShape('sec_jrnl_accent', padX, 444, 128, 3, accent, 1, 0, 1)
                ]
            };
        }
        if (s === 'pitch') {
            const so = Math.round(Math.min(280, canvas.width * 0.25));
            return {
                background: { fill: heroBg, pattern: 'dot-matrix' },
                slots: [
                    makeSlot('section', padX + 16, 208, 300, 44, 22, accentOn(heroBg, accent, heroInk), 700, 'left'),
                    makeSlot('title', padX + 16, 266, Math.round(contentW * 0.66), 160, 50, heroInk, 800, 'left'),
                    makeSlot('body', padX + 16, 478, Math.round(contentW * 0.66), 140, 24, heroMuted, 400, 'left')
                ],
                decorations: [
                    makeShape('sec_pt_left', 0, 0, 14, canvas.height, accent, 1, 0, 1),
                    makeShape('sec_pt_orb', canvas.width - so - 44, Math.round((canvas.height - so) / 2), so, so, primary, 0.58, 0, 0, { shapeType: 'ellipse' }),
                    makeShape('sec_pt_orb2', canvas.width - Math.round(so * 0.56) - 64, Math.round(canvas.height * 0.55), Math.round(so * 0.56), Math.round(so * 0.56), secondary, 0.55, 0, 1, { shapeType: 'ellipse' }),
                    makeShape('sec_pt_bar', padX + 16, 452, 120, 6, accent, 1, 3)
                ]
            };
        }
        if (s === 'tech') {
            const ring = Math.round(Math.min(260, canvas.width * 0.22));
            return {
                background: { fill: heroBg, pattern: 'aurora-glow' },
                slots: [
                    makeSlot('section', padX + 20, 206, 300, 44, 20, accentOn(heroBg, primary, heroInk), 700, 'left'),
                    makeSlot('title', padX + 20, 264, Math.round(contentW * 0.68), 160, 48, heroInk, 800, 'left'),
                    makeSlot('body', padX + 20, 472, Math.round(contentW * 0.68), 140, 24, heroMuted, 400, 'left')
                ],
                decorations: [
                    makeShape('sec_tc_top', 0, 0, canvas.width, 4, primary, 1, 0),
                    makeShape('sec_tc_rail', padX, 206, 4, 340, primary, 1, 2),
                    makeShape('sec_tc_ring', canvas.width - ring - padX, Math.round((canvas.height - ring) / 2), ring, ring, '#0B1220', 0.35, 0, 0, { shapeType: 'ellipse', stroke: primary, strokeWidth: 2 }),
                    makeShape('sec_tc_ring2', canvas.width - ring - padX + 36, Math.round((canvas.height - ring) / 2) + 36, ring - 72, ring - 72, '#0B1220', 0.35, 0, 1, { shapeType: 'ellipse', stroke: accent, strokeWidth: 1.5 }),
                    makeShape('sec_tc_bar', padX + 20, 446, 140, 4, accent, 1, 2)
                ]
            };
        }
        if (s === 'esg') {
            const orb = Math.round(Math.min(240, canvas.width * 0.21));
            return {
                background: { fill: heroBg, pattern: 'corner-arcs' },
                slots: [
                    makeSlot('section', padX + 32, 204, 300, 44, 20, accentOn(heroBg, accent, heroInk), 700, 'left'),
                    makeSlot('title', padX + 32, 264, Math.round(contentW * 0.68), 160, 48, heroInk, 700, 'left'),
                    makeSlot('body', padX + 32, 470, Math.round(contentW * 0.68), 140, 24, heroMuted, 400, 'left')
                ],
                decorations: [
                    makeShape('sec_esg_panel', padX, 168, Math.round(contentW * 0.74), 460, '#114025', 1, 22, 0, { stroke: heroRule, strokeWidth: 1 }),
                    makeShape('sec_esg_rail', padX, 168, 10, 460, accent, 1, 5, 1),
                    makeShape('sec_esg_orb', canvas.width - orb - 24, 48, orb, orb, secondary, 0.42, 0, 0, { shapeType: 'ellipse' }),
                    makeShape('sec_esg_orb2', canvas.width - Math.round(orb * 0.7) - 44, canvas.height - Math.round(orb * 0.7) - 44, Math.round(orb * 0.7), Math.round(orb * 0.7), accent, 0.36, 0, 0, { shapeType: 'ellipse' }),
                    makeShape('sec_esg_bar', padX + 32, 446, 96, 5, accent, 1, 3, 1)
                ]
            };
        }
        if (s === 'magazine') {
            const gold = '#D49653';
            const sideW = Math.round(canvas.width * 0.25);
            return {
                background: { fill: heroBg, pattern: 'diagonal-lines' },
                slots: [
                    makeSlot('section', padX, 206, 300, 44, 20, accentOn(heroBg, gold, heroInk), 700, 'left'),
                    makeSlot('title', padX, 266, canvas.width - sideW - padX - 48, 160, 48, heroInk, 700, 'left'),
                    makeSlot('body', padX, 472, canvas.width - sideW - padX - 48, 140, 24, heroMuted, 400, 'left')
                ],
                decorations: [
                    makeShape('sec_mg_top', 0, 0, canvas.width, 6, gold, 1, 0),
                    makeShape('sec_mg_side', canvas.width - sideW, 76, sideW - padX, canvas.height - 152, '#3B1B10', 1, 14, 0, { stroke: gold, strokeWidth: 1 }),
                    makeShape('sec_mg_rule', padX, 446, 120, 4, gold, 1, 2)
                ]
            };
        }
        // 咨询风格 / 默认分支
        const sideW = Math.round(canvas.width * 0.24);
        return {
            background: { fill: heroBg, pattern: palette.backgroundPattern || 'subtle-grid' },
            slots: [
                makeSlot('section', padX, 208, 280, 44, 22, accentOn(heroBg, accent, heroInk), 700, 'left'),
                makeSlot('title', padX, 268, canvas.width - sideW - padX - 48, 152, 48, heroInk, 700, 'left'),
                makeSlot('body', padX, 470, canvas.width - sideW - padX - 48, 140, 24, heroMuted, 400, 'left')
            ],
            decorations: [
                makeShape('sec_con_top', 0, 0, canvas.width, 6, accent, 1, 0),
                makeShape('sec_con_panel', canvas.width - sideW, 0, sideW, canvas.height, '#1D2930', 1, 0, 0),
                makeShape('sec_con_seam', canvas.width - sideW, 0, 4, canvas.height, accent, 1, 0, 1),
                makeShape('section_rule', padX, 444, 160, 5, accent, 1, sharp ? 0 : 2)
            ]
        };
    }

    if (kind === 'quote') {
        const frameRadius = sharp ? 0 : s === 'esg' ? 24 : 16;
        const align = s === 'consulting' || s === 'magazine' || s === 'tech' ? 'left' : 'center';
        const frameX = padX + Math.round(contentW * 0.04);
        const frameW = Math.round(contentW * 0.92);
        const quoteColor = accentOn(heroBg, accent, heroInk);
        return {
            background: { fill: heroBg, pattern: palette.backgroundPattern || 'none' },
            slots: [
                makeSlot('quote', padX + Math.round(contentW * 0.08), 204, Math.round(contentW * 0.84), 232, 34, heroInk, 700, align, { verticalAlign: 'middle' }),
                makeSlot('attribution', padX + Math.round(contentW * 0.08), 466, Math.round(contentW * 0.84), 56, 22, heroMuted, 500, align, { verticalAlign: 'middle' })
            ],
            decorations: [
                makeShape('quote_top_band', 0, 0, canvas.width, 6, accent, 1, 0),
                makeShape('quote_tint_frame', frameX, 124, frameW, 436, '#FFFFFF', 0.07, frameRadius, 0, { stroke: heroRule, strokeWidth: 1.5 }),
                makeLabel('quote_glyph', '“', frameX + 28, 134, 68, quoteColor, 68, 'left', 72),
                makeShape('quote_mark_bar', align === 'left' ? frameX : Math.round(canvas.width / 2 - 48), align === 'left' ? 124 : 148, align === 'left' ? 8 : 96, align === 'left' ? 436 : 5, accent, 1, sharp ? 0 : 3, 1)
            ]
        };
    }

    if (kind === 'closing-cta') {
        const frameRadius = sharp ? 0 : s === 'esg' ? 22 : 14;
        return {
            background: { fill: heroBg, pattern: palette.backgroundPattern || 'none' },
            slots: [
                makeSlot('title', padX + 24, 198, contentW - 48, 130, 50, heroInk, 700, 'center'),
                makeSlot('body', padX + Math.round(contentW * 0.14), 354, Math.round(contentW * 0.72), 116, 24, heroMuted, 400, 'center'),
                makeSlot('cta', padX + Math.round(contentW * 0.25), 502, Math.round(contentW * 0.5), 64, 22, onPrimary || '#FFFFFF', 700, 'center', { verticalAlign: 'middle' })
            ],
            decorations: [
                makeShape('cta_top_band', 0, 0, canvas.width, 6, accent, 1, 0),
                makeShape('cta_frame', padX, 92, contentW, 536, '#FFFFFF', 0.05, frameRadius, 0, { stroke: heroRule, strokeWidth: 1 }),
                makeShape('cta_button_bg', padX + Math.round(contentW * 0.25), 502, Math.round(contentW * 0.5), 64, primary, 1, sharp ? 0 : 32, 1),
                makeShape('cta_top_accent', Math.round(canvas.width / 2 - 52), 156, 104, 5, accent, 1, sharp ? 0 : 2, 1)
            ]
        };
    }

    // 总结页（双卡深色重点舞台）
    const colW = grid.colWidth(2);
    const col2X = grid.colX(1, 2);
    const cardRadius = sharp ? 0 : s === 'esg' ? 18 : 10;
    return {
        background: { fill: heroBg, pattern: palette.backgroundPattern || 'none' },
        slots: [
            makeSlot('title', padX, 64, contentW, 108, 42, heroInk, 700, 'left'),
            makeSlot('summary', padX + 24, 256, colW - 48, 336, 24, heroInk, 400, 'left', { lineHeight: 1.46 }),
            makeSlot('nextSteps', col2X + 24, 256, colW - 48, 336, 24, heroInk, 400, 'left', { lineHeight: 1.46 })
        ],
        decorations: [
            makeShape('summary_top_band', 0, 0, canvas.width, 6, accent, 1, 0),
            makeShape('summary_top_rule', padX, 180, contentW, 1, heroRule, 0.85),
            makeShape('summary_card_left', padX, 200, colW, 420, '#FFFFFF', 0.06, cardRadius, 0, { stroke: heroRule, strokeWidth: 1 }),
            makeShape('summary_card_right', col2X, 200, colW, 420, '#FFFFFF', 0.1, cardRadius, 0, { stroke: heroRule, strokeWidth: 1 }),
            makeShape('summary_bar_left', padX, 200, colW, 5, primary, 1, sharp ? 0 : 2, 1),
            makeShape('summary_bar_right', col2X, 200, colW, 5, accent, 1, sharp ? 0 : 2, 1),
            makeLabel('summary_label_left', '核心结论', padX + 24, 218, colW - 48, accentOn(heroBg, accent, heroInk), 18),
            makeLabel('summary_label_right', '下一步行动', col2X + 24, 218, colW - 48, accentOn(heroBg, accent, heroInk), 18)
        ]
    };
}

module.exports = { buildHeroLayout };
