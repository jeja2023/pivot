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

    const reindexNames = { full: '全库重建', selected: '勾选文档重建', error: '失败文档重建', partial: '部分就绪文档重建', all_incomplete: '未完成文档重建' };
    const runTitle = run => run.kind === 'single' ? `文档 #${run.docId} 重建` : `${reindexNames[run.kind] || '批量重建'} #${run.id}`;
    const reindexStatus = { queued: '等待调度', running: '正在调度', indexing: '正在索引', paused: '已暂停', completed: '已完成', cancelled: '已终止' };
    const reindexActions = { pause: '暂停', resume: '继续', cancel: '终止' };
    const reindexMessages = {
        pause: '已暂停，继续时会重新处理被中断的文档。',
        resume: '已继续重建。',
        cancel: '已终止本批重建。'
    };
    const canControl = run => ['queued', 'running', 'indexing', 'paused'].includes(run.status);
    const inKnowledge = account => accountId() === account && document.body.dataset.activeWorkspace === 'knowledge';
    let runs = [];
    let progressError = false;

    function describeRun(run) {
        const full = run.kind === 'full';
        const state = run.status === 'completed' && run.succeeded == null ? '调度完成' : reindexStatus[run.status];
        const parts = [`${runTitle(run)} ${state}`];
        if (run.requestedBy && run.requestedBy !== Number(accountId())) parts.push(`发起人 #${run.requestedBy}`);
        if (full) {
            parts.push(`已检查 ${run.scanned} / ${Math.max(run.total, run.scanned)} 份`, `已入队 ${run.scheduled} 份`);
        }
        if (run.succeeded != null) parts.push(`已索引 ${run.succeeded} / ${run.scheduled} 份`);
        if (run.lexicalOnly) parts.push(`其中仅关键词就绪 ${run.lexicalOnly} 份`);
        if (run.untracked) parts.push(`${run.untracked} 份历史结果未记录`);
        if (run.running) parts.push(`处理中 ${run.running} 份`);
        if (run.failed) parts.push(`失败 ${run.failed} 份`);
        if (run.cancelled) parts.push(`已取消 ${run.cancelled} 份`);
        if (run.alreadyProcessing) parts.push(`已有任务 ${run.alreadyProcessing} 份`);
        return parts.join(' · ');
    }

    function computeRunPercent(run) {
        if (run.status === 'completed') return 100;
        const count = value => Math.max(0, Number(value) || 0);
        const scanned = count(run.scanned);
        const scheduled = count(run.scheduled ?? run.total);
        // 全库调度中还要预留未扫描的资料，已经跳过的文档不参与本批进度。
        const remaining = run.kind === 'full' && run.status !== 'indexing'
            ? Math.max(0, count(run.total) - scanned) : 0;
        const legacy = run.succeeded == null;
        const total = legacy ? Math.max(count(run.total), scanned, scheduled) : scheduled + remaining;
        if (!total) return 0;
        const done = legacy ? scanned : count(run.succeeded) + count(run.failed) + count(run.cancelled);
        const percent = (done * 100 + count(run.inProgressPercentSum)) / total;
        // 大批次最后几份仍在运行时，不能因四舍五入提前显示完成。
        return Math.min(99.9, Math.round(percent * 10) / 10);
    }

    function syncReindexModalActions() {
        // 重建时旧索引仍可用，列表可能保持“就绪”。只更新有原件且文档自身未在处理的行。
        const activeDocs = new Set(runs.filter(run => run.kind === 'single' && canControl(run)).map(run => Number(run.docId)));
        document.querySelectorAll('#rag-docs-body [data-reindex-eligible]').forEach(button => {
            const id = button.dataset.ragId;
            const pending = ragActionLocks.has(`reindex:${id}`);
            const busy = pending || activeDocs.has(Number(id));
            const title = pending ? '正在提交重建任务' : busy ? '已有重建任务，请在批量治理中查看重建进度' : '重建文档索引';
            if (button.disabled !== busy) button.disabled = busy;
            if (button.title !== title) button.title = title;
        });
        const selectedIds = window.Pivot.getModule?.('rag.documents')?.getSelectedRagDocIds?.();
        const selectedCount = Array.isArray(selectedIds)
            ? selectedIds.length
            : document.querySelectorAll('#rag-docs-body .rag-doc-check:checked').length;
        const selectedBtn = document.getElementById('rag-reindex-modal-selected-btn');
        if (selectedBtn) {
            selectedBtn.disabled = selectedCount === 0 || ragActionLocks.has('batch-reindex') || ragActionLocks.has('batch-delete');
            selectedBtn.textContent = selectedCount > 0 ? `批量重建勾选 (${selectedCount})` : '批量重建勾选';
            selectedBtn.title = selectedCount > 0
                ? `重建当前勾选的 ${selectedCount} 份文档`
                : '请先在文档列表中勾选需要重建的文档';
        }
        const mirrorButton = (sourceId, targetId, lockKey) => {
            const source = document.getElementById(sourceId);
            const target = document.getElementById(targetId);
            if (!target) return;
            if (source) {
                target.textContent = source.textContent;
                target.title = source.title || '';
                target.disabled = Boolean(source.disabled) || ragActionLocks.has(lockKey);
            }
        };
        mirrorButton('rag-retry-failed-btn', 'rag-reindex-modal-failed-btn', 'retry-failed');
        mirrorButton('rag-retry-partial-btn', 'rag-reindex-modal-partial-btn', 'retry-partial');
        const allBtn = document.getElementById('rag-reindex-modal-all-btn');
        if (allBtn) {
            const superAdmin = isSuperAdminUser();
            allBtn.classList.toggle('hidden', !superAdmin);
            allBtn.disabled = !superAdmin || activeRun || ragActionLocks.has('system-reindex');
            allBtn.title = activeRun
                ? '已有全库重建任务正在运行或已暂停，请在下方列表中操作'
                : '分批重建全库所有包含原文件的知识库文档';
        }
        const cancelAllBtn = document.getElementById('rag-reindex-modal-cancel-all-btn');
        if (cancelAllBtn) {
            const activeCount = runs.filter(canControl).length;
            cancelAllBtn.classList.toggle('hidden', activeCount === 0);
            cancelAllBtn.disabled = activeCount === 0 || ragActionLocks.has('reindex-cancel-all');
            cancelAllBtn.textContent = activeCount > 0 ? `一键终止全部 (${activeCount})` : '一键终止全部';
            cancelAllBtn.title = '一键终止当前全部进行中或已暂停的重建任务并释放队列，之后可重新发起重建';
        }
        const hint = document.getElementById('rag-reindex-modal-hint');
        if (hint) {
            const retryBtn = document.getElementById('rag-retry-failed-btn');
            const partialBtn = document.getElementById('rag-retry-partial-btn');
            const retryableErrors = Number(retryBtn?.dataset?.retryableCount || 0);
            const totalErrors = Number(retryBtn?.dataset?.totalErrorCount || 0);
            const unretryableErrors = Math.max(0, totalErrors - retryableErrors);
            const partialCount = Number(partialBtn?.dataset?.retryableCount || 0);
            const failedSummary = unretryableErrors > 0
                ? `可重建失败 ${retryableErrors} 份（另有 ${unretryableErrors} 份失败文档缺少原文件，需重新上传或删除）`
                : `可重建失败 ${retryableErrors} 份`;
            hint.textContent = `当前范围：已勾选 ${selectedCount} 份 · ${failedSummary} · 部分就绪 ${partialCount} 份`;
        }
    }

    function setReindexModalVisible(visible) {
        const modal = document.getElementById('knowledge-reindex-modal');
        if (!modal) return;
        const currentlyVisible = !modal.classList.contains('hidden');
        if (visible === currentlyVisible) return;
        const toggle = window.Pivot?.moduleApi?.('rag.documents')?.setKnowledgeModalVisibility
            || (typeof setKnowledgeModalVisibility === 'function' ? setKnowledgeModalVisibility : null);
        if (typeof toggle === 'function') {
            toggle(modal, visible, visible ? { focusSelector: '#rag-reindex-modal-refresh' } : undefined);
        } else {
            modal.classList.toggle('hidden', !visible);
            modal.setAttribute('aria-hidden', visible ? 'false' : 'true');
        }
    }

    function openReindexModal({ refresh = true } = {}) {
        document.querySelectorAll('#knowledge-workbench-modal .knowledge-action-menu[open]')
            .forEach(menu => menu.removeAttribute('open'));
        syncReindexModalActions();
        showReindexProgress(runs);
        setReindexModalVisible(true);
        if (refresh) void loadReindexProgress();
    }

    function closeReindexModal() {
        setReindexModalVisible(false);
    }

    function updateReindexTriggerButton() {
        const trigger = document.getElementById('rag-reindex-tasks-btn');
        const groupSummary = document.getElementById('rag-batch-governance-summary');
        const runningCount = runs.filter(run => ['queued', 'running', 'indexing'].includes(run.status)).length;
        const pausedCount = runs.filter(run => run.status === 'paused').length;
        const activeCount = runningCount + pausedCount;
        const applyState = (el, baseLabel) => {
            if (!el) return;
            if (runningCount > 0) {
                el.dataset.state = 'running';
                el.textContent = `${baseLabel} (${activeCount})`;
                el.title = `当前有 ${activeCount} 项重建任务进行中，点击查看或管理`;
            } else if (pausedCount > 0) {
                el.dataset.state = 'paused';
                el.textContent = `${baseLabel} · 已暂停 (${pausedCount})`;
                el.title = `当前有 ${pausedCount} 项重建任务已暂停，点击查看或管理`;
            } else {
                delete el.dataset.state;
                el.textContent = baseLabel;
                el.title = runs.length > 0
                    ? `近期有 ${runs.length} 条重建记录，点击查看进度或管理队列`
                    : '查看并管理知识库重建进度与历史记录';
            }
        };
        applyState(trigger, '重建进度管理');
        applyState(groupSummary, '批量治理');
    }

    function renderRunCard(container, run, existingRows, { showBar = true } = {}) {
        let row = existingRows.get(run.id);
        if (!row) {
            row = document.createElement('div');
            row.className = 'knowledge-reindex-progress';
            row.dataset.runId = run.id;
            row.setAttribute('role', 'group');
            row.setAttribute('aria-label', runTitle(run));
            const info = document.createElement('div');
            info.className = 'knowledge-reindex-info';
            const label = document.createElement('span');
            label.setAttribute('role', 'status');
            label.setAttribute('aria-atomic', 'true');
            info.append(label);
            row.append(info);
            container.append(row);
        }
        existingRows.delete(run.id);
        row.dataset.status = run.status;
        const info = row.querySelector('.knowledge-reindex-info') || row.firstChild;
        const label = row.querySelector('[role="status"]');
        const text = describeRun(run) + (run.status === 'completed' && run.succeeded != null ? ' · 100%' : '');
        if (label && label.textContent !== text) label.textContent = text;
        if (showBar) {
            let bar = info.querySelector('.knowledge-reindex-bar');
            if (!bar) {
                bar = document.createElement('div');
                bar.className = 'knowledge-reindex-bar';
                bar.setAttribute('role', 'progressbar');
                bar.setAttribute('aria-label', `${runTitle(run)}处理进度`);
                bar.setAttribute('aria-valuemin', '0');
                bar.setAttribute('aria-valuemax', '100');
                const track = document.createElement('div');
                track.className = 'knowledge-reindex-track';
                const fill = document.createElement('div');
                fill.className = 'knowledge-reindex-bar-fill';
                track.append(fill);
                const value = document.createElement('span');
                value.className = 'knowledge-reindex-percent';
                bar.append(track, value);
                info.append(bar);
            }
            const percent = String(computeRunPercent(run));
            if (bar.getAttribute('aria-valuenow') !== percent) {
                bar.setAttribute('aria-valuenow', percent);
                bar.querySelector('.knowledge-reindex-bar-fill').style.width = `${percent}%`;
                bar.querySelector('.knowledge-reindex-percent').textContent = `${percent}%`;
            }
        }
        let actions = row.querySelector('.rag-actions');
        if (!canControl(run)) {
            actions?.remove();
            return;
        }
        // 轮询时保留同一组按钮和键盘焦点。
        if (!actions) {
            actions = document.createElement('div');
            actions.className = 'rag-actions';
            for (const className of ['btn-secondary', 'btn-danger']) {
                const control = document.createElement('button');
                control.type = 'button';
                control.className = className;
                control.addEventListener('click', () => { void controlRun(run.id, control.dataset.action); });
                actions.append(control);
            }
            row.append(actions);
        }
        const busy = ragActionLocks.has(`reindex-run:${run.id}`);
        for (const control of actions.children) {
            const action = control === actions.lastChild ? 'cancel' : run.status === 'paused' ? 'resume' : 'pause';
            control.dataset.action = action;
            control.textContent = reindexActions[action];
            control.disabled = busy;
        }
    }

    function showReindexProgress(nextRuns) {
        runs = Array.isArray(nextRuns) ? nextRuns : [];
        activeRun = runs.some(run => run.kind === 'full' && canControl(run));
        const button = document.getElementById('rag-system-reindex-btn');
        if (button) button.disabled = activeRun || ragActionLocks.has('system-reindex');
        updateReindexTriggerButton();
        syncReindexModalActions();
        const panel = document.getElementById('rag-system-reindex-progress');
        if (!panel) return;
        panel.hidden = false;

        const activeRuns = runs.filter(canControl);
        const historyRuns = runs.filter(run => !canControl(run));

        let activeList = panel.querySelector('.knowledge-reindex-active-list');
        if (!activeList) {
            activeList = document.createElement('div');
            activeList.className = 'knowledge-reindex-active-list';
            panel.prepend(activeList);
        }
        if (!activeRuns.length) {
            const existingEmpty = activeList.querySelector('.knowledge-reindex-empty');
            if (!existingEmpty || activeList.children.length !== 1) {
                const empty = document.createElement('p');
                empty.className = 'knowledge-reindex-empty';
                empty.textContent = '当前没有进行中或已暂停的重建任务，可通过上方按钮发起批量重建、失败重试或全库重建。';
                activeList.replaceChildren(empty);
            }
        } else {
            activeList.querySelector('.knowledge-reindex-empty')?.remove();
            const existingActive = new Map(Array.from(activeList.children, row => [Number(row.dataset.runId), row]));
            for (const run of activeRuns) renderRunCard(activeList, run, existingActive, { showBar: true });
            for (const row of existingActive.values()) row.remove();
        }

        let historyBox = panel.querySelector('.knowledge-reindex-history');
        if (!historyRuns.length) {
            historyBox?.remove();
            return;
        }
        if (!historyBox) {
            historyBox = document.createElement('details');
            historyBox.className = 'knowledge-reindex-history';
            const summary = document.createElement('summary');
            const list = document.createElement('div');
            list.className = 'knowledge-reindex-history-list';
            historyBox.append(summary, list);
            panel.append(historyBox);
        }
        const summary = historyBox.querySelector('summary');
        const summaryText = `最近完成/终止记录 (${historyRuns.length})`;
        if (summary && summary.textContent !== summaryText) summary.textContent = summaryText;
        const historyList = historyBox.querySelector('.knowledge-reindex-history-list');
        const existingHistory = new Map(Array.from(historyList.children, row => [Number(row.dataset.runId), row]));
        for (const run of historyRuns) renderRunCard(historyList, run, existingHistory, { showBar: false });
        for (const row of existingHistory.values()) row.remove();
    }

    function closeReindexProgress() {
        clearTimeout(progressTimer);
        progressRequest?.abort();
        progressError = false;
        closeReindexModal();
        showReindexProgress([]);
    }

    async function loadReindexProgress({ knownRun = null, openModal = false } = {}) {
        const account = accountId();
        if (!inKnowledge(account)) return;
        clearTimeout(progressTimer);
        progressRequest?.abort();
        const controller = new AbortController();
        progressRequest = controller;
        const isCurrent = () => !controller.signal.aborted && inKnowledge(account);
        try {
            if (knownRun) {
                const current = { kind: 'full', ...knownRun };
                showReindexProgress([current, ...runs.filter(run => run.id !== current.id && (canControl(run) || run.kind !== current.kind))]);
                if (openModal || current.kind !== 'single') openReindexModal({ refresh: false });
                return;
            }
            const path = isSuperAdminUser() ? 'admin/docs/reindex-all' : 'docs/reindex-runs';
            const res = await apiFetch(`${API_BASE}/rag/${path}`, { headers: authHeaders(), signal: controller.signal, cache: 'no-store', timeoutMs: 10000 });
            const data = await res.json();
            if (!res.ok) throw new Error('读取重建进度失败，请刷新后重试。');
            if (!isCurrent()) return;
            const next = data.runs || (data.run ? [{ kind: 'full', ...data.run }] : []);
            const finished = runs.some(run => canControl(run) && !next.some(item => item.id === run.id && canControl(item)));
            showReindexProgress(next);
            progressError = false;
            if (finished) void window.Pivot.legacy.loadKnowledgeDocs?.(undefined, { background: true });
        } catch {
            if (isCurrent() && !progressError) {
                progressError = true;
                showToast('读取重建进度失败，正在重试，也可点击刷新。', 'error');
            }
        } finally {
            if (isCurrent() && (progressError || runs.some(canControl))) {
                progressTimer = setTimeout(() => { void loadReindexProgress(); }, progressError ? 6000 : 2500);
            }
        }
    }

    async function controlRun(id, action) {
        const run = runs.find(item => item.id === id);
        const lock = `reindex-run:${id}`;
        const account = accountId();
        if (!run || !canControl(run) || ragActionLocks.has(lock) || !inKnowledge(account)) return;
        if (action === 'cancel' && !await ragConfirm('终止重建任务',
            `确定终止${runTitle(run)} 吗？本批未完成的任务将停止，终止后无法继续。已完成的索引和原文件会保留。`)) return;
        if (!inKnowledge(account) || ragActionLocks.has(lock)) return;
        ragActionLocks.add(lock);
        showReindexProgress(runs);
        try {
            const response = await apiFetch(`${API_BASE}/rag/docs/reindex-runs/${id}/${action}`, {
                method: 'POST', headers: authHeaders(), timeoutMs: 15000
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.run) throw new Error(data.error || `${reindexActions[action]}失败，请刷新后重试。`);
            if (!inKnowledge(account)) return;
            void loadReindexProgress({ knownRun: data.run });
            showToast(reindexMessages[action]);
            if (action === 'cancel') void window.Pivot.legacy.loadKnowledgeDocs?.(undefined, { background: true });
        } catch (error) {
            if (inKnowledge(account)) {
                showToast(error.message || '操作失败，请刷新后重试。', 'error');
                void loadReindexProgress();
            }
        } finally {
            ragActionLocks.delete(lock);
            if (inKnowledge(account)) showReindexProgress(runs);
        }
    }

    async function cancelAllReindexRuns() {
        const activeCount = runs.filter(canControl).length;
        const lock = 'reindex-cancel-all';
        const account = accountId();
        if (!activeCount || ragActionLocks.has(lock) || !inKnowledge(account)) return;
        const confirmed = await ragConfirm(
            '一键终止全部重建任务',
            `确定终止当前全部 ${activeCount} 项进行中或已暂停的重建任务吗？未完成的任务将立即停止并释放队列，之后可直接重新发起重建；已完成的索引和原文件会保留。`
        );
        if (!confirmed || !inKnowledge(account) || ragActionLocks.has(lock)) return;
        ragActionLocks.add(lock);
        showReindexProgress(runs);
        try {
            const response = await apiFetch(`${API_BASE}/rag/docs/reindex-runs/cancel-all`, {
                method: 'POST', headers: authHeaders(), timeoutMs: 20000
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || '一键终止重建任务失败，请刷新后重试。');
            if (!inKnowledge(account)) return;
            if (Array.isArray(data.runs)) showReindexProgress(data.runs);
            else void loadReindexProgress();
            const cancelledRuns = Number(data.cancelledRuns || 0);
            const cancelledJobs = Number(data.cancelledJobs || 0);
            showToast(cancelledRuns > 0
                ? `已终止 ${cancelledRuns} 项重建任务（停止 ${cancelledJobs} 份待处理文档），现在可重新发起重建。`
                : '当前没有需要终止的活动重建任务。');
            void window.Pivot.legacy.loadKnowledgeDocs?.(undefined, { background: true });
        } catch (error) {
            if (inKnowledge(account)) {
                showToast(error.message || '一键终止重建任务失败，请刷新后重试。', 'error');
                void loadReindexProgress();
            }
        } finally {
            ragActionLocks.delete(lock);
            if (inKnowledge(account)) showReindexProgress(runs);
        }
    }

    async function loadKnowledgeRetrievalModelSummary() {
        const account = accountId();
        if (!inKnowledge(account)) return;
        void loadReindexProgress();
        void loadKnowledgeUploaders();
        const requestId = ++summaryLoadSequence;
        const target = document.getElementById('knowledge-retrieval-model-summary');
        const label = target?.querySelector('span');
        if (target) target.dataset.state = 'loading';
        if (label) label.textContent = '检索模型服务：正在加载…';
        try {
            const response = await apiFetch(`${API_BASE}/settings`, { headers: authHeaders(), timeoutMs: 30000 });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
            if (requestId === summaryLoadSequence && inKnowledge(account)) {
                window.Pivot.legacy.applyUploadRuntimeLimits?.(data.uploadLimits);
                renderKnowledgeRetrievalModelSummary(data.retrievalModelConfig || data.embeddingConfig, data.rerankConfig);
            }
        } catch (error) {
            if (requestId !== summaryLoadSequence || !inKnowledge(account)) return;
            console.error('加载检索模型服务失败', error);
            if (target) target.dataset.state = 'error';
            if (label) {
                label.textContent = '检索模型服务：加载失败，请重新打开知识库重试';
                label.title = '';
            }
        }
    }

    function renderKnowledgeRetrievalModelSummary(embeddingConfig = {}, rerankConfig = {}) {
        const target = document.getElementById('knowledge-retrieval-model-summary');
        if (!target) return;
        target.dataset.state = 'ready';
        const label = target.querySelector('span');
        const rawModel = String(embeddingConfig?.model || '').trim();
        const model = rawModel || '未配置';
        const rerankValue = rerankConfig?.enabled === true
            ? (String(rerankConfig.model || '已启用').trim() || '已启用')
            : '本地排序';
        const summaryText = `检索模型：${model} · 重排序：${rerankValue}`;
        if (label) {
            const modelNode = document.createElement(rawModel ? 'strong' : 'span');
            if (!rawModel) modelNode.className = 'knowledge-retrieval-model-empty';
            modelNode.textContent = model;

            const sepNode = document.createElement('span');
            sepNode.className = 'knowledge-retrieval-model-sep';
            sepNode.setAttribute('aria-hidden', 'true');
            sepNode.textContent = '·';

            const rerankNode = document.createElement('strong');
            rerankNode.textContent = rerankValue;

            label.replaceChildren(
                document.createTextNode('检索模型：'),
                modelNode,
                sepNode,
                document.createTextNode('重排序：'),
                rerankNode
            );
            const canView = isSuperAdminUser() || (Boolean(embeddingConfig?.isPersonal) && embeddingConfig?.source?.url === 'user');
            const displayUrl = canView ? (embeddingConfig?.apiUrl || '') : (embeddingConfig?.apiUrl ? '********' : '');
            label.title = displayUrl ? `${summaryText} · Embedding：${displayUrl}` : summaryText;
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
        if (!confirmed || accountId() !== user.id || document.body.dataset.activeWorkspace !== 'knowledge' || ragActionLocks.has(lockKey)) return;
        ragActionLocks.add(lockKey);
        if (button) button.disabled = true;
        syncReindexModalActions();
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
            void loadReindexProgress({ knownRun: data.run });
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
            syncReindexModalActions();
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
        syncReindexModalActions();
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
            syncReindexModalActions();
        }
    }

    document.addEventListener('click', event => {
        const btn = event.target?.closest?.('#knowledge-retrieval-model-settings-btn');
        if (btn) {
            event.preventDefault();
            void openRetrievalModelServices();
            return;
        }
        if (event.target?.closest?.('#rag-reindex-tasks-btn')) {
            event.preventDefault();
            openReindexModal({ refresh: true });
            return;
        }
        if (event.target?.closest?.('#rag-reindex-modal-close') || event.target?.id === 'knowledge-reindex-modal') {
            event.preventDefault();
            closeReindexModal();
            return;
        }
        if (event.target?.closest?.('#rag-reindex-modal-refresh')) {
            event.preventDefault();
            void loadReindexProgress();
            return;
        }
        const modalAction = event.target?.closest?.('[data-reindex-modal-action]');
        if (!modalAction) return;
        event.preventDefault();
        const kind = modalAction.dataset.reindexModalAction;
        if (kind === 'selected') void window.Pivot.legacy.batchReindexKnowledgeDocs?.();
        else if (kind === 'error') void retryFailedKnowledgeDocs({ mode: 'error' });
        else if (kind === 'partial') void retryFailedKnowledgeDocs({ mode: 'partial' });
        else if (kind === 'full') void reindexAllKnowledgeDocs();
        else if (kind === 'cancel-all') void cancelAllReindexRuns();
    });

    document.addEventListener('change', event => {
        if (event.target?.matches?.('#rag-select-all, #rag-docs-body .rag-doc-check')) {
            syncReindexModalActions();
        }
    });

    window.Pivot?.exposeModule?.('knowledge.retrievalSummary', {
        loadKnowledgeRetrievalModelSummary,
        loadKnowledgeUploaders,
        resetKnowledgeExtraFilters,
        renderKnowledgeRetrievalModelSummary,
        openRetrievalModelServices,
        loadReindexProgress,
        closeReindexProgress,
        openReindexModal,
        closeReindexModal,
        syncReindexModalActions,
        retryFailedKnowledgeDocs,
        reindexAllKnowledgeDocs,
        cancelAllReindexRuns
    });
})();
