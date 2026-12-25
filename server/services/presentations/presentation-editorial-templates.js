'use strict';

const crypto = require('node:crypto');
const { canonicalJson } = require('../canonical-json');

const TYPES = ['cover', 'agenda', 'section', 'title-content', 'executive-summary', 'two-column', 'comparison', 'three-card', 'key-metrics', 'chart', 'table', 'timeline', 'process', 'roadmap', 'risk-actions', 'image-focus', 'quote', 'summary'];
const NAMES = ['封面', '编号议程', '章节过渡', '观点说明', '问题与安排', '双栏解读', '当前与目标', '三个重点', '关键指标', '图表与结论', '表格与说明', '时间线', '执行步骤', '阶段路线', '风险与措施', '图文解读', '重点引用', '总结与责任'];

function slot(role, x, y, width, height, size, color, weight = 400, align = 'left') {
    return { id: `slot_${role}`, role, kind: 'text', x, y, width, height, rotation: 0, required: role === 'title',
        constraints: { maxLines: role === 'title' ? 2 : 8, overflow: 'split' },
        style: { fontFamily: 'Noto Sans SC', fontSize: size, fontWeight: weight, color, lineHeight: 1.32, padding: 0, align, verticalAlign: 'top' } };
}
function shape(id, x, y, width, height, fill, opacity = 1, radius = 0, zIndex = 0, extra = {}) {
    const shapeType = extra.shapeType || (radius > 0 ? 'roundRect' : 'rect');
    const stroke = extra.stroke || fill;
    const strokeWidth = Number(extra.strokeWidth || 0);
    return {
        id, type: 'shape', shapeType, x, y, width, height, zIndex, locked: true,
        style: { fill, stroke, strokeWidth, opacity, ...(shapeType === 'roundRect' && radius > 0 ? { radius } : {}) }
    };
}
function label(id, text, x, y, width, color, size = 20, align = 'left', height = 0) {
    return { id, type: 'text', x, y, width, height: height > 0 ? height : Math.round(size * 1.6), zIndex: 2, locked: true, content: { text },
        style: { fontFamily: 'Noto Sans SC', fontSize: size, fontWeight: 500, color, lineHeight: 1.15, padding: 0, align, verticalAlign: 'middle' } };
}

const TEMPLATE_LABELS = {
    'executive-clean': {
        section: '议题章节', insight: '核心洞察', summary: '结论与下一步',
        execLeft: '核心结论', execRight: '支撑依据',
        compLeft: '当前状态', compRight: '目标方案',
        riskLeft: '主要风险', riskRight: '应对措施',
        colLeft: '观点一', colRight: '观点二'
    },
    'institutional-report': {
        section: '工作专题', insight: '说明与依据', summary: '落实与责任',
        execLeft: '现状与依据', execRight: '对应的处理安排',
        compLeft: '当前情况', compRight: '工作目标',
        riskLeft: '存在问题', riskRight: '整改措施',
        colLeft: '要点一', colRight: '要点二'
    },
    'learning-studio': {
        section: '课程模块', insight: '重点解析', summary: '回顾与练习',
        execLeft: '关键概念', execRight: '实践要点',
        compLeft: '常见误区', compRight: '推荐做法',
        riskLeft: '注意事项', riskRight: '处理方法',
        colLeft: '模块一', colRight: '模块二'
    }
};

function labelsFor(id) {
    return TEMPLATE_LABELS[id] || TEMPLATE_LABELS['executive-clean'];
}

