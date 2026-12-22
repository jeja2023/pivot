/* global appsWorkbenchNavigationSequence:writable, showOcrAppFromRegistry, showPdfToolsAppFromRegistry, showPresentationsAppFromRegistry */
// ===== 知识库检索接入 =====

// 缓存知识库最近一次检索结果，供插入和引用操作复用。
const officialWritingRagResults = { history: [] };
let officialWritingRagSequence = 0;
let officialWritingRagCollectionsLoaded = false;

async function ensureOfficialWritingRagCollections() {
    const owner = getOfficialWritingOwner();
    if (officialWritingRagCollectionsLoaded) return;
    if (typeof window.Pivot.legacy.loadKnowledgeCollections !== 'function') return;
    let collections = [];
    try {
        collections = await window.Pivot.legacy.loadKnowledgeCollections();
        if (owner !== getOfficialWritingOwner()) return;
    } catch (e) {
        // 加载失败时保持标记为 false，便于后续调用重试。
        return;
    }
    if (!Array.isArray(collections)) return;
    // 仅在 fetch 成功后标记已加载，失败后仍可重试。
    officialWritingRagCollectionsLoaded = true;
    ['official-writing-kb-history-collection'].forEach(id => {
        const select = document.getElementById(id);
        if (!select) return;
        const current = select.value;
        const options = ['<option value="">全部专题库</option>']
            .concat(collections.map(c => `<option value="${escapeAppsHtml(String(c.id))}">${escapeAppsHtml(c.name || ('专题库 ' + c.id))}</option>`));
        PivotSafeHtml.setHtml(select, options.join(''));
        if (current) select.value = current;
    });
}

function renderOfficialWritingRagResults(scopeKey) {
    const list = document.getElementById(`official-writing-kb-${scopeKey}-results`);
    if (!list) return;
    const matches = officialWritingRagResults[scopeKey] || [];
    PivotSafeHtml.setHtml(list, matches.map((match, index) => `
        <article class="official-writing-kb-result">
            <div class="official-writing-kb-result-head">
                <span>${escapeAppsHtml(match.source || '知识库')}</span>
                <em>${match.selected ? '推荐命中' : '其他候选，请核对'} · 相关度 ${Math.round((match.score || 0) * 100)}%</em>
            </div>
            <p>${escapeAppsHtml(compactTextPreview(match.text, 140))}</p><p>检索节选，选用时将读取完整片段。</p>
            <div class="official-writing-kb-result-actions">
                <button type="button" data-official-writing-rag-insert="${index}" data-official-writing-rag-scope="${escapeAppsHtml(scopeKey)}">引用到正文</button>
                <button type="button" data-official-writing-rag-ref="${index}" data-official-writing-rag-scope="${escapeAppsHtml(scopeKey)}">加入AI依据</button>
            </div>
        </article>
    `).join('') || '<div class="official-writing-empty-note">输入关键词后点击“检索”，从知识库查找参考资料。</div>');
}

async function runOfficialWritingRagSearch(scopeKey) {
    const owner = getOfficialWritingOwner();
    const query = document.getElementById(`official-writing-kb-${scopeKey}-query`)?.value.trim() || '';
    if (!query) {
        showToast('请输入检索关键词', 'warning');
        return;
    }
    if (typeof apiFetch !== 'function') {
        showToast('当前环境不支持知识库检索', 'error');
        return;
    }
    const button = document.getElementById(`official-writing-kb-${scopeKey}-search-btn`);
    const collectionId = document.getElementById(`official-writing-kb-${scopeKey}-collection`)?.value || '';
    const sequence = ++officialWritingRagSequence;
    const ragScope = collectionId ? { collectionId: Number(collectionId) } : {};
    if (button) {
        button.disabled = true;
        button.textContent = '检索中…';
    }
    try {
        const res = await apiFetch(`${API_BASE}/rag/debug-query`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, ragScope, topK: 6, scoreThreshold: 0.3 })
        });
        if (!res.ok) {
            const data = await res.clone().json().catch(() => ({}));
            showToast(data?.error?.message || `检索失败（${res.status}）`, 'error');
            return;
        }
        const data = await res.json();
        if (owner !== getOfficialWritingOwner() || sequence !== officialWritingRagSequence) return;
        officialWritingRagResults[scopeKey] = Array.isArray(data?.matches) ? data.matches.map(item => ({ ...item, collectionId })) : [];
        renderOfficialWritingRagResults(scopeKey);
        if (!officialWritingRagResults[scopeKey].length) {
            showToast('未检索到相关内容，可调整关键词或专题库范围');
        }
    } catch (e) {
        showToast('知识库检索异常，请稍后重试', 'error');
    } finally {
        if (button && sequence === officialWritingRagSequence) {
            button.disabled = false;
            button.textContent = '检索';
        }
    }
}

