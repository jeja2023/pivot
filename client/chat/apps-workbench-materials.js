// 复用统一文档处理任务；任务编号随公文保存，刷新后可继续查看导入结果。
const officialWritingMaterialTasks = new Map();

function addOfficialWritingMaterial(doc, name, content, provenance = {}) {
    if (!doc?._loaded || doc._owner !== getOfficialWritingOwner() || !officialWritingLibrary.docs.includes(doc) || officialWritingDeletedDocumentIds.has(doc.id)) return;
    const body = String(content || '').trim();
    if (!body) throw new Error('文件未提取到可用文字，请检查扫描件或 OCR 配置');
    const id = provenance.id || `material-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const existing = doc.state.references?.find(ref => ref.id === id);
    if (existing && doc.state.source.includes(body)) return 'exists';
    if (!existing && (doc.state.references || []).length >= 100) throw new Error('本篇材料来源已达上限，请移除不需要的依据后重试');
    const block = `【${provenance.chunkId ? '知识库引用' : '材料'}：${name}】\n${body}`;
    const editorCard = document.getElementById('official-writing-material-editor-card');
    const editor = document.getElementById('official-writing-material-editor');
    const active = isOfficialWritingEditorBound() && doc === getActiveOfficialWritingDoc();
    const editing = active && editorCard && !editorCard.classList.contains('hidden');
    const currentSource = editing ? editor?.value ?? doc.state.source : doc.state.source;
    const next = [currentSource, block].filter(Boolean).join('\n\n');
    const references = [...(doc.state.references || []).filter(ref => ref !== existing),
        { id, source: name, content: body, addedAt: new Date().toISOString(), ...provenance }];
    const candidate = sanitizeOfficialWritingState({ ...doc.state, source: next, references });
    if (officialWritingDocument.bytes(candidate) > officialWritingDocument.MAX_STATE_BYTES) {
        throw new Error('加入材料及来源后公文超过 4 MiB，未更改原稿，请精简材料后重试');
    }
    if (active) pushOfficialWritingUndoSnapshot();
    doc.state.source = next;
    doc.state.references = candidate.references;
    doc.state.versions = candidate.versions;
    doc.state.autoSaves = candidate.autoSaves;
    doc.state.materialVersions = candidate.materialVersions;
    if (active) {
        invalidateOfficialWritingComparison();
        setOfficialWritingTextareaValue('source', next);
        syncOfficialWritingMaterialEditor(next, { force: true });
        renderOfficialWritingWorkspace();
    }
    void scheduleOfficialWritingDocumentSave(doc, { immediate: true });
    return 'added';
}

function officialWritingJobMaterial(data, entry) {
    const pages = data.pages || [];
    const content = pages.map(page => ({ page: page.pageNumber, text: page.effectiveText || page.text || page.rawText || '' }))
        .filter(item => item.text.trim());
    if (!content.length) {
        for (const block of data.blocks || []) if (block.text?.trim()) content.push({ page: block.pageNumber, text: block.text });
    }
    const page = [...new Set(content.map(item => Number(item.page)).filter(number => Number.isSafeInteger(number) && number > 0))].join('、');
    const body = content.map(item => item.text).join('\n\n');
    if (!body.trim()) throw new Error('未提取到可用文字，请核对原文件');
    const included = new Set(content.map(part => part.page));
    const missing = pages.filter(item => !included.has(item.pageNumber)).map(item => item.pageNumber).filter(Boolean);
    const partial = data.job.status === 'partial_success';
    const reviewNote = partial || data.job.status === 'needs_review' || missing.length
        ? [(partial ? '仅部分页面解析成功' : '识别内容需复核'), missing.length ? '无文字页：' + missing.join('、') : '', '请对照原件核对缺页及识别文字'].filter(Boolean).join('。') : '';
    return { body, provenance: { id: 'job-' + entry.id, documentId: 'document-job:' + entry.id, page, reviewNote } };
}

function renderOfficialWritingImportReviews(container, doc) {
    if (!container || !doc) return;
    for (const entry of doc.state.imports || []) {
        if (entry.status !== 'awaiting_review') continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary';
        button.textContent = '复核后加入：' + entry.name;
        button.addEventListener('click', () => { void pollOfficialWritingMaterial(doc, entry, true); });
        container.appendChild(button);
    }
}

async function pollOfficialWritingMaterial(doc, entry, review = false) {
    const key = `${doc.id}:${entry.id}`;
    if (officialWritingMaterialTasks.has(key)) return;
    const owner = getOfficialWritingOwner();
    officialWritingMaterialTasks.set(key, true);
    try {
        for (let attempt = 0; attempt < 160; attempt++) {
            if (owner !== getOfficialWritingOwner() || officialWritingDeletedDocumentIds.has(doc.id)) return;
            const response = await apiFetch(`${API_BASE}/apps/document-processing/jobs/${encodeURIComponent(entry.id)}`);
            const data = await response.json();
            if (owner !== getOfficialWritingOwner() || !officialWritingLibrary.docs.includes(doc)
                || !doc.state.imports?.includes(entry) || officialWritingDeletedDocumentIds.has(doc.id)) return;
            if (!response.ok) throw new Error(data.error || '读取材料解析结果失败');
            const status = data.job?.status;
            if (!review) entry.status = status;
            if (['failed', 'cancelled'].includes(status)) throw new Error(data.job.errorMessage || '材料解析未完成，可在文字识别应用中检查任务');
            if (['succeeded', 'partial_success', 'needs_review'].includes(status)) {
                const { body, provenance } = officialWritingJobMaterial(data, entry);
                if (provenance.reviewNote) {
                    entry.status = 'awaiting_review';
                    entry.error = provenance.reviewNote;
                    if (!review || getActiveOfficialWritingDoc() !== doc || !isOfficialWritingEditorBound()) {
                        showToast(entry.name + '需复核，尚未作为依据。请在材料来源中核对。', 'warning');
                        return;
                    }
                    openOfficialWritingResultPreview('', body, provenance.reviewNote);
                    setText('official-writing-result-title', '复核导入材料');
                    setText('official-writing-result-original-title', entry.name);
                    setText('official-writing-result-text-title', '来源说明');
                    setText('official-writing-result-text', '提取到文字的页码：' + (provenance.page || '未知') + '\n' + provenance.reviewNote);
                    officialWritingMaterialReview = { doc, entry, body, provenance };
                    const apply = document.getElementById('official-writing-result-apply-btn');
                    if (apply) { apply.disabled = false; apply.textContent = '已核对，加入本篇材料'; }
                    return;
                }
                entry.status = 'imported'; entry.error = '';
                try { addOfficialWritingMaterial(doc, entry.name, body, provenance); }
                catch (error) { entry.status = 'failed'; throw error; }
                showToast(`材料“${entry.name}”已加入${doc.title}`, 'info');
                return;
            }
            if (doc.id === officialWritingLibrary.activeId) setText('official-writing-material-import-status', `正在解析 ${entry.name}，进度 ${Number(data.job.progress || 0)}%`);
            await new Promise(resolve => setTimeout(resolve, 750));
        }
        entry.error = '任务仍在处理，重新进入本篇公文可继续查看';
    } catch (error) {
        entry.error = error.message || '导入失败，请重试';
        if (owner === getOfficialWritingOwner() && doc.id === officialWritingLibrary.activeId) showToast(`${entry.name}：${entry.error}`, 'error');
    } finally {
        officialWritingMaterialTasks.delete(key);
        void scheduleOfficialWritingDocumentSave(doc, { immediate: true });
        if (doc === getActiveOfficialWritingDoc() && owner === getOfficialWritingOwner()) {
            setText('official-writing-material-import-status', entry.error || '材料已加入本篇');
            renderOfficialWritingImportReviews(document.getElementById('official-writing-material-import-status'), doc);
            renderOfficialWritingReferences();
        }
    }
}

function resumeOfficialWritingMaterialJobs(doc) {
    for (const entry of doc.state.imports || []) if (!['imported', 'failed', 'cancelled', 'awaiting_review'].includes(entry.status)) void pollOfficialWritingMaterial(doc, entry);
}

async function importOfficialWritingMaterialFiles(fileList) {
    const files = Array.from(fileList || []).slice(0, 10);
    const doc = getActiveOfficialWritingDoc(), owner = getOfficialWritingOwner();
    if (!doc?._loaded) return;
    syncOfficialWritingStateFromInputs();
    for (const file of files) {
        if (owner !== getOfficialWritingOwner()) return;
        try {
            if (file.size > 10 * 1024 * 1024) throw new Error('单个文件不得超过 10 MiB');
            if (/\.(txt|md|csv|json)$/i.test(file.name)) {
                const buffer = await file.arrayBuffer();
                let text;
                try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
                catch (_) { text = new TextDecoder('gb18030', { fatal: true }).decode(buffer); }
                if (text.includes('\u0000')) throw new Error('文本包含二进制内容，请选择正确的文件类型');
                addOfficialWritingMaterial(doc, file.name, text);
            } else if (/\.(docx?|pdf|png|jpe?g)$/i.test(file.name)) {
                const form = new FormData(); form.append('file', file); form.append('jobType', 'auto');
                form.append('sourceModule', 'official_writing'); form.append('sourceRef', doc.id);
                const response = await apiFetch(`${API_BASE}/apps/document-processing/jobs`, { method: 'POST', body: form });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || '材料上传失败');
                if (owner !== getOfficialWritingOwner()) return;
                const entry = { id: String(data.job.id), name: file.name, status: data.job.status || 'queued', error: '' };
                const imports = [entry, ...(doc.state.imports || [])].slice(0, 20);
                if (officialWritingDocument.bytes(sanitizeOfficialWritingState({ ...doc.state, imports })) > officialWritingDocument.MAX_STATE_BYTES) {
                    throw new Error('公文容量不足，无法保存材料任务，请精简后重新上传');
                }
                doc.state.imports = imports;
                void scheduleOfficialWritingDocumentSave(doc, { immediate: true });
                void pollOfficialWritingMaterial(doc, entry);
            } else throw new Error('支持 TXT、Markdown、CSV、JSON、Word、PDF 和图片');
        } catch (error) { if (owner === getOfficialWritingOwner()) showToast(`${file.name}：${error.message || '读取失败'}`, 'error'); }
    }
}

let officialWritingMaterialReview = null;
function confirmOfficialWritingMaterial() {
    const { doc, entry, body, provenance } = officialWritingMaterialReview;
    if (getActiveOfficialWritingDoc() !== doc || !isOfficialWritingEditorBound() || !doc.state.imports?.includes(entry)) return closeOfficialWritingResultPreview();
    try {
        entry.status = 'imported'; entry.error = '';
        addOfficialWritingMaterial(doc, entry.name, body, { ...provenance, reviewConfirmed: true });
        void scheduleOfficialWritingDocumentSave(doc, { immediate: true });
        setText('official-writing-material-import-status', '已核对并加入本篇');
        closeOfficialWritingResultPreview();
        renderOfficialWritingReferences();
    } catch (error) {
        entry.status = 'awaiting_review';
        entry.error = provenance.reviewNote;
        showToast(error.message, 'error');
    }
}

let officialWritingReferenceChecks = new Map();
async function checkOfficialWritingReferenceSources({ previewId = '' } = {}) {
    const doc = getActiveOfficialWritingDoc();
    if (!doc?.state.references?.length) return;
    try {
        const snapshot = JSON.stringify(doc.state.references);
        if (!await scheduleOfficialWritingDocumentSave(doc, { immediate: true })) throw new Error('请先完成公文保存再核对来源');
        if (doc !== getActiveOfficialWritingDoc() || !isOfficialWritingEditorBound()) return;
        const response = await apiFetch(`${OFFICIAL_WRITING_DOCUMENTS_API}/${encodeURIComponent(doc.id)}/references/check`, { method: 'POST' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '来源检查失败');
        if (doc !== getActiveOfficialWritingDoc() || doc._owner !== getOfficialWritingOwner() || !isOfficialWritingEditorBound()
            || snapshot !== JSON.stringify(doc.state.references)) return;
        officialWritingReferenceChecks = new Map((data.checks || []).map(item => [item.id, item]));
        for (const ref of doc.state.references) {
            ref.sourceStatus = officialWritingReferenceChecks.get(ref.id)?.status || 'unknown';
            ref.checkedAt = new Date().toISOString();
        }
        saveOfficialWritingState(); renderOfficialWritingReferences();
        if (previewId) {
            const ref = doc.state.references.find(item => item.id === previewId), check = officialWritingReferenceChecks.get(previewId);
            if (ref) { openOfficialWritingResultPreview('', ref.content, check?.message || '本篇材料快照'); setText('official-writing-result-text', check?.currentContent || ref.content); }
        } else showToast(data.checks.some(item => ['changed', 'unavailable'].includes(item.status)) ? '有来源已变化或不可访问，请核对后再使用' : '材料来源检查完成', 'info');
    } catch (error) { showToast(error.message || '来源检查失败，可重试', 'error'); }
}

function removeOfficialWritingReference(id) {
    const ref = officialWritingState.references.find(item => item.id === id);
    if (!ref) return;
    const source = officialWritingState.source;
    const start = source.indexOf(ref.content);
    if (start >= 0 && source.indexOf(ref.content, start + 1) >= 0) return showToast('材料存在多处相同文字，请在本篇材料中核对后删除', 'warning');
    pushOfficialWritingUndoSnapshot();
    let next = source;
    for (const prefix of [`【知识库引用：${ref.source}】\n`, `【材料：${ref.source}】\n`]) next = next.replace(prefix + ref.content, '');
    if (next === source && start >= 0) next = source.slice(0, start) + source.slice(start + ref.content.length);
    officialWritingState.references = officialWritingState.references.filter(item => item.id !== id);
    setOfficialWritingTextareaValue('source', next.trim());
    syncOfficialWritingStateFromInputs(); renderOfficialWritingWorkspace();
}
