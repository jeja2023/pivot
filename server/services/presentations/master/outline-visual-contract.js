'use strict';

const { contrast, readable: readableTextColor } = require('../../../../client/chat/presentation-colors');

const presets = {
    light: { bg: '#F8FAFC', surface: '#FFFFFF', surfaceAlt: '#EAF0F7', text: '#172B3A', muted: '#475569', primary: '#175A91', accent: '#9A4A1A', border: '#CED9E5' },
    dark: { bg: '#0B1220', surface: '#142038', surfaceAlt: '#1C2C4A', text: '#F1F5F9', muted: '#A8BDCF', primary: '#67D5F5', accent: '#F5B84B', border: '#37516F' }
};

function toneFor(profile = {}) {
    if (profile.colorTone === 'light' || profile.colorTone === 'dark') return profile.colorTone;
    const style = profile.style || '';
    const light = /浅色(?:背景|底色|配色)|浅底|亮色(?:主题|背景)|light background/is.test(style);
    const dark = /深色(?:背景|底色|配色)|深底|暗色(?:主题|背景)|dark background/is.test(style);
    return light === dark ? 'template' : light ? 'light' : 'dark';
}

function hex(value) {
    const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (/^#[0-9A-F]{6}$/u.test(text)) return text;
    if (/^#[0-9A-F]{3}$/u.test(text)) return '#' + [...text.slice(1)].map(c => c + c).join('');
    return '';
}

function paletteFor(base, proposal = {}, profile) {
    const tone = toneFor(profile);
    const proposedBg = hex(proposal.bg) || hex(base.bg) || presets.light.bg;
    const fallback = tone === 'template' ? presets[contrast(proposedBg, '#FFFFFF') >= 4.5 ? 'dark' : 'light'] : presets[tone];
    const toneMatches = tone === 'template'
        || (tone === 'light' ? contrast(proposedBg, '#000000') >= 8 : contrast(proposedBg, '#FFFFFF') >= 7);
    const bg = toneMatches ? proposedBg : fallback.bg;
    const preferred = (toneMatches && hex(proposal.text)) || hex(base.text) || fallback.text;
    const ink = contrast(bg, preferred) >= 4.5 ? preferred : readableTextColor(bg, fallback.text);
    const compatibleSurface = (color, otherwise) => {
        const normalized = hex(color) || otherwise;
        return contrast(normalized, ink) >= 4.5 ? normalized : bg;
    };
    const surface = compatibleSurface(proposal.surface, fallback.surface);
    const surfaceAlt = compatibleSurface(proposal.surfaceAlt, fallback.surfaceAlt);
    const surfaces = [bg, surface, surfaceAlt];
    const readableEmphasis = (proposed, baseColor, fallbackColor) => {
        for (const candidate of [toneMatches && hex(proposed), hex(baseColor), fallbackColor]) {
            if (candidate && surfaces.every(surfaceColor => contrast(surfaceColor, candidate) >= 4.5)) return candidate;
        }
        return ink;
    };
    const muted = hex(proposal.muted) || fallback.muted;
    return { bg, surface, surfaceAlt, text: ink,
        muted: surfaces.every(color => contrast(color, muted) >= 4.5) ? muted : ink,
        primary: readableEmphasis(proposal.primary, base.primary, fallback.primary),
        accent: readableEmphasis(proposal.accent, base.accent, fallback.accent),
        border: (toneMatches && hex(proposal.border)) || fallback.border };
}

const minimumBodyPx = profile => profile ? Math.ceil(Number(profile.minimumBodyFontPt || 18) / 0.75) : 20;

function compositionFor(page, totalPages) {
    if (page.chart) return 'evidence';
    const hint = page.layoutHint || '';
    if (page.page === 1 || /cover|封面/iu.test(hint)) return 'cover';
    if (page.page === totalPages && /summary|closing|ending|conclusion|总结|结尾|致谢/iu.test(hint + ' ' + page.title)) return 'ending';
    if (/agenda|toc|目录|议程/iu.test(hint)) return 'toc';
    if (/section|divider|chapter|章节|过渡/iu.test(hint)) return 'section';
    if (/compar|two-column|双栏|对比/iu.test(hint)) return 'comparison';
    if (/process|timeline|roadmap|流程|步骤|时间线|路线图/iu.test(hint)) return 'process';
    if (/quote|executive-summary|引用|结论与证据/iu.test(hint)) return 'statement';
    if (/three-card|risk-actions|重点|风险/iu.test(hint)) return 'grid';
    return 'content';
}

function componentLayout(value) {
    return ['template', 'split', 'grid', 'sequence', 'steps', 'linear'].includes(value) ? value : '';
}

module.exports = { toneFor, paletteFor, minimumBodyPx, hex, compositionFor, componentLayout };
