(function () {
    'use strict';
    const API = '/api/apps/presentations/native';
    let revisionModelId = '', returnFocus = null, sourceActions = null, presenterCtrl = null;
    let bound = false, helpers, presentationState, documentValue = null, slideIndex = 0, selected = '', readPatch = null, job = null, epoch = 0, cachedDocuments = [];
    const byId = id => document.getElementById(id);
    const actor = () => String(window.Pivot.legacy?.currentUser?.id || '');
    const collabApi = () => window.Pivot?.moduleApi?.('apps.presentations.collab') || null;
    const NATIVE_COLLAB_TARGETS = {
        apiBase: API + '/documents',
        presenceBarId: 'presentation-native-presence-bar',
        commentsListId: 'presentation-native-comments-list',
        commentsBadgeId: 'presentation-native-comments-badge',
        commentInputId: 'presentation-native-comment-input',
        commentFormId: 'presentation-native-comment-form',
        filterSlideId: 'presentation-native-comments-filter-slide',
        filterAllId: 'presentation-native-comments-filter-all'
    };
    const canEditDoc = () => Boolean(documentValue && (documentValue.isOwner !== false || documentValue.collaboratorRole === 'editor'));
    const canCommentDoc = () => Boolean(documentValue && (documentValue.isOwner !== false || ['editor', 'commenter'].includes(documentValue.collaboratorRole)));
    const notify = (message, type = 'success') => {
        if (typeof helpers?.toast === 'function') helpers.toast(message, type);
        else if (typeof showToast === 'function') showToast(message, type);
    };
    function closeDropdowns(except = null) {
        byId('presentation-native-modal')?.querySelectorAll('details.presentation-dropdown[open]').forEach(menu => {
            if (menu !== except) menu.open = false;
        });
    }
    async function runSafe(action) {
        const sequence = epoch;
        try { await action(); } catch (error) { if (current(sequence)) showError(error); }
    }
    async function ensurePresenterModule() {
        if (!window.Pivot?.moduleApi?.('apps.presentations.nativePresenter')?.buildHeaderActions && typeof window.Pivot?.loadScriptOnce === 'function') {
            await window.Pivot.loadScriptOnce('/chat/apps-workbench-presentation-native-presenter.js');
        }
        const mod = window.Pivot?.moduleApi?.('apps.presentations.nativePresenter');
        if (!presenterCtrl && mod?.create && helpers) presenterCtrl = mod.create({ requestJson: helpers.requestJson, toast: notify });
        return mod || null;
    }
    function current(sequence) {
        const modal = byId('presentation-native-modal');
        return sequence === epoch && modal?.dataset.owner === actor() && !modal.classList.contains('hidden');
    }
    function node(tag, className = '', text = '') { const item = document.createElement(tag); item.className = className; item.textContent = text; return item; }
    function button(text, action, primary = false) {
        const item = node('button', primary ? 'btn-primary' : 'btn-secondary', text);
        item.type = 'button';
        item.addEventListener('click', async () => {
            const sequence = epoch;
            try { await action(); } catch (error) { if (current(sequence)) showError(error); }
        });
        return item;
    }
    function field(label, type, value = '', options = {}) {
        const wrapper = node('label', type === 'checkbox' ? 'presentation-native-field is-checkbox' : 'presentation-native-field'), input = node(type === 'select' ? 'select' : type === 'textarea' ? 'textarea' : 'input', 'form-input');
        wrapper.append(node('span', '', label), input); input.setAttribute('aria-label', label);
        if (type === 'select') for (const [key, title] of Object.entries(options)) input.appendChild(new Option(title, key));
        else if (type === 'textarea') { input.rows = 2; input.maxLength = 12000; }
        else input.type = type;
        if (type === 'checkbox') input.checked = Boolean(value); else input.value = String(value ?? '');
        return { wrapper, input };
    }
    const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    function showError(error) {
        const panel = byId('presentation-native-status');
        if (!panel) return;
        panel.dataset.jobStatus = 'failed';
        panel.replaceChildren(node('strong', 'presentation-native-status-badge', '操作异常'), node('p', 'presentation-native-status-text', error.message || '原稿操作失败，请刷新后重试。'));
    }
    function svgIcon(paths, size = 18) {
        const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        el.setAttribute('width', String(size)); el.setAttribute('height', String(size));
        el.setAttribute('viewBox', '0 0 24 24'); el.setAttribute('fill', 'none');
        el.setAttribute('stroke', 'currentColor'); el.setAttribute('stroke-width', '2');
        el.setAttribute('stroke-linecap', 'round'); el.setAttribute('stroke-linejoin', 'round');
        for (const [tag, attrs] of paths) {
            const child = document.createElementNS('http://www.w3.org/2000/svg', tag);
            for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v);
            el.appendChild(child);
        }
        return el;
    }
    function dirty() { return Boolean(readPatch?.()); }
    function formatDocTime(val) {
        if (!val) return '';
        const d = new Date(val);
        if (Number.isNaN(d.getTime())) return String(val).slice(0, 16);
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    function updateDocPreview() {
        const selector = byId('presentation-native-documents');
        const preview = byId('presentation-native-doc-preview');
        const openBtn = byId('presentation-native-open-btn');
        if (!selector || !preview) return;
        const selectedId = selector.value;
        const doc = cachedDocuments.find(item => String(item.id) === String(selectedId));
        preview.replaceChildren();

        if (!doc) {
            if (openBtn) {
                openBtn.disabled = true;
                openBtn.classList.remove('btn-primary');
                openBtn.classList.add('btn-secondary');
                openBtn.title = cachedDocuments.length ? '请在上方下拉框选择一份原稿' : '暂无历史原稿可打开';
            }
            const hint = node('p', 'presentation-native-hint-text', cachedDocuments.length
                ? '从上方下拉框选择历史原稿继续微调，或直接载入当前工作台文稿。'
                : '暂无历史导入原稿。请在左侧选择本地 PPTX 导入，或载入当前工作台文稿。');
            preview.appendChild(hint);
            return;
        }

        if (openBtn) {
            openBtn.disabled = false;
            openBtn.classList.remove('btn-secondary');
            openBtn.classList.add('btn-primary');
            openBtn.title = `打开《${doc.title}》开始编辑`;
        }

        const card = node('div', 'presentation-native-doc-card');
        const rowTop = node('div', 'presentation-native-doc-card-top');
        const titleWrap = node('div', 'presentation-native-doc-title-wrap');
        const icon = svgIcon([['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }], ['polyline', { points: '14 2 14 8 20 8' }]], 15);
        const titleText = node('strong', 'presentation-native-doc-title', doc.title);
        titleText.title = doc.title;
        const verBadge = node('span', 'presentation-native-version-pill', `v${doc.current_version}`);
        titleWrap.append(icon, titleText, verBadge);

        const clearBtn = node('button', 'presentation-native-link-btn', '清空选择');
        clearBtn.type = 'button';
        clearBtn.addEventListener('click', () => {
            selector.value = '';
            updateDocPreview();
        });
        rowTop.append(titleWrap, clearBtn);

        const rowBottom = node('div', 'presentation-native-doc-card-bottom');
        const timeText = node('span', 'presentation-native-doc-time', `更新时间：${formatDocTime(doc.updated_at || doc.created_at) || '近期'}`);
        rowBottom.append(timeText);
        if (doc.is_owner !== false) {
            const deleteBtn = node('button', 'presentation-native-danger-link-btn', '归档移除');
            deleteBtn.type = 'button';
            deleteBtn.title = '从已有原稿列表中归档移除此文稿';
            deleteBtn.addEventListener('click', async () => {
                const title = doc.title || '此原稿';
                if (!await window.Pivot.legacy.showConfirm?.('确认归档原稿', `确定从已有原稿列表中归档移除《${title}》吗？`)) return;
                const sequence = epoch;
                try {
                    await helpers.requestJson(API + '/documents/' + encodeURIComponent(doc.id), { method: 'DELETE' });
                    if (current(sequence)) await library(sequence);
                } catch (e) {
                    showError(e);
                }
            });
            rowBottom.append(deleteBtn);
        }
        card.append(rowTop, rowBottom);
        preview.appendChild(card);
    }
    async function discardAllowed() { return !dirty() || Boolean(await window.Pivot.legacy.showConfirm?.('尚未保存对象修改', '切换后当前对象未保存的修改将丢弃。是否继续？')); }
    async function close({ restoreFocus = true } = {}) {
        const sequence = epoch, view = byId('presentation-native-modal');
        if (!view || view.classList.contains('hidden')) return true;
        if (view.dataset.owner === actor() && (!await discardAllowed() || !current(sequence))) return false;
        closePickerModal();
        closeDropdowns();
        presenterCtrl?.reset();
        collabApi()?.stopPresenceHeartbeat?.();
        view.classList.add('hidden');
        const editor = byId('presentation-editor');
        editor?.classList.remove('is-native-presentation');
        editor?.classList.toggle('hidden', !presentationState.active);
        byId('presentation-library')?.classList.toggle('hidden', Boolean(presentationState.active));
        if (!presentationState.active) helpers?.loadDocuments?.().catch(() => {});
        epoch++;
        documentValue = null; job = null; selected = ''; readPatch = null; slideIndex = 0; sourceActions = null;
        byId('presentation-native-upload').value = '';
        byId('presentation-native-preview').removeAttribute('src');
        byId('presentation-native-status').replaceChildren();
        delete byId('presentation-native-status').dataset.jobStatus;
        byId('presentation-native-narration')?.replaceChildren();
        if (restoreFocus) {
            const trigger = returnFocus;
            const focusEntry = () => {
                const replacement = [...(byId('presentation-library-table-body')?.querySelectorAll('button') || [])].find(button =>
                    button.dataset.presentationId === trigger?.dataset.presentationId && button.dataset.presentationAction === trigger?.dataset.presentationAction
                    && button.className === trigger?.className);
                (trigger?.isConnected ? trigger : replacement || byId('presentation-library-status'))?.focus();
            };
            focusEntry();
            window.requestAnimationFrame(() => { if (document.activeElement === document.body && view.classList.contains('hidden')) focusEntry(); });
        }
        returnFocus = null;
        return true;
    }
    function ensureView() {
        if (byId('presentation-native-modal')) return;
        const overlay = node('div', 'presentation-native-workspace hidden'); overlay.id = 'presentation-native-modal';
        const modal = node('section', 'presentation-native-dialog');
        modal.id = 'presentation-native-dialog';
        modal.setAttribute('aria-labelledby', 'presentation-native-title');
        const head = node('header', 'presentation-editor-head');
        const titleGroup = node('div', 'presentation-editor-title-wrap');
        const title = node('h3', 'presentation-native-title', '打开 PPTX'); title.id = 'presentation-native-title';
        const closeBtn = button('返回文稿库', () => close()); closeBtn.id = 'presentation-native-back';
        const headMeta = node('span', 'presentation-save-state presentation-native-head-meta hidden'); headMeta.id = 'presentation-native-head-meta';
        const presenceBar = node('div', 'presentation-presence-bar'); presenceBar.id = 'presentation-native-presence-bar'; presenceBar.setAttribute('aria-label', '在线协作者');
        titleGroup.append(closeBtn, title, headMeta, presenceBar);
        const headerActions = node('div', 'presentation-editor-actions presentation-native-head-actions');
        const presenterMod = window.Pivot?.moduleApi?.('apps.presentations.nativePresenter');
        if (presenterMod?.buildHeaderActions) {
            headerActions.append(...presenterMod.buildHeaderActions({
                svgIcon, closeDropdowns, runSafe,
                actions: {
                    openCollaborators: () => {
                        if (!documentValue?.id) return;
                        const collab = collabApi();
                        if (!collab?.openCollaboratorsModal) throw new Error('协作模块尚未加载，请刷新页面后重试。');
                        collab.openCollaboratorsModal();
                    },
                    syncLatest: syncLatestVersion,
                    openComments: () => setInspectorTab('comments'),
                    openPresenter: () => {
                        if (!documentValue?.manifest?.slides?.length) return;
                        presenterCtrl?.openPresenter(documentValue, slideIndex, nextIndex => {
                            if (!documentValue || nextIndex === slideIndex || dirty()) return;
                            slideIndex = nextIndex;
                            const slideSelect = byId('presentation-native-slide');
                            if (slideSelect) slideSelect.value = String(nextIndex);
                            selected = '';
                            renderSlide();
                        });
                    },
                    startRemote: () => presenterCtrl?.startRemote(documentValue, slideIndex),
                    stopRemote: () => presenterCtrl?.stopRemote(),
                    history: trigger => sourceActions?.history?.(trigger),
                    preview: trigger => sourceActions?.preview?.(trigger),
                    revisePage: revisePageText,
                    restore: async () => {
                        if (documentValue.version === documentValue.currentVersion) throw new Error('当前已是最新版本。');
                        await begin({ kind: 'restore', documentId: documentValue.id, baseVersion: documentValue.currentVersion, sourceVersion: documentValue.version, title: documentValue.title });
                    },
                    choose: trigger => openPickerModal(trigger),
                    download: () => downloadPackage(),
                    video: () => {
                        const videoPanel = byId('presentation-native-video');
                        setInspectorTab(videoPanel?.classList.contains('hidden') ? 'video' : 'properties');
                    }
                }
            }));
        }
        head.append(titleGroup, headerActions);

        const body = node('div', 'workspace-modal-body presentation-native-body-wrap');

        // 提示横幅
        const banner = node('div', 'presentation-native-banner');
        banner.id = 'presentation-native-banner';
        body.appendChild(banner);

        // 入口双卡片网格
        const entryGrid = node('div', 'presentation-native-entry-grid');
        entryGrid.id = 'presentation-native-entry-grid';

        // Card 1: 导入本地 PPTX 原稿
        const cardUpload = node('div', 'presentation-native-card');
        const cardUploadHead = node('div', 'presentation-native-card-head');
        cardUploadHead.append(
            svgIcon([['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '17 8 12 3 7 8' }], ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }]], 20),
            node('h4', '', '导入本地 PPTX 原稿')
        );
        const cardUploadDesc = node('p', 'presentation-native-card-desc', '解析每一页母版矢量形状、图层层级与文字对象；支持继续编辑或沿用设计。');
        const file = field('选择 PPTX 原稿', 'file'); file.input.id = 'presentation-native-upload'; file.input.accept = '.pptx';
        const upload = button('导入并编辑', importFile, true); upload.id = 'presentation-native-import';
        upload.className = 'btn-primary presentation-native-submit-btn';
        cardUpload.append(cardUploadHead, cardUploadDesc, file.wrapper, upload);

        // Card 2: 打开已有原稿或工作台
        const cardExisting = node('div', 'presentation-native-card');
        const cardExistingHead = node('div', 'presentation-native-card-head');
        cardExistingHead.append(
            svgIcon([['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }]], 20),
            node('h4', '', '继续编辑 PPTX')
        );
        const cardExistingDesc = node('p', 'presentation-native-card-desc', '选择历史导入的原稿版本继续编辑，或直接载入当前工作台文稿微调。');

        const docsWrapper = node('div', 'presentation-native-field-group');
        const docsHead = node('div', 'presentation-native-field-head');
        const docsLabel = node('label', 'presentation-native-field-label', '已有原稿');
        docsLabel.htmlFor = 'presentation-native-documents';
        const docsHeadRight = node('div', 'presentation-native-head-tools');
        const docsCountBadge = node('span', 'presentation-native-count-badge', '0 份');
        docsCountBadge.id = 'presentation-native-docs-count';
        const docsRefreshBtn = node('button', 'presentation-native-refresh-btn', '刷新');
        docsRefreshBtn.type = 'button';
        docsRefreshBtn.id = 'presentation-native-docs-refresh';
        docsRefreshBtn.title = '重新加载历史原稿列表';
        docsRefreshBtn.addEventListener('click', async () => {
            const sequence = epoch;
            try {
                docsRefreshBtn.disabled = true;
                await library(sequence);
            } catch (err) {
                showError(err);
            } finally {
                docsRefreshBtn.disabled = false;
            }
        });
        docsHeadRight.append(docsCountBadge, docsRefreshBtn);
        docsHead.append(docsLabel, docsHeadRight);

        const docsSelect = node('select', 'presentation-native-select');
        docsSelect.id = 'presentation-native-documents';
        docsSelect.addEventListener('change', () => {
            updateDocPreview();
        });
        docsSelect.addEventListener('dblclick', async () => {
            const id = docsSelect.value;
            if (id && await discardAllowed() && current(epoch)) await loadDocument(id);
        });
        docsSelect.addEventListener('keydown', async (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const id = docsSelect.value;
                if (id && await discardAllowed() && current(epoch)) await loadDocument(id);
            }
        });

        const previewBox = node('div', 'presentation-native-doc-preview');
        previewBox.id = 'presentation-native-doc-preview';

        docsWrapper.append(docsHead, docsSelect, previewBox);

        const existingActions = node('div', 'presentation-native-existing-actions');
        const openBtn = button('打开原稿', async () => {
            const sequence = epoch, id = docsSelect.value;
            if (id && await discardAllowed() && current(sequence)) await loadDocument(id);
        });
        openBtn.id = 'presentation-native-open-btn';
        openBtn.disabled = true;

        const currentBtn = button('打开当前工作台文稿', async () => {
            if (!presentationState.active?.id) throw new Error('请先在工作台打开一份文稿。');
            closePickerModal();
            await begin({ kind: 'import', presentationId: presentationState.active.id, title: presentationState.active.title });
        });
        currentBtn.id = 'presentation-native-current-btn';
        currentBtn.className = 'btn-secondary presentation-native-current-btn';
        existingActions.append(openBtn, currentBtn);
        cardExisting.append(cardExistingHead, cardExistingDesc, docsWrapper, existingActions);

        entryGrid.append(cardUpload, cardExisting);
        body.appendChild(entryGrid);

        const status = node('div', 'presentation-evidence-card'); status.id = 'presentation-native-status'; status.setAttribute('aria-live', 'polite');
        body.appendChild(status);

        // 原稿编辑器主体（复用统一三栏工作台骨架：左页面缩略图 / 中画布舞台 / 右 Tab 检视栏）
        const editor = node('div', 'presentation-editor-layout presentation-native-editor hidden'); editor.id = 'presentation-native-editor';

        const rail = node('aside', 'presentation-slide-rail presentation-native-page-rail');
        const railHead = node('div', 'presentation-rail-head');
        const railCount = node('span', 'presentation-native-rail-count', '0 页'); railCount.id = 'presentation-native-page-count';
        railHead.append(node('strong', '', '页面'), railCount);
        const pageList = node('div', 'presentation-slide-list'); pageList.id = 'presentation-native-page-list'; pageList.setAttribute('aria-label', '页面缩略图');
        rail.append(railHead, pageList);

        const stageWrap = node('main', 'presentation-stage-wrap presentation-native-stage-wrap');
        const top = node('div', 'presentation-stage-toolbar presentation-native-toolbar');
        const slides = field('页面', 'select'), versions = field('版本', 'select');
        const zoom = field('缩放', 'select', 'fit', { fit: '适应画布', '0.75': '75%', '1': '100%', '1.25': '125%' });
        slides.input.id = 'presentation-native-slide'; versions.input.id = 'presentation-native-version'; zoom.input.id = 'presentation-native-zoom';
        slides.input.addEventListener('change', async () => {
            const sequence = epoch, next = Number(slides.input.value);
            if (await discardAllowed() && current(sequence)) { slideIndex = next; selected = ''; renderSlide(); }
        });
        versions.input.addEventListener('change', async () => {
            const sequence = epoch, id = documentValue?.id, version = Number(versions.input.value);
            if (id && await discardAllowed() && current(sequence)) await loadDocument(id, version);
        });
        zoom.input.addEventListener('change', () => applyStageZoom());
        const slideMeta = node('span', 'presentation-slide-meta'); slideMeta.id = 'presentation-native-slide-meta';
        top.append(slides.wrapper, versions.wrapper, zoom.wrapper, slideMeta);

        const stageScroll = node('div', 'presentation-stage-scroll presentation-native-stage-scroll');
        const stage = node('div', 'presentation-native-stage'); stage.id = 'presentation-native-stage';
        const picture = node('img'); picture.id = 'presentation-native-preview'; picture.alt = '原稿页面的离线静态预览'; stage.appendChild(picture);
        const overlaySvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); overlaySvg.id = 'presentation-native-selection'; overlaySvg.classList.add('presentation-native-selection'); stage.appendChild(overlaySvg);
        const note = node('p', 'presentation-native-notice'); note.id = 'presentation-native-notice';
        stageScroll.appendChild(stage);
        stageWrap.append(top, stageScroll, note);
        if (typeof ResizeObserver === 'function') {
            let resizeRaf = 0;
            const observer = new ResizeObserver(() => {
                if (resizeRaf || !documentValue) return;
                resizeRaf = window.requestAnimationFrame(() => {
                    resizeRaf = 0;
                    if (documentValue && (byId('presentation-native-zoom')?.value || 'fit') === 'fit') applyStageZoom();
                });
            });
            observer.observe(stageScroll);
        }

        const inspector = node('aside', 'presentation-inspector presentation-native-inspector');
        const inspectorTabs = node('div', 'presentation-inspector-tabs'); inspectorTabs.setAttribute('role', 'tablist');
        const propTab = node('button', 'is-active', '属性'); propTab.type = 'button'; propTab.dataset.nativeInspectorTab = 'properties'; propTab.setAttribute('role', 'tab'); propTab.setAttribute('aria-selected', 'true');
        const commentsTab = node('button', '', '评论'); commentsTab.type = 'button'; commentsTab.dataset.nativeInspectorTab = 'comments'; commentsTab.setAttribute('role', 'tab'); commentsTab.setAttribute('aria-selected', 'false');
        const commentsBadge = node('span', 'presentation-comments-badge hidden'); commentsBadge.id = 'presentation-native-comments-badge';
        commentsTab.appendChild(commentsBadge);
        const videoTab = node('button', '', '离线视频'); videoTab.type = 'button'; videoTab.dataset.nativeInspectorTab = 'video'; videoTab.setAttribute('role', 'tab'); videoTab.setAttribute('aria-selected', 'false');
        propTab.addEventListener('click', () => setInspectorTab('properties'));
        commentsTab.addEventListener('click', () => setInspectorTab('comments'));
        videoTab.addEventListener('click', () => setInspectorTab('video'));
        inspectorTabs.append(propTab, commentsTab, videoTab);

        const aside = node('div', 'presentation-inspector-panel presentation-native-properties'); aside.id = 'presentation-native-properties-panel';
        const objects = field('页面对象', 'select'); objects.input.id = 'presentation-native-object';
        objects.input.addEventListener('change', () => chooseObject(objects.input.value).catch(showError));
        const properties = node('div'); properties.id = 'presentation-native-properties';
        const save = button('保存对象修改', saveObject, true); save.id = 'presentation-native-save';
        aside.append(objects.wrapper, properties, save);

        inspector.append(inspectorTabs, aside, presenterMod?.buildCommentsPanel ? presenterMod.buildCommentsPanel() : node('div', 'hidden'),
            presenterMod?.buildVideoPanel ? presenterMod.buildVideoPanel({ field, button, startVideo }) : node('div', 'hidden'));
        editor.append(rail, stageWrap, inspector);
        body.appendChild(editor);

        modal.append(head, body);
        overlay.appendChild(modal);
        (byId('presentation-editor') || document.body).appendChild(overlay);
        ensurePickerModal();
        overlay.addEventListener('click', event => {
            if (!event.target.closest('details.presentation-dropdown')) closeDropdowns();
            collabApi()?.handleCollabClick?.(event);
        });
        overlay.addEventListener('submit', event => { collabApi()?.handleCollabSubmit?.(event); });
        overlay.addEventListener('keydown', event => { if (event.key === 'Escape') closeDropdowns(); });
    }
    let pickerReturnFocus = null;
    function ensurePickerModal() {
        if (byId('presentation-native-picker-modal')) return byId('presentation-native-picker-modal');
        const pickerOverlay = node('div', 'modal-overlay hidden');
        pickerOverlay.id = 'presentation-native-picker-modal';
        // 点击遮罩层不关闭且阻止事件冒泡，仅通过关闭按钮或 Esc 退出并停留在编辑页面。
        pickerOverlay.addEventListener('click', event => { if (event.target === pickerOverlay) event.stopPropagation(); });
        const pickerDialog = node('section', 'workspace-modal presentation-native-picker-dialog');
        pickerDialog.setAttribute('role', 'dialog');
        pickerDialog.setAttribute('aria-modal', 'true');
        pickerDialog.setAttribute('aria-labelledby', 'presentation-native-picker-title');
        const pickerHead = node('div', 'presentation-create-dialog-head');
        const pickerTitleRow = node('div', 'presentation-create-dialog-title-row');
        const pickerTitleGroup = node('div', 'presentation-create-dialog-title-group');
        const pickerTitle = node('h3', '', '打开其他 PPTX'); pickerTitle.id = 'presentation-native-picker-title';
        pickerTitleGroup.append(pickerTitle, node('p', '', '导入本地 PPTX 原稿或切换编辑其他已保存的原稿；关闭后将停留在当前编辑页面。'));
        const pickerClose = node('button', 'btn-secondary workspace-modal-close', '关闭');
        pickerClose.type = 'button'; pickerClose.id = 'presentation-native-picker-close'; pickerClose.setAttribute('aria-label', '关闭');
        pickerClose.addEventListener('click', () => closePickerModal({ restoreFocus: true }));
        pickerTitleRow.append(pickerTitleGroup, pickerClose);
        pickerHead.appendChild(pickerTitleRow);
        const pickerBody = node('div', 'workspace-modal-body presentation-native-picker-body');
        pickerBody.id = 'presentation-native-picker-body';
        pickerDialog.append(pickerHead, pickerBody);
        pickerOverlay.appendChild(pickerDialog);
        pickerOverlay.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePickerModal({ restoreFocus: true }); }
        });
        document.body.appendChild(pickerOverlay);
        return pickerOverlay;
    }
    function restoreEntryToBody() {
        const body = byId('presentation-native-dialog')?.querySelector('.presentation-native-body-wrap');
        const banner = byId('presentation-native-banner');
        const entryGrid = byId('presentation-native-entry-grid');
        const status = byId('presentation-native-status');
        if (!body || !status) return;
        if (banner && banner.parentElement !== body) body.insertBefore(banner, status);
        if (entryGrid && entryGrid.parentElement !== body) body.insertBefore(entryGrid, status);
    }
    function closePickerModal({ restoreFocus = false } = {}) {
        const pickerOverlay = byId('presentation-native-picker-modal');
        if (!pickerOverlay || pickerOverlay.classList.contains('hidden')) return;
        pickerOverlay.classList.add('hidden');
        restoreEntryToBody();
        if (documentValue) byId('presentation-native-entry-grid')?.classList.add('hidden');
        const target = pickerReturnFocus;
        pickerReturnFocus = null;
        if (restoreFocus && target?.isConnected) target.focus();
    }
    async function openPickerModal(trigger = null) {
        const sequence = epoch;
        const pickerOverlay = ensurePickerModal();
        const pickerBody = byId('presentation-native-picker-body');
        const banner = byId('presentation-native-banner');
        const entryGrid = byId('presentation-native-entry-grid');
        if (banner) pickerBody.appendChild(banner);
        if (entryGrid) {
            entryGrid.classList.remove('hidden');
            pickerBody.appendChild(entryGrid);
        }
        pickerReturnFocus = trigger || document.activeElement;
        pickerOverlay.classList.remove('hidden');
        byId('presentation-native-picker-close')?.focus();
        await loadEntry(sequence, { resume: false });
    }
    function setInspectorTab(name = 'properties') {
        const activeTab = ['properties', 'comments', 'video'].includes(name) ? name : 'properties';
        byId('presentation-native-properties-panel')?.classList.toggle('hidden', activeTab !== 'properties');
        byId('presentation-native-comments-panel')?.classList.toggle('hidden', activeTab !== 'comments');
        byId('presentation-native-video')?.classList.toggle('hidden', activeTab !== 'video');
        byId('presentation-native-modal')?.querySelectorAll('[data-native-inspector-tab]').forEach(tab => {
            const active = tab.dataset.nativeInspectorTab === activeTab;
            tab.classList.toggle('is-active', active);
            tab.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        if (activeTab === 'comments' && documentValue?.id) collabApi()?.loadComments?.(documentValue.id);
    }
    function applyStageZoom() {
        const stage = byId('presentation-native-stage');
        const scroll = stage?.closest('.presentation-native-stage-scroll');
        const zoom = byId('presentation-native-zoom')?.value || 'fit';
        if (!stage) return;
        stage.dataset.zoom = zoom;
        const zoomed = zoom !== 'fit';
        scroll?.classList.toggle('is-zoomed', zoomed);
        const manifest = documentValue?.manifest;
        const aspect = manifest?.width > 0 && manifest?.height > 0 ? manifest.width / manifest.height : 16 / 9;
        stage.style.setProperty('--slide-aspect', manifest?.width > 0 && manifest?.height > 0 ? `${manifest.width} / ${manifest.height}` : '16 / 9');
        if (zoomed) {
            const ratio = Number(zoom);
            stage.style.width = Number.isFinite(ratio) && ratio > 0 ? `${Math.round(1200 * ratio)}px` : '';
            return;
        }
        if (!scroll || window.innerWidth <= 760) { stage.style.width = ''; return; }
        const style = window.getComputedStyle(scroll);
        const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
        const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
        const availW = Math.max(0, scroll.clientWidth - padX);
        const availH = Math.max(0, scroll.clientHeight - padY);
        if (availW < 120) { stage.style.width = ''; return; }
        // 按单页可视区宽高取较小约束等比适配，确保默认「适应画布」模式下不出现垂直滚动条。
        const maxW = Math.min(availW, 1440);
        const targetW = availH >= 120 ? Math.min(maxW, Math.floor(availH * aspect)) : maxW;
        const nextW = Math.max(240, Math.floor(targetW));
        const prevW = parseFloat(stage.style.width) || stage.offsetWidth;
        if (Math.abs(nextW - prevW) > 2 || !stage.style.width) stage.style.width = `${nextW}px`;
    }
    async function library(sequence) {
        const data = await helpers.requestJson(API + '/documents');
        if (!current(sequence)) return;
        cachedDocuments = Array.isArray(data.documents) ? data.documents : [];
        const selector = byId('presentation-native-documents');
        const countBadge = byId('presentation-native-docs-count');
        if (countBadge) {
            countBadge.textContent = `${cachedDocuments.length} 份`;
        }
        if (selector) {
            selector.replaceChildren();
            if (cachedDocuments.length === 0) {
                const emptyOpt = new Option('暂无历史原稿（请在左侧导入或载入工作台）', '');
                emptyOpt.disabled = true;
                selector.appendChild(emptyOpt);
                selector.disabled = true;
            } else {
                selector.disabled = false;
                selector.appendChild(new Option(`选择已有原稿（共 ${cachedDocuments.length} 份）...`, ''));
                cachedDocuments.forEach(item => {
                    const timeStr = formatDocTime(item.updated_at || item.created_at);
                    const sharedTag = item.is_owner === false ? ' · 共享' : '';
                    const label = `《${item.title}》 · v${item.current_version}${sharedTag}${timeStr ? `（${timeStr}）` : ''}`;
                    selector.appendChild(new Option(label, item.id));
                });
            }
            if (documentValue && cachedDocuments.some(item => String(item.id) === String(documentValue.id))) {
                selector.value = documentValue.id;
            }
        }
        updateDocPreview();
    }
    async function open(source = null, options = {}) {
        if (!await close({ restoreFocus: false })) return;
        await ensurePresenterModule();
        ensureView();
        returnFocus = options.trigger || document.activeElement;
        sourceActions = options;
        revisionModelId = source?.modelId || '';
        byId('presentation-native-revise-page')?.classList.toggle('hidden', !revisionModelId);
        const sequence = ++epoch, modal = byId('presentation-native-modal');
        if (modal.dataset.owner !== actor()) {
            documentValue = null; job = null; selected = ''; readPatch = null; slideIndex = 0;
            byId('presentation-native-status').replaceChildren();
        }
        modal.dataset.owner = actor();
        const editor = byId('presentation-editor');
        editor?.classList.add('is-native-presentation');
        editor?.classList.remove('hidden');
        byId('presentation-library')?.classList.add('hidden');
        modal.classList.remove('hidden');
        byId('presentation-native-title').textContent = source?.title || '打开 PPTX';
        byId('presentation-native-back').textContent = !editor ? '关闭' : presentationState.active ? '返回演示文稿' : '返回文稿库';
        byId('presentation-native-back').focus();
        const historyBtn = byId('presentation-native-history');
        if (historyBtn) historyBtn.hidden = !options.history;
        const deliveredBtn = byId('presentation-native-delivered');
        if (deliveredBtn) deliveredBtn.hidden = !options.preview;
        closePickerModal();
        restoreEntryToBody();
        byId('presentation-native-dialog')?.classList.remove('has-document');
        byId('presentation-native-head-meta')?.classList.add('hidden');
        byId('presentation-native-entry-grid')?.classList.toggle('hidden', Boolean(source));
        byId('presentation-native-editor')?.classList.add('hidden');
        setInspectorTab('properties');
        try {
            if (source?.nativeDocumentId) {
                byId('presentation-native-banner').replaceChildren();
                byId('presentation-native-status').textContent = '正在打开共享演示文稿…';
                await loadDocument(source.nativeDocumentId);
            } else if (source?.sourceRenditionId || source?.sourceAssetId) {
                byId('presentation-native-banner').replaceChildren();
                byId('presentation-native-status').textContent = '正在打开演示文稿…';
                await begin({ kind: 'import', ...source });
            } else await loadEntry(sequence);
        }
        catch (error) { if (current(sequence)) showError(error); }
    }
    async function loadEntry(sequence, { resume = true } = {}) {
        const { engine } = await helpers.requestJson(API + '/info');
        if (!current(sequence)) return;
        byId('presentation-native-import').disabled = !engine.enabled;
        const banner = byId('presentation-native-banner');
        if (banner) {
            banner.replaceChildren();
            const pill = node('span', 'presentation-native-mode-pill' + (engine.enabled ? ' is-active' : ''), engine.enabled ? '原稿制作服务就绪' : '原稿服务未连接');
            const msg = node('span', 'presentation-native-mode-text', engine.enabled ? '可编辑原生PPTX对象、保存版本并制作离线页面视频。' : '原稿编辑与视频需要完整制作服务；标准PPT创建、编辑和导出仍可使用。');
            banner.append(pill, msg);
        }
        if (!engine.enabled) { showError(new Error(engine.message)); return; }
        await library(sequence);
        if (!current(sequence)) return;
        const currentBtn = byId('presentation-native-current-btn');
        if (currentBtn) {
            const activeTitle = presentationState?.active?.title;
            currentBtn.title = activeTitle ? `载入工作台当前文稿《${activeTitle}》` : '工作台当前暂未打开任何文稿';
        }
        const data = resume ? await helpers.requestJson(API + '/jobs/latest') : {};
        if (!current(sequence)) return;
        if (data.task && (data.task.status !== 'completed' || data.task.result?.file)) {
            job = data.task;
            await poll(job.id, sequence);
        } else {
            byId('presentation-native-status').replaceChildren();
            delete byId('presentation-native-status').dataset.jobStatus;
        }
    }
    async function importFile() {
        const sequence = epoch;
        const file = byId('presentation-native-upload').files?.[0];
        if (!file || !/\.pptx$/i.test(file.name)) throw new Error('请选择PPTX原稿。');
        const body = new FormData(); body.append('file', file); body.append('assetType', 'attachment');
        const { asset } = await helpers.requestJson('/api/apps/presentations/assets', { method: 'POST', body });
        if (!current(sequence)) return;
        closePickerModal();
        await begin({ kind: 'import', sourceAssetId: String(asset.id), title: file.name.replace(/\.pptx$/i, '') });
    }
    async function begin(input) {
        const sequence = epoch;
        if (job?.status === 'working') throw new Error('已有原稿任务正在执行，请等待完成或停止后再操作。');
        if (input.kind !== 'patch' && !await discardAllowed()) return;
        if (!current(sequence)) return;
        const data = await helpers.requestJson(API + '/jobs', post(input));
        if (!current(sequence)) return;
        job = data.task;
        if (job.reused && job.status === 'completed' && job.result?.documentId) {
            helpers?.loadDocuments?.().catch(() => {});
            await loadDocument(job.result.documentId);
        } else await poll(job.id, sequence);
    }
    async function poll(id, sequence, retries = 0) {
        if (!current(sequence)) return;
        let data;
        try { data = await helpers.requestJson(API + '/jobs/' + encodeURIComponent(id)); }
        catch (error) {
            if (!current(sequence)) return;
            if (retries < 8 && (!error.status || error.status >= 500)) {
                byId('presentation-native-status').appendChild(node('p', 'presentation-empty-note', '暂时无法读取进度，正在重新连接；不会重复创建任务。'));
                window.setTimeout(() => poll(id, sequence, retries + 1).catch(error => { if (current(sequence)) showError(error); }), 3000); return;
            }
            throw error;
        }
        if (!current(sequence)) return;
        job = data.task; renderJob();
        if (job.status === 'working') window.setTimeout(() => poll(id, sequence).catch(error => { if (current(sequence)) showError(error); }), 1500);
        else if (job.status === 'completed' && job.result?.documentId && !job.result.file) {
            const result = job.result; readPatch = null;
            await library(sequence);
            helpers?.loadDocuments?.().catch(() => {});
            if (current(sequence)) await loadDocument(result.documentId);
        }
    }
    function renderJob() {
        const panel = byId('presentation-native-status'); panel.replaceChildren();
        const busy = job.status === 'working';
        for (const control of byId('presentation-native-modal').querySelectorAll('.presentation-native-doc-action, .presentation-native-toolbar input, .presentation-native-toolbar select, .presentation-native-toolbar button, #presentation-native-editor input, #presentation-native-editor textarea, #presentation-native-editor select, #presentation-native-editor button')) {
            if (busy && control.dataset.nativeBusy === undefined) { control.dataset.nativeBusy = control.disabled ? 'disabled' : 'enabled'; control.disabled = true; }
            else if (!busy && control.dataset.nativeBusy !== undefined) { control.disabled = control.dataset.nativeBusy === 'disabled'; delete control.dataset.nativeBusy; }
        }
        panel.dataset.jobStatus = job.status || '';
        panel.append(
            node('strong', 'presentation-native-status-badge', { working: '正在处理', completed: '处理完成', failed: '处理未完成', cancelled: '已停止', expired: '任务已过期' }[job.status] || '原稿任务'),
            node('p', 'presentation-native-status-text', job.error?.message || job.progress?.message || '正在准备。')
        );
        const jobId = job.id;
        if (job.status === 'working') panel.appendChild(button('停止任务', async () => {
            const sequence = ++epoch;
            try {
                const data = await helpers.requestJson(API + '/jobs/' + jobId + '/cancel', post({}));
                if (current(sequence)) { job = data.task; renderJob(); }
            } catch (error) {
                if (current(sequence)) {
                    panel.appendChild(node('p', 'presentation-empty-note', error.message));
                    window.setTimeout(() => poll(jobId, sequence).catch(failure => { if (current(sequence)) showError(failure); }), 3000);
                }
            }
        }));
        if (job.recoverable) panel.appendChild(button('从检查点继续', async () => {
            const sequence = ++epoch;
            try { await helpers.requestJson(API + '/jobs/' + jobId + '/resume', post({})); await poll(jobId, sequence); }
            catch (error) { if (current(sequence)) panel.appendChild(node('p', 'presentation-empty-note', error.message)); }
        }));
        if (job.result?.file) panel.appendChild(button('下载MP4视频', async () => {
            const sequence = epoch, file = job.result.file, data = await helpers.requestJson('/api/agents/renditions/' + file.renditionId + '/download-token', post({}));
            if (current(sequence)) triggerDownload('/api/agents/renditions/' + file.renditionId + '/download?token=' + encodeURIComponent(data.token), file.filename);
        }));
    }
    async function loadDocument(id, version = null) {
        const sequence = ++epoch;
        if (!current(sequence)) return;
        const suffix = version === null ? '' : '/versions/' + version;
        const url = API + '/documents/' + encodeURIComponent(id);
        let data, history;
        try { [data, history] = await Promise.all([helpers.requestJson(url + suffix), helpers.requestJson(url + '/versions')]); }
        catch (error) { if (current(sequence)) showError(error); return; }
        if (!current(sequence)) return;
        documentValue = data.document;
        closePickerModal();
        byId('presentation-native-status').replaceChildren();
        delete byId('presentation-native-status').dataset.jobStatus;
        byId('presentation-native-title').textContent = documentValue.title;
        const headMeta = byId('presentation-native-head-meta');
        if (headMeta) {
            const roleSuffix = documentValue.isOwner === false
                ? ' · ' + ({ editor: '共享可编辑', commenter: '共享可评论', viewer: '共享只读' }[documentValue.collaboratorRole] || '共享')
                : '';
            headMeta.textContent = `原生 PPTX · v${documentValue.version}${roleSuffix}`;
            headMeta.classList.remove('hidden');
        }
        const editable = canEditDoc();
        byId('presentation-native-revise-page')?.classList.toggle('hidden', !revisionModelId || !editable);
        byId('presentation-native-restore-btn')?.classList.toggle('hidden', !editable);
        byId('presentation-native-remote-start-btn')?.classList.toggle('hidden', !editable);
        const commentForm = byId('presentation-native-comment-form');
        if (commentForm) commentForm.classList.toggle('hidden', !canCommentDoc());
        collabApi()?.startPresenceHeartbeat?.(documentValue.id, () => `slide_${slideIndex}`, NATIVE_COLLAB_TARGETS);
        collabApi()?.loadComments?.(documentValue.id);
        byId('presentation-native-dialog')?.classList.add('has-document');
        byId('presentation-native-entry-grid')?.classList.add('hidden');
        byId('presentation-native-documents').value = documentValue.id;
        updateDocPreview();
        selected = ''; slideIndex = Math.min(slideIndex, documentValue.manifest.slides.length - 1); readPatch = null;
        const pageCount = byId('presentation-native-page-count');
        if (pageCount) pageCount.textContent = `${documentValue.manifest.slides.length} 页`;
        const selector = byId('presentation-native-slide'); selector.replaceChildren();
        documentValue.manifest.slides.forEach(slide => selector.appendChild(new Option('第' + (slide.index + 1) + '页', String(slide.index)))); selector.value = String(slideIndex);
        const thumbnails = documentValue.manifest.slides.map(slide => {
            const label = `第 ${slide.index + 1} 页`;
            const thumb = button('', async () => {
                const pageSequence = epoch;
                if (!await discardAllowed() || !current(pageSequence)) return;
                slideIndex = slide.index; selector.value = String(slide.index); selected = ''; renderSlide();
            });
            thumb.className = 'presentation-slide-thumb'; thumb.setAttribute('aria-label', label);
            const num = node('span', 'presentation-slide-number', String(slide.index + 1));
            const image = node('img'); image.src = slide.previewUrl; image.alt = ''; image.loading = 'lazy';
            thumb.append(num, image, node('small', '', label));
            return thumb;
        });
        byId('presentation-native-page-list').replaceChildren(...thumbnails);
        const versions = byId('presentation-native-version'); versions.replaceChildren();
        history.versions.forEach(item => versions.appendChild(new Option('版本' + item.version, String(item.version)))); versions.value = String(documentValue.version);
        const zoomSelect = byId('presentation-native-zoom');
        if (zoomSelect) zoomSelect.value = 'fit';
        const noticeEl = byId('presentation-native-notice');
        if (noticeEl) {
            noticeEl.textContent = `${documentValue.title} · v${documentValue.version}。${documentValue.manifest.previewNotice} 拖动对象后点击“保存对象修改”。`;
            noticeEl.title = noticeEl.textContent;
        }
        setInspectorTab('properties');
        byId('presentation-native-editor').classList.remove('hidden');
        applyStageZoom();
        window.requestAnimationFrame(() => { if (current(sequence)) applyStageZoom(); });
        window.Pivot?.moduleApi?.('apps.presentations.nativePresenter')?.renderNarrationRows?.(documentValue.manifest.slides);
        renderSlide();
    }
    function renderSlide() {
        const slide = documentValue.manifest.slides[slideIndex];
        const totalSlides = documentValue.manifest.slides.length;
        const slideMeta = byId('presentation-native-slide-meta');
        if (slideMeta) slideMeta.textContent = `第 ${slide.index + 1} / ${totalSlides} 页 · v${documentValue.version}`;
        Array.from(byId('presentation-native-page-list').children).forEach((thumb, index) => {
            thumb.classList.toggle('is-active', index === slideIndex);
            thumb.setAttribute('aria-current', index === slideIndex ? 'page' : 'false');
        });
        byId('presentation-native-preview').src = slide.previewUrl;
        const propApi = window.Pivot.moduleApi('apps.presentations.nativeProperties');
        const selector = byId('presentation-native-object'); selector.replaceChildren(new Option('选择页面对象', ''));
        slide.objects.forEach(object => {
            const label = typeof propApi?.formatObjectOption === 'function'
                ? propApi.formatObjectOption(object)
                : (object.parentId ? '　' : '') + object.name + ' · ' + ({ sp: '形状/文字', pic: '图片', grpSp: '组合', graphicFrame: object.chart ? '图表' : object.table ? '表格' : '原生图形', cxnSp: '连接线' }[object.kind] || '对象');
            selector.appendChild(new Option(label, object.id));
        });
        selector.value = selected;
        readPatch = propApi.render(byId('presentation-native-properties'), slide.objects.find(item => item.id === selected), { node, field });
        byId('presentation-native-save').disabled = !canEditDoc() || documentValue.version !== documentValue.currentVersion;
        collabApi()?.renderComments?.();
        collabApi()?.sendPresenceHeartbeat?.();
        void presenterCtrl?.syncRemoteSlide(slideIndex);
        renderSelection();
    }
    async function syncLatestVersion() {
        if (!documentValue?.id) return;
        const sequence = epoch;
        const { versions } = await helpers.requestJson(API + '/documents/' + encodeURIComponent(documentValue.id) + '/versions');
        if (!current(sequence)) return;
        const latest = Number(versions?.[0]?.version || documentValue.currentVersion || 1);
        if (latest > Number(documentValue.currentVersion || 1) || latest !== Number(documentValue.version || 1)) {
            if (!await discardAllowed() || !current(sequence)) return;
            await loadDocument(documentValue.id, latest);
            notify(`已同步至最新版本 v${latest}。`);
        } else {
            collabApi()?.loadComments?.(documentValue.id);
            notify(`当前已是最新版本 v${latest}。`);
        }
    }
    async function chooseObject(id) {
        const sequence = epoch, page = slideIndex;
        if (id === selected || !await discardAllowed() || !current(sequence) || page !== slideIndex) return;
        selected = id; renderSlide();
    }
    function renderSelection() {
        const svg = byId('presentation-native-selection'), manifest = documentValue.manifest, objects = manifest.slides[slideIndex].objects;
        svg.replaceChildren(); svg.setAttribute('viewBox', `0 0 ${manifest.width} ${manifest.height}`);
        const propApi = window.Pivot.moduleApi('apps.presentations.nativeProperties');
        const geometry = window.Pivot.moduleApi('apps.presentations.nativeGeometry'), scene = geometry.scene(objects);
        for (const object of objects) {
            const box = scene.get(object.id); if (!box || object.hidden || box.width <= 0 || box.height <= 0) continue;
            const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            for (const key of ['x', 'y', 'width', 'height']) rect.setAttribute(key, String(box[key])); rect.classList.add('presentation-native-hit');
            if (object.id === selected) rect.classList.add('is-selected');
            rect.setAttribute('aria-label', typeof propApi?.localizeObjectName === 'function' ? propApi.localizeObjectName(object) : object.name);
            rect.addEventListener('pointerdown', event => {
                if (job?.status === 'working') return;
                if (object.id !== selected) { void chooseObject(object.id); return; }
                if (!canEditDoc() || documentValue.version !== documentValue.currentVersion) return;
                event.preventDefault(); rect.setPointerCapture(event.pointerId);
                const start = screenPoint(svg, event.clientX, event.clientY);
                const x = byId('presentation-native-properties').querySelector('[data-native-frame="x"]'), y = byId('presentation-native-properties').querySelector('[data-native-frame="y"]');
                if (!x || !y) return;
                const baseX = Number(x.value), baseY = Number(y.value);
                const move = moveEvent => {
                    const next = screenPoint(svg, moveEvent.clientX, moveEvent.clientY), delta = geometry.localDelta(box.parent, next.x - start.x, next.y - start.y);
                    x.value = String(Math.round((baseX + delta.x) * 10) / 10); y.value = String(Math.round((baseY + delta.y) * 10) / 10);
                    rect.setAttribute('x', String(box.x + next.x - start.x)); rect.setAttribute('y', String(box.y + next.y - start.y));
                };
                const stop = () => { rect.removeEventListener('pointermove', move); rect.removeEventListener('pointerup', stop); rect.removeEventListener('pointercancel', stop); };
                rect.addEventListener('pointermove', move); rect.addEventListener('pointerup', stop); rect.addEventListener('pointercancel', stop);
            }); svg.appendChild(rect);
        }
    }
    function screenPoint(svg, x, y) { const point = svg.createSVGPoint(); point.x = x; point.y = y; return point.matrixTransform(svg.getScreenCTM().inverse()); }
    async function saveObject() {
        const patch = readPatch?.(); if (!patch) throw new Error('当前对象没有待保存的修改。');
        await begin({ kind: 'patch', documentId: documentValue.id, baseVersion: documentValue.version, title: documentValue.title, patches: [{ ...patch, slideIndex }] });
    }
    async function revisePageText() {
        if (!documentValue || documentValue.version !== documentValue.currentVersion || dirty() || job?.status === 'working') {
            throw new Error('请选择最新版本并保存当前编辑后再修改。');
        }
        const sequence = epoch, { id, version, title } = documentValue, page = slideIndex;
        const samePage = () => current(sequence) && documentValue?.id === id && documentValue.version === version && slideIndex === page && !dirty();
        const instruction = await window.Pivot.legacy.showInputPrompt?.({ title: `修改第 ${page + 1} 页文字`, message: '填写修改要求。本次保存为新版本，保留其他页面。', multiline: true, required: true, maxLength: 2000 });
        if (!instruction?.trim() || !samePage()) return;
        const revise = byId('presentation-native-revise-page');
        revise.disabled = true;
        try {
            const { patches } = await helpers.requestJson(API + '/documents/' + encodeURIComponent(id) + '/ai/page-revision',
                post({ baseVersion: version, slideIndex: page, instruction: instruction.trim(), model: revisionModelId }));
            if (samePage()) {
                revise.disabled = false;
                await begin({ kind: 'patch', documentId: id, baseVersion: version, title, patches });
            }
        } finally {
            if (current(sequence) && job?.status !== 'working') revise.disabled = false;
        }
    }
    function triggerDownload(url, filename) { const link = node('a'); link.href = url; link.download = filename; document.body.appendChild(link); link.click(); link.remove(); }
    function downloadPackage() { triggerDownload(API + '/documents/' + documentValue.id + '/download?version=' + documentValue.version, documentValue.title + '.pptx'); }
    async function startVideo() {
        const sequence = epoch;
        if (dirty()) throw new Error('请先保存当前对象修改，再导出视频。');
        if (!byId('presentation-native-video-accept').checked) throw new Error('请先确认页面视频模式及静态预览。');
        const narration = [];
        for (const input of byId('presentation-native-narration').querySelectorAll('input[type="file"]')) if (input.files?.[0]) {
            const body = new FormData(); body.append('file', input.files[0]); body.append('assetType', 'audio');
            const { asset } = await helpers.requestJson('/api/apps/presentations/assets', { method: 'POST', body }); narration.push({ slideIndex: Number(input.dataset.narrationSlide), assetId: String(asset.id) });
            if (!current(sequence)) return;
        }
        await begin({
            kind: 'video', documentId: documentValue.id, baseVersion: documentValue.version, title: documentValue.title, mode: 'page_video', acknowledgeStatic: true,
            duration: Number(byId('presentation-native-video-duration').value), resolution: byId('presentation-native-video-resolution').value, fps: Number(byId('presentation-native-video-fps').value), transition: byId('presentation-native-video-transition').value, narration
        });
    }
    function bind(state, suppliedHelpers) {
        presentationState = state; helpers = suppliedHelpers;
        if (!presenterCtrl && window.Pivot?.moduleApi?.('apps.presentations.nativePresenter')?.create) {
            presenterCtrl = window.Pivot.moduleApi('apps.presentations.nativePresenter').create({ requestJson: helpers.requestJson, toast: notify });
        }
        if (bound) return; bound = true;
        document.addEventListener('click', event => {
            const entry = event.target.closest?.('[data-presentation-native-open]');
            if (entry) void open(null, { trigger: entry.closest('details')?.querySelector('summary') || entry }).catch(showError);
        });
        window.addEventListener('beforeunload', event => {
            if (!current(epoch) || !dirty()) return;
            event.preventDefault();
            event.returnValue = '';
        });
    }
    window.Pivot.exposeModule('apps.presentations.native', { bind, open, close });
})();
