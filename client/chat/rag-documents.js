// RAG 文档列表与操作 RAG document list and actions
// RAG 文档功能从 rag.js 拆分而来。
/* eslint-disable no-undef */
let ragCollections = [];
let ragTags = [];
let ragDocsCache = [];
const ragSelectedDocs = new Map();
const RAG_BATCH_DELETE_CHUNK_SIZE = 100;
const RAG_BATCH_REINDEX_LIMIT = 100;
const ragTagsByCollection = new Map();
const ragTagCacheTimes = new Map();
const ragTagRequestSequences = new Map();
const RAG_TAG_CACHE_TTL_MS = 60_000;
const ragActionLocks = new Set();
const knowledgeModalFocus = new Map();
const ragControlLoadErrors = new Set();
let ragCollectionLoadSequence = 0;
let ragTagCacheGeneration = 0;
let ragMetaModalSequence = 0;
let ragCacheUserId = null;
function setKnowledgeWorkbenchState(state = '', message = '', { retry = false } = {}) {
    const el = document.getElementById('rag-workbench-state');
    if (el) {
        el.dataset.state = state || '';
        PivotSafeHtml.setHtml(el, '');
        if (message) {
            const copy = document.createElement('span');
            copy.textContent = message;
            el.appendChild(copy);
            if (retry) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn-secondary';
                button.textContent = '重试';
                button.addEventListener('click', () => window.Pivot.legacy.loadKnowledgeDocs?.(ragDocsPage));
                el.appendChild(button);
            }
        }
        el.hidden = !message;
    }
    if (message && state === 'error') {
        showToast(message, 'error');
    }
}
function normalizeSelectedRagDocId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function toSelectedRagDocMeta(doc, fallbackId = null) {
    const id = normalizeSelectedRagDocId(doc?.id ?? fallbackId);
    if (!id) return null;
    const ownerId = Number.parseInt(doc?.user_id, 10);
    return {
        id,
        user_id: Number.isSafeInteger(ownerId) && ownerId > 0 ? ownerId : null,
        name: String(doc?.name || ''),
        uploader: doc?.uploader && typeof doc.uploader === 'object' ? doc.uploader : null,
        can_delete: typeof doc?.can_delete === 'boolean' ? doc.can_delete : true
    };
}

function getSelectedRagDocIds() {
    // 兼容直接修改复选框 DOM 状态而未触发 change 事件的调用方。
    document.querySelectorAll('.rag-doc-check:checked').forEach(input => {
        const id = normalizeSelectedRagDocId(input.value);
        if (!id || ragSelectedDocs.has(id)) return;
        const meta = toSelectedRagDocMeta(getCachedKnowledgeDoc(id), id);
        if (meta) ragSelectedDocs.set(id, meta);
    });
    return [...ragSelectedDocs.keys()];
}

function getSelectedRagDocMeta(id) {
    const docId = normalizeSelectedRagDocId(id);
    if (!docId) return null;
    return ragSelectedDocs.get(docId) || getCachedKnowledgeDoc(docId) || null;
}

function setRagDocSelection(id, selected, meta = null) {
    const docId = normalizeSelectedRagDocId(id);
    if (!docId) return;
    if (selected) {
        const normalized = toSelectedRagDocMeta(meta || getCachedKnowledgeDoc(docId), docId);
        if (normalized) ragSelectedDocs.set(docId, normalized);
    } else {
        ragSelectedDocs.delete(docId);
    }
    const checkbox = document.querySelector(`.rag-doc-check[value="${docId}"]`);
    if (checkbox) checkbox.checked = Boolean(selected);
    syncRagSelectAllState();
}

function toggleCurrentPageRagDocSelection(selected) {
    const checks = [...document.querySelectorAll('.rag-doc-check')];
    checks.forEach(input => {
        const docId = normalizeSelectedRagDocId(input.value);
        input.checked = Boolean(selected);
        if (!docId) return;
        if (selected) {
            const normalized = toSelectedRagDocMeta(getCachedKnowledgeDoc(docId), docId);
            if (normalized) ragSelectedDocs.set(docId, normalized);
        } else {
            ragSelectedDocs.delete(docId);
        }
    });
    syncRagSelectAllState();
}

function clearRagDocSelection(ids = null) {
    if (ids) ids.forEach(id => ragSelectedDocs.delete(id));
    else ragSelectedDocs.clear();
    document.querySelectorAll('.rag-doc-check:checked').forEach(input => {
        if (!ids || ids.has(Number(input.value))) input.checked = false;
    });
    syncRagSelectAllState();
}

function syncRagSelectAllState() {
    const selectAll = document.getElementById('rag-select-all');
    const checks = [...document.querySelectorAll('.rag-doc-check')];
    const pageCheckedCount = checks.filter(input => input.checked).length;
    const totalSelectedCount = getSelectedRagDocIds().length;
    const chatButton = document.getElementById('rag-docs-chat-btn');
    if (chatButton) {
        chatButton.disabled = !Object.keys(window.Pivot.legacy.getRagScopeSelection('docs')).length;
        chatButton.textContent = totalSelectedCount ? `带着已选 ${totalSelectedCount} 份资料去聊天` : '带着资料去聊天';
        chatButton.title = chatButton.disabled ? '请先勾选文档，或选择专题库或标签' : '';
    }
    const summaryEl = document.getElementById('rag-selection-summary');
    if (summaryEl) {
        summaryEl.textContent = totalSelectedCount > 0 ? `已选 ${totalSelectedCount} 份` : '';
        summaryEl.classList.toggle('hidden', totalSelectedCount === 0);
    }
    const clearBtn = document.getElementById('rag-clear-selection-btn');
    if (clearBtn) {
        clearBtn.classList.toggle('hidden', totalSelectedCount === 0);
    }
    const actions = document.querySelector('.knowledge-selection-actions');
    if (actions) {
        const deleting = ragActionLocks.has('batch-delete');
        const rebuilding = ragActionLocks.has('batch-reindex');
        actions.classList.toggle('hidden', !totalSelectedCount && !deleting && !rebuilding);
        const remove = document.getElementById('rag-batch-delete-btn');
        const rebuild = document.getElementById('rag-batch-reindex-btn');
        remove.disabled = rebuild.disabled = !totalSelectedCount || deleting || rebuilding;
        remove.textContent = deleting ? '正在删除…' : '批量删除';
        rebuild.textContent = rebuilding ? '提交中…' : '批量重建';
        remove.title = `删除已选的 ${totalSelectedCount} 份文档`;
        rebuild.title = `重建已选的 ${totalSelectedCount} 份文档，单次最多 ${RAG_BATCH_REINDEX_LIMIT} 份`;
    }
    window.Pivot.getModule?.('knowledge.retrievalSummary')?.syncReindexModalActions?.();
    if (!selectAll) return;
    selectAll.checked = checks.length > 0 && pageCheckedCount === checks.length;
    selectAll.indeterminate = pageCheckedCount > 0 && pageCheckedCount < checks.length;
}
function setKnowledgeModalVisibility(modalOrId, open, { focusSelector = '' } = {}) {
    const modal = typeof modalOrId === 'string' ? document.getElementById(modalOrId) : modalOrId;
    if (!modal) return;
    if (open) {
        if (!knowledgeModalFocus.has(modal)) knowledgeModalFocus.set(modal, document.activeElement === document.body ? null : document.activeElement);
        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
        window.requestAnimationFrame?.(() => {
            if (modal.classList.contains('hidden')) return;
            const target = modal.querySelector(focusSelector || '[autofocus], [role="dialog"] button, [role="dialog"] input, [role="dialog"] select, [role="dialog"] textarea');
            target?.focus?.();
        });
        return;
    }
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    const previous = knowledgeModalFocus.get(modal);
    knowledgeModalFocus.delete(modal);
    if (previous?.isConnected) previous.focus?.();
};

window.Pivot?.exposeModule?.('rag.documents', {
    setKnowledgeModalVisibility,
    syncRagSelectAllState,
    setRagDocSelection,
    toggleCurrentPageRagDocSelection,
    clearRagDocSelection,
    getSelectedRagDocIds,
    getRagCollections: () => ragCollections,
    normalizeRagCollectionId
}, [
    { globalName: 'setKnowledgeModalVisibility', exportName: 'setKnowledgeModalVisibility' },
    { globalName: 'syncRagSelectAllState', exportName: 'syncRagSelectAllState' }
]);

if (!document.documentElement.dataset.knowledgeModalEscapeBound) {
    document.documentElement.dataset.knowledgeModalEscapeBound = '1';
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        const focusedModal = event.target.closest?.('.modal-overlay:not(.hidden)');
        if (focusedModal && !focusedModal.hasAttribute('data-knowledge-modal')) return;
        const openModals = [...knowledgeModalFocus.keys()].filter(modal => modal.hasAttribute('data-knowledge-modal') && !modal.classList.contains('hidden'));
        const modal = openModals.at(-1) || focusedModal;
        const closeButton = modal?.querySelector('[data-knowledge-modal-close]');
        if (!closeButton) return;
        event.preventDefault();
        closeButton.click();
    });
}

