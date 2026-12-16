// 知识库资料列表、统计与诊断面板。
/* eslint-disable no-undef */
const ensureRagDetailModal = () => {
    let modal = document.getElementById('rag-detail-modal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'rag-detail-modal';
    modal.className = 'modal-overlay hidden rag-detail-modal-overlay';
    modal.dataset.knowledgeModal = '1';
    modal.setAttribute('aria-hidden', 'true');
    PivotSafeHtml.setHtml(modal, `
        <div class="modal workspace-modal knowledge-doc-detail" role="dialog" aria-modal="true" aria-labelledby="rag-detail-title">
            <header class="workspace-modal-header">
                <h3 id="rag-detail-title">知识库文档详情</h3>
                <button type="button" id="rag-detail-close-btn" class="btn-secondary btn-danger-outline workspace-modal-close" data-knowledge-modal-close aria-label="关闭文档详情">关闭</button>
            </header>
            <div class="workspace-modal-body" role="region" aria-label="文档详情内容" tabindex="0">
                <dl id="rag-detail-overview" class="knowledge-metrics-grid" aria-label="文档概况"></dl>
                <dl id="rag-detail-meta" class="knowledge-doc-meta" aria-label="文档元数据"></dl>
                <section aria-labelledby="rag-detail-chunks-title">
                    <div class="workspace-section-head knowledge-doc-chunks-head">
                        <h3 id="rag-detail-chunks-title">分块预览</h3>
                        <p id="rag-detail-subtitle"></p>
                    </div>
                    <div id="rag-detail-chunks"></div>
                </section>
            </div>
        </div>
    `);
    document.body.appendChild(modal);
    modal.addEventListener('click', (event) => {
        if (event.target === modal || event.target.closest('#rag-detail-close-btn')) {
            window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, false);
        }
    });
    return modal;
};

const ensureRagAuditModal = () => {
    let modal = document.getElementById('rag-audit-modal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'rag-audit-modal';
    modal.className = 'modal-overlay hidden rag-detail-modal-overlay';
    modal.dataset.knowledgeModal = '1';
    modal.setAttribute('aria-hidden', 'true');
    PivotSafeHtml.setHtml(modal, `
        <div class="modal rag-detail-modal" role="dialog" aria-modal="true" aria-labelledby="rag-audit-title">
            <div class="rag-detail-header">
                <div>
                    <h3 id="rag-audit-title">知识库删除审计</h3>
                    <p class="model-modal-desc">仅 admin 权限层级可见，保留用户删除后的文档元数据、源文件路径与索引状态。</p>
                </div>
                <button type="button" id="rag-audit-close-btn" class="btn-danger-outline" data-knowledge-modal-close aria-label="关闭删除审计">关闭</button>
            </div>
            <div class="table-container rag-audit-table-wrap">
                <table class="data-table compact-table">
                    <thead>
                        <tr>
                            <th style="width: 50px;" class="text-center">序号</th>
                            <th>文档</th>
                            <th>上传者</th>
                            <th>删除人</th>
                            <th>状态</th>
                            <th>分块</th>
                            <th>源文件</th>
                            <th>删除时间</th>
                        </tr>
                    </thead>
                    <tbody id="rag-audit-body"></tbody>
                </table>
            </div>
        </div>
    `);
    document.body.appendChild(modal);
    modal.addEventListener('click', (event) => {
        if (event.target === modal || event.target.closest('#rag-audit-close-btn')) {
            window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, false);
        }
    });
    return modal;
};

const renderRagAuditRows = (items = []) => {
    if (!items.length) {
        return '<tr><td colspan="8" class="text-center muted-text">暂无已删除知识库文档</td></tr>';
    }
    return items.map((item, index) => {
        const deletedByLabel = item.deleted_by_nickname || item.deleted_by_username
            || (Number(item.deleted_by_user) > 0 ? `用户 ${item.deleted_by_user}` : '系统清理');
        return `
        <tr>
            <td class="text-center">${index + 1}</td>
            <td title="${window.Pivot.legacy.escapeRagHtml(item.name)}">${window.Pivot.legacy.escapeRagHtml(item.name)}</td>
            <td>${window.Pivot.legacy.escapeRagHtml(item.nickname || item.username || `用户 ${item.user_id || '-'}`)}</td>
            <td>${window.Pivot.legacy.escapeRagHtml(deletedByLabel)}</td>
            <td>${window.Pivot.legacy.escapeRagHtml(getRagStatusLabel(item.status))}</td>
            <td>${Number(item.indexed_chunks || item.chunk_count || 0)} / ${Number(item.chunk_count || 0)}</td>
            <td title="${window.Pivot.legacy.escapeRagHtml(item.source_path || '')}">${window.Pivot.legacy.escapeRagHtml(item.source_path || '-')}</td>
            <td>${window.Pivot.legacy.formatRagDateToCN(item.deleted_at)}</td>
        </tr>
    `;
    }).join('');
};

function enableChatToolFromWorkspace(tool, message) {
    const storageMap = {
        rag: 'pivot_chat_rag_enabled',
        mcp: 'pivot_chat_mcp_enabled'
    };
    if (!storageMap[tool]) return;
    try {
        localStorage.setItem(storageMap[tool], 'true');
    } catch (e) {
        // 本地存储不可用时，仍然尝试同步当前页面按钮状态。
    }
    window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('chat');
    window.Pivot.legacy.syncChatToolToggles?.();
    document.getElementById('user-input')?.focus();
    if (message) showToast(message, 'success');
}

let ragChunkMarkdown;

