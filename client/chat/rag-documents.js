// RAG 文档列表与操作 RAG document list and actions
// RAG 文档功能从 rag.js 拆分而来。
/* eslint-disable no-undef */
let ragCollections = [];
let ragTags = [];
let ragDocsCache = [];
const ragTagsByCollection = new Map();
const ragTagCacheTimes = new Map();
const ragTagRequestSequences = new Map();
const RAG_TAG_CACHE_TTL_MS = 60_000;
const ragActionLocks = new Set();
const knowledgeModalFocus = new Map();
const ragControlLoadErrors = new Set();
let ragDocsLoadSequence = 0;
let ragCollectionLoadSequence = 0;
let ragTagCacheGeneration = 0;
let ragStatsLoadSequence = 0;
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
function syncRagSelectAllState() {
    const selectAll = document.getElementById('rag-select-all');
    const checks = [...document.querySelectorAll('.rag-doc-check')];
    const checkedCount = checks.filter(input => input.checked).length;
    const chatButton = document.getElementById('rag-docs-chat-btn');
    if (chatButton) {
        chatButton.disabled = !Object.keys(window.Pivot.legacy.getRagScopeSelection('docs')).length;
        chatButton.textContent = checkedCount ? `带着已选 ${checkedCount} 份资料去聊天` : '带着资料去聊天';
        chatButton.title = chatButton.disabled ? '请先勾选文档，或选择专题库或标签' : '';
    }
    if (!selectAll) return;
    selectAll.checked = checks.length > 0 && checkedCount === checks.length;
    selectAll.indeterminate = checkedCount > 0 && checkedCount < checks.length;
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

function syncRagCacheUser() {
    const userId = String(currentUser?.id ?? '');
    if (userId === ragCacheUserId) return;
    ragCacheUserId = userId;
    ragCollectionLoadSequence++;
    ragDocsLoadSequence++;
    ragCollections = [];
    ragDocsCache = [];
    document.getElementById('rag-docs-body')?.replaceChildren();
    invalidateRagTagCache();
    updateRagCollectionControls();
    updateRagTagControls();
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

function renderRagTagCheckboxes(selectedTags = [], collectionId = '') {
    const selected = new Set(parseRagTags(selectedTags));
    const tags = getRagTagsForCollection(collectionId);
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
    const uploadCollectionId = normalizeRagCollectionId(document.getElementById('knowledge-upload-collection')?.value);
    if (uploadTags) setRagTagCheckboxes(uploadTags, getSelectedRagTagCheckboxes('knowledge-upload-tags-list'), uploadCollectionId);
    const metaTags = document.getElementById('knowledge-doc-meta-tags-list');
    const metaCollectionId = normalizeRagCollectionId(document.getElementById('knowledge-doc-meta-collection')?.value);
    if (metaTags) setRagTagCheckboxes(metaTags, getSelectedRagTagCheckboxes('knowledge-doc-meta-tags-list'), metaCollectionId);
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

function renderRagUploaderCell(doc = {}) {
    const uploader = doc.uploader && typeof doc.uploader === 'object' ? doc.uploader : {};
    const displayName = String(uploader.displayName || uploader.nickname || uploader.username || '').trim() || `用户 #${Number(doc.user_id) || '-'}`;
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
        if (filter && collectionId) filter.value = collectionId;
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

function renderRagDocsPagination(total, page, limit) {
    window.Pivot.legacy.renderWorkspacePagination?.('pagination-ragDocs', {
        total,
        page,
        limit,
        onPageChange: targetPage => window.Pivot.legacy.loadKnowledgeDocs(targetPage)
    });
}

function getRagDocDisplayName(name = '') {
    return String(name || '')
        .replace(/\.[^.]+$/, '')
        .trim()
        .slice(0, 24);
}

function updateRagDebugSamples(docs = []) {
    const buttons = Array.from(document.querySelectorAll('[data-rag-debug-sample]'));
    if (!buttons.length) return;
    const readyDoc = docs.find(doc => ['ready', 'lexical_ready'].includes(doc.status)) || docs[0] || null;
    const docName = getRagDocDisplayName(readyDoc?.name);
    const samples = docName ? [
        { label: `总结《${docName}》`, query: `请总结《${docName}》的主要内容。` },
        { label: '查流程规则', query: `《${docName}》里有哪些流程、规则或注意事项？` },
        { label: '找命中分块', query: `哪些分块可以回答用户关于《${docName}》的常见问题？` }
    ] : [
        { label: '总结文档', query: '请总结已上传文档的主要内容。' },
        { label: '查流程规则', query: '文档里有哪些流程、规则或注意事项？' },
        { label: '找命中分块', query: '哪些分块可以回答用户常见问题？' }
    ];
    buttons.forEach((button, index) => {
        const sample = samples[index] || samples[0];
        button.textContent = sample.label;
        button.dataset.ragDebugSample = sample.query;
    });
}

function updateRagDocsBody(body, html, background) {
    if (!body) return;
    if (!background) {
        PivotSafeHtml.setHtml(body, html);
        return;
    }
    const template = document.createElement('tbody');
    PivotSafeHtml.setHtml(template, html);
    const existing = new Map([...body.querySelectorAll('tr[data-rag-doc-id]')].map(row => [row.dataset.ragDocId, row]));
    const desired = [...template.children].map(next => {
        const row = existing.get(next.dataset.ragDocId);
        if (!row || row.children.length !== next.children.length) return next;
        existing.delete(next.dataset.ragDocId);
        for (let i = 1; i < row.children.length; i++) {
            const cell = row.children[i], nextCell = next.children[i];
            if (nextCell.hasAttribute('title')) cell.setAttribute('title', nextCell.getAttribute('title'));
            else cell.removeAttribute('title');
            const toggle = cell.querySelector('.rag-enable-toggle');
            const nextToggle = nextCell.querySelector('.rag-enable-toggle');
            if (toggle && nextToggle) {
                if (!ragActionLocks.has(`enabled:${toggle.dataset.ragId}`)) toggle.checked = nextToggle.checked;
                continue;
            }
            if (cell.innerHTML !== nextCell.innerHTML) cell.replaceChildren(...nextCell.childNodes);
        }
        return row;
    });
    [...body.children].forEach(row => { if (!desired.includes(row)) row.remove(); });
    desired.forEach((row, index) => {
        if (body.children[index] !== row) body.insertBefore(row, body.children[index] || null);
    });
}

async function refreshRagStats(summaryUrl, requestSequence, controlsPromise = Promise.resolve(), requestUserId = ragCacheUserId) {
    const statsSequence = ++ragStatsLoadSequence;
    const results = await Promise.allSettled([
        fetchKnowledgeJson(summaryUrl, { headers: authHeaders() }),
        fetchKnowledgeJson(`${API_BASE}/rag/quality-report`, { headers: authHeaders() }),
        fetchKnowledgeJson(`${API_BASE}/rag/graph/summary`, { headers: authHeaders() })
    ]);
    await controlsPromise;
    if (requestSequence !== ragDocsLoadSequence || statsSequence !== ragStatsLoadSequence
        || String(currentUser?.id ?? '') !== String(requestUserId ?? '')) return;
    const [summaryResult, qualityResult, graphSummaryResult] = results;
    const summary = summaryResult.status === 'fulfilled' ? summaryResult.value : null;
    const quality = qualityResult.status === 'fulfilled' ? qualityResult.value : null;
    const graphSummary = graphSummaryResult.status === 'fulfilled' ? graphSummaryResult.value : null;
    renderRagSummary(summary, quality, graphSummary);
    renderRagQualityReport(quality);
    const panels = ['统计摘要', '质量诊断', '图谱摘要'];
    results.forEach((r, i) => r.status === 'rejected' && console.warn(`知识库${panels[i]}加载失败：`, r.reason));
    const partialItems = [...ragControlLoadErrors, ...panels.filter((_, i) => results[i].status !== 'fulfilled')];
    setKnowledgeWorkbenchState(partialItems.length ? 'partial' : '',
        partialItems.length ? `文档已加载，但${partialItems.join('、') || '部分数据'}暂不可用。` : '',
        { retry: partialItems.length > 0 });
}

window.Pivot.legacy.loadKnowledgeDocs = async (page = ragDocsPage, { background = false } = {}) => {
    syncRagCacheUser();
    const requestUserId = ragCacheUserId;
    const requestSequence = background ? ragDocsLoadSequence : ++ragDocsLoadSequence;
    if (ragStatusRefreshTimer) {
        clearTimeout(ragStatusRefreshTimer);
        ragStatusRefreshTimer = null;
    }
    ragDocsPage = Math.max(Number(page) || 1, 1);
    if (!background) setKnowledgeWorkbenchState('loading', '正在加载知识库…');
    try {
        // 专题与标签控件在自身链路中保持依赖顺序，但不再阻塞文档表格首屏。
        const controlsPromise = background ? Promise.resolve() : Promise.all([
            Promise.resolve(window.Pivot.legacy.loadKnowledgeCollections?.()).then(() => window.Pivot.legacy.refreshRagTagControlsForSelectedCollections?.()),
            window.Pivot.getModule?.('knowledge.retrievalSummary')?.loadKnowledgeUploaders?.()
        ]).catch(error => console.warn('知识库筛选控件加载失败，先显示文档列表：', error));
        const filterString = window.Pivot.getModule?.('knowledge.filters')?.buildQuery?.() || '';
        const summaryUrl = `${API_BASE}/rag/summary${filterString ? `?${filterString}` : ''}`;
        const docsPromise = fetchKnowledgeJson(`${API_BASE}/rag/docs?page=${ragDocsPage}&limit=${RAG_DOCS_PAGE_SIZE}${filterString ? `&${filterString}` : ''}`, { headers: authHeaders() });
        const [docsResult] = await Promise.allSettled([docsPromise]);
        if (requestSequence !== ragDocsLoadSequence || String(currentUser?.id ?? '') !== requestUserId) return;
        if (docsResult.status !== 'fulfilled') throw docsResult.reason || new Error('文档列表加载失败');
        const payload = docsResult.value || {};
        const docs = Array.isArray(payload) ? payload : (payload.data || []);
        if (!Array.isArray(docs)) throw new Error('文档列表响应格式无效');
        const statusChanged = background && (docs.length !== ragDocsCache.length || docs.some((doc, i) =>
            String(doc.id) !== String(ragDocsCache[i]?.id) || doc.status !== ragDocsCache[i]?.status));
        ragDocsCache = docs;
        const total = Array.isArray(payload) ? docs.length : Number(payload.total || docs.length);
        const pageSize = Array.isArray(payload) ? RAG_DOCS_PAGE_SIZE : Number(payload.limit || RAG_DOCS_PAGE_SIZE);
        const pageNo = Array.isArray(payload) ? ragDocsPage : Number(payload.page || ragDocsPage);
        updateRagDebugSamples(docs);

        const body = document.getElementById('rag-docs-body');
        const canViewUploadOwner = isSuperAdminUser();
        updateRagDocsBody(body, docs.map((d, index) => `
            <tr data-rag-doc-id="${window.Pivot.legacy.escapeRagAttr(String(d.id))}">
                <td class="text-center"><input type="checkbox" class="rag-doc-check" value="${d.id}" aria-label="选择文档 ${window.Pivot.legacy.escapeRagAttr(d.name)}"></td>
                <td class="text-center">${(pageNo - 1) * pageSize + index + 1}</td>
                <td title="${window.Pivot.legacy.escapeRagHtml(d.name)}">${window.Pivot.legacy.escapeRagHtml(d.name)}</td>
                ${canViewUploadOwner ? `<td>${renderRagUploaderCell(d)}</td>` : ''}
                <td>${renderRagCollectionCell(d)}</td>
                <td>${renderRagTagsCell(d)}</td>
                <td class="text-center">
                    <span class="status-badge ${window.Pivot.legacy.escapeRagHtml(d.status)}"
                        ${d.error_message ? `title="知识库状态：${window.Pivot.legacy.escapeRagHtml(d.error_message)}"` : ''}>
                        ${String(d.error_message || '').startsWith('正文未完整索引') ? '部分就绪' : getRagStatusLabel(d.status)}
                    </span>
                </td>
                <td class="text-center">
                    <input type="checkbox" class="rag-enable-toggle" data-rag-id="${d.id}" aria-label="启用文档 ${window.Pivot.legacy.escapeRagAttr(d.name)}" ${Number(d.is_enabled ?? 1) === 1 ? 'checked' : ''}>
                </td>
                <td class="text-center">${Number(d.chunk_count || 0)}</td>
                <td class="text-center">${Number(d.progress || (['ready', 'lexical_ready'].includes(d.status) ? 100 : 0))}%</td>
                <td>${window.Pivot.legacy.escapeRagHtml(window.Pivot.legacy.formatRagDateToCN(d.created_at))}</td>
                <td>${window.Pivot.legacy.escapeRagHtml(window.Pivot.legacy.formatRagDateToCN(d.updated_at || d.processed_at))}</td>
                <td class="text-center">
                    <div class="rag-actions">${renderRagActions(d)}</div>
                </td>
            </tr>
        `).join('') || `<tr><td colspan="${canViewUploadOwner ? 13 : 12}" class="text-center">暂无知识库文档</td></tr>`, background);
        body?.querySelectorAll('.rag-enable-toggle').forEach(toggle => {
            const doc = getCachedKnowledgeDoc(toggle.dataset.ragId);
            toggle.disabled = doc?.read_only === true || doc?.can_edit === false || ragActionLocks.has(`enabled:${toggle.dataset.ragId}`);
        });
        if (body) body.dataset.loaded = '1';
        syncRagSelectAllState();
        const paginationKey = `${total}:${pageNo}:${pageSize}`;
        const pagination = document.getElementById('pagination-ragDocs');
        if (!background || pagination?.dataset.ragPaginationKey !== paginationKey) {
            renderRagDocsPagination(total, pageNo, pageSize);
            if (pagination) pagination.dataset.ragPaginationKey = paginationKey;
        }
        scheduleRagStatusRefresh(docs);
        if (background) {
            if (statusChanged) void refreshRagStats(summaryUrl, requestSequence, Promise.resolve(), requestUserId);
            return;
        }
        // 文档数据到达后立即结束主表的等待态，统计与图谱继续在后台完成。
        setKnowledgeWorkbenchState('loading', '文档已加载，正在补充统计信息…');

        await refreshRagStats(summaryUrl, requestSequence, controlsPromise, requestUserId);
    } catch (e) {
        console.error('加载知识库失败', e);
        if (requestSequence !== ragDocsLoadSequence) return;
        if (background) {
            scheduleRagStatusRefresh(ragDocsCache);
            return;
        }
        setKnowledgeWorkbenchState('error', e.message || '知识库加载失败，请重试。', { retry: true });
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
            const label = document.querySelector('#knowledge-retrieval-model-summary span');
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
    if (restoreGraphDocId !== null) {
        await window.Pivot.legacy.openKnowledgeGraph?.(restoreGraphDocId || null);
    }
};

function cleanupKnowledgeWorkbenchState() {
    ragDocsLoadSequence += 1;
    ragStatsLoadSequence += 1;
    window.Pivot.moduleApi('ui.dialogs')?.cancelPendingDialogs?.();
    if (ragStatusRefreshTimer) {
        clearTimeout(ragStatusRefreshTimer);
        ragStatusRefreshTimer = null;
    }
    closeKnowledgeGraphModal?.();
    ['rag-detail-modal', 'rag-audit-modal', 'rag-debug-modal', 'knowledge-doc-meta-modal']
        .forEach(id => setKnowledgeModalVisibility(document.getElementById(id), false));
    setKnowledgeModalVisibility(document.getElementById('knowledge-upload-modal'), false);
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
                    <span>支持 PDF、Word、Excel、CSV、Markdown、网页文本。单次最多 ${KNOWLEDGE_MAX_BATCH_FILES} 个，累计不超过 ${knowledgeBatchLimitMb()}MB。</span>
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
    const collectionId = getLinkedRagCollectionId('upload');
    await window.Pivot.legacy.loadKnowledgeTags?.(collectionId, { updateControls: false });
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
    const collectionId = normalizeRagCollectionId(doc.collection_id);
    await window.Pivot.legacy.loadKnowledgeTags?.(collectionId, { updateControls: false });
    if (requestSeq !== ragMetaModalSequence || String(currentUser?.id ?? '') !== requestUserId) return;
    setRagTagCheckboxes(tagsList, getRagDocTags(doc), collectionId);
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#knowledge-doc-meta-collection' });
};

window.Pivot.legacy.closeKnowledgeDocMetaModal = function () {
    window.Pivot.legacy.setKnowledgeModalVisibility?.(document.getElementById('knowledge-doc-meta-modal'), false);
};

window.Pivot.legacy.saveKnowledgeDocMeta = async function () {
    const docId = normalizeRagCollectionId(document.getElementById('knowledge-doc-meta-id')?.value);
    if (!docId) return showToast('未找到文档，请刷新后重试', 'error');
    const lockKey = `meta:${docId}`;
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);
    const saveButton = document.getElementById('knowledge-doc-meta-save-btn');
    if (saveButton) saveButton.disabled = true;
    const collectionId = normalizeRagCollectionId(document.getElementById('knowledge-doc-meta-collection')?.value);
    const tags = getSelectedRagTagCheckboxes('knowledge-doc-meta-tags-list');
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
        if (!collectionRes.ok || collectionData.error) throw new Error(collectionData.error || '专题库更新失败');
        if (!tagsRes.ok || tagsData.error) throw new Error(tagsData.error || '标签更新失败');
        window.Pivot.legacy.closeKnowledgeDocMetaModal?.();
        invalidateRagTagCache();
        await window.Pivot.legacy.loadKnowledgeCollections?.();
        await window.Pivot.legacy.refreshRagTagControlsForSelectedCollections?.({ force: true });
        showToast('文档整理信息已更新');
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        showToast(e.message || '文档整理失败', 'error');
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

const getSelectedRagDocIds = () => Array.from(document.querySelectorAll('.rag-doc-check:checked'))
    .map(input => Number(input.value))
    .filter(Boolean);

window.Pivot.legacy.batchReindexKnowledgeDocs = async () => {
    const account = window.Pivot.legacy.currentUser?.id;
    const docIds = getSelectedRagDocIds();
    if (docIds.length === 0) return showToast('请选择文档', 'error');
    const lockKey = 'batch-reindex';
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);
    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/batch-reindex`, {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ docIds })
        });
        const data = await res.json().catch(() => ({}));
        if (account !== window.Pivot.legacy.currentUser?.id || document.body.dataset.activeWorkspace !== 'knowledge') return;
        if (!res.ok || data.error) throw new Error(data.error || '批量重建失败');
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
    }
};

window.Pivot.legacy.batchDeleteKnowledgeDocs = async () => {
    const docIds = getSelectedRagDocIds();
    if (docIds.length === 0) return showToast('请选择文档', 'error');
    const confirmed = await ragConfirm('批量删除知识库文档', `确定删除选中的 ${docIds.length} 个知识库文档吗？大模型将不再参考这些文档。`);
    if (!confirmed) return;
    const lockKey = 'batch-delete';
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);
    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/batch-delete`, {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ docIds })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || '批量删除失败');
        invalidateRagTagCache();
        showToast(`已删除 ${data.deleted || 0} 个文档`);
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        showToast(e.message || '批量删除失败', 'error');
    } finally {
        ragActionLocks.delete(lockKey);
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
window.Pivot.legacy.showKnowledgeDocDetail = async (id) => {
    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/${id}?limit=50`, { headers: authHeaders() });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || '详情加载失败');
        showRagDetailModal(data);
    } catch (e) {
        showToast(e.message || '详情加载失败', 'error');
    }
};
window.Pivot.legacy.sendRagFeedback = async (button) => {
    try {
        const res = await apiFetch(`${API_BASE}/rag/feedback`, {
            method: 'POST',
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                query: button.dataset.query,
                chunkId: button.dataset.chunkId,
                docName: button.dataset.docName,
                score: button.dataset.score,
                helpful: button.dataset.helpful === 'true'
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || '反馈失败');
        const actionGroup = button.parentElement;
        actionGroup?.querySelectorAll('.rag-feedback-btn').forEach(item => {
            item.disabled = true;
            if (item === button) {
                item.classList.add('is-selected');
                item.textContent = '已记录';
            }
        });
        showToast('反馈已记录');
    } catch (e) {
        showToast(e.message || '反馈失败', 'error');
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

window.Pivot.legacy.debugRagQuery = async () => {
    const input = document.getElementById('rag-debug-query');
    const button = document.getElementById('rag-debug-btn');
    const results = document.getElementById('rag-debug-results');
    if (button?.disabled) return;
    const query = input?.value?.trim();
    if (!query) {
        showToast('请输入要测试的问题', 'error');
        return;
    }

    const originalText = button?.textContent || '开始测试';
    try {
        if (button) {
            button.disabled = true;
            button.textContent = '测试中...';
            button.setAttribute('aria-busy', 'true');
        }
        if (results) {
            PivotSafeHtml.setHtml(results, `
                <div class="rag-debug-loading">
                    <span class="rag-debug-spinner"></span>
                    <strong>正在测试召回效果</strong>
                    <small>正在检索知识库分块，请稍候</small>
                </div>
            `);
        }
        const res = await apiFetch(`${API_BASE}/rag/debug-query`, {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                query,
                ragScope: window.Pivot.legacy.getRagScopeSelection?.('debug') || {},
                scoreThreshold: document.getElementById('rag-debug-score-threshold')?.value,
                topK: document.getElementById('rag-debug-top-k')?.value,
                candidateLimit: document.getElementById('rag-debug-candidate-limit')?.value
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || '检索测试失败');
        renderRagDebugResults(data);
    } catch (e) {
        showToast(e.message || '检索测试失败', 'error');
        if (results) {
            PivotSafeHtml.setHtml(results, `<div class="rag-debug-empty">检索测试失败，请调整问题或稍后重试</div>`);
        }
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText;
            button.removeAttribute('aria-busy');
        }
    }
};

window.Pivot.legacy.retryFailedKnowledgeDocs = async (options = {}) => {
    await (window.Pivot?.loadScriptOnce || window.Pivot?.legacy?.loadScriptOnce)?.('/chat/knowledge-retrieval-summary.js');
    return window.Pivot.getModule?.('knowledge.retrievalSummary')?.retryFailedKnowledgeDocs?.(options);
};

// 批量上传前端约束：单次最多文件数、本次选择文件的总大小上限、并发上传数。
// （单文件大小由后端 multer 限制兜底，超限文件会在批量循环中按文件单独失败。）
const KNOWLEDGE_MAX_BATCH_FILES = 20;
const KNOWLEDGE_MAX_BATCH_BYTES = 500 * 1024 * 1024; // 500MB 总量上限
const KNOWLEDGE_UPLOAD_CONCURRENCY = 3;

// 以固定并发数处理 items，保留与输入对应的结果顺序；worker 不应抛出（自行兜底）。
async function runWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const runOne = async () => {
        while (cursor < items.length) {
            const index = cursor;
            cursor += 1;
            results[index] = await worker(items[index], index);
        }
    };
    const poolSize = Math.max(1, Math.min(limit, items.length));
    await Promise.all(Array.from({ length: poolSize }, runOne));
    return results;
}

// 待上传队列：每项为 { file, status, progress, error }；status: pending|uploading|success|error。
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
    return Math.round(KNOWLEDGE_MAX_BATCH_BYTES / 1024 / 1024);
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
    const overCount = count > KNOWLEDGE_MAX_BATCH_FILES;
    const overSize = totalBytes > KNOWLEDGE_MAX_BATCH_BYTES;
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
            summaryEl.textContent = `未选择文件（单次最多 ${KNOWLEDGE_MAX_BATCH_FILES} 个、累计不超过 ${limitMb}MB）`;
        } else {
            let text = `共 ${count} 个文件，约 ${formatUploadSize(totalBytes)}（上限 ${KNOWLEDGE_MAX_BATCH_FILES} 个 / ${limitMb}MB）`;
            if (overCount) text += '，已超出数量上限';
            else if (overSize) text += '，已超出总量上限';
            summaryEl.textContent = text;
        }
        summaryEl.classList.toggle('is-over-limit', overCount || overSize);
    }

    if (submitBtn) {
        submitBtn.disabled = knowledgeUploading || !count || overCount || overSize;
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

    if (entries.length > KNOWLEDGE_MAX_BATCH_FILES) {
        showToast(`单次最多上传 ${KNOWLEDGE_MAX_BATCH_FILES} 个文件，请分批上传`, 'error');
        return;
    }
    const totalBytes = entries.reduce((sum, entry) => sum + (entry.file.size || 0), 0);
    if (totalBytes > KNOWLEDGE_MAX_BATCH_BYTES) {
        showToast(`本次文件总大小约 ${formatUploadSize(totalBytes)}，超过 ${knowledgeBatchLimitMb()}MB 上限，请减少文件或分批上传`, 'error');
        return;
    }

    const selectedCollectionId = normalizeRagCollectionId(document.getElementById('knowledge-upload-collection')?.value);
    const uploadTags = getSelectedRagTagCheckboxes('knowledge-upload-tags-list');
    const uploader = window.Pivot?.moduleApi?.('rag.documents')?.uploadKnowledgeFileWithProgress;

    knowledgeUploading = true;
    knowledgeUploadController = new AbortController();
    // 重置（含重试场景），锁定按钮、隐藏移除并展示进度条。
    entries.forEach(entry => { entry.status = 'pending'; entry.progress = 0; entry.error = ''; });
    renderKnowledgeUploadQueue();

    const total = entries.length;
    showToast(total > 1 ? `正在上传 ${total} 个文档，请稍候...` : '正在上传并向量化文档，请稍候...', 'info');

    const outcomes = await runWithConcurrency(entries, KNOWLEDGE_UPLOAD_CONCURRENCY, async (entry, index) => {
        entry.status = 'uploading';
        entry.progress = 0;
        patchKnowledgeUploadItem(index);
        try {
            await uploader(entry.file, { collectionId: selectedCollectionId, tags: uploadTags }, (pct) => {
                entry.progress = pct;
                patchKnowledgeUploadItem(index);
            }, knowledgeUploadController.signal);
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

    knowledgeUploading = false;
    knowledgeUploadController = null;
    const success = outcomes.filter(outcome => outcome.ok).length;
    const failures = outcomes.filter(outcome => !outcome.ok);

    // 成功的文件移出队列，失败的保留供重试。
    const succeeded = new Set(outcomes.filter(outcome => outcome.ok).map(outcome => outcome.entry));
    knowledgeUploadQueue = knowledgeUploadQueue.filter(entry => !succeeded.has(entry));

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
        window.Pivot.legacy.loadKnowledgeDocs();
    }

    if (failures.length === 0) {
        document.querySelectorAll('#knowledge-upload-tags-list input[type="checkbox"]').forEach(input => { input.checked = false; });
        window.Pivot.legacy.closeKnowledgeUploadModal?.();
    } else {
        renderKnowledgeUploadQueue(); // 恢复按钮状态并展示剩余失败文件
    }
};

// 提交按钮入口：上传当前待上传队列。
window.Pivot.legacy.submitKnowledgeUpload = () => window.Pivot.legacy.uploadKnowledgeDocs();

// 向后兼容的单文件入口：加入队列后立即上传。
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
    }
};
window.Pivot?.exposeModule?.('rag.documents', { resumeKnowledgeOcr });

window.Pivot.legacy.deleteKnowledgeDoc = async (id) => {
    const docId = normalizeRagCollectionId(id);
    if (!docId) return;
    const confirmed = await ragConfirm('删除知识库文档', '确定要从知识库中移除该文档吗？大模型将不再参考此文档。');
    if (!confirmed) return;
    const lockKey = `delete:${docId}`;
    if (ragActionLocks.has(lockKey)) return;
    ragActionLocks.add(lockKey);

    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/${docId}`, {
            method: 'DELETE',
            headers: authHeaders()
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || '删除失败');
        invalidateRagTagCache();
        showToast('文档已移除');
        window.Pivot.legacy.loadKnowledgeDocs();
    } catch (e) {
        showToast(e.message || '删除失败', 'error');
    } finally {
        ragActionLocks.delete(lockKey);
    }
};

document.addEventListener('change', async (event) => {
    const id = event.target?.id;
    if (id === 'rag-debug-collection') {
        await window.Pivot.legacy.handleRagCollectionScopeChange?.('debug');
        return;
    }
    if (id === 'knowledge-upload-collection') {
        await window.Pivot.legacy.handleRagCollectionScopeChange?.('upload');
        return;
    }
    if (id === 'knowledge-doc-meta-collection') {
        await window.Pivot.legacy.handleRagCollectionScopeChange?.('meta');
    }
});
