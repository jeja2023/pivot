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
function shape(id, x, y, width, height, fill, opacity = 1, radius = 0, zIndex = 0) {
    return { id, type: 'shape', shapeType: radius > 0 ? 'roundRect' : 'rect', x, y, width, height, zIndex, locked: true,
        style: { fill, stroke: fill, strokeWidth: 0, opacity, ...(radius > 0 ? { radius } : {}) } };
}
function label(id, text, x, y, width, color, size = 20, align = 'left') {
    return { id, type: 'text', x, y, width, height: Math.round(size * 1.7), zIndex: 2, locked: true, content: { text },
        style: { fontFamily: 'Noto Sans SC', fontSize: size, fontWeight: 500, color, lineHeight: 1.15, padding: 0, align } };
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
    const title = formal
        ? slot('title', 80, 58, 1120, 112, 44, ink, 700)
        : training
            ? slot('title', 80, 68, 1110, 110, 44, ink, 700)
            : slot('title', 96, 62, 1104, 112, 44, ink, 700);
    const body = (role, x, y, width, height, size = 28, weight = 400, align = 'left') => slot(role, x, y, width, height, size, ink, weight, align);
    let slots = [title], decorations = [];
    const hero = kind === 'cover' || kind === 'section';
    const isLightSummary = kind === 'summary' && training;

    if (!hero && (kind !== 'summary' || isLightSummary)) {
        if (formal) {
            decorations.push(
                shape('top_header_band', 0, 0, 1280, 8, primary),
                shape('heading_rule_primary', 80, 178, 1120, 3, primary),
                shape('heading_rule_accent', 80, 184, 1120, 1, accent)
            );
        } else if (training) {
            decorations.push(
                shape('top_pill_bar', 80, 36, 72, 6, primary, 1, 3),
                shape('top_pill_dot', 160, 36, 18, 6, accent, 1, 3),
                shape('top_corner_badge', 1120, 34, 80, 10, tint, 1, 5)
            );
        } else {
            decorations.push(
                shape('top_eyebrow_bar', 80, 64, 5, 52, primary),
                shape('heading_rule', 80, 186, 1120, 1, rule)
            );
        }
    }

    if (kind === 'cover') {
        if (formal) {
            slots = [
                slot('title', 110, 184, 1060, 220, 60, heroInk, 700, 'center'),
                slot('subtitle', 190, 446, 900, 124, 27, heroMuted, 400, 'center')
            ];
            decorations = [
                shape('cover_top_band', 0, 0, 1280, 14, primary),
                shape('cover_top_accent', 0, 14, 1280, 4, accent),
                shape('cover_rule_top', 540, 142, 200, 3, accent),
                shape('cover_bottom_rule', 160, 610, 960, 1, heroRule),
                shape('cover_bottom_band', 0, 706, 1280, 14, primary)
            ];
        } else if (training) {
            slots = [
                slot('title', 88, 176, 590, 310, 56, heroInk, 700),
                slot('subtitle', 768, 224, 396, 300, 27, heroMuted)
            ];
            decorations = [
                shape('cover_spine', 0, 0, 28, 720, accent),
                shape('cover_rule', 88, 120, 96, 6, accent, 1, 3),
                shape('cover_side_panel', 732, 140, 468, 440, '#FFFFFF', 0.08, 18),
                shape('cover_side_bar', 768, 184, 56, 5, accent, 1, 3)
            ];
        } else {
            slots = [
                slot('title', 88, 186, 1040, 220, 60, heroInk, 700),
                slot('subtitle', 88, 444, 940, 124, 27, heroMuted)
            ];
            decorations = [
                shape('cover_top_band', 0, 0, 1280, 8, accent),
                shape('cover_spine', 0, 0, 16, 720, primary),
                shape('cover_rule', 88, 128, 88, 4, accent),
                shape('cover_inset', 1120, 0, 160, 720, '#FFFFFF', 0.035),
                shape('cover_bottom_rule', 88, 616, 1104, 1, heroRule)
            ];
        }
    } else if (kind === 'section') {
        if (formal) {
            slots = [
                slot('title', 110, 210, 1060, 174, 58, heroInk, 700, 'center'),
                slot('body', 190, 428, 900, 140, 29, heroMuted, 400, 'center')
            ];
            decorations = [
                shape('section_top_band', 0, 0, 1280, 12, primary),
                shape('section_top_accent', 0, 12, 1280, 3, accent),
                label('section_label', copy.section, 490, 96, 300, heroMuted, 20, 'center'),
                shape('section_rule', 550, 156, 180, 3, accent),
                shape('section_bottom_rule', 240, 604, 800, 1, heroRule)
            ];
        } else if (training) {
            slots = [
                slot('title', 124, 198, 980, 174, 58, heroInk, 700),
                slot('body', 124, 420, 880, 146, 29, heroMuted)
            ];
            decorations = [
                shape('section_spine', 84, 180, 8, 370, accent, 1, 4),
                shape('section_side_card', 1080, 96, 200, 528, '#FFFFFF', 0.06, 24),
                label('section_label', copy.section, 124, 106, 240, heroMuted, 20),
                shape('section_rule', 124, 152, 72, 5, accent, 1, 3)
            ];
        } else {
            slots = [
                slot('title', 88, 190, 1095, 174, 60, heroInk, 700),
                slot('body', 92, 418, 940, 146, 30, heroMuted)
            ];
            decorations = [
                shape('section_rule', 88, 144, 80, 4, accent),
                label('section_label', copy.section, 88, 80, 180, heroMuted, 20)
            ];
        }
    } else if (kind === 'agenda') {
        slots.push(...Array.from({ length: 8 }, (_, i) => body(`step${i + 1}`, 190, 220 + i * 48, 950, 44, 26, 500)));
    } else if (['executive-summary', 'risk-actions', 'comparison', 'two-column'].includes(kind)) {
        const left = kind === 'executive-summary' ? 'body' : 'left', right = kind === 'executive-summary' ? 'evidence' : 'right';
        const leftText = kind === 'comparison' ? copy.compLeft : kind === 'executive-summary' ? copy.execLeft : kind === 'risk-actions' ? copy.riskLeft : copy.colLeft;
        const rightText = kind === 'comparison' ? copy.compRight : kind === 'executive-summary' ? copy.execRight : kind === 'risk-actions' ? copy.riskRight : copy.colRight;
        if (formal) {
            slots.push(body(left, 104, 286, 488, 300, 28), body(right, 688, 286, 488, 300, 28));
            decorations.push(
                shape('table_head_left', 80, 214, 558, 48, primary),
                shape('table_head_right', 642, 214, 558, 48, secondary),
                label('left_label', leftText, 104, 223, 440, onPrimary, 20),
                label('right_label', rightText, 666, 223, 440, onPrimary, 20),
                shape('left_ground', 80, 266, 558, 336, surfaceAlt),
                shape('right_ground', 642, 266, 558, 336, tint),
                shape('pair_bridge', 639, 266, 2, 336, rule)
            );
        } else if (training) {
            slots.push(body(left, 108, 284, 484, 300, 28), body(right, 688, 284, 484, 300, 28));
            decorations.push(
                shape('left_ground', 80, 214, 540, 396, surfaceAlt, 1, 16, 0),
                shape('right_ground', 660, 214, 540, 396, tint, 1, 16, 0),
                shape('left_badge_bg', 108, 230, 176, 36, primary, 1, 18, 1),
                shape('right_badge_bg', 688, 230, 196, 36, secondary, 1, 18, 1),
                label('left_label', leftText, 120, 234, 152, onPrimary, 17, 'center'),
                label('right_label', rightText, 700, 234, 172, onPrimary, 17, 'center')
            );
        } else {
            slots.push(body(left, 112, 282, 472, 300, 28), body(right, 706, 282, 454, 300, 28));
            decorations.push(
                shape('left_top_rule', 80, 214, 536, 3, primary),
                shape('right_top_rule', 664, 214, 536, 3, accent),
                shape('left_ground', 80, 266, 536, 332, tint),
                shape('right_ground', 664, 266, 536, 332, surfaceAlt),
                label('left_label', leftText, 88, 228, 440, muted, 20),
                label('right_label', rightText, 672, 228, 440, primary, 20),
                shape('pair_bridge', 638, 266, 1, 332, rule)
            );
        }
    } else if (kind === 'chart' || kind === 'table' || kind === 'image-focus') {
        const role = kind === 'image-focus' ? 'image' : kind;
        if (formal) {
            // 政企正式：通栏上图 + 下方结论摘要栏
            slots.push(
                { id: `slot_${role}`, role, kind: role, x: 88, y: 204, width: 1104, height: 298, required: true },
                body('insight', 250, 528, 930, 96, 26)
            );
            decorations.push(
                shape('insight_band_bg', 80, 514, 1120, 122, tint, 1, 0, 0),
                shape('insight_band_head', 80, 514, 150, 122, primary, 1, 0, 1),
                label('insight_label', copy.insight, 92, 558, 126, onPrimary, 19, 'center')
            );
        } else if (training) {
            // 培训讲解：左导读圆角卡片 + 右侧大舞台展示
            slots.push(
                { id: `slot_${role}`, role, kind: role, x: 468, y: 230, width: 716, height: 372, required: true },
                body('insight', 108, 288, 300, 300, 26)
            );
            decorations.push(
                shape('insight_card_bg', 80, 214, 352, 404, tint, 1, 16, 0),
                shape('insight_card_pill', 108, 232, 128, 36, primary, 1, 18, 1),
                label('insight_label', copy.insight, 116, 236, 112, onPrimary, 17, 'center'),
                shape('visual_stage_bg', 452, 214, 748, 404, surfaceAlt, 1, 16, 0)
            );
        } else {
            // 咨询式简报：左图 + 右侧浅底结论栏
            slots.push(
                { id: `slot_${role}`, role, kind: role, x: 88, y: 224, width: 724, height: 376, required: true },
                body('insight', 866, 282, 314, 300, 27)
            );
            decorations.push(
                shape('insight_panel_bg', 842, 214, 358, 396, tint),
                shape('insight_panel_top', 842, 214, 358, 4, primary),
                label('insight_label', copy.insight, 866, 234, 300, primary, 20)
            );
        }
    } else if (kind === 'process' || kind === 'timeline') {
        const stepY = training ? 314 : formal ? 304 : 330;
        const stepH = training ? 256 : formal ? 276 : 236;
        slots.push(...Array.from({ length: 4 }, (_, i) => body(`step${i + 1}`, 100 + i * 284, stepY, 236, stepH, 28)));
    } else if (kind === 'three-card' || kind === 'roadmap') {
        const cardY = training ? 302 : formal ? 288 : 308;
        const cardH = training ? 268 : formal ? 290 : 252;
        slots.push(...Array.from({ length: 3 }, (_, i) => body(`card${i + 1}`, 108 + i * 380, cardY, 300, cardH, 28)));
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
                slot('title', 110, 78, 1060, 116, 46, heroInk, 700, 'center'),
                slot('summary', 124, 286, 1032, 114, 31, heroInk, 500),
                slot('nextSteps', 124, 468, 1032, 114, 31, heroInk, 500)
            ];
            decorations.push(
                shape('summary_top_band', 0, 0, 1280, 12, primary),
                shape('summary_top_accent', 0, 12, 1280, 3, accent),
                shape('summary_box_1', 96, 264, 1088, 152, '#FFFFFF', 0.06),
                shape('summary_box_2', 96, 446, 1088, 152, '#FFFFFF', 0.09),
                shape('summary_bar_1', 96, 264, 6, 152, accent),
                shape('summary_bar_2', 96, 446, 6, 152, primary),
                label('summary_label', copy.summary, 96, 218, 400, heroMuted, 20)
            );
        } else if (training) {
            // 培训讲解：浅底双圆角大卡（上：浅色回顾卡；下：深森绿实底行动卡）
            slots = [
                slot('title', 80, 68, 1110, 110, 44, ink, 700),
                slot('summary', 116, 256, 1048, 134, 30, ink, 500),
                slot('nextSteps', 116, 466, 1048, 134, 30, onPrimary, 500)
            ];
            decorations.push(
                shape('summary_card_top', 80, 204, 1120, 204, surfaceAlt, 1, 16, 0),
                shape('summary_tag_top', 116, 216, 132, 34, tint, 1, 17, 1),
                label('summary_label', copy.summary, 126, 220, 112, primary, 16, 'center'),
                shape('summary_card_bottom', 80, 428, 1120, 196, primary, 1, 16, 0)
            );
        } else {
            // 咨询式简报：深色底左右双栏（左：核心结论；右：下一步行动）
            slots = [
                slot('title', 88, 84, 1104, 118, 46, heroInk, 700),
                slot('summary', 112, 302, 488, 280, 30, heroInk, 500),
                slot('nextSteps', 684, 302, 488, 280, 30, heroInk, 500)
            ];
            decorations.push(
                shape('summary_top_band', 0, 0, 1280, 8, accent),
                shape('summary_col_left', 88, 240, 536, 366, '#FFFFFF', 0.05),
                shape('summary_col_right', 656, 240, 536, 366, '#FFFFFF', 0.09),
                shape('summary_top_left', 88, 240, 536, 4, heroRule),
                shape('summary_top_right', 656, 240, 536, 4, accent),
                label('summary_label', copy.summary, 684, 256, 320, heroMuted, 19)
            );
        }
    } else if (kind === 'quote') {
        if (formal) {
            slots = [
                body('quote', 150, 214, 980, 280, 44, 600, 'center'),
                slot('attribution', 190, 530, 900, 60, 24, muted, 400, 'center')
            ];
            decorations.push(
                shape('quote_frame', 100, 164, 1080, 448, surfaceAlt),
                shape('quote_top_rule', 100, 164, 1080, 4, primary),
                shape('quote_bottom_rule', 100, 608, 1080, 2, accent)
            );
        } else if (training) {
            slots = [
                body('quote', 148, 224, 984, 268, 44, 600),
                slot('attribution', 148, 520, 984, 60, 24, muted)
            ];
            decorations.push(
                shape('quote_card', 96, 164, 1088, 444, tint, 1, 20),
                shape('quote_badge', 148, 184, 52, 8, primary, 1, 4)
            );
        } else {
            slots = [body('quote', 142, 208, 1000, 290, 46, 600), slot('attribution', 150, 536, 980, 64, 24, muted)];
            decorations.push(shape('quote_spine', 86, 224, 5, 286, primary));
        }
    } else {
        if (formal) {
            slots.push(body('body', 124, 244, 1032, 350, 30));
            decorations.push(
                shape('content_frame', 80, 212, 1120, 412, surfaceAlt),
                shape('content_frame_top', 80, 212, 1120, 3, primary)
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
        primary: '#944332', secondary: '#6E563F', onPrimary: '#FFFFFF', ink: '#2D3028', muted: '#5D5A4E',
        paper: '#FAF8F3', tint: '#F1ECE1', surfaceAlt: '#FFFFFF', rule: '#D9D1C2',
        accent: '#C9A56B', hero: '#322E27', heroInk: '#FAF8F3', heroMuted: '#DFD7C8', heroRule: '#695F50',
        chartPalette: ['#944332', '#B57B45', '#556B57', '#7A6B5C', '#C9A56B'],
        tags: ['工作汇报', '制度宣讲', '正式会议'],
        defaultTransition: { type: 'fade', durationMs: 350, direction: '' },
        description: '稳重标题、紧凑分组与责任安排，适合正式会议和制度宣讲'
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
    return [
        {
            id: 'editorial_light',
            name: isDark ? '深色内容母版' : '浅色内容母版',
            background: { fill: palette.paper },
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
            background: { fill: palette.hero },
            decorations: []
        }
    ];
}

function listEditorialTemplates() {
    return LIGHT_EDITORIAL_PALETTES.map(palette => {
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
        primary: '#F5B84B', secondary: '#E59866', onPrimary: '#12151C', ink: '#F8FAFC', muted: '#B8C4D4',
        paper: '#12151C', tint: '#1C202B', surfaceAlt: '#242938', rule: '#363D4F',
        accent: '#F59E0B', hero: '#0B0D12', heroInk: '#FAF8F3', heroMuted: '#D6D1C4', heroRule: '#4C463B',
        chartPalette: ['#F5B84B', '#E59866', '#6EE7B7', '#CBD5E1', '#F59E0B'],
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
