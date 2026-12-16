// Split from rag.js.
/* eslint-disable no-undef */
const {
    RAG_ICONS,
    escapeRagHtml,
    formatRagDateToCN,
    formatRagSize
} = window.Pivot?.ragFormat || {};

const {
    escapeAttr: escapeRagAttr = (value) => String(value ?? '')
} = window.Pivot?.html || window.Pivot.legacy.PivotSafeHtml || {};

const {
    buildGraphCanvasMarkup,
    buildGraphEditorModalShellHtml,
    buildGraphEntitiesHtml,
    buildGraphEntityEditorHtml,
    buildGraphNodeTooltip,
    buildGraphModalShellHtml,
    buildGraphQueryResultHtml,
    buildGraphRelationFilterOptionsHtml,
    buildGraphRelationOptionsHtml,
    buildGraphRelationTooltip,
    buildGraphRelationEditorHtml,
    buildGraphRelationsHtml,
    buildGraphTypeFilterOptionsHtml,
    buildGraphTypeOptionsHtml,
    buildGraphSummaryHtml,
    getGraphNodeName,
    graphRelationLabel: graphRelationLabelText = (value) => String(value ?? ''),
    graphTypeLabel: graphTypeLabelText = (value) => String(value ?? ''),
    graphStatusLabel: graphStatusLabelText = (value) => String(value ?? '')
} = window.Pivot?.ragGraphRender || {};

const {
    clampGraphZoom = (scale, minZoom, maxZoom) => Math.min(maxZoom, Math.max(minZoom, scale))
} = window.Pivot?.ragGraphLayout || {};

const {
    cancelGraphNodeTooltipHide: cancelGraphNodeTooltipHideUi = () => { },
    ensureGraphMapView: ensureGraphMapViewState = (graphState) => {
        if (!graphState.mapView) {
            graphState.mapView = {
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
            };
        }
        return graphState.mapView;
    },
    hideGraphNodeTooltip: hideGraphNodeTooltipUi = () => { },
    moveGraphMapPan: moveGraphMapPanUi = () => false,
    positionGraphNodeTooltip: positionGraphNodeTooltipUi = () => { },
    resetGraphMapView: resetGraphMapViewUi = () => { },
    scheduleGraphNodeTooltipHide: scheduleGraphNodeTooltipHideUi = () => { },
    showGraphNodeTooltip: showGraphNodeTooltipUi = () => { },
    startGraphMapPan: startGraphMapPanUi = () => false,
    stopGraphMapPan: stopGraphMapPanUi = () => false,
    zoomGraphMap: zoomGraphMapUi = () => { },
    zoomGraphMapByAction: zoomGraphMapByActionUi = () => { }
} = window.Pivot?.ragGraphUi || {};

const getRagStatusLabel = (status) => {
    if (status === 'ready') return '就绪';
    if (status === 'lexical_ready') return '关键词就绪';
    if (status === 'processing') return '处理中';
    if (status === 'error') return '失败';
    return status || '-';
};

function knowledgeProgressLabel(doc) {
    const progress = doc.ocr_progress;
    if (progress?.indexPercent != null) return `${Number(progress.indexPercent)}%`;
    if (progress) return `${Number(progress.processed)}/${Number(progress.total)} 页`;
    if (doc.index_job_status) return '—';
    return `${Number(doc.progress || (['ready', 'lexical_ready'].includes(doc.status) ? 100 : 0))}%`;
}

function knowledgeProcessingLabel(doc) {
    if (doc.index_job_status === 'paused') return '已暂停';
    if (doc.index_job_status === 'queued') return '排队中';
    if (doc.index_job_status === 'retry_wait') return '待重试';
    if (doc.ocr_progress?.indexPercent != null) return '索引中';
    if (doc.ocr_progress?.retry) return '识别重试';
    if (doc.ocr_progress) return '识别中';
    if (doc.index_job_status === 'running') return '处理中';
    if (doc.graph_repair_status === 'failed') return '图谱待重试';
    if (doc.graph_repair_status === 'pending') return '图谱补建中';
    if (doc.graph_repair_status === 'unknown') return '图谱待核对';
    return String(doc.error_message || '').startsWith('正文未完整索引') ? '部分就绪' : getRagStatusLabel(doc.status);
}

