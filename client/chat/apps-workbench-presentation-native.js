(function () {
    'use strict';
    const API = '/api/apps/presentations/native';
    let revisionModelId = '', returnFocus = null, sourceActions = null, presenterCtrl = null, pendingUploadTrigger = null;
    let bound = false, helpers, presentationState, documentValue = null, slideIndex = 0, selected = '', readPatch = null, jobs, epoch = 0;
    const pendingPatches = new Map();
    const patchKey = (page, objectId) => `${page}:${objectId}`;
    let previewSamplerCache = null;
    const canvasApi = () => window.Pivot.moduleApi('apps.presentations.nativeCanvas') || {};
    const ensureSamplerCache = () => previewSamplerCache ||= canvasApi().createPreviewSamplerCache?.() || { reset() {}, get() { return null; } };
    let activeInlineEditor = null;
    const byId = id => document.getElementById(id);
    const actor = () => String(window.Pivot.legacy?.currentUser?.id || '');
    let nativeCollaboration;
    const collabApi = () => nativeCollaboration ||= window.Pivot.moduleApi('apps.presentations.collab')?.createNative?.();
    const canPresentDoc = () => Boolean(documentValue && (documentValue.isOwner !== false || window.Pivot.legacy.currentUser?.role === 'admin'));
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
        if (!window.Pivot.moduleApi('apps.presentations.nativeCanvas')?.resolveVisualBox && typeof window.Pivot?.loadScriptOnce === 'function') {
            await window.Pivot.loadScriptOnce('/chat/apps-workbench-presentation-native-canvas.js');
        }
        if (!window.Pivot.moduleApi('apps.presentations.nativeJobs')?.create) await window.Pivot.loadScriptOnce('/chat/apps-workbench-presentation-native-jobs.js');
        jobs ||= window.Pivot.moduleApi('apps.presentations.nativeJobs').create({
            sequence: () => epoch, current, node, button, showError, download: triggerDownload,
            request: (...args) => helpers.requestJson(...args),
            async completed(result, afterSave) {
                helpers?.loadDocuments?.().catch(() => {});
                const loaded = await loadDocument(result.documentId);
                if (loaded) {
                    afterSave?.(result);
                }
            }
        });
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
    const svgIcon = (...args) => window.Pivot.moduleApi('apps.presentations.nativeProperties').svgIcon(...args);
    function stageCurrentPatch() {
        if (!documentValue || !selected || typeof readPatch !== 'function') return;
        const key = patchKey(slideIndex, selected);
        const patch = readPatch();
        if (patch) pendingPatches.set(key, { ...patch, slideIndex });
        else pendingPatches.delete(key);
    }
    function collectPendingPatches() {
        stageCurrentPatch();
        return Array.from(pendingPatches.values());
    }
    function dirty() {
        stageCurrentPatch();
        return pendingPatches.size > 0;
    }
    async function discardAllowed() {
        const count = collectPendingPatches().length;
        if (!count) return true;
        return Boolean(await window.Pivot.legacy.showConfirm?.(
            '尚未保存对象修改',
            `当前共有 ${count} 处对象修改尚未保存，离开后将丢弃。是否继续？`
        ));
    }
    async function close({ restoreFocus = true } = {}) {
        const sequence = epoch, view = byId('presentation-native-modal');
        if (!view || view.classList.contains('hidden')) return true;
        if (view.dataset.owner === actor() && (!await discardAllowed() || !current(sequence))) return false;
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
        closeInlineTextEditor({ commit: false });
        jobs?.reset(); pendingPatches.clear(); ensureSamplerCache().reset(); documentValue = null; selected = ''; readPatch = null; slideIndex = 0; sourceActions = null;
        delete view.dataset.documentId;
        const uploadInput = byId('presentation-native-upload');
        if (uploadInput) uploadInput.value = '';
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
        helpers?.resumePresence?.();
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
                            if (!documentValue || nextIndex === slideIndex || dirty() || jobs.busy()) return;
                            slideIndex = nextIndex;
                            const slideSelect = byId('presentation-native-slide');
                            if (slideSelect) slideSelect.value = String(nextIndex);
                            selected = '';
                            renderSlide();
                        });
                    },
                    startRemote: () => canPresentDoc() && presenterCtrl?.startRemote(documentValue, slideIndex),
                    stopRemote: () => presenterCtrl?.stopRemote(),
                    history: trigger => sourceActions?.history?.(trigger),
                    preview: trigger => sourceActions?.preview?.(trigger),
                    revisePage: revisePageText,
                    restore: async () => {
                        if (documentValue.version === documentValue.currentVersion) throw new Error('当前已是最新版本。');
                        await begin({ kind: 'restore', documentId: documentValue.id, baseVersion: documentValue.currentVersion, sourceVersion: documentValue.version, title: documentValue.title });
                    },
                    choose: trigger => pickLocalPptx(trigger),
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
        slides.input.addEventListener('change', () => {
            const next = Number(slides.input.value);
            if (next === slideIndex || jobs?.busy()) { slides.input.value = String(slideIndex); return; }
            stageCurrentPatch();
            slideIndex = next; slides.input.value = String(next); selected = ''; renderSlide();
        });
        versions.input.addEventListener('change', async () => {
            const sequence = epoch, id = documentValue?.id, version = Number(versions.input.value);
            versions.input.value = String(documentValue?.version || '');
            if (id && version !== documentValue.version && await discardAllowed() && current(sequence)) await loadDocument(id, version);
        });
        zoom.input.addEventListener('change', () => applyStageZoom());
        const slideMeta = node('span', 'presentation-slide-meta'); slideMeta.id = 'presentation-native-slide-meta';
        top.append(slides.wrapper, versions.wrapper, zoom.wrapper, slideMeta);

        const stageScroll = node('div', 'presentation-stage-scroll presentation-native-stage-scroll');
        const stage = node('div', 'presentation-native-stage'); stage.id = 'presentation-native-stage';
        const picture = node('img'); picture.id = 'presentation-native-preview'; picture.alt = '原稿页面的离线静态预览';
        picture.addEventListener('load', () => {
            ensureSamplerCache().reset();
            if (documentValue) renderSelection();
        });
        stage.appendChild(picture);
        const overlaySvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); overlaySvg.id = 'presentation-native-selection'; overlaySvg.classList.add('presentation-native-selection');
        overlaySvg.addEventListener('pointerdown', event => {
            if (event.target === overlaySvg && selected) chooseObject('');
        });
        stage.appendChild(overlaySvg);
        const inlineLayer = node('div', 'presentation-native-inline-layer'); inlineLayer.id = 'presentation-native-inline-layer';
        stage.appendChild(inlineLayer);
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
        objects.input.addEventListener('change', () => chooseObject(objects.input.value));
        const properties = node('div'); properties.id = 'presentation-native-properties';
        const pendingBar = node('div', 'presentation-native-pending-bar hidden'); pendingBar.id = 'presentation-native-pending-bar';
        const pendingCount = node('span', 'presentation-native-pending-count'); pendingCount.id = 'presentation-native-pending-count';
        const resetPendingBtn = button('重置未保存', () => {
            if (!documentValue || jobs?.busy()) return;
            pendingPatches.clear();
            renderSlide();
        });
        resetPendingBtn.id = 'presentation-native-reset-pending';
        resetPendingBtn.className = 'btn-secondary btn-xs presentation-native-reset-btn';
        pendingBar.append(pendingCount, resetPendingBtn);
        const save = button('保存对象修改', saveObject, true); save.id = 'presentation-native-save';
        aside.append(objects.wrapper, properties, pendingBar, save);

        inspector.append(inspectorTabs, aside, presenterMod?.buildCommentsPanel ? presenterMod.buildCommentsPanel() : node('div', 'hidden'),
            presenterMod?.buildVideoPanel ? presenterMod.buildVideoPanel({ field, button, startVideo }) : node('div', 'hidden'));
        editor.append(rail, stageWrap, inspector);
        body.appendChild(editor);

        modal.append(head, body);
        overlay.appendChild(modal);
        (byId('presentation-editor') || document.body).appendChild(overlay);
        overlay.addEventListener('click', event => {
            if (!event.target.closest('details.presentation-dropdown')) closeDropdowns();
            if (collabApi()?.handleCollabClick?.(event)) event.stopPropagation();
        });
        overlay.addEventListener('submit', event => { if (collabApi()?.handleCollabSubmit?.(event)) event.stopPropagation(); });
        overlay.addEventListener('keydown', event => { if (event.key === 'Escape') closeDropdowns(); });
    }
    function ensureUploadInput() {
        let input = byId('presentation-native-upload');
        if (input) return input;
        input = document.createElement('input');
        input.type = 'file';
        input.id = 'presentation-native-upload';
        input.accept = '.pptx';
        input.className = 'hidden';
        input.setAttribute('aria-label', '选择本地 PPTX 原稿');
        input.addEventListener('change', () => {
            const selectedFile = input.files?.[0];
            input.value = '';
            const trigger = pendingUploadTrigger;
            pendingUploadTrigger = null;
            if (!selectedFile) return;
            if (!/\.pptx$/i.test(selectedFile.name)) {
                notify('请选择 .pptx 格式的演示文稿文件。', 'warning');
                return;
            }
            void open({ localFile: selectedFile, title: selectedFile.name.replace(/\.pptx$/i, '') }, { trigger }).catch(showError);
        });
        document.body.appendChild(input);
        return input;
    }
    function pickLocalPptx(trigger = null) {
        pendingUploadTrigger = trigger || document.activeElement;
        const input = ensureUploadInput();
        input.value = '';
        input.click();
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
    async function open(source = null, options = {}) {
        if (!source) {
            pickLocalPptx(options.trigger);
            return;
        }
        if (!await close({ restoreFocus: false })) return;
        await ensurePresenterModule();
        ensureView();
        returnFocus = options.trigger || document.activeElement;
        sourceActions = options;
        revisionModelId = source?.modelId || '';
        byId('presentation-native-revise-page')?.classList.toggle('hidden', !revisionModelId);
        const sequence = ++epoch, modal = byId('presentation-native-modal');
        if (modal.dataset.owner !== actor()) {
            jobs?.reset(); pendingPatches.clear(); documentValue = null; selected = ''; readPatch = null; slideIndex = 0;
            byId('presentation-native-status').replaceChildren();
        }
        modal.dataset.owner = actor();
        const editor = byId('presentation-editor');
        editor?.classList.add('is-native-presentation');
        editor?.classList.remove('hidden');
        byId('presentation-library')?.classList.add('hidden');
        modal.classList.remove('hidden');
        helpers?.suspend?.();
        byId('presentation-native-title').textContent = source?.title || '导入本地 PPTX';
        byId('presentation-native-back').textContent = !editor ? '关闭' : presentationState.active ? '返回演示文稿' : '返回文稿库';
        byId('presentation-native-back').focus();
        const historyBtn = byId('presentation-native-history');
        if (historyBtn) historyBtn.hidden = !options.history;
        const deliveredBtn = byId('presentation-native-delivered');
        if (deliveredBtn) deliveredBtn.hidden = !options.preview;
        byId('presentation-native-dialog')?.classList.remove('has-document');
        byId('presentation-native-head-meta')?.classList.add('hidden');
        byId('presentation-native-editor')?.classList.add('hidden');
        setInspectorTab('properties');
        try {
            if (source?.localFile) {
                await startLocalFileImport(sequence, source.localFile, source.title);
            } else if (source?.nativeDocumentId) {
                byId('presentation-native-status').textContent = '正在打开演示文稿…';
                await loadDocument(source.nativeDocumentId);
            } else if (source?.presentationId || source?.sourceRenditionId || source?.sourceAssetId) {
                byId('presentation-native-status').textContent = '正在打开演示文稿…';
                await begin({ kind: 'import', ...source });
            }
        }
        catch (error) { if (current(sequence)) showError(error); }
    }
    async function startLocalFileImport(sequence, file, title) {
        const panel = byId('presentation-native-status');
        if (panel) {
            panel.dataset.jobStatus = 'running';
            panel.replaceChildren(node('strong', 'presentation-native-status-badge', '正在检查服务'), node('p', 'presentation-native-status-text', `准备导入《${title || file.name}》…`));
        }
        const { engine } = await helpers.requestJson(API + '/info').catch(() => ({ engine: { enabled: false } }));
        if (!current(sequence)) return;
        if (!engine?.enabled) {
            showError(new Error((engine?.message || '原稿服务暂不可用。') + ' 请确认服务已启动后重试。'));
            const actions = node('div', 'presentation-native-status-actions');
            const retryBtn = button('重试导入', () => startLocalFileImport(sequence, file, title), true);
            retryBtn.id = 'presentation-native-retry-import';
            const pickAgainBtn = button('重新选择文件', () => pickLocalPptx(returnFocus));
            actions.append(retryBtn, pickAgainBtn);
            byId('presentation-native-status')?.appendChild(actions);
            return;
        }
        if (panel) {
            panel.replaceChildren(node('strong', 'presentation-native-status-badge', '正在上传原稿'), node('p', 'presentation-native-status-text', `正在上传《${file.name}》并提交解析…`));
        }
        const body = new FormData(); body.append('file', file); body.append('assetType', 'attachment');
        const { asset } = await helpers.requestJson('/api/apps/presentations/assets', { method: 'POST', body });
        if (!current(sequence)) return;
        await begin({ kind: 'import', sourceAssetId: String(asset.id), title: title || file.name.replace(/\.pptx$/i, '') });
    }
    async function begin(input, afterSave) {
        const sequence = epoch;
        if (jobs.busy()) throw new Error('请等待当前任务完成后再操作。');
        if (input.kind !== 'patch' && !await discardAllowed()) return;
        if (current(sequence)) await jobs.start(input, null, afterSave);
    }
    async function loadDocument(id, version = null) {
        const sequence = ++epoch;
        if (!current(sequence)) return;
        const jobApi = window.Pivot.moduleApi('apps.presentations.nativeJobs');
        jobApi.setBusy(true);
        const suffix = version === null ? '' : '/versions/' + version;
        const url = API + '/documents/' + encodeURIComponent(id);
        let data, history;
        try { [data, history] = await Promise.all([helpers.requestJson(url + suffix), helpers.requestJson(url + '/versions')]); }
        catch (error) {
            if (current(sequence)) {
                jobs.reset();
                showError(error);
                byId('presentation-native-status').appendChild(button('重新加载', async () => {
                    if (current(sequence) && await discardAllowed()) await loadDocument(id, version);
                }));
            }
            return false;
        }
        if (!current(sequence)) return false;
        jobs.reset();
        documentValue = data.document;
        const modal = byId('presentation-native-modal');
        if (modal) modal.dataset.documentId = String(documentValue.id || '');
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
        byId('presentation-native-revise-page')?.classList.toggle('hidden', !revisionModelId || !editable || documentValue.version !== documentValue.currentVersion);
        byId('presentation-native-restore-btn')?.classList.toggle('hidden', !editable || documentValue.version === documentValue.currentVersion);
        byId('presentation-native-remote-start-btn')?.classList.toggle('hidden', !canPresentDoc());
        const commentForm = byId('presentation-native-comment-form');
        if (commentForm) commentForm.classList.toggle('hidden', !canCommentDoc());
        collabApi()?.startPresenceHeartbeat?.(documentValue.id, () => `slide_${slideIndex}`);
        collabApi()?.loadComments?.(documentValue.id);
        byId('presentation-native-dialog')?.classList.add('has-document');
        pendingPatches.clear();
        selected = ''; slideIndex = Math.min(slideIndex, documentValue.manifest.slides.length - 1); readPatch = null;
        const pageCount = byId('presentation-native-page-count');
        if (pageCount) pageCount.textContent = `${documentValue.manifest.slides.length} 页`;
        const selector = byId('presentation-native-slide'); selector.replaceChildren();
        documentValue.manifest.slides.forEach(slide => selector.appendChild(new Option('第' + (slide.index + 1) + '页', String(slide.index)))); selector.value = String(slideIndex);
        const thumbnails = documentValue.manifest.slides.map(slide => {
            const label = `第 ${slide.index + 1} 页`;
            const thumb = button('', () => {
                if (jobs?.busy() || slide.index === slideIndex) return;
                stageCurrentPatch();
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
            const hint = editable && documentValue.version === documentValue.currentVersion
                ? '双击文字可直接编辑，连续拖动或修改多个对象后点击“保存对象修改”一并提交。' : '只读预览，可选择对象并复制文字。';
            noticeEl.textContent = `${documentValue.title} · v${documentValue.version}。${documentValue.manifest.previewNotice || ''} ${hint}`;
            noticeEl.title = noticeEl.textContent;
        }
        setInspectorTab('properties');
        byId('presentation-native-editor').classList.remove('hidden');
        applyStageZoom();
        window.requestAnimationFrame(() => { if (current(sequence)) applyStageZoom(); });
        window.Pivot?.moduleApi?.('apps.presentations.nativePresenter')?.renderNarrationRows?.(documentValue.manifest.slides);
        renderSlide();
        void resumeLatestJobForDocument(sequence, documentValue.id);
        return true;
    }
    async function resumeLatestJobForDocument(sequence, docId) {
        try {
            const data = await helpers.requestJson(API + '/jobs/latest');
            if (!current(sequence) || jobs.busy() || !data?.task) return;
            const taskDocId = data.task.documentId || data.task.result?.documentId || '';
            if (taskDocId && String(taskDocId) !== String(docId)) return;
            if (data.task.status !== 'completed' || data.task.result?.file) {
                await jobs.start(null, data.task);
            }
        } catch (_) { /* 后台任务恢复失败不阻塞文档编辑 */ }
    }
    function isLocked() {
        return !documentValue || !canEditDoc() || documentValue.version !== documentValue.currentVersion;
    }
    function updatePendingUi() {
        const count = pendingPatches.size;
        const bar = byId('presentation-native-pending-bar');
        const label = byId('presentation-native-pending-count');
        const locked = isLocked();
        if (bar && label) {
            bar.classList.toggle('hidden', locked || count === 0);
            if (count > 0) label.textContent = `已暂存 ${count} 个对象修改`;
        }
        const saveBtn = byId('presentation-native-save');
        if (saveBtn) saveBtn.disabled = locked || (!selected && count === 0);
        const selector = byId('presentation-native-object');
        if (selector && documentValue?.manifest?.slides?.[slideIndex]) {
            const slide = documentValue.manifest.slides[slideIndex];
            const propApi = window.Pivot.moduleApi('apps.presentations.nativeProperties');
            Array.from(selector.options).forEach(opt => {
                if (!opt.value) return;
                const obj = slide.objects.find(item => item.id === opt.value);
                if (!obj) return;
                const base = typeof propApi?.formatObjectOption === 'function'
                    ? propApi.formatObjectOption(obj)
                    : (obj.parentId ? '　' : '') + obj.name;
                opt.textContent = pendingPatches.has(patchKey(slideIndex, obj.id)) ? `● ${base}` : base;
            });
        }
    }
    function renderSelectedProperties() {
        const slide = documentValue.manifest.slides[slideIndex];
        const propApi = window.Pivot.moduleApi('apps.presentations.nativeProperties');
        const target = slide.objects.find(item => item.id === selected) || null;
        const draftPatch = selected ? (pendingPatches.get(patchKey(slideIndex, selected)) || null) : null;
        readPatch = propApi.render(byId('presentation-native-properties'), target, {
            node, field, draftPatch,
            onChange: event => {
                if (isLocked()) return;
                stageCurrentPatch();
                updatePendingUi();
                if (event?.target?.matches?.('[data-native-frame], [data-native-run-paragraph]')) renderSelection();
            }
        });
        const locked = isLocked();
        if (locked) {
            readPatch = null;
            const fields = byId('presentation-native-properties');
            for (const inputEl of fields.querySelectorAll('button,select,input,textarea')) {
                if (inputEl.matches('textarea,input[type="text"]')) inputEl.readOnly = true;
                else inputEl.disabled = true;
            }
            fields.prepend(node('p', 'presentation-empty-note', canEditDoc()
                ? '历史版本只读。切换至最新版本后可以编辑。' : '当前文稿只读，可选择并复制文字。'));
        }
        updatePendingUi();
    }
    function renderSlide() {
        const choices = byId('presentation-native-status');
        if (choices.dataset.downloadChoice) {
            choices.replaceChildren();
            delete choices.dataset.downloadChoice;
        }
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
        renderSelectedProperties();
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
            if (await loadDocument(documentValue.id, latest)) notify(`已同步至最新版本 v${latest}。`);
        } else {
            collabApi()?.loadComments?.(documentValue.id);
            notify(`当前已是最新版本 v${latest}。`);
        }
    }
    function selectObjectInPlace(id, { rerenderSelection = true } = {}) {
        if (jobs?.busy() || id === selected) return false;
        stageCurrentPatch();
        selected = id;
        const selector = byId('presentation-native-object');
        if (selector) selector.value = selected;
        renderSelectedProperties();
        if (rerenderSelection) {
            renderSelection();
        } else {
            const svg = byId('presentation-native-selection');
            svg?.querySelectorAll('.presentation-native-hit').forEach(el => {
                const objId = el.dataset.objectId || '';
                el.classList.toggle('is-selected', objId === selected);
                el.classList.toggle('is-modified', pendingPatches.has(patchKey(slideIndex, objId)));
            });
        }
        return true;
    }
    function chooseObject(id) {
        selectObjectInPlace(id, { rerenderSelection: true });
    }
    const buildPreviewTransform = (origBox, curBox) => canvasApi().buildPreviewTransform?.(origBox, curBox) || '';
    const boxChanged = (origBox, curBox) => Boolean(canvasApi().boxChanged?.(origBox, curBox));
    function effectiveSlideObjects(objects) {
        return objects.map(object => {
            const draft = pendingPatches.get(patchKey(slideIndex, object.id));
            if (!draft?.frame || !object.frame) return object;
            return { ...object, frame: { ...object.frame, ...draft.frame } };
        });
    }
    const getPreviewSampler = previewUrl => ensureSamplerCache().get(previewUrl, byId('presentation-native-preview'));
    const sampleOriginFill = (previewUrl, origBox, manifest) => canvasApi().sampleOriginFill?.(getPreviewSampler(previewUrl), origBox, manifest) || 'transparent';
    const resolveVisualBox = (object, origBox, origScene, previewUrl, manifest) => canvasApi().resolveVisualBox?.(object, origBox, origScene, getPreviewSampler(previewUrl), manifest) || origBox;
    function closeInlineTextEditor({ commit = true } = {}) {
        const currentEditor = activeInlineEditor;
        if (!currentEditor) return;
        activeInlineEditor = null;
        if (commit) currentEditor.commit();
        currentEditor.textarea.remove();
        if (documentValue) renderSelection();
    }
    function openInlineTextEditor(object, origBox, curBox) {
        if (!object?.runs?.length || isLocked() || jobs?.busy()) return;
        closeInlineTextEditor({ commit: true });
        if (selected !== object.id) selectObjectInPlace(object.id, { rerenderSelection: false });
        const inlineLayer = byId('presentation-native-inline-layer'), manifest = documentValue?.manifest, slide = manifest?.slides?.[slideIndex];
        if (!inlineLayer || !manifest || !slide || !canvasApi().createInlineTextEditor) return;
        activeInlineEditor = canvasApi().createInlineTextEditor({
            object, origBox, curBox, manifest, inlineLayer, stageEl: byId('presentation-native-stage'),
            draftPatch: pendingPatches.get(patchKey(slideIndex, object.id)) || null,
            bgFill: sampleOriginFill(slide.previewUrl, origBox, manifest),
            onCommit: newText => canvasApi().applyInlineTextToObject?.({
                object, draftPatch: pendingPatches.get(patchKey(slideIndex, object.id)),
                propsRoot: byId('presentation-native-properties'), newText,
                onChanged: () => { stageCurrentPatch(); updatePendingUi(); }
            }),
            onClose: (textarea, commit) => { if (activeInlineEditor?.textarea === textarea) closeInlineTextEditor({ commit }); }
        });
    }
    function renderSelection() {
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = byId('presentation-native-selection'), manifest = documentValue.manifest, slide = manifest.slides[slideIndex], objects = slide.objects;
        const inlineLayer = byId('presentation-native-inline-layer');
        if (inlineLayer) {
            Array.from(inlineLayer.children).forEach(child => {
                if (child !== activeInlineEditor?.textarea) child.remove();
            });
        }
        svg.replaceChildren(); svg.setAttribute('viewBox', `0 0 ${manifest.width} ${manifest.height}`);
        const defs = document.createElementNS(svgNS, 'defs');
        const previewLayer = document.createElementNS(svgNS, 'g');
        previewLayer.classList.add('presentation-native-preview-layer');
        const maskLayer = document.createElementNS(svgNS, 'g');
        maskLayer.classList.add('presentation-native-mask-layer');
        const cutoutLayer = document.createElementNS(svgNS, 'g');
        cutoutLayer.classList.add('presentation-native-cutout-layer');
        previewLayer.append(maskLayer, cutoutLayer);
        const hitLayer = document.createElementNS(svgNS, 'g');
        hitLayer.classList.add('presentation-native-hit-layer');
        svg.append(defs, previewLayer, hitLayer);

        const propApi = window.Pivot.moduleApi('apps.presentations.nativeProperties');
        const geometry = window.Pivot.moduleApi('apps.presentations.nativeGeometry');
        const origScene = geometry.scene(objects);
        const curScene = geometry.scene(effectiveSlideObjects(objects));
        const previewMap = new Map();

        const ensureLivePreview = (objectId, origBox, curBox) => {
            let entry = previewMap.get(objectId);
            if (!entry) {
                const clipId = `native-clip-${slideIndex}-${String(objectId).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                const clip = document.createElementNS(svgNS, 'clipPath');
                clip.setAttribute('id', clipId);
                const clipRect = document.createElementNS(svgNS, 'rect');
                for (const key of ['x', 'y', 'width', 'height']) clipRect.setAttribute(key, String(origBox[key]));
                clip.appendChild(clipRect);
                defs.appendChild(clip);

                const mask = document.createElementNS(svgNS, 'rect');
                mask.setAttribute('x', String(origBox.x - 0.5));
                mask.setAttribute('y', String(origBox.y - 0.5));
                mask.setAttribute('width', String(origBox.width + 1));
                mask.setAttribute('height', String(origBox.height + 1));
                mask.setAttribute('fill', sampleOriginFill(slide.previewUrl, origBox, manifest));
                mask.classList.add('presentation-native-origin-mask');

                const group = document.createElementNS(svgNS, 'g');
                group.classList.add('presentation-native-live-preview');
                group.dataset.previewObjectId = String(objectId);
                const image = document.createElementNS(svgNS, 'image');
                image.setAttribute('href', slide.previewUrl);
                image.setAttribute('x', '0');
                image.setAttribute('y', '0');
                image.setAttribute('width', String(manifest.width));
                image.setAttribute('height', String(manifest.height));
                image.setAttribute('preserveAspectRatio', 'none');
                image.setAttribute('clip-path', `url(#${clipId})`);
                group.appendChild(image);

                maskLayer.appendChild(mask);
                cutoutLayer.appendChild(group);
                entry = { mask, group };
                previewMap.set(objectId, entry);
            }
            entry.group.setAttribute('transform', buildPreviewTransform(origBox, curBox));
            return entry;
        };

        for (const object of objects) {
            const rawOrigBox = origScene.get(object.id);
            const rawCurBox = curScene.get(object.id) || rawOrigBox;
            if (!rawOrigBox || !rawCurBox || object.hidden || rawCurBox.width <= 0 || rawCurBox.height <= 0) continue;
            const origBox = resolveVisualBox(object, rawOrigBox, origScene, slide.previewUrl, manifest);
            const padLeft = origBox.x - rawOrigBox.x;
            const padTop = origBox.y - rawOrigBox.y;
            const padW = origBox.width - rawOrigBox.width;
            const padH = origBox.height - rawOrigBox.height;
            const curBox = {
                ...rawCurBox,
                x: rawCurBox.x + padLeft,
                y: rawCurBox.y + padTop,
                width: rawCurBox.width + padW,
                height: rawCurBox.height + padH
            };
            const draftPatch = pendingPatches.get(patchKey(slideIndex, object.id)) || null;
            const hasEditedText = Boolean(draftPatch?.runs?.length && object.runs?.length);
            if (hasEditedText && inlineLayer) {
                canvasApi().renderTextOverlay?.({
                    svgNS, object, origBox, curBox, manifest,
                    bgFill: sampleOriginFill(slide.previewUrl, origBox, manifest),
                    draftPatch, activeInlineEditor, maskLayer, inlineLayer,
                    stageEl: byId('presentation-native-stage')
                });
            } else if (boxChanged(origBox, curBox)) {
                ensureLivePreview(object.id, origBox, curBox);
            }

            const rect = document.createElementNS(svgNS, 'rect');
            for (const key of ['x', 'y', 'width', 'height']) rect.setAttribute(key, String(curBox[key]));
            rect.classList.add('presentation-native-hit');
            rect.dataset.objectId = String(object.id);
            if (object.id === selected) rect.classList.add('is-selected');
            if (pendingPatches.has(patchKey(slideIndex, object.id))) rect.classList.add('is-modified');
            rect.setAttribute('aria-label', typeof propApi?.localizeObjectName === 'function' ? propApi.localizeObjectName(object) : object.name);
            if (object.runs?.length && !isLocked()) {
                rect.addEventListener('dblclick', event => {
                    event.preventDefault(); event.stopPropagation();
                    openInlineTextEditor(object, origBox, { x: Number(rect.getAttribute('x')), y: Number(rect.getAttribute('y')), width: Number(rect.getAttribute('width')), height: Number(rect.getAttribute('height')) });
                });
            }
            canvasApi().attachDragBehavior?.({
                svg, rect, object, origBox, curBox, manifest, geometry, inlineLayer, previewMap,
                isBusy: () => Boolean(jobs?.busy()),
                isLocked,
                isObjectSelectDisabled: () => Boolean(byId('presentation-native-object')?.disabled),
                getActiveInlineEditor: () => activeInlineEditor,
                closeInlineTextEditor,
                getSelected: () => selected,
                selectObjectInPlace,
                getFrameInputs: () => ({
                    x: byId('presentation-native-properties')?.querySelector('[data-native-frame="x"]'),
                    y: byId('presentation-native-properties')?.querySelector('[data-native-frame="y"]')
                }),
                screenPoint, ensureLivePreview,
                onStageAndSync: () => { stageCurrentPatch(); updatePendingUi(); },
                isModified: () => pendingPatches.has(patchKey(slideIndex, object.id)),
                onGroupDragEnd: () => renderSelection()
            });
            hitLayer.appendChild(rect);
        }
    }
    function screenPoint(svg, x, y) { const point = svg.createSVGPoint(); point.x = x; point.y = y; return point.matrixTransform(svg.getScreenCTM().inverse()); }
    async function saveObject(afterSave) {
        if (jobs.busy() || isLocked()) return;
        const patches = collectPendingPatches();
        if (!patches.length) throw new Error('当前没有待保存的对象修改。');
        await begin({ kind: 'patch', documentId: documentValue.id, baseVersion: documentValue.version, title: documentValue.title, patches }, afterSave);
    }
    async function revisePageText() {
        if (!documentValue || documentValue.version !== documentValue.currentVersion || dirty() || jobs?.busy()) {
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
            if (current(sequence) && !jobs?.busy()) revise.disabled = false;
        }
    }
    function triggerDownload(url, filename) { const link = node('a'); link.href = url; link.download = filename; document.body.appendChild(link); link.click(); link.remove(); }
    function downloadPackage() {
        if (!documentValue || jobs.busy()) return;
        const sequence = epoch, { id, version, title } = documentValue;
        const download = target => triggerDownload(API + '/documents/' + id + '/download?version=' + target, title + '.pptx');
        if (!dirty()) return download(version);
        const panel = byId('presentation-native-status');
        panel.dataset.downloadChoice = 'true';
        const save = button('保存后下载', () => {
            delete panel.dataset.downloadChoice;
            if (!current(sequence)) return;
            if (!dirty()) return download(version);
            return saveObject(result => download(result.version || documentValue.version));
        }, true);
        panel.replaceChildren(node('p', 'presentation-native-status-text', '当前有未保存的对象修改，请选择下载版本。'),
            save, button('仅下载已保存版 v' + version, () => { if (current(sequence)) download(version); }),
            button('取消', () => { panel.replaceChildren(); byId('presentation-native-save')?.focus(); }));
        save.focus();
    }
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
            if (entry) {
                const menu = entry.closest('details');
                if (menu) menu.open = false;
                pickLocalPptx(menu?.querySelector('summary') || entry);
                return;
            }
            const openCurrent = event.target.closest?.('[data-presentation-open-current-native]');
            if (openCurrent) {
                const menu = openCurrent.closest('details');
                if (menu) menu.open = false;
                if (!presentationState?.active?.id) {
                    notify('请先在工作台打开一份演示文稿。', 'warning');
                    return;
                }
                void open({ presentationId: presentationState.active.id, title: presentationState.active.title }, { trigger: menu?.querySelector('summary') || openCurrent }).catch(showError);
            }
        });
        window.addEventListener('beforeunload', event => {
            if (!current(epoch) || !dirty()) return;
            event.preventDefault();
            event.returnValue = '';
        });
    }
    function resumePresence() {
        if (!current(epoch)) return false;
        if (documentValue) {
            collabApi()?.startPresenceHeartbeat?.(documentValue.id, () => `slide_${slideIndex}`);
            collabApi()?.loadComments?.(documentValue.id);
        }
        return true;
    }
    window.Pivot.exposeModule('apps.presentations.native', {
        bind, open, close, resumePresence,
        suspendPresence: () => nativeCollaboration?.stopPresenceHeartbeat(),
        hasLocalChanges: () => current(epoch) && dirty()
    });
})();
