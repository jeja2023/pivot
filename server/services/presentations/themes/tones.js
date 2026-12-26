'use strict';

/**
 * 10 套演示文稿主题的明/暗配色变体表与对比度守护。
 * 默认配色位于 themes/index.js（6 套全深色贯通 + 4 套精致浅底）；
 * 此处补齐每一套主题对应的另一明暗极性，使 colorTone='light' | 'dark' 对全部 10 套模板生效。
 */
const colors = require('../../../../client/chat/presentation-colors');

function isDarkHex(hex) {
    return colors.contrast(hex || '#FFFFFF', '#FFFFFF') >= 4.5;
}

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
        heroMuted: colors.contrast(palette.heroMuted || '#CBD5E1', heroBg) >= 4.5 ? (palette.heroMuted || '#CBD5E1') : colors.readable(heroBg, '#E2E8F0')
    };
}

/** 10 套主题的反向明暗配色（浅底主题补深色，深底主题补浅色）。 */
const SMART_THEME_ALTERNATE_PALETTES = Object.freeze({
    'executive-clean': Object.freeze({
        surface: '#EAF0F6', surfaceAlt: '#FFFFFF', tint: '#DCE7F0',
        primary: '#134866', secondary: '#2A698A', accent: '#D99B43',
        ink: '#122634', muted: '#445B6C', rule: '#C2D2E0', onPrimary: '#FFFFFF',
        heroBg: '#EAF0F6', heroInk: '#122634', heroMuted: '#445B6C', heroRule: '#B4C7D8',
        chartPalette: ['#134866', '#2A698A', '#D99B43', '#0F766E', '#5E7A8C']
    }),
    'institutional-report': Object.freeze({
        surface: '#EFE9DC', surfaceAlt: '#FFFFFF', tint: '#E4DAC8',
        primary: '#14366B', secondary: '#28548A', accent: '#C59B4F',
        ink: '#162233', muted: '#485668', rule: '#CFC3AF', onPrimary: '#FFFFFF',
        heroBg: '#EFE9DC', heroInk: '#162233', heroMuted: '#485668', heroRule: '#C0B19B',
        chartPalette: ['#14366B', '#C59B4F', '#28548A', '#8B2635', '#5C6F82']
    }),
    'learning-studio': Object.freeze({
        surface: '#E6F1EC', surfaceAlt: '#FFFFFF', tint: '#D4E6DF',
        primary: '#0E6354', secondary: '#2459C7', accent: '#D96B27',
        ink: '#132E28', muted: '#3B5952', rule: '#B7D0C6', onPrimary: '#FFFFFF',
        heroBg: '#E6F1EC', heroInk: '#132E28', heroMuted: '#3B5952', heroRule: '#A5C4B7',
        chartPalette: ['#0E6354', '#D96B27', '#2459C7', '#0D9488', '#64748B']
    }),
    'consulting-slate': Object.freeze({
        surface: '#E3E9EC', surfaceAlt: '#FFFFFF', tint: '#D4E2E4',
        primary: '#222E35', secondary: '#415661', accent: '#0F766E',
        ink: '#111827', muted: '#42515E', rule: '#BECAD0', onPrimary: '#FFFFFF',
        heroBg: '#E3E9EC', heroInk: '#111827', heroMuted: '#42515E', heroRule: '#A7B8C0',
        chartPalette: ['#222E35', '#0F766E', '#415661', '#D97706', '#0369A1', '#64748B']
    }),
    'dark-tech': Object.freeze({
        surface: '#EDF3F9', surfaceAlt: '#FFFFFF', tint: '#DCE8F5',
        primary: '#0369A1', secondary: '#4F46E5', accent: '#059669',
        ink: '#0F172A', muted: '#475569', rule: '#C3D3E6', onPrimary: '#FFFFFF',
        heroBg: '#EDF3F9', heroInk: '#0B1728', heroMuted: '#3E526A', heroRule: '#A8C1DA',
        chartPalette: ['#0369A1', '#059669', '#4F46E5', '#D97706', '#DB2777', '#64748B']
    }),
    'swiss-editorial': Object.freeze({
        surface: '#0E0E11', surfaceAlt: '#19191E', tint: '#24242B',
        primary: '#EF4444', secondary: '#F5F5F4', accent: '#F59E0B',
        ink: '#FAF8F5', muted: '#C4C4CC', rule: '#3A3A44', onPrimary: '#FFFFFF',
        heroBg: '#0E0E11', heroInk: '#FAF8F5', heroMuted: '#D4D4D8', heroRule: '#3F3F46',
        chartPalette: ['#EF4444', '#F59E0B', '#E4E4E7', '#60A5FA', '#34D399', '#A1A1AA']
    }),
    'data-journalism': Object.freeze({
        surface: '#071E27', surfaceAlt: '#0F303E', tint: '#174051',
        primary: '#3DA5B8', secondary: '#6EC2D2', accent: '#EC6B57',
        ink: '#F4F8F9', muted: '#BFD5DC', rule: '#2C5F72', onPrimary: '#081D26',
        heroBg: '#071E27', heroInk: '#FAF8F4', heroMuted: '#CAE0E6', heroRule: '#2C5F72',
        chartPalette: ['#3DA5B8', '#EC6B57', '#E5B04D', '#67C6B6', '#94A3B8', '#A78BFA']
    }),
    'emerald-esg': Object.freeze({
        surface: '#E5F0E8', surfaceAlt: '#FFFFFF', tint: '#D2E5D7',
        primary: '#14532D', secondary: '#166534', accent: '#B8820A',
        ink: '#122419', muted: '#3A5442', rule: '#B7D1BE', onPrimary: '#FFFFFF',
        heroBg: '#E5F0E8', heroInk: '#122419', heroMuted: '#3A5442', heroRule: '#A8C7B1',
        chartPalette: ['#14532D', '#166534', '#B8820A', '#0D9488', '#4B5563', '#D97706']
    }),
    'warm-narrative': Object.freeze({
        surface: '#F2E5D6', surfaceAlt: '#FFFDF9', tint: '#E7D4BE',
        primary: '#9A3412', secondary: '#B45309', accent: '#0F6E65',
        ink: '#261812', muted: '#574337', rule: '#D8C2AA', onPrimary: '#FFFFFF',
        heroBg: '#F2E5D6', heroInk: '#261812', heroMuted: '#574337', heroRule: '#C7A98B',
        chartPalette: ['#9A3412', '#0F6E65', '#B45309', '#475569', '#D49653', '#7C3AED']
    }),
    'cobalt-pitch': Object.freeze({
        surface: '#E9EEF8', surfaceAlt: '#FFFFFF', tint: '#D9E3F4',
        primary: '#1D4ED8', secondary: '#4338CA', accent: '#D97706',
        ink: '#0F1B38', muted: '#435375', rule: '#C0CCE6', onPrimary: '#FFFFFF',
        heroBg: '#E9EEF8', heroInk: '#0B1633', heroMuted: '#3C4D72', heroRule: '#B0C0E0',
        chartPalette: ['#1D4ED8', '#D97706', '#0F766E', '#6D28D9', '#0284C7', '#BE123C']
    })
});

function resolveThemePaletteForTone(theme, colorTone) {
    if (!theme) return null;
    const tone = String(colorTone || 'template').toLowerCase();
    const currentIsDark = isDarkHex(theme.palette?.surface);
    if (tone !== 'light' && tone !== 'dark') return theme.palette;
    if ((tone === 'dark' && currentIsDark) || (tone === 'light' && !currentIsDark)) return theme.palette;
    const alt = SMART_THEME_ALTERNATE_PALETTES[theme.id];
    return alt ? ensureWcag(alt) : theme.palette;
}

module.exports = { isDarkHex, ensureWcag, resolveThemePaletteForTone };
