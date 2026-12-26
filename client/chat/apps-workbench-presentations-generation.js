(function () {
    'use strict';
    const API = '/api/apps/presentations';
    const byId = id => document.getElementById(id);

    function create(state, { requestJson, beginAiRequest, endAiRequest, aiJsonOptions, isAiAbort, loadDocuments, openPresentation,
        flush, requireModel, toast, activeSlide, canEdit, formatChangeImpact, recordHistory, renderEditor, startFreeLayout, editorTarget, switchPanel, renderIssues, resumeDelivery }) {
        let draftPlan;
        async function openDraft(id) {
            byId('presentation-create-modal')?.classList.add('hidden');
            await loadDocuments();
            await openPresentation(id);
        }

        async function generateSlides(outline, { button = byId('presentation-create-submit-btn'), controller = beginAiRequest(), isCurrent = () => true, freeLayout } = {}) {
            const pending = state.pendingCreate;
            const outlineKey = JSON.stringify(outline);
            if (!pending.draftId || draftPlan?.pending !== pending || draftPlan.outlineKey !== outlineKey) {
                pending.draftId = 'pptgen_' + Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
                draftPlan = { pending, outlineKey };
            }
            const draftId = pending.draftId;
            button.disabled = true; button.textContent = '正在生成页面…';
            try {
                const title = String(outline.title || pending.topic).slice(0, 155) + '-初稿';
                const request = { ...pending, outline, title };
                const data = await requestJson(API + '/ai/slides', aiJsonOptions(request, controller, '-pages'));
                if (controller.signal.aborted || state.pendingCreate !== pending || !isCurrent()) return;
                await openDraft(data.draftId);
                const warning = data.warnings?.find(Boolean);
                toast(warning || '演示初稿已生成并保存。', warning ? 'warning' : 'success');
                if (freeLayout && !controller.signal.aborted && state.active?.id === data.draftId && isCurrent()) startFreeLayout?.(freeLayout);
            } catch (error) {
                if (isAiAbort(error, controller)) { toast('AI 页面生成已取消。', 'warning'); return; }
                if (state.pendingCreate !== pending || !isCurrent()) return;
                if (error.code === 'PRESENTATION_GENERATION_PLAN_CHANGED') {
                    delete pending.draftId;
                    toast('原草稿已按旧大纲保存。再次点击“生成页面”可按当前大纲新建草稿。', 'warning');
                    return;
                }
                const partial = await requestJson(API + '/' + encodeURIComponent(draftId)).catch(() => null);
                if (controller.signal.aborted || state.pendingCreate !== pending || !isCurrent()) return;
                if (!partial?.presentation) throw error;
                await openDraft(draftId);
                toast(error.message + ' 已生成页面已保存，可补齐缺页。', 'warning');
            } finally {
                endAiRequest(controller);
                button.disabled = false; button.textContent = '生成初稿';
            }
        }

        async function fillMissingPages({ allowTextFallback = false } = {}) {
            const id = state.active?.id;
            if (!id || !state.active.generation?.pending.length) return;
            if (state.active.generation.native) return resumeDelivery();
            if (allowTextFallback && (!await window.Pivot.legacy.showConfirm?.('缺图页面改用正文',
                '仅在待补页缺少版式所需图片时改用正文。已完成页面、图表和表格要求保留。') || state.active?.id !== id)) return;
            const model = requireModel();
            if (!model || !await flush() || state.active?.id !== id) return;
            const button = byId('presentation-fill-missing-btn'), fallback = byId('presentation-fill-text-btn'), controller = beginAiRequest();
            button.disabled = true; button.textContent = '正在补齐…';
            if (fallback) fallback.disabled = true;
            try {
                await requestJson(API + '/' + encodeURIComponent(id) + '/ai/fill-missing', aiJsonOptions({ model, ...(allowTextFallback ? { allowTextFallback: true } : {}) }, controller));
                if (!controller.signal.aborted && state.active?.id === id) await openPresentation(id);
                if (!controller.signal.aborted) toast('缺页已补齐并保存。');
            } catch (error) {
                if (!isAiAbort(error, controller)) {
                    if (state.active?.id === id && !state.dirty) await openPresentation(id).catch(() => {});
                    toast(error.message + ' 已保存的页面可继续编辑。', 'warning');
                }
            } finally {
                endAiRequest(controller);
                button.disabled = false; button.textContent = '补齐缺页';
                if (fallback) fallback.disabled = false;
            }
        }

        function nextPresentationElementId(prefix, index) {
            return prefix + '_' + Date.now() + '_' + index + '_' + Math.random().toString(36).slice(2, 7);
        }
        async function continuePresentation() {
            const content = state.active?.content; const current = activeSlide();
            if (!content || !current || !canEdit()) return;
            const target = editorTarget();
            const model = requireModel(); if (!model) return;
            const rawCount = await window.Pivot.legacy.showInputPrompt?.({ title: '继续生成页面', message: '新增页数（1–10）', value: '1', required: true, width: 420 });
            if (!rawCount || !target()) return;
            const additionalSlideCount = Math.max(1, Math.min(Number.parseInt(rawCount, 10) || 1, 10));
            const instruction = byId('presentation-ai-instruction')?.value.trim() || '延续当前结构补充后续内容。';
            const button = byId('presentation-ai-continue-btn'); const controller = beginAiRequest();
            button?.setAttribute('disabled', ''); if (button) button.textContent = '正在生成…';
            try {
                const data = await requestJson(API + '/ai/continue', aiJsonOptions({
                    title: content.title, topic: content.title, templateId: content.template?.id, templateVersion: content.template?.version,
                    aspectRatio: content.aspectRatio, productionProfile: content.metadata?.productionProfile,
                    model, presentation: content, additionalSlideCount, instruction, materials: content.sources || []
                }, controller));
                if (!target() || controller.signal.aborted) return;
                const generated = data.proposal?.presentation?.slides || [];
                if (generated.length !== additionalSlideCount) throw new Error('AI 未返回请求数量的新增页面。');
                const accepted = await window.Pivot.legacy.showConfirm?.('插入 AI 新增页面', '将把 ' + generated.length + ' 页插入当前页之后；可通过“撤销”恢复。');
                if (!accepted || !target() || controller.signal.aborted) return;
                const insertionIndex = content.slides.findIndex(item => item.id === current.id) + 1;
                const inserted = generated.map((slide, slideIndex) => ({
                    ...slide,
                    id: nextPresentationElementId('slide', slideIndex),
                    index: insertionIndex + slideIndex,
                    elements: (slide.elements || []).map(element => ({ ...element }))
                }));
                content.slides.splice(insertionIndex, 0, ...inserted); content.slides.forEach((slide, index) => { slide.index = index; });
                state.selectedSlideId = inserted[0]?.id || state.selectedSlideId; state.selectedElementId = ''; state.selectedElementIds = []; recordHistory(); renderEditor(); toast('已插入 ' + inserted.length + ' 页 AI 内容。');
            } catch (error) {
                if (isAiAbort(error, controller)) { toast('AI 继续生成已取消。', 'warning'); return; }
                throw error;
            } finally { endAiRequest(controller); button?.removeAttribute('disabled'); if (button) button.textContent = '继续生成页面'; }
        }
        async function runAiContentValidation() {
            if (!state.active) return;
            const target = editorTarget(false);
            const model = requireModel(); if (!model) return;
            const button = byId('presentation-ai-validate-btn'); const controller = beginAiRequest();
            button?.setAttribute('disabled', ''); if (button) button.textContent = '正在检查…';
            try {
                if (!await flush() || !target()) return;
                const unchanged = editorTarget();
                const data = await requestJson(API + '/ai/validate', aiJsonOptions({ model, presentation: state.active?.content, materials: [] }, controller));
                if (!unchanged() || controller.signal.aborted) return;
                const deterministic = state.active?.validation?.issues || [];
                const aiIssues = (data.validation?.issues || []).map(issue => ({ ...issue, level: issue.severity === 'blocking' ? 'blocking' : issue.severity === 'warning' ? 'warning' : 'info', message: 'AI 内容检查：' + (issue.message || '发现待核实问题') }));
                const assumptions = (data.validation?.assumptions || []).map((text, index) => ({ level: 'warning', code: 'AI_ASSUMPTION_' + index, slideId: '', elementId: '', message: 'AI 待核实假设：' + text, suggestion: '补充来源或人工确认。' }));
                const level = aiIssues.some(issue => issue.level === 'blocking') ? 'blocked' : aiIssues.some(issue => issue.level === 'warning') || assumptions.length ? 'warning' : (state.active.validation?.status || 'passed');
                state.active.validation = { ...(state.active.validation || {}), status: level, issues: [...deterministic, ...aiIssues, ...assumptions], aiValidation: { status: data.validation?.status || 'passed', checkedAt: new Date().toISOString() } };
                switchPanel('issues'); renderIssues(); toast(aiIssues.length || assumptions.length ? 'AI 内容检查发现 ' + (aiIssues.length + assumptions.length) + ' 项待处理事项。' : 'AI 内容检查未发现新增问题。', aiIssues.some(issue => issue.level === 'blocking') ? 'warning' : 'success');
            } catch (error) {
                if (isAiAbort(error, controller)) { toast('AI 内容检查已取消。', 'warning'); return; }
                throw error;
            } finally { endAiRequest(controller); button?.removeAttribute('disabled'); if (button) button.textContent = 'AI 内容检查'; }
        }
        async function rewriteCurrentSlide() {
            const slide = activeSlide();
            if (!slide || !state.active?.content || !canEdit() || slide.review?.status === 'approved') return;
            const presentationId = state.active.id, epoch = state.activeEpoch;
            const instruction = byId('presentation-ai-instruction')?.value.trim();
            if (!instruction) { toast('请先输入改写要求。', 'error'); return; }
            const model = requireModel();
            if (!model) return;
            let snapshot;
            const controller = beginAiRequest(), button = byId('presentation-ai-rewrite-btn');
            const rewriteTargetIsCurrent = () => state.active?.id === presentationId && state.activeEpoch === epoch && !controller.signal.aborted
                && activeSlide()?.id === slide.id && (!snapshot || JSON.stringify(activeSlide()) === snapshot) && canEdit();
            if (button) { button.disabled = true; button.textContent = '正在生成建议…'; }
            try {
                if (!await flush() || !rewriteTargetIsCurrent()) return;
                snapshot = JSON.stringify(activeSlide());
                const { title, sources } = state.active.content;
                const data = await requestJson(API + '/ai/rewrite', aiJsonOptions({
                    presentationId, title, topic: title, model, slide: { id: slide.id }, instruction, materials: sources || []
                }, controller));
                if (!rewriteTargetIsCurrent()) return;
                const proposed = data.proposal?.presentation?.slides?.[0];
                if (!proposed) throw new Error('AI 未返回可用页面。');
                const accepted = await window.Pivot.legacy.showConfirm?.('应用 AI 页面建议',
                    (formatChangeImpact(data.changeImpact) || 'AI 将替换当前页面内容。') + ' 你可以通过“撤销”恢复原页面。');
                if (!accepted || !rewriteTargetIsCurrent()) return;
                const index = state.active.content.slides.findIndex(item => item.id === slide.id);
                state.active.content.slides[index] = { ...proposed, id: slide.id, index };
                state.selectedElementId = '';
                recordHistory();
                renderEditor();
                toast('已应用 AI 页面建议。');
            } catch (error) {
                if (!isAiAbort(error, controller)) throw error;
                toast('AI 页面改写已取消。', 'warning');
            } finally {
                endAiRequest(controller);
                if (button) { button.disabled = false; button.textContent = 'AI 改写当前页'; }
            }
        }

        function renderProgress() {
            const remaining = state.active.generation?.pending || [];
            const status = byId('presentation-generation-progress');
            if (status) {
                const progress = state.active.generation;
                status.classList.toggle('hidden', !remaining.length && !progress?.native);
                status.textContent = progress?.native ? (remaining.length ? '部分草稿 ' + progress.completed + '/' + progress.total
                    : progress.native.issues ? '待核对 ' + progress.native.issues + ' 项' : '已齐稿 ' + progress.total + ' 页')
                    : remaining.length ? `待补齐 ${remaining.length} 页` : '';
                status.title = remaining.map(page => page.title).join('、');
            }
            byId('presentation-fill-missing-btn')?.classList.toggle('hidden', !remaining.length || state.active.isOwner === false);
            const fallback = byId('presentation-fill-text-btn');
            if (fallback) {
                fallback.classList.toggle('hidden', !remaining.length || state.active.isOwner === false || Boolean(state.active.generation?.native));
                fallback.onclick = () => fillMissingPages({ allowTextFallback: true }).catch(error => toast(error.message, 'error'));
            }
            return Boolean(remaining.length);
        }

        return { continuePresentation, runAiContentValidation, generateSlides, openDraft, fillMissingPages, rewriteCurrentSlide, renderProgress };
    }

    window.Pivot?.exposeModule?.('apps.presentations.generation', { create });
})();