function findOfficialWritingRagMatch(index, scopeKey) {
    const key = scopeKey || 'history';
    return (officialWritingRagResults[key] || officialWritingRagResults.history || [])[index];
}

async function selectOfficialWritingRagMatch(index, scopeKey, insert) {
    const match = findOfficialWritingRagMatch(index, scopeKey);
    const doc = getActiveOfficialWritingDoc();
    const current = () => doc === getActiveOfficialWritingDoc() && isOfficialWritingEditorBound()
        && doc._owner === getOfficialWritingOwner() && match === findOfficialWritingRagMatch(index, scopeKey);
    if (!match || !doc || !current()) return;
    try {
        const res = await apiFetch(`${API_BASE}/apps/official-writing/reference`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chunkId: match.chunkId, collectionId: match.collectionId, citationKey: match.citationKey })
        });
        const data = await res.json();
        if (!current()) return;
        if (!res.ok) throw new Error(data.error?.message || data.error || '片段读取失败，请重新检索');
        const ref = data.reference;
        const text = String(ref?.text || '').trim();
        if (!text || Number(ref.chunkId) !== Number(match.chunkId) || !text.includes(String(match.text || '').trim())) {
            throw new Error('来源内容已变化，请重新检索并核对');
        }
        if (!match.selected && !await window.Pivot.legacy.showConfirm?.('核对其他候选', '此片段未被推荐。确认使用《' + ref.source + '》的完整片段？')) return;
        if (!current()) return;
        if (insert) {
            const start = getOfficialWritingInsertionPoint('draft');
            const excerpt = '\n\n据《' + ref.source + '》，' + text;
            const draft = doc.state.draft.slice(0, start) + excerpt + doc.state.draft.slice(start);
            if (officialWritingDocument.bytes(sanitizeOfficialWritingState({ ...doc.state, draft })) > officialWritingDocument.MAX_STATE_BYTES) {
                throw new Error('加入片段后正文超过容量，请精简材料后重试');
            }
            replaceTextareaRange(getOfficialWritingTextarea('draft'), start, start, excerpt);
            renderOfficialWritingWorkspace();
            showToast('已引用到正文');
            return;
        }
        const id = 'rag-' + ref.documentId + '-' + ref.chunkId + '-' + officialWritingDocument.digest(text);
        const result = addOfficialWritingMaterial(doc, ref.source, text, {
            id, documentId: ref.documentId, chunkId: String(ref.chunkId), version: ref.version, citationKey: ref.citationKey, page: ref.page
        });
        setOfficialWritingMaterialTab('materials');
        renderOfficialWritingWorkspace();
        if (result === 'exists') showToast('该知识库片段已在本篇材料中');
        else if (result === 'added') showToast('已加入完整片段，可在材料来源中核对');
    } catch (error) { if (current()) showToast(error.message || '未能读取来源，请重试', 'error'); }
}

function appendOfficialWritingRequirement(text, options = {}) {
    const input = document.getElementById('official-writing-requirements');
    if (!input) return;
    const value = input.value.trim();
    input.value = value ? `${value}；${text}` : text;
    syncOfficialWritingStateFromInputs();
    renderOfficialWritingWorkspace();
    if (!options.silent) showToast('已加入 AI 指令');
}

function applyOfficialWritingTemplate(templateId) {
    const template = OFFICIAL_WRITING_TEMPLATES[templateId];
    if (!template) return;
    pushOfficialWritingUndoSnapshot();
    const type = document.getElementById('official-writing-type');
    const draft = getOfficialWritingTextarea('draft');
    if (type) type.value = template.type;
    const currentDraft = draft?.value || '';
    setOfficialWritingTextareaValue('draft', currentDraft.trim() ? `${currentDraft.trim()}\n\n${template.text}` : template.text);
    syncOfficialWritingStateFromInputs();
    applyOfficialWritingViewMode('document');
    renderOfficialWritingWorkspace();
    showToast('模板已加入正文稿');
}


function focusOfficialWritingSource() {
    closeOfficialWritingMaterialModal();
    applyOfficialWritingViewMode('compare');
    window.setTimeout(() => getOfficialWritingSurface('source')?.focus(), 0);
}

