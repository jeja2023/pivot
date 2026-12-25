'use strict';

/**
 * 演示文稿统一设计令牌主题库（阶段 2：6 套精品主题，阶段 4 扩展至 10 套）。
 * 所有主题内置 WCAG 对比度守护：正文 >= 4.5:1，大标题 >= 3.0:1。
 */
const colors = require('../../../../client/chat/presentation-colors');

function ensureWcag(palette) {
    const surface = palette.surface || '#FFFFFF';
    const primary = palette.primary || '#0F3D5E';
    const heroBg = palette.heroBg || '#0B253A';
    return {
        ...palette,
        ink: colors.readable(surface, palette.ink || '#16202A'),
        muted: colors.contrast(palette.muted || '#52606D', surface) >= 4.5 ? palette.muted : colors.readable(surface, '#475569'),
        onPrimary: colors.readable(primary, palette.onPrimary || '#FFFFFF'),
        heroInk: colors.contrast(palette.heroInk || '#F8FAFC', heroBg) >= 4.5 ? (palette.heroInk || '#F8FAFC') : colors.readable(heroBg, '#FFFFFF'),
        heroMuted: colors.contrast(palette.heroMuted || '#CBD5E1', heroBg) >= 3.5 ? (palette.heroMuted || '#CBD5E1') : colors.readable(heroBg, '#E2E8F0')
    };
}

