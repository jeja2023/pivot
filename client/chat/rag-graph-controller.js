// RAG 知识图谱控制器 RAG graph controller
// 拆自 rag.js。
/* eslint-disable no-undef */
let ragGraphState = {
    selectedEntityId: null,
    selectedEntity: null,
    entities: [],
    entityTotal: 0,
    entityTotalCapped: false,
    relations: [],
    relationStatus: 'active',
    relationType: '',
    minConfidence: '',
    qualityFilter: '',
    queryDebug: null,
    mapView: {
        x: 0,
        y: 0,
        scale: 1,
        isPanning: false,
        pointerId: null,
        startX: 0,
        startY: 0,
        originX: 0,
        originY: 0,
        moved: false,
        suppressNextNodeClick: false
    }
};

const RAG_GRAPH_ACTIVE_STORAGE_KEY = 'pivot_knowledge_graph_active';

const RAG_GRAPH_DOC_STORAGE_KEY = 'pivot_knowledge_graph_doc';

let ragGraphEntitySelectSequence = 0;
let ragGraphViewSequence = 0;
const ragGraphRequests = new Map();
let disconnectGraphNetwork;

let ragGraphAccountKey = '';

function graphStorageKey(base) {
    const userId = typeof currentUser !== 'undefined' && currentUser?.id ? String(currentUser.id) : '';
    return userId ? `${base}:${userId}` : '';
}

const RAG_GRAPH_RELATION_LIMIT = 160;
const RAG_GRAPH_OVERVIEW_LIMIT = 100;
const RAG_GRAPH_MIN_ZOOM = 0.55;

const RAG_GRAPH_MAX_ZOOM = 2.2;

const RAG_GRAPH_ZOOM_STEP = 0.16;

const GRAPH_UI_OPTIONS = {
    clampZoom: clampGraphZoom,
    escapeHtml: window.Pivot.legacy.escapeRagHtml,
    maxZoom: RAG_GRAPH_MAX_ZOOM,
    minZoom: RAG_GRAPH_MIN_ZOOM,
    zoomStep: RAG_GRAPH_ZOOM_STEP
};

const setKnowledgeGraphRestoreState = (active, docId = '') => {
    try {
        sessionStorage.removeItem(RAG_GRAPH_ACTIVE_STORAGE_KEY);
        sessionStorage.removeItem(RAG_GRAPH_DOC_STORAGE_KEY);
        const activeKey = graphStorageKey(RAG_GRAPH_ACTIVE_STORAGE_KEY);
        const docKey = graphStorageKey(RAG_GRAPH_DOC_STORAGE_KEY);
        if (!activeKey || !docKey) return;
        if (active) {
            sessionStorage.setItem(activeKey, 'true');
            if (docId) sessionStorage.setItem(docKey, String(docId));
            else sessionStorage.removeItem(docKey);
        } else {
            sessionStorage.removeItem(activeKey);
            sessionStorage.removeItem(docKey);
        }
    } catch (e) {
        // sessionStorage 可能被阻止，子页面恢复按尽力原则处理。
    }
};

const getKnowledgeGraphRestoreDocId = () => {
    try {
        const activeKey = graphStorageKey(RAG_GRAPH_ACTIVE_STORAGE_KEY);
        const docKey = graphStorageKey(RAG_GRAPH_DOC_STORAGE_KEY);
        if (!activeKey || !docKey) return null;
        return sessionStorage.getItem(activeKey) === 'true'
            ? (sessionStorage.getItem(docKey) || '')
            : null;
    } catch (e) {
        return null;
    }
};

const closeKnowledgeGraphEditorModal = () => {
    window.Pivot.legacy.setKnowledgeModalVisibility?.('rag-graph-editor-modal', false);
};

const closeKnowledgeGraphModal = () => {
    disconnectGraphNetwork?.();
    ragGraphEntitySelectSequence += 1;
    ragGraphViewSequence += 1;
    closeKnowledgeGraphEditorModal();
    hideGraphNodeTooltip();
    document.getElementById('rag-graph-query-panel')?.setAttribute('hidden', '');
    const modal = document.getElementById('rag-graph-modal');
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, false);
    setKnowledgeGraphRestoreState(false);
};

function isGraphViewCurrent(sequence) {
    const modal = document.getElementById('rag-graph-modal');
    return sequence === ragGraphViewSequence && Boolean(modal && !modal.classList.contains('hidden'));
}

function beginGraphRequest(kind) {
    const view = ragGraphViewSequence;
    const request = (ragGraphRequests.get(kind) || 0) + 1;
    ragGraphRequests.set(kind, request);
    return () => isGraphViewCurrent(view) && ragGraphRequests.get(kind) === request;
}

const graphTypeLabel = (type) => (window.Pivot?.ragGraphRender?.graphTypeLabel || graphTypeLabelText)(type);

const graphRelationLabel = (type) => (window.Pivot?.ragGraphRender?.graphRelationLabel || graphRelationLabelText)(type);

const graphStatusLabel = (status) => (window.Pivot?.ragGraphRender?.graphStatusLabel || graphStatusLabelText)(status);

const graphTypeOptionsHtml = (selectedType = 'concept') => buildGraphTypeOptionsHtml(selectedType, {
    escapeAttr: window.Pivot.legacy.escapeRagAttr,
    escapeHtml: window.Pivot.legacy.escapeRagHtml
});

