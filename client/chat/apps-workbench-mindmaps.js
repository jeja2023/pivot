(function () {
    'use strict';
    if (window.Pivot.moduleApi('apps.mindmaps').show) return;
    const api = '/api/apps/mindmaps';
    const schema = window.Pivot.moduleApi('mindmaps.document');
    const $ = id => document.getElementById(id);
    const html = (node, value) => PivotSafeHtml.setHtml(node, value);
    const escape = value => { const element = document.createElement('span'); element.textContent = String(value ?? ''); return element.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;'); };
    function randomId() {
        if (window.crypto.randomUUID) return window.crypto.randomUUID();
        const bytes = window.crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
        return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    }
    const key = () => `mindmap:${randomId()}`;
    const state = { active: null, document: null, editor: null, page: 1, total: 0, rows: [], dirty: false, saving: null, pending: null, conflict: false, userId: '', loadSequence: 0, timer: null, maxTimer: null, pollTimer: null, dialogResolve: null, started: false, personalTemplates: [] };
    let properties;
    let libraryTools;
    let editorModule;
    let advanced;
    let outline;
    let dialogs;
    let collaborationModule;
    const drafts = () => window.Pivot.moduleApi('mindmaps.drafts');
    const status = message => {
        const el = $('mindmap-save-status');
        if (!el) return;
        el.textContent = message;
        const isDirty = message.includes('未保存') || message.includes('等待保存') || message.includes('修改');
        el.classList.toggle('is-dirty', isDirty);
    };
    function syncDocumentMeta() {
        if ($('mindmap-doc-title') && state.document) {
            const title = state.document.tree?.text || state.active?.title || '思维导图';
            $('mindmap-doc-title').textContent = title;
            $('mindmap-doc-title').title = title;
        }
        if ($('xmind-topic-stat') && state.document) {
            $('xmind-topic-stat').textContent = `主题: ${schema.count(state.document)}`;
        }
    }
    function syncZoom() {
        if ($('xmind-zoom-percent') && state.editor) {
            $('xmind-zoom-percent').textContent = `${state.editor.getScale?.() || 100}%`;
        }
    }
    const fail = error => { status(error.message); window.Pivot.legacy.showToast?.(error.message, 'error'); };
    async function request(path, options = {}) {
        const response = await window.Pivot.legacy.apiFetch(api + path, { ...options, cache: 'no-store' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw Object.assign(new Error(typeof data.error === 'string' ? data.error : data.error?.message || '导图操作失败，请稍后重试。'), { status: response.status, code: data.code, retryAfter: Math.min(60, Math.max(3, Number(response.headers.get('Retry-After')) || 15)) });
        return data;
    }
    const json = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    function options(id, values) { html($(id), Object.entries(values).map(([value, label]) => `<option value="${escape(value)}">${escape(typeof label === 'object' ? label.label : label)}</option>`).join('')); }
    function closeDialog(result = null) {
        state.dialogSequence = (state.dialogSequence || 0) + 1;
        state.aiController?.abort(); state.aiController = null;
        state.aiRetry = null; state.aiGenerated = null; state.aiSourceSessionId = '';
        $('mindmap-dialog').classList.add('hidden');
        const closeBtn = $('mindmap-dialog')?.querySelector('.workspace-modal-close');
        if (closeBtn) closeBtn.classList.remove('hidden');
        const resolve = state.dialogResolve; state.dialogResolve = null; resolve?.(result);
    }
    function dialog(title, content, options = {}) {
        closeDialog(); $('mindmap-dialog-title').textContent = title; html($('mindmap-dialog-body'), content);
        const closeBtn = $('mindmap-dialog')?.querySelector('.workspace-modal-close');
        if (closeBtn) closeBtn.classList.toggle('hidden', Boolean(options.hideClose));
        $('mindmap-dialog').classList.remove('hidden');
        $('mindmap-dialog-body').querySelector('input,textarea,button')?.focus();
        return new Promise(resolve => { state.dialogResolve = resolve; });
    }
    async function confirm(title, message) {
        return dialog(title, `<p>${escape(message)}</p><div class="mindmap-toolbar"><button class="btn-secondary" type="button" data-mm-action="dialog-close">取消</button><button class="btn-primary" type="button" data-mm-action="dialog-confirm">确认</button></div>`);
    }
    async function keepDraft() {
        if (state.active && state.dirty && $('mindmap-local-drafts').checked) {
            try { await drafts().write(state.userId, state.active.id, state.document, state.draftBase || state.active.versionId); }
            catch (error) { fail(error); }
        }
    }
    function canEdit() {
        return Boolean(state.active && !state.openingCollaboration && state.active.role !== 'viewer' && state.active.canEdit !== false && !state.accessRevoked && !state.sessionInvalid);
    }
    function canExport() { return canEdit() && state.active.role === 'owner' && state.active.canExport !== false; }
    function collaborationSnapshot(result) {
        if (!state.collaboration || result.version < state.active.version || (state.conflict && state.dirty)) return;
        if (state.editor?.editing() || properties?.pending()) { state.deferredRemote = result; return; }
        const merged = state.collaboration.receive(result);
        state.document = merged; state.active = result; state.dirty = JSON.stringify(merged) !== JSON.stringify(result.document);
        state.editor?.receive(merged); renderOutline(); updatePermissions(); syncDocumentMeta();
        if (state.dirty) void keepDraft();
        status(state.dirty ? '协作内容已合并，本地修改等待保存' : `协作已同步 · 版本 ${result.version}`);
        if (!state.dirty) void drafts().remove(state.userId, result.id).catch(fail);
        state.deferredRemote = null;
    }
    function updatePermissions() {
        const viewer = !canEdit();
        if (viewer) stopAutoSave();
        if (state.readOnly !== viewer) {
            state.readOnly = viewer;
            if ($('mindmap-outline').childElementCount) renderOutline();
        }
        for (const field of $('xmind-pane-style').querySelectorAll('input,select,textarea,button')) field.disabled = viewer;
        for (const button of $('mindmap-editor').querySelectorAll('[data-mm-action="export-format"]')) button.disabled = !canExport();
        $('xmind-export-btn').title = canExport() ? '导出思维导图' : '请另存为个人副本后导出';
        if (!canExport()) libraryTools?.closeMenu();
        $('mindmap-access-status').textContent = state.openingCollaboration ? '正在加载协作状态…' : state.active?.collaboration ? viewer ? '共享查看 · 内容自动同步' : '协作编辑 · 独立修改自动合并' : '个人文档';
        state.editor?.readOnly(viewer);
        for (const button of $('mindmap-editor').querySelectorAll('[data-mm-command],[data-mm-action="save"],[data-mm-action="apply-node"],[data-mm-action="ai-expand"],[data-mm-action="ai-summarize"],[data-mm-action="relations"],[data-mm-action="summaries"],[data-mm-action="theme-pack"],[data-mm-action="theme-library"],[data-mm-action="fold"],[data-mm-action="unfold"]')) button.disabled = viewer;
        $('mindmap-layout').disabled = viewer; $('mindmap-theme').disabled = viewer;
        $('mindmap-editor').querySelector('[data-mm-action="sharing"]').hidden = state.active?.role !== 'owner';
        $('mindmap-editor').querySelector('[data-mm-action="versions"]').disabled = state.active?.role !== 'owner';
        const refreshBtn = $('mindmap-source-refresh');
        if (refreshBtn) refreshBtn.hidden = state.active?.role !== 'owner' || !state.document?.source?.mapping;
        const sideRefresh = $('mindmap-source-refresh-side');
        if (sideRefresh) sideRefresh.hidden = state.active?.role !== 'owner' || !state.document?.source?.mapping;
    }
    function stopSync() { state.syncSequence = (state.syncSequence || 0) + 1; clearTimeout(state.syncTimer); clearTimeout(state.sourceTimer); state.syncTimer = null; state.realtime?.close(); state.realtime = null; state.realtimeLoading = false; state.deferredRemote = null; state.collaboration?.destroy(); state.collaboration = null; }
    async function refreshSource(manual = true) {
        if (!canEdit() || state.active.role !== 'owner' || !state.document?.source?.mapping || state.sourceRequest) return;
        if (manual) { if (!await confirm('刷新来源数据', '将按已保存的映射重新生成数据分支，并建立可回滚的新版本。是否继续？')) return; await save(); }
        else if (state.dirty || state.saving || state.conflict || properties.pending() || state.editor?.editing() || document.visibilityState === 'hidden') return;
        const sequence = state.syncSequence; const signature = JSON.stringify(state.document); const active = state.active;
        const submit = confirmDigest => request(`/${active.id}/refresh-source`, json({ expectedVersionId: active.versionId, requestKey: key(), manual, confirmDigest }));
        const current = () => sequence === state.syncSequence && state.active?.id === active.id;
        state.sourceRequest = submit().then(async result => {
            if (!current()) return;
            if (result.requiresConfirmation) {
                if (!manual) {
                    state.sourcePaused = true;
                    status('来源有更新，已保留人工修改，请手动刷新并核对。');
                    return;
                }
                const accepted = await dialog('核对刷新后的导图', `<p>刷新将替换分支、关联线、概要及分支样式。原内容会保存在历史版本中，请核对新大纲。</p><pre>${escape(result.preview)}</pre><div class="mindmap-toolbar"><button type="button" class="btn-secondary" data-mm-action="dialog-close">取消</button><button type="button" class="btn-danger" data-mm-action="dialog-confirm">确认替换</button></div>`);
                if (!accepted || !current()) return;
                if (JSON.stringify(state.document) !== signature || properties.pending() || state.editor?.editing()) throw new Error('预览期间导图已变化，请重新核对。');
                result = await submit(result.generatedDigest);
                if (!current()) return;
                if (result.requiresConfirmation) throw new Error('来源又有更新，请重新预览。');
            }
            if (state.sourcePaused) { state.sourcePaused = false; startSourceRefresh(); }
            if (result.unchanged) { if (!state.dirty && !properties.pending()) status('来源数据没有变化'); return; }
            if (JSON.stringify(state.document) !== signature || properties.pending() || state.editor?.editing()) {
                state.conflict = true; stopAutoSave(); $('mindmap-conflict').classList.remove('hidden');
                properties.commit(); void keepDraft(); status('数据刷新时出现本地编辑，请重载或另存副本。'); return;
            }
            if (state.collaboration) collaborationSnapshot(result);
            else { state.active = result; state.document = result.document; state.editor.receive(result.document); renderOutline(); updatePermissions(); }
            syncDocumentMeta(); status(`来源数据已刷新 · 版本 ${result.version}`);
        }).finally(() => { state.sourceRequest = null; });
        return state.sourceRequest;
    }
    function startSourceRefresh() {
        clearTimeout(state.sourceTimer);
        if (state.sourcePaused || state.document?.source?.refreshMode !== 'auto' || state.active?.role !== 'owner') return;
        const sequence = state.syncSequence;
        state.sourceTimer = setTimeout(async () => { try { await refreshSource(false); } catch (error) { status(`数据刷新失败：${error.message}`); } finally { if (sequence === state.syncSequence) startSourceRefresh(); } }, 60000);
    }
    function acceptSyncResult(result) {
        if (!result.unchanged && result.version < state.active.version) return;
        state.active.role = result.role;
        state.active.canEdit = result.role !== 'viewer';
        if (result.role === 'viewer' && state.dirty) {
            state.conflict = true;
            $('mindmap-conflict').classList.remove('hidden');
            void keepDraft();
        }
        if (result.unchanged) updatePermissions();
        else if (!result.collaboration || result.collaborationEpoch !== state.collaboration?.epoch) { state.conflict = true; state.sessionInvalid = true; $('mindmap-conflict').classList.remove('hidden'); updatePermissions(); status('协作配置已变化，请重载或另存本地副本。'); }
        else { updatePermissions(); collaborationSnapshot(result); }
    }
    function startSync() {
        clearTimeout(state.syncTimer);
        if (!state.active?.collaboration) return;
        const activeId = state.active.id; const userId = state.userId;
        const syncSequence = state.syncSequence;
        if (!state.realtime && !state.realtimeLoading) {
            state.realtimeLoading = true;
            void import('/chat/mindmaps/realtime.mjs').then(module => {
                if (syncSequence !== state.syncSequence || state.active?.id !== activeId || state.userId !== userId) return;
                state.realtime = module.connect({ request, artifactId: activeId, snapshot: result => { if (syncSequence === state.syncSequence && state.active?.id === activeId && state.userId === userId) acceptSyncResult(result); }, revoked: () => { if (syncSequence !== state.syncSequence) return; state.accessRevoked = true; state.conflict = true; updatePermissions(); status('共享访问已撤销，本地修改可以另存为个人副本。'); $('mindmap-conflict').classList.remove('hidden'); } });
            }).catch(() => {}).finally(() => { if (syncSequence === state.syncSequence) state.realtimeLoading = false; });
        }
        state.syncTimer = setTimeout(async () => {
            try {
                if (state.saving || state.editor?.editing() || document.visibilityState === 'hidden') return;
                if (state.deferredRemote) acceptSyncResult(state.deferredRemote);
                if (state.realtime?.connected) return;
                const result = await request(`/${activeId}/sync?versionId=${encodeURIComponent(state.active.versionId)}&epoch=${encodeURIComponent(state.collaboration?.epoch || '')}`);
                if (state.active?.id !== activeId || state.userId !== userId || syncSequence !== state.syncSequence) return;
                state.syncDelay = 0;
                acceptSyncResult(result);
            } catch (error) {
                if (syncSequence !== state.syncSequence || state.active?.id !== activeId || state.userId !== userId) return;
                if (error.status === 404 || error.status === 403) { state.conflict = true; state.accessRevoked = true; updatePermissions(); status('共享访问已撤销，本地修改可以另存为个人副本。'); $('mindmap-conflict').classList.remove('hidden'); }
                else { state.syncDelay = error.status === 429 ? error.retryAfter * 1000 : Math.min(30000, (state.syncDelay || 2000) * 2); status('同步暂不可用，本地草稿将保留；恢复网络后重试。'); }
            } finally { if (state.active?.id === activeId && state.userId === userId && !state.conflict && syncSequence === state.syncSequence) startSync(); }
        }, state.syncDelay || 2000);
    }
    function stopAutoSave() {
        clearTimeout(state.timer); clearTimeout(state.maxTimer);
        state.timer = state.maxTimer = null;
    }
    function autoEnabled() {
        return state.editor && canEdit() && !state.conflict && $('mindmap-auto-save').checked && !$('mindmaps-view').classList.contains('hidden');
    }
    function scheduleAutoSave(delay = 3000) {
        if (!autoEnabled() || !state.dirty) return;
        const editor = state.editor;
        const run = () => {
            if (state.editor !== editor || !autoEnabled()) return;
            stopAutoSave();
            void save(true).catch(fail);
        };
        clearTimeout(state.timer);
        state.timer = setTimeout(run, delay);
        if (!state.maxTimer && delay <= 3000) state.maxTimer = setTimeout(run, 15000);
    }
    function changed(document) {
        if (!canEdit()) return;
        if (JSON.stringify(document) === JSON.stringify(state.document)) return;
        if (state.collaboration && !state.conflict) document = state.collaboration.edit(document);
        if (JSON.stringify(document) === JSON.stringify(state.document)) return;
        state.document = document; state.dirty = true; $('mindmap-layout').value = document.presentation.layout; $('mindmap-theme').value = document.presentation.themeId; status('有未保存修改'); renderOutline(); void keepDraft(); syncDocumentMeta();
        state.editRevision = (state.editRevision || 0) + 1;
        scheduleAutoSave();
    }
    async function save(automatic = false) {
        if (!state.active) return;
        const editor = state.editor;
        if (state.sourceRequest) await state.sourceRequest;
        if (editor !== state.editor || (automatic && !autoEnabled())) return;
        properties?.apply();
        if (state.editor?.composing()) {
            scheduleAutoSave();
            throw new Error('请先完成输入法选字，再保存导图。');
        }
        state.editor?.document();
        if (state.deferredRemote && !state.editor?.editing()) collaborationSnapshot(state.deferredRemote);
        if (state.saving) { await state.saving; if (editor === state.editor && state.dirty && !state.conflict) return save(automatic); return; }
        if (!state.dirty) return state.active;
        if (!canEdit()) throw new Error('当前账号没有编辑权限，请另存副本后编辑。');
        if (state.conflict) throw new Error('版本发生冲突，请重载服务端版本或另存副本。');
        stopAutoSave();
        const activeId = state.active.id; const userId = state.userId;
        const serialized = JSON.stringify(state.document);
        if (!state.pending || state.pending.serialized !== serialized || state.pending.versionId !== state.active.versionId) state.pending = { serialized, versionId: state.active.versionId, requestKey: key(), ...(state.collaboration ? state.collaboration.payload() : {}) };
        const pending = state.pending;
        status('正在保存…');
        state.saving = request(`/${encodeURIComponent(activeId)}`, { ...json({ document: JSON.parse(serialized), expectedVersionId: pending.versionId, requestKey: pending.requestKey, ...(pending.collaborationUpdate ? { collaborationUpdate: pending.collaborationUpdate, collaborationEpoch: pending.collaborationEpoch } : {}) }), method: 'PUT' }).then(async result => {
            if (state.active?.id !== activeId || state.userId !== userId) return;
            if (state.collaboration && result.version < state.active.version) return;
            state.active = result; state.pending = null; state.draftBase = null;
            state.dirty = JSON.stringify(state.document) !== serialized;
            if (state.collaboration) collaborationSnapshot(result);
            if (!state.dirty) await drafts().remove(userId, activeId).catch(fail);
            else await keepDraft();
            if (state.active?.id !== activeId || state.userId !== userId) return;
            status(state.dirty ? '新修改等待保存' : `已保存 · 版本 ${result.version}`);
        }).catch(async error => {
            if (state.active?.id === activeId && state.userId === userId) {
                await keepDraft();
                if (error.status === 409) { state.conflict = true; $('mindmap-conflict').classList.remove('hidden'); }
                status(error.status === 429 ? '保存过于频繁，将稍后重试；也可手动保存' : `保存失败：${error.message}`);
                if (error.status === 429) scheduleAutoSave(error.retryAfter * 1000);
            }
            throw error;
        }).finally(() => { state.saving = null; });
        await state.saving;
        if (editor === state.editor && state.dirty && !state.conflict) return save(automatic);
        return state.active;
    }
    const renderOutline = () => outline?.renderOutline();
    function selected(node) {
        properties?.selected(node);
        if ($('mindmap-outline')) {
            $('mindmap-outline').querySelectorAll('button[data-mm-node]').forEach(btn => {
                const match = btn.dataset.mmNode === node?.id;
                btn.classList.toggle('is-active', match);
                if (match) btn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            });
        }
    }
    async function open(artifactId, { recover = true, discardLocal = false } = {}) {
        advanced?.stop();
        const activation = state.activationSequence;
        if (state.saving) await state.saving.catch(error => { if (state.editor && !state.conflict) throw error; });
        if (activation !== state.activationSequence) return;
        const resume = !discardLocal && !state.editor && state.dirty && String(artifactId) === state.active?.id;
        const local = resume ? state.document : null;
        if (!discardLocal && !resume && (state.dirty || properties?.pending())) {
            if (!state.editor && $('mindmap-local-drafts').checked) {
                await drafts().write(state.userId, state.active.id, state.document, state.draftBase || state.active.versionId);
            } else await save();
        }
        if (activation !== state.activationSequence) return;
        const revision = state.editRevision;
        const sequence = ++state.loadSequence;
        const result = await request(`/${encodeURIComponent(artifactId)}`).catch(error => {
            if (!resume || sequence !== state.loadSequence) throw error;
            state.conflict = true;
            state.accessRevoked = [403, 404].includes(error.status);
            state.sessionInvalid = true;
            return state.active;
        });
        if (sequence !== state.loadSequence) return;
        if (state.editRevision !== revision || properties.pending()) throw new Error('打开期间有新修改，请先保存或另存副本。');
        libraryTools.stop(); stopAutoSave();
        state.exportSequence = (state.exportSequence || 0) + 1; clearTimeout(state.pollTimer); $('mindmap-export-status').replaceChildren();
        stopSync();
        state.editor?.destroy();
        if (resume && (state.active.versionId !== result.versionId || state.active.collaborationEpoch !== result.collaborationEpoch || result.role === 'viewer')) {
            state.conflict = true;
            state.draftBase ||= state.active.versionId;
        }
        state.active = result; state.document = local || result.document; state.sourcePaused = false; state.readOnly = null;
        if (!resume) {
            state.pending = null; state.draftBase = null; state.conflict = false; state.accessRevoked = false; state.sessionInvalid = false;
        }
        state.dirty = resume;
        $('mindmap-conflict').classList.toggle('hidden', !state.conflict);
        $('mindmap-library').classList.add('hidden'); $('mindmap-editor').classList.remove('hidden');
        $('mindmap-layout').value = state.document.presentation.layout; $('mindmap-theme').value = state.document.presentation.themeId;
        state.openingCollaboration = Boolean(result.collaborationState);
        state.editor = editorModule.mount($('mindmap-canvas'), state.document, { change: changed, select: selected, failure: fail });
        // 画布已可见时立即应用当前权限，不能等待协作模块下载后才禁用编辑。
        updatePermissions();
        if (result.collaborationState && !state.conflict) {
            collaborationModule ||= await import('/chat/mindmaps/collaboration.mjs');
            if (sequence !== state.loadSequence || state.active?.id !== result.id) return;
            state.collaboration = collaborationModule.create(result);
            if (resume && result.role !== 'viewer' && !state.conflict) state.collaboration.edit(local);
            state.editor.historyActions({ undo: () => { const document = state.collaboration.undo(); state.editor.receive(document); changed(document); }, redo: () => { const document = state.collaboration.redo(); state.editor.receive(document); changed(document); } });
        }
        state.openingCollaboration = false;
        updatePermissions();
        if (!state.conflict) { startSync(); startSourceRefresh(); }
        renderOutline(); selected(null); status(`已保存 · 版本 ${result.version}`);
        syncDocumentMeta();
        syncZoom();
        sessionStorage.setItem(`pivot_mindmap_active:${state.userId}`, result.id);
        if (resume) {
            status(state.conflict ? '本地修改已保留，请重载或另存副本。' : '已恢复本地修改，尚未保存');
            scheduleAutoSave();
        } else if (recover && $('mindmap-local-drafts').checked) {
            const candidates = await drafts().candidates(state.userId, result.id).catch(error => { fail(error); return []; });
            if (sequence !== state.loadSequence || state.dirty || properties.pending() || state.dialogResolve) return;
            const available = candidates.filter(draft => JSON.stringify(draft.document) !== JSON.stringify(result.document));
            if (!available.length) return;
            const index = await dialog('恢复本地草稿', `<p>发现未同步的草稿。若服务端版本已变化，请恢复后另存副本。</p><label>选择草稿<select class="form-input" id="mindmap-draft-choice">${available.map((draft, i) => `<option value="${i}">${escape(new Date(draft.savedAt).toLocaleString())} · ${escape(draft.document.tree.text)} · ${draft.versionId === result.versionId ? '当前版本' : '早期版本'}</option>`).join('')}</select></label><div class="mindmap-toolbar"><button class="btn-secondary" type="button" data-mm-action="dialog-close">暂不恢复</button><button class="btn-primary" type="button" data-mm-action="draft-restore">恢复草稿</button></div>`);
            if (index === null || sequence !== state.loadSequence || state.dirty || properties.pending()) return;
            const draft = available[index];
            const checked = schema.normalize(draft.document);
            state.conflict = draft.versionId !== state.active.versionId || !canEdit();
            state.draftBase = draft.versionId;
            if (state.conflict) {
                stopAutoSave();
                stopSync();
                state.editor.historyActions(null);
            }
            $('mindmap-conflict').classList.toggle('hidden', !state.conflict);
            if (state.collaboration && canEdit() && !state.conflict) state.collaboration.edit(checked);
            state.editor.replace(checked); state.document = checked; state.dirty = true;
            renderOutline(); syncDocumentMeta();
            status('已恢复本地草稿，尚未保存');
            await drafts().write(state.userId, result.id, checked, draft.versionId);
            if (sequence !== state.loadSequence) return;
            if (draft.key === `${location.origin}:${state.userId}:${result.id}`) await drafts().discard(draft);
            scheduleAutoSave();
        }
    }
    function renderPagination() {
        const pager = $('mindmap-pagination');
        if (!pager) return;
        const fn = window.Pivot?.legacy?.renderWorkspacePagination || window.Pivot?.moduleApi?.('chat.ui', {})?.renderWorkspacePagination;
        if (typeof fn !== 'function') {
            pager.replaceChildren();
            return;
        }
        fn(pager, {
            total: state.total,
            page: state.page,
            limit: 20,
            alwaysShow: true,
            onPageChange: targetPage => {
                const nextPage = Math.max(Number(targetPage) || 1, 1);
                if (nextPage === state.page) return;
                state.page = nextPage;
                loadList().catch(fail);
            }
        });
    }
    async function loadList() {
        const sequence = ++state.loadSequence;
        if ($('mindmap-library-status')) $('mindmap-library-status').textContent = '正在加载…';
        const result = await request(`?page=${state.page}&limit=20&search=${encodeURIComponent($('mindmap-search').value)}&scope=${$('mindmap-library-scope').value}&favorite=${$('mindmap-favorites-only').checked}&tag=${encodeURIComponent($('mindmap-tag-filter').value.trim())}`);
        if (sequence !== state.loadSequence) return;
        state.rows = result.rows; state.total = result.total;
        if (!result.rows.length && state.page > 1) { state.page--; return loadList(); }
        const startIndex = (state.page - 1) * 20;
        const rows = result.rows.map((row, index) => {
            const rowIndex = startIndex + index + 1;
            const titleHtml = `<div class="mm-table-title-cell"><span class="mm-table-title" title="${escape(row.title)}">${escape(row.title)}</span>${row.favorite ? '<span class="mm-favorite-badge" title="已收藏">★</span>' : ''}${row.tags.length ? `<span class="mm-tag-list">${escape(row.tags.join('、'))}</span>` : ''}</div>`;
            const sourceText = row.role !== 'owner' ? (row.role === 'viewer' ? '共享查看' : '共享编辑') : (row.source === 'agent' ? 'Agent 生成' : '人工创作');
            const sourceBadge = `<span class="mm-role-badge ${row.role !== 'owner' ? 'is-shared' : 'is-owner'}">${sourceText}</span>`;
            const versionCell = `<span class="mm-version-badge">v${row.version}</span>`;
            const timeText = escape(new Date(row.updatedAt).toLocaleString('zh-CN', { hour12: false }));
            const actions = row.deleted
                ? `<button type="button" class="btn-secondary mm-row-btn" data-mm-recover="${row.id}">恢复导图</button>`
                : `<button type="button" class="btn-secondary mm-row-btn" data-mm-open="${escape(row.id)}">${row.canEdit ? '编辑' : '查看'}</button><button type="button" class="btn-secondary mm-row-btn" data-mm-organize="${row.id}">收藏标签</button>${row.role === 'owner' ? `<button type="button" class="btn-danger mm-row-btn" data-mm-delete="${escape(row.id)}">删除</button>` : ''}`;
            return `<tr><td class="text-center">${rowIndex}</td><td>${titleHtml}</td><td class="text-center">${sourceBadge}</td><td class="text-center">${versionCell}</td><td class="text-center" title="${timeText}">${timeText}</td><td class="text-center"><div class="mm-row-actions">${actions}</div></td></tr>`;
        });
        libraryTools.stop();
        html($('mindmap-documents'), rows.length ? rows.join('') : '<tr><td colspan="6" class="text-center mm-table-empty">暂无导图，请新建或导入。</td></tr>');
        if ($('mindmap-library-status')) $('mindmap-library-status').textContent = `共 ${result.total} 份导图`;
        if ($('mindmap-page')) $('mindmap-page').textContent = `第 ${state.page} / ${Math.max(1, Math.ceil(result.total / 20))} 页`;
        const prevBtn = $('mindmaps-view').querySelector('[data-mm-action="previous"]');
        if (prevBtn) prevBtn.disabled = state.page <= 1;
        const nextBtn = $('mindmaps-view').querySelector('[data-mm-action="next"]');
        if (nextBtn) nextBtn.disabled = state.page * 20 >= result.total;
        libraryTools.thumbnails(result.rows);
        renderPagination();
    }
    async function library() {
        if (state.active && (state.dirty || properties?.pending())) await save();
        stopAutoSave(); stopSync();
        state.exportSequence = (state.exportSequence || 0) + 1; clearTimeout(state.pollTimer);
        $('xmind-export-menu')?.classList.add('hidden');
        $('xmind-export-btn')?.setAttribute('aria-expanded', 'false');
        $('xmind-export-dropdown')?.classList.remove('is-open');
        state.editor?.destroy(); state.editor = null; state.active = null; state.document = null;
        sessionStorage.removeItem(`pivot_mindmap_active:${state.userId}`);
        $('mindmap-editor').classList.add('hidden'); $('mindmap-library').classList.remove('hidden'); await loadList();
    }
    async function create(document) {
        if (state.dirty) await save();
        const result = await persistNew(document); await open(result.id);
    }
    async function persistNew(document) {
        const signature = JSON.stringify(document);
        if (state.createPending?.signature !== signature) state.createPending = { signature, requestKey: key() };
        const result = await request('', json({ document, requestKey: state.createPending.requestKey })); state.createPending = null; return result;
    }
    async function download(job, sequence = state.exportSequence) {
        if (state.downloadInFlight?.jobId === job.id && state.downloadInFlight.sequence === sequence) return state.downloadInFlight.promise;
        let current;
        const run = async () => {
            const userId = state.userId; const title = state.document?.tree.text || '思维导图';
            const fetch = window.Pivot.legacy.apiFetch;
            const issued = await fetch(`/api/agents/renditions/${encodeURIComponent(job.renditionId)}/download-token`, json({}));
            const token = await issued.json(); if (!issued.ok) throw new Error(token.error || '下载授权失败。');
            if (state.userId !== userId || state.exportSequence !== sequence) return;
            const result = await fetch(`/api/agents/renditions/${encodeURIComponent(job.renditionId)}/download?token=${encodeURIComponent(token.token)}`);
            if (!result.ok) throw new Error('下载失败，请重新导出。');
            const blob = await result.blob(); if (state.userId !== userId || state.exportSequence !== sequence) return;
            const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = `${title}.${job.format}`;
            // 阻止编程触发的临时下载链接冒泡到 document，避免误关已打开的导出下拉菜单。
            link.addEventListener('click', event => event.stopPropagation());
            document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000);
            const host = $('mindmap-export-status');
            if (host && state.exportSequence === sequence && host.textContent.includes('导出完成')) {
                host.textContent = '导出完成，已自动保存文件。';
                const button = document.createElement('button'); button.className = 'btn-secondary'; button.type = 'button'; button.textContent = '下载文件'; button.title = '如未自动弹出保存窗口可点击重新下载'; button.onclick = () => download(job, sequence).catch(fail); host.appendChild(button);
                clearTimeout(state.exportToastTimer);
                state.exportToastTimer = setTimeout(() => { if (host.textContent.includes('导出完成')) host.textContent = ''; }, 6000);
            }
        };
        current = run().finally(() => { if (state.downloadInFlight?.promise === current) state.downloadInFlight = null; });
        state.downloadInFlight = { jobId: job.id, sequence, promise: current };
        return current;
    }
    async function poll(jobId, sequence = state.exportSequence, userId = state.userId) {
        clearTimeout(state.pollTimer);
        const result = await request(`/exports/${encodeURIComponent(jobId)}`); const job = result.job;
        if (state.exportSequence !== sequence || state.userId !== userId) return;
        const host = $('mindmap-export-status'); host.replaceChildren();
        if (job.status === 'ready') {
            host.textContent = '导出完成，文件绑定所选历史版本。';
            const button = document.createElement('button'); button.className = 'btn-secondary'; button.type = 'button'; button.textContent = '下载文件'; button.title = '如未自动弹出保存窗口可点击重新下载'; button.onclick = () => download(job, sequence).catch(fail); host.appendChild(button);
            void download(job, sequence).catch(fail);
        } else if (job.status === 'failed') { host.textContent = `导出失败：${job.error}。可点击导出重试。`; }
        else { host.textContent = job.status === 'pending' ? '导出已排队…' : '正在生成导出文件…'; state.pollTimer = setTimeout(() => { void poll(jobId, sequence, userId).catch(fail); }, 2000); }
    }
    async function action(name, actionButton = state.actionButton) {
        if (['export-menu', 'export-format', 'export'].includes(name) && !canExport()) {
            if (await confirm('另存后导出', '共享导图需先另存为个人副本，是否创建副本并打开？')) return action('copy');
            return;
        }
        if (name === 'export-menu') {
            const exportMenu = $('xmind-export-menu');
            const exportBtn = $('xmind-export-btn');
            const exportDropdown = $('xmind-export-dropdown');
            if (exportMenu && exportBtn) {
                const willOpen = exportMenu.classList.contains('hidden');
                exportMenu.classList.toggle('hidden', !willOpen);
                exportBtn.setAttribute('aria-expanded', String(willOpen));
                exportDropdown?.classList.toggle('is-open', willOpen);
            }
            return;
        }
        if (await advanced?.action(name, actionButton)) return;
        if (await dialogs?.action(name, actionButton)) return;
        if (name === 'draft-restore') return closeDialog(Number($('mindmap-draft-choice').value));
        if (name === 'dialog-close') return closeDialog();
        if (name === 'dialog-confirm') return closeDialog(true);
        if (name === 'save') return save();
        if (name === 'refresh-source') return refreshSource();
        if (name === 'library') return library();
        if (name === 'refresh') return loadList();
        if (name === 'previous') { state.page--; return loadList(); }
        if (name === 'next') { state.page++; return loadList(); }
        if (name === 'fold') return state.editor?.fold?.(false);
        if (name === 'unfold') return state.editor?.fold?.(true);
        if (name === 'import') return $('mindmap-import-file').click();
        if (name === 'copy') {
            if (state.editor?.composing()) throw new Error('请先完成输入法选字，再另存副本。');
            properties.apply();
            state.editor?.document();
            const editor = state.editor; const activeId = state.active.id; const userId = state.userId;
            const revision = state.editRevision;
            const local = schema.normalize(state.document);
            const signature = JSON.stringify(local);
            local.tree.text = local.tree.text.slice(0, 116).replace(/[\uD800-\uDBFF]$/, '') + ' 副本';
            if (local.source?.mapping) local.source.refreshMode = 'manual';
            const result = await persistNew(local);
            if (userId !== state.userId || state.active?.id !== activeId || editor !== state.editor) return;
            if (revision !== state.editRevision || properties.pending() || state.editor?.editing() || JSON.stringify(state.document) !== signature) {
                properties.commit();
                await keepDraft();
                status('副本已按点击时的内容创建，后续修改仍保留在原稿。');
                return;
            }
            state.dirty = false; state.conflict = false;
            stopAutoSave();
            void drafts().remove(userId, activeId).catch(fail);
            return open(result.id);
        }
        if (name === 'reload') {
            if (await confirm('重载服务端版本', '本窗口的本地草稿将被清除，是否重载？')) {
                const id = state.active.id; const userId = state.userId;
                await open(id, { recover: false, discardLocal: true });
                if (state.active?.id === id && userId === state.userId && !state.dirty) await drafts().remove(userId, id);
            }
            return;
        }
        if (name === 'fit') {
            state.editor.fit();
            setTimeout(syncZoom, 60);
            return;
        }
        if (name === 'apply-node') return properties.apply();
        if (name === 'export' || name === 'export-format') {
            const format = (name === 'export-format' ? actionButton?.dataset.format : null) || $('mindmap-export-format')?.value || 'json';
            if ($('mindmap-export-format')) $('mindmap-export-format').value = format;
            $('xmind-export-menu')?.classList.add('hidden');
            $('xmind-export-btn')?.setAttribute('aria-expanded', 'false');
            $('xmind-export-dropdown')?.classList.remove('is-open');
            const sequence = state.exportSequence = (state.exportSequence || 0) + 1; const userId = state.userId;
            clearTimeout(state.pollTimer); $('mindmap-export-status').replaceChildren(); $('mindmap-export-status').textContent = '正在提交导出任务…';
            try {
                await save();
                if (sequence !== state.exportSequence || userId !== state.userId || !canExport()) return;
                const result = await request(`/${state.active.id}/exports`, json({ format, versionId: state.active.versionId }));
                if (sequence === state.exportSequence) await poll(result.job.id, sequence, userId);
            } catch (error) {
                if (sequence === state.exportSequence && userId === state.userId) $('mindmap-export-status').textContent = '导出未完成，请检查保存状态后重试。';
                throw error;
            }
        }
    }
    function bind() {
        if (state.started) return; state.started = true;
        options('mindmap-layout', schema.LAYOUTS); options('mindmap-theme', schema.THEMES);
        const moreBtn = $('mindmap-more-btn');
        const moreMenu = $('mindmap-more-menu');
        if (moreBtn && moreMenu) {
            moreBtn.addEventListener('click', event => {
                event.stopPropagation();
                const willOpen = moreMenu.classList.contains('hidden');
                moreMenu.classList.toggle('hidden', !willOpen);
                moreBtn.setAttribute('aria-expanded', String(willOpen));
            });
            document.addEventListener('click', event => {
                if (!moreMenu.contains(event.target) && event.target !== moreBtn) {
                    moreMenu.classList.add('hidden');
                    moreBtn.setAttribute('aria-expanded', 'false');
                }
            });
            moreMenu.addEventListener('click', () => {
                moreMenu.classList.add('hidden');
                moreBtn.setAttribute('aria-expanded', 'false');
            });
        }
        const exportBtn = $('xmind-export-btn');
        const exportMenu = $('xmind-export-menu');
        const exportDropdown = $('xmind-export-dropdown');
        if (exportBtn && exportMenu) {
            document.addEventListener('click', event => {
                if (!exportMenu.contains(event.target) && !exportBtn.contains(event.target)) {
                    exportMenu.classList.add('hidden');
                    exportBtn.setAttribute('aria-expanded', 'false');
                    exportDropdown?.classList.remove('is-open');
                }
            });
            exportMenu.addEventListener('click', () => {
                exportMenu.classList.add('hidden');
                exportBtn.setAttribute('aria-expanded', 'false');
                exportDropdown?.classList.remove('is-open');
            });
        }
        $('mindmaps-view').addEventListener('click', event => {
            const button = event.target.closest('button'); if (!button) return;
            const run = async () => {
                if (button.dataset.mmAction) { state.actionButton = button; return action(button.dataset.mmAction, button); }
                if (button.dataset.mmCommand) return state.editor.command(button.dataset.mmCommand);
                if (button.dataset.mmOpen) return open(button.dataset.mmOpen);
                if (button.dataset.mmRecover) { if (await confirm('恢复导图', '恢复会生成新版本并清除之前的共享授权；版本配额已满时恢复为个人副本。是否继续？')) { const result = await request(`/${button.dataset.mmRecover}/recover`, json({})); await loadList(); if (result.recoveredAsCopy) window.Pivot.legacy.showToast?.('已恢复为个人副本，原记录仍保留在回收站。', 'success'); } return; }
                if (button.dataset.mmOrganize) return advanced.action('organize', button);
                if (button.dataset.mmNode) {
                    $('xmind-prop-tab-style').click();
                    return state.editor?.selectNodeById(button.dataset.mmNode);
                }
                if (button.dataset.mmVersionPage) return dialogs?.versionDialog(Number(button.dataset.mmVersionPage));
                if (button.dataset.mmRestore) {
                    const versionId = button.dataset.mmRestore;
                    if (await confirm('恢复历史版本', '当前内容会保留为历史版本，是否恢复所选快照？')) {
                        await request(`/${state.active.id}/versions/${versionId}/restore`, json({ expectedVersionId: state.active.versionId, requestKey: key() }));
                        await open(state.active.id, { recover: false }); closeDialog();
                    } return;
                }
                if (button.dataset.mmDelete) {
                    const row = state.rows.find(row => row.id === button.dataset.mmDelete);
                    if (await confirm('删除思维导图', `确认删除“${row.title}”？删除后无法继续访问或下载其内容。`)) { await request(`/${row.id}`, { ...json({ expectedVersionId: row.versionId }), method: 'DELETE' }); await drafts().remove(state.userId, row.id); await loadList(); }
                }
            };
            button.disabled = true;
            void run().catch(fail).finally(() => { if (button.isConnected) button.disabled = false; if (state.active) updatePermissions(); });
        });
        $('mindmap-layout').addEventListener('change', event => state.editor.layout(event.target.value));
        $('mindmap-theme').addEventListener('change', event => state.editor.theme(event.target.value));
        $('mindmap-library-scope').addEventListener('change', () => { state.page = 1; void loadList().catch(fail); });
        $('mindmap-favorites-only').addEventListener('change', () => { state.page = 1; void loadList().catch(fail); });
        $('mindmap-tag-filter').addEventListener('change', () => { state.page = 1; void loadList().catch(fail); });
        $('mindmap-auto-save').addEventListener('change', () => {
            stopAutoSave();
            scheduleAutoSave();
        });
        $('mindmap-local-drafts').addEventListener('change', async event => {
            try {
                localStorage.setItem(`pivot_mindmap_drafts:${state.userId}`, event.target.checked ? 'on' : 'off');
                if (!event.target.checked) await drafts().clear(state.userId); else await keepDraft();
            } catch (error) { fail(error); }
        });
        $('mindmap-search').addEventListener('input', () => { clearTimeout(state.searchTimer); state.searchTimer = setTimeout(() => { state.page = 1; void loadList().catch(fail); }, 350); });
        $('mindmap-import-file').addEventListener('change', async event => {
            const file = event.target.files[0]; event.target.value = ''; if (!file) return;
            try {
                const extension = file.name.split('.').pop().toLowerCase(); const format = { json: 'json', md: 'markdown', markdown: 'markdown', mm: 'mm', opml: 'opml', xmind: 'xmind' }[extension];
                if (!format || file.size > (format === 'xmind' ? 2 * 1024 * 1024 : schema.LIMITS.bytes)) throw new Error('请选择不超过 4MiB 的文本导图，或不超过 2MiB 的 XMind 文件。');
                let body;
                if (format === 'xmind') {
                    const buffer = new Uint8Array(await file.arrayBuffer()); let binary = ''; for (const byte of buffer) binary += String.fromCharCode(byte);
                    body = { format, contentBase64: window.btoa(binary) };
                } else body = { format, content: await file.text() };
                const result = await request('/import', json(body));
                if (await confirm('导入思维导图', `将导入“${result.document.tree.text}”，共 ${schema.count(result.document)} 个节点。跨格式只保留支持的字段；原生 JSON 可完整备份。`)) await create(result.document);
            } catch (error) { fail(error); }
        });

        libraryTools.bindPanels();
        const propTabStyle = $('xmind-prop-tab-style');
        const propTabCanvas = $('xmind-prop-tab-canvas');
        const paneStyle = $('xmind-pane-style');
        const paneCanvas = $('xmind-pane-canvas');
        if (propTabStyle && propTabCanvas && paneStyle && paneCanvas) {
            propTabStyle.addEventListener('click', () => {
                propTabStyle.classList.add('is-active');
                propTabStyle.setAttribute('aria-selected', 'true');
                propTabCanvas.setAttribute('aria-selected', 'false');
                propTabCanvas.classList.remove('is-active');
                paneStyle.classList.remove('hidden');
                paneCanvas.classList.add('hidden');
            });
            propTabCanvas.addEventListener('click', () => {
                propTabCanvas.classList.add('is-active');
                propTabCanvas.setAttribute('aria-selected', 'true');
                propTabStyle.setAttribute('aria-selected', 'false');
                propTabStyle.classList.remove('is-active');
                paneCanvas.classList.remove('hidden');
                paneStyle.classList.add('hidden');
            });
        }

        const zoomInBtn = $('xmind-zoom-in');
        if (zoomInBtn) {
            zoomInBtn.addEventListener('click', () => {
                state.editor?.zoomIn?.();
                syncZoom();
            });
        }
        const zoomOutBtn = $('xmind-zoom-out');
        if (zoomOutBtn) {
            zoomOutBtn.addEventListener('click', () => {
                state.editor?.zoomOut?.();
                syncZoom();
            });
        }
        const zoomPercentBtn = $('xmind-zoom-percent');
        if (zoomPercentBtn) {
            zoomPercentBtn.addEventListener('click', () => {
                state.editor?.zoomReset?.();
                syncZoom();
            });
        }

        window.addEventListener('beforeunload', event => { if (state.dirty || properties.pending()) { void keepDraft(); event.preventDefault(); event.returnValue = ''; } });
        window.addEventListener('online', () => { if (state.dirty && autoEnabled()) void save(true).catch(fail); });
        window.addEventListener('pagehide', () => { properties.commit(); void keepDraft(); });
        window.addEventListener('keydown', event => {
            if (!$('mindmap-dialog').classList.contains('hidden')) {
                if (event.key === 'Escape') { closeDialog(); return; }
                if (event.key === 'Tab') {
                    const controls = [...$('mindmap-dialog').querySelectorAll('button,input,select,textarea')].filter(control => !control.disabled);
                    const first = controls[0]; const last = controls[controls.length - 1];
                    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
                    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
                }
                return;
            }
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && state.active && !$('mindmaps-view').classList.contains('hidden') && !event.isComposing) { event.preventDefault(); void save().catch(fail); }
        });
    }
    async function show(options = {}) {
        let activation = state.activationSequence = (state.activationSequence || 0) + 1;
        await window.Pivot.loadScriptOnce('/chat/mindmaps/drafts.js');
        await window.Pivot.loadScriptOnce('/chat/mindmaps/inspector.js');
        await window.Pivot.loadScriptOnce('/chat/mindmaps/library.js');
        properties ||= window.Pivot.moduleApi('mindmaps.inspector').create({ state, canEdit, fail, status });
        libraryTools ||= window.Pivot.moduleApi('mindmaps.library').create({ state });
        await window.Pivot.loadScriptOnce('/chat/mindmaps/advanced.js');
        await window.Pivot.loadScriptOnce('/chat/mindmaps/outline.js');
        await window.Pivot.loadScriptOnce('/chat/mindmaps/dialogs.js');
        advanced ||= window.Pivot.moduleApi('mindmaps.advanced').create({ state, dialog, closeDialog, escape, changed, save, request, json, create, open, loadList, randomId });
        outline ||= window.Pivot.moduleApi('mindmaps.outline').create({ state, fail, canEdit });
        dialogs ||= window.Pivot.moduleApi('mindmaps.dialogs').create({ state, dialog, closeDialog, escape, request, json, create, open, save, fail });
        editorModule ||= await import('/chat/mindmaps/editor.mjs');
        if (activation !== state.activationSequence) return;
        const userId = String(window.Pivot.legacy.currentUser?.id || ''); if (!userId) throw new Error('请登录后打开思维导图。');
        if (state.userId && state.userId !== userId) { await logout(); activation = state.activationSequence = (state.activationSequence || 0) + 1; }
        state.userId = userId;
        bind();
        const personalTemplates = await request('/personal-templates');
        if (activation !== state.activationSequence || state.userId !== userId || String(window.Pivot.legacy.currentUser?.id || '') !== userId) return;
        state.personalTemplates = personalTemplates.rows || [];
        if ($('mindmap-template')) {
            $('mindmap-template').querySelectorAll('[data-personal-template]').forEach(option => option.remove());
            for (const template of personalTemplates.rows) { const option = document.createElement('option'); option.value = `personal:${template.id}`; option.textContent = template.name; option.dataset.personalTemplate = 'true'; $('mindmap-template').appendChild(option); }
        }
        try { $('mindmap-local-drafts').checked = localStorage.getItem(`pivot_mindmap_drafts:${state.userId}`) !== 'off'; } catch (_) { $('mindmap-local-drafts').checked = false; }
        const workspace = window.Pivot.moduleApi('workspaces.apps'); workspace.setStoredAppsActiveApp('mindmaps');
        const body = $('apps-home-view').parentElement;
        for (const view of body.children) if (view.id.endsWith('-view')) view.classList.toggle('hidden', view.id !== 'mindmaps-view');
        $('apps-back-btn').classList.remove('hidden'); $('apps-workspace-title').textContent = '思维导图'; $('apps-workspace-desc').textContent = '编辑、保存与管理你的思维导图';
        if (options.handoff) {
            await library();
            dialogs.showAiDialog(action, options.handoff);
            return;
        }
        const artifactId = options.artifactId || sessionStorage.getItem(`pivot_mindmap_active:${state.userId}`);
        if (artifactId) {
            try { await open(artifactId); }
            catch (error) {
                if (error.status !== 404) throw error;
                sessionStorage.removeItem(`pivot_mindmap_active:${state.userId}`);
                state.editor?.destroy(); state.editor = null; state.active = null; state.document = null; state.dirty = false;
                await library(); fail(error);
            }
        } else await library();
    }
    function suspend() { properties?.commit(); libraryTools?.stop(); stopAutoSave(); state.loadSequence++; state.activationSequence = (state.activationSequence || 0) + 1; state.exportSequence = (state.exportSequence || 0) + 1; advanced?.stop(); void keepDraft(); stopSync(); clearTimeout(state.pollTimer); clearTimeout(state.searchTimer); state.editor?.destroy(); state.editor = null; closeDialog(); }
    async function logout() {
        suspend(); if (state.saving) await state.saving.catch(() => {}); await drafts().clear(state.userId).catch(() => {});
        state.editor?.destroy(); state.editor = null; state.active = null; state.document = null; state.rows = []; state.dirty = false; state.pending = null; state.aiGenerated = null; state.createPending = null; state.userId = '';
        for (const id of ['mindmap-outline', 'mindmap-dialog-body', 'mindmap-documents', 'mindmap-export-status', 'mindmap-minimap']) $(id)?.replaceChildren();
        selected(null); status(''); $('mindmap-access-status').textContent = '';
        state.personalTemplates = [];
        $('mindmap-template')?.querySelectorAll('[data-personal-template]').forEach(option => option.remove());
    }
    window.Pivot.exposeModule('apps.mindmaps', { show, suspend, logout, save, open });
})();