function knowledgeStatusClass(doc) {
    if (doc.index_job_status || doc.graph_repair_status === 'pending') return 'processing';
    if (doc.graph_repair_status === 'failed') return 'error';
    return ['ready', 'lexical_ready', 'processing', 'error'].includes(doc.status) ? doc.status : '';
}

const renderRagActions = (doc) => {
    const buttons = [];
    const canEdit = doc.can_edit !== false && doc.read_only !== true;
    const canDelete = typeof doc.can_delete === 'boolean' ? doc.can_delete : canEdit;
    buttons.push(`<button type="button" class="btn-secondary rag-detail-btn" data-rag-id="${doc.id}" title="查看文档详情">详情</button>`);
    if (canEdit) {
        buttons.push(`<button type="button" class="btn-secondary rag-doc-meta-btn" data-rag-id="${doc.id}" title="整理专题库和标签">整理</button>`);
    }
    if (Number(doc.chunk_count || 0) > 0) {
        buttons.push(`<button type="button" class="btn-secondary rag-doc-graph-btn" data-rag-id="${doc.id}" title="查看文档知识图谱">图谱</button>`);
    }
    if (canEdit) {
        const coverage = doc.extraction_coverage_json && typeof doc.extraction_coverage_json === 'object' ? doc.extraction_coverage_json : {};
        if (!doc.index_job_status && (coverage.truncated || coverage.omittedPages?.length || coverage.failedPages?.length)) {
            buttons.push(`<button type="button" class="btn-secondary rag-resume-ocr-btn" data-rag-id="${doc.id}" title="继续处理未完成的文档内容">续处理</button>`);
        }
        if (!doc.index_job_status && /\.pdf$/i.test(String(doc.name || '')) && Number(coverage.processedPages || 0) > 0) {
            buttons.push(`<button type="button" class="btn-secondary rag-refresh-ocr-location-btn" data-rag-id="${doc.id}" title="为旧扫描页补充引用定位坐标">补充定位</button>`);
        }
        const reason = doc.status === 'processing' || doc.index_job_status ? '文档正在处理，请稍后再试'
            : !doc.source_path ? '缺少原文件，请重新上传文档' : '';
        const reindexTitle = reason || '重建文档索引';
        buttons.push(`<button type="button" class="btn-secondary rag-reindex-btn" data-rag-id="${doc.id}" title="${reindexTitle}"${reason ? ' disabled' : ' data-reindex-eligible'}>重建</button>`);
    }
    if (canDelete) {
        buttons.push(`<button type="button" class="btn-danger rag-delete-btn" data-rag-id="${doc.id}" title="从知识库移除文档">删除</button>`);
    }
    return buttons.join('');
};

let ragStatusRefreshTimer = null;

let ragDocsPage = 1;

const RAG_DOCS_PAGE_SIZE_OPTIONS = [15, 50, 100];

let ragDocsPageSize = 15;

const shouldAutoRefreshRagDocs = () => {
    const panel = document.getElementById('knowledge-workbench-modal');
    return Boolean(
        panel && !panel.classList.contains('hidden')
        && document.body?.dataset?.activeWorkspace === 'knowledge'
        && window.Pivot?.legacy?.currentUser?.id
    );
};

function stopRagStatusRefresh() {
    clearTimeout(ragStatusRefreshTimer);
    ragStatusRefreshTimer = null;
}

const scheduleRagStatusRefresh = (docs) => {
    stopRagStatusRefresh();
    if (!Array.isArray(docs) || !docs.some(doc => doc.status === 'processing' || doc.index_job_status || doc.graph_repair_status === 'pending')) return;
    if (!shouldAutoRefreshRagDocs()) return;
    ragStatusRefreshTimer = setTimeout(() => {
        ragStatusRefreshTimer = null;
        if (shouldAutoRefreshRagDocs()) window.Pivot.legacy.loadKnowledgeDocs(ragDocsPage, { background: true });
    }, 3000);
};

