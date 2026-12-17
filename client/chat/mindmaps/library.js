(function () {
    'use strict';
    const $ = id => document.getElementById(id);
    function create({ state }) {
        let observer;
        let controller;
        const urls = new Set();
        function stop() {
            observer?.disconnect();
            observer = null;
            controller?.abort();
            for (const url of urls) URL.revokeObjectURL(url);
            urls.clear();
        }
        function thumbnails(rows) {
            if (!rows.length || $('mindmap-library').classList.contains('hidden')) return;
            const userId = state.userId;
            controller = new AbortController();
            const { signal } = controller;
            const queue = [];
            let running = 0;
            const current = element => !signal.aborted && element.isConnected && state.userId === userId;
            async function load(image) {
                try {
                    const response = await window.Pivot.legacy.apiFetch(`/api/apps/mindmaps/${encodeURIComponent(image.dataset.artifactId)}/thumbnail`, { signal, cache: 'no-store' });
                    if (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/png')) throw new Error('缩略图不可用');
                    const blob = await response.blob();
                    if (!current(image)) return;
                    const url = URL.createObjectURL(blob);
                    urls.add(url);
                    image.onerror = () => image.remove();
                    image.src = url;
                } catch (_) { if (current(image)) image.remove(); }
            }
            function pump() {
                while (queue.length && running < 3 && !signal.aborted) {
                    const image = queue.shift();
                    if (!current(image)) continue;
                    running++;
                    void load(image).finally(() => { running--; pump(); });
                }
            }
            if (globalThis.IntersectionObserver) {
                observer = new globalThis.IntersectionObserver(entries => {
                    if (signal.aborted) return;
                    for (const entry of entries) {
                        if (!entry.isIntersecting) continue;
                        observer.unobserve(entry.target);
                        queue.push(entry.target);
                    }
                    pump();
                }, { root: $('mindmap-documents').closest('.table-container') });
            }
            const cells = $('mindmap-documents').querySelectorAll('.mm-table-title-cell');
            rows.forEach((row, index) => {
                if (row.deleted || !cells[index]) return;
                const image = document.createElement('img');
                image.className = 'mindmap-thumbnail';
                image.alt = ''; image.width = 56; image.height = 35;
                image.dataset.artifactId = row.id;
                cells[index].prepend(image);
                if (observer) observer.observe(image);
                else queue.push(image);
            });
            pump();
        }
        function closeMenu() {
            $('xmind-export-menu').classList.add('hidden');
            $('xmind-export-btn').setAttribute('aria-expanded', 'false');
            $('xmind-export-dropdown').classList.remove('is-open');
        }
        function bindPanels() {
            const narrow = window.matchMedia('(max-width: 768px)');
            const panels = [
                [$('xmind-toggle-outline'), $('xmind-outline-panel')],
                [$('xmind-toggle-inspector'), $('xmind-inspector')]
            ];
            function set([button, panel], open) {
                panel.classList.toggle('is-collapsed', !open);
                button.classList.toggle('is-active', open);
                button.setAttribute('aria-expanded', String(open));
                button.setAttribute('aria-controls', panel.id);
            }
            const reset = () => panels.forEach(pair => set(pair, !narrow.matches));
            reset(); narrow.addEventListener('change', reset);
            for (const pair of panels) {
                pair[0].addEventListener('click', () => {
                    if (narrow.matches) for (const other of panels) if (other !== pair) set(other, false);
                    set(pair, pair[1].classList.contains('is-collapsed'));
                });
            }
            $('mindmap-canvas').addEventListener('pointerdown', () => { if (narrow.matches) reset(); });
            $('mindmap-editor').addEventListener('keydown', event => {
                if (event.key !== 'Escape' || event.defaultPrevented) return;
                if (!$('xmind-export-menu').classList.contains('hidden')) {
                    closeMenu(); $('xmind-export-btn').focus();
                } else if (narrow.matches) {
                    const open = panels.find(pair => !pair[1].classList.contains('is-collapsed'));
                    if (open) { reset(); open[0].focus(); }
                }
            });
        }
        return { stop, thumbnails, closeMenu, bindPanels };
    }
    window.Pivot.exposeModule('mindmaps.library', { create });
})();