const graphRelationOptionsHtml = (selectedType = 'related_to') => buildGraphRelationOptionsHtml(selectedType, {
    escapeAttr: window.Pivot.legacy.escapeRagAttr,
    escapeHtml: window.Pivot.legacy.escapeRagHtml
});

const graphTypeFilterOptionsHtml = () => buildGraphTypeFilterOptionsHtml({
    emptyLabel: '全部类型',
    escapeAttr: window.Pivot.legacy.escapeRagAttr,
    escapeHtml: window.Pivot.legacy.escapeRagHtml
});

const graphRelationFilterOptionsHtml = () => buildGraphRelationFilterOptionsHtml({
    emptyLabel: '全部关系',
    escapeAttr: window.Pivot.legacy.escapeRagAttr,
    escapeHtml: window.Pivot.legacy.escapeRagHtml
});

const getGraphRelationFilters = () => {
    const status = document.getElementById('rag-graph-relation-status')?.value || ragGraphState.relationStatus || 'active';
    const relationType = document.getElementById('rag-graph-relation-type')?.value || '';
    const minConfidence = document.getElementById('rag-graph-min-confidence')?.value || '';
    ragGraphState.relationStatus = status;
    ragGraphState.relationType = relationType;
    ragGraphState.minConfidence = minConfidence;
    return { status, relationType, minConfidence };
};

const getGraphEntityFilters = () => {
    const query = document.getElementById('rag-graph-search')?.value?.trim() || '';
    const type = document.getElementById('rag-graph-type')?.value || '';
    const quality = document.getElementById('rag-graph-quality')?.value || '';
    ragGraphState.qualityFilter = quality;
    return { query, type, quality };
};

const getGraphMapView = () => ensureGraphMapViewState(ragGraphState);

const resetGraphMapView = () => resetGraphMapViewUi(ragGraphState, GRAPH_UI_OPTIONS);

const zoomGraphMap = (nextScale, clientX = null, clientY = null) => zoomGraphMapUi(nextScale, ragGraphState, {
    ...GRAPH_UI_OPTIONS,
    clientX,
    clientY
});

const zoomGraphMapByAction = (action) => zoomGraphMapByActionUi(action, ragGraphState, GRAPH_UI_OPTIONS);

const showGraphNodeTooltip = (node, eventOrRect) => showGraphNodeTooltipUi(node, eventOrRect, GRAPH_UI_OPTIONS);

const hideGraphNodeTooltip = () => hideGraphNodeTooltipUi();

const positionGraphNodeTooltip = (eventOrRect) => positionGraphNodeTooltipUi(eventOrRect);

const startGraphMapPan = (event) => startGraphMapPanUi(event, ragGraphState, GRAPH_UI_OPTIONS);

const moveGraphMapPan = (event) => moveGraphMapPanUi(event, ragGraphState, GRAPH_UI_OPTIONS);

const stopGraphMapPan = (event) => stopGraphMapPanUi(event, ragGraphState, GRAPH_UI_OPTIONS);

