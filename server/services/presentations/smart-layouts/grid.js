'use strict';

/**
 * 相对网格系统：统一支持 16:9（1280×720）与 4:3（960×720）画幅。
 */
const colors = require('../../../../client/chat/presentation-colors');

function canvasFor(aspectRatio = '16:9') {
    return aspectRatio === '4:3' ? { width: 960, height: 720 } : { width: 1280, height: 720 };
}

function createGrid(aspectRatio = '16:9') {
    const canvas = canvasFor(aspectRatio);
    const padX = Math.round(canvas.width * 0.0625);
    const padTop = Math.round(canvas.height * 0.075);
    const contentTop = Math.round(canvas.height * 0.255);
    const contentBottom = canvas.height - 62;
    const contentW = canvas.width - padX * 2;
    const contentH = contentBottom - contentTop;
    const gutter = Math.round(canvas.width * 0.022);
    return {
        canvas,
        padX,
        padTop,
        contentTop,
        contentBottom,
        contentW,
        contentH,
        gutter,
        colWidth(cols) {
            const safeCols = Math.max(1, Number(cols) || 1);
            return Math.floor((contentW - gutter * (safeCols - 1)) / safeCols);
        },
        colX(index, cols) {
            return padX + index * (this.colWidth(cols) + gutter);
        }
    };
}

function makeSlot(role, x, y, width, height, size, color, weight = 400, align = 'left', extra = {}) {
    return {
        id: `slot_${role}`,
        role,
        kind: extra.kind || 'text',
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(1, Math.round(width)),
        height: Math.max(1, Math.round(height)),
        rotation: 0,
        required: role === 'title',
        constraints: { maxLines: role === 'title' ? 2 : 8, overflow: 'split' },
        style: extra.kind && extra.kind !== 'text' ? {} : {
            fontFamily: 'Noto Sans SC',
            fontSize: size,
            fontWeight: weight,
            color,
            lineHeight: extra.lineHeight || 1.32,
            padding: extra.padding || 0,
            align,
            verticalAlign: extra.verticalAlign || 'top'
        }
    };
}

function makeShape(id, x, y, width, height, fill, opacity = 1, radius = 0, zIndex = 0, extra = {}) {
    const shapeType = extra.shapeType || (radius > 0 ? 'roundRect' : 'rect');
    const stroke = extra.stroke || fill;
    const strokeWidth = Number(extra.strokeWidth || 0);
    return {
        id,
        type: 'shape',
        shapeType,
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(1, Math.round(width)),
        height: Math.max(1, Math.round(height)),
        ...(extra.rotation ? { rotation: Number(extra.rotation) } : {}),
        zIndex,
        locked: true,
        style: {
            fill,
            stroke,
            strokeWidth,
            opacity,
            ...(shapeType === 'roundRect' && radius > 0 ? { radius } : {})
        }
    };
}

function makeLabel(id, text, x, y, width, color, size = 18, align = 'left', height = 0) {
    return {
        id,
        type: 'text',
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(1, Math.round(width)),
        height: height > 0 ? Math.round(height) : Math.round(size * 1.55),
        zIndex: 2,
        locked: true,
        content: { text },
        style: { fontFamily: 'Noto Sans SC', fontSize: size, fontWeight: 600, color, lineHeight: 1.15, padding: 0, align, verticalAlign: 'middle' }
    };
}

function styleOf(palette) {
    return palette?.layoutStyle || 'default';
}

function isDarkFill(hex) {
    return colors.contrast(hex || '#FFFFFF', '#FFFFFF') >= 4.5;
}

