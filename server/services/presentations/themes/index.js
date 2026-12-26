'use strict';

/**
 * 演示文稿统一设计令牌主题库（阶段 2：6 套精品主题，阶段 4 扩展至 10 套）。
 * 所有主题内置 WCAG 对比度守护：正文 >= 4.5:1，大标题 >= 3.0:1。
 */
const { ensureWcag, resolveThemePaletteForTone } = require('./tones');

const RAW_THEMES = [
    {
        id: 'executive-clean',
        name: '曜石决策',
        category: 'business',
        description: '曜石深海全页同底贯通搭配琥珀金阶梯与同色系微浮层卡，适合战略复盘、经营汇报与董事决策。',
        palette: {
            surface: '#07131D',
            surfaceAlt: '#0F2233',
            tint: '#163046',
            primary: '#52C1EE',
            secondary: '#7CD3F5',
            accent: '#EBB454',
            ink: '#F1F6FA',
            muted: '#B5C9D9',
            rule: '#254159',
            onPrimary: '#07131D',
            heroBg: '#07131D',
            heroInk: '#F8FAFC',
            heroMuted: '#C4D6E5',
            heroRule: '#31546D',
            chartPalette: ['#52C1EE', '#EBB454', '#5EEAD4', '#93C5FD', '#C4B5FD', '#FB923C']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.36, caption: 1.24 } },
        shape: { radius: { card: 8, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'editorial-split', backgroundPattern: 'subtle-grid' }
    },
    {
        id: 'institutional-report',
        name: '政务蓝金',
        category: 'formal',
        description: '皇家藏青全页同底贯通搭配鎏金双框与蓝金微浮层卡，庄重统一、零翻页反差，适合政务公报与正式评审。',
        palette: {
            surface: '#0E254A',
            surfaceAlt: '#163361',
            tint: '#1E4078',
            primary: '#68A8F8',
            secondary: '#93C2FA',
            accent: '#E0B966',
            ink: '#F3F6FB',
            muted: '#B8CBE4',
            rule: '#2E4F82',
            onPrimary: '#0E254A',
            heroBg: '#0E254A',
            heroInk: '#FAF7F0',
            heroMuted: '#D6DFEE',
            heroRule: '#4C6B98',
            chartPalette: ['#68A8F8', '#E0B966', '#93C2FA', '#5EEAD4', '#F4A261', '#CBD5E1']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.2, body: 1.38, caption: 1.24 } },
        shape: { radius: { card: 4, badge: 4, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'centered-monument', backgroundPattern: 'none' }
    },
    {
        id: 'learning-studio',
        name: '青屿研习',
        category: 'education',
        description: '青碧深林全页同底贯通搭配薄荷亮青与暖橙胶囊，温润耐看、视觉一致，适合课程培训、方法拆解与内部分享。',
        palette: {
            surface: '#0B3D35',
            surfaceAlt: '#124F45',
            tint: '#17574B',
            primary: '#67E8C3',
            secondary: '#7DD3FC',
            accent: '#F5A453',
            ink: '#F2FBF8',
            muted: '#C0DDD4',
            rule: '#266D60',
            onPrimary: '#0B3D35',
            heroBg: '#0B3D35',
            heroInk: '#F5FBF9',
            heroMuted: '#CEE6DE',
            heroRule: '#378274',
            chartPalette: ['#67E8C3', '#F5A453', '#7DD3FC', '#A7F3D0', '#FDE68A', '#CBD5E1']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.4, caption: 1.25 } },
        shape: { radius: { card: 16, badge: 8, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'card-showcase', backgroundPattern: 'corner-arcs' }
    },
    {
        id: 'consulting-slate',
        name: '石板智库',
        category: 'business',
        description: '建筑石板灰全页同底贯通搭配松石青与淡钢蓝纵轴，冷静锐利，适合商业分析、尽调报告与架构对比。',
        palette: {
            surface: '#0E1519',
            surfaceAlt: '#162128',
            tint: '#1F2E37',
            primary: '#4CC4BA',
            secondary: '#86B0C4',
            accent: '#E2AC54',
            ink: '#F1F5F8',
            muted: '#B5C5CE',
            rule: '#2D414D',
            onPrimary: '#0E1519',
            heroBg: '#0E1519',
            heroInk: '#F8FAFC',
            heroMuted: '#C5D3DB',
            heroRule: '#39505E',
            chartPalette: ['#4CC4BA', '#E2AC54', '#86B0C4', '#60A5FA', '#94A3B8', '#F472B6']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.16, body: 1.35, caption: 1.22 } },
        shape: { radius: { card: 0, badge: 0, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'split-panel', layoutStyle: 'consulting', backgroundPattern: 'subtle-grid' }
    },
    {
        id: 'dark-tech',
        name: '极夜科技',
        category: 'tech',
        description: '极夜蓝黑全页同底贯通搭配微亮浮卡与青绿双色光环，适合架构发布、AI 产品演示与技术大会。',
        palette: {
            surface: '#040812',
            surfaceAlt: '#0B1528',
            tint: '#12223E',
            primary: '#38BDF8',
            secondary: '#818CF8',
            accent: '#34D399',
            ink: '#F1F5F9',
            muted: '#B0C4DE',
            rule: '#22385E',
            onPrimary: '#040812',
            heroBg: '#040812',
            heroInk: '#F8FAFC',
            heroMuted: '#A4B8D1',
            heroRule: '#23426B',
            chartPalette: ['#38BDF8', '#34D399', '#818CF8', '#FBBF24', '#F472B6', '#94A3B8']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.36, caption: 1.24 } },
        shape: { radius: { card: 12, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'cyber-hud', layoutStyle: 'tech', backgroundPattern: 'aurora-glow' }
    },
    {
        id: 'swiss-editorial',
        name: '瑞士红黑',
        category: 'editorial',
        description: '经典国际主义暖石印刷纸贯穿封面与内页，搭配高饱和正红块与浓黑标尺，适合品牌发布与设计评审。',
        palette: {
            surface: '#EDE8DF',
            surfaceAlt: '#FFFFFF',
            tint: '#E1D9CC',
            primary: '#C81E1E',
            secondary: '#141417',
            accent: '#C46A04',
            ink: '#141417',
            muted: '#48484F',
            rule: '#C7BFB2',
            onPrimary: '#FFFFFF',
            heroBg: '#EDE8DF',
            heroInk: '#141417',
            heroMuted: '#48484F',
            heroRule: '#B6ADA0',
            chartPalette: ['#C81E1E', '#141417', '#C46A04', '#1D4ED8', '#0F766E', '#52525B']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.14, body: 1.34, caption: 1.22 } },
        shape: { radius: { card: 0, badge: 0, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'swiss-poster', layoutStyle: 'swiss', backgroundPattern: 'none' }
    },
    {
        id: 'data-journalism',
        name: '油青研报',
        category: 'data',
        description: '象牙新闻纸全篇贯通搭配深油青报头与珊瑚红强调线，克制权威，适合行业研报与数据发布。',
        palette: {
            surface: '#ECE7DC',
            surfaceAlt: '#FFFFFF',
            tint: '#DCE7E9',
            primary: '#0F4C5C',
            secondary: '#156A7E',
            accent: '#C84331',
            ink: '#142026',
            muted: '#43545E',
            rule: '#C7C0B2',
            onPrimary: '#FFFFFF',
            heroBg: '#ECE7DC',
            heroInk: '#142026',
            heroMuted: '#43545E',
            heroRule: '#B8B0A0',
            chartPalette: ['#0F4C5C', '#C84331', '#156A7E', '#B47B10', '#475569', '#0F766E']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.16, body: 1.35, caption: 1.22 } },
        shape: { radius: { card: 2, badge: 2, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'masthead-brief', layoutStyle: 'journalism', backgroundPattern: 'subtle-grid' }
    },
    {
        id: 'emerald-esg',
        name: '森翠永续',
        category: 'sustainability',
        description: '深松林绿全页同底贯通搭配玉翠柔卡与暖金弧光，温润大气，适合可持续发展、碳中和与社会责任汇报。',
        palette: {
            surface: '#072113',
            surfaceAlt: '#0E331F',
            tint: '#16452B',
            primary: '#62C78E',
            secondary: '#7CD1B2',
            accent: '#E6BD5C',
            ink: '#F2FAF5',
            muted: '#B8D6C3',
            rule: '#25593B',
            onPrimary: '#072113',
            heroBg: '#072113',
            heroInk: '#F4FAF6',
            heroMuted: '#C2DEC9',
            heroRule: '#2F6947',
            chartPalette: ['#62C78E', '#E6BD5C', '#67C6C0', '#93C5FD', '#A7F3D0', '#D6B185']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.38, caption: 1.24 } },
        shape: { radius: { card: 18, badge: 8, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'organic-frame', layoutStyle: 'esg', backgroundPattern: 'corner-arcs' }
    },
    {
        id: 'warm-narrative',
        name: '陶金叙事',
        category: 'editorial',
        description: '深烘焙棕全页同底贯通搭配香槟陶金与琥珀画框，温厚雅致，适合品牌故事、客户案例与文化建设。',
        palette: {
            surface: '#1E0C06',
            surfaceAlt: '#2E160D',
            tint: '#3D1F14',
            primary: '#E6A866',
            secondary: '#F0C896',
            accent: '#6BC2B7',
            ink: '#FDF6EE',
            muted: '#DFC4B0',
            rule: '#5B3324',
            onPrimary: '#1E0C06',
            heroBg: '#1E0C06',
            heroInk: '#FFF9F2',
            heroMuted: '#E6CCB9',
            heroRule: '#754430',
            chartPalette: ['#E6A866', '#6BC2B7', '#E08358', '#C4B5FD', '#F2D29B', '#94A3B8']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.4, caption: 1.24 } },
        shape: { radius: { card: 12, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'magazine-arch', layoutStyle: 'magazine', backgroundPattern: 'diagonal-lines' }
    },
    {
        id: 'cobalt-pitch',
        name: '星蓝路演',
        category: 'business',
        description: '皇家夜蓝全页同底贯通搭配电光钴蓝与曜金光环，适合融资路演、新品发布与商业提案。',
        palette: {
            surface: '#050C21',
            surfaceAlt: '#0D1B42',
            tint: '#15285C',
            primary: '#4F8BFF',
            secondary: '#7C73FF',
            accent: '#F59E0B',
            ink: '#F8FAFC',
            muted: '#BCCCEB',
            rule: '#263F80',
            onPrimary: '#050C21',
            heroBg: '#050C21',
            heroInk: '#FFFFFF',
            heroMuted: '#C7D6F8',
            heroRule: '#2E4A8F',
            chartPalette: ['#60A5FA', '#F59E0B', '#34D399', '#A78BFA', '#38BDF8', '#FB7185']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.16, body: 1.35, caption: 1.22 } },
        shape: { radius: { card: 14, badge: 8, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'pitch-diagonal', layoutStyle: 'pitch', backgroundPattern: 'dot-matrix' }
    }
];

