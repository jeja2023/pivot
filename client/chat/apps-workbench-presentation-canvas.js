(function () {
    'use strict';
    const requests = new WeakMap();
    function renderSlideList(state, helpers) {
        const list = document.getElementById('presentation-slide-list');
        if (!list) return;
        list.replaceChildren();
        const content = state.active?.content;
        content.slides.forEach((slide, index) => {
            const button = document.createElement('button'); button.type = 'button'; button.className = `presentation-slide-thumb${slide.id === state.selectedSlideId ? ' is-active' : ''}`; button.dataset.presentationSlideId = slide.id;
            const number = document.createElement('span'); number.className = 'presentation-slide-number'; number.textContent = String(index + 1);
            const preview = document.createElement('div'); preview.className = 'presentation-slide-thumb-preview'; preview.style.background = slide.background.fill;
            const isHeading = element => element.visible !== false && element.type === 'text' && Number(element.style?.fontSize || 0) >= 24;
            const heading = slide.elements.find(element => isHeading(element) && !String(element.id || '').startsWith('pivotTemplate_'))
                || slide.elements.find(isHeading);
            const title = heading?.content?.text || `第 ${index + 1} 页`;
            const previewTitle = document.createElement('strong'); previewTitle.textContent = String(title).slice(0, 30);
            previewTitle.style.color = window.Pivot.moduleApi('apps.presentations.colors').readable(slide.background.fill, heading?.style?.color || '#243746'); preview.appendChild(previewTitle);
            const label = document.createElement('small'); label.textContent = helpers.layoutLabel(slide.layoutId);
            button.append(number, preview, label); list.appendChild(button);
        });
    }
    async function renderImage(element, node, state, request) {
        const ref = element.assetRef, id = state.active?.id, epoch = state.activeEpoch;
        const current = () => state.active?.id === id && state.activeEpoch === epoch;
        node.dataset.presentationImageRef = ref;
        const cached = state.imageUrls.get(ref);
        if (cached) { node.style.backgroundImage = `url("${cached}")`; return; }
        try {
            if (!requests.has(state)) requests.set(state, new Map());
            const pending = requests.get(state), key = [id, epoch, ref].join(':');
            if (!pending.has(key)) {
                const task = (async () => {
                    const res = await request(`/api/apps/presentations/assets/content/by-ref?ref=${encodeURIComponent(ref)}&presentationId=${encodeURIComponent(id || '')}`);
                    if (!res.ok) return '';
                    const blob = await res.blob();
                    if (!current()) return '';
                    const url = URL.createObjectURL(blob);
                    state.imageUrls.set(ref, url);
                    return url;
                })().finally(() => pending.delete(key));
                pending.set(key, task);
            }
            const url = await pending.get(key);
            if (url && current() && node.isConnected && node.dataset.presentationImageRef === ref) node.style.backgroundImage = `url("${url}")`;
        } catch (_) {}
    }
    const fontRequests = new WeakMap();
    function releaseThemeFonts(state) {
        if (state.fontFaceInstances instanceof Map) {
            state.fontFaceInstances.forEach(face => {
                try { document.fonts?.delete?.(face); } catch (_) { }
            });
            state.fontFaceInstances.clear();
        }
        if (state.fontFaceUrls instanceof Map) {
            state.fontFaceUrls.forEach(url => URL.revokeObjectURL(url));
            state.fontFaceUrls.clear();
        }
    }
    async function ensureThemeFonts(state, request, renderStage) {
        const content = state.active?.content; if (!content?.theme?.fontAssets || typeof FontFace === 'undefined') return;
        const id = state.active.id; const epoch = state.activeEpoch || 0;
        const current = () => state.active?.id === id && (state.activeEpoch || 0) === epoch;
        if (!(state.fontFaceInstances instanceof Map)) state.fontFaceInstances = new Map();
        if (!fontRequests.has(state)) fontRequests.set(state, new Map());
        const pending = fontRequests.get(state);
        for (const [kind, ref] of Object.entries(content.theme.fontAssets)) {
            if (!ref || state.fontFaceUrls.has(ref)) continue;
            const key = [id, epoch, ref].join(':');
            if (pending.has(key)) continue;
            const task = (async () => {
                try {
                    const response = await request('/api/apps/presentations/assets/content/by-ref?ref=' + encodeURIComponent(ref) + '&presentationId=' + encodeURIComponent(state.active?.id || ''));
                    if (!response.ok) return;
                    if (!current()) return;
                    const url = URL.createObjectURL(await response.blob()); const family = kind === 'heading' ? content.theme.fonts.heading : content.theme.fonts.body;
                    const font = new FontFace(family, 'url(' + JSON.stringify(url) + ')'); await font.load();
                    if (!current()) { URL.revokeObjectURL(url); return; }
                    document.fonts.add(font);
                    state.fontFaceUrls.set(ref, url);
                    state.fontFaceInstances.set(ref, font);
                    renderStage();
                } catch (_) { }
            })().finally(() => pending.delete(key));
            pending.set(key, task);
            await task;
        }
    }
    function patternCssValue(pattern, fill, accent) {
        const colors = window.Pivot?.moduleApi?.('apps.presentations.colors');
        const dark = colors ? colors.contrast(fill || '#FFFFFF', '#FFFFFF') >= 4.5 : false;
        const ink = dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';
        const soft = dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)';
        if (pattern === 'subtle-grid') return { image: `linear-gradient(to right, ${ink} 1px, transparent 1px), linear-gradient(to bottom, ${ink} 1px, transparent 1px)`, size: '40px 40px' };
        if (pattern === 'dot-matrix') return { image: `radial-gradient(${ink} 1.4px, transparent 1.4px)`, size: '28px 28px' };
        if (pattern === 'diagonal-lines') return { image: `repeating-linear-gradient(45deg, ${soft} 0 1px, transparent 1px 18px)`, size: 'auto' };
        if (pattern === 'aurora-glow') {
            const glow = /^#[0-9a-f]{6}$/i.test(String(accent || '')) ? `${accent}14` : ink;
            return { image: `radial-gradient(circle at 85% 15%, ${glow} 0%, transparent 55%), radial-gradient(circle at 12% 88%, ${soft} 0%, transparent 48%)`, size: '100% 100%' };
        }
        if (pattern === 'corner-arcs') return { image: `radial-gradient(circle at 100% 0%, transparent 34%, ${ink} 34.3%, transparent 34.8%, transparent 49%, ${ink} 49.3%, transparent 49.8%)`, size: '100% 100%' };
        return null;
    }
    function applyStagePattern(stage, slide, theme) {
        if (!stage) return;
        const pattern = slide?.background?.pattern || 'none';
        if (pattern && pattern !== 'none') {
            stage.dataset.pattern = pattern;
            const css = patternCssValue(pattern, slide.background?.fill, theme?.colors?.accent || theme?.colors?.primary);
            if (css && !slide.background?.imageAssetRef) {
                stage.style.backgroundImage = css.image;
                stage.style.backgroundSize = css.size;
            }
        } else {
            delete stage.dataset.pattern;
        }
    }
    function applyImageScrim(node, element) {
        if (!node || !Number(element?.scrim || 0)) return;
        const overlay = document.createElement('div');
        overlay.className = 'presentation-image-scrim';
        overlay.style.position = 'absolute';
        overlay.style.inset = '0';
        overlay.style.background = 'rgba(15, 23, 42, ' + Math.min(0.85, Math.max(0, Number(element.scrim))).toFixed(2) + ')';
        overlay.style.pointerEvents = 'none';
        node.appendChild(overlay);
    }
    let iconCatalogData = null;
    let iconCatalogLoading = null;
    const SAFE_SVG_TAGS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse']);
    const SAFE_SVG_ATTRS = new Set(['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin']);

    function buildIconSvgNode(iconId, sizePx) {
        const raw = iconCatalogData?.icons?.[iconId];
        if (!raw || typeof DOMParser === 'undefined') return null;
        try {
            const doc = new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${iconCatalogData.viewBox || '0 0 24 24'}">${raw}</svg>`, 'image/svg+xml');
            const srcSvg = doc.documentElement;
            if (!srcSvg || srcSvg.tagName.toLowerCase() !== 'svg') return null;
            const ns = 'http://www.w3.org/2000/svg';
            const svg = document.createElementNS(ns, 'svg');
            svg.setAttribute('viewBox', iconCatalogData.viewBox || '0 0 24 24');
            svg.setAttribute('width', String(sizePx));
            svg.setAttribute('height', String(sizePx));
            svg.setAttribute('fill', 'none');
            svg.setAttribute('stroke', 'currentColor');
            svg.setAttribute('stroke-width', '2');
            svg.setAttribute('stroke-linecap', 'round');
            svg.setAttribute('stroke-linejoin', 'round');
            Array.from(srcSvg.children).forEach(child => {
                const tag = child.tagName.toLowerCase();
                if (!SAFE_SVG_TAGS.has(tag)) return;
                const copy = document.createElementNS(ns, tag);
                Array.from(child.attributes).forEach(attr => {
                    if (SAFE_SVG_ATTRS.has(attr.name.toLowerCase())) copy.setAttribute(attr.name, attr.value);
                });
                svg.appendChild(copy);
            });
            return svg.childNodes.length ? svg : null;
        } catch (_) {
            return null;
        }
    }

    function ensureIconCatalogLoaded() {
        if (iconCatalogData || iconCatalogLoading || typeof fetch !== 'function') return;
        iconCatalogLoading = fetch('/api/apps/presentations/icons', { credentials: 'same-origin' })
            .then(res => (res.ok ? res.json() : null))
            .then(data => {
                if (!data?.icons) return;
                iconCatalogData = data;
                if (typeof document === 'undefined') return;
                document.querySelectorAll('.presentation-element-icon-badge[data-icon-id]').forEach(badge => {
                    const iconId = badge.dataset.iconId;
                    const sizePx = Math.max(10, Math.round((parseFloat(badge.style.width) || 18) * 0.72));
                    const svg = buildIconSvgNode(iconId, sizePx);
                    if (svg) badge.replaceChildren(svg);
                });
            })
            .catch(() => {})
            .finally(() => { iconCatalogLoading = null; });
    }

    function renderElementIcon(node, element, zoom, theme) {
        if (!node || !element?.iconId) return;
        ensureIconCatalogLoaded();
        const badge = document.createElement('span');
        badge.className = 'presentation-element-icon-badge';
        badge.dataset.iconId = element.iconId;
        badge.setAttribute('aria-hidden', 'true');
        const size = Math.max(12, Math.round(Math.min(28, Math.max(16, Math.min(element.width || 40, element.height || 40) * 0.45)) * (zoom || 1)));
        badge.style.position = 'absolute';
        badge.style.left = `${Math.round(8 * (zoom || 1))}px`;
        badge.style.top = `${Math.round(8 * (zoom || 1))}px`;
        badge.style.width = `${size}px`;
        badge.style.height = `${size}px`;
        badge.style.display = 'inline-flex';
        badge.style.alignItems = 'center';
        badge.style.justifyContent = 'center';
        badge.style.borderRadius = '6px';
        badge.style.border = `1px solid ${element.style?.color || theme?.colors?.primary || '#0F3D5E'}`;
        badge.style.color = element.style?.color || theme?.colors?.primary || '#0F3D5E';
        badge.style.fontSize = `${Math.max(9, Math.round(size * 0.5))}px`;
        badge.style.pointerEvents = 'none';
        const svg = buildIconSvgNode(element.iconId, Math.max(10, Math.round(size * 0.72)));
        if (svg) badge.appendChild(svg);
        else badge.textContent = '✦';
        node.appendChild(badge);
    }
    function renderEvidenceBadge(stage, slide) {
        if (!stage || !slide?.evidenceBadge?.status) return;
        const status = slide.evidenceBadge.status;
        const labels = { verified: '证据已核验', partial: '部分待补证', user_asserted: '用户陈述' };
        const chip = document.createElement('div');
        chip.className = `presentation-evidence-chip is-${status}`;
        chip.dataset.evidenceStatus = status;
        chip.style.position = 'absolute';
        chip.style.right = '10px';
        chip.style.bottom = '8px';
        chip.style.zIndex = '40';
        chip.style.padding = '2px 8px';
        chip.style.borderRadius = '999px';
        chip.style.fontSize = '11px';
        chip.style.fontWeight = '600';
        chip.style.pointerEvents = 'none';
        chip.style.background = status === 'verified' ? 'rgba(15,118,110,0.9)' : status === 'partial' ? 'rgba(217,119,6,0.92)' : 'rgba(71,85,105,0.88)';
        chip.style.color = '#FFFFFF';
        chip.textContent = labels[status] || status;
        stage.appendChild(chip);
    }
    window.Pivot.exposeModule('apps.presentations.canvas', {
        renderSlideList, renderImage, ensureThemeFonts, releaseThemeFonts,
        applyStagePattern, applyImageScrim, renderElementIcon, renderEvidenceBadge
    });
})();