const ensureRagGraphModal = () => {
    let modal = document.getElementById('rag-graph-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'rag-graph-modal';
    modal.className = 'modal-overlay hidden rag-detail-modal-overlay';
    modal.dataset.knowledgeModal = '1';
    modal.setAttribute('aria-hidden', 'true');
    PivotSafeHtml.setHtml(modal, buildGraphModalShellHtml({
        escapeAttr: window.Pivot.legacy.escapeRagAttr,
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        messages: {
            canvasTitle: '力导向关系图',
            closeLabel: '关闭',
            description: '查看实体关系、来源文档，并校准图谱节点与关系。',
            editEntityLabel: '校准实体',
            entitiesTitle: '实体节点',
            minConfidencePlaceholder: '最低可信度',
            qualityAllLabel: '全部质量',
            qualityLowLabel: '低可信',
            qualityOrphanLabel: '孤立实体',
            queryLabel: '查询图谱',
            queryPlaceholder: '查询职责、依赖、归属或影响路径',
            rebuildDocLabel: '重建本文档图谱',
            relationsTitle: '关系明细',
            searchLabel: '搜索',
            searchPlaceholder: '搜索实体、系统、部门、流程',
            statusActiveLabel: '已确认',
            statusAllLabel: '全部状态',
            statusPendingLabel: '待确认',
            title: '知识图谱',
            closeQueryLabel: '关闭查询结果',
            queryResultsTitle: '图谱路径查询'
        },
        relationFilterOptionsHtml: graphRelationFilterOptionsHtml(),
        typeFilterOptionsHtml: graphTypeFilterOptionsHtml()
    }));
    document.body.appendChild(modal);
    window.Pivot.moduleApi('rag.graphEvents').bindModal?.(modal);
    modal.addEventListener('click', (event) => {
        if (event.target === modal || event.target.closest('#rag-graph-close-btn')) {
            closeKnowledgeGraphModal();
            return;
        }
        if (event.target.closest('#rag-graph-overview-btn')) {
            loadGraphOverview().catch(e => showToast(e.message || '图谱概览加载失败', 'error'));
            return;
        }
        if (event.target.closest('#rag-graph-query-close-btn')) {
            const panel = document.getElementById('rag-graph-query-panel');
            if (panel) panel.hidden = true;
            return;
        }
        const chip = event.target.closest('.rag-graph-query-chip');
        if (chip) {
            handleGraphQueryEntityClick(chip).catch(e => showToast(e.message || '定位实体失败', 'error'));
            return;
        }
        const pathNode = event.target.closest('.rag-graph-path-node');
        if (pathNode) {
            handleGraphQueryNodeClick(pathNode).catch(e => showToast(e.message || '定位实体失败', 'error'));
            return;
        }
        const pathCard = event.target.closest('.rag-graph-path-card');
        if (pathCard && !event.target.closest('button')) {
            handleGraphQueryCardClick(pathCard).catch(e => showToast(e.message || '定位实体失败', 'error'));
            return;
        }
    });
    return modal;
};

const ensureRagGraphEditorModal = () => {
    let modal = document.getElementById('rag-graph-editor-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'rag-graph-editor-modal';
    modal.className = 'modal-overlay hidden rag-graph-editor-modal-overlay';
    modal.dataset.knowledgeModal = '1';
    modal.setAttribute('aria-hidden', 'true');
    PivotSafeHtml.setHtml(modal, buildGraphEditorModalShellHtml({
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        messages: {
            closeLabel: '关闭',
            title: '实体校准'
        }
    }));
    document.body.appendChild(modal);
    modal.addEventListener('click', (event) => {
        if (event.target === modal || event.target.closest('#rag-graph-editor-close-btn')) {
            closeKnowledgeGraphEditorModal();
        }
    });
    return modal;
};

const renderGraphSummary = (summary = {}) => {
    const el = document.getElementById('rag-graph-summary');
    if (!el) return;
    PivotSafeHtml.setHtml(el, buildGraphSummaryHtml(summary, {
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        graphTypeLabel,
        labels: {
            entities: '实体',
            relations: '关系',
            mentions: '提及',
            orphans: '孤立',
            pending: '待确认',
            quality: '质量分'
        }
    }));
};

const renderGraphEntities = (payload = {}) => {
    const list = document.getElementById('rag-graph-entities');
    const count = document.getElementById('rag-graph-entity-count');
    const entities = Array.isArray(payload.data) ? payload.data : [];
    ragGraphState.entities = entities;
    ragGraphState.entityTotal = Number(payload.total ?? entities.length);
    ragGraphState.entityTotalCapped = payload.totalCapped === true;
    if (count) count.textContent = `${ragGraphState.entityTotal}${ragGraphState.entityTotalCapped ? '+' : ''}`;
    if (!list) return;
    PivotSafeHtml.setHtml(list, buildGraphEntitiesHtml(entities, {
        escapeAttr: window.Pivot.legacy.escapeRagAttr,
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        buildGraphNodeTooltip,
        graphTypeLabel,
        selectedEntityId: ragGraphState.selectedEntityId,
        messages: {
            emptyHtml: '<div class="rag-debug-empty">暂无实体</div>',
            describeEntityMeta: (entity, getTypeLabel, escapeHtml) => entity.countsUnavailable
                ? `<b>${escapeHtml(getTypeLabel(entity.type))}</b> · 统计暂不可用`
                : `<b>${escapeHtml(getTypeLabel(entity.type))}</b> · 提及 ${Number(entity.mention_count || 0)}${entity.mention_count_capped ? '+' : ''} · 关系 ${Number(entity.relation_count || 0)}${entity.relation_count_capped ? '+' : ''}`,
            formatConfidence: (entity) => `可信度 ${Number(entity.confidence || 0).toFixed(2)}`
        }
    }));
};

const renderGraphCanvas = (graph = {}, { overview = false, total = 0, totalCapped = false } = {}) => {
    const el = document.getElementById('rag-graph-canvas');
    if (!el) return;
    disconnectGraphNetwork?.();
    hideGraphNodeTooltip();
    const restoreNodeFocus = el.contains(document.activeElement) && document.activeElement.matches('.rag-graph-map-node:focus-visible');
    const editEntityBtn = document.getElementById('rag-graph-edit-entity-btn');
    const overviewBtn = document.getElementById('rag-graph-overview-btn');
    if (overviewBtn?.classList.toggle('hidden', overview || !ragGraphState.selectedEntity) && overviewBtn === document.activeElement) {
        document.getElementById('rag-graph-close-btn')?.focus({ preventScroll: true });
    }
    const { hasNodes, html, edges } = buildGraphCanvasMarkup(graph, {
        centerId: overview ? 0 : Number(graph.center?.id || ragGraphState.selectedEntityId),
        escapeAttr: window.Pivot.legacy.escapeRagAttr,
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        buildGraphNodeTooltip,
        getGraphNodeName,
        graphRelationLabel,
        graphTypeLabel,
        messages: {
            describeFooterCounts: (nodeCount, edgeCount) => `显示 ${nodeCount} 个节点 / ${edgeCount} 条关系`,
            describeNodeMeta: ({ isCenter, relationCount }) => (isCenter ? '中心实体' : `${relationCount} 条关系`),
            emptyHtml: overview
                ? '<div class="rag-debug-empty">当前筛选下暂无关系。可调整筛选，或从实体列表选择一个实体。</div>'
                : '<div class="rag-debug-empty">选择一个实体查看关系地图</div>',
            footerScope: overview ? `关系概览 · 共 ${total}${totalCapped ? '+' : ''} 条，最多展示 ${RAG_GRAPH_OVERVIEW_LIMIT} 条`
                : graph.partial ? '二跳展开超时，当前仅显示直接关系。重新选择实体可重试。'
                    : `当前实体两跳范围 · 最多 ${RAG_GRAPH_RELATION_LIMIT} 条关系`,
            mapAriaLabel: '关系地图视图控制'
        }
    });
    if (!hasNodes) {
        editEntityBtn?.classList.add('hidden');
        PivotSafeHtml.setHtml(el, html);
        return;
    }
    editEntityBtn?.classList.toggle('hidden', !ragGraphState.selectedEntity || ragGraphState.selectedEntity.can_edit === false);
    PivotSafeHtml.setHtml(el, html);
    disconnectGraphNetwork = window.Pivot.ragGraphUi.observeGraphNetwork(el, edges);
    resetGraphMapView();
    if (restoreNodeFocus) el.querySelector('.rag-graph-map-node.center')?.focus({ preventScroll: true });
};

const renderGraphRelations = (payload = {}) => {
    const list = document.getElementById('rag-graph-relations');
    const count = document.getElementById('rag-graph-relation-count');
    const relations = Array.isArray(payload.data) ? payload.data : [];
    ragGraphState.relations = relations;
    if (count) count.textContent = `${Number(payload.total || relations.length)}${payload.totalCapped === true ? '+' : ''}`;
    if (!list) return;
    PivotSafeHtml.setHtml(list, buildGraphRelationsHtml(relations, {
        escapeAttr: window.Pivot.legacy.escapeRagAttr,
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        buildGraphRelationTooltip,
        graphRelationLabel,
        messages: {
            confirmLabel: '确认',
            deleteLabel: '删除',
            describeSource: (row) => `来源：${row.doc_name || '知识图谱'}${Number(row.evidence_count || 0) ? ` · 证据 ${Number(row.evidence_count)}` : ''}${row.origin ? ` · ${row.origin === 'manual' ? '人工校准' : '自动抽取'}` : ''}`,
            editLabel: '编辑',
            emptyHtml: '<div class="rag-debug-empty">暂无关系</div>',
            formatConfidence: (row) => `可信度 ${Number(row.confidence || 0).toFixed(2)}`,
            statusLabel: (value) => graphStatusLabel(value)
        }
    }));
};

const loadGraphSummary = async () => {
    const current = beginGraphRequest('summary');
    if (!current()) return null;
    const docId = document.getElementById('rag-graph-modal')?.dataset?.docId || '';
    const params = new URLSearchParams();
    if (docId) params.set('docId', docId);
    const panel = document.getElementById('rag-graph-summary');
    panel.textContent = '正在统计图谱…';
    const addRetry = () => {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn-secondary';
        retry.textContent = '重试统计';
        retry.addEventListener('click', () => { if (current()) void loadGraphSummary(); }, { once: true });
        panel.appendChild(retry);
    };
    let data;
    try {
        data = await fetchKnowledgeJson(`${API_BASE}/rag/graph/summary${params.toString() ? `?${params}` : ''}`, { headers: authHeaders() });
        if (data?.entities == null || data.relations == null) throw new Error('图谱统计不完整');
    } catch {
        if (!current()) return null;
        panel.textContent = '图谱统计暂不可用。';
        addRetry();
        return null;
    }
    if (!current()) return null;
    if (data.doc?.name && docId) {
        const title = document.getElementById('rag-graph-modal-title');
        if (title) title.textContent = `知识图谱 · ${data.doc.name}`;
    }
    if (docId) {
        ragGraphState.scopedDocCanEdit = data.doc?.can_edit !== false;
        document.getElementById('rag-graph-rebuild-doc-btn')?.classList.toggle('hidden', data.doc?.can_edit === false);
    }
    renderGraphSummary(data);
    if (data.partial === true) addRetry();
    return data;
};

const loadGraphEntities = async () => {
    const current = beginGraphRequest('entities');
    if (!current()) return null;
    const { query, type, quality } = getGraphEntityFilters();
    const params = new URLSearchParams({ limit: '80' });
    const docId = document.getElementById('rag-graph-modal')?.dataset?.docId || '';
    if (query) params.set('query', query);
    if (type) params.set('type', type);
    if (quality) params.set('quality', quality);
    if (docId) params.set('docId', docId);
    const res = await apiFetch(`${API_BASE}/rag/graph/entities?${params}`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!current()) return null;
    if (!res.ok || data.error) throw new Error(data.error || '实体加载失败');
    renderGraphEntities(data);
    return data;
};

const loadGraphRelations = async (entityId = ragGraphState.selectedEntityId) => {
    const current = beginGraphRequest('relations');
    if (!current()) return null;
    const { status, relationType, minConfidence } = getGraphRelationFilters();
    const docId = document.getElementById('rag-graph-modal')?.dataset?.docId || '';
    const params = new URLSearchParams({ limit: String(RAG_GRAPH_OVERVIEW_LIMIT) });
    if (entityId) params.set('entityId', entityId);
    if (status) params.set('status', status);
    if (relationType) params.set('relationType', relationType);
    if (minConfidence) params.set('minConfidence', minConfidence);
    if (docId) params.set('docId', docId);
    const res = await apiFetch(`${API_BASE}/rag/graph/relations?${params}`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!current()) return null;
    if (!res.ok || data.error) throw new Error(data.error || '关系加载失败');
    if (!entityId && ragGraphState.selectedEntityId) return null;
    renderGraphRelations(data);
    if (!entityId) {
        const relations = Array.isArray(data.data) ? data.data : [];
        const nodes = new Map();
        for (const row of relations) {
            nodes.set(Number(row.source_entity_id), { id: row.source_entity_id, name: row.source_name, type: row.source_type });
            nodes.set(Number(row.target_entity_id), { id: row.target_entity_id, name: row.target_name, type: row.target_type });
        }
        renderGraphCanvas({ nodes: [...nodes.values()], relations }, { overview: true, total: Number(data.total ?? relations.length), totalCapped: data.totalCapped === true });
    }
    return data;
};

const loadGraphOverview = async () => {
    ragGraphEntitySelectSequence += 1;
    ragGraphState.selectedEntityId = null;
    ragGraphState.selectedEntity = null;
    renderGraphEntities({ data: ragGraphState.entities, total: ragGraphState.entityTotal, totalCapped: ragGraphState.entityTotalCapped });
    return loadGraphRelations(null);
};

const refreshGraphSearch = async () => {
    ragGraphEntitySelectSequence += 1;
    const payload = await loadGraphEntities();
    if (!payload) return null;
    const firstEntity = payload.data?.[0];
    if (firstEntity) await window.Pivot.legacy.selectKnowledgeGraphEntity(firstEntity.id);
    else {
        ragGraphState.selectedEntityId = null;
        ragGraphState.selectedEntity = null;
        renderGraphCanvas({});
        renderGraphRelations({ data: [], total: 0 });
    }
    return payload;
};

const handleGraphQueryEntityClick = async (chip) => {
    const entityId = Number.parseInt(chip.dataset.entityId, 10);
    const entityName = chip.dataset.entityName?.trim();
    if (Number.isSafeInteger(entityId) && entityId > 0) {
        await window.Pivot.legacy.selectKnowledgeGraphEntity(entityId);
        showToast(`已在图谱中定位到实体「${entityName || entityId}」`);
        return;
    }
    if (entityName) {
        const found = (ragGraphState.entities || []).find(e => e.name === entityName);
        if (found) {
            await window.Pivot.legacy.selectKnowledgeGraphEntity(found.id);
            showToast(`已在图谱中定位到实体「${entityName}」`);
        } else {
            const searchInput = document.getElementById('rag-graph-search');
            if (searchInput) {
                searchInput.value = entityName;
                await refreshGraphSearch();
                showToast(`已按「${entityName}」筛选实体`);
            }
        }
    }
};

const handleGraphQueryNodeClick = async (nodeBtn) => {
    const entityName = nodeBtn.dataset.entityName?.trim();
    if (!entityName) return;
    const found = (ragGraphState.entities || []).find(e => e.name === entityName);
    if (found) {
        await window.Pivot.legacy.selectKnowledgeGraphEntity(found.id);
        showToast(`已在图谱中定位到实体「${entityName}」`);
    } else {
        const searchInput = document.getElementById('rag-graph-search');
        if (searchInput) {
            searchInput.value = entityName;
            await refreshGraphSearch();
            showToast(`已按「${entityName}」搜索实体`);
        }
    }
};

const handleGraphQueryCardClick = async (card) => {
    const sourceName = card.dataset.source?.trim();
    if (!sourceName) return;
    const found = (ragGraphState.entities || []).find(e => e.name === sourceName);
    if (found) {
        await window.Pivot.legacy.selectKnowledgeGraphEntity(found.id);
        showToast(`已在图谱中定位到起点实体「${sourceName}」`);
    }
};

const renderGraphQueryResult = (result = {}) => {
    const panel = document.getElementById('rag-graph-query-panel');
    const el = document.getElementById('rag-graph-query-results');
    const countsEl = document.getElementById('rag-graph-query-counts');
    if (!el) return;

    const query = String(result.query || '').trim();
    if (!query) {
        if (panel) panel.hidden = true;
        PivotSafeHtml.setHtml(el, '');
        if (countsEl) PivotSafeHtml.setHtml(countsEl, '');
        return;
    }

    const entities = Array.isArray(result.entities) ? result.entities : [];
    const paths = Array.isArray(result.paths) ? result.paths : [];

    if (countsEl) {
        PivotSafeHtml.setHtml(countsEl, `
            <span class="rag-graph-query-count-badge is-entity">实体 ${entities.length}</span>
            <span class="rag-graph-query-count-badge is-path">路径 ${paths.length}</span>
        `);
    }

    const buildQueryResult = window.Pivot?.ragGraphRender?.buildGraphQueryResultHtml || buildGraphQueryResultHtml;
    PivotSafeHtml.setHtml(el, buildQueryResult(result, {
        escapeAttr: window.Pivot.legacy.escapeRagAttr,
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        graphRelationLabel,
        graphTypeLabel,
        messages: {
            defaultPathHint: '已找到关联关系路径，点击节点或路径可在画布中定位。',
            defaultSource: '知识图谱',
            emptyPath: '未找到明确关系路径',
            entityLabel: '实体 ',
            hintLabel: '',
            pathLabel: '路径 '
        }
    }));

    if (panel) panel.hidden = false;
};

function resetGraphFiltersForScopeSwitch() {
    ragGraphState.relationStatus = 'active';
    ragGraphState.relationType = '';
    ragGraphState.minConfidence = '';
    ragGraphState.qualityFilter = '';
    const resets = [
        ['rag-graph-search', ''], ['rag-graph-type', ''], ['rag-graph-quality', ''],
        ['rag-graph-relation-status', 'active'], ['rag-graph-relation-type', ''], ['rag-graph-min-confidence', ''],
        ['rag-graph-query', '']
    ];
    resets.forEach(([id, value]) => {
        const el = document.getElementById(id);
        if (el) el.value = value;
    });
    renderGraphQueryResult({ query: '' });
}

window.Pivot.legacy.openKnowledgeGraph = async (docId = null) => {
    const modal = ensureRagGraphModal();
    const normalizedDocId = Number.parseInt(docId, 10);
    const scopedDocId = Number.isSafeInteger(normalizedDocId) && normalizedDocId > 0 ? normalizedDocId : null;
    const nextDocKey = scopedDocId ? String(scopedDocId) : '';
    if ((modal.dataset.docId || '') !== nextDocKey) {
        resetGraphFiltersForScopeSwitch();
    }
    ragGraphAccountKey = typeof currentUser !== 'undefined' && currentUser?.id ? String(currentUser.id) : '';
    const scopedDoc = scopedDocId ? getCachedKnowledgeDoc(scopedDocId) : null;
    modal.dataset.docId = nextDocKey;
    const title = document.getElementById('rag-graph-modal-title');
    const description = document.getElementById('rag-graph-modal-description');
    if (title) title.textContent = scopedDocId ? `知识图谱 · ${scopedDoc?.name || '当前文档'}` : '知识图谱';
    if (description) {
        description.textContent = scopedDocId
            ? '仅显示当前文档抽取出的实体、关系与来源，可重建本文档图谱。'
            : '查看全部知识库中的实体关系、来源文档，并校准图谱节点与关系。';
    }
    ragGraphState.selectedEntityId = null;
    ragGraphState.selectedEntity = null;
    setKnowledgeGraphRestoreState(true, scopedDocId || '');
    const canRebuildScopedDoc = Boolean(scopedDoc) && scopedDoc.can_edit !== false && scopedDoc.read_only !== true;
    ragGraphState.scopedDocCanEdit = canRebuildScopedDoc;
    document.getElementById('rag-graph-rebuild-doc-btn')?.classList.toggle('hidden', !canRebuildScopedDoc);
    const view = ++ragGraphViewSequence;
    ragGraphEntitySelectSequence += 1;
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#rag-graph-close-btn' });
    try {
        renderGraphEntities({ data: [], total: 0 });
        renderGraphRelations({ data: [], total: 0 });
        renderGraphCanvas({});
        document.getElementById('rag-graph-summary').textContent = '正在加载图谱…';
        // 先让实体列表和地图可用，避免三路大查询同时竞争数据库。
        const lists = await Promise.allSettled([loadGraphEntities(), loadGraphRelations(null)]);
        if (!isGraphViewCurrent(view)) return;
        const failed = lists.find(result => result.status === 'rejected');
        if (failed) {
            setKnowledgeGraphRestoreState(false);
            showToast(failed.reason?.message || '知识图谱加载失败', 'error');
        }
        await loadGraphSummary();
    } catch (e) {
        if (!isGraphViewCurrent(view)) return;
        setKnowledgeGraphRestoreState(false);
        showToast(e.message || '知识图谱加载失败', 'error');
    }
};

window.Pivot.legacy.selectKnowledgeGraphEntity = async (entityId) => {
    if (!isGraphViewCurrent(ragGraphViewSequence)) return;
    const safeId = Number(entityId);
    if (!Number.isSafeInteger(safeId) || safeId <= 0) {
        ragGraphState.selectedEntityId = null;
        ragGraphState.selectedEntity = null;
        renderGraphCanvas({});
        await loadGraphRelations();
        return;
    }
    const seq = ++ragGraphEntitySelectSequence;
    ragGraphRequests.set('relations', (ragGraphRequests.get('relations') || 0) + 1);
    ragGraphState.selectedEntityId = safeId;
    renderGraphEntities({ data: ragGraphState.entities, total: ragGraphState.entityTotal, totalCapped: ragGraphState.entityTotalCapped });
    try {
        const { status, relationType, minConfidence } = getGraphRelationFilters();
        const graphParams = new URLSearchParams({ depth: '2', limit: String(RAG_GRAPH_RELATION_LIMIT) });
        const docId = document.getElementById('rag-graph-modal')?.dataset?.docId || '';
        if (status) graphParams.set('status', status);
        if (relationType) graphParams.set('relationType', relationType);
        if (minConfidence) graphParams.set('minConfidence', minConfidence);
        if (docId) graphParams.set('docId', docId);
        const graphRes = await apiFetch(`${API_BASE}/rag/graph/entities/${safeId}?${graphParams}`, { headers: authHeaders() });
        const graph = await graphRes.json().catch(() => ({}));
        if (seq !== ragGraphEntitySelectSequence) return;
        if (!graphRes.ok || graph.error) throw new Error(graph.error || '实体关系加载失败');
        ragGraphState.selectedEntity = graph.center || null;
        renderGraphCanvas(graph);
        renderGraphRelations({ data: graph.relations || [], total: (graph.relations || []).length });
    } catch (e) {
        if (seq !== ragGraphEntitySelectSequence) return;
        ragGraphState.selectedEntity = null;
        document.getElementById('rag-graph-edit-entity-btn')?.classList.add('hidden');
        showToast(e.message || '实体关系加载失败', 'error');
    }
};

window.Pivot.legacy.showKnowledgeGraphEntityEditor = (entity) => {
    if (!entity || entity.can_edit === false) return showToast('仅实体所有者可校准该实体', 'info');
    const modal = ensureRagGraphEditorModal();
    const title = modal.querySelector('#rag-graph-editor-title');
    const subtitle = modal.querySelector('#rag-graph-editor-subtitle');
    const body = modal.querySelector('#rag-graph-editor-body');
    if (!body) return;
    if (title) title.textContent = '实体校准';
    if (subtitle) subtitle.textContent = `#${Number(entity.id)} · ${graphTypeLabel(entity.type)}`;
    const mergeCandidates = ragGraphState.entities
        .filter(item => Number(item.id) !== Number(entity.id))
        .slice(0, 80);
    PivotSafeHtml.setHtml(body, buildGraphEntityEditorHtml(entity, {
        escapeAttr: window.Pivot.legacy.escapeRagAttr,
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        graphTypeLabel,
        mergeCandidates,
        typeOptionsHtml: graphTypeOptionsHtml(entity.type || 'concept'),
        messages: {
            aliasesLabel: '别名',
            descriptionLabel: '描述',
            mergeLabel: '合并实体',
            mergeTargetLabel: '合并到实体 ID',
            nameLabel: '实体名称',
            freezeLabel: '冻结人工校准，后续自动抽取不覆盖',
            saveLabel: '保存实体',
            typeLabel: '实体类型'
        }
    }));
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#rag-graph-edit-name' });
};

window.Pivot.legacy.saveKnowledgeGraphEntity = async (entityId) => {
    const view = ragGraphViewSequence;
    if (ragGraphState.selectedEntity && Number(ragGraphState.selectedEntity.id) === Number(entityId) && ragGraphState.selectedEntity.can_edit === false) {
        return showToast('仅实体所有者可校准该实体', 'info');
    }
    const payload = {
        name: document.getElementById('rag-graph-edit-name')?.value,
        type: document.getElementById('rag-graph-edit-type')?.value,
        description: document.getElementById('rag-graph-edit-description')?.value,
        aliases: document.getElementById('rag-graph-edit-aliases')?.value,
        frozen: document.getElementById('rag-graph-edit-frozen')?.checked === true
    };
    const res = await apiFetch(`${API_BASE}/rag/graph/entities/${entityId}`, {
        method: 'PUT',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || '实体保存失败');
    if (!isGraphViewCurrent(view)) return;
    showToast('实体已保存');
    await loadGraphSummary();
    await loadGraphEntities();
    await window.Pivot.legacy.selectKnowledgeGraphEntity(entityId);
    closeKnowledgeGraphEditorModal();
};

window.Pivot.legacy.mergeKnowledgeGraphEntity = async (sourceEntityId) => {
    const view = ragGraphViewSequence;
    if (ragGraphState.selectedEntity && Number(ragGraphState.selectedEntity.id) === Number(sourceEntityId) && ragGraphState.selectedEntity.can_edit === false) {
        return showToast('仅实体所有者可合并该实体', 'info');
    }
    const targetEntityId = Number(document.getElementById('rag-graph-merge-target')?.value || 0);
    if (!targetEntityId || Number(targetEntityId) === Number(sourceEntityId)) return showToast('请输入有效的目标实体 ID', 'error');
    const confirmed = await ragConfirm('合并知识图谱实体', `确定将实体 ${sourceEntityId} 合并到 ${targetEntityId} 吗？`);
    if (!confirmed || !isGraphViewCurrent(view)) return;
    const res = await apiFetch(`${API_BASE}/rag/graph/entities/merge`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceEntityId, targetEntityId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || '实体合并失败');
    if (!isGraphViewCurrent(view)) return;
    showToast('实体已合并');
    await loadGraphSummary();
    await loadGraphEntities();
    await window.Pivot.legacy.selectKnowledgeGraphEntity(targetEntityId);
    closeKnowledgeGraphEditorModal();
};

window.Pivot.legacy.editKnowledgeGraphRelation = async (relationId) => {
    const relation = ragGraphState.relations.find(item => Number(item.id) === Number(relationId));
    if (!relation) return;
    if (relation.can_edit === false) return showToast('仅关系所有者可校准该关系', 'info');
    window.Pivot.legacy.showKnowledgeGraphRelationEditor(relation);
};

window.Pivot.legacy.showKnowledgeGraphRelationEditor = (relation) => {
    if (!relation) return;
    const modal = ensureRagGraphEditorModal();
    const title = modal.querySelector('#rag-graph-editor-title');
    const subtitle = modal.querySelector('#rag-graph-editor-subtitle');
    const body = modal.querySelector('#rag-graph-editor-body');
    if (!body) return;
    if (title) title.textContent = '关系校准';
    if (subtitle) subtitle.textContent = `#${Number(relation.id)} · 可信度 ${Number(relation.confidence || 0).toFixed(2)}`;
    PivotSafeHtml.setHtml(body, buildGraphRelationEditorHtml(relation, {
        escapeAttr: window.Pivot.legacy.escapeRagAttr,
        escapeHtml: window.Pivot.legacy.escapeRagHtml,
        messages: {
            cancelLabel: '取消',
            descriptionLabel: '关系描述',
            saveLabel: '保存关系',
            sourceLabel: '起点',
            stanceLabel: '证据立场',
            targetLabel: '终点',
            typeLabel: '关系类型',
            freezeLabel: '冻结人工校准，后续自动抽取不覆盖'
        },
        relationOptionsHtml: graphRelationOptionsHtml(relation.relation_type || 'related_to')
    }));
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#rag-graph-edit-relation-type' });
};

window.Pivot.legacy.saveKnowledgeGraphRelation = async (relationId) => {
    const view = ragGraphViewSequence;
    const relation = ragGraphState.relations.find(item => Number(item.id) === Number(relationId));
    if (!relation) return;
    if (relation.can_edit === false) return showToast('仅关系所有者可校准该关系', 'info');
    const relationType = document.getElementById('rag-graph-edit-relation-type')?.value || relation.relation_type || 'related_to';
    const description = document.getElementById('rag-graph-edit-relation-description')?.value ?? relation.description;
    const stance = document.getElementById('rag-graph-edit-relation-stance')?.value || 'supports';
    const frozen = document.getElementById('rag-graph-edit-relation-frozen')?.checked === true;
    const res = await apiFetch(`${API_BASE}/rag/graph/relations/${relationId}`, {
        method: 'PUT',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ relationType, description, confidence: relation.confidence, frozen, stance })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || '关系保存失败');
    if (!isGraphViewCurrent(view)) return;
    showToast('关系已保存');
    await loadGraphSummary();
    if (ragGraphState.selectedEntityId) await window.Pivot.legacy.selectKnowledgeGraphEntity(ragGraphState.selectedEntityId);
    else await loadGraphRelations();
    closeKnowledgeGraphEditorModal();
};

window.Pivot.legacy.confirmKnowledgeGraphRelation = async (relationId) => {
    const view = ragGraphViewSequence;
    const relation = ragGraphState.relations.find(item => Number(item.id) === Number(relationId));
    if (relation?.can_edit === false) return showToast('仅关系所有者可确认该关系', 'info');
    const res = await apiFetch(`${API_BASE}/rag/graph/relations/${relationId}/confirm`, { method: 'POST', headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || '关系确认失败');
    if (!isGraphViewCurrent(view)) return;
    showToast('关系已确认');
    await loadGraphSummary();
    if (ragGraphState.selectedEntityId) await window.Pivot.legacy.selectKnowledgeGraphEntity(ragGraphState.selectedEntityId);
    else await loadGraphRelations();
};

window.Pivot.legacy.deleteKnowledgeGraphRelation = async (relationId) => {
    const view = ragGraphViewSequence;
    const relation = ragGraphState.relations.find(item => Number(item.id) === Number(relationId));
    if (relation?.can_edit === false) return showToast('仅关系所有者可删除该关系', 'info');
    const confirmed = await ragConfirm('删除知识图谱关系', '确定删除该关系吗？');
    if (!confirmed || !isGraphViewCurrent(view)) return;
    const res = await apiFetch(`${API_BASE}/rag/graph/relations/${relationId}`, { method: 'DELETE', headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || '关系删除失败');
    if (!isGraphViewCurrent(view)) return;
    showToast('关系已删除');
    await loadGraphSummary();
    if (ragGraphState.selectedEntityId) await window.Pivot.legacy.selectKnowledgeGraphEntity(ragGraphState.selectedEntityId);
    else await loadGraphRelations();
};

document.addEventListener('pivot:app-shown', () => {
    const nextAccount = typeof currentUser !== 'undefined' && currentUser?.id ? String(currentUser.id) : '';
    if (nextAccount !== ragGraphAccountKey) {
        ragGraphAccountKey = nextAccount;
        closeKnowledgeGraphModal();
        resetGraphFiltersForScopeSwitch();
    }
});

window.Pivot.legacy.rebuildKnowledgeGraphForDoc = async () => {
    const view = ragGraphViewSequence;
    const docId = document.getElementById('rag-graph-modal')?.dataset?.docId;
    if (!docId) return;
    if (ragGraphState.scopedDocCanEdit === false) return showToast('仅文档所有者可重建本文档图谱', 'info');
    const res = await apiFetch(`${API_BASE}/rag/graph/docs/${docId}/rebuild`, { method: 'POST', headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || '图谱重建失败');
    showToast(`图谱已重建：实体 ${data.entities || 0}，关系 ${data.relations || 0}`);
    if (isGraphViewCurrent(view)) await window.Pivot.legacy.openKnowledgeGraph(docId);
};

window.Pivot.legacy.debugKnowledgeGraphQuery = async () => {
    const current = beginGraphRequest('query');
    if (!current()) return;
    const query = document.getElementById('rag-graph-query')?.value?.trim() || '';
    if (!query) {
        renderGraphQueryResult({ query: '' });
        return;
    }
    const params = new URLSearchParams({ query, entityLimit: '6', relationLimit: '12' });
    const docId = document.getElementById('rag-graph-modal')?.dataset?.docId || '';
    if (docId) params.set('docId', docId);
    const res = await apiFetch(`${API_BASE}/rag/graph/query?${params}`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!current()) return;
    if (!res.ok || data.error) throw new Error(data.error || '图谱查询失败');
    ragGraphState.queryDebug = data;
    renderGraphQueryResult(data);
};