function handleOfficialWritingMaterialAction(materialId, action) {
    const segment = getOfficialWritingMaterialSegments().find(item => item.id === materialId);
    if (!segment) return;
    const draft = getOfficialWritingTextarea('draft');
    if (action === 'insert') {
        const insert = `\n\n据材料显示，${segment.text}`;
        const start = getOfficialWritingInsertionPoint('draft');
        replaceTextareaRange(draft, start, start, insert);
        showToast('已引用到正文');
    } else if (action === 'basis') {
        appendOfficialWritingRequirement(`将材料“${compactTextPreview(segment.text, 30)}”作为事实依据`);
    } else if (action === 'view') {
        closeOfficialWritingMaterialModal();
        applyOfficialWritingViewMode('compare');
        const source = getOfficialWritingTextarea('source');
        const index = source?.value.indexOf(segment.text) ?? -1;
        if (index >= 0) setTextareaSelection(source, index, index + segment.text.length);
        window.setTimeout(() => getOfficialWritingSurface('source')?.focus(), 0);
    }
    renderOfficialWritingWorkspace();
}

function handleOfficialWritingSelectionChange() {
    const selection = rememberOfficialWritingSelection();
    const toolbar = document.getElementById('official-writing-selection-toolbar');
    if (!toolbar) return;
    const hasSelection = Boolean(selection.text.trim());
    toolbar.classList.toggle('hidden', !hasSelection);
    toolbar.setAttribute('aria-hidden', hasSelection ? 'false' : 'true');
}

function handleOfficialWritingRiskClick(riskId) {
    const risk = getOfficialWritingComplianceRisks().find(item => item.id === riskId);
    if (!risk) return;
    jumpOfficialWritingRange('draft', risk.start, risk.end);
}