const THEMES = RAW_THEMES.map(theme => ({
    ...theme,
    palette: ensureWcag(theme.palette)
}));

const THEME_BY_ID = new Map(THEMES.map(theme => [theme.id, theme]));

function getTheme(id) {
    return THEME_BY_ID.get(String(id || '')) || null;
}

function listThemes() {
    return THEMES.slice();
}

function toLegacyEditorialPalette(theme) {
    const p = theme.palette;
    return {
        id: theme.id,
        name: theme.name,
        surface: p.surface,
        surfaceAlt: p.surfaceAlt,
        paper: p.surface,
        tint: p.tint,
        primary: p.primary,
        secondary: p.secondary,
        accent: p.accent,
        ink: p.ink,
        muted: p.muted,
        rule: p.rule,
        onPrimary: p.onPrimary,
        heroBg: p.heroBg,
        heroInk: p.heroInk,
        heroMuted: p.heroMuted,
        heroRule: p.heroRule,
        chartPalette: p.chartPalette,
        backgroundPattern: theme.shape?.backgroundPattern || 'none',
        coverVariant: theme.shape?.coverVariant || 'editorial-split',
        layoutStyle: theme.shape?.layoutStyle || 'default',
        radius: theme.shape?.radius || { card: 8, badge: 4, pill: 999 }
    };
}

module.exports = { THEMES, getTheme, listThemes, toLegacyEditorialPalette, resolveThemePaletteForTone };