function renderRagChunkMarkdown(content, escape) {
    if (typeof marked === 'undefined' || !marked.Marked) return `<p>${escape(content)}</p>`;
    ragChunkMarkdown ||= new marked.Marked().use({
        breaks: true,
        renderer: {
            html({ text }) { return escape(text.replace(/<\/(?:thought|think|thinking)\s*>/gi, '')); },
            link({ tokens }) { return this.parser.parseInline(tokens); },
            image({ text }) { return escape(text); }
        },
        extensions: [{
            name: 'knowledgeThought',
            level: 'block',
            tokenizer(source) {
                const match = /^<(thought|think|thinking)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/i.exec(source);
                if (match) return { type: 'knowledgeThought', raw: match[0], text: match[2].trim() };
            },
            renderer(token) {
                return token.text ? `<details class="knowledge-chunk-thought"><summary>模型思考内容</summary><p>${escape(token.text)}</p></details>` : '';
            }
        }]
    });
    try { return ragChunkMarkdown.parse(content); }
    catch (_) { return `<p>${escape(content)}</p>`; }
}

const showRagDetailModal = (data, refresh = false) => {
    const modal = ensureRagDetailModal();
    const doc = data.doc || {};
    modal.dataset.trackingDoc = doc.index_job_status || doc.graph_repair_status === 'pending' ? String(doc.id) : '';
    const isMarkdown = /\.(?:md|markdown)$/i.test(doc.name || '');
    const chunks = Array.isArray(data.chunks) ? data.chunks : [];
    const total = Number(data.totalChunks ?? chunks.length);
    const { escapeRagHtml: escape, formatRagDateToCN: formatDate } = window.Pivot.legacy;
    const coverage = doc.extraction_coverage_json || {};
    const enabled = Number(doc.is_enabled ?? 1) === 1;
    const statusClass = knowledgeStatusClass(doc);
    const badge = (text, state) => `<span class="status-badge ${state}">${escape(text)}</span>`;
    const field = (label, value, fullWidth = false) => `
        <div${fullWidth ? ' class="knowledge-doc-meta-wide"' : ''}><dt>${label}</dt><dd>${value}</dd></div>`;
    const pageList = pages => Array.isArray(pages) ? pages.slice(0, 100).join('、') : '';
    const omittedPages = pageList(coverage.omittedPages);
    const failedPages = pageList(coverage.failedPages);
    const pageCount = coverage.processedPages != null && coverage.sourcePageCount != null
        ? ` · ${coverage.processedPages} / ${coverage.sourcePageCount} 页` : '';
    const coverageText = typeof coverage.complete === 'boolean'
        ? `${coverage.complete ? '已完整处理' : '部分可用'}${pageCount}${coverage.truncated ? ' · 正文已截断' : ''}` : '暂无覆盖记录';

    modal.querySelector('#rag-detail-title').textContent = doc.name || '知识库文档详情';
    modal.querySelector('#rag-detail-subtitle').textContent = total > chunks.length
        ? `共 ${total} 个分块，当前展示 ${chunks.length} 个` : `共 ${total} 个分块`;
    PivotSafeHtml.setHtml(modal.querySelector('#rag-detail-overview'), [
        field('解析状态', badge(knowledgeProcessingLabel(doc), statusClass === 'lexical_ready' ? 'ready' : statusClass)),
        field('生效状态', badge(enabled ? '已启用' : '已停用', enabled ? 'ready' : 'error')),
        field('处理进度', `<span role="status">${knowledgeProgressLabel(doc)}</span>`),
        field('正文覆盖', escape(coverageText))
    ].join(''));
    PivotSafeHtml.setHtml(modal.querySelector('#rag-detail-meta'), [
        field('创建时间', escape(formatDate(doc.created_at))),
        field('更新时间', escape(formatDate(doc.updated_at || doc.processed_at))),
        doc.graph_repair_status ? field('图谱状态', doc.graph_repair_status === 'unknown'
            ? '暂时无法获取图谱状态，请稍后刷新。' : doc.graph_repair_status === 'failed'
            ? '图谱未完整生成，请在本文档的知识图谱中重建。' : '图谱未完整生成，系统将自动补建。', true) : '',
        'source_path' in doc && !doc.source_path ? field('文档重建', '缺少原文件，请重新上传文档', true) : '',
        coverage.ocrLimitPages ? field('扫描页上限', `有 ${Number(coverage.ocrLimitPages)} 页超出 ${Number(coverage.ocrMaxPages)} 页上限，请拆分文档或联系管理员调高上限后续处理。`, true) : '',
        omittedPages ? field('未处理页', escape(omittedPages), true) : '',
        failedPages ? field('失败页', escape(failedPages), true) : '',
        field('索引版本', escape(doc.index_fingerprint || '暂无版本记录'), true)
    ].join(''));
    PivotSafeHtml.setHtml(modal.querySelector('#rag-detail-chunks'), chunks.length
        ? chunks.map((chunk, index) => {
            const content = String(chunk.content || '');
            return `
            <article class="knowledge-doc-chunk">
                <header>
                    <strong>分块 ${index + 1}</strong>
                    <span>${Number(chunk.length || content.length)} 字</span>
                </header>
                <div class="knowledge-doc-chunk-copy${isMarkdown ? ' is-markdown' : ''}">${isMarkdown ? renderRagChunkMarkdown(content, escape) : `<p>${escape(content)}</p>`}</div>
            </article>`;
        }).join('')
        : '<div class="rag-debug-empty">暂无可预览分块</div>');
    if (refresh) return;
    window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#rag-detail-close-btn' });
    modal.querySelector('.workspace-modal-body').scrollTop = 0;
};

let ragAuditLoadSequence = 0;
let ragDetailLoadSequence = 0;
let ragDebugLoadSequence = 0;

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
    const seq = ++ragDebugLoadSequence;
    const account = String(window.Pivot?.legacy?.currentUser?.id ?? '');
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
            headers: { ...authHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                query,
                ragScope: window.Pivot.legacy.getRagScopeSelection?.('debug') || {},
                scoreThreshold: document.getElementById('rag-debug-score-threshold')?.value,
                topK: document.getElementById('rag-debug-top-k')?.value,
                candidateLimit: document.getElementById('rag-debug-candidate-limit')?.value
            })
        });
        const data = await res.json().catch(() => ({}));
        if (seq !== ragDebugLoadSequence || String(window.Pivot?.legacy?.currentUser?.id ?? '') !== account) return;
        if (!res.ok || data.error) throw new Error(data.error || '检索测试失败');
        renderRagDebugResults(data);
    } catch (e) {
        if (seq !== ragDebugLoadSequence || String(window.Pivot?.legacy?.currentUser?.id ?? '') !== account) return;
        showToast(e.message || '检索测试失败', 'error');
        if (results) PivotSafeHtml.setHtml(results, '<div class="rag-debug-empty">检索测试失败，请调整问题或稍后重试</div>');
    } finally {
        if (button && seq === ragDebugLoadSequence) {
            button.disabled = false;
            button.textContent = originalText;
            button.removeAttribute('aria-busy');
        }
    }
};