const RAW_THEMES = [
    {
        id: 'executive-clean',
        name: '曜石决策',
        category: 'business',
        description: '冷雾蓝灰底板搭配曜石深海封面与琥珀金阶梯，适合战略复盘、经营汇报与董事决策。',
        palette: {
            surface: '#EAF0F6',
            surfaceAlt: '#FFFFFF',
            tint: '#DCE7F0',
            primary: '#134866',
            secondary: '#2A698A',
            accent: '#D99B43',
            ink: '#122634',
            muted: '#445B6C',
            rule: '#C2D2E0',
            onPrimary: '#FFFFFF',
            heroBg: '#0D1F2D',
            heroInk: '#F8FAFC',
            heroMuted: '#C9DAE6',
            heroRule: '#31546D',
            chartPalette: ['#134866', '#2A698A', '#D99B43', '#0F766E', '#5E7A8C', '#C2410C']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.36, caption: 1.24 } },
        shape: { radius: { card: 8, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'editorial-split', backgroundPattern: 'subtle-grid' }
    },
    {
        id: 'institutional-report',
        name: '政务蓝金',
        category: 'formal',
        description: '典藏暖宣底色搭配礼制藏青蓝与鎏金双框，适合政务公报、年度总结与正式评审。',
        palette: {
            surface: '#F3EEE4',
            surfaceAlt: '#FFFFFF',
            tint: '#E8DFCF',
            primary: '#14366B',
            secondary: '#28548A',
            accent: '#C59B4F',
            ink: '#162233',
            muted: '#4A586B',
            rule: '#D1C6B4',
            onPrimary: '#FFFFFF',
            heroBg: '#0B1E3D',
            heroInk: '#FAF7F0',
            heroMuted: '#D3DCEB',
            heroRule: '#3B5884',
            chartPalette: ['#14366B', '#C59B4F', '#28548A', '#8B2635', '#0F766E', '#5C6F82']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.2, body: 1.38, caption: 1.24 } },
        shape: { radius: { card: 4, badge: 4, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'centered-monument', backgroundPattern: 'none' }
    },
    {
        id: 'learning-studio',
        name: '青屿研习',
        category: 'education',
        description: '清润鼠尾草绿底板搭配深墨绿封面与暖橙胶囊，适合课程培训、方法拆解与内部分享。',
        palette: {
            surface: '#E5F0EC',
            surfaceAlt: '#FFFFFF',
            tint: '#D4E6DF',
            primary: '#0E6354',
            secondary: '#2459C7',
            accent: '#D96B27',
            ink: '#132E28',
            muted: '#3D5B54',
            rule: '#B9D2C8',
            onPrimary: '#FFFFFF',
            heroBg: '#0C3830',
            heroInk: '#F5FBF9',
            heroMuted: '#CBE3DB',
            heroRule: '#2D7366',
            chartPalette: ['#0E6354', '#D96B27', '#2459C7', '#0D9488', '#7C3AED', '#475569']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.4, caption: 1.25 } },
        shape: { radius: { card: 16, badge: 8, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'card-showcase', backgroundPattern: 'dot-matrix' }
    },
    {
        id: 'consulting-slate',
        name: '石板智库',
        category: 'business',
        description: '建筑石板灰底板搭配全深炭黑双阶封面与松石纵轴，适合商业分析、尽调报告与架构对比。',
        palette: {
            surface: '#E3E9EC',
            surfaceAlt: '#FFFFFF',
            tint: '#D4E2E4',
            primary: '#222E35',
            secondary: '#415661',
            accent: '#0F766E',
            ink: '#111827',
            muted: '#42515E',
            rule: '#BECAD0',
            onPrimary: '#FFFFFF',
            heroBg: '#131B20',
            heroInk: '#F8FAFC',
            heroMuted: '#CBD5E1',
            heroRule: '#3B4D57',
            chartPalette: ['#222E35', '#0F766E', '#415661', '#D97706', '#0369A1', '#64748B']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.16, body: 1.35, caption: 1.22 } },
        shape: { radius: { card: 0, badge: 0, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'split-panel', layoutStyle: 'consulting', backgroundPattern: 'subtle-grid' }
    },
    {
        id: 'dark-tech',
        name: '极夜科技',
        category: 'tech',
        description: '全深极夜蓝黑底板搭配玻璃浮卡与青绿双色光环，适合架构发布、AI 产品演示与技术大会。',
        palette: {
            surface: '#060B17',
            surfaceAlt: '#101D35',
            tint: '#182B4C',
            primary: '#38BDF8',
            secondary: '#818CF8',
            accent: '#34D399',
            ink: '#F1F5F9',
            muted: '#B0C4DE',
            rule: '#263C63',
            onPrimary: '#060B17',
            heroBg: '#040812',
            heroInk: '#F8FAFC',
            heroMuted: '#9FB3CC',
            heroRule: '#1E3A5F',
            chartPalette: ['#38BDF8', '#34D399', '#818CF8', '#FBBF24', '#F472B6', '#94A3B8']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.36, caption: 1.24 } },
        shape: { radius: { card: 12, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'cyber-hud', layoutStyle: 'tech', backgroundPattern: 'aurora-glow' }
    },
    {
        id: 'swiss-editorial',
        name: '瑞士红黑',
        category: 'editorial',
        description: '国际红黑海报封面搭配暖石印刷纸锐框白卡，适合品牌发布、年度洞察与设计评审。',
        palette: {
            surface: '#EDE8DF',
            surfaceAlt: '#FFFFFF',
            tint: '#E1D9CC',
            primary: '#C81E1E',
            secondary: '#141417',
            accent: '#D97706',
            ink: '#141417',
            muted: '#48484F',
            rule: '#C9C2B6',
            onPrimary: '#FFFFFF',
            heroBg: '#121215',
            heroInk: '#FAF8F5',
            heroMuted: '#D4D4D8',
            heroRule: '#3F3F46',
            chartPalette: ['#C81E1E', '#141417', '#D97706', '#1D4ED8', '#0F766E', '#52525B']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.14, body: 1.34, caption: 1.22 } },
        shape: { radius: { card: 0, badge: 0, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'swiss-poster', layoutStyle: 'swiss', backgroundPattern: 'none' }
    },
    {
        id: 'data-journalism',
        name: '油青研报',
        category: 'data',
        description: '深油青珊瑚报头封面搭配报刊象牙米数据卡，适合行业研报、趋势洞察与权威数据发布。',
        palette: {
            surface: '#ECE7DC',
            surfaceAlt: '#FFFFFF',
            tint: '#DCE7E9',
            primary: '#0F4C5C',
            secondary: '#156A7E',
            accent: '#D94E3B',
            ink: '#142026',
            muted: '#44555E',
            rule: '#C9C3B6',
            onPrimary: '#FFFFFF',
            heroBg: '#0B2A36',
            heroInk: '#FAF8F4',
            heroMuted: '#CAE0E6',
            heroRule: '#2C5F72',
            chartPalette: ['#0F4C5C', '#D94E3B', '#156A7E', '#C88A16', '#475569', '#0F766E']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.16, body: 1.35, caption: 1.22 } },
        shape: { radius: { card: 2, badge: 2, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'masthead-brief', layoutStyle: 'journalism', backgroundPattern: 'subtle-grid' }
    },
    {
        id: 'emerald-esg',
        name: '森翠永续',
        category: 'sustainability',
        description: '深松林绿浮雕封面搭配雾翠淡玉大圆角柔卡，适合可持续发展、碳中和与社会责任汇报。',
        palette: {
            surface: '#E2EFE6',
            surfaceAlt: '#FFFFFF',
            tint: '#CFE4D5',
            primary: '#14532D',
            secondary: '#166534',
            accent: '#B8820A',
            ink: '#122419',
            muted: '#3A5442',
            rule: '#B7D1BE',
            onPrimary: '#FFFFFF',
            heroBg: '#0A2E1A',
            heroInk: '#F4FAF6',
            heroMuted: '#C5E1CE',
            heroRule: '#2E6A46',
            chartPalette: ['#14532D', '#166534', '#B8820A', '#0D9488', '#4B5563', '#D97706']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.38, caption: 1.24 } },
        shape: { radius: { card: 18, badge: 8, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'organic-frame', layoutStyle: 'esg', backgroundPattern: 'corner-arcs' }
    },
    {
        id: 'warm-narrative',
        name: '陶金叙事',
        category: 'editorial',
        description: '深烘焙棕鎏金画框封面搭配暖杏拿铁与象牙暖卡，适合品牌故事、客户案例与文化建设。',
        palette: {
            surface: '#F2E5D6',
            surfaceAlt: '#FFFDF9',
            tint: '#E7D4BE',
            primary: '#9A3412',
            secondary: '#B45309',
            accent: '#0F6E65',
            ink: '#261812',
            muted: '#574337',
            rule: '#D8C2AA',
            onPrimary: '#FFFFFF',
            heroBg: '#2A120A',
            heroInk: '#FFF9F2',
            heroMuted: '#E9D2C2',
            heroRule: '#6E3C28',
            chartPalette: ['#9A3412', '#0F6E65', '#B45309', '#475569', '#D49653', '#7C3AED']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.4, caption: 1.24 } },
        shape: { radius: { card: 12, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'magazine-arch', layoutStyle: 'magazine', backgroundPattern: 'diagonal-lines' }
    },
    {
        id: 'cobalt-pitch',
        name: '星蓝路演',
        category: 'business',
        description: '全深皇家夜蓝路演舞台搭配电光钴蓝与曜金光环，适合融资路演、新品发布与商业提案。',
        palette: {
            surface: '#0A1633',
            surfaceAlt: '#132452',
            tint: '#1C346E',
            primary: '#2563EB',
            secondary: '#4F46E5',
            accent: '#F59E0B',
            ink: '#F8FAFC',
            muted: '#BCCCEB',
            rule: '#2A4380',
            onPrimary: '#FFFFFF',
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

module.exports = { THEMES, getTheme, listThemes, toLegacyEditorialPalette };