function bindAppsWorkbenchEvents() {
    const panel = document.getElementById('apps-workbench-modal');
    if (!panel || panel.dataset.appsBound === '1') return;
    panel.dataset.appsBound = '1';
    bindOfficialWritingProductEvents(panel);
    document.getElementById('apps-back-btn')?.addEventListener('click', async () => {
        if (await canLeavePresentations()) showAppsHome();
    });
    document.getElementById('apps-modal-close')?.addEventListener('click', () => window.Pivot.legacy.closeAppsWorkbench?.());
    document.getElementById('official-writing-toggle-left-btn')?.addEventListener('click', () => {
        toggleOfficialWritingLeftRail();
        closeOfficialWritingCommandMenu();
    });
    document.getElementById('official-writing-toggle-right-btn')?.addEventListener('click', () => {
        toggleOfficialWritingDrawer();
        closeOfficialWritingCommandMenu();
    });
    document.getElementById('official-writing-open-draft-modal-btn')?.addEventListener('click', () => {
        openOfficialWritingDraftDialog();
        closeOfficialWritingCommandMenu();
    });
    document.getElementById('official-writing-draft-form')?.addEventListener('submit', submitOfficialWritingDraftDialog);
    document.getElementById('official-writing-draft-cancel-btn')?.addEventListener('click', closeOfficialWritingDraftDialog);
    document.getElementById('official-writing-draft-modal')?.addEventListener('click', event => {
        if (event.target?.id === 'official-writing-draft-modal') closeOfficialWritingDraftDialog();
    });
    const draftInstruction = document.getElementById('official-writing-draft-instruction');
    draftInstruction?.addEventListener('input', () => setOfficialWritingDraftDialogError(''));
    draftInstruction?.addEventListener('focus', () => {
        const initialHint = draftInstruction.dataset.officialWritingInitialHint || '';
        const shouldClear = draftInstruction.dataset.officialWritingClearOnFocus === 'true';
        if (shouldClear && initialHint && draftInstruction.value.trim() === initialHint.trim()) {
            draftInstruction.value = '';
            draftInstruction.dataset.officialWritingClearOnFocus = 'false';
        }
        draftInstruction.dataset.officialWritingFocusPlaceholder = draftInstruction.placeholder || draftInstruction.dataset.officialWritingDefaultPlaceholder || '';
        draftInstruction.placeholder = '';
        setOfficialWritingDraftDialogError('');
    });
    draftInstruction?.addEventListener('blur', () => {
        if (!draftInstruction.value.trim()) {
            draftInstruction.placeholder = draftInstruction.dataset.officialWritingInitialHint
                || draftInstruction.dataset.officialWritingFocusPlaceholder
                || draftInstruction.dataset.officialWritingDefaultPlaceholder
                || '';
        }
    });
    document.getElementById('official-writing-review-suggestions-btn')?.addEventListener('click', () => {
        handleOfficialWritingReviewSuggestions();
        closeOfficialWritingCommandMenu();
    });
    document.getElementById('official-writing-drawer-close-btn')?.addEventListener('click', closeOfficialWritingDrawer);
    document.getElementById('official-writing-material-close-btn')?.addEventListener('click', closeOfficialWritingMaterialModal);
    document.getElementById('official-writing-sync-btn')?.addEventListener('click', syncOfficialWritingSourceToDraft);
    document.getElementById('official-writing-reset-btn')?.addEventListener('click', () => {
        resetOfficialWritingForm();
        closeOfficialWritingCommandMenu();
    });
    document.getElementById('official-writing-backup-btn')?.addEventListener('click', () => {
        exportOfficialWritingBackup();
        closeOfficialWritingCommandMenu();
    });
    document.getElementById('official-writing-edit-source-btn')?.addEventListener('click', openOfficialWritingMaterialEditor);
    document.getElementById('official-writing-upload-material-btn')?.addEventListener('click', () => document.getElementById('official-writing-material-upload-input')?.click());
    document.getElementById('official-writing-material-save-btn')?.addEventListener('click', saveOfficialWritingMaterialEditor);
    document.getElementById('official-writing-material-clear-btn')?.addEventListener('click', clearOfficialWritingMaterialEditor);
    document.getElementById('official-writing-material-editor-close-btn')?.addEventListener('click', closeOfficialWritingMaterialEditor);
    document.getElementById('official-writing-material-editor')?.addEventListener('input', event => {
        syncOfficialWritingMaterialEditorStats(event.target.value);
    });
    document.getElementById('official-writing-material-upload-input')?.addEventListener('change', event => {
        void importOfficialWritingMaterialFiles(event.target.files);
        event.target.value = '';
    });
    document.getElementById('official-writing-source-selection-btn')?.addEventListener('click', () => {
        captureSelection('official-writing-source', 'official-writing-comment-anchor');
        const target = document.getElementById('official-writing-comment-target');
        if (target) target.value = 'source';
    });
    document.getElementById('official-writing-draft-selection-btn')?.addEventListener('click', () => {
        captureSelection('official-writing-draft', 'official-writing-comment-anchor');
        const target = document.getElementById('official-writing-comment-target');
        if (target) target.value = 'draft';
    });
    document.getElementById('official-writing-export-text-btn')?.addEventListener('click', () => {
        exportOfficialWritingText();
        closeOfficialWritingCommandMenu();
    });
    document.getElementById('official-writing-generate-suggestions-btn')?.addEventListener('click', runOfficialWritingReview);
    document.getElementById('official-writing-stop-review-btn')?.addEventListener('click', stopOfficialWritingReview);
    document.getElementById('official-writing-add-comment-btn')?.addEventListener('click', addOfficialWritingComment);
    document.getElementById('official-writing-clear-comments-btn')?.addEventListener('click', () => {
        officialWritingState.comments = [];
        saveOfficialWritingState();
        renderOfficialWritingWorkspace();
    });
    document.getElementById('official-writing-save-version-btn')?.addEventListener('click', saveOfficialWritingVersion);
    document.getElementById('official-writing-compare-btn')?.addEventListener('click', compareOfficialWritingVersions);
    document.getElementById('official-writing-copy-btn')?.addEventListener('click', () => {
        copyOfficialWritingPrompt();
        closeOfficialWritingCommandMenu();
    });
    document.getElementById('official-writing-chat-btn')?.addEventListener('click', () => {
        sendOfficialWritingToChat();
        closeOfficialWritingCommandMenu();
    });
    const handleOfficialWritingParamChange = () => {
        syncOfficialWritingStateFromInputs();
        renderOfficialWritingWorkspace();
    };
    document.getElementById('official-writing-material-source')?.addEventListener('change', event => {
        setOfficialWritingMaterialSource(event.target.value);
        handleOfficialWritingParamChange();
    });
    document.getElementById('official-writing-standard')?.addEventListener('change', handleOfficialWritingParamChange);
    document.getElementById('official-writing-type')?.addEventListener('change', handleOfficialWritingParamChange);
    document.getElementById('official-writing-requirements')?.addEventListener('input', handleOfficialWritingParamChange);
    document.getElementById('official-writing-new-doc-btn')?.addEventListener('click', openOfficialWritingCreateDialog);
    document.getElementById('official-writing-create-doc-btn')?.addEventListener('click', openOfficialWritingCreateDialog);
    document.getElementById('official-writing-create-form')?.addEventListener('submit', submitOfficialWritingCreateDialog);
    document.getElementById('official-writing-create-cancel-btn')?.addEventListener('click', closeOfficialWritingCreateDialog);
    document.getElementById('official-writing-create-modal')?.addEventListener('click', event => {
        if (event.target?.id === 'official-writing-create-modal') closeOfficialWritingCreateDialog();
    });
    document.getElementById('official-writing-create-title')?.addEventListener('input', () => setOfficialWritingCreateDialogError(''));
    document.getElementById('official-writing-back-to-library-btn')?.addEventListener('click', showOfficialWritingLibrary);
    document.getElementById('official-writing-kb-history-search-btn')?.addEventListener('click', () => runOfficialWritingRagSearch('history'));
    document.getElementById('official-writing-kb-history-query')?.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); runOfficialWritingRagSearch('history'); }
    });
    // 发文要素输入：写回 state 并持久化（不触发整页重渲染，避免打断输入）。
    Object.values(OFFICIAL_WRITING_META_FIELD_IDS).forEach(id => {
        const el = document.getElementById(id);
        el?.addEventListener('input', () => {
            syncOfficialWritingMetaFromInputs();
            saveOfficialWritingState();
        });
        el?.addEventListener('change', () => {
            syncOfficialWritingMetaFromInputs();
            saveOfficialWritingState();
        });
    });
    ['official-writing-source', 'official-writing-draft'].forEach(id => {
        const editor = document.getElementById(id);
        editor?.addEventListener('input', () => {
            // 去抖整库持久化与校对/合规分析，避免每次按键都触发重活。
            scheduleOfficialWritingAnalysis();
        });
        editor?.addEventListener('blur', () => flushOfficialWritingAnalysis());
        editor?.addEventListener('select', handleOfficialWritingSelectionChange);
        editor?.addEventListener('mouseup', handleOfficialWritingSelectionChange);
        editor?.addEventListener('keyup', handleOfficialWritingSelectionChange);
    });
    ['source', 'draft'].forEach(target => {
        const surface = getOfficialWritingSurface(target);
        surface?.addEventListener('input', handleOfficialWritingSurfaceInput);
        surface?.addEventListener('blur', handleOfficialWritingSurfaceBlur);
        surface?.addEventListener('paste', handleOfficialWritingSurfacePaste);
        surface?.addEventListener('keydown', handleOfficialWritingSurfaceKeydown);
        surface?.addEventListener('mouseup', handleOfficialWritingSelectionChange);
        surface?.addEventListener('keyup', handleOfficialWritingSelectionChange);
        surface?.addEventListener('select', handleOfficialWritingSelectionChange);
    });
    panel.addEventListener('click', event => {
        const commandMenu = event.target.closest('.official-writing-command-menu');
        if (!commandMenu) closeOfficialWritingCommandMenu();
        const commandMenuItem = event.target.closest('.official-writing-command-menu-item');
        const selectionAction = event.target.closest('[data-official-writing-selection-action]');
        if (selectionAction) {
            applySelectionAction(selectionAction.dataset.officialWritingSelectionAction);
            return;
        }
        const exportAction = event.target.closest('[data-official-writing-export]');
        if (exportAction) {
            exportOfficialWriting(exportAction.dataset.officialWritingExport);
            if (commandMenuItem) closeOfficialWritingCommandMenu();
            return;
        }
        const flowVersion = event.target.closest('[data-official-writing-flow-version]');
        if (flowVersion) {
            saveOfficialWritingVersion(flowVersion.dataset.officialWritingFlowVersion);
            if (commandMenuItem) closeOfficialWritingCommandMenu();
            return;
        }
        const suggestionButton = event.target.closest('[data-suggestion-action]');
        if (suggestionButton) {
            const item = suggestionButton.closest('[data-suggestion-id]');
            applySuggestionAction(item?.dataset?.suggestionId, suggestionButton.dataset.suggestionAction);
            return;
        }
        const riskItem = event.target.closest('[data-official-writing-risk-id]');
        if (riskItem) {
            handleOfficialWritingRiskClick(riskItem.dataset.officialWritingRiskId);
            return;
        }
        const jumpItem = event.target.closest('[data-official-writing-jump]');
        if (jumpItem) {
            jumpOfficialWritingRange(jumpItem.dataset.officialWritingTarget || 'draft', Number(jumpItem.dataset.officialWritingJump || 0));
            return;
        }
        const materialAction = event.target.closest('[data-material-action]');
        if (materialAction) {
            const card = materialAction.closest('[data-material-id]');
            handleOfficialWritingMaterialAction(card?.dataset?.materialId, materialAction.dataset.materialAction);
            return;
        }
        const viewMode = event.target.closest('[data-official-writing-view-mode]');
        if (viewMode) {
            applyOfficialWritingViewMode(viewMode.dataset.officialWritingViewMode);
            return;
        }
        const drawerTab = event.target.closest('[data-official-writing-drawer-tab]');
        if (drawerTab) {
            openOfficialWritingDrawer(drawerTab.dataset.officialWritingDrawerTab);
            return;
        }
        const materialTab = event.target.closest('[data-official-writing-material-tab]');
        if (materialTab) {
            setOfficialWritingMaterialTab(materialTab.dataset.officialWritingMaterialTab);
            renderOfficialWritingWorkspace();
            return;
        }
        const runMode = event.target.closest('[data-official-writing-run-mode]');
        if (runMode) {
            runOfficialWritingMode(runMode.dataset.officialWritingRunMode);
            return;
        }
        const requirement = event.target.closest('[data-official-writing-requirement]');
        if (requirement) {
            appendOfficialWritingRequirement(requirement.dataset.officialWritingRequirement);
            return;
        }
        const template = event.target.closest('[data-official-writing-template]');
        if (template) {
            applyOfficialWritingTemplate(template.dataset.officialWritingTemplate);
            return;
        }
        const appCard = event.target.closest('[data-app-id]');
        if (appCard) {
            openRegisteredApp(appCard.dataset.appId);
            return;
        }
        const deleteComment = event.target.closest('[data-comment-delete]');
        if (deleteComment) {
            deleteOfficialWritingComment(deleteComment.dataset.commentDelete);
            return;
        }
        const loadVersion = event.target.closest('[data-version-load]');
        if (loadVersion) {
            loadOfficialWritingVersion(loadVersion.dataset.versionLoad);
            return;
        }
        const docOpen = event.target.closest('[data-official-writing-doc-open]');
        if (docOpen) {
            switchOfficialWritingDoc(docOpen.dataset.officialWritingDocOpen);
            return;
        }
        const docRename = event.target.closest('[data-official-writing-doc-rename]');
        if (docRename) {
            renameOfficialWritingDoc(docRename.dataset.officialWritingDocRename);
            return;
        }
        const docDelete = event.target.closest('[data-official-writing-doc-delete]');
        if (docDelete) {
            deleteOfficialWritingDoc(docDelete.dataset.officialWritingDocDelete);
            return;
        }
        const ragInsert = event.target.closest('[data-official-writing-rag-insert]');
        if (ragInsert) {
            void selectOfficialWritingRagMatch(Number(ragInsert.dataset.officialWritingRagInsert), ragInsert.dataset.officialWritingRagScope, true);
            return;
        }
        const ragRef = event.target.closest('[data-official-writing-rag-ref]');
        if (ragRef) {
            void selectOfficialWritingRagMatch(Number(ragRef.dataset.officialWritingRagRef), ragRef.dataset.officialWritingRagScope, false);
            return;
        }
        const proofJump = event.target.closest('[data-official-writing-proof-start]');
        if (proofJump) {
            jumpOfficialWritingRange('draft', Number(proofJump.dataset.officialWritingProofStart || 0), Number(proofJump.dataset.officialWritingProofEnd || 0));
            return;
        }
    });


    // 键盘快捷键：Esc 收起弹窗或辅助面板。
    panel.addEventListener('keydown', event => {
        if (document.getElementById('official-writing-view')?.classList.contains('hidden')) return;
        if (event.key === 'Escape') {
            const draftModal = document.getElementById('official-writing-draft-modal');
            if (draftModal && !draftModal.classList.contains('hidden')) {
                event.preventDefault();
                closeOfficialWritingDraftDialog();
                document.getElementById('official-writing-open-draft-modal-btn')?.focus();
                return;
            }
            const workbench = document.querySelector('.official-writing-workbench');
            if (workbench && !workbench.classList.contains('is-left-rail-hidden')) {
                event.preventDefault();
                closeOfficialWritingMaterialModal();
                document.getElementById('official-writing-toggle-left-btn')?.focus();
                return;
            }
            const drawer = document.getElementById('official-writing-drawer');
            if (drawer && !drawer.classList.contains('hidden')) {
                event.preventDefault();
                closeOfficialWritingDrawer();
                document.getElementById('official-writing-review-suggestions-btn')?.focus();
            }
        }
    });
}