async function fetchKnowledgeJson(url, options = {}) { const response = await apiFetch(url, options), data = await response.json().catch(() => null);
    const errorPayload = data?.error, hasErrorPayload = typeof errorPayload === 'string' ? errorPayload.trim().length > 0 : Boolean(errorPayload && typeof errorPayload === 'object');
    if (!response.ok || hasErrorPayload) {
        const message = errorPayload && typeof errorPayload === 'object' ? (errorPayload.message || errorPayload.error) : errorPayload;
        throw new Error(message || `请求失败（HTTP ${response.status}）`);
    }
    return data;
}

function normalizeRagCollectionId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? String(id) : '';
}

function normalizeRagTag(value) {
    return String(value || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 40);
}

function parseRagTags(value) {
    const values = Array.isArray(value) ? value : String(value || '').split(/[,，;；\s\n]+/);
    return [...new Set(values.map(normalizeRagTag).filter(Boolean))].slice(0, 20);
}

function hasRagAuthContext() {
    return typeof currentUser !== 'undefined' && Boolean(currentUser);
}

function handleRagUnauthorizedResponse(res) {
    if (res?.status !== 401) return false;
    if (typeof handleUnauthorized === 'function') handleUnauthorized();
    return true;
}

function getRagTagCacheKey(collectionId = '') {
    return normalizeRagCollectionId(collectionId);
}

function setRagTagsForCollection(collectionId = '', tags = []) {
    const key = getRagTagCacheKey(collectionId);
    const safeTags = Array.isArray(tags) ? tags : [];
    ragTagsByCollection.set(key, safeTags);
    ragTagCacheTimes.set(key, Date.now());
    if (!key) ragTags = safeTags;
    return safeTags;
}

function getRagTagsForCollection(collectionId = '') {
    const key = getRagTagCacheKey(collectionId);
    if (ragTagsByCollection.has(key)) return ragTagsByCollection.get(key);
    return key ? [] : ragTags;
}

function invalidateRagTagCache() {
    ragTagCacheGeneration++;
    ragTags = [];
    ragTagsByCollection.clear();
    ragTagCacheTimes.clear();
}

const stopRagRefresh = () => window.Pivot.moduleApi?.('knowledge.filters')?.stopRefresh?.();

function syncRagCacheUser() {
    const userId = String(currentUser?.id ?? '');
    if (userId === ragCacheUserId) return;
    ragCacheUserId = userId;
    ragCollectionLoadSequence++;
    ragDocsLoadSequence++;
    ragDocsBgSequence++;
    if (typeof ragDocsPage !== 'undefined') ragDocsPage = 1;
    if (typeof ragDocsPageSize !== 'undefined') ragDocsPageSize = 15;
    ragCollections = [];
    ragDocsCache = [];
    ragSelectedDocs.clear();
    ragControlLoadErrors.clear();
    stopRagRefresh();
    knowledgeUploadController?.abort();
    knowledgeUploadController = null;
    knowledgeUploading = false;
    knowledgeUploadQueue = [];
    renderKnowledgeUploadQueue();
    document.getElementById('rag-docs-body')?.replaceChildren();
    invalidateRagTagCache();
    updateRagCollectionControls();
    updateRagTagControls();
    window.Pivot.moduleApi?.('rag.panels')?.clearRagPanelArtifacts?.();
    window.Pivot.getModule?.('knowledge.retrievalSummary')?.resetKnowledgeExtraFilters?.();
    syncRagSelectAllState();
}

function getRagDocTags(doc = {}) {
    return parseRagTags(Array.isArray(doc.tags) ? doc.tags : String(doc.tags || '').split(','));
}

function getSelectedRagTagCheckboxes(containerId) {
    const container = document.getElementById(containerId);
    if (!container) return [];
    return parseRagTags(Array.from(container.querySelectorAll('input[type="checkbox"]:checked'))
        .map(input => input.value));
}

function renderRagTagCheckboxes(selectedTags = [], _collectionId = '') {
    const selected = new Set(parseRagTags(selectedTags));
    const pool = getRagTagsForCollection('');
    const seen = new Set(pool.map(item => normalizeRagTag(item.tag || item)).filter(Boolean));
    const tags = [...pool, ...[...selected].filter(tag => !seen.has(tag)).map(tag => ({ tag, doc_count: 0 }))];
    if (!tags.length) {
        return '<div class="knowledge-tag-picker-empty">暂无标签，请先新建标签</div>';
    }
    return tags.map(item => {
        const tag = normalizeRagTag(item.tag || item);
        if (!tag) return '';
        const count = Number(item.doc_count || 0);
        const label = `${tag}${count > 0 ? ` (${count})` : ''}`;
        return `
            <label class="knowledge-tag-check" title="${window.Pivot.legacy.escapeRagAttr(label)}">
                <input type="checkbox" value="${window.Pivot.legacy.escapeRagAttr(tag)}" ${selected.has(tag) ? 'checked' : ''}>
                <span>${window.Pivot.legacy.escapeRagHtml(label)}</span>
            </label>
        `;
    }).join('');
}

function setRagTagCheckboxes(container, selectedTags = [], collectionId = '') {
    if (!container) return;
    PivotSafeHtml.setHtml(container, renderRagTagCheckboxes(selectedTags, collectionId));
}

function refreshRagTagCheckboxControls() {
    const uploadTags = document.getElementById('knowledge-upload-tags-list');
    if (uploadTags) setRagTagCheckboxes(uploadTags, getSelectedRagTagCheckboxes('knowledge-upload-tags-list'), '');
    const metaTags = document.getElementById('knowledge-doc-meta-tags-list');
    if (metaTags) setRagTagCheckboxes(metaTags, getSelectedRagTagCheckboxes('knowledge-doc-meta-tags-list'), '');
}

function renderRagCollectionCell(doc = {}) {
    const name = String(doc.collection_name || '').trim();
    const label = name || '未归类';
    return `<span class="knowledge-collection-pill ${name ? '' : 'is-muted'}" title="${window.Pivot.legacy.escapeRagAttr(label)}">${window.Pivot.legacy.escapeRagHtml(label)}</span>`;
}

function renderRagTagsCell(doc = {}) {
    const tags = getRagDocTags(doc);
    if (!tags.length) return '';
    return `<div class="knowledge-tag-list">${tags.map(tag => `<span class="knowledge-tag-pill" title="${window.Pivot.legacy.escapeRagAttr(tag)}">${window.Pivot.legacy.escapeRagHtml(tag)}</span>`).join('')}</div>`;
}

function getRagDocOwnerLabel(doc = {}) {
    const uploader = doc.uploader && typeof doc.uploader === 'object' ? doc.uploader : {};
    return String(uploader.displayName || uploader.nickname || uploader.username || '').trim() || `用户 #${Number(doc.user_id) || '-'}`;
}

function isOtherUserRagDoc(doc) {
    const ownerId = Number(doc?.user_id);
    const currentId = Number(currentUser?.id);
    return Number.isSafeInteger(ownerId) && ownerId > 0 && Number.isSafeInteger(currentId) && ownerId !== currentId;
}

function renderRagUploaderCell(doc = {}) {
    const uploader = doc.uploader && typeof doc.uploader === 'object' ? doc.uploader : {};
    const displayName = getRagDocOwnerLabel(doc);
    const username = String(uploader.username || '').trim();
    const title = username && username !== displayName ? `账号：${username}` : displayName;
    return `<span class="knowledge-uploader-name" title="${window.Pivot.legacy.escapeRagAttr(title)}">${window.Pivot.legacy.escapeRagHtml(displayName)}</span>`;
}

function getCachedKnowledgeDoc(id) {
    const docId = Number.parseInt(id, 10);
    if (!Number.isSafeInteger(docId) || docId <= 0) return null;
    return ragDocsCache.find(doc => Number(doc.id) === docId) || null;
}

function getRagCollectionOptionsHtml(selectedId = '', { includeAll = false, allLabel = '全部知识库', unassignedLabel = '未归类' } = {}) {
    const selected = normalizeRagCollectionId(selectedId);
    const options = [`<option value="" ${selected ? '' : 'selected'}>${window.Pivot.legacy.escapeRagHtml(includeAll ? allLabel : unassignedLabel)}</option>`];
    ragCollections.forEach(collection => {
        const id = normalizeRagCollectionId(collection.id);
        if (!id) return;
        const count = Number(collection.doc_count || 0);
        const label = `${collection.name || '专题库'}${count > 0 ? ` (${count})` : ''}`;
        options.push(`<option value="${window.Pivot.legacy.escapeRagAttr(id)}" ${id === selected ? 'selected' : ''}>${window.Pivot.legacy.escapeRagHtml(label)}</option>`);
    });
    return options.join('');
}

function setSelectOptions(select, html, fallback = '') {
    if (!select) return;
    const previous = select.value || fallback || '';
    PivotSafeHtml.setHtml(select, html);
    select.value = Array.from(select.options).some(option => option.value === previous) ? previous : fallback;
}

