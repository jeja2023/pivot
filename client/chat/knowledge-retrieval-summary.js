/* 知识库检索模型汇总与全库重建动作：从 rag-documents.js 拆出，通过 Pivot.modules 暴露。 */
/* eslint-disable no-undef */

(function() {
    let summaryLoadSequence = 0;
    let progressRequest = null;
    let progressTimer = null;
    let activeRun = false;
    const accountId = () => window.Pivot.legacy.currentUser?.id;

    function showReindexProgress(run) {
        const label = document.getElementById('rag-system-reindex-progress');
        if (!label) return;
        activeRun = ['queued', 'running'].includes(run?.status);
        const status = { queued: '等待调度', running: '正在调度', completed: '调度完成', cancelled: '已取消' };
        label.hidden = !run;
        const scanned = activeRun ? `${run?.scanned} / ${Math.max(run?.scanned, run?.total)}` : run?.scanned;
        label.textContent = run ? `全库重建${status[run.status]} · 已检查 ${scanned} 份 · 已入队 ${run.scheduled} 份 · 已有任务 ${run.alreadyProcessing} 份` : '';
        const button = document.getElementById('rag-system-reindex-btn');
        if (button) button.disabled = activeRun || ragActionLocks.has('system-reindex');
    }

    function closeReindexProgress() {
        clearTimeout(progressTimer);
        progressRequest?.abort();
        showReindexProgress(null);
    }

    async function loadReindexProgress({ knownRun = null } = {}) {
        if (!isSuperAdminUser() || document.body.dataset.activeWorkspace !== 'knowledge') return;
        clearTimeout(progressTimer);
        progressRequest?.abort();
        const controller = new AbortController();
        progressRequest = controller;
        const account = accountId();
        const isCurrent = () => !controller.signal.aborted && accountId() === account && document.body.dataset.activeWorkspace === 'knowledge';
        try {
            if (knownRun) showReindexProgress(knownRun);
            else {
                const res = await apiFetch(`${API_BASE}/rag/admin/docs/reindex-all`, { headers: authHeaders(), signal: controller.signal, cache: 'no-store' });
                const data = await res.json();
                if (!res.ok) throw new Error('读取全库重建进度失败，请刷新后重试。');
                if (isCurrent()) showReindexProgress(data.run);
            }
        } catch (error) {
            if (isCurrent() && !activeRun) showToast(error.message || '读取全库重建进度失败。', 'error');
        } finally {
            if (isCurrent() && activeRun) progressTimer = setTimeout(() => { void loadReindexProgress(); }, 2500);
        }
    }

    async function loadKnowledgeRetrievalModelSummary() {
        void loadReindexProgress();
        const requestId = ++summaryLoadSequence;
        const label = document.querySelector('#knowledge-retrieval-model-summary span');
        if (label) label.textContent = '检索模型服务：正在加载…';
        try {
            const response = await apiFetch(`${API_BASE}/settings`, { headers: authHeaders(), timeoutMs: 30000 });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
            if (requestId === summaryLoadSequence) {
                window.Pivot.legacy.applyUploadRuntimeLimits?.(data.uploadLimits);
                renderKnowledgeRetrievalModelSummary(data.retrievalModelConfig || data.embeddingConfig, data.rerankConfig);
            }
        } catch (error) {
            if (requestId !== summaryLoadSequence) return;
            console.error('加载检索模型服务失败', error);
            if (label) {
                label.textContent = '检索模型服务：加载失败，请重新打开知识库重试';
                label.title = '';
            }
        }
    }

    function renderKnowledgeRetrievalModelSummary(embeddingConfig = {}, rerankConfig = {}) {
        const target = document.getElementById('knowledge-retrieval-model-summary');
        if (!target) return;
        const label = target.querySelector('span');
        const model = String(embeddingConfig?.model || '').trim() || '未配置';
        const rerank = rerankConfig?.enabled === true
            ? `重排序：${String(rerankConfig.model || '已启用').trim() || '已启用'}`
            : '重排序：本地排序';
        if (label) {
            label.textContent = `检索模型：${model} · ${rerank}`;
            const canView = isSuperAdminUser() || (Boolean(embeddingConfig?.isPersonal) && embeddingConfig?.source?.url === 'user');
            const displayUrl = canView ? (embeddingConfig?.apiUrl || '') : (embeddingConfig?.apiUrl ? '********' : '');
            label.title = displayUrl ? `Embedding：${displayUrl}；${rerank}` : rerank;
        }
        document.getElementById('knowledge-retrieval-model-settings-btn')?.classList.toggle('hidden', !isSuperAdminUser());
    }

    async function openRetrievalModelServices() {
        if (!isSuperAdminUser()) {
            showToast('检索模型服务由 admin 权限层级统一维护', 'info');
            return;
        }
        await window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false, tab: 'models' });
        window.setTimeout(() => document.querySelector('[data-retrieval-model-config-open="embedding"]')?.focus(), 0);
    }

    async function reindexAllKnowledgeDocs() {
        const user = window.Pivot.legacy.currentUser || {};
        if (!isSuperAdminUser()) return showToast('仅系统管理员可重建全部知识库向量', 'error');
        const lockKey = 'system-reindex';
        if (activeRun || ragActionLocks.has(lockKey)) return;
        ragActionLocks.add(lockKey);
        const button = document.getElementById('rag-system-reindex-btn');
        if (button) button.disabled = true;
        try {
            const confirmed = await ragConfirm('重建全部知识库向量', '将分批调度有原文件的知识库文档。可以离开页面，原索引在新索引就绪前继续服务。确认继续？');
            if (!confirmed || accountId() !== user.id || document.body.dataset.activeWorkspace !== 'knowledge') return;
            const res = await apiFetch(`${API_BASE}/rag/admin/docs/reindex-all`, {
                method: 'POST',
                headers: authHeaders()
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.error) throw new Error(data.error || '全库重建失败');
            if (accountId() !== user.id || document.body.dataset.activeWorkspace !== 'knowledge') return;
            showToast(data.deduplicated ? '已有全库重建任务，正在显示进度。' : '全库重建任务已提交。');
            void loadReindexProgress({ knownRun: data.run });
        } catch (error) {
            showToast(error.message || '全库重建失败', 'error');
        } finally {
            ragActionLocks.delete(lockKey);
            if (button) button.disabled = activeRun;
        }
    }

    document.addEventListener('click', event => {
        const btn = event.target?.closest?.('#knowledge-retrieval-model-settings-btn');
        if (!btn) return;
        event.preventDefault();
        void openRetrievalModelServices();
    });

    window.Pivot?.exposeModule?.('knowledge.retrievalSummary', {
        loadKnowledgeRetrievalModelSummary,
        renderKnowledgeRetrievalModelSummary,
        openRetrievalModelServices,
        closeReindexProgress,
        reindexAllKnowledgeDocs
    });
})();
