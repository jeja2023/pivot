(function () {
    'use strict';

    /**
     * 演示文稿文本内联 SVG 矢量图标渲染助手（兼容旧 emoji 标记，后续接入 icons.json 白名单）。
     */
    const PRESENTATION_SVG_ICONS = {
        '💡': { color: 'var(--warning, #D8A23A)', svg: '<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-7 7c0 2.38 1.19 4.47 3 5.74V17a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-2.26c1.81-1.27 3-3.36 3-5.74a7 7 0 0 0-7-7z"/>' },
        '🎯': { color: 'var(--danger, #C84A4A)', svg: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>' },
        '✦': { color: 'var(--primary, #1F5EA8)', svg: '<path d="M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8L12 2z" fill="currentColor"/>' },
        '★': { color: 'var(--warning, #D8A23A)', svg: '<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor"/>' },
        '☑': { color: 'var(--success, #2E8B57)', svg: '<rect x="3" y="3" width="18" height="18" rx="4" fill="var(--bg-canvas, #E8F5E9)" stroke="currentColor" stroke-width="2"/><path d="M9 12l2 2 4-4" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>' },
        '□': { color: 'var(--text-muted, #94A3B8)', svg: '<rect x="3" y="3" width="18" height="18" rx="4" fill="var(--bg-canvas, #FFFFFF)" stroke="currentColor" stroke-width="2"/>' },
        '🚀': { color: 'var(--primary, #1F5EA8)', svg: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/>' },
        '📌': { color: 'var(--cyan, #17A8C7)', svg: '<line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-2l-2-2V5a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v8l-2 2v2z"/>' },
        '⚠️': { color: 'var(--warning, #D8A23A)', svg: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>' },
        '🛡️': { color: 'var(--purple, #7A5AF8)', svg: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>' }
    };

    function renderPresentationTextWithSvgIcons(container, rawText, style = {}, zoom = 1) {
        container.replaceChildren();
        const text = String(rawText || '');
        const lines = text.split('\n');
        const iconKeys = Object.keys(PRESENTATION_SVG_ICONS);
        const hasIcons = iconKeys.some(k => text.includes(k));
        if (!hasIcons) {
            container.textContent = text;
            return;
        }
        lines.forEach(line => {
            const row = document.createElement('div');
            row.className = 'presentation-text-line';
            row.style.display = 'flex';
            row.style.width = '100%';
            row.style.alignItems = 'flex-start';
            row.style.gap = `${6 * zoom}px`;
            row.style.lineHeight = String(style.lineHeight || 1.35);
            if (!line.trim()) {
                row.style.minHeight = `${Math.round(Number(style.fontSize || 18) * zoom * 0.75)}px`;
                container.appendChild(row);
                return;
            }
            let foundKey = null;
            for (const k of iconKeys) {
                if (line.trim().startsWith(k)) { foundKey = k; break; }
            }
            if (foundKey) {
                const def = PRESENTATION_SVG_ICONS[foundKey];
                const iconWrap = document.createElement('span');
                iconWrap.className = 'presentation-svg-icon-wrap';
                iconWrap.style.display = 'inline-flex';
                iconWrap.style.alignItems = 'center';
                iconWrap.style.justifyContent = 'center';
                iconWrap.style.flexShrink = '0';
                iconWrap.style.color = def.color;
                const size = Math.max(12, Math.round(Number(style.fontSize || 18) * zoom * 0.95));
                PivotSafeHtml.setHtml(iconWrap, `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${def.svg}</svg>`);
                const span = document.createElement('span');
                span.style.flex = '1';
                span.style.minWidth = '0';
                span.style.wordBreak = 'break-word';
                span.textContent = line.replace(foundKey, '').trim();
                row.append(iconWrap, span);
            } else {
                row.textContent = line;
            }
            container.appendChild(row);
        });
    }

    window.Pivot?.exposeModule?.('apps.presentations.textIcons', {
        PRESENTATION_SVG_ICONS,
        renderPresentationTextWithSvgIcons
    });
})();
