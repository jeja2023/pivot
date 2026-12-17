(function () {
    'use strict';

    function create({ API, state, html, esc, pdfHandoff, toast, confirmAction, requestJson, loadJobs, loadDetail }) {
        let orderedFiles = [];
        let planLoad, thumbnailLoad, planDocument, planRenderer, planSource;
        function readFiles() {
            return pdfHandoff()?.resolveFiles?.(state) || Array.from(document.getElementById('pdf-files-input')?.files || []);
        }

        function renderFileOrder() {
            const box = document.getElementById('pdf-input-order');
            if (!box) return;
            box.classList.toggle('hidden', orderedFiles.length < 2);
            html.setHtml(box, orderedFiles.map((file, index) => `<li draggable="true" data-pdf-file-index="${index}">${esc(file.name)}
                <button type="button" class="btn-secondary" data-pdf-file-move="-1" aria-label="前移第 ${index + 1} 个文件" ${index === 0 ? 'disabled' : ''}>前移</button>
                <button type="button" class="btn-secondary" data-pdf-file-move="1" aria-label="后移第 ${index + 1} 个文件" ${index + 1 === orderedFiles.length ? 'disabled' : ''}>后移</button></li>`).join(''));
        }

        function moveEntry(items, from, to) {
            if (!Number.isInteger(from) || !Number.isInteger(to) || !items[from] || !items[to] || from === to) return;
            items.splice(to, 0, items.splice(from, 1)[0]);
        }

        function bindOrdering(view) {
            let dragging;
            const entry = event => event.target.closest('[data-pdf-file-index],article[data-pdf-plan-index]');
            view.addEventListener('dragstart', event => {
                dragging = entry(event);
                if (dragging) event.dataTransfer?.setData('text/plain', 'PDF');
            });
            view.addEventListener('dragover', event => {
                if (dragging && entry(event)?.parentElement === dragging.parentElement) event.preventDefault();
            });
            view.addEventListener('dragend', () => { dragging = null; });
            view.addEventListener('drop', event => {
                const target = entry(event);
                if (!dragging || !target || target.parentElement !== dragging.parentElement) return;
                event.preventDefault();
                const from = dragging.dataset, to = target.dataset;
                dragging = null;
                if (from.pdfFileIndex !== undefined) {
                    moveEntry(orderedFiles, Number(from.pdfFileIndex), Number(to.pdfFileIndex));
                    renderFileOrder();
                } else if (from.pdfPlanIndex !== to.pdfPlanIndex) {
                    updatePagePlan(plan => moveEntry(plan, Number(from.pdfPlanIndex), Number(to.pdfPlanIndex)));
                }
            });
        }

        function clonePagePlan(plan) { return JSON.parse(JSON.stringify(Array.isArray(plan) ? plan : [])); }
        function planSourcePages() {
            if (planDocument) return Array.from({ length: planDocument.numPages }, (_, index) => ({ sourcePage: index + 1, rotation: 0, blank: false }));
            return (state.detail?.pages || []).map(page => ({ sourcePage: Number(page.pageNumber), rotation: 0, pageId: page.id, blank: false }));
        }
        function rememberPagePlan() {
            state.pagePlanHistory.push(clonePagePlan(state.pagePlan));
            if (state.pagePlanHistory.length > 20) state.pagePlanHistory.shift();
            state.pagePlanFuture = [];
        }
        function updatePagePlan(mutator) {
            rememberPagePlan();
            mutator(state.pagePlan);
            renderPagePlan();
        }
        function pagePlanItemImage(item) {
            if (item.blank) return '<div class="pdf-page-plan-blank" aria-label="空白页">空白页</div>';
            if (planDocument) return `<div class="pdf-page-plan-blank" data-source-page="${item.sourcePage}" data-rotation="${item.rotation}">加载第 ${item.sourcePage} 页…</div>`;
            return `<img src="${API}/pages/${encodeURIComponent(item.pageId || '')}/image" alt="源页 ${Number(item.sourcePage || 0)}" loading="lazy">`;
        }
        function renderPagePlan() {
            const list = document.getElementById('pdf-page-plan-list');
            const summary = document.getElementById('pdf-page-plan-summary');
            if (!list || !summary) return;
            const deleted = planSourcePages().length - new Set(state.pagePlan.filter(item => !item.blank).map(item => item.sourcePage)).size;
            summary.textContent = `当前输出 ${state.pagePlan.length} 页；删除 ${deleted} 页；草稿可撤销 ${state.pagePlanHistory.length} 步。`;
            const planCardsHtml = state.pagePlan.map((item, index) => `<article draggable="true" class="pdf-page-plan-card" data-pdf-plan-index="${index}">${pagePlanItemImage(item)}<div class="pdf-page-plan-card-info"><strong>${item.blank ? '空白页' : `源页 ${Number(item.sourcePage || 0)}`}</strong><small>${item.blank ? '将使用相邻页面尺寸' : `旋转 ${Number(item.rotation || 0)}°`}</small></div><div class="pdf-page-plan-card-actions"><button class="btn-secondary" type="button" data-pdf-plan-move="up" data-pdf-plan-index="${index}" ${index === 0 ? 'disabled' : ''}>前移</button><button class="btn-secondary" type="button" data-pdf-plan-move="down" data-pdf-plan-index="${index}" ${index === state.pagePlan.length - 1 ? 'disabled' : ''}>后移</button>${item.blank ? '' : `<button class="btn-secondary" type="button" data-pdf-plan-rotate data-pdf-plan-index="${index}">旋转</button>`}<button class="btn-danger-outline" type="button" data-pdf-plan-delete data-pdf-plan-index="${index}">删除</button></div></article>`).join('');
            const emptyPlanHtml = '<p class="doc-tool-empty-small">草稿不能为空。请关闭后重新打开页面工作区。</p>';
            thumbnailLoad?.abort();
            html.setHtml(list, planCardsHtml || emptyPlanHtml);
            if (planDocument) {
                thumbnailLoad = new AbortController();
                planRenderer.observeThumbnails(list, planDocument, thumbnailLoad.signal);
            }
        }
        function closePagePlan() {
            thumbnailLoad?.abort();
            planLoad?.abort();
            planDocument = null;
            planSource = null;
            document.getElementById('pdf-page-plan-panel')?.classList.add('hidden');
            document.getElementById('pdf-page-plan-list')?.replaceChildren();
        }

        async function askPassword(message) {
            const prompt = window.Pivot.legacy.showInputPrompt;
            if (!prompt) throw new Error('密码输入框未加载，请刷新后重试。');
            return prompt({ type: 'password', title: 'PDF 处理密码', message, required: true, trim: false, autocomplete: 'off' });
        }

        async function openPagePlanEditor() {
            closePagePlan();
            const id = state.activeJobId;
            const sourceId = document.getElementById('pdf-plan-source')?.value;
            const source = state.detail?.preflight?.files?.find(item => String(item.fileId) === sourceId);
            if (source) {
                const controller = new AbortController();
                planLoad = controller;
                const signal = controller.signal;
                const password = source.encrypted ? await askPassword('请输入所选原件的打开密码。') : '';
                if (password === null || signal.aborted) return;
                if (!window.Pivot.moduleApi?.('apps.pdfPreview')?.observeThumbnails) await window.Pivot.loadScriptOnce('/chat/apps-workbench-pdf-preview.js');
                const renderer = window.Pivot.moduleApi('apps.pdfPreview');
                const response = await apiFetch(`${API}/jobs/${encodeURIComponent(id)}/sources/${encodeURIComponent(sourceId)}/preview`, { signal });
                if (!response.ok) throw new Error('无法读取原件，请刷新任务后重试。');
                const doc = await renderer.load(await response.blob(), signal, password);
                if (signal.aborted || id !== state.activeJobId) { controller.abort(); return; }
                if (doc.numPages > 300) { controller.abort(); throw new Error('原件超过 300 页，请拆分后再编排。'); }
                planDocument = doc;
                planRenderer = renderer;
                planSource = source;
            }
            const previous = state.detail?.job?.config;
            state.pagePlan = previous?.operation === 'page_plan' && previous.pagePlan?.length
                ? clonePagePlan(previous.pagePlan) : planSourcePages();
            state.pagePlanHistory = [];
            state.pagePlanFuture = [];
            renderPagePlan();
            document.getElementById('pdf-page-plan-panel')?.classList.remove('hidden');
        }
        async function applyPagePlan() {
            if (!state.activeJobId || !state.pagePlan.length) { toast('页面编排草稿不能为空。', 'warning'); return; }
            const name = planSource?.originalName || '选定原件';
            if (!await confirmAction('创建页面编排版本', `将从“${name}”生成新版本。旧结果的脱敏、水印和表单填写不会应用到原件。确定继续吗？`)) return;
            const source = planSource;
            const jobId = state.activeJobId;
            const config = {
                operation: 'page_plan', mode: 'single', sourceFileId: source?.fileId, maxToolPages: 300,
                pagePlan: state.pagePlan.map(({ sourcePage, rotation, blank, width, height }) => ({ sourcePage, rotation, blank, width, height }))
            };
            const submitted = await submitVersion(jobId, 'reprocess', config, source);
            if (submitted) closePagePlan();
        }

        async function submitVersion(jobId, action, config, source) {
            const task = String(state.detail?.job?.id) === String(jobId) ? state.detail.job
                : state.jobs.find(item => String(item.id) === String(jobId));
            if (!task) throw new Error('任务已变化，请刷新后再试。');
            const body = { config };
            const requiresSource = source?.encrypted || task.config?.requiresPassword
                || state.detail?.job === task && state.detail.preflight?.files?.some(item => item.encrypted)
                || /文件已加密|原始文件密码|PDF 密码/.test(task.errorMessage || '');
            if (requiresSource) {
                body.password = await askPassword('请输入原始 PDF 的打开密码，仅用于本次任务。');
                if (body.password === null) return false;
            }
            if ((config?.operation || task.config?.operation) === 'protect') {
                body.outputPassword = await askPassword('请设置新副本的打开密码。');
                if (body.outputPassword === null) return false;
                body.ownerPassword = await askPassword('请设置新副本的管理密码。');
                if (body.ownerPassword === null) return false;
            }
            const created = await requestJson(`${API}/jobs/${encodeURIComponent(jobId)}/${action}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
            toast('已创建新的处理版本，旧结果已保留。', 'success');
            state.page = 1;
            state.status = '';
            document.getElementById('pdf-status-filter').value = '';
            await loadJobs({ keepActive: false });
            if (created.job?.id) await loadDetail(created.job.id, { silent: true });
            return true;
        }

        async function retryJob(jobId) {
            return submitVersion(jobId, 'retry');
        }

        async function reprocessJob(jobId) {
            if (!await confirmAction('再次处理 PDF', '将使用原件创建新版本，当前结果会保留。确定继续吗？')) return;
            return submitVersion(jobId, 'reprocess');
        }


        function bind(view) {
            bindOrdering(view);
            view.addEventListener('click', event => {
                const closest = selector => event.target.closest(selector);
                const fileMove = closest('[data-pdf-file-move]');
                if (fileMove) {
                    const index = Number(fileMove.closest('[data-pdf-file-index]').dataset.pdfFileIndex);
                    const next = index + Number(fileMove.dataset.pdfFileMove);
                    moveEntry(orderedFiles, index, next);
                    renderFileOrder();
                    const row = view.querySelector(`[data-pdf-file-index="${next}"]`);
                    (row?.querySelector(`[data-pdf-file-move="${fileMove.dataset.pdfFileMove}"]:enabled`) || row?.querySelector('button:enabled'))?.focus();
                    return;
                }
                if (closest('[data-pdf-close-page-plan]')) return void closePagePlan();
                if (closest('[data-pdf-open-page-plan]')) return void openPagePlanEditor().catch(error => {
                    const isPasswordError = error.name === 'PasswordException';
                    if (error.name !== 'AbortError') toast(isPasswordError ? '原件密码不正确，请重试。' : error.message, 'error');
                });
                if (closest('[data-pdf-plan-undo]')) { if (state.pagePlanHistory.length) { state.pagePlanFuture.push(clonePagePlan(state.pagePlan)); state.pagePlan = state.pagePlanHistory.pop(); renderPagePlan(); } return; }
                if (closest('[data-pdf-plan-redo]')) { if (state.pagePlanFuture.length) { state.pagePlanHistory.push(clonePagePlan(state.pagePlan)); state.pagePlan = state.pagePlanFuture.pop(); renderPagePlan(); } return; }
                if (closest('[data-pdf-plan-blank]') && state.pagePlan.length >= 300) return void toast('页面编排最多支持 300 页。', 'warning');
                if (closest('[data-pdf-plan-blank]')) return void updatePagePlan(plan => plan.push({ blank: true, sourcePage: 0, rotation: 0 }));
                if (closest('[data-pdf-plan-apply]')) return void applyPagePlan().catch(error => toast(error.message || '页面编排创建失败。', 'error'));
                const move = closest('[data-pdf-plan-move]'); if (move) return void updatePagePlan(plan => { const index = Number(move.dataset.pdfPlanIndex); const target = move.dataset.pdfPlanMove === 'up' ? index - 1 : index + 1; if (Number.isInteger(index) && target >= 0 && Boolean(plan[target])) [plan[index], plan[target]] = [plan[target], plan[index]]; });
                const rotatePlan = closest('[data-pdf-plan-rotate]'); if (rotatePlan) return void updatePagePlan(plan => { const item = plan[Number(rotatePlan.dataset.pdfPlanIndex)]; if (item) item.rotation = (Number(item.rotation || 0) + 90) % 360; });
                const deletePlan = closest('[data-pdf-plan-delete]'); if (deletePlan) return void updatePagePlan(plan => { const index = Number(deletePlan.dataset.pdfPlanIndex); if (plan.length > 1 && Number.isInteger(index)) plan.splice(index, 1); else toast('页面编排不能删除为零页。', 'warning'); });
            });
        }

        function selectFiles(files = readFiles()) {
            orderedFiles = [...files];
            renderFileOrder();
        }

        return {
            bind, selectFiles, closePagePlan, retryJob, reprocessJob,
            files: () => orderedFiles.length ? orderedFiles : readFiles()
        };
    }

    window.Pivot.exposeModule('apps.pdfOrganizer', { create });
})();