function layoutDefinition(kind, palette) {
    const { ink, muted, primary, secondary, rule, paper, tint, accent } = palette;
    const surfaceAlt = palette.surfaceAlt || '#FFFFFF';
    const onPrimary = palette.onPrimary || '#FFFFFF';
    const heroInk = palette.heroInk || '#FAFBF6';
    const heroMuted = palette.heroMuted || '#DFEBE5';
    const heroRule = palette.heroRule || '#527267';
    const copy = labelsFor(palette.id);
    const formal = palette.id === 'institutional-report';
    const training = palette.id === 'learning-studio';
    const isDarkTheme = (() => {
        const hex = String(paper || '#FFFFFF').replace('#', '');
        const lum = (h) => parseInt(h, 16) / 255;
        if (hex.length !== 6) return false;
        return lum(hex.slice(0, 2)) * 0.2126 + lum(hex.slice(2, 4)) * 0.7152 + lum(hex.slice(4, 6)) * 0.0722 < 0.25;
    })();
    const title = formal
        ? slot('title', 102, 56, 1098, 112, 44, ink, 700)
        : training
            ? slot('title', 80, 68, 1110, 110, 44, ink, 700)
            : slot('title', 102, 60, 1098, 112, 44, ink, 700);
    const body = (role, x, y, width, height, size = 28, weight = 400, align = 'left') => slot(role, x, y, width, height, size, ink, weight, align);
    let slots = [title], decorations = [];
    const hero = kind === 'cover' || kind === 'section';
    const isLightSummary = kind === 'summary' && training;

    if (!hero && (kind !== 'summary' || isLightSummary)) {
        if (formal) {
            decorations.push(
                shape('top_header_band', 0, 0, 1280, 8, primary),
                shape('top_header_gold', 0, 8, 1280, 3, accent),
                shape('heading_seal', 80, 68, 8, 42, primary),
                shape('heading_seal_gold', 80, 110, 8, 10, accent),
                shape('heading_rule_primary', 80, 178, 1120, 3, primary),
                shape('heading_rule_accent', 80, 184, 1120, 1, accent)
            );
        } else if (training) {
            decorations.push(
                shape('top_pill_bar', 80, 36, 72, 6, primary, 1, 3),
                shape('top_pill_dot', 160, 36, 18, 6, accent, 1, 3),
                shape('top_corner_badge', 1120, 32, 80, 14, tint, 1, 7, 0, { stroke: rule, strokeWidth: 1 }),
                shape('top_corner_dot_1', 1140, 35, 8, 8, primary, 1, 0, 1, { shapeType: 'ellipse' }),
                shape('top_corner_dot_2', 1156, 35, 8, 8, accent, 1, 0, 1, { shapeType: 'ellipse' }),
                shape('top_corner_dot_3', 1172, 35, 8, 8, secondary, 0.7, 0, 1, { shapeType: 'ellipse' }),
                shape('heading_rule', 80, 186, 1120, 1, rule, 0.85)
            );
        } else {
            decorations.push(
                shape('top_header_line', 0, 0, 1280, 4, primary),
                shape('top_header_accent', 0, 0, 220, 4, accent),
                shape('top_eyebrow_bar', 80, 64, 6, 42, primary),
                shape('top_eyebrow_accent', 80, 106, 6, 12, accent),
                shape('heading_rule_accent', 80, 184, 160, 3, accent),
                shape('heading_rule', 240, 186, 960, 1, rule)
            );
        }
    }

    if (kind === 'cover') {
        if (formal) {
            slots = [
                slot('title', 110, 214, 1060, 210, 60, heroInk, 700, 'center'),
                slot('subtitle', 190, 454, 900, 110, 26, heroMuted, 400, 'center')
            ];
            decorations = [
                shape('cover_top_band', 0, 0, 1280, 16, primary),
                shape('cover_top_accent', 0, 16, 1280, 4, accent),
                shape('cover_outer_frame', 56, 56, 1168, 608, '#FFFFFF', 0, 0, 0, { stroke: heroRule, strokeWidth: 1 }),
                shape('cover_inner_frame', 68, 68, 1144, 584, '#FFFFFF', 0, 0, 0, { stroke: accent, strokeWidth: 1 }),
                shape('cover_badge_bg', 540, 134, 200, 34, primary, 1, 0, 1, { stroke: accent, strokeWidth: 1 }),
                label('cover_badge_lbl', '正式汇报 · 公报', 540, 134, 200, onPrimary, 16, 'center', 34),
                shape('cover_rule_l', 470, 426, 148, 2, accent),
                shape('cover_center_gem', 634, 421, 12, 12, accent, 1, 0, 1, { shapeType: 'ellipse' }),
                shape('cover_rule_r', 662, 426, 148, 2, accent),
                shape('cover_bottom_rule', 220, 588, 840, 1, heroRule),
                shape('cover_bottom_accent', 0, 700, 1280, 4, accent),
                shape('cover_bottom_band', 0, 704, 1280, 16, primary)
            ];
        } else if (training) {
            slots = [
                slot('title', 88, 206, 590, 280, 56, heroInk, 700),
                slot('subtitle', 756, 250, 428, 220, 24, heroMuted)
            ];
            decorations = [
                shape('cover_spine', 0, 0, 28, 720, accent),
                shape('cover_spine_inner', 28, 0, 6, 720, secondary, 0.7),
                shape('cover_chip', 88, 128, 196, 36, primary, 1, 18, 1, { stroke: accent, strokeWidth: 1 }),
                label('cover_chip_lbl', '培训课程 · 实操讲解', 88, 128, 196, onPrimary, 15, 'center', 36),
                shape('cover_rule', 88, 180, 88, 5, accent, 1, 3),
                shape('cover_orb_bg', 980, 42, 240, 240, secondary, 0.25, 0, 0, { shapeType: 'ellipse' }),
                shape('cover_orb_sm', 668, 520, 120, 120, accent, 0.16, 0, 0, { shapeType: 'ellipse' }),
                shape('cover_side_panel', 716, 140, 504, 440, '#FFFFFF', 0.09, 20, 1, { stroke: heroRule, strokeWidth: 1 }),
                shape('cover_side_bar', 756, 194, 58, 6, accent, 1, 3, 2),
                shape('cover_side_dot1', 756, 514, 12, 12, accent, 1, 0, 2, { shapeType: 'ellipse' }),
                shape('cover_side_dot2', 780, 514, 12, 12, '#FFFFFF', 0.4, 0, 2, { shapeType: 'ellipse' }),
                shape('cover_side_dot3', 804, 514, 12, 12, '#FFFFFF', 0.4, 0, 2, { shapeType: 'ellipse' }),
                shape('cover_side_line', 832, 519, 320, 2, heroRule, 0.8, 1, 2)
            ];
        } else {
            slots = [
                slot('title', 88, 210, 740, 210, 58, heroInk, 700),
                slot('subtitle', 88, 448, 720, 110, 25, heroMuted)
            ];
            decorations = [
                shape('cover_top_band', 0, 0, 1280, 8, accent),
                shape('cover_spine', 0, 0, 16, 720, primary),
                shape('cover_chip', 88, 130, 186, 32, primary, 1, 4, 1, { stroke: accent, strokeWidth: 1 }),
                label('cover_chip_lbl', '管理汇报 · 决策简报', 88, 130, 186, onPrimary, 14, 'center', 32),
                shape('cover_rule', 88, 180, 96, 4, accent),
                shape('cover_right_panel', 912, 0, 368, 720, '#FFFFFF', 0.055, 0, 0),
                shape('cover_right_seam', 912, 0, 2, 720, accent, 0.75, 0, 1),
                shape('cover_step_1', 964, 178, 252, 86, primary, 0.88, 4, 1, { stroke: heroRule, strokeWidth: 1 }),
                shape('cover_step_2', 964, 290, 200, 72, secondary, 0.72, 4, 1, { stroke: heroRule, strokeWidth: 1 }),
                shape('cover_step_3', 964, 388, 144, 58, accent, 0.92, 4, 1),
                shape('cover_grid_1', 964, 502, 252, 1, heroRule, 0.75),
                shape('cover_grid_2', 964, 532, 186, 1, heroRule, 0.55),
                shape('cover_grid_3', 964, 562, 124, 1, heroRule, 0.4),
                shape('cover_bottom_rule', 88, 616, 760, 1, heroRule)
            ];
        }
    } else if (kind === 'section') {
        if (formal) {
            slots = [
                slot('title', 110, 214, 1060, 170, 56, heroInk, 700, 'center'),
                slot('body', 190, 428, 900, 136, 28, heroMuted, 400, 'center')
            ];
            decorations = [
                shape('section_top_band', 0, 0, 1280, 14, primary),
                shape('section_top_accent', 0, 14, 1280, 4, accent),
                shape('section_frame', 64, 64, 1152, 592, '#FFFFFF', 0, 0, 0, { stroke: heroRule, strokeWidth: 1 }),
                shape('section_badge', 540, 110, 200, 38, primary, 1, 0, 1, { stroke: accent, strokeWidth: 1 }),
                label('section_label', copy.section, 540, 110, 200, onPrimary, 19, 'center', 38),
                shape('section_rule', 550, 170, 180, 3, accent),
                shape('section_bottom_rule', 240, 598, 800, 1, heroRule),
                shape('section_bottom_band', 0, 706, 1280, 14, primary)
            ];
        } else if (training) {
            slots = [
                slot('title', 124, 202, 820, 170, 56, heroInk, 700),
                slot('body', 124, 420, 780, 146, 28, heroMuted)
            ];
            decorations = [
                shape('section_spine', 84, 180, 8, 370, accent, 1, 4),
                shape('section_pill', 124, 102, 144, 34, primary, 1, 17, 1, { stroke: accent, strokeWidth: 1 }),
                label('section_label', copy.section, 124, 102, 144, onPrimary, 16, 'center', 34),
                shape('section_rule', 124, 154, 76, 5, accent, 1, 3),
                shape('section_orb', 970, 112, 220, 220, secondary, 0.25, 0, 0, { shapeType: 'ellipse' }),
                shape('section_side_card', 996, 176, 204, 368, '#FFFFFF', 0.08, 22, 1, { stroke: heroRule, strokeWidth: 1 }),
                shape('section_side_accent', 1028, 212, 56, 6, accent, 1, 3, 2),
                shape('section_side_line1', 1028, 250, 140, 8, '#FFFFFF', 0.14, 4, 2),
                shape('section_side_line2', 1028, 278, 104, 8, '#FFFFFF', 0.1, 4, 2),
                shape('section_side_dot', 1124, 468, 44, 44, accent, 0.85, 0, 2, { shapeType: 'ellipse' })
            ];
        } else {
            slots = [
                slot('title', 88, 198, 860, 170, 58, heroInk, 700),
                slot('body', 88, 418, 800, 146, 28, heroMuted)
            ];
            decorations = [
                shape('section_top_band', 0, 0, 1280, 6, accent),
                shape('section_spine', 0, 0, 14, 720, primary),
                shape('section_badge', 88, 88, 140, 32, primary, 1, 2, 1, { stroke: accent, strokeWidth: 1 }),
                label('section_label', copy.section, 88, 88, 140, onPrimary, 16, 'center', 32),
                shape('section_rule', 88, 148, 88, 4, accent),
                shape('section_right_box', 984, 148, 216, 424, '#FFFFFF', 0.05, 4, 0, { stroke: heroRule, strokeWidth: 1 }),
                shape('section_right_bar', 984, 148, 216, 6, accent, 0.9, 0, 1),
                shape('section_right_l1', 1016, 200, 152, 2, heroRule, 0.7),
                shape('section_right_l2', 1016, 224, 112, 2, heroRule, 0.5)
            ];
        }
    } else if (kind === 'agenda') {
        slots.push(...Array.from({ length: 8 }, (_, i) => body(`step${i + 1}`, 190, 220 + i * 48, 950, 44, 26, 500)));
    } else if (['executive-summary', 'risk-actions', 'comparison', 'two-column'].includes(kind)) {
        const left = kind === 'executive-summary' ? 'body' : 'left', right = kind === 'executive-summary' ? 'evidence' : 'right';
        const leftText = kind === 'comparison' ? copy.compLeft : kind === 'executive-summary' ? copy.execLeft : kind === 'risk-actions' ? copy.riskLeft : copy.colLeft;
        const rightText = kind === 'comparison' ? copy.compRight : kind === 'executive-summary' ? copy.execRight : kind === 'risk-actions' ? copy.riskRight : copy.colRight;
        if (formal) {
            slots.push(body(left, 104, 286, 488, 300, 24), body(right, 688, 286, 488, 300, 24));
            decorations.push(
                shape('table_head_left', 80, 214, 558, 48, primary),
                shape('table_head_right', 642, 214, 558, 48, secondary),
                shape('table_head_gold_l', 80, 262, 558, 3, accent, 1, 0, 1),
                shape('table_head_gold_r', 642, 262, 558, 3, accent, 1, 0, 1),
                label('left_label', leftText, 104, 214, 440, onPrimary, 20, 'left', 48),
                label('right_label', rightText, 666, 214, 440, onPrimary, 20, 'left', 48),
                shape('left_ground', 80, 266, 558, 336, surfaceAlt, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('right_ground', 642, 266, 558, 336, tint, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('pair_bridge', 639, 266, 2, 336, rule)
            );
        } else if (training) {
            slots.push(body(left, 108, 284, 484, 300, 24), body(right, 688, 284, 484, 300, 24));
            decorations.push(
                shape('left_ground', 80, 214, 540, 396, surfaceAlt, 1, 16, 0, { stroke: rule, strokeWidth: 1 }),
                shape('right_ground', 660, 214, 540, 396, tint, 1, 16, 0, { stroke: rule, strokeWidth: 1 }),
                shape('left_badge_bg', 108, 230, 176, 36, primary, 1, 18, 1),
                shape('right_badge_bg', 688, 230, 196, 36, secondary, 1, 18, 1),
                label('left_label', leftText, 108, 230, 176, onPrimary, 17, 'center', 36),
                label('right_label', rightText, 688, 230, 196, onPrimary, 17, 'center', 36)
            );
        } else {
            slots.push(body(left, 112, 282, 472, 300, 24), body(right, 706, 282, 454, 300, 24));
            decorations.push(
                shape('left_top_rule', 80, 214, 536, 4, primary),
                shape('right_top_rule', 664, 214, 536, 4, accent),
                shape('left_ground', 80, 266, 536, 332, tint, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('right_ground', 664, 266, 536, 332, surfaceAlt, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                label('left_label', leftText, 88, 228, 440, muted, 20),
                label('right_label', rightText, 672, 228, 440, primary, 20),
                shape('pair_bridge', 638, 266, 1, 332, rule)
            );
        }
    } else if (kind === 'chart' || kind === 'table' || kind === 'image-focus') {
        const role = kind === 'image-focus' ? 'image' : kind;
        if (formal) {
            slots.push(
                { id: `slot_${role}`, role, kind: role, x: 88, y: 204, width: 1104, height: 298, required: true },
                body('insight', 250, 528, 930, 96, 26)
            );
            decorations.push(
                shape('visual_stage_bg', 80, 198, 1120, 310, surfaceAlt, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('insight_band_bg', 80, 514, 1120, 122, tint, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('insight_band_top', 80, 514, 1120, 3, accent, 1, 0, 1),
                shape('insight_band_head', 80, 514, 150, 122, primary, 1, 0, 1),
                label('insight_label', copy.insight, 80, 514, 150, onPrimary, 19, 'center', 122)
            );
        } else if (training) {
            slots.push(
                { id: `slot_${role}`, role, kind: role, x: 468, y: 230, width: 716, height: 372, required: true },
                body('insight', 108, 288, 300, 300, 26)
            );
            decorations.push(
                shape('insight_card_bg', 80, 214, 352, 404, tint, 1, 16, 0, { stroke: rule, strokeWidth: 1 }),
                shape('insight_card_pill', 108, 232, 128, 36, primary, 1, 18, 1),
                label('insight_label', copy.insight, 108, 232, 128, onPrimary, 17, 'center', 36),
                shape('insight_card_foot', 108, 594, 72, 5, accent, 1, 3, 1),
                shape('visual_stage_bg', 452, 214, 748, 404, surfaceAlt, 1, 18, 0, { stroke: rule, strokeWidth: 1 })
            );
        } else {
            slots.push(
                { id: `slot_${role}`, role, kind: role, x: 88, y: 224, width: 724, height: 376, required: true },
                body('insight', 866, 288, 314, 294, 27)
            );
            decorations.push(
                shape('visual_stage_bg', 80, 214, 744, 396, surfaceAlt, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('insight_panel_bg', 842, 214, 358, 396, tint, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('insight_panel_top', 842, 214, 358, 5, primary, 1, 0, 1),
                shape('insight_panel_dot', 866, 240, 8, 8, accent, 1, 0, 1, { shapeType: 'ellipse' }),
                label('insight_label', copy.insight, 882, 232, 280, primary, 19)
            );
        }
    } else if (kind === 'process' || kind === 'timeline') {
        const stepY = training ? 314 : formal ? 304 : 330;
        const stepH = training ? 256 : formal ? 276 : 236;
        slots.push(...Array.from({ length: 4 }, (_, i) => body(`step${i + 1}`, 100 + i * 284, stepY, 236, stepH, 24)));
    } else if (kind === 'three-card' || kind === 'roadmap') {
        const cardY = training ? 302 : formal ? 288 : 308;
        const cardH = training ? 268 : formal ? 290 : 252;
        slots.push(...Array.from({ length: 3 }, (_, i) => body(`card${i + 1}`, 108 + i * 380, cardY, 300, cardH, 26)));
    } else if (kind === 'key-metrics') {
        const metricAlign = formal ? 'center' : 'left';
        const valY = training ? 272 : formal ? 286 : 264;
        const lblY = training ? 404 : formal ? 426 : 408;
        slots.push(...Array.from({ length: 3 }, (_, i) => [
            slot(`value${i + 1}`, 104 + i * 380, valY, 316, 110, 62, primary, 700, metricAlign),
            body(`label${i + 1}`, 104 + i * 380, lblY, 316, 140, 27, 400, metricAlign)
        ]).flat());
    } else if (kind === 'summary') {
        if (formal) {
            slots = [
                slot('title', 110, 74, 1060, 112, 46, heroInk, 700, 'center'),
                slot('summary', 124, 288, 980, 110, 28, heroInk, 500),
                slot('nextSteps', 124, 470, 980, 110, 28, heroInk, 500)
            ];
            decorations.push(
                shape('summary_top_band', 0, 0, 1280, 12, primary),
                shape('summary_top_accent', 0, 12, 1280, 4, accent),
                shape('summary_box_1', 96, 264, 1088, 152, '#FFFFFF', 0.06, 0, 0, { stroke: heroRule, strokeWidth: 1 }),
                shape('summary_box_2', 96, 446, 1088, 152, '#FFFFFF', 0.09, 0, 0, { stroke: accent, strokeWidth: 1 }),
                shape('summary_bar_1', 96, 264, 8, 152, accent, 1, 0, 1),
                shape('summary_bar_2', 96, 446, 8, 152, primary, 1, 0, 1),
                label('summary_num_1', '01', 1110, 280, 56, heroMuted, 22, 'right'),
                label('summary_num_2', '02', 1110, 462, 56, heroMuted, 22, 'right'),
                label('summary_label', copy.summary, 96, 218, 400, heroMuted, 20),
                shape('summary_bottom_band', 0, 708, 1280, 12, primary)
            );
        } else if (training) {
            slots = [
                slot('title', 80, 68, 1110, 110, 44, ink, 700),
                slot('summary', 116, 266, 1048, 124, 29, ink, 500),
                slot('nextSteps', 116, 482, 1000, 120, 29, onPrimary, 500)
            ];
            decorations.push(
                shape('summary_card_top', 80, 204, 1120, 204, surfaceAlt, 1, 16, 0, { stroke: rule, strokeWidth: 1 }),
                shape('summary_tag_top', 116, 220, 136, 34, tint, 1, 17, 1, { stroke: rule, strokeWidth: 1 }),
                label('summary_label', copy.summary, 116, 220, 136, primary, 16, 'center', 34),
                shape('summary_card_bottom', 80, 428, 1120, 196, primary, 1, 16, 0),
                shape('summary_bot_pill', 116, 442, 124, 30, '#FFFFFF', 0.16, 15, 1),
                label('summary_bot_lbl', '下一步行动', 116, 442, 124, onPrimary, 14, 'center', 30),
                shape('summary_bot_orb', 1102, 464, 68, 68, accent, 0.25, 0, 1, { shapeType: 'ellipse' })
            );
        } else {
            slots = [
                slot('title', 88, 84, 1104, 118, 46, heroInk, 700),
                slot('summary', 116, 308, 480, 272, 29, heroInk, 500),
                slot('nextSteps', 684, 308, 480, 272, 29, heroInk, 500)
            ];
            decorations.push(
                shape('summary_top_band', 0, 0, 1280, 8, accent),
                shape('summary_spine', 0, 0, 14, 720, primary),
                shape('summary_col_left', 88, 240, 536, 366, '#FFFFFF', 0.05, 0, 0, { stroke: heroRule, strokeWidth: 1 }),
                shape('summary_col_right', 656, 240, 536, 366, '#FFFFFF', 0.09, 0, 0, { stroke: heroRule, strokeWidth: 1 }),
                shape('summary_top_left', 88, 240, 536, 5, heroRule, 1, 0, 1),
                shape('summary_top_right', 656, 240, 536, 5, accent, 1, 0, 1),
                label('summary_left_lbl', '核心结论', 116, 260, 240, heroMuted, 19),
                label('summary_label', copy.summary, 684, 260, 320, heroMuted, 19)
            );
        }
    } else if (kind === 'quote') {
        if (formal) {
            slots = [
                body('quote', 150, 224, 980, 260, 42, 600, 'center'),
                slot('attribution', 190, 530, 900, 54, 23, muted, 400, 'center')
            ];
            decorations.push(
                shape('quote_frame', 100, 164, 1080, 448, surfaceAlt, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('quote_inner', 116, 180, 1048, 416, surfaceAlt, 0, 0, 0, { stroke: accent, strokeWidth: 1 }),
                shape('quote_top_rule', 100, 164, 1080, 5, primary, 1, 0, 1),
                shape('quote_bottom_rule', 100, 608, 1080, 3, accent, 1, 0, 1),
                shape('quote_gem', 634, 504, 12, 12, primary, 1, 0, 1, { shapeType: 'ellipse' })
            );
        } else if (training) {
            slots = [
                body('quote', 148, 236, 984, 256, 42, 600),
                slot('attribution', 148, 520, 984, 54, 23, muted)
            ];
            decorations.push(
                shape('quote_card', 96, 164, 1088, 444, tint, 1, 20, 0, { stroke: rule, strokeWidth: 1 }),
                shape('quote_badge', 148, 192, 64, 8, primary, 1, 4, 1),
                shape('quote_orb', 1084, 190, 64, 64, accent, 0.35, 0, 1, { shapeType: 'ellipse' })
            );
        } else {
            slots = [body('quote', 156, 224, 968, 268, 44, 600), slot('attribution', 156, 528, 968, 56, 23, muted)];
            decorations.push(
                shape('quote_bg', 96, 174, 1088, 428, isDarkTheme ? surfaceAlt : tint, isDarkTheme ? 1 : 0.65, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('quote_spine', 96, 174, 8, 428, primary, 1, 0, 1),
                shape('quote_accent_bar', 156, 198, 60, 4, accent, 1, 0, 1)
            );
        }
    } else {
        if (formal) {
            slots.push(body('body', 124, 244, 1032, 350, 30));
            decorations.push(
                shape('content_frame', 80, 212, 1120, 412, surfaceAlt, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                shape('content_frame_top', 80, 212, 1120, 4, primary, 1, 0, 1),
                shape('content_frame_gold', 80, 216, 1120, 2, accent, 1, 0, 1)
            );
        } else {
            slots.push(body('body', 134, 238, 1000, 356, 30));
        }
    }
    const defaultTransition = palette.defaultTransition || { type: 'fade', durationMs: 320, direction: '' };
    return {
        id: `design-${kind}`, legacyLayoutId: kind, name: NAMES[TYPES.indexOf(kind)], category: hero ? '封面与章节' : '内容',
        masterId: hero || (kind === 'summary' && !isLightSummary) ? 'editorial_dark' : 'editorial_light', placeholders: slots, slots: slots.map(item => item.role), decorations,
        defaultTransition, editorial: { kind, templateId: palette.id, paper, tint, surfaceAlt, rule, primary, secondary, onPrimary, accent, muted, ink }
    };
}

const LIGHT_EDITORIAL_PALETTES = [
    {
        id: 'executive-clean', name: '咨询式简报',
        primary: '#1E5B78', secondary: '#356E8A', onPrimary: '#FFFFFF', ink: '#172E3C', muted: '#4E6573',
        paper: '#F6F8FA', tint: '#E8EFF4', surfaceAlt: '#FFFFFF', rule: '#CFDCE4',
        accent: '#D99B43', hero: '#132B3A', heroInk: '#F7FAFC', heroMuted: '#C9DAE4', heroRule: '#385C72',
        chartPalette: ['#1E5B78', '#4B86A2', '#D99B43', '#5E8E7E', '#829AAB'],
        tags: ['经营复盘', '管理决策', '数据汇报'],
        defaultTransition: { type: 'fade', durationMs: 320, direction: '' },
        description: '结论与证据成组呈现，以清晰数据与结构支撑管理汇报'
    },
    {
        id: 'institutional-report', name: '政企正式',
        primary: '#163A6E', secondary: '#2B5B8C', onPrimary: '#FFFFFF', ink: '#172334', muted: '#4B5B70',
        paper: '#F7F9FC', tint: '#E9EFF7', surfaceAlt: '#FFFFFF', rule: '#CBD6E4',
        accent: '#C59B4F', hero: '#0E2342', heroInk: '#F7F9FC', heroMuted: '#CFD9E8', heroRule: '#3C5A82',
        chartPalette: ['#163A6E', '#2B5B8C', '#C59B4F', '#0F766E', '#64748B'],
        tags: ['工作汇报', '制度宣讲', '正式会议'],
        defaultTransition: { type: 'fade', durationMs: 350, direction: '' },
        description: '庄重大气的政务藏青蓝与礼制鎏金，适合正式会议、年度汇报与制度宣讲'
    },
    {
        id: 'learning-studio', name: '培训讲解',
        primary: '#1E5948', secondary: '#2B6D5B', onPrimary: '#FFFFFF', ink: '#173D32', muted: '#4A685D',
        paper: '#F4F6F1', tint: '#E6EEE7', surfaceAlt: '#FFFFFF', rule: '#CBD8CE',
        accent: '#C3CF83', hero: '#15382E', heroInk: '#F6FAF7', heroMuted: '#CFE3D9', heroRule: '#3F6A5B',
        chartPalette: ['#1E5948', '#3D826E', '#C3CF83', '#6E9A84', '#98AE92'],
        tags: ['培训课程', '流程讲解', '案例教学'],
        defaultTransition: { type: 'fade', durationMs: 300, direction: '' },
        description: '完整标题、编号议程与问题行动对照，适合课程、培训和工作说明'
    }
];

function buildEditorialMasters(palette, isDark = false) {
    const pattern = palette.id === 'executive-clean' ? 'subtle-grid'
        : palette.id === 'learning-studio' ? 'dot-matrix'
            : 'none';
    const heroPattern = palette.id === 'executive-clean' ? 'subtle-grid'
        : palette.id === 'learning-studio' ? 'corner-arcs'
            : 'none';
    return [
        {
            id: 'editorial_light',
            name: isDark ? '深色内容母版' : '浅色内容母版',
            background: { fill: palette.paper, pattern },
            decorations: [
                {
                    id: 'master_footer_title', type: 'text', x: 80, y: 668, width: 760, height: 24, zIndex: 2, locked: true,
                    content: { text: '{{presentationTitle}}' },
                    style: { fontFamily: 'Noto Sans SC', fontSize: 13, fontWeight: 400, color: palette.muted, lineHeight: 1.15, padding: 0, align: 'left', verticalAlign: 'middle' }
                },
                {
                    id: 'master_footer_page', type: 'text', x: 1080, y: 668, width: 120, height: 24, zIndex: 2, locked: true,
                    content: { text: '{{slideNumber}}' },
                    style: { fontFamily: 'Noto Sans SC', fontSize: 13, fontWeight: 500, color: palette.muted, lineHeight: 1.15, padding: 0, align: 'right', verticalAlign: 'middle' }
                }
            ]
        },
        {
            id: 'editorial_dark',
            name: '深色重点母版',
            background: { fill: palette.hero, pattern: heroPattern },
            decorations: []
        }
    ];
}

const SMART_LAYOUT_NAMES = Object.freeze({
    cover: '封面页',
    agenda: '编号议程',
    section: '章节过渡页',
    'title-content': '标题与正文',
    'executive-summary': '结论与证据',
    'two-column': '双栏图文',
    comparison: '方案对比',
    'risk-actions': '风险与措施',
    'three-card': '三栏卡片',
    'grid-cards': '多格卡片',
    'numbered-list': '编号清单',
    'icon-pillars': '核心支柱',
    'key-metrics': '关键指标',
    'kpi-chart-split': '指标与图表',
    chart: '数据图表页',
    table: '数据表格页',
    'image-focus': '大图重点页',
    'matrix-2x2': '四象限矩阵',
    'pyramid-layers': '金字塔层级',
    'funnel-cycle': '漏斗转化',
    timeline: '时间线',
    process: '执行步骤',
    roadmap: '阶段路线',
    quote: '引用重点页',
    summary: '总结行动页',
    'closing-cta': '收尾行动页'
});

const THEME_CATEGORY_TAGS = Object.freeze({
    business: '商务汇报',
    formal: '政企正式',
    education: '培训讲解',
    tech: '科技发布',
    editorial: '叙事设计',
    data: '数据洞察',
    sustainability: '可持续发展'
});

function buildThemePackTemplates() {
    const { listThemes, toLegacyEditorialPalette } = require('./themes');
    const { MVP_LAYOUT_TYPES, buildSmartLayout } = require('./smart-layouts');
    const existingIds = new Set(LIGHT_EDITORIAL_PALETTES.map(item => item.id));
    return listThemes().filter(item => !existingIds.has(item.id)).map(entry => {
        const p = toLegacyEditorialPalette(entry);
        const theme = {
            name: entry.name,
            fonts: { heading: entry.typography.headingFont, body: entry.typography.bodyFont },
            colors: { primary: p.primary, secondary: p.secondary, accent: p.accent, text: p.ink, background: p.surface },
            chartPalette: p.chartPalette
        };
        const masters = [
            { id: 'master_hero', name: '主题封面母版', background: { fill: p.heroBg, pattern: p.backgroundPattern }, decorations: [] },
            { id: 'master_content', name: '主题内容母版', background: { fill: p.surface, pattern: p.backgroundPattern }, decorations: [] }
        ];
        const layouts = MVP_LAYOUT_TYPES.map(kind => {
            const built = buildSmartLayout(kind, p, { aspectRatio: '16:9', coverVariant: p.coverVariant });
            const isHero = ['cover', 'section', 'summary', 'closing-cta'].includes(kind);
            return {
                id: `design-${kind}`,
                name: SMART_LAYOUT_NAMES[kind] || kind,
                category: isHero ? '封面' : ['chart', 'table', 'key-metrics'].includes(kind) ? '数据' : '内容',
                legacyLayoutId: kind,
                masterId: isHero ? 'master_hero' : 'master_content',
                slots: built.slots.map(s => s.role),
                placeholders: built.slots,
                decorations: built.decorations,
                defaultTransition: { type: 'fade', durationMs: 320, direction: '' }
            };
        });
        const categoryTag = THEME_CATEGORY_TAGS[entry.category] || '通用汇报';
        const value = {
            id: entry.id, name: entry.name, description: entry.description, version: 1, schemaVersion: '2.0',
            ownerType: 'system', status: 'published', aspectRatio: '16:9', tags: [categoryTag, '专业版式'],
            theme, masters, layouts
        };
        return { ...value, snapshotDigest: crypto.createHash('sha256').update(canonicalJson(value)).digest('hex') };
    });
}

const _baseListEditorialTemplates = () => LIGHT_EDITORIAL_PALETTES.map(palette => {
        const theme = {
            name: palette.name,
            fonts: { heading: 'Noto Sans SC', body: 'Noto Sans SC' },
            colors: { primary: palette.primary, secondary: palette.secondary, accent: palette.accent, text: palette.ink, background: palette.paper },
            chartPalette: palette.chartPalette
        };
        const masters = buildEditorialMasters(palette, false);
        const value = {
            id: palette.id, name: palette.name, description: palette.description, version: 3, schemaVersion: '2.0',
            ownerType: 'system', status: 'published', aspectRatio: '16:9', tags: palette.tags, theme, masters,
            layouts: TYPES.map(kind => layoutDefinition(kind, palette))
        };
        return { ...value, snapshotDigest: crypto.createHash('sha256').update(canonicalJson(value)).digest('hex') };
    });

function listEditorialTemplates() {
    return [..._baseListEditorialTemplates(), ...buildThemePackTemplates()];
}

const DARK_EDITORIAL_PALETTES = {
    'executive-clean': {
        primary: '#38BDF8', secondary: '#7DD3FC', onPrimary: '#0B1220', ink: '#F1F5F9', muted: '#94A3B8',
        paper: '#0B1220', tint: '#131F36', surfaceAlt: '#172540', rule: '#243B5E',
        accent: '#F5B84B', hero: '#070D18', heroInk: '#F8FAFC', heroMuted: '#CBD5E1', heroRule: '#294266',
        chartPalette: ['#38BDF8', '#F5B84B', '#34D399', '#A78BFA', '#7DD3FC'],
        defaultTransition: { type: 'fade', durationMs: 320, direction: '' }
    },
    'institutional-report': {
        primary: '#60A5FA', secondary: '#93C5FD', onPrimary: '#0B192C', ink: '#F1F5F9', muted: '#A8B8CE',
        paper: '#0D192B', tint: '#142640', surfaceAlt: '#193050', rule: '#2B456B',
        accent: '#D9B166', hero: '#08111F', heroInk: '#F8FAFC', heroMuted: '#CBD5E1', heroRule: '#2F4D78',
        chartPalette: ['#60A5FA', '#D9B166', '#93C5FD', '#34D399', '#94A3B8'],
        defaultTransition: { type: 'fade', durationMs: 350, direction: '' }
    },
    'learning-studio': {
        primary: '#34D399', secondary: '#6EE7B7', onPrimary: '#0C1A17', ink: '#ECFDF5', muted: '#9BB5AA',
        paper: '#0C1A17', tint: '#132924', surfaceAlt: '#19352E', rule: '#254C42',
        accent: '#C3CF83', hero: '#07110F', heroInk: '#F0FDF8', heroMuted: '#BCE0D2', heroRule: '#2E594D',
        chartPalette: ['#34D399', '#C3CF83', '#6EE7B7', '#60A5FA', '#A7F3D0'],
        defaultTransition: { type: 'fade', durationMs: 300, direction: '' }
    }
};

function adaptEditorialTemplateForTone(template, colorTone) {
    if (colorTone !== 'dark' || !template) return template;
    const definition = template.definition || template;
    if (!Array.isArray(definition?.layouts) || !definition.layouts.some(item => item.editorial)) return template;
    const seed = DARK_EDITORIAL_PALETTES[template.id] || DARK_EDITORIAL_PALETTES['executive-clean'];
    const palette = { id: template.id || 'executive-clean', name: definition.name || template.name || '深色演示', ...seed };
    const darkTheme = {
        ...(definition.theme || {}),
        fonts: definition.theme?.fonts || { heading: 'Noto Sans SC', body: 'Noto Sans SC' },
        colors: { primary: palette.primary, secondary: palette.secondary, accent: palette.accent, text: palette.ink, background: palette.paper },
        chartPalette: palette.chartPalette
    };
    const darkMasters = buildEditorialMasters(palette, true);
    const darkLayouts = TYPES.map(kind => layoutDefinition(kind, palette));
    const nextDefinition = { ...definition, theme: darkTheme, masters: darkMasters, layouts: darkLayouts };
    return template.definition ? { ...template, definition: nextDefinition } : nextDefinition;
}

module.exports = { listEditorialTemplates, adaptEditorialTemplateForTone, shape, label };
