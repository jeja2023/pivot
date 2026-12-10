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
            const heading = slide.elements.find(element => element.visible !== false && element.type === 'text' && Number(element.style?.fontSize || 0) >= 24);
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
    async function ensureThemeFonts(state, request, renderStage) {
        const content = state.active?.content; if (!content?.theme?.fontAssets || typeof FontFace === 'undefined') return;
        const id = state.active.id; const epoch = state.activeEpoch || 0;
        const current = () => state.active?.id === id && (state.activeEpoch || 0) === epoch;
        for (const [kind, ref] of Object.entries(content.theme.fontAssets)) {
            if (!ref || state.fontFaceUrls.has(ref)) continue;
            try {
                const response = await request('/api/apps/presentations/assets/content/by-ref?ref=' + encodeURIComponent(ref) + '&presentationId=' + encodeURIComponent(state.active?.id || ''));
                if (!response.ok) continue;
                if (!current()) return;
                const url = URL.createObjectURL(await response.blob()); const family = kind === 'heading' ? content.theme.fonts.heading : content.theme.fonts.body;
                const font = new FontFace(family, 'url(' + JSON.stringify(url) + ')'); await font.load();
                if (!current()) { URL.revokeObjectURL(url); return; }
                document.fonts.add(font); state.fontFaceUrls.set(ref, url); renderStage();
            } catch (_) { }
        }
    }
    window.Pivot.exposeModule('apps.presentations.canvas', { renderSlideList, renderImage, ensureThemeFonts });
})();
