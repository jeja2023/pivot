// 用户输入、AI 采纳、模板和版本恢复共用可撤销的文本事务；组合输入只提交一个事务。
let officialWritingHistoryApplying = false;
let officialWritingHistoryGroup = { target: '', at: 0 };

function officialWritingTextSnapshot() {
    const selection = getCurrentOfficialWritingSelection();
    return { source: getOfficialWritingTextarea('source')?.value || '', draft: getOfficialWritingTextarea('draft')?.value || '', selection,
        references: structuredClone(officialWritingState.references || []) };
}

function pushOfficialWritingUndoSnapshot({ typing = false, target = '' } = {}) {
    if (officialWritingHistoryApplying) return;
    const now = Date.now();
    if (typing && officialWritingHistoryGroup.target === target && now - officialWritingHistoryGroup.at < 800) {
        officialWritingHistoryGroup.at = now;
        return;
    }
    const snapshot = officialWritingTextSnapshot();
    const previous = officialWritingUndoStack[officialWritingUndoStack.length - 1];
    if (!previous || previous.source !== snapshot.source || previous.draft !== snapshot.draft
        || JSON.stringify(previous.references) !== JSON.stringify(snapshot.references)) officialWritingUndoStack.push(snapshot);
    if (officialWritingUndoStack.length > OFFICIAL_WRITING_HISTORY_LIMIT) officialWritingUndoStack.shift();
    while (officialWritingUndoStack.length > 1 && officialWritingDocument.bytes(officialWritingUndoStack) > 4 * 1024 * 1024) officialWritingUndoStack.shift();
    officialWritingRedoStack.length = 0;
    officialWritingHistoryGroup = { target: typing ? target : '', at: now };
    updateOfficialWritingUndoRedoButtons();
}

function updateOfficialWritingUndoRedoButtons() {
    const undo = document.getElementById('official-writing-undo-btn');
    const redo = document.getElementById('official-writing-redo-btn');
    if (undo) undo.disabled = !officialWritingUndoStack.length;
    if (redo) redo.disabled = !officialWritingRedoStack.length;
}

function applyOfficialWritingHistory(direction) {
    const from = direction === 'redo' ? officialWritingRedoStack : officialWritingUndoStack;
    const to = direction === 'redo' ? officialWritingUndoStack : officialWritingRedoStack;
    if (!from.length) return;
    const current = officialWritingTextSnapshot();
    const snapshot = from.pop();
    to.push(current);
    officialWritingHistoryApplying = true;
    try {
        setOfficialWritingTextareaValue('source', snapshot.source);
        setOfficialWritingTextareaValue('draft', snapshot.draft);
        officialWritingState.references = structuredClone(snapshot.references || []);
        syncOfficialWritingStateFromInputs();
        renderOfficialWritingWorkspace();
        if (snapshot.selection) setTextareaSelection(getOfficialWritingTextarea(snapshot.selection.target), snapshot.selection.start, snapshot.selection.end);
    } finally {
        officialWritingHistoryApplying = false;
        officialWritingHistoryGroup = { target: '', at: 0 };
        updateOfficialWritingUndoRedoButtons();
    }
}

function recordOfficialWritingAutoSave({ force = false, state = officialWritingState } = {}) {
    const draft = String(state.draft || '');
    const source = String(state.source || '');
    if (!force && (!draft.trim() || (state.clearedHistoryDigest && state.clearedHistoryDigest === officialWritingDocument.digest(JSON.stringify([draft, source]))))) return true;
    const last = state.autoSaves?.[0];
    const references = officialWritingDocument.referenceSnapshot(state);
    if (last?.draft === draft && resolveOfficialWritingVersionSource(last, state) === source
        && JSON.stringify(last.references) === JSON.stringify(references)) return true;
    if (!force && last && Date.now() - Date.parse(last.createdAt) < 30000) return;
    const entry = { id: `autosave-${Date.now()}-${Math.random().toString(16).slice(2)}`, name: `${getOfficialWritingDocType()}自动草稿`,
        draft, source, references, createdAt: new Date().toISOString() };
    const compact = officialWritingDocument.normalize({ ...state, autoSaves: [entry, ...(state.autoSaves || [])] });
    if (force && !compact.autoSaves.some(version => version.id === entry.id)) return false;
    delete state.clearedHistoryDigest;
    state.autoSaves = compact.autoSaves;
    state.versions = compact.versions;
    state.materialVersions = compact.materialVersions;
    return true;
}

function resolveOfficialWritingVersionSource(version, state = officialWritingState) {
    return typeof version?.source === 'string' ? version.source : state.materialVersions?.[version?.sourceRef] || '';
}

async function clearOfficialWritingHistory() {
    const doc = getActiveOfficialWritingDoc();
    if (!doc || !await window.Pivot.legacy.showConfirm?.('清理历史版本', '保留当前正文和材料，清理全部手动版本与自动草稿？')) return;
    if (doc !== getActiveOfficialWritingDoc() || !isOfficialWritingEditorBound()) return;
    const cleared = { ...doc.state, versions: [], autoSaves: [], materialVersions: {},
        clearedHistoryDigest: officialWritingDocument.digest(JSON.stringify([doc.state.draft, doc.state.source])) };
    const saved = await scheduleOfficialWritingDocumentSave(doc, { immediate: true, saveReason: 'clear_history', restoredState: cleared });
    if (doc !== getActiveOfficialWritingDoc()) return;
    if (!saved) return showToast('清理未确认，历史记录已保留，请核对后重试', 'warning');
    officialWritingState = doc.state;
    invalidateOfficialWritingComparison();
    renderOfficialWritingWorkspace();
    showToast('历史版本已清理，当前正文与材料已保留');
}