window.Pivot.legacy.showKnowledgeDocDetail = async (id, { refresh = false } = {}) => {
    const seq = ++ragDetailLoadSequence;
    const account = String(window.Pivot?.legacy?.currentUser?.id ?? '');
    try {
        const res = await apiFetch(`${API_BASE}/rag/docs/${id}?limit=50`, { headers: authHeaders() });
        const data = await res.json().catch(() => ({}));
        if (seq !== ragDetailLoadSequence || String(window.Pivot?.legacy?.currentUser?.id ?? '') !== account || document.body?.dataset?.activeWorkspace !== 'knowledge') return;
        if (!res.ok || data.error) throw new Error(data.error || '详情加载失败');
        if (refresh && document.querySelector('#rag-detail-modal:not(.hidden)')?.dataset.trackingDoc !== String(id)) return;
        showRagDetailModal(data, refresh);
    } catch (e) {
        if (seq === ragDetailLoadSequence && String(window.Pivot?.legacy?.currentUser?.id ?? '') === account) {
            showToast(e.message || '详情加载失败', 'error');
        }
    }
};

window.Pivot.legacy.sendRagFeedback = async (button) => {
    if (!button || button.disabled) return;
    const actionGroup = button.parentElement;
    const groupButtons = Array.from(actionGroup?.querySelectorAll('.rag-feedback-btn') || [button]);
    groupButtons.forEach(item => { item.disabled = true; });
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
        button.classList.add('is-selected');
        button.textContent = '已记录';
        showToast('反馈已记录');
    } catch (e) {
        groupButtons.forEach(item => { if (item.isConnected) item.disabled = false; });
        showToast(e.message || '反馈失败', 'error');
    }
};

window.Pivot.legacy.showKnowledgeDocAudit = async () => {
    if (!isSuperAdminUser()) {
        showToast('仅 admin 权限层级可查看知识库删除审计', 'error');
        return;
    }
    const seq = ++ragAuditLoadSequence;
    const account = String(window.Pivot?.legacy?.currentUser?.id ?? '');
    try {
        const res = await apiFetch(`${API_BASE}/rag/admin/docs/audit?limit=100`, { headers: authHeaders() });
        const data = await res.json().catch(() => ({}));
        if (seq !== ragAuditLoadSequence || String(window.Pivot?.legacy?.currentUser?.id ?? '') !== account || document.body?.dataset?.activeWorkspace !== 'knowledge') return;
        if (!res.ok || data.error) throw new Error(data.error || '删除审计加载失败');
        const modal = ensureRagAuditModal();
        const body = modal.querySelector('#rag-audit-body');
        if (body) PivotSafeHtml.setHtml(body, renderRagAuditRows(data.data || []));
        window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#rag-audit-close-btn' });
    } catch (e) {
        if (seq === ragAuditLoadSequence && String(window.Pivot?.legacy?.currentUser?.id ?? '') === account) {
            showToast(e.message || '删除审计加载失败', 'error');
        }
    }
};

