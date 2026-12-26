(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.Pivot.exposeModule('apps.presentations.colors', api);
})(typeof window === 'undefined' ? globalThis : window, function () {
    'use strict';
    function normalizeHex(value, fallback = '#FFFFFF') {
        const raw = String(value || '').trim().replace(/^#/, '');
        if (/^[0-9a-f]{3}$/i.test(raw)) return raw.split('').map(ch => ch + ch).join('');
        if (/^[0-9a-f]{6}$/i.test(raw)) return raw;
        return fallback.replace(/^#/, '');
    }
    function luminance(value) {
        const hex = normalizeHex(value, '#FFFFFF');
        const channels = [0, 2, 4].map(index => Number.parseInt(hex.slice(index, index + 2), 16) / 255).map(ch => ch <= 0.04045 ? ch / 12.92 : ((ch + 0.055) / 1.055) ** 2.4);
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    }
    const contrast = (foreground, background) => (Math.max(luminance(foreground), luminance(background)) + 0.05) / (Math.min(luminance(foreground), luminance(background)) + 0.05);
    function readable(background, preferred = '#243746') {
        if (contrast(preferred, background) >= 4.5) return preferred;
        const dark = contrast('#172B3A', background) >= 4.5 ? '#172B3A' : '#000000';
        return contrast('#FFFFFF', background) >= contrast(dark, background) ? '#FFFFFF' : dark;
    }
    function textBackground(slide, text) {
        const behind = (slide.elements || []).filter(item => item.visible !== false && item.type === 'shape' && Number(item.rotation || 0) % 360 === 0 && ['rect', 'roundRect'].includes(item.shapeType)
            && Number(item.style?.opacity ?? 1) === 1 && Number(item.zIndex || 0) < Number(text.zIndex || 0) && item.x <= text.x && item.y <= text.y
            && item.x + item.width >= text.x + text.width && item.y + item.height >= text.y + text.height).sort((a, b) => b.zIndex - a.zIndex)[0];
        return behind?.style?.fill || slide.background?.fill || '#FFFFFF';
    }
    const FALLBACK_COLORS = Object.freeze({
        white: '#FFFFFF',
        black: '#000000',
        darkBg: '#07131D',
        lightInk: '#F8FAFC',
        lightText: '#F1F5F9',
        lightMuted: '#CBD5E1',
        darkInk: '#16202A',
        darkText: '#1F2937',
        darkMuted: '#475569',
        darkHeroText: '#141820',
        primaryDark: '#52C1EE',
        primaryLight: '#1769AA',
        secondaryDark: '#38BDF8',
        secondaryLight: '#3B82F6',
        accent: '#D99B43',
        accentGold: '#E8AE52',
        teal: '#0F766E',
        amber: '#D97706',
        diagramFill: '#EFF6FF',
        diagramStroke: '#2563EB',
        diagramText: '#1E3A8A',
        navy: '#14366B',
        slate: '#0D1F2D'
    });
    function mixHex(hexA, hexB, ratio) {
        const a = normalizeHex(hexA, FALLBACK_COLORS.slate);
        const b = normalizeHex(hexB, FALLBACK_COLORS.white);
        const t = Math.max(0, Math.min(1, Number(ratio) || 0));
        const channels = [0, 2, 4].map(offset => {
            const ca = Number.parseInt(a.slice(offset, offset + 2), 16) || 0;
            const cb = Number.parseInt(b.slice(offset, offset + 2), 16) || 0;
            return Math.round(ca + (cb - ca) * t).toString(16).padStart(2, '0');
        });
        return '#' + channels.join('').toUpperCase();
    }
    return { contrast, readable, textBackground, mixHex, FALLBACK_COLORS };
});