const ragConfirm = (title, message) => window.Pivot.legacy.showConfirm?.(title, message) || Promise.resolve(false);

async function performRagGraphWrite(button, action, fallback) {
    if (button.disabled) return;
    button.disabled = true;
    try { await action(); }
    catch (error) { showToast(error.message || fallback, 'error'); }
    finally { if (button.isConnected) button.disabled = false; }
}

// 弹窗可能由其他模块先打开，提前把返回焦点交给收起后仍可见的菜单标题。
document.addEventListener('click', event => {
    const summary = event.target.closest?.('.knowledge-action-menu > summary');
    document.querySelectorAll('.knowledge-action-menu[open]').forEach(menu => {
        if (menu.contains(summary)) return;
        if (menu.contains(event.target)) menu.querySelector('summary').focus({ preventScroll: true });
        menu.open = false;
    });
}, true);

document.addEventListener('click', async (event) => {
    const debugModal = document.getElementById('rag-debug-modal');
    if (event.target === debugModal || event.target.closest('#rag-debug-modal-close')) {
        window.Pivot.legacy.setKnowledgeModalVisibility?.(debugModal, false);
        return;
    }

    const debugOpenBtn = event.target.closest('#rag-debug-modal-open-btn');
    if (debugOpenBtn) {
        // 管理设置脚本按需加载。脚本尚未就绪时仍必须能打开召回测试，
        // 不让一次性加载时序把知识库入口变成无响应按钮。
        if (debugOpenBtn.dataset.ragDebugBound !== 'true') {
            event.preventDefault();
            window.Pivot.legacy.openRagDebugModal?.();
        }
        return;
    }

    const reindexBtn = event.target.closest('.rag-reindex-btn');
    if (reindexBtn) {
        if (!reindexBtn.disabled) window.Pivot.legacy.reindexKnowledgeDoc(reindexBtn.dataset.ragId);
        return;
    }
    const resumeOcrBtn = event.target.closest('.rag-resume-ocr-btn');
    if (resumeOcrBtn) {
        (window.Pivot.modules?.['rag.documents']?.resumeKnowledgeOcr || window.Pivot.legacy.resumeKnowledgeOcr)?.(resumeOcrBtn.dataset.ragId);
        return;
    }
    const refreshLocationBtn = event.target.closest('.rag-refresh-ocr-location-btn');
    if (refreshLocationBtn) {
        (window.Pivot.modules?.['rag.documents']?.resumeKnowledgeOcr || window.Pivot.legacy.resumeKnowledgeOcr)?.(refreshLocationBtn.dataset.ragId, { locations: true });
        return;
    }

    const detailBtn = event.target.closest('.rag-detail-btn');
    if (detailBtn) {
        window.Pivot.legacy.showKnowledgeDocDetail(detailBtn.dataset.ragId);
        return;
    }

    const metaBtn = event.target.closest('.rag-doc-meta-btn');
    if (metaBtn) {
        window.Pivot.legacy.openKnowledgeDocMetaModal?.(metaBtn.dataset.ragId);
        return;
    }

    const docGraphBtn = event.target.closest('.rag-doc-graph-btn');
    if (docGraphBtn) {
        window.Pivot.legacy.openKnowledgeGraph(docGraphBtn.dataset.ragId);
        return;
    }

    const feedbackBtn = event.target.closest('.rag-feedback-btn');
    if (feedbackBtn) {
        window.Pivot.legacy.sendRagFeedback(feedbackBtn);
        return;
    }

    const debugChatBtn = event.target.closest('[data-rag-debug-chat]');
    const docsChatBtn = event.target.closest('#rag-docs-chat-btn');
    if (debugChatBtn || docsChatBtn) {
        if (docsChatBtn?.disabled) return;
        const scope = window.Pivot.legacy.getRagScopeSelection?.(debugChatBtn ? 'debug' : 'docs') || {};
        if (docsChatBtn && !Object.keys(scope).length) return;
        const query = debugChatBtn
            ? debugChatBtn.dataset.ragDebugChat || document.getElementById('rag-debug-query')?.value || ''
            : '';
        if (debugChatBtn) window.Pivot.legacy.setKnowledgeModalVisibility?.(document.getElementById('rag-debug-modal'), false);
        window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('chat');
        // 这是用户从召回测试主动进入聊天，不应再交给意图识别决定是否检索。
        // 智能路由仍可优化排序与范围，但下一条消息必须使用知识库。
        window.Pivot.moduleApi('chat.autoRoute').queueRagRetrievalForNextMessage?.(scope);
        // 调试页的专题库/标签通过一次性 routeOverrides 随下一条消息发送。
        // 不写入聊天区持久范围或开关，避免“带着资料去聊天”意外影响后续对话。
        window.Pivot.legacy.syncChatToolToggles?.();
        const input = document.getElementById('user-input');
        if (input) {
            if (query) {
                input.value = query;
                window.Pivot.legacy.resizeUserInput?.();
            }
            input.focus();
        }
        const docCount = Array.isArray(scope.docIds) ? scope.docIds.length : 0;
        showToast(docCount ? `下一条消息将仅参考已勾选的 ${docCount} 份知识库资料` : '下一条消息将使用当前选中的知识库范围', 'success');
        return;
    }

    const deleteBtn = event.target.closest('.rag-delete-btn');
    if (deleteBtn) {
        window.Pivot.legacy.deleteKnowledgeDoc(deleteBtn.dataset.ragId);
        return;
    }

    if (event.target.closest('#rag-refresh-btn')) {
        void window.Pivot.getModule?.('knowledge.retrievalSummary')?.loadReindexProgress?.();
        window.Pivot.legacy.loadKnowledgeDocs();
        return;
    }

    if (event.target.closest('#rag-quality-check-btn')) {
        await window.Pivot.moduleApi('rag.panels').checkDocumentQuality();
        return;
    }

    if (event.target.closest('#rag-create-collection-btn')) {
        window.Pivot.legacy.createKnowledgeCollectionFromPrompt?.();
        return;
    }

    if (event.target.closest('#rag-create-tag-btn')) {
        window.Pivot.legacy.createKnowledgeTagFromPrompt?.();
        return;
    }

    if (event.target.closest('#rag-graph-open-btn')) {
        window.Pivot.legacy.openKnowledgeGraph();
        return;
    }

    if (event.target.closest('#rag-graph-search-btn')) {
        refreshGraphSearch().catch(e => showToast(e.message || '实体搜索失败', 'error'));
        return;
    }

    if (event.target.closest('#rag-graph-query-btn')) {
        window.Pivot.legacy.debugKnowledgeGraphQuery().catch(e => showToast(e.message || '图谱查询失败', 'error'));
        return;
    }

    const graphZoomBtn = event.target.closest('[data-graph-zoom-action]');
    if (graphZoomBtn) {
        zoomGraphMapByAction(graphZoomBtn.dataset.graphZoomAction);
        return;
    }

    const graphEntityBtn = event.target.closest('.rag-graph-entity, .rag-graph-node');
    if (graphEntityBtn) {
        const mapView = getGraphMapView();
        if (mapView.suppressNextNodeClick) {
            mapView.suppressNextNodeClick = false;
            return;
        }
        window.Pivot.legacy.selectKnowledgeGraphEntity(graphEntityBtn.dataset.entityId);
        return;
    }

    if (event.target.closest('#rag-graph-edit-entity-btn')) {
        window.Pivot.legacy.showKnowledgeGraphEntityEditor(ragGraphState.selectedEntity);
        return;
    }

    const saveEntityBtn = event.target.closest('#rag-graph-save-entity-btn');
    if (saveEntityBtn) {
        void performRagGraphWrite(saveEntityBtn, () => window.Pivot.legacy.saveKnowledgeGraphEntity(saveEntityBtn.dataset.entityId), '实体保存失败');
        return;
    }

    const mergeEntityBtn = event.target.closest('#rag-graph-merge-entity-btn');
    if (mergeEntityBtn) {
        void performRagGraphWrite(mergeEntityBtn, () => window.Pivot.legacy.mergeKnowledgeGraphEntity(mergeEntityBtn.dataset.sourceEntityId), '实体合并失败');
        return;
    }

    const editRelationBtn = event.target.closest('.rag-graph-edit-relation-btn');
    if (editRelationBtn) {
        window.Pivot.legacy.editKnowledgeGraphRelation(editRelationBtn.dataset.relationId).catch(e => showToast(e.message || '关系编辑失败', 'error'));
        return;
    }

    const saveRelationBtn = event.target.closest('#rag-graph-save-relation-btn');
    if (saveRelationBtn) {
        void performRagGraphWrite(saveRelationBtn, () => window.Pivot.legacy.saveKnowledgeGraphRelation(saveRelationBtn.dataset.relationId), '关系保存失败');
        return;
    }

    const confirmRelationBtn = event.target.closest('.rag-graph-confirm-relation-btn');
    if (confirmRelationBtn) {
        void performRagGraphWrite(confirmRelationBtn, () => window.Pivot.legacy.confirmKnowledgeGraphRelation(confirmRelationBtn.dataset.relationId), '关系确认失败');
        return;
    }

    if (event.target.closest('#rag-graph-cancel-editor-btn')) {
        closeKnowledgeGraphEditorModal();
        return;
    }

    const deleteRelationBtn = event.target.closest('.rag-graph-delete-relation-btn');
    if (deleteRelationBtn) {
        void performRagGraphWrite(deleteRelationBtn, () => window.Pivot.legacy.deleteKnowledgeGraphRelation(deleteRelationBtn.dataset.relationId), '关系删除失败');
        return;
    }

    const rebuildGraphBtn = event.target.closest('#rag-graph-rebuild-doc-btn');
    if (rebuildGraphBtn) {
        void performRagGraphWrite(rebuildGraphBtn, () => window.Pivot.legacy.rebuildKnowledgeGraphForDoc(), '图谱重建失败');
        return;
    }

    if (event.target.closest('#rag-audit-btn')) {
        window.Pivot.legacy.showKnowledgeDocAudit();
        return;
    }

    if (event.target.closest('#rag-batch-reindex-btn')) {
        window.Pivot.legacy.batchReindexKnowledgeDocs();
        return;
    }

    const batchDeleteBtn = event.target.closest('#rag-batch-delete-btn');
    if (batchDeleteBtn) {
        if (!batchDeleteBtn.disabled) window.Pivot.legacy.batchDeleteKnowledgeDocs();
        return;
    }

    if (event.target.closest('#rag-select-scope-btn')) {
        window.Pivot.getModule?.('rag.documents')?.selectAllFilteredKnowledgeDocs?.();
        return;
    }

    if (event.target.closest('#rag-clear-selection-btn')) {
        window.Pivot.getModule?.('rag.documents')?.clearRagDocSelection?.();
        return;
    }

    if (event.target.closest('#rag-retry-failed-btn')) {
        window.Pivot.legacy.retryFailedKnowledgeDocs({ mode: 'error' });
        return;
    }
    if (event.target.closest('#rag-retry-partial-btn')) {
        window.Pivot.legacy.retryFailedKnowledgeDocs({ mode: 'partial' });
        return;
    }

    const debugSampleBtn = event.target.closest('[data-rag-debug-sample]');
    if (debugSampleBtn) {
        const input = document.getElementById('rag-debug-query');
        if (input) {
            input.value = debugSampleBtn.dataset.ragDebugSample || '';
            input.focus();
        }
        return;
    }

    if (event.target.closest('#rag-debug-btn')) {
        window.Pivot.legacy.debugRagQuery();
        return;
    }

});