function renderRagDocsPagination(total, page, limit) {
    const pageSizeOptions = typeof RAG_DOCS_PAGE_SIZE_OPTIONS !== 'undefined' ? RAG_DOCS_PAGE_SIZE_OPTIONS : [15, 50, 100];
    window.Pivot.legacy.renderWorkspacePagination?.('pagination-ragDocs', {
        total,
        page,
        limit,
        pageSizeOptions,
        onPageChange: targetPage => window.Pivot.legacy.loadKnowledgeDocs(targetPage),
        onLimitChange: nextLimit => {
            if (typeof ragDocsPageSize !== 'undefined') ragDocsPageSize = nextLimit;
            window.Pivot.legacy.loadKnowledgeDocs(1);
        }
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

let ragDocsLoadSequence = 0;
let ragDocsBgSequence = 0;
let ragStatsLoadSequence = 0;

async function refreshRagStats(summaryUrl, requestSequence, controlsPromise, requestUserId) {
    const statsSequence = ++ragStatsLoadSequence;
    const [summaryResult] = await Promise.allSettled([
        fetchKnowledgeJson(summaryUrl, { headers: authHeaders() }), controlsPromise
    ]);
    if (requestSequence !== ragDocsLoadSequence || statsSequence !== ragStatsLoadSequence
        || String(currentUser?.id ?? '') !== String(requestUserId ?? '')) return;
    const summary = summaryResult.status === 'fulfilled' ? summaryResult.value : null;
    renderRagSummary(summary);
    const partialItems = [...ragControlLoadErrors];
    if (!summary) partialItems.push('统计摘要');
    setKnowledgeWorkbenchState(partialItems.length ? 'partial' : '',
        partialItems.length ? `文档已加载，但${partialItems.join('、') || '部分数据'}暂不可用。` : '',
        { retry: partialItems.length > 0 });
}

window.Pivot.legacy.loadKnowledgeDocs = async (page = ragDocsPage, { background = false } = {}) => {
    syncRagCacheUser();
    const requestUserId = ragCacheUserId;
    const requestSequence = background ? ragDocsLoadSequence : ++ragDocsLoadSequence;
    const bgSequence = background ? ++ragDocsBgSequence : ragDocsBgSequence;
    stopRagRefresh();
    ragDocsPage = Math.max(Number(page) || 1, 1);
    if (!background) {
        resetDocumentQuality();
        setKnowledgeWorkbenchState('loading', '正在加载知识库…');
    }
    try {
        // 专题与标签控件在自身链路中保持依赖顺序，但不再阻塞文档表格首屏。
        const controlsPromise = background ? Promise.resolve() : Promise.all([
            Promise.resolve(window.Pivot.legacy.loadKnowledgeCollections?.()).then(() => window.Pivot.legacy.refreshRagTagControlsForSelectedCollections?.()),
            window.Pivot.getModule?.('knowledge.retrievalSummary')?.loadKnowledgeUploaders?.()
        ]).catch(error => console.warn('知识库筛选控件加载失败，先显示文档列表：', error));
        const filterString = window.Pivot.getModule?.('knowledge.filters')?.buildQuery?.() || '';
        const summaryUrl = `${API_BASE}/rag/summary?view=documents&queue=active${filterString ? `&${filterString}` : ''}`;
        const requestedLimit = typeof ragDocsPageSize !== 'undefined' ? ragDocsPageSize : 15;
        const docsPromise = fetchKnowledgeJson(`${API_BASE}/rag/docs?page=${ragDocsPage}&limit=${requestedLimit}${filterString ? `&${filterString}` : ''}`, { headers: authHeaders() });
        const [docsResult] = await Promise.allSettled([docsPromise]);
        if (requestSequence !== ragDocsLoadSequence || (background && bgSequence !== ragDocsBgSequence) || String(currentUser?.id ?? '') !== requestUserId) return;
        if (docsResult.status !== 'fulfilled') throw docsResult.reason || new Error('文档列表加载失败');
        const payload = docsResult.value || {};
        const docs = Array.isArray(payload) ? payload : (payload.data || []);
        if (!Array.isArray(docs)) throw new Error('文档列表响应格式无效');
        const total = Array.isArray(payload) ? docs.length : Number(payload.total || docs.length);
        const pageSize = Array.isArray(payload) ? requestedLimit : Number(payload.limit || requestedLimit);
        const pageNo = Array.isArray(payload) ? ragDocsPage : Number(payload.page || ragDocsPage);
        const totalPages = Math.max(1, Math.ceil(total / Math.max(pageSize, 1)));
        if (docs.length === 0 && total > 0 && pageNo > totalPages) {
            return window.Pivot.legacy.loadKnowledgeDocs(totalPages, { background });
        }
        const statusChanged = background && (docs.length !== ragDocsCache.length || docs.some((doc, i) =>
            String(doc.id) !== String(ragDocsCache[i]?.id) || doc.status !== ragDocsCache[i]?.status
            || doc.graph_repair_status !== ragDocsCache[i]?.graph_repair_status
            || Boolean(doc.index_job_status) !== Boolean(ragDocsCache[i]?.index_job_status)));
        ragDocsCache = docs;
        const modal = document.querySelector('#rag-detail-modal:not(.hidden)');
        const tracked = modal?.dataset.trackingDoc && docs.find(doc => String(doc.id) === modal.dataset.trackingDoc);
        if (tracked?.index_job_status || tracked?.graph_repair_status === 'pending') {
            modal.querySelector('#rag-detail-overview .status-badge').textContent = knowledgeProcessingLabel(tracked);
            modal.querySelector('#rag-detail-overview [role="status"]').textContent = knowledgeProgressLabel(tracked);
        } else if (tracked) void window.Pivot.legacy.showKnowledgeDocDetail(tracked.id, { refresh: true });
        docs.forEach(doc => {
            const docId = normalizeSelectedRagDocId(doc.id);
            if (docId && ragSelectedDocs.has(docId)) {
                const meta = toSelectedRagDocMeta(doc, docId);
                if (meta) ragSelectedDocs.set(docId, meta);
            }
        });
        const selectScopeBtn = document.getElementById('rag-select-scope-btn');
        if (selectScopeBtn) {
            selectScopeBtn.disabled = total <= 0 || ragActionLocks.has('select-scope');
            selectScopeBtn.title = total > 0
                ? `选中当前筛选条件下的全部 ${total} 份文档（上限 2000 份）`
                : '当前筛选条件下暂无文档';
        }
        updateRagDebugSamples(docs);

        const body = document.getElementById('rag-docs-body');
        const canViewUploadOwner = isSuperAdminUser();
        updateRagDocsBody(body, docs.map((d, index) => `
            <tr data-rag-doc-id="${window.Pivot.legacy.escapeRagAttr(String(d.id))}">
                <td class="text-center"><input type="checkbox" class="rag-doc-check" value="${d.id}" aria-label="选择文档 ${window.Pivot.legacy.escapeRagAttr(d.name)}" ${ragSelectedDocs.has(Number(d.id)) ? 'checked' : ''}></td>
                <td class="text-center">${(pageNo - 1) * pageSize + index + 1}</td>
                <td title="${window.Pivot.legacy.escapeRagHtml(d.name)}">${window.Pivot.legacy.escapeRagHtml(d.name)}</td>
                ${canViewUploadOwner ? `<td>${renderRagUploaderCell(d)}</td>` : ''}
                <td>${renderRagCollectionCell(d)}</td>
                <td>${renderRagTagsCell(d)}</td>
                <td class="text-center">
                    <span class="status-badge ${knowledgeStatusClass(d)}"
                        ${d.error_message ? `title="知识库状态：${window.Pivot.legacy.escapeRagHtml(d.error_message)}"` : ''}>
                        ${knowledgeProcessingLabel(d)}
                    </span>
                </td>
                <td class="text-center">
                    <input type="checkbox" class="rag-enable-toggle" data-rag-id="${d.id}" aria-label="启用文档 ${window.Pivot.legacy.escapeRagAttr(d.name)}" ${Number(d.is_enabled ?? 1) === 1 ? 'checked' : ''}>
                </td>
                <td class="text-center">${Number(d.chunk_count || 0)}</td>
                <td class="text-center">${knowledgeProgressLabel(d)}</td>
                <td>${window.Pivot.legacy.escapeRagHtml(window.Pivot.legacy.formatRagDateToCN(d.created_at))}</td>
                <td>${window.Pivot.legacy.escapeRagHtml(window.Pivot.legacy.formatRagDateToCN(d.updated_at || d.processed_at))}</td>
                <td>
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
        if (background && !statusChanged) return;
        if (statusChanged) resetDocumentQuality();
        // 资料状态独立更新，打开工作区无需等待统计结果。
        if (!background) setKnowledgeWorkbenchState('loading', '文档已加载，正在补充统计信息…');
        void refreshRagStats(summaryUrl, requestSequence, controlsPromise, requestUserId);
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

let qualityRequest = null;

function resetDocumentQuality() {
    qualityRequest?.abort();
    qualityRequest = null;
    const button = document.getElementById('rag-quality-check-btn');
    if (button) {
        button.disabled = false;
        button.textContent = '检查资料质量';
    }
    document.getElementById('rag-quality-report')?.replaceChildren();
}

async function checkDocumentQuality() {
    const button = document.getElementById('rag-quality-check-btn');
    const panel = document.getElementById('rag-quality-report');
    const account = window.Pivot.legacy.currentUser?.id;
    if (qualityRequest || !button || !panel || !account) return;
    const request = new AbortController();
    qualityRequest = request;
    button.disabled = true;
    panel.textContent = '正在检查我的全部资料…';
    try {
        const report = await fetchKnowledgeJson(`${API_BASE}/rag/quality-report?view=documents&queue=active`, {
            headers: authHeaders(), signal: request.signal
        });
        if (request.signal.aborted || account !== window.Pivot.legacy.currentUser?.id) return;
        if (!report?.overview || !report.signals) throw new Error('资料质量报告不完整');
        renderRagQualityReport(report);
        button.textContent = '重新检查';
    } catch (error) {
        if (request.signal.aborted || account !== window.Pivot.legacy.currentUser?.id) return;
        panel.textContent = '资料质量检查失败，请重试。';
        button.textContent = '重试检查';
    } finally {
        if (qualityRequest === request) {
            qualityRequest = null;
            button.disabled = false;
            if (account !== window.Pivot.legacy.currentUser?.id) resetDocumentQuality();
        }
    }
}

const clearRagPanelArtifacts = () => {
    ragAuditLoadSequence += 1;
    ragDetailLoadSequence += 1;
    ragDebugLoadSequence += 1;
    renderRagSummary(null);
    resetDocumentQuality();
    document.getElementById('pagination-ragDocs')?.replaceChildren();
    const pagination = document.getElementById('pagination-ragDocs');
    if (pagination) delete pagination.dataset.ragPaginationKey;
    document.getElementById('rag-audit-body')?.replaceChildren();
    ['rag-detail-summary', 'rag-detail-meta', 'rag-detail-chunks'].forEach(id => document.getElementById(id)?.replaceChildren());
    const debugResults = document.getElementById('rag-debug-results');
    if (debugResults) PivotSafeHtml.setHtml(debugResults, '<div class="rag-debug-empty">请输入测试问题并点击“开始测试”</div>');
};
window.Pivot?.exposeModule?.('rag.panels', { clearRagPanelArtifacts, checkDocumentQuality });

const renderRagSummary = (summary) => {
    const el = document.getElementById('rag-summary');
    if (!el) return;
    if (!summary) {
        PivotSafeHtml.setHtml(el, '');
        ['rag-retry-failed-btn', 'rag-retry-partial-btn'].forEach(id => {
            const btn = document.getElementById(id);
            if (!btn) return;
            btn.disabled = true;
            btn.dataset.retryableCount = '0';
            btn.dataset.totalErrorCount = '0';
            btn.textContent = id === 'rag-retry-failed-btn' ? '批量重建失败' : '批量重建部分就绪';
        });
        window.Pivot?.getModule?.('knowledge.retrievalSummary')?.syncReindexModalActions?.();
        return;
    }
    const metric = ([label, value]) => `<span><b>${window.Pivot.legacy.escapeRagHtml(value)}</b>${window.Pivot.legacy.escapeRagHtml(label)}</span>`;
    const docItems = [
        ['文档', summary.total || 0],
        ['就绪', summary.ready || 0],
        ['部分就绪', summary.partial || 0],
        ['处理中', summary.processing || 0],
        ['失败', summary.error || 0]
    ];
    const indexItems = [
        ['分块', summary.chunks || 0],
        ['源文件', window.Pivot.legacy.formatRagSize(summary.sourceSize || 0)],
        ['队列', `${summary.queue?.running || 0}/${summary.queue?.pending || 0}`]
    ];
    const lastError = summary.lastError?.error_message
        ? `<span class="rag-summary-error" title="${window.Pivot.legacy.escapeRagHtml(summary.lastError.error_message)}">最近错误：${window.Pivot.legacy.escapeRagHtml(summary.lastError.name || '文档')}</span>`
        : '';
    PivotSafeHtml.setHtml(el, `
        <div class="rag-summary-items">
            <div class="knowledge-summary-primary">
                <div class="knowledge-summary-group" aria-label="资料状态">
                    <span class="knowledge-summary-group-label">资料</span>${docItems.map(metric).join('')}
                </div>
                <div class="knowledge-summary-group" aria-label="索引状态">
                    <span class="knowledge-summary-group-label">索引</span>${indexItems.map(metric).join('')}
                </div>
            </div>
        </div>
        ${lastError}
    `);

    const retryBtn = document.getElementById('rag-retry-failed-btn');
    if (retryBtn) {
        const retryableErrors = Number(summary.retryableErrors || 0);
        const totalErrors = Number(summary.error || 0);
        retryBtn.disabled = !(retryableErrors > 0);
        retryBtn.textContent = retryableErrors > 0 ? `批量重建失败 (${retryableErrors})` : '批量重建失败';
        retryBtn.title = retryableErrors > 0
            ? `按当前筛选范围批量重建 ${retryableErrors} 份失败文档`
            : totalErrors > 0
                ? `当前范围有 ${totalErrors} 份失败文档，但均缺少原始文件，需重新上传或删除`
                : '当前筛选范围内暂无可重建的失败文档';
        retryBtn.dataset.retryableCount = String(retryableErrors);
        retryBtn.dataset.totalErrorCount = String(totalErrors);
    }
    const retryPartialBtn = document.getElementById('rag-retry-partial-btn');
    if (retryPartialBtn) {
        const partialCount = Number(summary.partial || 0);
        retryPartialBtn.disabled = !(partialCount > 0);
        retryPartialBtn.textContent = partialCount > 0 ? `批量重建部分就绪 (${partialCount})` : '批量重建部分就绪';
        retryPartialBtn.title = partialCount > 0
            ? `按当前筛选范围批量重建 ${partialCount} 份部分就绪文档`
            : '当前筛选范围内暂无部分就绪文档';
        retryPartialBtn.dataset.retryableCount = String(partialCount);
    }
    window.Pivot?.getModule?.('knowledge.retrievalSummary')?.syncReindexModalActions?.();
    const scoreInput = document.getElementById('rag-debug-score-threshold');
    const topKInput = document.getElementById('rag-debug-top-k');
    const candidateInput = document.getElementById('rag-debug-candidate-limit');
    if (scoreInput && !scoreInput.value) scoreInput.value = summary.config?.scoreThreshold ?? 0.4;
    if (topKInput && !topKInput.value) topKInput.value = summary.config?.topK ?? 3;
    if (candidateInput && !candidateInput.value) candidateInput.value = summary.config?.candidateLimit ?? 300;
};

const renderRagQualityReport = (report) => {
    const el = document.getElementById('rag-quality-report');
    if (!el) return;
    const { overview, signals } = report;
    if (!overview.total) {
        el.textContent = '当前账号暂无可检查的资料。';
        return;
    }
    const feedback = signals.helpfulRate == null ? '暂无反馈' : `反馈有用率 ${Number(signals.helpfulRate)}%`;
    const summary = `我的全部资料 · 文档评分 ${Number(signals.score)} · ${feedback}`;
    const problemDocs = Array.isArray(report.problemDocs) ? report.problemDocs : [];
    const visibleProblems = problemDocs.filter(doc => doc.status === 'error' || Number(doc.chunk_count || 0) === 0).slice(0, 3);
    const duplicateGroups = Array.isArray(report.duplicates?.groups) ? report.duplicates.groups.slice(0, 3) : [];
    const unhashedReady = Number(report.duplicates?.unhashedReady || 0);
    const issueItems = [
        ['异常', Number(overview.error || 0)],
        ['停用', Number(overview.disabled || 0)],
        ['空分块', Number(overview.emptyReady || 0)],
        ['重复组', Number(report.duplicates?.groups?.length || 0)]
    ].filter(([, value]) => value > 0);
    if (!issueItems.length && !visibleProblems.length && unhashedReady <= 0) {
        el.textContent = summary;
        return;
    }
    PivotSafeHtml.setHtml(el, `
        <span>${window.Pivot.legacy.escapeRagHtml(summary)}</span>
        <button type="button" class="governance-head" data-knowledge-product-open data-knowledge-product-tab="content" aria-label="查看知识质量治理详情">
            <strong>质量诊断</strong>
            <span>${duplicateGroups.length ? `${duplicateGroups.length} 组重复` : visibleProblems.length ? `${visibleProblems.length} 个待处理` : '存在需关注指标'} · 查看治理</span>
        </button>
        ${issueItems.length ? `
            <div class="governance-metrics">
                ${issueItems.map(([label, value]) => `<span><b>${Number(value || 0)}</b>${window.Pivot.legacy.escapeRagHtml(label)}</span>`).join('')}
            </div>
        ` : ''}
        ${unhashedReady > 0 ? `<span class="governance-note">${unhashedReady} 个历史文档待补齐指纹</span>` : ''}
    `);
};

function getRagRankingModeLabel(mode = '') {
    const normalized = String(mode || '').trim().toLowerCase();
    const labels = {
        hybrid_dual_rrf_mmr: '混合检索（语义与关键词融合，已进行多样性重排）',
        keyword_fallback: '关键词降级检索',
        confidence_rejected: '候选未通过引用可信度门槛',
        no_candidates: '未检索到候选资料',
        empty_query: '未输入有效检索问题'
    };
    return labels[normalized] || (normalized ? '自适应检索排序' : '');
}

function getRagQueueLabel(queue = {}) {
    if (queue.maxConcurrent === undefined) return '';
    return `执行中 ${Number(queue.running || 0)} 条，排队中 ${Number(queue.pending || 0)} 条，并发上限 ${Number(queue.maxConcurrent || 0)}`;
}

const renderRagDebugResults = (data) => {
    const el = document.getElementById('rag-debug-results');
    if (!el) return;
    const matches = Array.isArray(data.matches) ? data.matches : [];
    // `keywords` 包含供 PostgreSQL FTS 使用的内部符号编码（zsym...z）。
    // 展示层只使用服务端提供的可读词；兼容旧服务端时也应过滤内部词元。
    const rawKeywords = Array.isArray(data.keywords) ? data.keywords : [];
    const displayKeywords = (Array.isArray(data.displayKeywords) && data.displayKeywords.length
        ? data.displayKeywords
        : rawKeywords.filter(item => !/zsym[0-9a-f]+z/i.test(String(item || ''))))
        .map(item => String(item || '').trim())
        .filter(Boolean)
        .slice(0, 8);
    // 诊断页展示前列候选，包括未通过引用门槛的结果，便于区分召回与引用。
    const visibleMatches = matches.filter((match, index) => match.selected || match.matched || index < 30);
    const hiddenCandidateCount = Math.max(0, matches.length - visibleMatches.length);
    el.classList.remove('hidden');

    // 关键词高亮：先在原文上计算匹配区间并合并重叠区间，再分段转义，避免破坏 HTML 实体
    const keywords = displayKeywords
        .sort((a, b) => b.length - a.length)
        .slice(0, 16);
    const highlightChunk = (text) => {
        const raw = String(text || '');
        if (!raw || keywords.length === 0) return window.Pivot.legacy.escapeRagHtml(raw);
        try {
            const pattern = keywords
                .map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                .filter(Boolean)
                .join('|');
            if (!pattern) return window.Pivot.legacy.escapeRagHtml(raw);
            const matcher = new RegExp(pattern, 'gi');
            const ranges = [];
            let match;
            while ((match = matcher.exec(raw)) !== null) {
                if (!match[0]) { matcher.lastIndex += 1; continue; }
                const start = match.index;
                const end = start + match[0].length;
                const prev = ranges.at(-1);
                if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
                else ranges.push([start, end]);
            }
            if (!ranges.length) return window.Pivot.legacy.escapeRagHtml(raw);
            let cursor = 0;
            let html = '';
            for (const [start, end] of ranges) {
                if (start > cursor) html += window.Pivot.legacy.escapeRagHtml(raw.slice(cursor, start));
                html += `<mark class="rag-debug-hit">${window.Pivot.legacy.escapeRagHtml(raw.slice(start, end))}</mark>`;
                cursor = end;
            }
            if (cursor < raw.length) html += window.Pivot.legacy.escapeRagHtml(raw.slice(cursor));
            return html;
        } catch (e) {
            return window.Pivot.legacy.escapeRagHtml(raw);
        }
    };

    // 按 source 聚合：方便查看哪个文件命中最多、平均分多少
    const grouped = new Map();
    visibleMatches.forEach(m => {
        const key = String(m.source || '-');
        const entry = grouped.get(key) || { source: key, count: 0, matched: 0, totalScore: 0, top: 0 };
        entry.count += 1;
        if (m.matched) entry.matched += 1;
        const score = Number(m.score || 0);
        entry.totalScore += score;
        if (score > entry.top) entry.top = score;
        grouped.set(key, entry);
    });
    const groupedList = Array.from(grouped.values()).sort((a, b) => b.top - a.top).slice(0, 8);

    const maxScore = visibleMatches.reduce((acc, m) => Math.max(acc, Number(m.score || 0)), 0) || 1;
    const elapsed = Number(data.elapsedMs || data.elapsed || 0);
    const matchedCount = visibleMatches.filter(match => match.matched || match.selected).length;
    const selectedCount = visibleMatches.filter(m => m.selected).length;
    const feedbackAdjustedCount = visibleMatches.filter(m => m.feedback && Number(m.feedback.total || 0) > 0).length;
    const queue = data.queue || {};
    const hybrid = data.hybrid || {};
    const ranking = data.ranking || {};
    const rankingModeLabel = getRagRankingModeLabel(ranking.mode);
    const queueLabel = getRagQueueLabel(queue);
    const hybridLabel = hybrid.rrfK !== undefined
        ? `语义权重 ${Number(hybrid.wDense || 0).toFixed(2)} / 关键词权重 ${Number(hybrid.wFts || 0).toFixed(2)} / 多样性系数 ${Number(hybrid.mmrLambda || 0).toFixed(2)}`
        : '';
    const debugVerdict = (() => {
        if (selectedCount > 0) {
            return {
                tone: 'ready',
                title: '可以带着这个问题去聊天',
                detail: `已准备 ${selectedCount} 条可引用资料，聊天会沿用当前知识库范围。`,
                action: '带着资料去聊天'
            };
        }
        if (matchedCount > 0) {
            return {
                tone: 'warning',
                title: '召回到相近分块，但证据还不够稳',
                detail: '这些分块尚未通过引用门槛；可以换成更具体的问题，或降低阈值后再测试一次。',
                action: '仍用知识库去聊天'
            };
        }
        return {
            tone: 'empty',
            title: '这次没有找到可引用的资料',
            detail: hiddenCandidateCount ? '初筛到的候选均未达到当前引用门槛，请换个更具体的问法或调整阈值。' : '请换个问法、上传相关文档，或确认文档已经就绪并启用。',
            action: '仍用知识库去聊天'
        };
    })();

    PivotSafeHtml.setHtml(el, `
        <div class="rag-debug-verdict is-${window.Pivot.legacy.escapeRagHtml(debugVerdict.tone)}">
            <div>
                <strong>${window.Pivot.legacy.escapeRagHtml(debugVerdict.title)}</strong>
                <span>${window.Pivot.legacy.escapeRagHtml(debugVerdict.detail)}</span>
            </div>
            <button type="button" data-rag-debug-chat="${window.Pivot.legacy.escapeRagAttr(data.query || '')}">${window.Pivot.legacy.escapeRagHtml(debugVerdict.action)}</button>
        </div>
        <div class="rag-debug-meta">
            <span>检索词：${window.Pivot.legacy.escapeRagHtml(displayKeywords.join(' / ') || data.query || '-')}</span>
            <span>可引用：${selectedCount}</span>
            <span>阈值：${Number(data.threshold || 0).toFixed(2)}</span>
            ${feedbackAdjustedCount ? `<span>反馈校正：${feedbackAdjustedCount} 条</span>` : ''}
            ${elapsed > 0 ? `<span>检索耗时：${elapsed} 毫秒</span>` : ''}
        </div>
        ${groupedList.length > 1 ? `
            <div class="rag-debug-grouped" role="list">
                ${groupedList.map(g => `
                    <div class="rag-debug-grouped-item" role="listitem">
                        <span class="rag-debug-grouped-source">${window.Pivot.legacy.escapeRagHtml(g.source)}</span>
                        <span class="rag-debug-grouped-stats">命中 ${g.matched}/${g.count}<span class="rag-debug-grouped-divider">·</span>峰值 ${g.top.toFixed(3)}<span class="rag-debug-grouped-divider">·</span>均值 ${(g.totalScore / g.count).toFixed(3)}</span>
                    </div>
                `).join('')}
            </div>
        ` : ''}
        <div class="rag-debug-list">
            ${visibleMatches.map((m, index) => {
        const score = Number(m.score || 0);
        const fusedScore = Number(m.fusedScore ?? m.scores?.fused ?? score);
        const rankScore = Number(m.rankScore ?? m.scores?.rank ?? fusedScore);
        const citationConfidence = Number(m.citationConfidence || 0);
        const denseRank = m.scores?.denseRank || null;
        const ftsRank = m.scores?.ftsRank || null;
        const percent = Math.max(0, Math.min(1, score / maxScore)) * 100;
        const scoreDetails = [
            `当前排名 第 ${Number(m.rank || index + 1)} 名`,
            `相关度 ${score.toFixed(3)}`,
            `融合分 ${fusedScore.toFixed(3)}`,
            `排序 ${rankScore.toFixed(3)}`,
            `引用可信度 ${Math.round(citationConfidence * 100)}%`,
            denseRank ? `语义召回排名 第 ${denseRank} 名` : '',
            ftsRank ? `关键词召回排名 第 ${ftsRank} 名` : '',
            m.selected ? '已通过多样性重排入选' : ''
        ].filter(Boolean).join(' | ');
        return `
                <div class="rag-debug-item ${m.matched ? 'matched' : ''}">
                    <div class="rag-debug-item-head">
                        <strong>#${index + 1} ${window.Pivot.legacy.escapeRagHtml(m.source || '-')}</strong>
                        <span class="rag-debug-score" title="相关度 / 融合分 / 排序分 / 引用可信度">${score.toFixed(3)}${m.selected ? ' · 可引用' : ' · 待核验'} · ${Math.round(citationConfidence * 100)}%</span>
                    </div>
                    <div class="rag-debug-score-bar" aria-hidden="true">
                        <div class="rag-debug-score-bar-fill" style="width:${percent.toFixed(1)}%"></div>
                    </div>
                    <div class="rag-debug-score-breakdown">${window.Pivot.legacy.escapeRagHtml(scoreDetails)}</div>
                    <p>${highlightChunk(m.text || '')}</p>
                    <div class="rag-feedback-actions">
                        <button class="btn-secondary rag-feedback-btn" data-helpful="true" data-query="${window.Pivot.legacy.escapeRagAttr(data.query || '')}" data-chunk-id="${m.chunkId || ''}" data-doc-name="${window.Pivot.legacy.escapeRagAttr(m.documentName || m.source || '')}" data-score="${score}">有用</button>
                        <button class="btn-secondary rag-feedback-btn" data-helpful="false" data-query="${window.Pivot.legacy.escapeRagAttr(data.query || '')}" data-chunk-id="${m.chunkId || ''}" data-doc-name="${window.Pivot.legacy.escapeRagAttr(m.documentName || m.source || '')}" data-score="${score}">无用</button>
                    </div>
                </div>
                `;
    }).join('') || '<div class="rag-debug-empty">没有达到当前引用门槛的资料</div>'}
        </div>
        <details class="rag-debug-diagnostics">
            <summary>查看检索诊断</summary>
            <div>${hiddenCandidateCount ? `已隐藏 ${hiddenCandidateCount} 条低置信候选，` : ''}初筛 ${Number(data.candidateCount || 0)} 条${rankingModeLabel ? ` · ${window.Pivot.legacy.escapeRagHtml(rankingModeLabel)}` : ''}${hybridLabel ? ` · ${window.Pivot.legacy.escapeRagHtml(hybridLabel)}` : ''}${queueLabel ? ` · 队列状态：${window.Pivot.legacy.escapeRagHtml(queueLabel)}` : ''}</div>
        </details>
    `);
};

function runSingleKnowledgeUploadXhr(file, { collectionId, tags } = {}, onProgress, signal = null) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(Object.assign(new Error('已取消上传'), { aborted: true }));
            return;
        }
        const formData = new FormData();
        formData.append('file', file);
        if (collectionId) formData.append('collectionId', collectionId);
        if (tags && tags.length) formData.append('tags', tags.join(','));
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API_BASE}/rag/upload`, true);
        xhr.withCredentials = true;
        xhr.timeout = 120_000;
        const headers = typeof authHeaders === 'function' ? authHeaders() : {};
        Object.entries(headers).forEach(([key, value]) => {
            if (value !== undefined && value !== null && String(value) !== '') xhr.setRequestHeader(key, String(value));
        });
        const onAbort = () => { try { xhr.abort(); } catch (_) {} };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
        if (xhr.upload) {
            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable && typeof onProgress === 'function') {
                    onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
                }
            };
        }
        xhr.onload = () => {
            cleanup();
            let data = {};
            try { data = JSON.parse(xhr.responseText || '{}'); } catch (_) { data = {}; }
            resolve({ status: xhr.status, data });
        };
        xhr.onerror = () => { cleanup(); reject(new Error('网络错误，上传失败')); };
        xhr.ontimeout = () => { cleanup(); reject(new Error('上传超时')); };
        xhr.onabort = () => { cleanup(); reject(Object.assign(new Error('已取消上传'), { aborted: true })); };
        xhr.send(formData);
    });
}

async function uploadKnowledgeFileWithProgress(file, options = {}, onProgress, signal = null) {
    const first = await runSingleKnowledgeUploadXhr(file, options, onProgress, signal);
    if (first.status >= 200 && first.status < 300 && !first.data?.error) return first.data;
    const uploadUrl = `${API_BASE}/rag/upload`;
    const canRefresh = typeof shouldRefreshAfterAuthFailure === 'function'
        && typeof refreshAccessToken === 'function'
        && shouldRefreshAfterAuthFailure({ status: first.status }, first.data || {}, uploadUrl);
    if (canRefresh) {
        try {
            await refreshAccessToken();
            const retry = await runSingleKnowledgeUploadXhr(file, options, onProgress, signal);
            if (retry.status >= 200 && retry.status < 300 && !retry.data?.error) return retry.data;
            if (typeof shouldEndSessionAfterRetry === 'function'
                && shouldEndSessionAfterRetry({ status: retry.status }, retry.data || {}, uploadUrl)) {
                handleUnauthorized?.();
            }
            throw new Error(retry.data?.error || `上传失败（HTTP ${retry.status}）`);
        } catch (err) {
            if (err?.sessionInvalid) handleUnauthorized?.();
            throw err;
        }
    }
    throw new Error(first.data?.error || `上传失败（HTTP ${first.status}）`);
}

window.Pivot?.exposeModule?.('rag.documents', {
    uploadKnowledgeFileWithProgress
});