async function openAppsWorkbench(options = {}) {
    if (window.Pivot.moduleApi('apps.transcription')?.leave?.() === false) return false;
    const navigationSequence = ++appsWorkbenchNavigationSequence;
    window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('apps');
    window.Pivot.legacy.setAppsWorkbenchVisibility?.(true);
    bindAppsWorkbenchEvents();
    const availability = window.Pivot.moduleApi('apps.availability');
    const targetApp = options?.app || getStoredAppsActiveApp();
    if (!options?.home && targetApp !== 'modeling-3d') window.Pivot.moduleApi('apps.modeling3d')?.suspend?.();
    if (options?.home) {
        showAppsHome();
        await availability.refresh();
        return;
    }
    const loaded = await availability.refresh();
    if (navigationSequence !== appsWorkbenchNavigationSequence) return;
    if (!loaded || (targetApp && !availability.isEnabled(targetApp))) {
        if (loaded && targetApp && !availability.isEnabled(targetApp)) {
            showToast('该应用已关闭，请联系系统管理员。', 'warning');
        }
        showAppsHome();
        if (options.jobId) throw new Error('应用暂不可用，请刷新后重试。');
        return;
    }
    if (targetApp !== 'official-writing') void window.Pivot.moduleApi('apps.officialWriting')?.suspend?.();
    window.Pivot.moduleApi('apps.mindmaps')?.suspend?.();
    ['mindmaps-view', 'presentations-view', 'official-writing-view', 'ocr-view', 'pdf-tools-view'].forEach(id => document.getElementById(id)?.classList.add('hidden'));
    window.Pivot.moduleApi('apps.codeWorkspace')?.suspend?.();
    if (targetApp === 'code-workspace') {
        const active = () => navigationSequence === appsWorkbenchNavigationSequence && document.body.dataset.activeWorkspace === 'apps';
        try { await window.Pivot.moduleApi('workspaces.apps').showCodeWorkspaceAppFromRegistry(options, active); }
        catch (error) { if (active()) { showAppsHome(); showToast(error.message, 'error'); } }
    } else if (targetApp === 'modeling-3d') {
        const isCurrent = () => navigationSequence === appsWorkbenchNavigationSequence;
        try {
            await window.Pivot.moduleApi('workspaces.apps').showModeling3dAppFromRegistry(isCurrent, options);
        } catch (error) {
            if (isCurrent()) {
                showAppsHome();
                showToast(error.message || '三维建模未能打开，请重试。', 'error');
            }
        }
    } else if (targetApp === 'mindmaps') {
        window.Pivot.moduleApi('workspaces.apps').showMindmapsAppFromRegistry(options).catch(error => { showToast(error.message, 'error'); showAppsHome(); });
    } else if (targetApp === 'presentations') {
        try {
            await showPresentationsAppFromRegistry(options, () => navigationSequence === appsWorkbenchNavigationSequence);
        } catch (_) {
            if (navigationSequence === appsWorkbenchNavigationSequence) showAppsHome();
        }
    } else if (targetApp === 'official-writing') {
        try {
            await showOfficialWritingApp();
            if (options?.docId && navigationSequence === appsWorkbenchNavigationSequence && typeof switchOfficialWritingDoc === 'function') {
                switchOfficialWritingDoc(options.docId, { openEditor: true });
            } else if (options?.handoff && navigationSequence === appsWorkbenchNavigationSequence) {
                applyOfficialWritingHandoff(options.handoff);
            }
        } catch (_) {
            if (navigationSequence === appsWorkbenchNavigationSequence) showAppsHome();
        }
    } else if (targetApp === 'data-analysis') {
        showDataAnalysisAppFromRegistry().catch(() => showAppsHome());
    } else if (targetApp === 'data-modeling') {
        window.Pivot.moduleApi('workspaces.apps').showDataModelingAppFromRegistry(options).catch(() => showAppsHome());
    } else if (targetApp === 'regulations') {
        if (typeof window.Pivot.legacy.showRegulationsAppFromRegistry === 'function') {
            window.Pivot.legacy.showRegulationsAppFromRegistry().catch(() => showAppsHome());
        } else {
            showAppsHome();
        }
    } else if (targetApp === 'transcription') {
        try {
            await window.Pivot.moduleApi('workspaces.apps').showTranscriptionAppFromRegistry(options,
                () => navigationSequence === appsWorkbenchNavigationSequence);
        } catch (error) {
            if (navigationSequence === appsWorkbenchNavigationSequence && !options.jobId) showAppsHome();
            if (options.jobId) throw error;
        }
    } else if (targetApp === 'ocr') {
        await showOcrAppFromRegistry().then(() => {
            if (navigationSequence !== appsWorkbenchNavigationSequence) return;
            if (options.handoff) window.Pivot.legacy.PivotOcr?.applyHandoff?.(options.handoff);
            if (options.jobId) return window.Pivot.legacy.PivotOcr?.loadDetail(options.jobId);
        }).catch(error => { if (options.jobId) throw error; showAppsHome(); });
    } else if (targetApp === 'pdf-tools') {
        await showPdfToolsAppFromRegistry().then(() => {
            if (navigationSequence !== appsWorkbenchNavigationSequence) return;
            if (options.handoff) window.Pivot.legacy.PivotPdfTools?.applyHandoff?.(options.handoff);
            if (options.jobId) return window.Pivot.legacy.PivotPdfTools?.loadDetail(options.jobId);
        }).catch(error => { if (options.jobId) throw error; showAppsHome(); });
    } else {
        showAppsHome();
    }
};