function getRagTagOptionsHtml(selectedTag = '', { includeAll = true, allLabel = '全部标签', collectionId = '' } = {}) {
    const selected = normalizeRagTag(selectedTag);
    const options = includeAll ? [`<option value="" ${selected ? '' : 'selected'}>${window.Pivot.legacy.escapeRagHtml(allLabel)}</option>`] : [];
    getRagTagsForCollection(collectionId).forEach(item => {
        const tag = normalizeRagTag(item.tag || item);
        if (!tag) return;
        const count = Number(item.doc_count || 0);
        const label = `${tag}${count > 0 ? ` (${count})` : ''}`;
        options.push(`<option value="${window.Pivot.legacy.escapeRagAttr(tag)}" ${tag === selected ? 'selected' : ''}>${window.Pivot.legacy.escapeRagHtml(label)}</option>`);
    });
    return options.join('');
}

function getLinkedRagCollectionId(source = '') {
    const idMap = {
        docs: 'rag-collection-filter',
        debug: 'rag-debug-collection',
        chat: 'chat-rag-collection-scope',
        upload: 'knowledge-upload-collection',
        meta: 'knowledge-doc-meta-collection'
    };
    return normalizeRagCollectionId(document.getElementById(idMap[source])?.value);
}

function updateRagTagSelect(selectId, collectionId = '', allLabel = '全部标签') {
    const select = document.getElementById(selectId);
    if (!select) return;
    setSelectOptions(
        select,
        getRagTagOptionsHtml(select.value, { includeAll: true, allLabel, collectionId })
    );
}

function updateRagCollectionControls() {
    setSelectOptions(
        document.getElementById('rag-collection-filter'),
        getRagCollectionOptionsHtml('', { includeAll: true, allLabel: '全部专题库' })
    );
    setSelectOptions(
        document.getElementById('knowledge-upload-collection'),
        getRagCollectionOptionsHtml('', { includeAll: false, unassignedLabel: '不归类' })
    );
    setSelectOptions(
        document.getElementById('knowledge-doc-meta-collection'),
        getRagCollectionOptionsHtml('', { includeAll: false, unassignedLabel: '不归类' })
    );
    setSelectOptions(
        document.getElementById('rag-debug-collection'),
        getRagCollectionOptionsHtml('', { includeAll: true, allLabel: '全部知识库' })
    );
    setSelectOptions(
        document.getElementById('chat-rag-collection-scope'),
        getRagCollectionOptionsHtml('', { includeAll: true, allLabel: '全部知识库' })
    );
    filterWritableRagCollectionSelects();
}

function filterWritableRagCollectionSelects() {
    const writableIds = new Set(ragCollections.filter(collection => collection.can_edit === true).map(collection => String(collection.id)));
    ['knowledge-upload-collection', 'knowledge-doc-meta-collection'].forEach(selectId => {
        const select = document.getElementById(selectId);
        if (!select) return;
        [...select.options].forEach(option => {
            if (option.value && !writableIds.has(option.value)) option.remove();
        });
    });
}

function updateRagTagControls() {
    updateRagTagSelect('rag-tag-filter', getLinkedRagCollectionId('docs'));
    updateRagTagSelect('rag-debug-tag', getLinkedRagCollectionId('debug'));
    updateRagTagSelect('chat-rag-tag-scope', getLinkedRagCollectionId('chat'));
    refreshRagTagCheckboxControls();
}

window.Pivot.legacy.getRagScopeSelection = function (source = 'chat') {
    const idMap = {
        chat: 'chat-rag-collection-scope',
        debug: 'rag-debug-collection',
        docs: 'rag-collection-filter',
        upload: 'knowledge-upload-collection'
    };
    const value = normalizeRagCollectionId(document.getElementById(idMap[source] || idMap.chat)?.value);
    const tagIdMap = {
        chat: 'chat-rag-tag-scope',
        debug: 'rag-debug-tag',
        docs: 'rag-tag-filter'
    };
    const tag = normalizeRagTag(document.getElementById(tagIdMap[source] || tagIdMap.chat)?.value);
    if (source === 'docs') {
        const checkedDocIds = getSelectedRagDocIds();
        if (checkedDocIds.length > 0) return { docIds: checkedDocIds };
    }
    return {
        ...(value ? { collectionId: Number(value) } : {}),
        ...(tag ? { tagNames: [tag] } : {})
    };
};

window.Pivot.legacy.loadKnowledgeCollections = async function () {
    if (!hasRagAuthContext()) return ragCollections;
    syncRagCacheUser();
    const requestId = ++ragCollectionLoadSequence;
    const userId = ragCacheUserId;
    try {
        const res = await apiFetch(`${API_BASE}/rag/collections`, { headers: authHeaders() });
        const data = await res.json().catch(() => ({}));
        if (handleRagUnauthorizedResponse(res)) return ragCollections;
        if (!res.ok || data.error) throw new Error(data.error || '专题库加载失败');
        if (requestId !== ragCollectionLoadSequence || String(currentUser?.id ?? '') !== userId) return ragCollections;
        ragCollections = Array.isArray(data.data) ? data.data : [];
        ragControlLoadErrors.delete('专题库');
        updateRagCollectionControls();
        filterWritableRagCollectionSelects();
        window.Pivot.legacy.updateChatToolReadiness?.({ silent: true });
        return ragCollections;
    } catch (e) {
        if (requestId !== ragCollectionLoadSequence || String(currentUser?.id ?? '') !== userId) return ragCollections;
        console.error('加载知识库专题失败', e);
        ragControlLoadErrors.add('专题库');
        return ragCollections;
    }
};

function getRagTagCollectionIdsInUse() {
    return [...new Set([
        '',
        getLinkedRagCollectionId('docs'),
        getLinkedRagCollectionId('debug'),
        getLinkedRagCollectionId('chat'),
        getLinkedRagCollectionId('upload'),
        getLinkedRagCollectionId('meta')
    ].map(getRagTagCacheKey))];
}

window.Pivot.legacy.loadKnowledgeTags = async function (collectionId = '', { updateControls = true, force = false } = {}) {
    const key = getRagTagCacheKey(collectionId);
    if (!hasRagAuthContext()) return getRagTagsForCollection(key);
    syncRagCacheUser();
    if (!force && ragTagsByCollection.has(key) && Date.now() - ragTagCacheTimes.get(key) < RAG_TAG_CACHE_TTL_MS) {
        if (updateControls) updateRagTagControls();
        return getRagTagsForCollection(key);
    }
    const requestId = (ragTagRequestSequences.get(key) || 0) + 1;
    ragTagRequestSequences.set(key, requestId);
    const generation = ragTagCacheGeneration;
    const userId = ragCacheUserId;
    const isCurrent = () => requestId === ragTagRequestSequences.get(key) && generation === ragTagCacheGeneration && String(currentUser?.id ?? '') === userId;
    try {
        const query = key ? `?collectionId=${encodeURIComponent(key)}` : '';
        const res = await apiFetch(`${API_BASE}/rag/tags${query}`, { headers: authHeaders() });
        const data = await res.json().catch(() => ({}));
        if (handleRagUnauthorizedResponse(res)) return getRagTagsForCollection(key);
        if (!res.ok || data.error) throw new Error(data.error || '标签加载失败');
        if (!isCurrent()) return getRagTagsForCollection(key);
        setRagTagsForCollection(key, data.data);
        ragControlLoadErrors.delete('标签');
        if (updateControls) updateRagTagControls();
        window.Pivot.legacy.updateChatToolReadiness?.({ silent: true });
        return getRagTagsForCollection(key);
    } catch (e) {
        if (!isCurrent()) return getRagTagsForCollection(key);
        console.error('加载知识库标签失败', e);
        ragControlLoadErrors.add('标签');
        return getRagTagsForCollection(key);
    }
};

window.Pivot.legacy.refreshRagTagControlsForSelectedCollections = async function ({ force = false } = {}) {
    const ids = getRagTagCollectionIdsInUse();
    await Promise.all(ids.map(id => window.Pivot.legacy.loadKnowledgeTags(id, { updateControls: false, force })));
    updateRagTagControls();
    window.Pivot.legacy.updateChatToolReadiness?.({ silent: true });
};

window.Pivot.legacy.handleRagCollectionScopeChange = async function (source = '') {
    if (source === 'docs') {
        updateRagTagSelect('rag-tag-filter', getLinkedRagCollectionId('docs'));
        window.Pivot.legacy.loadKnowledgeDocs(1);
    }
    await window.Pivot.legacy.refreshRagTagControlsForSelectedCollections?.({ force: true });
    if (source === 'chat') {
        window.Pivot.legacy.updateChatToolReadiness?.({ silent: true });
    }
};