document.addEventListener('pointerdown', (event) => {
    startGraphMapPan(event);
});

document.addEventListener('pointermove', (event) => {
    moveGraphMapPan(event);
});

document.addEventListener('pointerup', (event) => {
    stopGraphMapPan(event);
});

document.addEventListener('pointercancel', (event) => {
    stopGraphMapPan(event);
});

window.Pivot.exposeModule('rag.graphEvents', { bindModal(modal) {
    modal.addEventListener('wheel', (event) => {
        if (modal.classList.contains('hidden')) return;
        const map = event.target.closest?.('.rag-graph-map');
        if (!map || event.target.closest?.('.rag-graph-map-controls, .rag-graph-legend')) return;
        const view = getGraphMapView();
        hideGraphNodeTooltip();
        event.preventDefault();
        zoomGraphMap(view.scale + (event.deltaY > 0 ? -RAG_GRAPH_ZOOM_STEP : RAG_GRAPH_ZOOM_STEP), event.clientX, event.clientY);
    }, { passive: false });

    modal.addEventListener('mouseover', (event) => {
        if (modal.classList.contains('hidden')) return;
        if (event.target.closest?.('#rag-graph-node-tooltip')) {
            cancelGraphNodeTooltipHideUi();
            return;
        }
        const node = event.target.closest?.('.rag-graph-map-node, .rag-graph-entity');
        if (node && !node.contains(event.relatedTarget)) {
            showGraphNodeTooltip(node, event);
            return;
        }
        const relation = event.target.closest?.('.rag-graph-relation');
        if (!relation || relation.contains(event.relatedTarget)) return;
        showGraphNodeTooltip(relation, event);
    });

    modal.addEventListener('mousemove', (event) => {
        if (modal.classList.contains('hidden')) return;
        const node = event.target.closest?.('.rag-graph-map-node, .rag-graph-entity, .rag-graph-relation');
        if (!node) return;
        positionGraphNodeTooltip(event);
    });

    modal.addEventListener('mouseout', (event) => {
        if (modal.classList.contains('hidden')) return;
        const node = event.target.closest?.('.rag-graph-map-node, .rag-graph-entity');
        if (node && !node.contains(event.relatedTarget)) {
            if (event.relatedTarget?.closest?.('#rag-graph-node-tooltip')) return;
            scheduleGraphNodeTooltipHideUi(300);
            return;
        }
        const relation = event.target.closest?.('.rag-graph-relation');
        if (!relation || relation.contains(event.relatedTarget)) return;
        if (event.relatedTarget?.closest?.('#rag-graph-node-tooltip')) return;
        scheduleGraphNodeTooltipHideUi(300);
    });
} });