function mixHex(hexA, hexB, ratio) {
    const parseHexRgb = value => {
        const raw = String(value || '#000000').trim().replace(/^#/, '');
        const full = raw.length === 3 ? raw.split('').map(ch => ch + ch).join('') : raw.padEnd(6, '0').slice(0, 6);
        return [0, 2, 4].map(offset => Number.parseInt(full.slice(offset, offset + 2), 16) || 0);
    };
    const a = parseHexRgb(hexA);
    const b = parseHexRgb(hexB);
    const t = Math.max(0, Math.min(1, Number(ratio) || 0));
    return '#' + [0, 1, 2].map(i => Math.round(a[i] + (b[i] - a[i]) * t).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function buildHeader(palette, grid) {
    const { canvas, padX, contentTop, contentW } = grid;
    const { primary, secondary, accent, ink, rule, tint, onPrimary } = palette;
    const s = styleOf(palette);
    if (s === 'swiss') {
        return {
            title: makeSlot('title', padX, 54, contentW - 88, 96, 42, ink, 800, 'left'),
            decorations: [
                makeShape('hdr_swiss_top', 0, 0, canvas.width, 10, primary, 1, 0),
                makeShape('hdr_swiss_tag', canvas.width - padX - 64, 56, 64, 48, primary, 1, 0),
                makeLabel('hdr_swiss_mark', '◈', canvas.width - padX - 64, 56, 64, readableOn(primary, onPrimary || '#FFFFFF'), 22, 'center', 48),
                makeShape('hdr_swiss_rule', padX, contentTop - 18, contentW, 2, ink, 1, 0)
            ]
        };
    }
    if (s === 'journalism') {
        return {
            title: makeSlot('title', padX, 62, contentW, 96, 38, ink, 700, 'left'),
            decorations: [
                makeShape('hdr_jrnl_band', 0, 0, canvas.width, 14, primary, 1, 0),
                makeShape('hdr_jrnl_accent', padX, 42, 64, 5, accent, 1, 0),
                makeShape('hdr_jrnl_rule_1', padX, contentTop - 19, contentW, 2, primary, 1, 0),
                makeShape('hdr_jrnl_rule_2', padX, contentTop - 14, contentW, 1, accent, 1, 0)
            ]
        };
    }
    if (s === 'tech') {
        return {
            title: makeSlot('title', padX, 66, contentW - 140, 92, 38, ink, 700, 'left'),
            decorations: [
                makeShape('hdr_tech_top', 0, 0, Math.round(canvas.width * 0.42), 4, primary, 1, 0),
                makeShape('hdr_tech_top_r', Math.round(canvas.width * 0.42), 0, Math.round(canvas.width * 0.24), 4, accent, 1, 0),
                makeShape('hdr_tech_chip', canvas.width - padX - 116, 68, 116, 28, tint, 1, 14, 1, { stroke: primary, strokeWidth: 1 }),
                makeLabel('hdr_tech_chip_lbl', '技术专题', canvas.width - padX - 116, 68, 116, accentOn(tint, primary, ink), 13, 'center', 28),
                makeShape('hdr_tech_line', padX, contentTop - 18, contentW, 1, rule, 0.9)
            ]
        };
    }
    if (s === 'esg') {
        return {
            title: makeSlot('title', padX + 20, 58, contentW - 118, 96, 38, ink, 700, 'left'),
            decorations: [
                makeShape('hdr_esg_orb', canvas.width - 108, 22, 82, 82, tint, 0.85, 0, 0, { shapeType: 'ellipse' }),
                makeShape('hdr_esg_bar', padX, 66, 6, 40, primary, 1, 3, 1),
                makeShape('hdr_esg_cap', padX, 66, 6, 12, accent, 1, 3, 2),
                makeShape('hdr_esg_rule', padX, contentTop - 16, contentW, 1, rule, 0.9)
            ]
        };
    }
    if (s === 'magazine') {
        return {
            title: makeSlot('title', padX, 68, contentW, 96, 40, ink, 700, 'left'),
            decorations: [
                makeShape('hdr_mag_bar', padX, 46, 52, 4, primary, 1, 2),
                makeShape('hdr_mag_rule', padX, contentTop - 18, Math.round(contentW * 0.28), 2, accent, 1, 1),
                makeShape('hdr_mag_rule_rest', padX + Math.round(contentW * 0.28) + 8, contentTop - 17, Math.round(contentW * 0.72) - 8, 1, rule, 0.75)
            ]
        };
    }
    if (s === 'pitch') {
        return {
            title: makeSlot('title', padX + 16, 58, contentW - 140, 98, 40, ink, 800, 'left'),
            decorations: [
                makeShape('hdr_pitch_bar', 0, 0, 10, canvas.height, primary, 1, 0),
                makeShape('hdr_pitch_pill', padX + 16, 36, 48, 6, secondary, 1, 3),
                makeShape('hdr_pitch_pill2', padX + 70, 36, 18, 6, accent, 1, 3),
                makeShape('hdr_pitch_rule', padX + 16, contentTop - 16, contentW - 16, 1, rule, 0.8)
            ]
        };
    }
    if (s === 'consulting') {
        return {
            title: makeSlot('title', padX, 54, contentW, 96, 38, ink, 700, 'left'),
            decorations: [
                makeShape('hdr_con_top', 0, 0, canvas.width, 6, primary, 1, 0),
                makeShape('hdr_con_accent', 0, 0, Math.round(canvas.width * 0.18), 6, accent, 1, 0),
                makeShape('hdr_con_rule', padX, contentTop - 18, contentW, 2, primary, 1, 0),
                makeShape('hdr_con_sub', padX, contentTop - 14, Math.round(contentW * 0.22), 2, accent, 1, 0)
            ]
        };
    }
    return {
        title: makeSlot('title', padX + 18, 56, contentW - 18, 102, 40, ink, 700, 'left'),
        decorations: [
            makeShape('heading_eyebrow', padX, 64, 5, 48, primary, 1, 2),
            makeShape('heading_rule', padX, contentTop - 16, contentW, 1, rule, 0.9)
        ]
    };
}

function cardSurface(id, x, y, w, h, palette, color, radius, opts = {}) {
    const s = styleOf(palette);
    const { surfaceAlt, tint, rule, primary } = palette;
    const fill = opts.fill || (opts.tint ? tint : surfaceAlt);
    if (s === 'swiss') {
        return [
            makeShape(id, x, y, w, h, fill, 1, 0, 0, { stroke: palette.ink, strokeWidth: 1.5 }),
            makeShape(`${id}_accent`, x, y, w, 6, color, 1, 0, 1)
        ];
    }
    if (s === 'tech') {
        return [
            makeShape(id, x, y, w, h, fill, 1, radius, 0, { stroke: opts.highlight ? primary : rule, strokeWidth: opts.highlight ? 1.5 : 1 }),
            makeShape(`${id}_glow`, x + 16, y, Math.min(96, Math.round(w * 0.38)), 3, color, 1, 1, 1)
        ];
    }
    if (s === 'journalism') {
        return [
            makeShape(id, x, y, w, h, fill, 1, 2, 0, { stroke: rule, strokeWidth: 1 }),
            makeShape(`${id}_top`, x, y, w, 4, color, 1, 0, 1)
        ];
    }
    if (s === 'esg') {
        return [
            makeShape(id, x, y, w, h, fill, 1, Math.max(16, radius), 0, { stroke: rule, strokeWidth: 1 }),
            makeShape(`${id}_dot`, x + w - 26, y + 18, 10, 10, color, 1, 0, 1, { shapeType: 'ellipse' })
        ];
    }
    if (s === 'magazine') {
        return [
            makeShape(id, x, y, w, h, fill, 1, radius, 0, { stroke: rule, strokeWidth: 1 }),
            makeShape(`${id}_bar`, x + 22, y, 48, 3, color, 1, 1, 1)
        ];
    }
    if (s === 'pitch') {
        return [
            makeShape(id, x, y, w, h, fill, 1, radius, 0, { stroke: opts.highlight ? palette.accent : rule, strokeWidth: 1.5 }),
            makeShape(`${id}_top`, x, y, w, 6, color, 1, 3, 1)
        ];
    }
    if (s === 'consulting') {
        return [
            makeShape(id, x, y, w, h, fill, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
            makeShape(`${id}_side`, x, y, 5, h, color, 1, 0, 1)
        ];
    }
    return [
        makeShape(id, x, y, w, h, fill, 1, radius, 0, { stroke: rule, strokeWidth: 1 }),
        makeShape(`${id}_bar`, x, y, w, 5, color, 1, 2, 1)
    ];
}

function readableOn(bg, preferred) {
    return colors.readable(bg || '#FFFFFF', preferred || '#16202A');
}

function accentOn(bg, preferred, fallback) {
    if (colors.contrast(preferred, bg || '#FFFFFF') >= 4.5) return preferred;
    if (fallback && colors.contrast(fallback, bg || '#FFFFFF') >= 4.5) return fallback;
    return colors.readable(bg || '#FFFFFF', fallback || preferred || '#16202A');
}

module.exports = { canvasFor, createGrid, makeSlot, makeShape, makeLabel, readableOn, accentOn, isDarkFill, mixHex, styleOf, buildHeader, cardSurface };