window.Pivot.legacy.createKnowledgeCollectionFromPrompt = async function () {
    const name = await window.Pivot.legacy.showInputPrompt?.({
        title: '新建专题库',
        message: '专题库用于把知识库文档按业务、项目或制度范围归类。',
        placeholder: '例如：制度规范',
        requiredMessage: '请输入专题库名称'
    });
    if (!name) return;
    try {
        const res = await apiFetch(`${API_BASE}/rag/collections`, {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ name })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || '专题库创建失败');
        await window.Pivot.legacy.loadKnowledgeCollections?.();
        const collectionId = normalizeRagCollectionId(data.collection?.id);
        const filter = document.getElementById('rag-collection-filter');
        const tagFilter = document.getElementById('rag-tag-filter');
        if (filter && collectionId) filter.value = collectionId;
        if (tagFilter) tagFilter.value = '';
        await window.Pivot.legacy.refreshRagTagControlsForSelectedCollections?.({ force: true });
        showToast('专题库已创建');
        window.Pivot.legacy.loadKnowledgeDocs(1);
    } catch (e) {
        showToast(e.message || '专题库创建失败', 'error');
    }
};

window.Pivot.legacy.createKnowledgeTagFromPrompt = async function () {
    const tag = await window.Pivot.legacy.showInputPrompt?.({
        title: '新建标签',
        message: '标签用于在专题库之外补充细粒度检索范围。',
        placeholder: '例如：合同 / 财务 / 运维',
        requiredMessage: '请输入标签名称'
    });
    if (!tag) return;
    try {
        const res = await apiFetch(`${API_BASE}/rag/tags`, {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ tag })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || '标签创建失败');
        invalidateRagTagCache();
        await window.Pivot.legacy.refreshRagTagControlsForSelectedCollections?.({ force: true });
        const safeTag = normalizeRagTag(data.tag?.tag || tag);
        const filter = document.getElementById('rag-tag-filter');
        if (filter && safeTag && Array.from(filter.options).some(option => option.value === safeTag)) filter.value = safeTag;
        showToast('标签已创建');
        window.Pivot.legacy.loadKnowledgeDocs(1);
    } catch (e) {
        showToast(e.message || '标签创建失败', 'error');
    }
};

async function openKnowledgeWorkbench() {
    await window.Pivot.legacy.ensureWorkspaceScripts?.('knowledge');
    window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('knowledge');
    const panel = document.getElementById('knowledge-workbench-modal');
    if (!panel) return;
    panel.setAttribute('aria-hidden', 'false');
    document.dispatchEvent(new CustomEvent('pivot:knowledge-opened'));
    const summaryPromise = Promise.resolve()
        .then(() => (window.Pivot?.loadScriptOnce || window.Pivot?.legacy?.loadScriptOnce)?.('/chat/knowledge-retrieval-summary.js'))
        .then(() => window.Pivot.getModule?.('knowledge.retrievalSummary')?.loadKnowledgeRetrievalModelSummary())
        .catch(error => {
            console.error('加载检索模型服务失败', error);
            const target = document.getElementById('knowledge-retrieval-model-summary');
            if (target) target.dataset.state = 'error';
            const label = target?.querySelector('span');
            if (label) label.textContent = '检索模型服务：加载失败，请重新打开知识库重试';
        });
    ensureKnowledgeUploadModal();
    panel.querySelectorAll('.admin-only').forEach(el => {
        el.classList.toggle('hidden', !isAdminUser());
    });
    panel.querySelectorAll('.admin-root-only').forEach(el => {
        el.classList.toggle('hidden', !isSuperAdminUser());
    });
    window.Pivot.legacy.bindRagDebugModalEvents?.();
    // 配置脚本、设置接口和文档接口同时开始；文档表无需等待配置资源即可绘制。
    await Promise.allSettled([
        summaryPromise,
        window.Pivot.legacy.loadKnowledgeDocs?.()
    ]);
    const restoreGraphDocId = getKnowledgeGraphRestoreDocId();
    if (restoreGraphDocId !== null && document.body.dataset.activeWorkspace === 'knowledge'
        && !document.querySelector('#rag-graph-modal:not(.hidden)')) {
        await window.Pivot.legacy.openKnowledgeGraph?.(restoreGraphDocId || null);
    }
};

function cleanupKnowledgeWorkbenchState() {
    ragDocsLoadSequence += 1;
    ragDocsBgSequence += 1;
    ragStatsLoadSequence += 1;
    clearRagDocSelection();
    window.Pivot.moduleApi('ui.dialogs')?.cancelPendingDialogs?.();
    stopRagRefresh();
    knowledgeUploadController?.abort();
    knowledgeUploadController = null;
    knowledgeUploading = false;
    knowledgeUploadQueue = [];
    renderKnowledgeUploadQueue();
    if (typeof closeKnowledgeGraphModal === 'function') closeKnowledgeGraphModal();
    ['rag-detail-modal', 'rag-audit-modal', 'rag-debug-modal', 'knowledge-doc-meta-modal', 'knowledge-upload-modal']
        .forEach(id => setKnowledgeModalVisibility(document.getElementById(id), false));
    window.Pivot.moduleApi?.('rag.panels')?.clearRagPanelArtifacts?.();
    window.Pivot.moduleApi('knowledge.product')?.closeKnowledgeProduct?.();
    window.Pivot.moduleApi('knowledge.wiki')?.close?.();
    window.Pivot.moduleApi('knowledge.retrievalSummary')?.closeReindexProgress?.();
}

window.Pivot?.exposeModule?.('rag.documents', { onWorkspaceClose: cleanupKnowledgeWorkbenchState });
window.Pivot.exposeModule('workspaces.implementations', { openKnowledgeWorkbench });

function ensureKnowledgeUploadModal() {
    let modal = document.getElementById('knowledge-upload-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'knowledge-upload-modal';
        modal.className = 'modal-overlay hidden rag-detail-modal-overlay knowledge-upload-modal-overlay';
        modal.dataset.knowledgeModal = '1';
        modal.setAttribute('aria-hidden', 'true');
        PivotSafeHtml.setHtml(modal, `
            <div class="modal rag-detail-modal knowledge-upload-modal" role="dialog" aria-modal="true" aria-labelledby="knowledge-upload-title" aria-describedby="knowledge-upload-instructions">
                <div class="rag-detail-header">
                    <div>
                        <h3 id="knowledge-upload-title">上传文档</h3>
                        <p id="knowledge-upload-instructions" class="modal-instructions">选择或拖拽文件到下方区域，确认无误后点击「开始上传」。上传后系统会自动索引文档内容。</p>
                    </div>
                    <button type="button" id="knowledge-upload-close-btn" class="btn-danger-outline" data-knowledge-modal-close aria-label="关闭上传文档弹窗">关闭</button>
                </div>
                <div class="knowledge-upload-meta">
                    <div class="knowledge-upload-field">
                        <label class="knowledge-upload-field-label" for="knowledge-upload-collection">专题库</label>
                        <select id="knowledge-upload-collection" class="form-input knowledge-upload-collection" title="上传到专题库">
                            <option value="">不归类</option>
                        </select>
                    </div>
                    <div class="knowledge-upload-field">
                        <span class="knowledge-upload-field-label">标签</span>
                        <div id="knowledge-upload-tags-list" class="knowledge-tag-picker" aria-label="上传标签"></div>
                    </div>
                </div>
                <button id="knowledge-upload-zone" class="knowledge-upload-zone" type="button">
                    <strong>拖拽文件到这里，或点击选择文件（支持多选/批量）</strong>
                    <span id="knowledge-upload-zone-hint">支持 PDF、OFD、Word、Excel、CSV、Markdown、网页文本。单次最多 ${knowledgeMaxBatchFiles} 个，累计不超过 ${knowledgeBatchLimitMb()}MB。</span>
                </button>
                <div id="knowledge-upload-list" class="knowledge-upload-list" hidden></div>
                <div class="knowledge-upload-footer">
                    <span id="knowledge-upload-summary" class="knowledge-upload-summary">未选择文件</span>
                    <div class="knowledge-upload-actions">
                        <button type="button" id="knowledge-upload-clear-btn" class="btn-secondary" disabled>清空</button>
                        <button type="button" id="knowledge-upload-submit-btn" class="btn-primary" disabled>开始上传</button>
                    </div>
                </div>
            </div>
        `);
        document.body.appendChild(modal);
        modal.addEventListener('click', (event) => {
            if (event.target === modal || event.target.closest('#knowledge-upload-close-btn')) {
                window.Pivot.legacy.closeKnowledgeUploadModal?.();
            }
        });
    }
    bindKnowledgeUploadZone(modal);
    updateRagCollectionControls();
    updateRagTagControls();
    return modal;
}

window.Pivot.legacy.openKnowledgeUploadModal = async function () {
    const modal = ensureKnowledgeUploadModal();
    await window.Pivot.legacy.loadKnowledgeTags?.('', { updateControls: false });
    updateRagTagControls();
    renderKnowledgeUploadQueue();
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#knowledge-upload-zone' });
};

window.Pivot.legacy.closeKnowledgeUploadModal = function () {
    if (knowledgeUploading) {
        showToast('文档正在上传，请等待当前任务完成后再关闭', 'info');
        return;
    }
    const modal = document.getElementById('knowledge-upload-modal');
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, false);
    // 关闭即清空待上传队列，避免下次打开残留。
    knowledgeUploadQueue = [];
    renderKnowledgeUploadQueue();
};

