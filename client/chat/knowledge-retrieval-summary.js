/* 知识库检索模型汇总与全库重建动作：从 rag-documents.js 拆出，通过 Pivot.modules 暴露。 */
/* eslint-disable no-undef */

(function() {
    let summaryLoadSequence = 0;
    let uploaderLoadSequence = 0;
    let progressRequest = null;
    let progressTimer = null;
    let activeRun = false;
    const accountId = () => window.Pivot.legacy.currentUser?.id;

    function resetKnowledgeExtraFilters() {
        const statusSelect = document.getElementById('rag-status-filter');
        if (statusSelect) statusSelect.value = '';
        const uploaderSelect = document.getElementById('rag-uploader-filter');
        if (uploaderSelect) {
            const defaultOption = document.createElement('option');
            defaultOption.value = '';
            defaultOption.textContent = '全部上传用户';
            uploaderSelect.replaceChildren(defaultOption);
            uploaderSelect.value = '';
        }
    }

    async function loadKnowledgeUploaders() {
        const select = document.getElementById('rag-uploader-filter');
        if (!select) return;
        if (!isSuperAdminUser()) {
            const defaultOption = document.createElement('option');
            defaultOption.value = '';
            defaultOption.textContent = '全部上传用户';
            select.replaceChildren(defaultOption);
            select.value = '';
            return;
        }
        const requestId = ++uploaderLoadSequence;
        const account = accountId();
        try {
            const response = await apiFetch(`${API_BASE}/rag/uploaders`, { headers: authHeaders(), timeoutMs: 30000 });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok || payload.error) throw new Error(payload.error || `HTTP ${response.status}`);
            if (requestId !== uploaderLoadSequence || accountId() !== account) return;
            const list = Array.isArray(payload.data) ? payload.data : [];
            const previousValue = String(select.value || '');
            const fragment = document.createDocumentFragment();
            const defaultOption = document.createElement('option');
            defaultOption.value = '';
            defaultOption.textContent = '全部上传用户';
            fragment.appendChild(defaultOption);
            for (const item of list) {
                const id = String(item?.id || '').trim();
                if (!id) continue;
                const displayName = String(item?.displayName || item?.nickname || item?.username || `用户 #${id}`).trim();
                const username = String(item?.username || '').trim();
                const count = Number(item?.docCount || 0);
                const label = username && displayName !== username
                    ? `${displayName} (${username})`
                    : displayName;
                const option = document.createElement('option');
                option.value = id;
                option.textContent = count > 0 ? `${label} (${count})` : label;
                option.title = label;
                fragment.appendChild(option);
            }
            select.replaceChildren(fragment);
            if (previousValue && Array.from(select.options).some(opt => opt.value === previousValue)) {
                select.value = previousValue;
            } else {
                select.value = '';
            }
        } catch (error) {
            if (requestId !== uploaderLoadSequence || accountId() !== account) return;
            console.warn('加载知识库上传用户列表失败：', error);
        }
    }

    function showReindexProgress(run) {
        const label = document.getElementById('rag-system-reindex-progress');
        if (!label) return;
        activeRun = ['queued', 'running'].includes(run?.status);
        const status = { queued: '等待调度', running: '正在调度', completed: '调度完成', cancelled: '已取消' };
        label.hidden = !run;
        if (run?.status) label.dataset.status = String(run.status);
        else delete label.dataset.status;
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
        void loadKnowledgeUploaders();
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

    function readActiveBatchRetryScope() {
        const parsePositiveId = (value) => {
            const id = Number.parseInt(value, 10);
            return Number.isSafeInteger(id) && id > 0 ? id : null;
        };
        const collectionEl = document.getElementById('rag-collection-filter');
        const tagEl = document.getElementById('rag-tag-filter');
        const uploaderEl = document.getElementById('rag-uploader-filter');
        const collectionId = parsePositiveId(collectionEl?.value);
        const tag = String(tagEl?.value || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 40);
        const uploaderId = isSuperAdminUser() ? parsePositiveId(uploaderEl?.value) : null;
        const labels = [];
        if (collectionId) labels.push(`专题库「${String(collectionEl?.selectedOptions?.[0]?.textContent || '').trim() || collectionId}」`);
        if (tag) labels.push(`标签「${tag}」`);
        if (uploaderId) labels.push(`上传用户「${String(uploaderEl?.selectedOptions?.[0]?.textContent || '').trim() || uploaderId}」`);
        const scopeText = labels.length
            ? labels.join(' · ')
            : (isSuperAdminUser() ? '全库可访问范围' : '当前账号全部文档');
        return { collectionId, tag, uploaderId, scopeText };
    }

    async function retryFailedKnowledgeDocs({ mode = 'error' } = {}) {
        const isPartial = mode === 'partial';
        const lockKey = isPartial ? 'retry-partial' : 'retry-failed';
        const buttonId = isPartial ? 'rag-retry-partial-btn' : 'rag-retry-failed-btn';
        const user = window.Pivot.legacy.currentUser || {};
        if (ragActionLocks.has(lockKey)) return;
        document.querySelectorAll('#knowledge-workbench-modal .knowledge-action-menu[open]')
            .forEach(menu => menu.removeAttribute('open'));
        const button = document.getElementById(buttonId);
        const { collectionId, tag, uploaderId, scopeText } = readActiveBatchRetryScope();
        const count = Number(button?.dataset?.retryableCount || 0);
        const title = isPartial ? '批量重建部分就绪文档' : '批量重建失败文档';
        const targetLabel = isPartial ? '部分就绪文档' : '可重试失败文档';
        const countHint = count > 0 ? `当前检测到约 ${count} 份${targetLabel}（单批最多入队 100 份）。` : '单批最多入队 100 份。';
        const confirmed = await ragConfirm(
            title,
            `作用范围：${scopeText}。${countHint}系统将依据原文件重新分块并生成向量，原索引在新索引就绪前继续服务。确认继续？`
        );
        if (!confirmed || accountId() !== user.id || document.body.dataset.activeWorkspace !== 'knowledge') return;
        ragActionLocks.add(lockKey);
        if (button) button.disabled = true;
        try {
            const payload = { mode: isPartial ? 'partial' : 'error', limit: 100 };
            if (collectionId) payload.collectionId = collectionId;
            if (tag) payload.tag = tag;
            if (uploaderId) payload.uploaderId = uploaderId;
            const res = await apiFetch(`${API_BASE}/rag/docs/retry-failed`, {
                method: 'POST',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.error) throw new Error(data.error || `${title}失败`);
            if (accountId() !== user.id || document.body.dataset.activeWorkspace !== 'knowledge') return;
            const scheduled = Number(data.scheduled || 0);
            const already = Number(data.alreadyProcessing || 0);
            const remaining = Number(data.remaining || 0);
            if (scheduled > 0) {
                const extras = [];
                if (already > 0) extras.push(`${already} 份已在队列中`);
                if (remaining > 0) extras.push(`当前范围还有 ${remaining} 份可再次点击继续`);
                showToast(`已加入 ${scheduled} 份${isPartial ? '部分就绪' : '失败'}文档重建任务${extras.length ? `（${extras.join('，')}）` : ''}`);
            } else if (already > 0) {
                showToast(`范围内 ${already} 份文档已在重建队列中`, 'info');
            } else {
                showToast(`当前范围内没有可重建的${targetLabel}`, 'info');
            }
            window.Pivot.legacy.loadKnowledgeDocs?.();
        } catch (error) {
            showToast(error.message || `${title}失败`, 'error');
        } finally {
            ragActionLocks.delete(lockKey);
            if (button) button.disabled = !(Number(button.dataset?.retryableCount || 0) > 0);
        }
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
        loadKnowledgeUploaders,
        resetKnowledgeExtraFilters,
        renderKnowledgeRetrievalModelSummary,
        openRetrievalModelServices,
        closeReindexProgress,
        retryFailedKnowledgeDocs,
        reindexAllKnowledgeDocs
    });
})();
