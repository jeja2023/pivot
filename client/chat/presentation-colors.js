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
    function isValidHex(value) {
        return /^#[0-9a-fA-F]{6}$/.test(String(value || '').trim());
    }
    function resolveSlideThemeSurface(state = {}, slide = null) {
        const template = state.active?.templateDefinition
            ? { ...state.active.template, definition: state.active.templateDefinition }
            : state.templates?.find(item => item.id === (state.active?.content?.template?.id || state.active?.template?.id));
        const theme = state.active?.content?.theme || template?.definition?.theme || {};
        const tColors = theme?.colors || {};
        const slideBg = isValidHex(slide?.background?.fill)
            ? slide.background.fill
            : (isValidHex(tColors.background) ? tColors.background : FALLBACK_COLORS.white);
        const isDark = contrast(slideBg, FALLBACK_COLORS.white) >= 4.5;
        const stageDec = (slide?.elements || []).find(el => el?.type === 'shape' && /(?:visual_stage_bg|kc_chart_bg)$/i.test(String(el.id || '')) && isValidHex(el.style?.fill));
        const cardSurface = stageDec?.style?.fill || (isDark ? mixHex(slideBg, FALLBACK_COLORS.white, 0.08) : FALLBACK_COLORS.white);
        const cardTint = isDark ? mixHex(slideBg, FALLBACK_COLORS.white, 0.13) : mixHex(slideBg, FALLBACK_COLORS.black, 0.05);
        const cardBorder = (stageDec && isValidHex(stageDec.style?.stroke) ? stageDec.style.stroke : '') || (isDark ? mixHex(slideBg, FALLBACK_COLORS.white, 0.22) : mixHex(slideBg, FALLBACK_COLORS.black, 0.15));
        const primary = isValidHex(tColors.primary) ? tColors.primary : (isDark ? FALLBACK_COLORS.primaryDark : FALLBACK_COLORS.primaryLight);
        const secondary = isValidHex(tColors.secondary) ? tColors.secondary : (isDark ? FALLBACK_COLORS.secondaryDark : FALLBACK_COLORS.secondaryLight);
        const accent = isValidHex(tColors.accent) ? tColors.accent : FALLBACK_COLORS.accent;
        const preferredText = isValidHex(tColors.text) ? tColors.text : (isDark ? FALLBACK_COLORS.lightText : FALLBACK_COLORS.darkInk);
        const chartPalette = Array.isArray(theme.chartPalette) && theme.chartPalette.length
            ? theme.chartPalette.filter(isValidHex)
            : [primary, secondary, accent, FALLBACK_COLORS.teal, FALLBACK_COLORS.amber];
        return {
            isDark, slideBg, cardSurface, cardTint, cardBorder, primary, secondary, accent,
            textColor: readable(slideBg, preferredText),
            cardTextColor: readable(cardSurface, preferredText),
            headerColor: readable(primary, FALLBACK_COLORS.white),
            chartPalette: chartPalette.length ? chartPalette : [primary, secondary, accent],
            headingFont: theme?.fonts?.heading || 'Microsoft YaHei',
            bodyFont: theme?.fonts?.body || 'Microsoft YaHei'
        };
    }
    function scaleLayoutGeometry(item, scaleX, canvasW, canvasH, { isDecoration = false } = {}) {
        const rawX = Number(item.x) || 0;
        const rawW = Number(item.width) || 1;
        const scaledX = scaleX === 1 ? rawX : rawX * scaleX;
        const scaledW = scaleX === 1 ? rawW : (isDecoration && rawW <= 6 ? rawW : rawW * scaleX);
        const width = Math.max(1, Math.min(Math.round(scaledW * 100) / 100, canvasW));
        const height = Math.max(1, Math.min(Math.round((Number(item.height) || 1) * 100) / 100, canvasH));
        const x = Math.round(Math.max(0, Math.min(scaledX, canvasW - width)) * 100) / 100;
        const y = Math.round(Math.max(0, Math.min(Number(item.y) || 0, canvasH - height)) * 100) / 100;
        const rawFs = Number(item.style?.fontSize);
        let style = item.style ? { ...item.style } : item.style;
        if (scaleX < 1 && Number.isFinite(rawFs)) {
            if (isDecoration && item.type === 'text' && rawFs > 12) {
                style = { ...style, fontSize: Math.max(11, Math.round(rawFs * Math.min(1, scaleX + 0.1))) };
            } else if (!isDecoration && rawFs >= 36) {
                style = { ...style, fontSize: Math.max(24, Math.round(rawFs * Math.min(1, scaleX + 0.12))) };
            }
        }
        return { x, y, width, height, ...(style ? { style } : {}) };
    }
    function themedChartForStage(element, state, slide) {
        if (!state || !element) return element;
        const surface = resolveSlideThemeSurface(state, slide);
        const curBg = element.options?.background;
        const curIsDark = curBg ? contrast(curBg, FALLBACK_COLORS.white) >= 4.5 : false;
        const mismatch = !curBg || curIsDark !== surface.isDark;
        const hasColors = Array.isArray(element.options?.colors) && element.options.colors.length > 0;
        if (!mismatch && hasColors) return element;
        return {
            ...element,
            options: {
                ...(element.options || {}),
                ...(mismatch ? { background: surface.cardSurface, textColor: surface.cardTextColor, gridColor: surface.cardBorder } : {}),
                ...(!hasColors ? { colors: surface.chartPalette } : {})
            }
        };
    }
    return { contrast, readable, textBackground, mixHex, isValidHex, FALLBACK_COLORS, resolveSlideThemeSurface, scaleLayoutGeometry, themedChartForStage };
});