function ensureKnowledgeDocMetaModal() {
    let modal = document.getElementById('knowledge-doc-meta-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'knowledge-doc-meta-modal';
        modal.className = 'modal-overlay hidden rag-detail-modal-overlay knowledge-doc-meta-modal-overlay';
        modal.dataset.knowledgeModal = '1';
        modal.setAttribute('aria-hidden', 'true');
        PivotSafeHtml.setHtml(modal, `
            <div class="modal workspace-modal knowledge-doc-meta-modal" role="dialog" aria-modal="true" aria-labelledby="knowledge-doc-meta-title" aria-describedby="knowledge-doc-meta-name">
                <header class="workspace-modal-header">
                    <h3 id="knowledge-doc-meta-title">整理文档</h3>
                </header>
                <div class="workspace-modal-body">
                    <p id="knowledge-doc-meta-name" class="modal-instructions"></p>
                    <input type="hidden" id="knowledge-doc-meta-id">
                    <div class="modal-form-field">
                        <label for="knowledge-doc-meta-collection">专题库</label>
                        <select id="knowledge-doc-meta-collection" class="form-input" title="专题库">
                            <option value="">不归类</option>
                        </select>
                    </div>
                    <div class="modal-form-field">
                        <span id="knowledge-doc-meta-tags-label" class="modal-form-label">标签</span>
                        <div id="knowledge-doc-meta-tags-list" class="knowledge-tag-picker" role="group" aria-labelledby="knowledge-doc-meta-tags-label"></div>
                    </div>
                </div>
                <footer class="workspace-toolbar knowledge-doc-meta-actions">
                    <button type="button" id="knowledge-doc-meta-cancel-btn" class="btn-secondary" data-knowledge-modal-close>取消</button>
                    <button type="button" id="knowledge-doc-meta-save-btn" class="btn-primary">保存</button>
                </footer>
            </div>
        `);
        document.body.appendChild(modal);
        modal.addEventListener('click', (event) => {
            if (event.target === modal || event.target.closest('#knowledge-doc-meta-cancel-btn')) {
                window.Pivot.legacy.closeKnowledgeDocMetaModal?.();
                return;
            }
            if (event.target.closest('#knowledge-doc-meta-save-btn')) {
                window.Pivot.legacy.saveKnowledgeDocMeta?.();
            }
        });
    }
    updateRagCollectionControls();
    updateRagTagControls();
    return modal;
}

window.Pivot.legacy.openKnowledgeDocMetaModal = async function (id) {
    const doc = getCachedKnowledgeDoc(id);
    if (!doc) return showToast('未找到文档，请刷新后重试', 'error');
    const requestSeq = ++ragMetaModalSequence;
    const requestUserId = String(currentUser?.id ?? '');
    const modal = ensureKnowledgeDocMetaModal();
    const idInput = document.getElementById('knowledge-doc-meta-id');
    const nameEl = document.getElementById('knowledge-doc-meta-name');
    const collectionSelect = document.getElementById('knowledge-doc-meta-collection');
    const tagsList = document.getElementById('knowledge-doc-meta-tags-list');
    if (idInput) idInput.value = String(doc.id);
    if (nameEl) nameEl.innerText = doc.name || '';
    if (collectionSelect) {
        PivotSafeHtml.setHtml(collectionSelect, getRagCollectionOptionsHtml(doc.collection_id, { includeAll: false, unassignedLabel: '不归类' }));
        filterWritableRagCollectionSelects();
        collectionSelect.value = normalizeRagCollectionId(doc.collection_id);
    }
    await window.Pivot.legacy.loadKnowledgeTags?.('', { updateControls: false });
    if (requestSeq !== ragMetaModalSequence || String(currentUser?.id ?? '') !== requestUserId) return;
    setRagTagCheckboxes(tagsList, getRagDocTags(doc), '');
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#knowledge-doc-meta-collection' });
};

window.Pivot.legacy.closeKnowledgeDocMetaModal = function () {
    window.Pivot.legacy.setKnowledgeModalVisibility?.(document.getElementById('knowledge-doc-meta-modal'), false);
};

window.Pivot.legacy.saveKnowledgeDocMeta = async function () {
    const docId = normalizeRagCollectionId(document.getElementById('knowledge-doc-meta-id')?.value);
    if (!docId) return showToast('未找到文档，请刷新后重试', 'error');
    const account = String(currentUser?.id ?? '');
    const lockKey = `meta:${docId}`;
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);
    const saveButton = document.getElementById('knowledge-doc-meta-save-btn');
    if (saveButton) saveButton.disabled = true;
    const collectionId = normalizeRagCollectionId(document.getElementById('knowledge-doc-meta-collection')?.value);
    const tags = getSelectedRagTagCheckboxes('knowledge-doc-meta-tags-list');
    let partialUpdated = false;
    try {
        const [collectionRes, tagsRes] = await Promise.all([
            apiFetch(`${API_BASE}/rag/docs/${docId}/collection`, {
                method: 'PUT',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ collectionId: collectionId || null })
            }),
            apiFetch(`${API_BASE}/rag/docs/${docId}/tags`, {
                method: 'PUT',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ tags })
            })
        ]);
        const collectionData = await collectionRes.json().catch(() => ({}));
        const tagsData = await tagsRes.json().catch(() => ({}));
        if (String(currentUser?.id ?? '') !== account) return;
        const collectionOk = collectionRes.ok && !collectionData.error;
        const tagsOk = tagsRes.ok && !tagsData.error;
        partialUpdated = collectionOk || tagsOk;
        if (!collectionOk) throw new Error(collectionData.error || '专题库更新失败');
        if (!tagsOk) throw new Error(tagsData.error || '标签更新失败');
        window.Pivot.legacy.closeKnowledgeDocMetaModal?.();
        invalidateRagTagCache();
        await window.Pivot.legacy.loadKnowledgeCollections?.();
        await window.Pivot.legacy.refreshRagTagControlsForSelectedCollections?.({ force: true });
        showToast('文档整理信息已更新');
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        if (String(currentUser?.id ?? '') === account) {
            if (partialUpdated) { invalidateRagTagCache(); window.Pivot.legacy.loadKnowledgeDocs(); }
            showToast(e.message || '文档整理失败', 'error');
        }
    } finally {
        ragActionLocks.delete(lockKey);
        if (saveButton) saveButton.disabled = false;
    }
};

function bindKnowledgeUploadZone(root = document) {
    const uploadZone = root.querySelector?.('#knowledge-upload-zone') || document.getElementById('knowledge-upload-zone');
    if (!uploadZone || uploadZone.dataset.boundKnowledgeDrop === '1') return;
    uploadZone.dataset.boundKnowledgeDrop = '1';
    uploadZone.addEventListener('click', () => document.getElementById('rag-upload-input')?.click());
    ['dragenter', 'dragover'].forEach(eventName => {
        uploadZone.addEventListener(eventName, event => {
            event.preventDefault();
            uploadZone.classList.add('is-dragging');
        });
    });
    ['dragleave', 'drop'].forEach(eventName => {
        uploadZone.addEventListener(eventName, event => {
            event.preventDefault();
            uploadZone.classList.remove('is-dragging');
        });
    });
    uploadZone.addEventListener('drop', event => {
        const files = event.dataTransfer?.files;
        if (!files || !files.length) return;
        window.Pivot.legacy.addKnowledgeUploadFiles(files); // 仅入队，不自动上传
    });

    const scope = root.querySelector ? root : document;
    const fileInput = document.getElementById('rag-upload-input');
    if (fileInput && fileInput.dataset.boundKnowledgeInput !== '1') {
        fileInput.dataset.boundKnowledgeInput = '1';
        fileInput.addEventListener('change', () => window.Pivot.legacy.addKnowledgeUploadFiles(fileInput.files));
    }
    const submitBtn = scope.querySelector('#knowledge-upload-submit-btn');
    if (submitBtn && submitBtn.dataset.bound !== '1') {
        submitBtn.dataset.bound = '1';
        submitBtn.addEventListener('click', () => window.Pivot.legacy.submitKnowledgeUpload());
    }
    const clearBtn = scope.querySelector('#knowledge-upload-clear-btn');
    if (clearBtn && clearBtn.dataset.bound !== '1') {
        clearBtn.dataset.bound = '1';
        clearBtn.addEventListener('click', () => window.Pivot.legacy.clearKnowledgeUploadQueue());
    }
    const listEl = scope.querySelector('#knowledge-upload-list');
    if (listEl && listEl.dataset.bound !== '1') {
        listEl.dataset.bound = '1';
        listEl.addEventListener('click', event => {
            const removeBtn = event.target.closest?.('.knowledge-upload-item-remove');
            if (removeBtn) window.Pivot.legacy.removeKnowledgeUploadFile(removeBtn.dataset.index);
        });
    }
}

