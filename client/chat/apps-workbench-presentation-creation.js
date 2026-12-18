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
        let intelligent = false;
        let committing = null;
        let unlockCommit = null;
        const dialog = window.Pivot.moduleApi('apps.presentations.creationDialog').bind({
            reviewing, hasReview: () => Boolean(review), close, busy: () => busy.size > 0, committing: () => Boolean(committing),
            submit: () => requestOutline().catch(error => helpers.toast(error.message, 'error'))
        });
        function reviewing() { return !byId('presentation-outline-review')?.classList.contains('hidden'); }
        const outlineJobs = window.Pivot.moduleApi('apps.presentations.outlineJobs').createView(helpers, {
            getMode: () => intelligent, isReviewing: () => !byId('presentation-outline-review')?.classList.contains('hidden'), setBusy, showOutline
        });
        const busy = new Map();
        const production = window.Pivot.moduleApi('apps.presentations.outlineProduction')?.create(helpers.requestJson);
        const nativeMode = () => byId('presentation-delivery-mode')?.value === 'native';
        function updateFallback() {
            toggleHidden(byId('presentation-outline-fallback-btn'), !reviewing() || !review?.approved || nativeMode());
        }
        function prepareStyle(current) {
            const active = () => review === current;
            return current.styleReady ||= Promise.all([production.mount(current.styleId, active),
                production.mountModels?.(current.request.model, active)]).catch(error => { current.styleReady = null; throw error; });
        }
        byId('presentation-delivery-mode')?.addEventListener('change', () => {
            updateFallback();
            if (review && !nativeMode()) void prepareStyle(review).catch(error => helpers.toast(error.message, 'error'));
        });
        const freeLayoutEnabled = byId('presentation-free-layout-enabled');
        const freeLayoutInstruction = byId('presentation-free-layout-instruction');
        freeLayoutEnabled?.addEventListener('change', () => {
            toggleHidden(byId('presentation-free-layout-instruction-field'), !freeLayoutEnabled.checked);
        });
        byId('presentation-create-recent-plan')?.addEventListener('change', event => {
            if (event.target.value) reopenConfirmed(event.target.value).catch(error => helpers.toast(error.message, 'error'));
        });

        function setCreateView(reviewing) {
            const guided = reviewing ? review?.intelligent : intelligent;
            toggleHidden(byId('presentation-create-fields'), reviewing);
            toggleHidden(byId('presentation-outline-review'), !reviewing);
            toggleHidden(byId('presentation-create-submit-btn'), reviewing);
            const submit = byId('presentation-create-submit-btn');
            if (submit) submit.type = reviewing ? 'button' : 'submit';
            toggleHidden(byId('presentation-outline-confirm-btn'), !reviewing);
            toggleHidden(byId('presentation-outline-free-layout'), !reviewing || guided || Boolean(review?.source));
            toggleHidden(byId('presentation-create-back-to-form-btn'), !reviewing);
            toggleHidden(byId('presentation-create-return-review-btn'), reviewing || !review);
            if (submit && !busy.has(submit)) submit.textContent = !reviewing && review ? '重新生成大纲' : '生成大纲';
            toggleHidden(byId('presentation-create-structured-template-field'), guided);
            toggleHidden(byId('presentation-create-master-template-field'), !guided || !reviewing);
            toggleHidden(byId('presentation-delivery-recent'), !guided || reviewing);
            updateFallback();
            toggleHidden(byId('presentation-outline-fill-btn'), !reviewing || !review?.missingPages);
            outlineJobs.update();
            const recentField = byId('presentation-create-recent-plan-field');
            toggleHidden(recentField, reviewing || !guided || recentField?.dataset.hasPlans !== 'true');
            if (!reviewing) {
                const recentSelect = byId('presentation-create-recent-plan');
                if (recentSelect) recentSelect.value = '';
            }
            text('presentation-create-title', reviewing ? '确认演示大纲' : guided ? '智能制作 PPT' : 'AI 创建演示文稿');
            text('presentation-create-subtitle', reviewing ? '核对页序、标题、要点和材料依据。' : '提供需求与材料，先生成可编辑大纲。');
            text('presentation-create-actions-tip-text', guided ? '按确认的大纲与模板制作演示文稿。' : '先确认大纲，再生成可逐页查看、修改并下载的初稿。');
            text('presentation-outline-confirm-btn', guided ? '确认大纲并开始制作' : '确认大纲并生成页面');
        }

        function setBusy(button, label) {
            if (!button) return () => {};
            const ticket = { previous: busy.get(button)?.previous ?? button.textContent };
            busy.set(button, ticket);
            button.disabled = true;
            button.textContent = label;
            toggleHidden(byId('presentation-create-stop-btn'), false);
            return () => {
                if (busy.get(button) !== ticket) return;
                busy.delete(button);
                button.disabled = false;
                button.textContent = ticket.previous;
                toggleHidden(byId('presentation-create-stop-btn'), !busy.size);
            };
        }

        function clearBusy() {
            for (const [button, ticket] of busy) {
                button.disabled = false;
                button.textContent = ticket.previous;
            }
            busy.clear();
            toggleHidden(byId('presentation-create-stop-btn'), true);
        }

        function defaultRequest() {
            const templateId = byId('presentation-create-template')?.value || helpers.defaultTemplateId();
            const topic = byId('presentation-create-topic')?.value.trim() || '';
            return {
                productionProfile: {
                    ...window.Pivot.moduleApi('apps.presentations.goals').read('presentation-create'),
                    colorTone: byId('presentation-create-color-tone')?.value || 'template',
                    ...(byId('presentation-create-minimum-body-font')?.value
                        ? { minimumBodyFontPt: Number(byId('presentation-create-minimum-body-font').value) } : {})
                },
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
                thinkingEffort: window.Pivot?.legacy?.PivotAppModels?.getSelectedThinkingEffort?.('presentations', 'presentation-create-model') || undefined,
                needsCharts: Boolean(byId('presentation-create-needs-charts')?.checked),
                retainSourceRefs: Boolean(byId('presentation-create-retain-sources')?.checked),
                mustInclude: byId('presentation-create-must-include')?.value.trim() || '',
                prohibitedContent: byId('presentation-create-prohibited-content')?.value.trim() || '',
                materials: byId('presentation-create-material')?.value.trim() ? [{
                    id: 'source_1', title: '用户提供的材料', type: '用户输入', locator: '创建表单中的材料文本', text: byId('presentation-create-material').value.trim()
                }] : []
            };
        }

        let pagerUi = null;

        function issuePageSet() {
            const pages = new Set();
            for (const issue of review?.evidence?.issues || []) {
                if (Number(issue?.page) > 0) pages.add(Number(issue.page));
            }
            return pages;
        }

        function syncSlidePager({ scrollTab = true } = {}) {
            if (!review || !pagerUi) return;
            const { cards, tabs, prevBtn, nextBtn, counterEl, modeBtn } = pagerUi;
            const total = cards.length;
            if (!total) return;
            const activeIndex = Math.max(0, Math.min(Number(review.activePageIndex) || 0, total - 1));
            review.activePageIndex = activeIndex;
            const showAll = review.viewMode === 'all';
            const issuePages = issuePageSet();

            cards.forEach((card, idx) => {
                const isCurrent = showAll || idx === activeIndex;
                card.classList.toggle('is-collapsed-page', !isCurrent);
                card.classList.toggle('is-active-page', idx === activeIndex);
            });
            tabs.forEach((tab, idx) => {
                const isActive = idx === activeIndex;
                tab.classList.toggle('is-active', isActive);
                tab.setAttribute('aria-current', isActive ? 'page' : 'false');
                const dot = tab._issueDot;
                if (dot) dot.classList.toggle('hidden', !issuePages.has(idx + 1));
            });

            if (counterEl) counterEl.textContent = `第 ${activeIndex + 1} / ${total} 页`;
            if (prevBtn) prevBtn.disabled = showAll || activeIndex <= 0;
            if (nextBtn) nextBtn.disabled = showAll || activeIndex >= total - 1;
            if (modeBtn) {
                modeBtn.textContent = showAll ? '单页切换' : '展开全部';
                modeBtn.setAttribute('aria-pressed', showAll ? 'true' : 'false');
            }
            if (scrollTab && tabs[activeIndex]) {
                tabs[activeIndex].scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
            }
        }

        function selectReviewPage(nextIndex, { focusTitle = false } = {}) {
            if (!review || !pagerUi?.cards.length) return;
            const total = pagerUi.cards.length;
            review.activePageIndex = Math.max(0, Math.min(nextIndex, total - 1));
            syncSlidePager({ scrollTab: true });
            if (focusTitle) pagerUi.titleInputs[review.activePageIndex]?.focus?.();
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
            titleInput.value = String(outline.title ?? (review.request.title || review.request.topic || ''));
            titleField.appendChild(titleInput);
            host.appendChild(titleField);

            const rows = outlineRows(outline);
            const totalSlides = rows.length;
            const layouts = helpers.templateById(review.request.templateId)?.definition?.layouts || [];
            review.activePageIndex = Math.max(0, Math.min(Number(review.activePageIndex) || 0, Math.max(0, totalSlides - 1)));
            if (review.viewMode !== 'all') review.viewMode = 'single';

            const pager = createNode('div', 'presentation-outline-pager');
            const pagerNav = createNode('div', 'presentation-outline-pager-nav');
            const prevBtn = createNode('button', 'btn-secondary presentation-outline-pager-btn', '‹ 上一页');
            prevBtn.type = 'button';
            prevBtn.setAttribute('aria-label', '上一页');
            prevBtn.addEventListener('click', () => selectReviewPage((review?.activePageIndex || 0) - 1));

            const pills = createNode('div', 'presentation-outline-pager-pills');
            pills.setAttribute('role', 'navigation');
            pills.setAttribute('aria-label', '大纲页码切换');

            const nextBtn = createNode('button', 'btn-secondary presentation-outline-pager-btn', '下一页 ›');
            nextBtn.type = 'button';
            nextBtn.setAttribute('aria-label', '下一页');
            nextBtn.addEventListener('click', () => selectReviewPage((review?.activePageIndex || 0) + 1));

            const counterEl = createNode('span', 'presentation-outline-pager-counter', `第 ${review.activePageIndex + 1} / ${totalSlides} 页`);

            pagerNav.append(prevBtn, pills, nextBtn, counterEl);

            const pagerTools = createNode('div', 'presentation-outline-pager-tools');
            const modeBtn = createNode('button', 'btn-secondary presentation-outline-pager-btn', review.viewMode === 'all' ? '单页切换' : '展开全部');
            modeBtn.type = 'button';
            modeBtn.dataset.outlineViewToggle = 'true';
            modeBtn.addEventListener('click', () => {
                if (!review) return;
                review.viewMode = review.viewMode === 'all' ? 'single' : 'all';
                syncSlidePager({ scrollTab: false });
            });
            const add = createNode('button', 'btn-secondary presentation-outline-review-add', '新增页面');
            add.type = 'button';
            add.addEventListener('click', addOutlineSlide);
            pagerTools.append(modeBtn, add);

            pager.append(pagerNav, pagerTools);
            host.appendChild(pager);

            const cards = [];
            const tabs = [];
            const titleInputs = [];
            const cardsWrap = createNode('div', 'presentation-outline-review-cards');
            let index = 0;
            for (const row of rows) {
                const pageIdx = index;
                index++;

                const tab = createNode('button', 'presentation-outline-pager-pill');
                tab.type = 'button';
                tab.dataset.outlinePageTab = String(pageIdx);
                tab.setAttribute('aria-label', `切换到第 ${index} 页`);
                const tabTitleText = String(row.slide?.title || '').trim() || `第 ${index} 页`;
                const tabDot = createNode('span', 'presentation-outline-pager-pill-dot hidden');
                tabDot.title = '本页有待核对证据';
                tab._issueDot = tabDot;
                tab.title = `第 ${index} 页：${tabTitleText}`;
                tab.append(createNode('span', '', String(index)), tabDot);
                tab.addEventListener('click', () => {
                    selectReviewPage(pageIdx);
                    if (review?.viewMode === 'all') cards[pageIdx]?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
                });
                pills.appendChild(tab);
                tabs.push(tab);

                const card = createNode('section', 'presentation-outline-review-slide');
                const heading = createNode('div', 'presentation-outline-review-slide-head');
                const meta = createNode('div', 'presentation-outline-review-slide-meta');
                meta.append(
                    createNode('strong', 'presentation-outline-review-slide-index', `第 ${index} 页`),
                    createNode('span', 'presentation-outline-review-slide-section', row.section?.section || '未分组')
                );
                const actions = createNode('div', 'presentation-outline-review-slide-actions');
                if (review.intelligent) {
                    for (const [offset, label] of [[-1, '上移'], [1, '下移']]) {
                        const move = createNode('button', 'btn-secondary presentation-outline-review-action', label);
                        move.type = 'button';
                        move.disabled = (offset < 0 && index === 1) || (offset > 0 && index === totalSlides);
                        move.setAttribute('aria-label', label + '第 ' + index + ' 页');
                        move.addEventListener('click', () => moveSlide(row, offset));
                        actions.appendChild(move);
                    }
                }
                const remove = createNode('button', 'btn-secondary presentation-outline-review-remove', '删除本页');
                remove.type = 'button';
                remove.addEventListener('click', () => removeOutlineSlide(row.sectionIndex, row.slideIndex));
                actions.appendChild(remove);
                heading.append(meta, actions);
                card.appendChild(heading);

                const topRow = createNode('div', layouts.length ? 'presentation-outline-review-slide-row has-layout' : 'presentation-outline-review-slide-row');
                const titleBox = createNode('div', 'presentation-outline-review-field');
                titleBox.appendChild(createNode('span', 'presentation-outline-review-field-label', '页面标题'));
                const title = createNode('input', 'form-input');
                title.value = String(row.slide?.title || '');
                title.maxLength = 300;
                title.dataset.outlineSectionIndex = String(row.sectionIndex);
                title.dataset.outlineSlideIndex = String(row.slideIndex);
                title.dataset.outlineField = 'title';
                title.setAttribute('aria-label', `第 ${index} 页标题`);
                title.placeholder = '输入本页主标题';
                title.addEventListener('input', () => {
                    const liveTitle = title.value.trim() || `第 ${index} 页`;
                    tab.title = `第 ${index} 页：${liveTitle}`;
                });
                titleBox.appendChild(title);
                topRow.appendChild(titleBox);
                titleInputs.push(title);

                if (layouts.length) {
                    const layoutLabel = createNode('label', 'presentation-outline-review-layout-field');
                    layoutLabel.appendChild(createNode('span', 'presentation-outline-review-field-label', '建议版式'));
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
                    const fallback = layouts.find(item => index === 1
                        ? /^(?:design-)?cover$/u.test(item.id) : /^(?:design-)?title-content$/u.test(item.id));
                    layout.value = layouts.some(item => item.id === row.slide?.layoutHint) ? row.slide.layoutHint : (fallback || layouts[0]).id;
                    layoutLabel.appendChild(layout);
                    topRow.appendChild(layoutLabel);
                }
                card.appendChild(topRow);

                const purposeBox = createNode('div', 'presentation-outline-review-field');
                purposeBox.appendChild(createNode('span', 'presentation-outline-review-field-label', '本页目的'));
                const purpose = createNode('textarea', 'form-input presentation-outline-review-purpose');
                purpose.rows = 2;
                purpose.maxLength = 1000;
                purpose.value = String(row.slide?.purpose || '');
                purpose.dataset.outlineSectionIndex = String(row.sectionIndex);
                purpose.dataset.outlineSlideIndex = String(row.slideIndex);
                purpose.dataset.outlineField = 'purpose';
                purpose.setAttribute('aria-label', `第 ${index} 页目的`);
                purpose.placeholder = '本页目的（可选）';
                purposeBox.appendChild(purpose);
                card.appendChild(purposeBox);

                const pointsBox = createNode('div', 'presentation-outline-review-field');
                pointsBox.appendChild(createNode('span', 'presentation-outline-review-field-label', '关键要点'));
                const keyPoints = createNode('textarea', 'form-input presentation-outline-review-points');
                keyPoints.rows = 4;
                keyPoints.maxLength = 8000;
                keyPoints.value = Array.isArray(row.slide?.keyPoints) ? row.slide.keyPoints.join('\n') : '';
                keyPoints.dataset.outlineSectionIndex = String(row.sectionIndex);
                keyPoints.dataset.outlineSlideIndex = String(row.slideIndex);
                keyPoints.dataset.outlineField = 'keyPoints';
                keyPoints.setAttribute('aria-label', `第 ${index} 页关键要点`);
                keyPoints.placeholder = '每行一个关键要点';
                pointsBox.appendChild(keyPoints);
                card.appendChild(pointsBox);
                if (review.intelligent) {
                    const notesPanel = createNode('details', 'presentation-outline-review-field');
                    notesPanel.appendChild(createNode('summary', 'presentation-outline-review-field-label', '逐页讲稿'));
                    const notes = createNode('textarea', 'form-input');
                    notes.rows = 3;
                    notes.maxLength = 600;
                    notes.value = row.slide.speakerNotes || '';
                    notes.placeholder = '讲解衔接与提示（可选）。留空时使用已确认的要点生成备注。';
                    notes.dataset.outlineSectionIndex = String(row.sectionIndex);
                    notes.dataset.outlineSlideIndex = String(row.slideIndex);
                    notes.dataset.outlineField = 'speakerNotes';
                    notes.setAttribute('aria-label', `第 ${index} 页讲稿`);
                    notesPanel.appendChild(notes);
                    card.appendChild(notesPanel);
                }
                if (review.intelligent && review.request.materials?.length) card.appendChild(production.chartEditor(row.slide.chart, review.request.materials));

                if (!layouts.length && row.slide?.layoutHint) {
                    card.appendChild(createNode('small', 'presentation-outline-review-layout', `建议版式：${row.slide.layoutHint}`));
                }
                cardsWrap.appendChild(card);
                cards.push(card);
            }
            host.appendChild(cardsWrap);
            pagerUi = { cards, tabs, titleInputs, prevBtn, nextBtn, counterEl, modeBtn };
            syncSlidePager({ scrollTab: false });
        }

        function outlineSlideCount() { return outlineRows(review?.outline).length; }

        function moveSlide(row, offset) {
            if (!applyReviewEdits()) return;
            const rows = outlineRows(review.outline);
            const position = rows.findIndex(item => item.slide === row.slide);
            const other = rows[position + offset];
            if (!other) return;
            const listFor = item => item.section?.slides || review.outline.slides;
            listFor(row)[row.slideIndex] = other.slide;
            listFor(other)[other.slideIndex] = row.slide;
            review.activePageIndex = position + offset;
            renderReview();
        }

        function removeOutlineSlide(sectionIndex, slideIndex) {
            if (!review || outlineSlideCount() <= 1) { helpers.toast('演示大纲至少保留一页。', 'warning'); return; }
            if (!applyReviewEdits()) return;
            const rows = outlineRows(review.outline);
            const removedPos = rows.findIndex(item => item.sectionIndex === sectionIndex && item.slideIndex === slideIndex);
            if (sectionIndex >= 0) {
                const section = review.outline.outline?.[sectionIndex];
                section?.slides?.splice(slideIndex, 1);
                if (!section?.slides?.length) review.outline.outline.splice(sectionIndex, 1);
            } else review.outline.slides?.splice(slideIndex, 1);
            const remaining = outlineSlideCount();
            const currentPos = Number(review.activePageIndex) || 0;
            review.activePageIndex = Math.max(0, Math.min(removedPos >= 0 && removedPos < currentPos ? currentPos - 1 : currentPos, remaining - 1));
            renderReview();
            updateMissingPages();
        }

        function addOutlineSlide() {
            if (!review) return;
            if (outlineSlideCount() >= 30) { helpers.toast('演示大纲最多保留 30 页。', 'warning'); return; }
            if (!applyReviewEdits()) return;
            const template = helpers.templateById(review.request.templateId);
            const layouts = template?.definition?.layouts || [];
            const layoutHint = layouts.find(item => /content|内容|正文/i.test(`${item.id} ${item.name || ''}`))?.id || layouts[0]?.id || 'title-content';
            review.newPages = (review.newPages || 0) + 1;
            const slide = { title: '新增页面', purpose: '', keyPoints: [], layoutHint, sourceRefs: [],
                ...(review.intelligent ? { id: 'page_' + Date.now() + '_' + review.newPages } : {}) };
            if (Array.isArray(review.outline.outline)) {
                const section = review.outline.outline.at(-1) || { section: '补充内容', slides: [] };
                if (!review.outline.outline.length) review.outline.outline.push(section);
                section.slides.push(slide);
            } else {
                review.outline.slides ||= [];
                review.outline.slides.push(slide);
            }
            review.activePageIndex = outlineSlideCount() - 1;
            renderReview();
            updateMissingPages();
            pagerUi?.titleInputs?.[review.activePageIndex]?.focus?.();
        }

        function applyReviewEdits({ validate = true } = {}) {
            if (!review) return false;
            dialog.readOutlineVisualControls(review);
            const title = byId('presentation-outline-title')?.value.trim();
            if (!title && validate) { helpers.toast('请填写演示文稿标题。', 'error'); return false; }
            review.outline.title = title;
            const rows = outlineRows(review.outline);
            for (const input of document.querySelectorAll('[data-outline-field]')) {
                const sectionIndex = Number(input.dataset.outlineSectionIndex);
                const slideIndex = Number(input.dataset.outlineSlideIndex);
                const slide = sectionIndex >= 0 ? review.outline.outline?.[sectionIndex]?.slides?.[slideIndex] : review.outline.slides?.[slideIndex];
                if (!slide) continue;
                if (input.dataset.outlineField === 'keyPoints') {
                    const points = input.value.split('\n').map(item => item.trim()).filter(Boolean);
                    if (validate && points.length > 8) {
                        const pageIdx = rows.findIndex(item => item.slide === slide);
                        if (pageIdx >= 0) selectReviewPage(pageIdx);
                        helpers.toast('每页最多保留 8 条关键要点，请合并或拆分页面后继续。', 'warning');
                        input.focus();
                        return false;
                    }
                    slide.keyPoints = points;
                } else slide[input.dataset.outlineField] = input.value.trim();
            }
            if (review.intelligent && pagerUi?.cards.length === rows.length) {
                rows.forEach(({ slide }, index) => {
                    const chart = production.readChart(pagerUi.cards[index]);
                    if (chart) slide.chart = chart;
                    else if (pagerUi.cards[index].querySelector('[data-outline-chart]')) delete slide.chart;
                });
            }
            const invalidIdx = rows.findIndex(item => !String(item.slide?.title || '').trim());
            if (validate && invalidIdx >= 0) {
                selectReviewPage(invalidIdx, { focusTitle: true });
                helpers.toast('每一页都需要填写页面标题。', 'error');
                return false;
            }
            review.request.title = title;
            return true;
        }

        function lockReview(current) {
            committing = current;
            const regions = ['presentation-outline-review', 'presentation-outline-free-layout'].map(byId).filter(Boolean);
            const fallback = byId('presentation-outline-fallback-btn');
            const back = byId('presentation-create-back-to-form-btn');
            const disabled = regions.flatMap(region => 'inert' in region ? []
                : [...(region.querySelectorAll?.('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])') || [])]);
            disabled.forEach(input => { input.disabled = true; });
            regions.forEach(region => { region.inert = true; });
            if (fallback) fallback.disabled = true;
            if (back) back.disabled = true;
            unlockCommit = () => {
                if (committing !== current) return;
                committing = null;
                unlockCommit = null;
                disabled.forEach(input => { input.disabled = false; });
                regions.forEach(region => { region.inert = false; });
                if (fallback) fallback.disabled = false;
                if (back) back.disabled = false;
            };
            return unlockCommit;
        }

        function updateMissingPages() {
            if (!review?.fillTarget) return;
            review.missingPages = Math.max(0, review.fillTarget - outlineSlideCount());
            toggleHidden(byId('presentation-outline-fill-btn'), !review.missingPages);
        }

        async function showOutline(data, prepared, guided, source, signal) {
            if (signal.aborted || source && state.active !== source) return;
            review = { request: prepared, outline: data.outline, source, intelligent: guided, outlineJobId: data.id,
                missingPages: guided ? Math.max(0, Number(prepared.pageCount) - outlineRows(data.outline).length) : 0 };
            if (review.missingPages) review.fillTarget = Math.min(30, Number(prepared.pageCount));
            if (guided) outlineRows(review.outline).forEach(({ slide }, index) => { slide.id = 'page_' + (index + 1); });
            if (guided) {
                helpers.delivery?.configure(review.request);
                dialog.syncOutlineVisualControls(review.request.productionProfile);
            }
            renderReview();
            setCreateView(true);
            byId('presentation-create-modal')?.classList.remove('hidden');
            byId('presentation-outline-title')?.focus();
            if (guided) {
                const current = review;
                if (!nativeMode()) await prepareStyle(current);
                if (signal.aborted || current !== review) return;
                await previewEvidence(current, signal);
            } else production?.renderEvidence(null);
        }

        async function requestOutline(request = null, button = byId('presentation-create-submit-btn'), source = null) {
            if (outlineJobs.watching() || committing || !request && review && reviewing()) return;
            const prepared = request ? { ...request, materials: [...(request.materials || [])] } : defaultRequest();
            if (!prepared.topic) { helpers.toast('请输入演示主题。', 'error'); return; }
            if (!prepared.model) { helpers.requireModel(); return; }
            const controller = helpers.beginAiRequest();
            const restoreButton = setBusy(button, '正在生成大纲…');
            try {
                const files = !source && byId('presentation-create-material-file')?.files || [];
                if (files.length > 10) throw new Error('单次最多上传 10 份材料。');
                for (const file of files) {
                    button.textContent = '正在提取材料…';
                    const form = new FormData(); form.append('file', file);
                    const extracted = await helpers.requestJson(API + '/materials/extract', { method: 'POST', body: form, signal: controller.signal });
                    if (extracted.material?.truncated) throw new Error('材料提取超过单次范围，请拆分文件后重新生成。');
                    prepared.materials = [...prepared.materials, extracted.material].slice(0, 20);
                }
                button.textContent = '正在生成大纲…';
                const guided = intelligent && !source;
                const options = helpers.aiJsonOptions({
                    ...prepared, ...(guided ? { guidedOutline: true } : {})
                }, controller, '-outline');
                if (source) {
                    const data = await helpers.requestJson(API + '/ai/outline', options);
                    await showOutline(data, prepared, guided, source, controller.signal);
                } else {
                    const result = await outlineJobs.start(options, controller, button);
                    await showOutline(result, result.request || prepared, guided, null, controller.signal);
                }
            } catch (error) {
                if (helpers.isAiAbort(error, controller)) return;
                if (!source) void outlineJobs.refresh().catch(() => {});
                throw error;
            } finally {
                helpers.endAiRequest(controller);
                restoreButton();
            }
        }

        async function fillMissingOutline() {
            if (committing || !review?.missingPages || !applyReviewEdits()) return;
            const current = review, controller = helpers.beginAiRequest();
            const restore = setBusy(byId('presentation-outline-fill-btn'), '正在补齐大纲…');
            try {
                const rows = outlineRows(current.outline);
                const target = current.fillTarget;
                const { outline } = await helpers.requestJson(API + '/ai/outline', helpers.aiJsonOptions({
                    ...current.request, guidedOutline: true, pageCount: current.missingPages,
                    existingTitles: rows.map(item => item.slide.title)
                }, controller, '-outline-fill'));
                if (controller.signal.aborted || review !== current) return;
                applyReviewEdits({ validate: false });
                const latest = outlineRows(current.outline);
                const titles = new Set(latest.map(({ slide }) => slide.title));
                const more = outlineRows(outline).map(({ slide }) => slide).filter(slide => {
                    const title = String(slide.title ?? '').trim();
                    if (!title || titles.has(title)) return false;
                    titles.add(title);
                    return true;
                }).slice(0, Math.max(0, target - latest.length)).map((slide, index) =>
                    ({ ...slide, id: 'page_fill_' + Date.now() + '_' + index }));
                if (more.length) {
                    if (current.outline.outline) current.outline.outline.push({ section: '补充页面', slides: more });
                    else current.outline.slides.push(...more);
                    renderReview();
                }
                updateMissingPages();
                setCreateView(true);
                if (applyReviewEdits()) await previewEvidence(current, controller.signal);
            } finally {
                helpers.endAiRequest(controller);
                restore();
            }
        }

        function evidenceKey(current) {
            const profile = current.request?.productionProfile || {};
            return JSON.stringify([
                current.outline,
                current.request.materials.length,
                current.availableMaterials === true,
                profile.colorTone || 'template',
                profile.minimumBodyFontPt || ''
            ]);
        }

        function editEvidenceIssue(issue) {
            const rows = outlineRows(review.outline);
            const index = issue.pageId ? rows.findIndex(({ slide }) => slide.id === issue.pageId) : issue.page - 1;
            if (issue.page && index < 0) { helpers.toast('该页已移除，请重新核对。', 'info'); return; }
            if (issue.page) selectReviewPage(index);
            const field = issue.field.startsWith('point-') ? 'keyPoints'
                : issue.field === 'notes' ? 'speakerNotes' : issue.field === 'visual' ? 'layoutHint' : 'title';
            const selector = issue.field === 'visual' && issue.text === '图表数据' ? '[data-outline-chart="rows"]' : `[data-outline-field="${field}"]`;
            const input = issue.page ? pagerUi?.cards[index]?.querySelector(selector) : byId('presentation-outline-title');
            const details = input?.closest('details');
            if (details) details.open = true;
            input?.scrollIntoView?.({ block: 'center' });
            input?.focus();
            if (!input?.setSelectionRange) return;
            const match = input.value.indexOf(issue.original || issue.text);
            if (match >= 0) input.setSelectionRange(match, match + (issue.original || issue.text).length);
        }

        function collectEvidenceSupplement(current) {
            const field = byId('presentation-outline-supplement');
            const text = field?.value.trim();
            if (!text) return;
            if (current.request.materials.length >= 20) throw new Error('可保存的材料已达上限，请合并材料后重试。');
            const materials = current.request.materials;
            let number = materials.length;
            while (materials.some(item => item.id === 'supplement_' + number)) number++;
            const supplement = { id: 'supplement_' + number, title: '用户补充材料 ' + (materials.length + 1), text };
            materials.push(supplement);
            // 增量更新全部页，保留正在填写的图表、所选材料和展开状态。
            const rows = outlineRows(current.outline);
            pagerUi?.cards.forEach((card, index) => {
                const source = card.querySelector('[data-outline-chart="sourceId"]');
                if (source) source.appendChild(new Option(supplement.title, supplement.id));
                else card.appendChild(production.chartEditor(rows[index].slide.chart, materials));
            });
            field.value = '';
        }

        async function recheckEvidence(button) {
            if (!review || !applyReviewEdits()) return;
            const current = review, controller = helpers.beginAiRequest();
            const restore = setBusy(button, '正在核对…');
            try {
                collectEvidenceSupplement(current);
                await previewEvidence(current, controller.signal);
                if (!controller.signal.aborted && review === current) byId('presentation-outline-evidence')?.querySelector('.btn-secondary')?.focus();
            } catch (error) {
                if (!helpers.isAiAbort(error, controller)) helpers.toast(error.message, 'error');
            } finally { helpers.endAiRequest(controller); restore(); }
        }

        const evidenceInput = current => ({ outline: current.outline, materials: current.request.materials,
            needsCharts: current.request.needsCharts, availableMaterials: current.availableMaterials });

        function showEvidence(current, result, key) {
            const supplement = current.evidence && byId('presentation-outline-supplement')?.value;
            current.evidence = result;
            current.evidenceKey = key;
            production.renderEvidence(result, { editIssue: editEvidenceIssue, recheck: recheckEvidence, rewrite: rewriteAvailableOutline,
                changes: current.rewriteChanges, availableMaterials: current.availableMaterials });
            const field = byId('presentation-outline-supplement');
            if (field && supplement) field.value = supplement;
            syncSlidePager({ scrollTab: false });
        }

        async function previewEvidence(current, signal) {
            const key = evidenceKey(current);
            const result = await production.preview(evidenceInput(current), signal);
            if (signal.aborted || review !== current) return;
            if (key !== current.evidenceKey) current.rewriteChanges = null;
            showEvidence(current, result, key);
        }

        async function rewriteAvailableOutline(button) {
            if (!review?.intelligent || !applyReviewEdits()) return;
            const current = review, controller = helpers.beginAiRequest();
            const restore = setBusy(button, '正在改写大纲…');
            const restoreConfirm = setBusy(byId('presentation-outline-confirm-btn'), '正在准备改写建议…');
            try {
                collectEvidenceSupplement(current);
                const key = evidenceKey(current);
                const selectedModel = nativeMode() ? current.request.model : production.selectedModel?.() || current.request.model;
                if (selectedModel) current.request.model = selectedModel;
                const body = { ...evidenceInput(current), model: selectedModel };
                const { outline, evidence, changes } = await production.rewrite(body, helpers.aiJsonOptions(body, controller, '-available-materials'));
                if (controller.signal.aborted || review !== current || !applyReviewEdits()) return;
                if (key !== evidenceKey(current)) { helpers.toast('大纲已修改，请基于当前内容重新获取改写建议。', 'warning'); return; }
                current.approved = null;
                current.approvedKey = null;
                current.rewriteChanges = changes;
                current.availableMaterials = true;
                toggleHidden(byId('presentation-outline-fallback-btn'), true);
                if (changes.length) {
                    current.outline = outline;
                    renderReview();
                }
                showEvidence(current, evidence, evidenceKey(current));
                if (changes.length) byId('presentation-outline-evidence')?.scrollIntoView?.({ block: 'nearest' });
            } catch (error) {
                if (!helpers.isAiAbort(error, controller)) helpers.toast(error.message, 'error');
            } finally { helpers.endAiRequest(controller); restore(); if (review === current) restoreConfirm(); }
        }

        async function confirmProduction(current, signal) {
            if (current.missingPages > 0 && outlineRows(current.outline).length < Number(current.request.pageCount)) {
                const proceed = await window.Pivot.legacy.showConfirm?.('确认使用当前页数',
                    '当前页数少于最初要求。是否按当前大纲继续制作？');
                if (!proceed || signal.aborted || current !== review) return;
            }
            collectEvidenceSupplement(current);
            const key = evidenceKey(current);
            if (current.evidenceKey !== key) {
                await previewEvidence(current, signal);
                if (signal.aborted || current !== review || current.evidence?.issues.length) return;
            }
            const acceptPlaceholders = byId('presentation-outline-accept-placeholders')?.checked === true;
            if (current.availableMaterials && current.evidence?.issues.some(issue => issue.field !== 'visual')) {
                helpers.toast('改写后仍有内容缺少依据，请重新核对或再次按现有材料改写。', 'warning');
                return;
            }
            if (current.evidence?.issues.length && !acceptPlaceholders && current.approvedKey !== key) {
                helpers.toast('请补充材料、调整大纲，或确认按列出的方式制作初稿。', 'warning');
                return;
            }
            const native = helpers.delivery?.choice();
            if (!native) await prepareStyle(current);
            const selected = native ? null : await production.selected();
            const selectedModel = native ? current.request.model : production.selectedModel?.() || current.request.model;
            if (signal.aborted || current !== review || evidenceKey(current) !== key) return;
            const choiceKey = native && JSON.stringify([native.templateId, native.templateVersion]);
            if (current.approvedKey !== key || choiceKey !== current.choiceKey) {
                current.approved = await production.confirm({ ...current.request, model: selectedModel, outline: current.outline,
                    outlineJobId: current.outlineJobId, ...(native ? { ...native, deliveryMode: 'native' } : {}),
                    masterTemplateId: selected?.id, acceptPlaceholders, availableMaterials: current.availableMaterials,
                    evidenceDigest: current.evidence?.evidenceDigest }, signal);
                current.approvedKey = key;
                current.choiceKey = choiceKey;
            }
            if (signal.aborted || current !== review) return;
            updateFallback();
            if (native) {
                const { id, revision, digest } = current.approved;
                return helpers.delivery.produce({ ...native, planId: id, revision, digest }, signal, close);
            }
            const task = await production.start(current.approved, selected, signal, selectedModel);
            if (signal.aborted || current !== review) return;
            close();
            await helpers.openMasterTask(task.id);
        }

        async function confirmOutline() {
            if (committing || !review || !applyReviewEdits()) return;
            if (review.source && state.active !== review.source) return;
            const button = byId('presentation-outline-confirm-btn');
            const controller = helpers.beginAiRequest();
            const current = review;
            const restoreButton = setBusy(button, current.intelligent ? '正在确认大纲…' : '正在生成页面…');
            const unlock = lockReview(current);
            try {
                if (current.intelligent) {
                    await confirmProduction(current, controller.signal);
                    return;
                }
                state.pendingCreate = { ...review.request, draftFirst: false };
                await helpers.generation.generateSlides(review.outline, {
                    button,
                    controller,
                    ...(!current.source && freeLayoutEnabled?.checked ? { freeLayout: { model: current.request.model, instruction: freeLayoutInstruction?.value.trim() || '' } } : {}),
                    isCurrent: () => !review?.source || state.active === review.source
                });
            } finally {
                unlock();
                helpers.endAiRequest(controller);
                restoreButton();
            }
        }

        async function fallback() {
            if (committing) return;
            if (!review?.approved || !applyReviewEdits() || review.approvedKey !== evidenceKey(review) || byId('presentation-outline-supplement')?.value.trim()) {
                helpers.toast('大纲有新修改，请先完成确认。', 'warning');
                return;
            }
            const current = review, controller = helpers.beginAiRequest();
            const restoreButton = setBusy(byId('presentation-outline-fallback-btn'), '正在准备初稿…');
            try {
                const result = await production.editableDraft(current.approved, controller.signal);
                if (controller.signal.aborted || review !== current) return;
                await helpers.generation.openDraft(result.draftId);
                helpers.toast(result.warnings[0] || '演示初稿已生成并保存。', result.warnings.length ? 'warning' : 'success');
            } finally {
                helpers.endAiRequest(controller);
                restoreButton();
            }
        }

        async function reopenConfirmed(planId, edits) {
            const controller = helpers.beginAiRequest();
            try {
                const { plan } = await production.read(planId, controller.signal);
                if (controller.signal.aborted || !intelligent) return;
                const outline = edits || { title: plan.originalTitle, slides: plan.pages.map(page => ({
                    id: page.id, title: page.originalTitle, purpose: page.purpose || '', keyPoints: page.originalPoints,
                    layoutHint: page.layoutHint || '', sourceRefs: page.sourceRefs, speakerNotes: page.originalSpeakerNotes || page.speakerNotes || '',
                    ...(page.proposedChart || page.chart ? { chart: page.proposedChart || page.chart } : {})
                })) };
                const request = { title: plan.title, topic: plan.topic, templateId: plan.standardTemplateId || helpers.defaultTemplateId(),
                    templateVersion: helpers.templateById(plan.standardTemplateId)?.version, model: plan.modelId, materials: plan.materials,
                    productionProfile: plan.productionProfile, mustInclude: plan.mustInclude, prohibitedContent: plan.prohibitedContent,
                    needsCharts: plan.needsCharts };
                const current = review = { request, outline, intelligent: true, styleId: plan.template.id, availableMaterials: plan.availableMaterials === true };
                helpers.delivery?.configure(request, plan.deliveryMode === 'native');
                dialog.syncOutlineVisualControls(current.request.productionProfile);
                renderReview();
                setCreateView(true);
                applyReviewEdits();
                if (!nativeMode()) await prepareStyle(current);
                if (controller.signal.aborted || review !== current) return;
                current.outlineJobId = plan.outlineJobId;
                if (plan.deliveryMode === 'native') current.choiceKey = JSON.stringify([plan.standardTemplateId, plan.standardTemplateVersion]);
                await previewEvidence(current, controller.signal);
                if (controller.signal.aborted || review !== current) return;
                const output = result => JSON.stringify([result.title, result.pages.map(({ id, title, points }) => [id, title, points]), result.issues]);
                if (!edits && output(current.evidence) === output(plan)) {
                    current.approved = plan;
                    current.approvedKey = current.evidenceKey;
                    updateFallback();
                } else helpers.toast('已按当前规则重新核对，请确认大纲后开始制作。', 'info');
            } finally { helpers.endAiRequest(controller); }
        }

        function backToForm() {
            if (committing) return;
            if (review?.source) { close(); return; }
            setCreateView(false);
            byId('presentation-create-topic')?.focus();
        }

        function open({ templateId = helpers.defaultTemplateId(), note = '', guided = false } = {}) {
            dialog.reset();
            outlineJobs.reset();
            unlockCommit?.();
            intelligent = guided;
            review = null;
            pagerUi = null;
            state.pendingCreate = null;
            if (freeLayoutEnabled) freeLayoutEnabled.checked = false;
            if (freeLayoutInstruction) freeLayoutInstruction.value = '';
            toggleHidden(byId('presentation-free-layout-instruction-field'), true);
            helpers.populateTemplateSelect(byId('presentation-create-template'), templateId);
            const hint = byId('presentation-create-design-note');
            if (hint) {
                hint.textContent = note || (guided ? '确认前可修改大纲并补充材料。' : '标准 AI 工作台：先确认大纲，再生成、编辑和导出 PPT。');
                hint.classList.remove('hidden');
            }
            setCreateView(false);
            production?.renderEvidence(null);
            const recentField = byId('presentation-create-recent-plan-field');
            if (recentField) recentField.dataset.hasPlans = 'false';
            toggleHidden(recentField, true);
            if (guided) void production.mountRecent().catch(error => helpers.toast(error.message, 'error'));
            void outlineJobs.refresh().catch(() => {});
            toggleHidden(byId('presentation-create-stop-btn'), true);
            byId('presentation-create-modal')?.classList.remove('hidden');
            void helpers.refreshModels();
            window.setTimeout(() => byId('presentation-create-topic')?.focus(), 0);
        }

        function close() {
            helpers.abortAiRequest();
            outlineJobs.reset();
            unlockCommit?.();
            clearBusy();
            intelligent = false;
            review = null;
            state.pendingCreate = null;
            setCreateView(false);
            byId('presentation-outline-review-body')?.replaceChildren();
            byId('presentation-create-modal')?.classList.add('hidden');
            dialog.restore();
            production?.renderEvidence(null);
            pagerUi = null;
        }

        function handleClick(event) {
            const button = event.target.closest('button');
            const actions = {
                'presentation-create-cancel-btn': close,
                'presentation-create-stop-btn': () => helpers.delivery?.working() ? helpers.delivery.stop() : outlineJobs.stop(),
                'presentation-create-recover-outline-btn': outlineJobs.restore,
                'presentation-delivery-recent': () => !busy.size && !reviewing() && intelligent && helpers.delivery.viewRecent(id => dialog.openDraft(async () => {
                    await helpers.openPresentation(id);
                    return state.active?.id === id;
                })),
                'presentation-create-back-to-form-btn': backToForm,
                'presentation-create-return-review-btn': () => {
                    if (!review || busy.size) return;
                    setCreateView(true);
                    byId('presentation-outline-title')?.focus();
                },
                'presentation-outline-confirm-btn': confirmOutline,
                'presentation-outline-fallback-btn': fallback,
                'presentation-outline-fill-btn': fillMissingOutline
            };
            if (!button || !Object.prototype.hasOwnProperty.call(actions, button.id)) return false;
            Promise.resolve(actions[button.id]()).catch(error => helpers.toast(error.message, 'error'));
            return true;
        }

        function applyHandoff(handoff = {}) {
            const topic = String(handoff?.title || handoff?.prompt || '').trim().slice(0, 300);
            const purpose = String(handoff?.prompt || '').trim().slice(0, 300);
            const material = String(handoff?.text || '').trim().slice(0, 24000);
            const files = Array.from(handoff?.files || []).filter(Boolean).slice(0, 10);
            const topicInput = byId('presentation-create-topic');
            const purposeInput = byId('presentation-create-purpose');
            const materialInput = byId('presentation-create-material');
            const fileInput = byId('presentation-create-material-file');
            if (topicInput && topic) topicInput.value = topic;
            if (purposeInput && purpose && purpose !== topic) purposeInput.value = purpose;
            if (materialInput && material) materialInput.value = material;
            if (fileInput && files.length && typeof globalThis.DataTransfer === 'function') {
                try {
                    const transfer = new globalThis.DataTransfer();
                    files.forEach(file => transfer.items.add(file));
                    fileInput.files = transfer.files;
                } catch (_) {}
            }
            const note = byId('presentation-create-design-note');
            if (note) {
                const fileHint = files.length ? `与 ${files.length} 份附件` : '';
                const textMsg = `已带入来自对话的内容${fileHint}，确认主题与参数后点击「生成大纲」。`;
                const sourceSessionId = String(handoff?.sourceSessionId || '').trim();
                if (sourceSessionId && typeof note.replaceChildren === 'function') {
                    const span = createNode('span', '', textMsg + ' ');
                    const backBtn = createNode('button', 'btn-secondary btn-xs', '返回原对话');
                    backBtn.type = 'button';
                    backBtn.id = 'presentation-handoff-return-btn';
                    backBtn.addEventListener('click', () => {
                        close();
                        void window.Pivot?.moduleApi?.('apps.handoff')?.returnToChatSession?.(sourceSessionId);
                    });
                    note.replaceChildren(span, backBtn);
                } else {
                    note.textContent = textMsg;
                }
                note.classList.remove('hidden');
            }
            return Boolean(topic || material || files.length);
        }

        return { open, applyHandoff, requestOutline, reopenConfirmed, handleClick, confirmOutline };
    }

    window.Pivot?.exposeModule?.('apps.presentations.creation', { create });
})();