async function canLeavePresentations() {
    if (document.getElementById('presentations-view')?.classList.contains('hidden')) return true;
    return await window.Pivot.moduleApi('apps.presentations.native')?.close?.({ restoreFocus: false }) !== false;
}

async function returnToChatSession(sourceSessionId = '') {
    if (!await canLeavePresentations()) return false;
    if (window.Pivot.moduleApi('apps.transcription')?.leave?.() === false) return false;
    window.Pivot.legacy.setAppsWorkbenchVisibility?.(false);
    window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('chat');
    const targetId = String(sourceSessionId || '').trim();
    const sessionsApi = window.Pivot.moduleApi('chat.sessions');
    const selectSessionFn = sessionsApi?.selectSession || window.Pivot.legacy.selectSession;
    if (targetId && String(window.Pivot.legacy.currentSessionId || '') !== targetId && typeof selectSessionFn === 'function') {
        await selectSessionFn(targetId);
    }
    window.setTimeout(() => document.getElementById('user-input')?.focus?.(), 0);
    return true;
}

window.Pivot.legacy.closeAppsWorkbench = async function() {
    if (!await canLeavePresentations()) return;
    if (showAppsHome() === false) return;
    window.Pivot.legacy.setAppsWorkbenchVisibility?.(false);
    window.Pivot.moduleApi('workspaces.navigation').returnFromWorkspace?.('personal');
}
function applyOfficialWritingHandoff(handoff = {}) {
    const source = String(handoff?.text || '').trim();
    const prompt = String(handoff?.prompt || '').trim();
    const title = String(handoff?.title || '').trim().slice(0, 60) || '来自对话的公文草稿';
    const sourceSessionId = String(handoff?.sourceSessionId || '').trim();
    if (!source && !prompt) return false;
    const requirements = prompt || `请根据已带入的参考材料起草「${title}」，结构规范、表达简洁正式。`;
    if (typeof createOfficialWritingDoc === 'function' && typeof createOfficialWritingState === 'function') {
        createOfficialWritingDoc({
            title,
            state: createOfficialWritingState({ source, requirements }), handoff: { sourceSessionId }
        });
    } else {
        const sourceEl = document.getElementById('official-writing-source');
        if (sourceEl && source) sourceEl.value = source;
        const reqEl = document.getElementById('official-writing-requirements');
        if (reqEl) reqEl.value = requirements;
    }
    if (typeof openOfficialWritingDraftDialog === 'function') {
        openOfficialWritingDraftDialog();
    }
    const instruction = document.getElementById('official-writing-draft-instruction');
    if (instruction) instruction.value = requirements;
    return true;
}

