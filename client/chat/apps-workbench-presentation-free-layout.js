(function () {
    'use strict';

    const byId = id => document.getElementById('presentation-free-layout-' + id);
    const movableTypes = new Set(['text', 'image', 'shape', 'diagram', 'table', 'chart']);
    const eligible = slide => slide?.review?.status !== 'approved' && slide?.elements.some(element => !element.locked && element.visible !== false && movableTypes.has(element.type));

    function create(state, { requestJson, jsonOptions, switchPanel, canEdit, flush, recordHistory, renderEditor, toast }) {
        let session, controller, viewed;
        const activeSlide = () => state.active?.content?.slides.find(slide => slide.id === state.selectedSlideId);
        const matchesDocument = () => session?.id === state.active?.id && session?.sequence === state.openSequence;
        const design = () => JSON.stringify([state.active?.content?.aspectRatio, state.active?.content?.theme, state.active?.content?.metadata?.productionProfile]);
        const matchingPage = (id, entry) => matchesDocument() && canEdit() && entry.design === design()
            && entry.snapshot === JSON.stringify(state.active.content.slides.find(slide => slide.id === id));

        function render() {
            const visible = Boolean(session && matchesDocument());
            byId('open')?.classList.toggle('hidden', !visible);
            byId('results')?.classList.toggle('hidden', !visible);
            if (!visible) return;
            const entries = [...session.pages.values()];
            const remaining = entries.filter(entry => ['pending', 'working'].includes(entry.status)).length;
            const completed = entries.filter(entry => ['candidate', 'applied'].includes(entry.status)).length;
            const selected = activeSlide();
            const entry = session.pages.get(selected?.id);
            const candidateAvailable = entry?.status === 'candidate' && matchingPage(selected.id, entry);
            byId('progress').textContent = remaining ? `正在自由排版，已处理 ${entries.length - remaining} / ${entries.length} 页`
                : `自由排版已结束，${completed} 页获得候选，${entries.length - completed} 页沿用原版式`;
            const message = { pending: '本页等待排版。', working: '正在为本页生成排版候选。', applied: '本页已应用候选版式。',
                retained: '本页沿用原版式。' };
            byId('page-status').textContent = !entry ? '本页未参加自由排版。' : entry.status === 'candidate'
                ? candidateAvailable ? '本页有可对比的候选版式。' : '页面已修改，旧候选已过期。'
                : [message[entry.status], entry.reason].filter(Boolean).join(' ');
            byId('preview').classList.toggle('hidden', !candidateAvailable);
            byId('retry').classList.toggle('hidden', Boolean(controller) || !canEdit() || !eligible(selected) || candidateAvailable);
            byId('stop').classList.toggle('hidden', !controller);
            if (viewed && (viewed.id !== selected?.id || !candidateAvailable || viewed.entry !== entry)) closePreview();
        }

        function closePreview() {
            const dialog = byId('dialog');
            viewed = null;
            if (dialog?.open) dialog.close();
            byId('original')?.removeAttribute('src');
            byId('candidate')?.removeAttribute('src');
        }

        function preview() {
            const id = activeSlide()?.id;
            const entry = session?.pages.get(id);
            if (entry?.status !== 'candidate' || !matchingPage(id, entry)) return;
            viewed = { id, entry };
            byId('original').src = entry.previews.original;
            byId('candidate').src = entry.previews.candidate;
            byId('dialog').showModal();
        }

        function decide(apply) {
            if (!viewed) return;
            const { id, entry } = viewed;
            closePreview();
            if (!matchingPage(id, entry)) { render(); return; }
            session.pages.set(id, { status: apply ? 'applied' : 'retained' });
            if (apply) {
                const index = state.active.content.slides.findIndex(slide => slide.id === id);
                state.active.content.slides[index] = entry.candidate;
                recordHistory();
                renderEditor();
                toast('已应用本页版式，可撤销。');
            } else {
                render();
            }
            byId('open')?.focus();
        }

        async function run(ids, model, instruction) {
            if (!ids.length || controller || !matchesDocument()) { render(); return; }
            const running = controller = new AbortController();
            const currentSession = session;
            try {
                for (const id of ids) {
                    if (running.signal.aborted || !matchesDocument()) break;
                    const entry = currentSession.pages.get(id);
                    if (!matchingPage(id, entry)) {
                        currentSession.pages.set(id, { status: 'retained', reason: '页面已有修改。' });
                        continue;
                    }
                    entry.status = 'working';
                    render();
                    const body = { freeLayout: true, presentationId: currentSession.id, presentationVersion: Number(state.active.version), model, instruction, slide: JSON.parse(entry.snapshot) };
                    try {
                        const result = await requestJson('/api/apps/presentations/layout-variants', { ...jsonOptions(body), signal: running.signal });
                        if (running.signal.aborted || !matchesDocument()) break;
                        const candidate = result.variants?.[0]?.slide;
                        const validPreviews = [result.previews?.original, result.previews?.candidate].every(image => typeof image === 'string' && image.startsWith('data:image/webp;base64,'));
                        if (candidate?.id === id && validPreviews && matchingPage(id, entry)) {
                            Object.assign(entry, { status: 'candidate', candidate, previews: result.previews });
                        } else {
                            currentSession.pages.set(id, { status: 'retained', reason: matchingPage(id, entry) ? result.reason : '页面已有修改。' });
                        }
                    } catch (error) {
                        if (running.signal.aborted || !matchesDocument()) break;
                        currentSession.pages.set(id, { status: 'retained', reason: error.status === 409 ? '页面已有修改或已批准。' : '未完成模型排版，可重试本页。' });
                    }
                }
            } finally {
                if (controller === running) {
                    controller = null;
                    for (const id of ids) {
                        const entry = currentSession.pages.get(id);
                        if (['pending', 'working'].includes(entry.status)) currentSession.pages.set(id, { status: 'retained', reason: '自由排版已停止。' });
                    }
                    render();
                }
            }
        }

        function queue(slide) {
            session.pages.set(slide.id, { status: 'pending', snapshot: JSON.stringify(slide), design: design() });
            return slide.id;
        }

        function start({ model, instruction }) {
            if (!state.active?.content || !model || !canEdit()) return;
            leave();
            session = { id: state.active.id, sequence: state.openSequence, model, instruction, pages: new Map() };
            const ids = state.active.content.slides.filter(eligible).map(queue);
            switchPanel('ai');
            return run(ids, model, instruction);
        }

        async function retry() {
            const id = activeSlide()?.id;
            if (controller || !matchesDocument() || !canEdit() || !eligible(activeSlide()) || !await flush()) return;
            if (controller || !matchesDocument() || activeSlide()?.id !== id || !canEdit() || !eligible(activeSlide())) return;
            const model = document.getElementById('presentation-ai-model')?.value || session.model;
            const instruction = document.getElementById('presentation-ai-instruction')?.value.trim() || session.instruction;
            await run([queue(activeSlide())], model, instruction);
        }

        function leave() {
            controller?.abort();
            controller = null;
            session = null;
            closePreview();
            render();
        }

        function bind() {
            byId('open').onclick = () => switchPanel('ai');
            byId('preview').onclick = preview;
            byId('retry').onclick = () => void retry().catch(error => toast(error.message, 'error'));
            byId('stop').onclick = () => controller?.abort();
            byId('close').onclick = closePreview;
            byId('dialog').oncancel = event => { event.preventDefault(); closePreview(); };
            byId('discard').onclick = () => decide(false);
            byId('apply').onclick = () => decide(true);
        }

        return { start, leave, render, bind };
    }

    window.Pivot?.exposeModule?.('apps.presentations.freeLayout', { create });
})();
