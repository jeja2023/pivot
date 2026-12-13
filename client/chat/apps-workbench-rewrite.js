// ===== 流式改写 + 逐句对比接受 =====

// 把文本切成句子（按中文句末标点与换行），保留分隔符，便于重组。
function splitOfficialWritingSentences(text) {
    const result = [];
    const parts = String(text || '').split(/(?<=[。！？!?；;\n])/);
    parts.forEach(part => {
        if (part) result.push(part);
    });
    return result.length ? result : (String(text || '').trim() ? [String(text).trim()] : []);
}

// 用相同句子作为锚点。两侧句数相同的改写逐句配对，合并或拆分句子时保留整段上下文。
function buildOfficialWritingSentenceDiff(originalText, rewrittenText) {
    const a = splitOfficialWritingSentences(originalText);
    const b = splitOfficialWritingSentences(rewrittenText);
    const n = a.length;
    const m = b.length;
    if (n * m > 40000) return [{ type: originalText === rewrittenText ? 'same' : 'changed', original: originalText, rewritten: rewrittenText }];
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const rows = [];
    let i = 0;
    let j = 0;
    let startA = 0, startB = 0;
    function flushChange() {
        if (i === startA && j === startB) return;
        if (i - startA === j - startB) {
            for (let offset = 0; offset < i - startA; offset++) {
                rows.push({ type: 'changed', original: a[startA + offset], rewritten: b[startB + offset] });
            }
        } else {
            rows.push({ type: 'changed', original: a.slice(startA, i).join(''), rewritten: b.slice(startB, j).join('') });
        }
    }
    while (i < n || j < m) {
        if (i < n && j < m && a[i] === b[j]) {
            flushChange();
            rows.push({ type: 'same', original: a[i++], rewritten: b[j++] });
            startA = i;
            startB = j;
        } else if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) {
            i++;
        } else {
            j++;
        }
    }
    flushChange();
    return rows;
}

function renderOfficialWritingSentenceChoices(suggestion) {
    const host = document.getElementById('official-writing-result-diff');
    const apply = document.getElementById('official-writing-result-apply-btn');
    if (!host || !apply) return;
    const rows = buildOfficialWritingSentenceDiff(suggestion.original, suggestion.replacement);
    const changes = rows.filter(row => row.type !== 'same');
    PivotSafeHtml.setHtml(host, changes.length ? `<h4>选择要采纳的改写</h4><div class="official-writing-diff-rows">${changes.map((row, index) => `
        <label class="official-writing-diff-pair">
            <span class="official-writing-diff-cell">原文<br>${escapeAppsHtml(row.original || '无')}</span>
            <span class="official-writing-diff-cell">改写<br>${escapeAppsHtml(row.rewritten || '删除')}</span>
            <span><input type="checkbox" data-official-writing-sentence-change="${index}"> 采纳第 ${index + 1} 处</span>
        </label>`).join('')}</div>` : '<p>选区内容没有变化。</p>');
    apply.disabled = true;
    host.onchange = () => { apply.disabled = !host.querySelector('[data-official-writing-sentence-change]:checked'); };
}

function getOfficialWritingSelectedRewrite(suggestion) {
    const choices = [...document.querySelectorAll('#official-writing-result-diff [data-official-writing-sentence-change]')];
    if (!choices.some(choice => choice.checked)) return null;
    let index = 0;
    return buildOfficialWritingSentenceDiff(suggestion.original, suggestion.replacement)
        .map(row => row.type !== 'same' && choices[index++]?.checked ? row.rewritten : row.original).join('');
}

function jumpOfficialWritingRange(target, start, end = start) {
    applyOfficialWritingViewMode(target === 'source' ? 'compare' : officialWritingUiState.viewMode);
    const textarea = getOfficialWritingTextarea(target);
    setTextareaSelection(textarea, start, end);
}

function hasOfficialWritingDirtyState() {
    return Boolean(
        String(officialWritingState.source || '').trim() ||
        String(officialWritingState.draft || '').trim() ||
        (officialWritingState.comments || []).length ||
        (officialWritingState.versions || []).length ||
        (officialWritingState.suggestions || []).length ||
        (officialWritingState.autoSaves || []).length
    );
}

function syncOfficialWritingSourceToDraft() {
    pushOfficialWritingUndoSnapshot();
    const source = document.getElementById('official-writing-source')?.value || '';
    setOfficialWritingTextareaValue('draft', source);
    syncOfficialWritingStateFromInputs();
    renderOfficialWritingWorkspace();
}

function resetOfficialWritingForm() {
    if (hasOfficialWritingDirtyState() && !window.confirm('确认清空当前公文工作区？这会移除原文、正文、批注、版本、建议和自动草稿。')) {
        return;
    }
    const ids = [
        'official-writing-requirements',
        'official-writing-comment-anchor',
        'official-writing-comment-text',
        'official-writing-version-name'
    ];
    setOfficialWritingTextareaValue('source', '');
    setOfficialWritingTextareaValue('draft', '');
    ids.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    const type = document.getElementById('official-writing-type');
    const standard = document.getElementById('official-writing-standard');
    const materialSource = document.getElementById('official-writing-material-source');
    if (type) type.value = '通知';
    if (standard) standard.value = '通用公文规范';
    if (materialSource) materialSource.value = '粘贴材料';
    officialWritingState = createOfficialWritingState();
    officialWritingUiState.lastSelection = null;
    officialWritingUndoStack.length = 0;
    officialWritingRedoStack.length = 0;
    updateOfficialWritingUndoRedoButtons();
    saveOfficialWritingState();
    setOfficialWritingMaterialTab('materials');
    hydrateOfficialWritingMetaForm();
    applyOfficialWritingViewMode('document');
    closeOfficialWritingDrawer();
    renderOfficialWritingWorkspace();
    renderOfficialWritingDocList();
}

function runOfficialWritingMode(mode) {
    const nextMode = normalizeOfficialWritingMode(mode);
    officialWritingState.mode = nextMode;
    syncOfficialWritingStateFromInputs();
    if (nextMode === 'review') {
        // 审校统一从“基础校对 + AI 审校建议”流程进入，避免重复入口。
        renderOfficialWritingWorkspace();
        openOfficialWritingDrawer('suggestions');
        const risks = getOfficialWritingComplianceRisks();
        if (risks.length) showToast(`本地规范检查发现 ${risks.length} 项风险，AI 审校进行中…`);
        void runOfficialWritingReview();
        return;
    }
    generateOfficialWritingSuggestion(nextMode);
}

function handleOfficialWritingReviewSuggestions() {
    syncOfficialWritingStateFromInputs();
    officialWritingState.mode = 'review';
    renderOfficialWritingWorkspace();
    openOfficialWritingDrawer('suggestions');
}