async function selectAllFilteredKnowledgeDocs() {
    const account = String(currentUser?.id ?? '');
    const lockKey = 'select-scope';
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);
    const selectScopeBtn = document.getElementById('rag-select-scope-btn');
    if (selectScopeBtn) selectScopeBtn.disabled = true;
    try {
        const filterString = window.Pivot.getModule?.('knowledge.filters')?.buildQuery?.() || '';
        const res = await apiFetch(`${API_BASE}/rag/docs/selection${filterString ? `?${filterString}` : ''}`, { headers: authHeaders() });
        const data = await res.json().catch(() => ({}));
        if (String(currentUser?.id ?? '') !== account) return;
        if (!res.ok || data.error) throw new Error(data.error || '全选当前筛选文档失败');
        if (data.truncated) {
            showToast(`当前筛选范围共 ${data.total || data.limit} 份文档，超过单次全选上限（${data.limit || 2000} 份），请先缩小筛选范围`, 'warning');
            return;
        }
        const items = Array.isArray(data.data) ? data.data : [];
        if (items.length === 0) {
            showToast('当前筛选范围内没有可选文档', 'warning');
            return;
        }
        ragSelectedDocs.clear();
        items.forEach(item => {
            const meta = toSelectedRagDocMeta(item);
            if (meta) ragSelectedDocs.set(meta.id, meta);
        });
        document.querySelectorAll('.rag-doc-check').forEach(input => {
            input.checked = ragSelectedDocs.has(Number(input.value));
        });
        syncRagSelectAllState();
        const otherCount = Number(data.otherOwnerCount || 0);
        showToast(otherCount > 0
            ? `已选中当前筛选范围内的 ${items.length} 份文档（含 ${otherCount} 份其他用户文档）`
            : `已选中当前筛选范围内的 ${items.length} 份文档`);
    } catch (e) {
        if (String(currentUser?.id ?? '') === account) showToast(e.message || '全选当前筛选文档失败', 'error');
    } finally {
        ragActionLocks.delete(lockKey);
        if (selectScopeBtn) selectScopeBtn.disabled = false;
    }
}
window.Pivot?.exposeModule?.('rag.documents', { selectAllFilteredKnowledgeDocs });

window.Pivot.legacy.batchReindexKnowledgeDocs = async () => {
    const account = window.Pivot.legacy.currentUser?.id;
    const docIds = getSelectedRagDocIds();
    if (docIds.length === 0) return showToast('请选择文档', 'error');
    if (docIds.length > RAG_BATCH_REINDEX_LIMIT) {
        return showToast(`当前已选 ${docIds.length} 份文档，单次最多重建 ${RAG_BATCH_REINDEX_LIMIT} 份，请减少勾选后重试。`, 'warning');
    }
    const lockKey = 'batch-reindex';
    if (ragActionLocks.has(lockKey) || ragActionLocks.has('batch-delete')) return;
    ragActionLocks.add(lockKey);
    syncRagSelectAllState();
    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/batch-reindex`, {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ docIds })
        });
        const data = await res.json().catch(() => ({}));
        if (account !== window.Pivot.legacy.currentUser?.id || document.body.dataset.activeWorkspace !== 'knowledge') return;
        if (!res.ok || data.error) throw new Error(data.error || '批量重建失败');
        const queuedIds = Array.isArray(data.items)
            ? data.items.filter(item => item.status === 'queued').map(item => Number(item.docId))
            : Number(data.scheduled) === docIds.length ? docIds : [];
        clearRagDocSelection(new Set(queuedIds));
        void window.Pivot.getModule?.('knowledge.retrievalSummary')?.loadReindexProgress?.({ knownRun: data.run });
        const skipped = Number(data.skipped || 0);
        showToast(skipped > 0
            ? `已加入 ${data.scheduled || 0} 个重建任务，跳过 ${skipped} 个（含重复处理中或缺少源文件）`
            : `已加入 ${data.scheduled || 0} 个重建任务`);
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        if (account === window.Pivot.legacy.currentUser?.id) showToast(e.message || '批量重建失败', 'error');
    } finally {
        ragActionLocks.delete(lockKey);
        syncRagSelectAllState();
    }
};

window.Pivot.legacy.batchDeleteKnowledgeDocs = async () => {
    const account = String(currentUser?.id ?? '');
    const docIds = getSelectedRagDocIds();
    if (docIds.length === 0) return showToast('请选择文档', 'error');
    const otherOwnerCount = docIds.filter(id => isOtherUserRagDoc(getSelectedRagDocMeta(id))).length;
    const confirmMessage = otherOwnerCount > 0
        ? `确定删除选中的 ${docIds.length} 个知识库文档吗？其中包含 ${otherOwnerCount} 个其他用户上传的文档，删除后相关用户和大模型将不再参考这些文档。`
        : `确定删除选中的 ${docIds.length} 个知识库文档吗？大模型将不再参考这些文档。`;
    const confirmed = await ragConfirm('批量删除知识库文档', confirmMessage);
    if (!confirmed || String(currentUser?.id ?? '') !== account) return;
    const lockKey = 'batch-delete';
    if (ragActionLocks.has(lockKey) || ragActionLocks.has('batch-reindex')) return;
    ragActionLocks.add(lockKey);
    syncRagSelectAllState();
    let totalDeleted = 0;
    let totalSkipped = 0;
    try {
        for (let offset = 0; offset < docIds.length; offset += RAG_BATCH_DELETE_CHUNK_SIZE) {
            const chunk = docIds.slice(offset, offset + RAG_BATCH_DELETE_CHUNK_SIZE);
            const res = await apiFetch(`${API_BASE}/rag/docs/batch-delete`, {
                method: 'POST',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ docIds: chunk })
            });
            const data = await res.json().catch(() => ({}));
            if (String(currentUser?.id ?? '') !== account) return;
            if (!res.ok || data.error) throw new Error(data.error || '批量删除失败');
            totalDeleted += Number(data.deleted || 0);
            totalSkipped += Number(data.skipped || 0);
            clearRagDocSelection(new Set(chunk));
        }
        invalidateRagTagCache();
        syncRagSelectAllState();
        showToast(totalSkipped > 0
            ? `已删除 ${totalDeleted} 个文档，跳过 ${totalSkipped} 个无权限或已删除文档`
            : `已删除 ${totalDeleted} 个文档`);
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        if (totalDeleted > 0) {
            invalidateRagTagCache();
            syncRagSelectAllState();
            window.Pivot.legacy.loadKnowledgeDocs();
        }
        if (String(currentUser?.id ?? '') === account) {
            const prefix = totalDeleted > 0 ? `已删除 ${totalDeleted} 个文档，后续批次失败：` : '';
            showToast(`${prefix}${e.message || '批量删除失败'}`, 'error');
        }
    } finally {
        ragActionLocks.delete(lockKey);
        syncRagSelectAllState();
    }
};

window.Pivot.legacy.toggleKnowledgeDocEnabled = async (id, enabled) => {
    const docId = normalizeRagCollectionId(id);
    if (!docId) return;
    const lockKey = `enabled:${docId}`;
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);
    const toggle = document.querySelector(`.rag-enable-toggle[data-rag-id="${docId}"]`);
    if (toggle) toggle.disabled = true;
    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/${docId}/enabled`, {
            method: 'PUT',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || '启停失败');
        showToast(enabled ? '文档已启用' : '文档已停用');
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        if (toggle) toggle.checked = !enabled;
        showToast(e.message || '启停失败', 'error');
    } finally {
        ragActionLocks.delete(lockKey);
        if (toggle && document.body.contains(toggle)) toggle.disabled = false;
    }
};
function resetRagDebugModal() {
    const input = document.getElementById('rag-debug-query');
    const results = document.getElementById('rag-debug-results');
    if (input) input.value = '';
    if (results) { results.classList.remove('hidden'); PivotSafeHtml.setHtml(results, '<div class="rag-debug-empty">请输入测试问题并点击“开始测试”</div>'); }
}
window.Pivot.legacy.openRagDebugModal = function () {
    const modal = document.getElementById('rag-debug-modal');
    if (!modal) return;
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#rag-debug-query' });
    resetRagDebugModal();
    window.Pivot.legacy.loadKnowledgeDocs?.();
};
window.Pivot.exposeModule('rag.debug', {
    resetRagDebugModal
}, { resetRagDebugModal: 'resetRagDebugModal' });

window.Pivot.legacy.retryFailedKnowledgeDocs = async (options = {}) => {
    await (window.Pivot?.loadScriptOnce || window.Pivot?.legacy?.loadScriptOnce)?.('/chat/knowledge-retrieval-summary.js');
    return window.Pivot.getModule?.('knowledge.retrievalSummary')?.retryFailedKnowledgeDocs?.(options);
};

let knowledgeMaxBatchFiles = 20;
let knowledgeMaxBatchBytes = 500 * 1024 * 1024;
let knowledgeMaxSingleFileBytes = 0;
const KNOWLEDGE_UPLOAD_CONCURRENCY = 3;