document.addEventListener('focusin', (event) => {
    const node = event.target.closest?.('.rag-graph-map-node, .rag-graph-entity, .rag-graph-relation');
    if (!node) return;
    showGraphNodeTooltip(node, node.getBoundingClientRect());
});

document.addEventListener('focusout', (event) => {
    if (event.target.closest?.('.rag-graph-map-node, .rag-graph-entity, .rag-graph-relation')) hideGraphNodeTooltip();
});

document.addEventListener('change', async (event) => {
    if (event.target?.id === 'rag-select-all') {
        const docsModule = window.Pivot.getModule?.('rag.documents');
        if (docsModule?.toggleCurrentPageRagDocSelection) {
            docsModule.toggleCurrentPageRagDocSelection(event.target.checked);
        } else {
            document.querySelectorAll('.rag-doc-check').forEach(input => { input.checked = event.target.checked; });
            window.Pivot.legacy.syncRagSelectAllState?.();
        }
        return;
    }
    if (event.target?.id === 'rag-collection-filter') {
        window.Pivot.getModule?.('rag.documents')?.clearRagDocSelection?.();
        if (typeof window.Pivot.legacy.handleRagCollectionScopeChange === 'function') {
            await window.Pivot.legacy.handleRagCollectionScopeChange('docs');
        } else {
            window.Pivot.legacy.loadKnowledgeDocs(1);
        }
        return;
    }
    if (['rag-tag-filter', 'rag-status-filter', 'rag-uploader-filter'].includes(event.target?.id)) {
        window.Pivot.getModule?.('rag.documents')?.clearRagDocSelection?.();
        window.Pivot.legacy.loadKnowledgeDocs(1);
        return;
    }
    const enableToggle = event.target.closest?.('.rag-enable-toggle');
    if (enableToggle) {
        window.Pivot.legacy.toggleKnowledgeDocEnabled(enableToggle.dataset.ragId, enableToggle.checked);
        return;
    }
    const docCheck = event.target.closest?.('.rag-doc-check');
    if (docCheck) {
        const docsModule = window.Pivot.getModule?.('rag.documents');
        if (docsModule?.setRagDocSelection) {
            docsModule.setRagDocSelection(docCheck.value, docCheck.checked);
        } else {
            window.Pivot.legacy.syncRagSelectAllState?.();
        }
        return;
    }
    if (['rag-graph-type', 'rag-graph-quality'].includes(event.target?.id)) {
        refreshGraphSearch().catch(e => showToast(e.message || '图谱筛选失败', 'error'));
        return;
    }
    if (['rag-graph-relation-status', 'rag-graph-relation-type', 'rag-graph-min-confidence'].includes(event.target?.id)) {
        if (ragGraphState.selectedEntityId) {
            window.Pivot.legacy.selectKnowledgeGraphEntity(ragGraphState.selectedEntityId).catch(e => showToast(e.message || '关系筛选失败', 'error'));
        } else {
            loadGraphRelations().catch(e => showToast(e.message || '关系筛选失败', 'error'));
        }
    }
});

