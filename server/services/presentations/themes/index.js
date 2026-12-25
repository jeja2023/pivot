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
        name: '高管简报',
        category: 'business',
        description: '清透克制的深海蓝与暖琥珀点缀，适合战略复盘、经营汇报与董事会议题。',
        palette: {
            surface: '#FFFFFF',
            surfaceAlt: '#F4F7FA',
            tint: '#E8F0F7',
            primary: '#0F3D5E',
            secondary: '#2B6CB0',
            accent: '#D97706',
            ink: '#16202A',
            muted: '#4B5E71',
            rule: '#D5DEE7',
            onPrimary: '#FFFFFF',
            heroBg: '#0B253A',
            heroInk: '#F8FAFC',
            heroMuted: '#CBD5E1',
            heroRule: '#335C7A',
            chartPalette: ['#0F3D5E', '#2B6CB0', '#D97706', '#0F766E', '#64748B', '#DC2626']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.36, caption: 1.24 } },
        shape: { radius: { card: 10, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'editorial-split', backgroundPattern: 'none' }
    },
    {
        id: 'institutional-report',
        name: '政企正式',
        category: 'formal',
        description: '庄重大气的政务藏青蓝与礼制鎏金体系，符合政务公报、年度总结与正式评审语境。',
        palette: {
            surface: '#F7F9FC',
            surfaceAlt: '#FFFFFF',
            tint: '#E9EFF7',
            primary: '#163A6E',
            secondary: '#2B5B8C',
            accent: '#C59B4F',
            ink: '#172334',
            muted: '#4B5B70',
            rule: '#CBD6E4',
            onPrimary: '#FFFFFF',
            heroBg: '#0E2342',
            heroInk: '#F7F9FC',
            heroMuted: '#CFD9E8',
            heroRule: '#3C5A82',
            chartPalette: ['#163A6E', '#2B5B8C', '#C59B4F', '#0F766E', '#64748B', '#B45309']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.2, body: 1.38, caption: 1.24 } },
        shape: { radius: { card: 4, badge: 4, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'centered-monument', backgroundPattern: 'none' }
    },
    {
        id: 'learning-studio',
        name: '培训讲解',
        category: 'education',
        description: '明快友善的青碧与暖橙组合，适合方法论拆解、产品培训与内部分享。',
        palette: {
            surface: '#FAFCF9',
            surfaceAlt: '#EEF6F2',
            tint: '#DFF0E8',
            primary: '#0F6B5B',
            secondary: '#2563EB',
            accent: '#EA580C',
            ink: '#172B27',
            muted: '#425E58',
            rule: '#CBE0D8',
            onPrimary: '#FFFFFF',
            heroBg: '#0B493E',
            heroInk: '#F6FBF9',
            heroMuted: '#C7E2DA',
            heroRule: '#2F7D6F',
            chartPalette: ['#0F6B5B', '#2563EB', '#EA580C', '#D97706', '#7C3AED', '#475569']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.4, caption: 1.25 } },
        shape: { radius: { card: 14, badge: 8, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'card-showcase', backgroundPattern: 'dot-matrix' }
    },
    {
        id: 'consulting-slate',
        name: '咨询石板',
        category: 'business',
        description: '克制利落的建筑石墨灰与翡翠青分层，适合商业分析、尽调报告与架构对比。',
        palette: {
            surface: '#FFFFFF',
            surfaceAlt: '#F3F4F6',
            tint: '#E6F2F1',
            primary: '#263238',
            secondary: '#455A64',
            accent: '#0F766E',
            ink: '#111827',
            muted: '#4B5563',
            rule: '#D1D5DB',
            onPrimary: '#FFFFFF',
            heroBg: '#1B2428',
            heroInk: '#F9FAFB',
            heroMuted: '#CBD5E1',
            heroRule: '#475569',
            chartPalette: ['#263238', '#0F766E', '#455A64', '#D97706', '#64748B', '#0369A1']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.16, body: 1.35, caption: 1.22 } },
        shape: { radius: { card: 0, badge: 0, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'split-panel', layoutStyle: 'consulting', backgroundPattern: 'subtle-grid' }
    },
    {
        id: 'dark-tech',
        name: '暗夜科技',
        category: 'tech',
        description: '深邃蓝黑底板与青蓝电光强调色，适合架构发布、AI 产品演示与技术大会。',
        palette: {
            surface: '#0B1220',
            surfaceAlt: '#131F36',
            tint: '#1B2D4B',
            primary: '#38BDF8',
            secondary: '#818CF8',
            accent: '#34D399',
            ink: '#F1F5F9',
            muted: '#A8B8CE',
            rule: '#263856',
            onPrimary: '#081220',
            heroBg: '#060B16',
            heroInk: '#F8FAFC',
            heroMuted: '#94A3B8',
            heroRule: '#1E3A5F',
            chartPalette: ['#38BDF8', '#818CF8', '#34D399', '#FBBF24', '#F472B6', '#94A3B8']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.36, caption: 1.24 } },
        shape: { radius: { card: 12, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'cyber-hud', layoutStyle: 'tech', backgroundPattern: 'aurora-glow' }
    },
    {
        id: 'swiss-editorial',
        name: '瑞士网格',
        category: 'editorial',
        description: '高对比象牙白与国际红几何秩序，适合品牌发布、年度洞察与设计评审。',
        palette: {
            surface: '#FAF9F6',
            surfaceAlt: '#F0EEE9',
            tint: '#E8E4DC',
            primary: '#C81E1E',
            secondary: '#18181B',
            accent: '#D97706',
            ink: '#18181B',
            muted: '#52525B',
            rule: '#D4D0C8',
            onPrimary: '#FFFFFF',
            heroBg: '#18181B',
            heroInk: '#FAF9F6',
            heroMuted: '#D4D4D8',
            heroRule: '#3F3F46',
            chartPalette: ['#C81E1E', '#18181B', '#D97706', '#2563EB', '#0F766E', '#71717A']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.14, body: 1.34, caption: 1.22 } },
        shape: { radius: { card: 0, badge: 0, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'swiss-poster', layoutStyle: 'swiss', backgroundPattern: 'none' }
    },
    {
        id: 'data-journalism',
        name: '数据新闻',
        category: 'data',
        description: '象牙米白与高辨识墨青/珊瑚橙，适合行业研报、趋势洞察与数据发布。',
        palette: {
            surface: '#FCFBF8',
            surfaceAlt: '#F2F0E8',
            tint: '#E7EFEF',
            primary: '#164E63',
            secondary: '#0E7490',
            accent: '#E05A47',
            ink: '#172026',
            muted: '#4A5963',
            rule: '#D5D2C7',
            onPrimary: '#FFFFFF',
            heroBg: '#103543',
            heroInk: '#FCFBF8',
            heroMuted: '#CFE2E8',
            heroRule: '#2F6579',
            chartPalette: ['#164E63', '#E05A47', '#0E7490', '#D97706', '#475569', '#0F766E']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.16, body: 1.35, caption: 1.22 } },
        shape: { radius: { card: 2, badge: 2, pill: 999 }, strokeWidth: { rule: 2, card: 1 }, coverVariant: 'masthead-brief', layoutStyle: 'journalism', backgroundPattern: 'subtle-grid' }
    },
    {
        id: 'emerald-esg',
        name: '绿意ESG',
        category: 'sustainability',
        description: '沉稳森林翠与柔和草灰底色，适合可持续发展、碳中和与社会责任汇报。',
        palette: {
            surface: '#F9FCF9',
            surfaceAlt: '#EDF5EE',
            tint: '#DCECE0',
            primary: '#14532D',
            secondary: '#15803D',
            accent: '#CA8A04',
            ink: '#16241B',
            muted: '#415948',
            rule: '#C6DAC9',
            onPrimary: '#FFFFFF',
            heroBg: '#0E3B20',
            heroInk: '#F6FBF7',
            heroMuted: '#C7E2CF',
            heroRule: '#2E6A45',
            chartPalette: ['#14532D', '#15803D', '#CA8A04', '#0D9488', '#4B5563', '#D97706']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.38, caption: 1.24 } },
        shape: { radius: { card: 16, badge: 8, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'organic-frame', layoutStyle: 'esg', backgroundPattern: 'corner-arcs' }
    },
    {
        id: 'warm-narrative',
        name: '暖调叙事',
        category: 'editorial',
        description: '温润暖白与陶土焦糖色，适合品牌故事、客户案例、文化建设与年终复盘。',
        palette: {
            surface: '#FFFBF7',
            surfaceAlt: '#F8EFE6',
            tint: '#EFE1D1',
            primary: '#9A3412',
            secondary: '#B45309',
            accent: '#0F766E',
            ink: '#291D16',
            muted: '#5C4B40',
            rule: '#E4D4C3',
            onPrimary: '#FFFFFF',
            heroBg: '#431D0F',
            heroInk: '#FFF9F2',
            heroMuted: '#E7CFC0',
            heroRule: '#7C4530',
            chartPalette: ['#9A3412', '#B45309', '#0F766E', '#475569', '#D97706', '#7C3AED']
        },
        typography: { headingFont: 'Noto Sans SC', bodyFont: 'Noto Sans SC', displayWeight: 700, bodyWeight: 400, lineHeight: { title: 1.18, body: 1.4, caption: 1.24 } },
        shape: { radius: { card: 10, badge: 6, pill: 999 }, strokeWidth: { rule: 1, card: 1 }, coverVariant: 'magazine-arch', layoutStyle: 'magazine', backgroundPattern: 'diagonal-lines' }
    },
    {
        id: 'cobalt-pitch',
        name: '钴蓝路演',
        category: 'business',
        description: '利落高亮钴蓝与纯净白底，适合融资路演、新品发布与商业提案。',
        palette: {
            surface: '#FFFFFF',
            surfaceAlt: '#F1F5FF',
            tint: '#E0EAFF',
            primary: '#1D4ED8',
            secondary: '#4F46E5',
            accent: '#059669',
            ink: '#0F172A',
            muted: '#475569',
            rule: '#CBD5E1',
            onPrimary: '#FFFFFF',
            heroBg: '#0F256E',
            heroInk: '#FFFFFF',
            heroMuted: '#CBD5F5',
            heroRule: '#3752B0',
            chartPalette: ['#1D4ED8', '#4F46E5', '#059669', '#F59E0B', '#EC4899', '#64748B']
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
