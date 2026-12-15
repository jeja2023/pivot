(function () {
    'use strict';

    async function load(blob, signal) {
        const revision = typeof APP_VERSION === 'string' ? encodeURIComponent(APP_VERSION) : 'dev';
        const pdfjs = await import('/common/vendor/pdfjs/pdf.mjs?v=' + revision);
        pdfjs.GlobalWorkerOptions.workerSrc = '/common/vendor/pdfjs/pdf.worker.mjs?v=' + revision;
        const data = new Uint8Array(await blob.arrayBuffer());
        signal?.throwIfAborted();
        const task = pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true });
        const destroy = () => { void task.destroy().catch(() => {}); };
        signal?.addEventListener('abort', destroy, { once: true });
        try {
            return await task.promise;
        } catch (error) {
            signal?.removeEventListener('abort', destroy);
            if (!signal?.aborted) destroy();
            throw error;
        }
    }

    async function renderPage(pdf, number, width, label, signal) {
        const page = await pdf.getPage(number);
        let render;
        const cancel = () => render.cancel();
        try {
            signal?.throwIfAborted();
            const base = page.getViewport({ scale: 1 });
            const scale = Math.min(1.7, Math.max(0.5, width / base.width), 4096 / Math.max(base.width, base.height));
            const viewport = page.getViewport({ scale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            canvas.setAttribute('role', 'img');
            canvas.setAttribute('aria-label', label);
            render = page.render({ canvasContext: canvas.getContext('2d'), viewport });
            signal?.addEventListener('abort', cancel, { once: true });
            await render.promise;
            return canvas;
        } finally {
            signal?.removeEventListener('abort', cancel);
            page.cleanup();
        }
    }

    window.Pivot.exposeModule('apps.pdfPreview', { load, renderPage });
})();