function resetOfficialWritingDraftDescription(handoff) {
    const desc = document.getElementById('official-writing-draft-modal-desc');
    if (!handoff) {
        if (desc) desc.textContent = '输入起草要求后，先核对 AI 预览，采纳后再写入正文。';
        return;
    }
    const { sourceSessionId } = handoff;
    if (desc) {
        const msg = '已将对话内容带入参考材料，请核对起草要求后点击「开始起草」。';
        if (sourceSessionId && typeof desc.replaceChildren === 'function') {
            const textNode = document.createElement('span');
            textNode.textContent = msg + ' ';
            const returnBtn = document.createElement('button');
            returnBtn.id = 'official-writing-handoff-return-btn';
            returnBtn.type = 'button';
            returnBtn.className = 'btn-secondary btn-xs';
            returnBtn.textContent = '返回原对话';
            returnBtn.addEventListener('click', () => {
                if (typeof closeOfficialWritingDraftDialog === 'function') closeOfficialWritingDraftDialog();
                void returnToChatSession(sourceSessionId);
            });
            desc.replaceChildren(textNode, returnBtn);
        } else {
            desc.textContent = msg;
        }
    }
}

window.Pivot.exposeModule('workspaces.implementations', { openAppsWorkbench });
window.Pivot.exposeModule('apps.handoff', { applyOfficialWritingHandoff, returnToChatSession });
