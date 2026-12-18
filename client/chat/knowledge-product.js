/* 产品化知识库工作台：问答、文章版本、局域网来源和索引任务。 */
(() => {
    const tabs = ['search', 'content', 'sources', 'jobs', 'evaluation'];
    let activeTab = 'search';
    let searchRequest = null;
    let documentRequest = null;
    let sourceRefreshTimer = null;
    let sourceRequest = null;
    let evaluationTab = null;
    let listAccount = '';
    const documentPagination = { cursors: [''], next: null, search: '', status: '' };
    const productState = { documents: [], sources: [], jobs: [] };
    const accountKey = () => String(window.Pivot?.legacy?.currentUser?.id || '');

    const escapeHtml = value => window.Pivot?.legacy?.escapeRagHtml?.(value) || String(value ?? '');
    const escapeAttr = value => window.Pivot?.legacy?.escapeRagAttr?.(value) || String(value ?? '');

    async function fetchKnowledge(url, options = {}) {
        const response = await apiFetch(`${API_BASE}${url}`, {
            ...options,
            headers: { ...authHeaders(), ...(options.headers || {}) }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.error) throw new Error(data.error || '知识库请求失败');
        return data;
    }

    function renderCitations(citations = []) {
        if (!citations.length) return '<div class="knowledge-product-empty">本次没有可验证引用。</div>';
        return `<div class="knowledge-citation-list">${citations.map(citation => {
            const document = citation.document || {};
            const locator = citation.locator || {};
            const heading = locator.headingPath || locator.sheetName || (locator.page ? `第 ${locator.page} 页` : '定位信息待补充');
            return `<button type="button" class="knowledge-citation-card" data-knowledge-citation="${escapeAttr(citation.citationKey)}">
                <strong>${escapeHtml(document.title || '知识来源')}</strong>
                <span>${escapeHtml(heading)}</span>
                <small>${escapeHtml(String(citation.quotedText || '').slice(0, 180))}</small>
            </button><div class="knowledge-citation-feedback" data-knowledge-citation-feedback="${escapeAttr(citation.citationKey)}">
                <button type="button" class="btn-secondary" data-knowledge-citation-event="helpful">来源有用</button>
                <button type="button" class="btn-secondary" data-knowledge-citation-event="incorrect">引用错误</button>
            </div>`;
        }).join('')}</div>`;
    }

    function renderWikiPages(pages = [], citations = []) {
        if (!pages.length) return '';
        const sourceText = (Array.isArray(citations) ? citations : []).map(citation => {
            const label = `${citation.pageTitle || 'Wiki 综合页'} → ${citation.title || '原始依据'}${citation.headingPath ? ` / ${citation.headingPath}` : ''}`;
            return citation.citationKey
                ? `<button type="button" class="btn-secondary knowledge-citation-card" data-knowledge-citation="${escapeAttr(citation.citationKey)}">${escapeHtml(label)}</button>`
                : `<span>${escapeHtml(label)}</span>`;
        }).join('');
        return `<section class="knowledge-wiki-answer-sources"><strong>Wiki 综合（原始依据优先）</strong><div class="knowledge-wiki-page-list">${pages.map(page => `<span>${escapeHtml(page.title || 'Wiki 综合页')}（${Number(page.sourceCount || page.sourceCoverage?.sourceCount || 0)} 条来源）</span>`).join('')}</div>${sourceText ? `<div class="knowledge-citation-list">${sourceText}</div>` : ''}</section>`;
    }

    function renderSearchResults(items = []) {
        const target = document.getElementById('knowledge-product-results');
        if (!target) return;
        const verifiedItems = (Array.isArray(items) ? items : []).filter(item => item?.selected === true);
        if (!verifiedItems.length) {
            PivotSafeHtml.setHtml(target, '<div class="knowledge-product-empty">本轮未找到达到证据要求的相关资料，已隐藏未通过相关性与可信度校验的候选。</div>');
            return;
        }
        PivotSafeHtml.setHtml(target, `<div class="knowledge-search-result-list">${verifiedItems.slice(0, 12).map(item => `
            <article class="knowledge-search-result ${item.selected ? 'is-selected' : ''}">
                <header><strong>${escapeHtml(item.documentName || item.source || '知识片段')}</strong><span>${Number(item.citationConfidence || 0) > 0 ? `可信度 ${Math.round(Number(item.citationConfidence) * 100)}%` : `相关度 ${Number(item.score || 0).toFixed(3)}`}</span></header>
                <small>${escapeHtml(item.headingPath || `片段 ${Number(item.chunkIndex || 0) + 1}`)}</small>
                <p>${escapeHtml(item.text || '')}</p>
            </article>`).join('')}</div>`);
    }

    function renderAnswer(data = {}) {
        const target = document.getElementById('knowledge-product-answer');
        if (!target) return;
        const warnings = Array.isArray(data.warnings) ? data.warnings : [];
        const grounding = data.grounding && typeof data.grounding === 'object' ? data.grounding : null;
        const groundingLabel = grounding?.status === 'insufficient_evidence' ? '证据不足'
            : grounding?.accepted ? '依据已核验' : grounding ? '依据待补充' : '待核验';
        PivotSafeHtml.setHtml(target, `
            <article class="knowledge-answer-card">
                <header><strong>知识库回答</strong><span>${data.modelName ? `${escapeHtml(data.modelName)} · ` : ''}${escapeHtml(knowledgeRetrievalModeLabel(data.retrievalMode))} · ${escapeHtml(groundingLabel)}</span></header>
                <div class="knowledge-answer-copy">${escapeHtml(data.answer || '')}</div>
                ${warnings.length ? `<div class="knowledge-answer-warnings">${warnings.map(escapeHtml).join('；')}</div>` : ''}
                <div class="knowledge-answer-sources"><strong>可验证来源</strong>${renderCitations(data.citations || [])}</div>
                ${renderWikiPages(data.wikiPages || [], data.wikiCitations || [])}
            </article>`);
    }

    function knowledgeRetrievalModeLabel(value = '') {
        const labels = {
            hybrid_dual_rrf_mmr: '混合检索',
            keyword_fallback: '关键词降级检索',
            confidence_rejected: '候选未通过相关性与可信度校验',
            no_candidates: '未找到候选资料',
            empty_query: '未输入有效问题'
        };
        const modes = String(value || '').split(/\s*\+\s*/).map(mode => String(mode || '').trim()).filter(Boolean);
        if (!modes.length) return '检索状态待确认';
        return [...new Set(modes.map(mode => labels[mode] || '自适应检索'))].join('、');
    }

    async function runKnowledgeSearch({ ask = false } = {}) {
        const query = document.getElementById('knowledge-product-query')?.value?.trim();
        if (!query) return showToast('请输入知识库问题', 'error');
        const modelSelect = document.getElementById('knowledge-product-model');
        const modelId = ask ? String(modelSelect?.value || '').trim() : '';
        if (ask && (!modelId || modelSelect?.disabled)) return showToast('请先选择可用的回答模型', 'error');
        searchRequest?.abort();
        const controller = new AbortController();
        searchRequest = controller;
        const account = accountKey();
        const isCurrent = () => searchRequest === controller && !controller.signal.aborted && accountKey() === account;
        const answer = document.getElementById('knowledge-product-answer');
        const results = document.getElementById('knowledge-product-results');
        if (answer) PivotSafeHtml.setHtml(answer, '<div class="knowledge-product-loading">正在检索可验证知识…</div>');
        if (results) PivotSafeHtml.setHtml(results, '');
        const filters = {
            ...(document.getElementById('knowledge-filter-verified')?.value ? { verifiedStatus: document.getElementById('knowledge-filter-verified').value } : {}),
            ...(document.getElementById('knowledge-filter-source-kind')?.value ? { sourceKind: document.getElementById('knowledge-filter-source-kind').value } : {}),
            ...(document.getElementById('knowledge-filter-updated-after')?.value ? { updatedAfter: document.getElementById('knowledge-filter-updated-after').value } : {})
        };
        const scope = window.Pivot.legacy.getRagScopeSelection?.('docs') || {};
        const thinkingEffort = ask
            ? (window.Pivot.legacy.PivotAppModels?.getSelectedThinkingEffort?.('knowledge', 'knowledge-product-model') || undefined)
            : undefined;
        try {
            const data = await fetchKnowledge(ask ? '/knowledge/ask' : '/knowledge/search', {
                method: 'POST',
                signal: controller.signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query, scope, filters, ...(ask ? { model: modelId } : {}), ...(thinkingEffort ? { thinkingEffort } : {}) })
            });
            if (!isCurrent()) return;
            if (ask) {
                renderAnswer(data);
                renderSearchResults(data.results || []);
            } else {
                if (answer) PivotSafeHtml.setHtml(answer, `<div class="knowledge-search-summary">已检索 ${Number(data.candidateCount || 0)} 个候选，当前模式：${escapeHtml(knowledgeRetrievalModeLabel(data.retrievalMode))}</div>${(data.warnings || []).map(warning => `<p>${escapeHtml(warning)}</p>`).join('')}${renderCitations(data.citations || [])}${renderWikiPages(data.wikiPages || [], data.wikiCitations || [])}`);
                renderSearchResults(data.results || []);
            }
        } catch (error) {
            if (answer && isCurrent()) PivotSafeHtml.setHtml(answer, `<div class="knowledge-product-error">${escapeHtml(error.message || '知识检索失败')}</div>`);
        } finally { if (isCurrent()) searchRequest = null; }
    }

    function documentStatusLabel(status) {
        return ({ draft: '草稿', review: '审核中', published: '已发布', expired: '已过期', archived: '已归档' })[status] || status || '-';
    }

    function verifiedStatusLabel(status) {
        return ({ verified: '已验证', unverified: '待验证', expired: '已过期' })[status] || status || '待验证';
    }

    function lifecycleStatusClass(status) {
        return ({ draft: 'is-draft', review: 'is-review', published: 'is-published', expired: 'is-expired', archived: 'is-archived' })[status] || 'is-draft';
    }

    function verifiedStatusClass(status) {
        return ({ verified: 'is-verified', unverified: 'is-unverified', expired: 'is-expired' })[status] || 'is-unverified';
    }

    function formatKnowledgeTime(value) {
        if (!value) return '—';
        return window.Pivot?.legacy?.formatRagDateToCN?.(value) || String(value);
    }

    function renderDocuments() {
        const target = document.getElementById('knowledge-product-documents');
        if (!target) return;
        if (!productState.documents.length) {
            PivotSafeHtml.setHtml(target, '<div class="knowledge-product-empty">暂无产品化知识内容。上传资料完成索引后会自动形成文档版本。</div>');
            return;
        }
        const rowOffset = (Math.max(documentPagination.cursors.length, 1) - 1) * 30;
        PivotSafeHtml.setHtml(target, `
            <div class="table-container workspace-table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th class="text-center knowledge-column-index">序号</th>
                            <th class="knowledge-column-document-title">文档名称</th>
                            <th class="text-center knowledge-column-status">状态</th>
                            <th class="text-center knowledge-column-verification">验证状态</th>
                            <th class="text-center knowledge-column-review-date">复核时间</th>
                            <th class="text-center knowledge-column-actions">操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${productState.documents.map((item, index) => {
                            const docTitle = item.title || '未命名文档';
                            const docTitleAttr = escapeAttr(docTitle);
                            return `
                            <tr>
                                <td class="text-center">${rowOffset + index + 1}</td>
                                <td title="${docTitleAttr}" aria-label="文档名称：${docTitleAttr}"><strong>${escapeHtml(docTitle)}</strong></td>
                                <td class="text-center"><span class="status-badge ${lifecycleStatusClass(item.lifecycle_status)}">${escapeHtml(documentStatusLabel(item.lifecycle_status))}</span></td>
                                <td class="text-center"><span class="status-badge ${verifiedStatusClass(item.verified_status)}">${escapeHtml(verifiedStatusLabel(item.verified_status))}</span></td>
                                <td class="text-center">${item.review_due_at ? escapeHtml(formatKnowledgeTime(item.review_due_at)) : '<span class="text-muted">—</span>'}</td>
                                <td class="text-center">
                                    <div class="knowledge-product-table-actions">
                                        <button type="button" class="btn-secondary" data-knowledge-document="${item.id}">版本</button>
                                        <button type="button" class="btn-secondary" data-knowledge-new-version="${item.id}">新草稿</button>
                                        <button type="button" class="btn-secondary" data-knowledge-governance="${item.id}">治理</button>
                                        ${(item.verified_status !== 'verified' || item.lifecycle_status === 'expired') && !['draft', 'archived'].includes(String(item.lifecycle_status || '').toLowerCase()) ? `<button type="button" class="btn-secondary" data-knowledge-verify="${item.id}">验证</button>` : ''}
                                        <button type="button" class="btn-secondary" data-knowledge-comments="${item.id}">评论</button>
                                        ${item.lifecycle_status !== 'archived' ? `<button type="button" class="btn-danger-outline" data-knowledge-archive="${item.id}">归档</button>` : ''}
                                    </div>
                                </td>
                            </tr>`;
                        }).join('')}
                    </tbody>
                </table>
            </div>
        `);
    }

    async function loadDocuments({ navigation = '', filter = false } = {}) {
        documentRequest?.abort();
        const controller = new AbortController();
        documentRequest = controller;
        const account = accountKey();
        const state = documentPagination;
        const search = filter ? document.getElementById('knowledge-document-search')?.value.trim() || '' : state.search;
        const status = filter ? document.getElementById('knowledge-document-state')?.value || '' : state.status;
        const cursors = filter ? [''] : navigation === 'next' && state.next ? [...state.cursors, state.next]
            : navigation === 'previous' && state.cursors.length > 1 ? state.cursors.slice(0, -1) : state.cursors;
        const params = new URLSearchParams({ limit: '30', search, lifecycleStatus: status, cursor: cursors.at(-1) });
        try {
            const data = await fetchKnowledge(`/knowledge/documents?${params}`, { signal: controller.signal });
            if (documentRequest !== controller || accountKey() !== account) return;
            Object.assign(state, { search, status, cursors, next: data.nextCursor || null });
            productState.documents = data.data || [];
            renderDocuments();
            const pagination = document.getElementById('knowledge-document-pagination');
            if (pagination) PivotSafeHtml.setHtml(pagination, cursors.length > 1 || state.next ? `
                <button type="button" class="btn-secondary" data-knowledge-document-page="previous" ${cursors.length === 1 ? 'disabled' : ''}>上一页</button>
                <span aria-current="page" aria-live="polite">第 ${cursors.length} 页</span>
                <button type="button" class="btn-secondary" data-knowledge-document-page="next" ${state.next ? '' : 'disabled'}>下一页</button>` : '');
        } catch (error) {
            if (!controller.signal.aborted && documentRequest === controller) throw error;
        }
    }

    const getSourceHelpers = () => window.Pivot?.getModule?.('knowledge.productSources') || {};
    function sourceStatusLabel(source) { return getSourceHelpers().sourceStatusLabel?.(source) || '-'; }
    const SOURCE_CONFIG_TEMPLATES = new Proxy({}, {
        get(_target, key) { return getSourceHelpers().SOURCE_CONFIG_TEMPLATES?.[key]; }
    });

    function renderSources() {
        const target = document.getElementById('knowledge-product-sources');
        const newSourceBtn = document.getElementById('knowledge-product-new-source');
        if (newSourceBtn) newSourceBtn.classList.toggle('hidden', !isAdminUser());
        if (!target) return;
        if (!productState.sources.length) {
            const emptyMsg = isAdminUser()
                ? '暂无局域网数据源。可点击右上角“新建数据源”添加白名单目录、内网 HTTP/API 或只读数据库。'
                : '暂无局域网数据源。局域网数据源由系统管理员统一维护。';
            PivotSafeHtml.setHtml(target, `<div class="knowledge-product-empty">${emptyMsg}</div>`);
            return;
        }
        PivotSafeHtml.setHtml(target, productState.sources.map(item => `
            <article class="knowledge-product-row">
                <div><strong>${escapeHtml(item.name || '未命名来源')}</strong><span>${escapeHtml(sourceStatusLabel(item))}${item.lastError ? ` · ${escapeHtml(item.lastError)}` : ''}</span></div>
                <div class="knowledge-product-row-actions">
                    <button type="button" class="btn-primary" data-knowledge-sync-source="${item.id}" ${item.status !== 'active' || ['running', 'queued'].includes(item.syncStatus) ? 'disabled' : ''}>立即同步</button>
                    <button type="button" class="btn-secondary" data-knowledge-source-runs="${item.id}">记录</button>
                    ${isSuperAdminUser() ? `<button type="button" class="btn-secondary" data-knowledge-source-review-deletion="${item.id}">审核删除</button>` : ''}
                    <button type="button" class="btn-secondary" data-knowledge-toggle-source="${item.id}" data-source-status="${escapeAttr(item.status)}">${item.status === 'active' ? '暂停' : '恢复'}</button>
                </div>
            </article>`).join(''));
    }

    async function loadSources() {
        window.clearTimeout(sourceRefreshTimer);
        sourceRequest?.abort();
        const controller = new AbortController();
        sourceRequest = controller;
        const account = accountKey();
        try {
            const data = await fetchKnowledge('/knowledge/sources?kind=lan', { signal: controller.signal });
            if (sourceRequest !== controller || accountKey() !== account) return;
            productState.sources = (data.data || []).filter(s => s.kind !== 'upload' && s.kind !== 'manual');
            renderSources();
            if (activeTab === 'sources' && isProductModalOpen() && productState.sources.some(item => ['queued', 'running'].includes(item.syncStatus))) {
                sourceRefreshTimer = window.setTimeout(() => { void loadSources().catch(error => showToast(error.message || '刷新同步记录失败', 'error')); }, 2500);
            }
        } catch (error) {
            if (!controller.signal.aborted && sourceRequest === controller) throw error;
        }
    }

    function jobStatusLabel(status) {
        return ({ completed: '已完成', running: '处理中', queued: '排队中', paused: '已暂停', retry_wait: '等待重试', failed: '失败', cancelled: '已取消' })[status] || status || '-';
    }

    function jobStatusClass(status) {
        return ({ completed: 'is-completed', running: 'is-running', queued: 'is-queued', paused: 'is-retry', retry_wait: 'is-retry', failed: 'is-failed', cancelled: 'is-cancelled' })[status] || 'is-queued';
    }

    function renderJobs() {
        const target = document.getElementById('knowledge-product-jobs');
        if (!target) return;
        if (!productState.jobs.length) {
            PivotSafeHtml.setHtml(target, '<div class="knowledge-product-empty">暂无索引任务记录。</div>');
            return;
        }
        PivotSafeHtml.setHtml(target, `
            <div class="table-container workspace-table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th class="text-center knowledge-column-index">序号</th>
                            <th class="text-center knowledge-column-job-document">文档</th>
                            <th class="text-center knowledge-column-status">状态</th>
                            <th class="text-center knowledge-column-job-stage">阶段</th>
                            <th class="text-center knowledge-column-job-attempts">尝试次数</th>
                            <th class="knowledge-column-job-error">错误信息</th>
                            <th class="text-center knowledge-column-updated-at">更新时间</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${productState.jobs.map((item, index) => `
                            <tr>
                                <td class="text-center">${index + 1}</td>
                                <td class="text-center" aria-label="关联文档：${Number(item.doc_id || 0)}"><strong>文档 #${Number(item.doc_id || 0)}</strong></td>
                                <td class="text-center"><span class="status-badge ${jobStatusClass(item.status)}">${escapeHtml(jobStatusLabel(item.status))}</span></td>
                                <td class="text-center" aria-label="处理阶段：${escapeAttr(item.stage || '-')}"><code class="knowledge-stage-code">${escapeHtml(item.stage || '-')}</code></td>
                                <td class="text-center">${Number(item.attempts || 0)} / ${Number(item.max_attempts || 0)}</td>
                                <td>${item.error_message ? `<span class="knowledge-job-error" aria-label="错误信息：${escapeAttr(item.error_message)}">${escapeHtml(item.error_message)}</span>` : '<span class="text-muted">—</span>'}</td>
                                <td class="text-center">${escapeHtml(item.updated_at || '—')}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        `);
    }

    async function loadJobs() {
        const account = accountKey();
        const data = await fetchKnowledge('/knowledge/ingestion-jobs?limit=100');
        if (accountKey() !== account) return;
        productState.jobs = data.data || [];
        renderJobs();
    }

    function getEvaluationTab() {
        evaluationTab ||= window.Pivot.getModule?.('knowledge.evaluation')?.createEvaluationTab({
            fetchKnowledge, escapeHtml, accountKey, isActive: () => activeTab === 'evaluation' && isProductModalOpen()
        });
        return evaluationTab;
    }

    const versionPanel = window.Pivot.getModule?.('knowledge.versions')?.createVersionPanel({
        fetchKnowledge, escapeHtml, escapeAttr, accountKey, documentStatusLabel, lifecycleStatusClass, formatKnowledgeTime, loadDocuments,
        isActive: () => isProductModalOpen() && activeTab === 'content'
    });

    async function refreshActiveTab() {
        if (activeTab === 'search') {
            const scope = document.getElementById('knowledge-product-active-scope');
            if (scope) {
                const collection = document.getElementById('rag-collection-filter')?.selectedOptions?.[0]?.textContent || '全部专题库';
                const tag = document.getElementById('rag-tag-filter')?.selectedOptions?.[0]?.textContent || '全部标签';
                const selectedDocs = window.Pivot.legacy.getRagScopeSelection?.('docs')?.docIds || [];
                scope.textContent = selectedDocs.length
                    ? `${collection} · ${tag} · 已勾选 ${selectedDocs.length} 份文档`
                    : `${collection} · ${tag}`;
            }
            const modelId = await window.Pivot.legacy.PivotAppModels?.refresh?.('knowledge', 'knowledge-product-model');
            const askButton = document.getElementById('knowledge-product-ask');
            if (askButton) askButton.disabled = !modelId;
            return;
        }
        if (activeTab === 'content') return loadDocuments();
        if (activeTab === 'sources') return loadSources();
        if (activeTab === 'jobs') return loadJobs();
        if (activeTab === 'evaluation') return getEvaluationTab()?.loadEvaluation();
    }

    function getProductModal() {
        return document.getElementById('knowledge-product-modal');
    }

    function isProductModalOpen() {
        const modal = getProductModal();
        return Boolean(modal && !modal.classList.contains('hidden'));
    }

    function switchTab(name, { focusPanel = false } = {}) {
        if (!tabs.includes(name)) return;
        if (name !== 'search') searchRequest?.abort();
        if (name !== 'sources') window.clearTimeout(sourceRefreshTimer);
        if (name !== 'evaluation') evaluationTab?.stop();
        if (name !== 'content') versionPanel?.close();
        activeTab = name;
        const modal = getProductModal();
        if (modal) {
            modal.dataset.activeTab = name;
            modal.querySelector('.knowledge-product-modal')?.setAttribute('data-active-tab', name);
        }
        const tabHost = modal?.querySelector('.knowledge-product-tabs') || modal;
        tabHost?.querySelectorAll('[data-knowledge-product-tab]').forEach(button => {
            const active = button.dataset.knowledgeProductTab === name;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-selected', active ? 'true' : 'false');
            button.tabIndex = active ? 0 : -1;
        });
        modal?.querySelectorAll('[data-knowledge-product-panel]').forEach(panel => {
            panel.classList.toggle('hidden', panel.dataset.knowledgeProductPanel !== name);
        });
        if (focusPanel) modal?.querySelector(`[data-knowledge-product-panel="${name}"]`)?.focus?.();
        refreshActiveTab().catch(error => showToast(error.message || '加载知识库数据失败', 'error'));
    }

    function openKnowledgeProduct(tab = 'search') {
        const modal = getProductModal();
        if (!modal) return;
        resetKnowledgeAccount();
        switchTab(tabs.includes(tab) ? tab : 'search');
        window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, {
            focusSelector: activeTab === 'search' ? '#knowledge-product-query' : `[data-knowledge-product-tab="${activeTab}"]`
        });
    }

    function closeKnowledgeProduct() {
        searchRequest?.abort();
        documentRequest?.abort();
        sourceRequest?.abort();
        window.clearTimeout(sourceRefreshTimer);
        evaluationTab?.stop();
        closeSourceModal();
        versionPanel?.close();
        window.Pivot.legacy.setKnowledgeModalVisibility?.(getProductModal(), false);
    }

    function resetKnowledgeAccount({ force = false } = {}) {
        const account = accountKey();
        if (!force && account === listAccount) return;
        listAccount = account;
        evaluationTab?.stop();
        evaluationTab = null;
        searchRequest?.abort();
        documentRequest?.abort();
        sourceRequest?.abort();
        window.clearTimeout(sourceRefreshTimer);
        closeSourceModal();
        window.Pivot.legacy.setKnowledgeModalVisibility?.(getProductModal(), false);
        versionPanel?.close();
        productState.documents = [];
        productState.sources = [];
        productState.jobs = [];
        Object.assign(documentPagination, { cursors: [''], next: null, search: '', status: '' });
        for (const id of ['answer', 'results', 'documents', 'sources', 'jobs', 'evaluation-summary', 'evaluation-cases', 'evaluation-runs']) {
            document.getElementById(`knowledge-product-${id}`)?.replaceChildren();
        }
        for (const id of ['knowledge-product-query', 'knowledge-document-search', 'knowledge-document-state', 'knowledge-filter-verified', 'knowledge-filter-source-kind', 'knowledge-filter-updated-after']) {
            const control = document.getElementById(id);
            if (control) control.value = '';
        }
        document.getElementById('knowledge-document-pagination')?.replaceChildren();
    }

    async function showCitation(key) {
        try {
            const data = await fetchKnowledge(`/knowledge/citations/${encodeURIComponent(key)}`);
            const citation = data.citation || {};
            const page = Number(citation.locator?.page || 0);
            const pageText = page > 0 ? `第 ${page}${Number(citation.locator?.pageEnd) > page ? `–${Number(citation.locator.pageEnd)}` : ''} 页` : '未记录页码';
            const copy = `${citation.document?.title || '来源'}\n${citation.locator?.headingPath || ''} ${pageText}\n\n${citation.quotedText || ''}`;
            const sourceUrl = String(citation.sourceUrl || '');
            const versionId = Number(citation.document?.versionId || 0);
            if (/^\/api\/knowledge\/documents\/\d+\/source$/.test(sourceUrl) && page > 0 && Number.isSafeInteger(versionId) && versionId > 0) {
                const open = await window.Pivot.legacy.showConfirm?.('知识来源', `${copy}\n\n确定后查看原文高亮预览；无法定位时可打开原文页码。`);
                if (open) {
                    const response = await apiFetch(`${API_BASE}/knowledge/citations/${encodeURIComponent(key)}/highlight`, { headers: authHeaders() });
                    if (response.ok) {
                        const url = URL.createObjectURL(await response.blob());
                        const win = window.open(url, '_blank', 'noopener,noreferrer');
                        if (!win) showToast('浏览器拦截了新窗口，请允许弹窗后重试。', 'warning');
                        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
                    } else {
                        showToast('无法精确高亮，已打开原文页码。', 'info');
                        const win = window.open(`${sourceUrl}?inline=1&versionId=${versionId}#page=${page}`, '_blank', 'noopener,noreferrer');
                        if (!win) showToast('浏览器拦截了新窗口，请允许弹窗后重试。', 'warning');
                    }
                }
            } else await window.Pivot.legacy.showAlert?.('知识来源', copy);
        } catch (error) {
            showToast(error.message || '引用预览失败', 'error');
        }
    }

    async function sendCitationEvent(button) {
        if (button.disabled) return;
        const key = button.closest('[data-knowledge-citation-feedback]')?.dataset.knowledgeCitationFeedback;
        const eventType = button.dataset.knowledgeCitationEvent;
        if (!key || !eventType) return;
        const group = button.parentElement;
        const buttons = Array.from(group?.querySelectorAll('button') || [button]);
        buttons.forEach(item => { item.disabled = true; });
        try {
            await fetchKnowledge(`/knowledge/citations/${encodeURIComponent(key)}/events`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventType })
            });
            button.textContent = '已记录';
            showToast('引用反馈已记录。');
        } catch (error) {
            buttons.forEach(item => { if (item.isConnected) item.disabled = false; });
            throw error;
        }
    }

    async function createArticle() {
        const title = await window.Pivot.legacy.showInputPrompt?.({ title: '新建知识文章', message: '输入文章标题', placeholder: '例如：采购审批操作指南' });
        if (title === null || !String(title).trim()) return;
        const content = await window.Pivot.legacy.showInputPrompt?.({ title: '新建知识文章', message: '输入文章正文', placeholder: '输入可沉淀为正式知识的内容', multiline: true });
        if (content === null || !String(content).trim()) return;
        const data = await fetchKnowledge('/knowledge/articles', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, content })
        });
        showToast('知识文章草稿已创建；可在版本中提交审核并发布。');
        await loadDocuments();
        return data;
    }

    async function createArticleVersion(documentId) {
        const title = await window.Pivot.legacy.showInputPrompt?.({ title: '创建草稿版本', message: '输入新版标题', placeholder: '输入新版标题' });
        if (title === null || !String(title).trim()) return;
        const content = await window.Pivot.legacy.showInputPrompt?.({ title: '创建草稿版本', message: '输入新版正文', placeholder: '输入新版正文', multiline: true });
        if (content === null || !String(content).trim()) return;
        await fetchKnowledge(`/knowledge/documents/${encodeURIComponent(documentId)}/versions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, content })
        });
        showToast('草稿版本已创建。');
        await loadDocuments();
    }

    async function createDraftFromChat() {
        const sessionId = await window.Pivot.legacy.showInputPrompt?.({ title: '从会话沉淀知识', message: '输入需要沉淀的会话 ID', placeholder: '输入当前或历史会话 ID' });
        if (sessionId === null || !String(sessionId).trim()) return;
        const id = String(sessionId).trim();
        const { session } = await fetchKnowledge(`/sessions/${encodeURIComponent(id)}?messageLimit=1`);
        window.Pivot.moduleApi('chat.history').openKnowledge(
            document.getElementById('knowledge-product-draft-from-chat'), id, session.title, null,
            () => void loadDocuments().catch(error => showToast(error.message || '请刷新知识库查看草稿。', 'error'))
        );
    }

    async function createDraftFromAgent() {
        const runId = await window.Pivot.legacy.showInputPrompt?.({ title: '从 Agent 沉淀知识', message: '输入已完成的 Agent 运行 ID', placeholder: '输入已完成的 Agent 运行 ID' });
        if (runId === null || !String(runId).trim()) return;
        const title = await window.Pivot.legacy.showInputPrompt?.({ title: '从 Agent 沉淀知识', message: '输入草稿标题（可选，留空使用运行标题）', placeholder: '留空使用运行标题', required: false });
        if (title === null) return;
        await fetchKnowledge('/knowledge/drafts/from-agent', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId, ...(title ? { title } : {}) })
        });
        showToast('Agent 运行已沉淀为待审核知识草稿。');
        await loadDocuments();
    }

    function openSourceModal() {
        if (!isAdminUser()) return showToast('局域网数据源仅系统管理员可配置。', 'error');
        const modal = document.getElementById('knowledge-source-modal');
        if (!modal) return;
        const kindSelect = document.getElementById('knowledge-source-kind');
        const nameInput = document.getElementById('knowledge-source-name');
        const configTextarea = document.getElementById('knowledge-source-config');
        const tipEl = document.getElementById('knowledge-source-config-tip');
        const allowAdminSources = isAdminUser();
        if (nameInput) nameInput.value = '';
        if (kindSelect) {
            kindSelect.querySelectorAll('.admin-only').forEach(opt => {
                opt.hidden = !allowAdminSources;
                opt.disabled = !allowAdminSources;
            });
            const fallbackKind = allowAdminSources ? 'local_dir' : 'lan_http';
            kindSelect.value = fallbackKind;
            const tpl = SOURCE_CONFIG_TEMPLATES[fallbackKind] || SOURCE_CONFIG_TEMPLATES.lan_http;
            if (configTextarea) configTextarea.value = tpl.template;
            if (tipEl) tipEl.textContent = tpl.tip;
        }
        window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#knowledge-source-name' });
    }

    function closeSourceModal() {
        const modal = document.getElementById('knowledge-source-modal');
        if (modal) window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, false);
    }

    async function handleSourceSubmit(event) {
        event?.preventDefault?.();
        const submit = event.target.querySelector('#knowledge-source-submit');
        if (!submit || submit.disabled) return;
        const account = accountKey();
        const kind = document.getElementById('knowledge-source-kind')?.value || 'local_dir';
        const name = document.getElementById('knowledge-source-name')?.value?.trim();
        if (!name) return showToast('请输入数据源名称', 'error');
        const configText = document.getElementById('knowledge-source-config')?.value?.trim();
        let config = {};
        if (configText) {
            try {
                config = JSON.parse(configText);
            } catch (_) {
                return showToast('配置参数必须是有效 JSON', 'error');
            }
        }
        submit.disabled = true;
        try {
            await fetchKnowledge('/knowledge/sources', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, kind, config, syncMode: 'manual' })
            });
            if (accountKey() === account) {
                showToast('局域网数据源已创建。');
                closeSourceModal();
                if (isProductModalOpen() && activeTab === 'sources') await loadSources();
            }
        } catch (error) {
            showToast(error.message || '创建数据源失败', 'error');
        } finally {
            submit.disabled = false;
        }
    }

    async function withKnowledgeProductAction(button, action) {
        if (button.disabled) return;
        button.disabled = true;
        try {
            await action();
        } finally {
            if (button.isConnected) button.disabled = false;
        }
    }

    async function syncSource(id) {
        try {
            const data = await fetchKnowledge(`/knowledge/sources/${encodeURIComponent(id)}/sync`, { method: 'POST' });
            showToast(`同步任务 #${Number(data.result?.runId || 0)} 已提交，可在「记录」查看进度。`, 'info');
            await loadSources();
        } catch (error) {
            showToast(error.message || '同步失败', 'error');
        }
    }

    async function toggleSource(id, status) {
        try {
            const action = status === 'active' ? 'pause' : 'resume';
            const toastMsg = status === 'active' ? '数据源已暂停同步。' : '数据源已恢复。';
            await fetchKnowledge(`/knowledge/sources/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
            showToast(toastMsg);
            await loadSources();
        } catch (error) {
            showToast(error.message || '更新来源状态失败', 'error');
        }
    }

    async function showSourceRuns(sourceId) {
        try {
            const data = await fetchKnowledge(`/knowledge/sources/${encodeURIComponent(sourceId)}/runs?limit=20`);
            const runs = data.data || [];
            if (!runs.length) {
                await window.Pivot.legacy.showAlert?.('数据源同步记录', '暂无同步记录。可点击“立即同步”发起首次抓取。');
                return;
            }
            const status = { completed: '成功', failed: '失败', partial: '部分完成', queued: '排队中', running: '同步中' };
            const copy = runs.map(item => `#${item.id} · ${status[item.status] || '状态待确认'} · ${item.triggerType === 'manual' ? '手动触发' : '定时触发'} · 新增 ${Number(item.summary?.created || 0)} / 更新 ${Number(item.summary?.changed || 0)} / 归档 ${Number(item.summary?.archived || 0)}${item.summary?.deletionBlocked ? ' · 删除同步已受保护' : ''}${item.summary?.unresolvedIdentityCount ? ` · ${item.summary.unresolvedIdentityCount} 份历史资料待核对来源标识` : ''}${item.summary?.failures?.length ? ` · 失败 ${item.summary.failures.length} 项` : ''} · ${item.completedAt || item.startedAt || item.createdAt || ''}${item.errorMessage ? ` · ${item.errorMessage}` : ''}`).join('\n\n');
            await window.Pivot.legacy.showAlert?.('数据源同步记录', copy);
        } catch (error) {
            showToast(error.message || '加载同步记录失败', 'error');
        }
    }

    async function reviewSourceDeletion(sourceId) {
        const account = accountKey();
        const data = await fetchKnowledge(`/knowledge/sources/${encodeURIComponent(sourceId)}/runs?limit=1`);
        if (accountKey() !== account || !isProductModalOpen()) return;
        const run = data.data?.[0];
        const preview = run?.summary?.deletionPreview;
        if (!preview || !run.summary?.scanComplete || !run.summary?.deletionBlocked) return showToast('最近一次同步没有可审批的完整删除预览。', 'info');
        if (preview.truncated) return showToast('删除预览超过 50 项，请先缩小范围后重新同步。', 'error');
        const names = (preview.documents || []).map(item => `• ${item.type === 'wiki' ? 'Wiki 页面' : '文档'}：${item.title}`).join('\n');
        const confirmed = await window.Pivot.legacy.showConfirm?.('审批数据源删除', `完整扫描发现 ${preview.count} 份资料在源端缺失：\n${names}\n\n确认审批并立即重新扫描？仅在范围完全一致时归档，审批 30 分钟内有效且只能使用一次。`);
        if (!confirmed || accountKey() !== account || !isProductModalOpen()) return;
        const dataApproval = await fetchKnowledge(`/knowledge/sources/${encodeURIComponent(sourceId)}/deletion-approvals`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId: run.id })
        });
        const dataSync = await fetchKnowledge(`/knowledge/sources/${encodeURIComponent(sourceId)}/sync`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approvalId: dataApproval.approval.id })
        });
        showToast(`审批复扫任务 #${Number(dataSync.result?.runId || 0)} 已提交，请在「记录」核对归档结果。`, 'info');
        await loadSources();
    }

    async function configureGovernance(documentId) {
        const contentOwnerUserId = await window.Pivot.legacy.showInputPrompt?.({ title: '文档治理', message: '责任人用户 ID（留空保持当前；仅支持文档所有者或系统管理员）', placeholder: '例如：12', required: false });
        if (contentOwnerUserId === null) return;
        const verifierUserId = await window.Pivot.legacy.showInputPrompt?.({ title: '文档治理', message: '验证人用户 ID（留空保持当前；仅支持文档所有者或系统管理员）', placeholder: '例如：15', required: false });
        if (verifierUserId === null) return;
        const freshnessPolicy = await window.Pivot.legacy.showInputPrompt?.({ title: '文档治理', message: '复核策略（manual / 30d / 90d / 180d / 365d）', placeholder: 'manual / 30d / 90d / 180d / 365d', value: '90d' });
        if (freshnessPolicy === null || !String(freshnessPolicy).trim()) return;
        const verifiedStatus = await window.Pivot.legacy.showInputPrompt?.({ title: '文档治理', message: '验证状态（verified / unverified / expired）', placeholder: 'verified / unverified / expired', value: 'unverified' });
        if (verifiedStatus === null || !String(verifiedStatus).trim()) return;
        await fetchKnowledge(`/knowledge/documents/${encodeURIComponent(documentId)}/governance`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ...(contentOwnerUserId ? { contentOwnerUserId: Number(contentOwnerUserId) } : {}),
                ...(verifierUserId ? { verifierUserId: Number(verifierUserId) } : {}),
                freshnessPolicy,
                verifiedStatus
            })
        });
        showToast('文档治理信息已更新。');
        await loadDocuments();
    }

    async function verifyDocument(documentId) {
        await fetchKnowledge(`/knowledge/documents/${encodeURIComponent(documentId)}/verify`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'verified' })
        });
        showToast('文档已验证并恢复为正式知识。');
        await loadDocuments();
    }

    async function manageComments(documentId) {
        const data = await fetchKnowledge(`/knowledge/documents/${encodeURIComponent(documentId)}/comments`);
        const existing = (data.data || []).map(item => `${item.status === 'resolved' ? '已解决' : '待处理'} · ${item.kind === 'correction' ? '纠错' : '评论'} · ${item.user_name || '用户'}\n${item.content}`).join('\n\n') || '暂无评论';
        const next = await window.Pivot.legacy.showInputPrompt?.({ title: '文档评论与纠错', message: `${existing}\n\n新增评论或纠错（以“纠错:”开头将标记为纠错）：`, placeholder: '例如：纠错：第 2 步应增加风险评估', multiline: true, required: false });
        if (next === null || !String(next).trim()) return;
        const correction = /^纠错[:：]/.test(next);
        await fetchKnowledge(`/knowledge/documents/${encodeURIComponent(documentId)}/comments`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: correction ? 'correction' : 'comment', content: next.replace(/^纠错[:：]\s*/, '') })
        });
        showToast('评论已提交。');
    }

    async function archiveDocument(button) {
        const docId = button.dataset.knowledgeArchive;
        if (!docId || button.disabled) return;
        const account = accountKey();
        button.disabled = true;
        try {
            const confirmed = await window.Pivot.legacy.showConfirm?.('归档知识文档', '归档后该文档将不再参与知识库检索，确认归档？');
            if (!confirmed || accountKey() !== account || !isProductModalOpen()) return;
            await fetchKnowledge(`/knowledge/documents/${encodeURIComponent(docId)}/archive`, { method: 'POST' });
            showToast('文档已归档。');
            await loadDocuments();
        } finally {
            if (button.isConnected) button.disabled = false;
        }
    }

    document.addEventListener('click', event => {
        if (event.target === getProductModal()) return closeKnowledgeProduct();
        const open = event.target.closest('[data-knowledge-product-open]');
        if (open) return openKnowledgeProduct(open.dataset.knowledgeProductTab || 'search');
        if (event.target.closest('[data-knowledge-product-close]')) return closeKnowledgeProduct();
        const tab = event.target.closest('[data-knowledge-product-tab]');
        if (tab) return switchTab(tab.dataset.knowledgeProductTab);
        if (event.target.closest('#knowledge-product-search')) return void runKnowledgeSearch({ ask: false });
        if (event.target.closest('#knowledge-product-ask')) return void runKnowledgeSearch({ ask: true });
        const documentPage = event.target.closest('[data-knowledge-document-page]');
        if (documentPage) return void loadDocuments({ navigation: documentPage.dataset.knowledgeDocumentPage }).catch(error => showToast(error.message, 'error'));
        const citation = event.target.closest('[data-knowledge-citation]');
        if (citation) return void showCitation(citation.dataset.knowledgeCitation);
        const citationEvent = event.target.closest('[data-knowledge-citation-event]');
        if (citationEvent) return void sendCitationEvent(citationEvent).catch(error => showToast(error.message || '引用反馈失败', 'error'));
        if (event.target.closest('#knowledge-product-new-article')) return void createArticle().catch(error => showToast(error.message || '创建文章失败', 'error'));
        if (event.target.closest('#knowledge-product-draft-from-chat')) return void createDraftFromChat().catch(error => showToast(error.message || '沉淀会话草稿失败', 'error'));
        if (event.target.closest('#knowledge-product-draft-from-agent')) return void createDraftFromAgent().catch(error => showToast(error.message || '沉淀 Agent 草稿失败', 'error'));
        const newVersion = event.target.closest('[data-knowledge-new-version]');
        if (newVersion) return void createArticleVersion(newVersion.dataset.knowledgeNewVersion).catch(error => showToast(error.message || '创建草稿失败', 'error'));
        const versions = event.target.closest('[data-knowledge-document]');
        if (versions) return void versionPanel?.show(versions.dataset.knowledgeDocument).catch(error => showToast(error.message || '加载版本失败', 'error'));
        const archive = event.target.closest('[data-knowledge-archive]');
        if (archive) return void archiveDocument(archive).catch(error => showToast(error.message || '归档失败', 'error'));
        if (event.target.closest('#knowledge-product-new-source')) return void openSourceModal();
        if (event.target.closest('#knowledge-source-modal-close') || event.target.closest('#knowledge-source-modal-cancel') || event.target === document.getElementById('knowledge-source-modal')) return void closeSourceModal();
        const sync = event.target.closest('[data-knowledge-sync-source]');
        if (sync && !sync.disabled) {
            sync.disabled = true;
            return void syncSource(sync.dataset.knowledgeSyncSource).catch(error => showToast(error.message || '同步失败', 'error')).finally(() => { if (sync.isConnected) sync.disabled = false; });
        }
        const toggle = event.target.closest('[data-knowledge-toggle-source]');
        if (toggle && !toggle.disabled) {
            toggle.disabled = true;
            return void toggleSource(toggle.dataset.knowledgeToggleSource, toggle.dataset.sourceStatus).catch(error => showToast(error.message || '更新来源失败', 'error')).finally(() => { if (toggle.isConnected) toggle.disabled = false; });
        }
        const sourceRuns = event.target.closest('[data-knowledge-source-runs]');
        if (sourceRuns) return void showSourceRuns(sourceRuns.dataset.knowledgeSourceRuns).catch(error => showToast(error.message || '加载同步记录失败', 'error'));
        const sourceDeletionReview = event.target.closest('[data-knowledge-source-review-deletion]');
        if (sourceDeletionReview) return void withKnowledgeProductAction(sourceDeletionReview, () => reviewSourceDeletion(sourceDeletionReview.dataset.knowledgeSourceReviewDeletion))
            .catch(error => showToast(error.message || '审核数据源删除失败', 'error'));
        const governance = event.target.closest('[data-knowledge-governance]');
        if (governance) return void withKnowledgeProductAction(governance, () => configureGovernance(governance.dataset.knowledgeGovernance))
            .catch(error => showToast(error.message || '更新治理信息失败', 'error'));
        const verify = event.target.closest('[data-knowledge-verify]');
        if (verify) return void withKnowledgeProductAction(verify, () => verifyDocument(verify.dataset.knowledgeVerify))
            .catch(error => showToast(error.message || '验证文档失败', 'error'));
        const comments = event.target.closest('[data-knowledge-comments]');
        if (comments) return void manageComments(comments.dataset.knowledgeComments).catch(error => showToast(error.message || '加载评论失败', 'error'));
        const diff = event.target.closest('[data-knowledge-version-diff]');
        if (diff) return void versionPanel?.showDiff(diff).catch(error => showToast(error.message || '加载版本差异失败', 'error'));
        if (event.target.closest('#knowledge-product-refresh-jobs')) return void loadJobs().catch(error => showToast(error.message || '加载任务失败', 'error'));
        if (activeTab === 'evaluation' && evaluationTab?.handleClick(event)) return;
        const versionAction = event.target.closest('[data-knowledge-version-action]');
        if (versionAction) return void versionPanel?.performAction(versionAction).catch(error => showToast(error.message || '更新版本状态失败', 'error'));
    });

    document.addEventListener('change', event => {
        if (event.target?.id === 'knowledge-source-kind') {
            const kind = event.target.value;
            const configTextarea = document.getElementById('knowledge-source-config');
            const tipEl = document.getElementById('knowledge-source-config-tip');
            const templateInfo = SOURCE_CONFIG_TEMPLATES[kind] || SOURCE_CONFIG_TEMPLATES.local_dir;
            if (configTextarea) configTextarea.value = templateInfo.template;
            if (tipEl) tipEl.textContent = templateInfo.tip;
        }
    });

    document.addEventListener('submit', event => {
        if (event.target?.id === 'knowledge-document-filters') {
            event.preventDefault();
            void loadDocuments({ filter: true }).catch(error => showToast(error.message, 'error'));
            return;
        }
        if (event.target?.id === 'knowledge-source-form') {
            return void handleSourceSubmit(event);
        }
    });
    document.addEventListener('pivot:app-shown', resetKnowledgeAccount);

    document.addEventListener('keydown', event => {
        if (!isProductModalOpen() || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const current = event.target.closest('[data-knowledge-product-tab]');
        const host = getProductModal()?.querySelector('.knowledge-product-tabs');
        if (!current || !host?.contains(current)) return;
        const index = tabs.indexOf(current.dataset.knowledgeProductTab);
        if (index < 0) return;
        event.preventDefault();
        const nextIndex = event.key === 'Home' ? 0
            : event.key === 'End' ? tabs.length - 1
                : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        const next = tabs[nextIndex];
        switchTab(next);
        host.querySelector(`[data-knowledge-product-tab="${next}"]`)?.focus?.();
    });

    document.addEventListener('pivot:workspace-mounted', event => {
        if (event.detail?.name === 'knowledge' && isProductModalOpen()) switchTab(activeTab);
    });
    document.addEventListener('pivot:knowledge-opened', () => {
        if (isProductModalOpen()) switchTab(activeTab);
    });

    window.Pivot?.exposeModule?.('knowledge.product', {
        closeKnowledgeProduct,
        loadDocuments,
        loadEvaluation: () => getEvaluationTab()?.loadEvaluation(),
        loadJobs,
        loadSources,
        openKnowledgeProduct,
        resetAccount: () => resetKnowledgeAccount({ force: true }),
        switchTab
    });
})();