document.addEventListener('keydown', (event) => {
    const menu = event.target?.closest?.('.knowledge-action-menu[open]');
    if (menu && event.key === 'Escape') {
        event.preventDefault();
        menu.open = false;
        menu.querySelector('summary').focus();
        return;
    }
    if (menu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        const items = [...menu.querySelectorAll('[role="menuitem"]:not(:disabled):not(.hidden)')];
        if (!items.length) return;
        event.preventDefault();
        const index = items.indexOf(event.target);
        if (event.key === 'Home') items[0].focus();
        else if (event.key === 'End') items.at(-1).focus();
        else if (event.key === 'ArrowDown') items[(index + 1) % items.length].focus();
        else items[index <= 0 ? items.length - 1 : index - 1].focus();
        return;
    }
    if (event.key === 'Enter' && event.target?.id === 'rag-debug-query') {
        window.Pivot.legacy.debugRagQuery();
    }
    if (event.key === 'Enter' && event.target?.id === 'rag-graph-search') {
        refreshGraphSearch().catch(e => showToast(e.message || '实体搜索失败', 'error'));
    }
    if (event.key === 'Enter' && event.target?.id === 'rag-graph-query') {
        window.Pivot.legacy.debugKnowledgeGraphQuery().catch(e => showToast(e.message || '图谱查询失败', 'error'));
    }
    if (event.key === 'Escape') {
        const queryPanel = document.getElementById('rag-graph-query-panel');
        if (queryPanel && !queryPanel.hidden) {
            queryPanel.hidden = true;
            return;
        }
    }
    if (event.key === 'Enter' && event.target?.id === 'rag-graph-min-confidence') {
        if (ragGraphState.selectedEntityId) {
            window.Pivot.legacy.selectKnowledgeGraphEntity(ragGraphState.selectedEntityId).catch(e => showToast(e.message || '关系筛选失败', 'error'));
        } else {
            loadGraphRelations().catch(e => showToast(e.message || '关系筛选失败', 'error'));
        }
    }
});

window.Pivot?.exposeModule?.('knowledge.filters', {
    stopRefresh: stopRagStatusRefresh,
    buildQuery() {
        const params = new URLSearchParams();
        const parsePositiveId = (value) => {
            const id = Number.parseInt(value, 10);
            return Number.isSafeInteger(id) && id > 0 ? String(id) : '';
        };
        const collectionId = parsePositiveId(document.getElementById('rag-collection-filter')?.value);
        const tag = String(document.getElementById('rag-tag-filter')?.value || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 40);
        const status = String(document.getElementById('rag-status-filter')?.value || '').trim();
        const uploaderId = isSuperAdminUser() ? parsePositiveId(document.getElementById('rag-uploader-filter')?.value) : '';
        if (collectionId) params.set('collectionId', collectionId);
        if (tag) params.set('tag', tag);
        if (status) params.set('status', status);
        if (uploaderId) params.set('uploaderId', uploaderId);
        return params.toString();
    }
});