function setKnowledgeUploadRuntimeLimits(limits = {}) {
    const files = Number.parseInt(limits?.knowledgeMaxBatchFiles, 10);
    const batchBytes = Number.parseInt(limits?.knowledgeMaxBatchBytes, 10);
    const singleBytes = Number.parseInt(limits?.knowledgeMaxBytes, 10);
    if (Number.isSafeInteger(files) && files > 0) knowledgeMaxBatchFiles = files;
    if (Number.isSafeInteger(batchBytes) && batchBytes > 0) knowledgeMaxBatchBytes = batchBytes;
    if (Number.isSafeInteger(singleBytes) && singleBytes > 0) knowledgeMaxSingleFileBytes = singleBytes;
    const zoneHint = document.getElementById('knowledge-upload-zone-hint');
    if (zoneHint) {
        const singleHint = knowledgeMaxSingleFileBytes > 0 ? `，单文件不超过 ${formatUploadSize(knowledgeMaxSingleFileBytes)}` : '';
        zoneHint.textContent = `支持 PDF、OFD、Word、Excel、CSV、Markdown、网页文本。单次最多 ${knowledgeMaxBatchFiles} 个，累计不超过 ${knowledgeBatchLimitMb()}MB${singleHint}。`;
    }
    if (document.getElementById('knowledge-upload-summary')) renderKnowledgeUploadQueue();
}
window.Pivot?.exposeModule?.('rag.documents', { setKnowledgeUploadRuntimeLimits });
const cachedUploadRuntimeLimits = window.Pivot.getModule?.('chat.ui')?.getUploadRuntimeLimits?.();
if (cachedUploadRuntimeLimits) {
    setKnowledgeUploadRuntimeLimits(cachedUploadRuntimeLimits);
}

async function runWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const runOne = async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await worker(items[index], index);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, runOne));
    return results;
}

let knowledgeUploadQueue = [];
let knowledgeUploading = false;
let knowledgeUploadController = null;

const KNOWLEDGE_UPLOAD_STATUS = {
    pending: { label: '待上传', cls: '' },
    uploading: { label: '上传中', cls: 'is-uploading' },
    success: { label: '已加入索引', cls: 'is-success' },
    error: { label: '失败', cls: 'is-error' }
};

function formatUploadSize(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`;
    if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))}KB`;
    return `${value}B`;
}

function knowledgeBatchLimitMb() {
    return Math.round(knowledgeMaxBatchBytes / 1024 / 1024);
}

// 局部更新单个列表项的徽标与进度条（避免进度事件触发整列表重绘）。
function patchKnowledgeUploadItem(index) {
    const entry = knowledgeUploadQueue[index];
    const itemEl = document.querySelector(`#knowledge-upload-list .knowledge-upload-item[data-upload-index="${index}"]`);
    if (!entry || !itemEl) return;
    const meta = KNOWLEDGE_UPLOAD_STATUS[entry.status] || KNOWLEDGE_UPLOAD_STATUS.pending;
    itemEl.dataset.status = entry.status;
    const badge = itemEl.querySelector('.knowledge-upload-item-badge');
    if (badge) {
        badge.textContent = entry.status === 'uploading' ? `上传中 ${entry.progress || 0}%` : meta.label;
        badge.className = `knowledge-upload-item-badge ${meta.cls}`.trim();
        badge.title = entry.status === 'error' ? (entry.error || '上传失败') : '';
    }
    const bar = itemEl.querySelector('.knowledge-upload-item-bar');
    if (bar) bar.hidden = !(entry.status === 'uploading' || entry.status === 'success');
    const fill = itemEl.querySelector('.knowledge-upload-item-bar-fill');
    if (fill) fill.style.width = `${entry.status === 'success' ? 100 : (entry.progress || 0)}%`;
    const removeBtn = itemEl.querySelector('.knowledge-upload-item-remove');
    if (removeBtn) removeBtn.hidden = entry.status === 'uploading' || entry.status === 'success';
}

// 渲染整个待上传列表、底部摘要与按钮状态（含数量/总量上限提示）。
function renderKnowledgeUploadQueue() {
    const listEl = document.getElementById('knowledge-upload-list');
    const summaryEl = document.getElementById('knowledge-upload-summary');
    const submitBtn = document.getElementById('knowledge-upload-submit-btn');
    const clearBtn = document.getElementById('knowledge-upload-clear-btn');
    const count = knowledgeUploadQueue.length;
    const totalBytes = knowledgeUploadQueue.reduce((sum, entry) => sum + (entry.file.size || 0), 0);
    const overCount = count > knowledgeMaxBatchFiles;
    const overSize = totalBytes > knowledgeMaxBatchBytes;
    const overSingle = knowledgeMaxSingleFileBytes > 0 && knowledgeUploadQueue.some(entry => (entry.file.size || 0) > knowledgeMaxSingleFileBytes);
    const limitMb = knowledgeBatchLimitMb();

    if (listEl) {
        listEl.hidden = count === 0;
        PivotSafeHtml.setHtml(listEl, '');
        // 用 DOM 构建，文件名以 textContent 写入，避免任何转义/注入问题。
        knowledgeUploadQueue.forEach((entry, index) => {
            const meta = KNOWLEDGE_UPLOAD_STATUS[entry.status] || KNOWLEDGE_UPLOAD_STATUS.pending;
            const item = document.createElement('div');
            item.className = 'knowledge-upload-item';
            item.dataset.uploadIndex = String(index);
            item.dataset.status = entry.status;

            const name = document.createElement('span');
            name.className = 'knowledge-upload-item-name';
            name.textContent = entry.file.name;
            name.title = entry.file.name;

            const size = document.createElement('span');
            size.className = 'knowledge-upload-item-size';
            size.textContent = formatUploadSize(entry.file.size);

            const badge = document.createElement('span');
            badge.className = `knowledge-upload-item-badge ${meta.cls}`.trim();
            badge.textContent = entry.status === 'uploading' ? `上传中 ${entry.progress || 0}%` : meta.label;
            if (entry.status === 'error') badge.title = entry.error || '上传失败';

            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'knowledge-upload-item-remove';
            remove.dataset.index = String(index);
            remove.title = '移除';
            remove.setAttribute('aria-label', '移除');
            remove.textContent = '×';
            remove.hidden = entry.status === 'uploading' || entry.status === 'success';

            const bar = document.createElement('div');
            bar.className = 'knowledge-upload-item-bar';
            bar.hidden = !(entry.status === 'uploading' || entry.status === 'success');
            const fill = document.createElement('div');
            fill.className = 'knowledge-upload-item-bar-fill';
            fill.style.width = `${entry.status === 'success' ? 100 : (entry.progress || 0)}%`;
            bar.appendChild(fill);

            item.append(name, size, badge, remove, bar);
            listEl.appendChild(item);
        });
    }

    if (summaryEl) {
        if (!count) {
            summaryEl.textContent = `未选择文件（单次最多 ${knowledgeMaxBatchFiles} 个、累计不超过 ${limitMb}MB${knowledgeMaxSingleFileBytes > 0 ? `，单文件不超过 ${formatUploadSize(knowledgeMaxSingleFileBytes)}` : ''}）`;
        } else {
            let text = `共 ${count} 个文件，约 ${formatUploadSize(totalBytes)}（上限 ${knowledgeMaxBatchFiles} 个 / ${limitMb}MB）`;
            if (overCount) text += '，已超出数量上限';
            else if (overSize) text += '，已超出总量上限';
            else if (overSingle) text += `，有文件超出单文件上限 ${formatUploadSize(knowledgeMaxSingleFileBytes)}`;
            summaryEl.textContent = text;
        }
        summaryEl.classList.toggle('is-over-limit', overCount || overSize || overSingle);
    }

    if (submitBtn) {
        submitBtn.disabled = knowledgeUploading || !count || overCount || overSize || overSingle;
        submitBtn.textContent = knowledgeUploading ? '上传中…' : (count ? `开始上传（${count}）` : '开始上传');
    }
    if (clearBtn) {
        clearBtn.disabled = !count && !knowledgeUploading;
        clearBtn.textContent = knowledgeUploading ? '取消上传' : '清空';
    }
}

// 将文件加入待上传队列（按 名称+大小 去重），不立即上传。
window.Pivot.legacy.addKnowledgeUploadFiles = (fileList = null) => {
    if (knowledgeUploading) { showToast('正在上传，请稍候再添加', 'info'); return; }
    const fileInput = document.getElementById('rag-upload-input');
    const incoming = Array.from(fileList && fileList.length ? fileList : (fileInput?.files || []));
    if (fileInput) fileInput.value = ''; // 重置，便于再次选择同名文件
    if (!incoming.length) return;
    const seen = new Set(knowledgeUploadQueue.map(entry => `${entry.file.name}|${entry.file.size}`));
    let added = 0;
    incoming.forEach(file => {
        const key = `${file.name}|${file.size}`;
        if (seen.has(key)) return;
        seen.add(key);
        knowledgeUploadQueue.push({ file, status: 'pending', progress: 0, error: '' });
        added += 1;
    });
    const skipped = incoming.length - added;
    if (skipped > 0) showToast(`已忽略 ${skipped} 个重复文件`, 'info');
    renderKnowledgeUploadQueue();
};

window.Pivot.legacy.removeKnowledgeUploadFile = (index) => {
    if (knowledgeUploading) return;
    const i = Number(index);
    if (Number.isInteger(i) && i >= 0 && i < knowledgeUploadQueue.length) {
        knowledgeUploadQueue.splice(i, 1);
        renderKnowledgeUploadQueue();
    }
};

