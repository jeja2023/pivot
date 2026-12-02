(function () {
    'use strict';

    const API = '/api/apps/presentations';
    const byId = id => document.getElementById(id);

    function toggleHidden(element, hidden) {
        element?.classList.toggle('hidden', hidden);
    }

    function text(id, value) {
        const element = byId(id);
        if (element) element.textContent = value;
    }

    function createNode(tag, className, value = '') {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (value) element.textContent = value;
        return element;
    }

    function outlineRows(outline) {
        if (Array.isArray(outline?.outline)) return outline.outline.flatMap((section, sectionIndex) => (section?.slides || []).map((slide, slideIndex) => ({ section, sectionIndex, slide, slideIndex })));
        return (outline?.slides || []).map((slide, slideIndex) => ({ section: null, sectionIndex: -1, slide, slideIndex }));
    }

    function create(state, helpers) {
        let review = null;

        function setCreateView(reviewing) {
            toggleHidden(byId('presentation-create-fields'), reviewing);
            toggleHidden(byId('presentation-outline-review'), !reviewing);
            toggleHidden(byId('presentation-create-submit-btn'), reviewing);
            toggleHidden(byId('presentation-outline-confirm-btn'), !reviewing);
            toggleHidden(byId('presentation-create-back-to-form-btn'), !reviewing);
            text('presentation-create-title', reviewing ? '确认演示大纲' : 'AI 创建演示文稿');
            text('presentation-create-subtitle', reviewing ? '请核对并调整大纲；确认后才会生成页面。' : '先生成可调整的大纲，确认后再生成页面。');
            text('presentation-create-actions-tip-text', reviewing ? '确认后会分批保存页面；生成中断时可在文稿库补齐缺页。' : '先确认大纲，再生成可逐页查看、修改并下载的初稿。');
        }

        function setBusy(button, label) {
            if (!button) return () => {};
            const previous = button.textContent;
            button.disabled = true;
            button.textContent = label;
            toggleHidden(byId('presentation-create-stop-btn'), false);
            return () => {
                button.disabled = false;
                button.textContent = previous;
                toggleHidden(byId('presentation-create-stop-btn'), true);
            };
        }

        function defaultRequest() {
            const templateId = byId('presentation-create-template')?.value || helpers.defaultTemplateId();
            const topic = byId('presentation-create-topic')?.value.trim() || '';
            return {
                productionProfile: window.Pivot.moduleApi('apps.presentations.goals').read('presentation-create'),
                topic,
                title: topic,
                pageCount: byId('presentation-create-pages')?.value || 8,
                audience: byId('presentation-create-audience')?.value || '',
                purpose: byId('presentation-create-purpose')?.value || '',
                duration: byId('presentation-create-duration')?.value ? byId('presentation-create-duration').value + ' 分钟' : '',
                language: byId('presentation-create-language')?.value || 'zh-CN',
                style: byId('presentation-create-style')?.value || '',
                templateId,
                templateVersion: helpers.templateById(templateId)?.version,
                model: helpers.getModelId(),
                needsCharts: Boolean(byId('presentation-create-needs-charts')?.checked),
                retainSourceRefs: Boolean(byId('presentation-create-retain-sources')?.checked),
                mustInclude: byId('presentation-create-must-include')?.value.trim() || '',
                prohibitedContent: byId('presentation-create-prohibited-content')?.value.trim() || '',
                materials: byId('presentation-create-material')?.value.trim() ? [{
                    id: 'source_1', title: '用户提供的材料', type: '用户输入', locator: '创建表单中的材料文本', text: byId('presentation-create-material').value.trim()
                }] : []
            };
        }

        function renderReview() {
            const outline = review?.outline;
            const host = byId('presentation-outline-review-body');
            if (!outline || !host) return;
            host.replaceChildren();
            const titleField = createNode('label', 'presentation-outline-review-title-field');
            titleField.append(createNode('span', 'modal-form-label', '演示文稿标题'));
            const titleInput = createNode('input', 'form-input');
            titleInput.id = 'presentation-outline-title';
            titleInput.maxLength = 160;
            titleInput.value = String(outline.title || review.request.title || review.request.topic || '');
            titleField.appendChild(titleInput);
            host.appendChild(titleField);

            let index = 0;
            for (const row of outlineRows(outline)) {
                index++;
                const card = createNode('section', 'presentation-outline-review-slide');
                const heading = createNode('div', 'presentation-outline-review-slide-head');
                heading.append(createNode('strong', '', `第 ${index} 页`), createNode('span', '', row.section?.section || '未分组'));
                const remove = createNode('button', 'btn-secondary presentation-outline-review-remove', '删除本页');
                remove.type = 'button';
                remove.addEventListener('click', () => removeOutlineSlide(row.sectionIndex, row.slideIndex));
                heading.appendChild(remove);
                card.appendChild(heading);
                const title = createNode('input', 'form-input');
                title.value = String(row.slide?.title || '');
                title.maxLength = 300;
                title.dataset.outlineSectionIndex = String(row.sectionIndex);
                title.dataset.outlineSlideIndex = String(row.slideIndex);
                title.dataset.outlineField = 'title';
                title.setAttribute('aria-label', `第 ${index} 页标题`);
                card.appendChild(title);

                const purpose = createNode('textarea', 'form-input');
                purpose.rows = 2;
                purpose.maxLength = 1000;
                purpose.value = String(row.slide?.purpose || '');
                purpose.dataset.outlineSectionIndex = String(row.sectionIndex);
                purpose.dataset.outlineSlideIndex = String(row.slideIndex);
                purpose.dataset.outlineField = 'purpose';
                purpose.setAttribute('aria-label', `第 ${index} 页目的`);
                purpose.placeholder = '本页目的（可选）';
                card.appendChild(purpose);

                const keyPoints = createNode('textarea', 'form-input');
                keyPoints.rows = 3;
                keyPoints.maxLength = 8000;
                keyPoints.value = Array.isArray(row.slide?.keyPoints) ? row.slide.keyPoints.join('\n') : '';
                keyPoints.dataset.outlineSectionIndex = String(row.sectionIndex);
                keyPoints.dataset.outlineSlideIndex = String(row.slideIndex);
                keyPoints.dataset.outlineField = 'keyPoints';
                keyPoints.setAttribute('aria-label', `第 ${index} 页关键要点`);
                keyPoints.placeholder = '每行一个关键要点';
                card.appendChild(keyPoints);
                const layouts = helpers.templateById(review.request.templateId)?.definition?.layouts || [];
                if (layouts.length) {
                    const layoutLabel = createNode('label', 'presentation-outline-review-layout-field');
                    layoutLabel.appendChild(createNode('span', '', '建议版式'));
                    const layout = createNode('select', 'form-input');
                    layout.dataset.outlineSectionIndex = String(row.sectionIndex);
                    layout.dataset.outlineSlideIndex = String(row.slideIndex);
                    layout.dataset.outlineField = 'layoutHint';
                    layout.setAttribute('aria-label', `第 ${index} 页建议版式`);
                    layouts.forEach(item => {
                        const option = createNode('option');
                        option.value = item.id;
                        option.textContent = item.name || item.id;
                        layout.appendChild(option);
                    });
                    layout.value = layouts.some(item => item.id === row.slide?.layoutHint) ? row.slide.layoutHint : layouts[0].id;
                    layoutLabel.appendChild(layout);
                    card.appendChild(layoutLabel);
                } else if (row.slide?.layoutHint) card.appendChild(createNode('small', 'presentation-outline-review-layout', `建议版式：${row.slide.layoutHint}`));
                host.appendChild(card);
            }
            const add = createNode('button', 'btn-secondary presentation-outline-review-add', '新增页面');
            add.type = 'button';
            add.addEventListener('click', addOutlineSlide);
            host.appendChild(add);
        }

        function outlineSlideCount() { return outlineRows(review?.outline).length; }

        function removeOutlineSlide(sectionIndex, slideIndex) {
            if (!review || outlineSlideCount() <= 1) { helpers.toast('演示大纲至少保留一页。', 'warning'); return; }
            if (sectionIndex >= 0) {
                const section = review.outline.outline?.[sectionIndex];
                section?.slides?.splice(slideIndex, 1);
                if (!section?.slides?.length) review.outline.outline.splice(sectionIndex, 1);
            } else review.outline.slides?.splice(slideIndex, 1);
            renderReview();
        }

        function addOutlineSlide() {
            if (!review) return;
            if (outlineSlideCount() >= 30) { helpers.toast('演示大纲最多保留 30 页。', 'warning'); return; }
            const template = helpers.templateById(review.request.templateId);
            const layouts = template?.definition?.layouts || [];
            const layoutHint = layouts.find(item => /content|内容|正文/i.test(`${item.id} ${item.name || ''}`))?.id || layouts[0]?.id || 'title-content';
            const slide = { title: '新增页面', purpose: '', keyPoints: [], layoutHint, sourceRefs: [] };
            if (Array.isArray(review.outline.outline)) {
                const section = review.outline.outline.at(-1) || { section: '补充内容', slides: [] };
                if (!review.outline.outline.length) review.outline.outline.push(section);
                section.slides.push(slide);
            } else {
                review.outline.slides ||= [];
                review.outline.slides.push(slide);
            }
            renderReview();
        }

        function applyReviewEdits() {
            if (!review) return false;
            const title = byId('presentation-outline-title')?.value.trim();
            if (!title) { helpers.toast('请填写演示文稿标题。', 'error'); return false; }
            review.outline.title = title;
            for (const input of document.querySelectorAll('[data-outline-field]')) {
                const sectionIndex = Number(input.dataset.outlineSectionIndex);
                const slideIndex = Number(input.dataset.outlineSlideIndex);
                const slide = sectionIndex >= 0 ? review.outline.outline?.[sectionIndex]?.slides?.[slideIndex] : review.outline.slides?.[slideIndex];
                if (!slide) continue;
                if (input.dataset.outlineField === 'keyPoints') {
                    const points = input.value.split('\n').map(item => item.trim()).filter(Boolean);
                    if (points.length > 8) { helpers.toast('每页最多保留 8 条关键要点，请合并或拆分页面后继续。', 'warning'); input.focus(); return false; }
                    slide.keyPoints = points;
                } else slide[input.dataset.outlineField] = input.value.trim();
            }
            const invalid = outlineRows(review.outline).find(item => !String(item.slide?.title || '').trim());
            if (invalid) { helpers.toast('每一页都需要填写页面标题。', 'error'); return false; }
            review.request.title = title;
            return true;
        }

        async function requestOutline(request = null, button = byId('presentation-create-submit-btn'), source = null) {
            const prepared = request ? { ...request, materials: [...(request.materials || [])] } : defaultRequest();
            if (!prepared.topic) { helpers.toast('请输入演示主题。', 'error'); return; }
            if (!prepared.model) { helpers.requireModel(); return; }
            const controller = helpers.beginAiRequest();
            const restoreButton = setBusy(button, '正在生成大纲…');
            try {
                const file = !source && byId('presentation-create-material-file')?.files?.[0];
                if (file) {
                    button.textContent = '正在提取材料…';
                    const form = new FormData(); form.append('file', file);
                    const extracted = await helpers.requestJson(API + '/materials/extract', { method: 'POST', body: form, signal: controller.signal });
                    if (extracted.material?.truncated) throw new Error('材料提取超过单次范围，请拆分文件后重新生成。');
                    prepared.materials = [...prepared.materials, extracted.material].slice(0, 20);
                }
                button.textContent = '正在生成大纲…';
                const data = await helpers.requestJson(API + '/ai/outline', helpers.aiJsonOptions(prepared, controller, '-outline'));
                if (controller.signal.aborted || source && state.active !== source) return;
                review = { request: prepared, outline: data.outline, source };
                renderReview();
                setCreateView(true);
                byId('presentation-create-modal')?.classList.remove('hidden');
                byId('presentation-outline-title')?.focus();
            } catch (error) {
                if (helpers.isAiAbort(error, controller)) { helpers.toast('AI 大纲生成已取消。', 'warning'); return; }
                throw error;
            } finally {
                helpers.endAiRequest(controller);
                restoreButton();
            }
        }

        async function confirmOutline() {
            if (!review || !applyReviewEdits()) return;
            if (review.source && state.active !== review.source) return;
            const button = byId('presentation-outline-confirm-btn');
            const controller = helpers.beginAiRequest();
            const restoreButton = setBusy(button, '正在生成页面…');
            try {
                state.pendingCreate = { ...review.request, draftFirst: false };
                await helpers.generateSlides(review.outline, {
                    button,
                    controller,
                    isCurrent: () => !review?.source || state.active === review.source
                });
            } finally {
                restoreButton();
            }
        }

        function backToForm() {
            if (review?.source) { close(); return; }
            setCreateView(false);
            byId('presentation-create-topic')?.focus();
        }

        function open({ templateId = helpers.defaultTemplateId(), note = '' } = {}) {
            review = null;
            state.pendingCreate = null;
            helpers.populateTemplateSelect(byId('presentation-create-template'), templateId);
            const hint = byId('presentation-create-design-note');
            if (hint) {
                hint.textContent = note || '标准 AI 工作台：先确认大纲，再生成、编辑和导出 PPT。';
                hint.classList.remove('hidden');
            }
            setCreateView(false);
            toggleHidden(byId('presentation-create-stop-btn'), true);
            byId('presentation-create-modal')?.classList.remove('hidden');
            void helpers.refreshModels();
            window.setTimeout(() => byId('presentation-create-topic')?.focus(), 0);
        }

        function close() {
            helpers.abortAiRequest();
            review = null;
            state.pendingCreate = null;
            setCreateView(false);
            byId('presentation-outline-review-body')?.replaceChildren();
            byId('presentation-create-modal')?.classList.add('hidden');
        }

        return { open, close, requestOutline, confirmOutline, backToForm };
    }

    window.Pivot?.exposeModule?.('apps.presentations.creation', { create });
})();