window.Pivot.legacy.clearKnowledgeUploadQueue = () => {
    if (knowledgeUploading) { knowledgeUploadController?.abort(); return; }
    knowledgeUploadQueue = [];
    renderKnowledgeUploadQueue();
};

// 上传当前待上传队列：以并发 KNOWLEDGE_UPLOAD_CONCURRENCY 上传，并逐文件更新进度/状态徽标。
// 成功的文件移出队列；全部成功才关闭弹窗，否则保留失败文件供重试。
window.Pivot.legacy.uploadKnowledgeDocs = async () => {
    if (knowledgeUploading) return;
    const entries = knowledgeUploadQueue.slice();
    if (!entries.length) return;

    if (entries.length > knowledgeMaxBatchFiles) {
        showToast(`单次最多上传 ${knowledgeMaxBatchFiles} 个文件，请分批上传`, 'error');
        return;
    }
    const totalBytes = entries.reduce((sum, entry) => sum + (entry.file.size || 0), 0);
    if (totalBytes > knowledgeMaxBatchBytes) {
        showToast(`本次文件总大小约 ${formatUploadSize(totalBytes)}，超过 ${knowledgeBatchLimitMb()}MB 上限，请减少文件或分批上传`, 'error');
        return;
    }
    if (knowledgeMaxSingleFileBytes > 0) {
        const oversized = entries.find(entry => (entry.file.size || 0) > knowledgeMaxSingleFileBytes);
        if (oversized) {
            showToast(`文件「${oversized.file.name}」超过单文件上限 ${formatUploadSize(knowledgeMaxSingleFileBytes)}`, 'error');
            return;
        }
    }

    const selectedCollectionId = normalizeRagCollectionId(document.getElementById('knowledge-upload-collection')?.value);
    const uploadTags = getSelectedRagTagCheckboxes('knowledge-upload-tags-list');
    const uploader = window.Pivot?.moduleApi?.('rag.documents')?.uploadKnowledgeFileWithProgress;
    const account = String(currentUser?.id ?? '');
    const controller = new AbortController();

    knowledgeUploading = true;
    knowledgeUploadController = controller;
    // 重置（含重试场景），锁定按钮、隐藏移除并展示进度条。
    entries.forEach(entry => { entry.status = 'pending'; entry.progress = 0; entry.error = ''; });
    renderKnowledgeUploadQueue();

    const total = entries.length;
    showToast(total > 1 ? `正在上传 ${total} 个文档，请稍候...` : '正在上传并向量化文档，请稍候...', 'info');

    const outcomes = await runWithConcurrency(entries, KNOWLEDGE_UPLOAD_CONCURRENCY, async (entry, index) => {
        if (controller.signal.aborted || String(currentUser?.id ?? '') !== account) {
            return { ok: false, entry, error: '上传已取消' };
        }
        entry.status = 'uploading';
        entry.progress = 0;
        patchKnowledgeUploadItem(index);
        try {
            await uploader(entry.file, { collectionId: selectedCollectionId, tags: uploadTags }, (pct) => {
                if (controller.signal.aborted || String(currentUser?.id ?? '') !== account) return;
                entry.progress = pct;
                patchKnowledgeUploadItem(index);
            }, controller.signal);
            entry.status = 'success';
            entry.progress = 100;
            patchKnowledgeUploadItem(index);
            return { ok: true, entry };
        } catch (e) {
            entry.status = 'error';
            entry.error = e.message || '上传失败';
            patchKnowledgeUploadItem(index);
            return { ok: false, entry, error: entry.error };
        }
    });

    if (knowledgeUploadController === controller) {
        knowledgeUploading = false;
        knowledgeUploadController = null;
    }
    if (String(currentUser?.id ?? '') !== account || controller.signal.aborted) return;
    const success = outcomes.filter(outcome => outcome.ok).length;
    const failures = outcomes.filter(outcome => !outcome.ok);

    // 成功的文件移出队列，失败的保留供重试。
    const succeeded = new Set(outcomes.filter(outcome => outcome.ok).map(outcome => outcome.entry));
    knowledgeUploadQueue = knowledgeUploadQueue.filter(entry => !succeeded.has(entry));
    renderKnowledgeUploadQueue();

    const failText = failures.map(outcome => `${outcome.entry.file.name}：${outcome.error}`).join('；');
    if (failures.length === 0) {
        showToast(total > 1 ? `已加入 ${success} 个文档到后台索引队列` : '文档已加入后台索引队列');
    } else if (success > 0) {
        showToast(`成功 ${success} 个，失败 ${failures.length} 个：${failText}`, 'error');
    } else {
        showToast(`上传失败：${failText}`, 'error');
    }

    if (success > 0) {
        invalidateRagTagCache();
        await window.Pivot.legacy.loadKnowledgeCollections?.();
        await window.Pivot.legacy.refreshRagTagControlsForSelectedCollections?.({ force: true });
        if (String(currentUser?.id ?? '') !== account) return;
        window.Pivot.legacy.loadKnowledgeDocs();
    }

    if (failures.length === 0) {
        document.querySelectorAll('#knowledge-upload-tags-list input[type="checkbox"]').forEach(input => { input.checked = false; });
        window.Pivot.legacy.closeKnowledgeUploadModal?.();
    }
};

window.Pivot.legacy.submitKnowledgeUpload = () => window.Pivot.legacy.uploadKnowledgeDocs();
window.Pivot.legacy.uploadKnowledgeDoc = (selectedFile = null) => {
    if (selectedFile) window.Pivot.legacy.addKnowledgeUploadFiles([selectedFile]);
    return window.Pivot.legacy.uploadKnowledgeDocs();
};

window.Pivot.legacy.reindexKnowledgeDoc = async (id) => {
    const account = window.Pivot.legacy.currentUser?.id;
    const docId = normalizeRagCollectionId(id);
    if (!docId) return;
    const lockKey = `reindex:${docId}`;
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);
    syncRagSelectAllState();
    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/${docId}/reindex`, {
            method: 'POST',
            headers: authHeaders()
        });
        const data = await res.json().catch(() => ({}));
        if (account !== window.Pivot.legacy.currentUser?.id || document.body.dataset.activeWorkspace !== 'knowledge') return;
        if (!res.ok || data.error) throw new Error(data.error || '重新索引失败');
        void window.Pivot.getModule?.('knowledge.retrievalSummary')?.loadReindexProgress?.({ knownRun: data.run });
        showToast(data.message || '已加入重新索引队列');
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        if (account === window.Pivot.legacy.currentUser?.id) showToast(e.message || '重新索引失败', 'error');
    } finally {
        ragActionLocks.delete(lockKey);
        syncRagSelectAllState();
    }
};

const resumeKnowledgeOcr = async (id, { locations = false } = {}) => {
    const docId = normalizeRagCollectionId(id);
    if (!docId) return;
    const lockKey = `resume-ocr:${docId}`;
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);
    try {
        const response = await apiFetch(`${API_BASE}/rag/docs/${docId}/${locations ? 'refresh-ocr-locations' : 'resume-ocr'}`, { method: 'POST', headers: authHeaders() });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.error) throw new Error(result.error || '扫描页续处理失败');
        showToast(result.message || '已加入扫描页续处理队列');
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (error) {
        showToast(error.message || '扫描页续处理失败', 'error');
    } finally {
        ragActionLocks.delete(lockKey);
        syncRagSelectAllState();
    }
};
window.Pivot?.exposeModule?.('rag.documents', { resumeKnowledgeOcr });

window.Pivot.legacy.deleteKnowledgeDoc = async (id) => {
    const account = String(currentUser?.id ?? '');
    const docId = normalizeRagCollectionId(id);
    if (!docId) return;
    const cachedDoc = getCachedKnowledgeDoc(docId);
    const confirmMessage = isOtherUserRagDoc(cachedDoc)
        ? `确定要删除用户「${getRagDocOwnerLabel(cachedDoc)}」上传的知识库文档「${cachedDoc.name || `#${docId}`}」吗？删除后该用户和大模型将不再参考此文档。`
        : '确定要从知识库中移除该文档吗？大模型将不再参考此文档。';
    const confirmed = await ragConfirm('删除知识库文档', confirmMessage);
    if (!confirmed || String(currentUser?.id ?? '') !== account) return;
    const lockKey = `delete:${docId}`;
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);

    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/${docId}`, {
            method: 'DELETE',
            headers: authHeaders()
        });
        const data = await res.json().catch(() => ({}));
        if (String(currentUser?.id ?? '') !== account) return;
        if (!res.ok || data.error) throw new Error(data.error || '删除失败');
        ragSelectedDocs.delete(Number(docId));
        invalidateRagTagCache();
        showToast('文档已移除');
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        if (String(currentUser?.id ?? '') === account) showToast(e.message || '删除失败', 'error');
    } finally {
        ragActionLocks.delete(lockKey);
        syncRagSelectAllState();
    }
};

document.addEventListener('change', async (event) => {
    if (event.target?.id === 'rag-debug-collection') {
        await window.Pivot.legacy.handleRagCollectionScopeChange?.('debug');
    }
});
