// Agent 结果沉淀与导出辅助
// 拆自 agents.js。
/* eslint-disable no-undef */
async function loadAgentArtifacts() {
    const list = document.getElementById('agent-artifact-list');
    if (!list) return;
    const res = await apiFetch(`${API_BASE}/agents/artifacts?limit=8&view=summary`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '结果沉淀加载失败');
    agentArtifactsCache = data.data || [];
    PivotSafeHtml.setHtml(list, agentArtifactsCache.length ? agentArtifactsCache.slice(0, 4).map(item => `
        <button type="button" class="agent-ops-item" data-agent-artifact-id="${agentEscape(item.id)}">
            <strong>${agentEscape(item.title)}</strong>
            <span>版本 ${Number(item.current_version || 1)} · 共 ${Number(item.version_count || 1)} 版 · ${agentEscape(formatDateToCN(item.updated_at || item.created_at))}</span>
        </button>
    `).join('') : '<div class="empty-state agent-empty-state compact">暂无沉淀结果</div>');
    list.querySelectorAll('[data-agent-artifact-id]').forEach(btn => {
        btn.addEventListener('click', () => loadAgentArtifactModal(btn.dataset.agentArtifactId));
    });
}

function ensureAgentArtifactModal() {
    let modal = document.getElementById('agent-artifact-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'agent-artifact-modal';
    modal.className = 'modal-overlay hidden agent-artifact-modal-overlay';
    PivotSafeHtml.setHtml(modal, `
        <div class="modal agent-artifact-modal" role="dialog" aria-modal="true" aria-labelledby="agent-artifact-title">
            <div class="agent-artifact-header">
                <div class="agent-artifact-header-title-wrap">
                    <div class="agent-artifact-header-icon-box" id="agent-artifact-icon">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><circle cx="3" cy="6" r="2"/><circle cx="3" cy="18" r="2"/><circle cx="21" cy="6" r="2"/><circle cx="21" cy="18" r="2"/><path d="M5 6h4l3 6-3 6H5"/><path d="M19 6h-4l-3 6 3 6h4"/></svg>
                    </div>
                    <div class="agent-artifact-header-text">
                        <div class="agent-artifact-title-row">
                            <h3 id="agent-artifact-title">结果版本</h3>
                            <span class="agent-artifact-badge" id="agent-artifact-type-badge">思维导图</span>
                        </div>
                        <p class="agent-artifact-header-desc" id="agent-artifact-desc"></p>
                    </div>
                </div>

                <div class="agent-artifact-nav-tabs" role="tablist">
                    <button type="button" class="agent-artifact-tab active" data-tab="studio">
                        <span id="agent-artifact-tab-studio-label">导图工作台</span>
                    </button>
                    <button type="button" class="agent-artifact-tab" data-tab="versions">
                        <span>历史版本</span>
                        <span class="agent-artifact-tab-badge" id="agent-artifact-versions-count">0</span>
                    </button>
                    <button type="button" class="agent-artifact-tab" data-tab="renditions">
                        <span>渲染产物</span>
                        <span class="agent-artifact-tab-badge" id="agent-artifact-renditions-count">0</span>
                    </button>
                    <button type="button" class="agent-artifact-tab" data-tab="annotations">
                        <span>修订批注</span>
                        <span class="agent-artifact-tab-badge" id="agent-artifact-annotations-count">0</span>
                    </button>
                </div>

                <div class="agent-artifact-header-actions">
                    <button type="button" id="agent-artifact-close-btn" class="workspace-modal-close agent-modal-close agent-artifact-close-btn" aria-label="关闭" title="关闭 (Esc)">
                        关闭
                    </button>
                </div>
            </div>

            <div class="agent-artifact-modal-body">
                <!-- Tab 1: Studio / Content Editor -->
                <div class="agent-artifact-tab-pane active" id="pane-studio">
                    <div class="agent-artifact-editor">
                        <div id="agent-artifact-structured-view" class="agent-artifact-structured-view" hidden></div>
                        <div class="agent-artifact-standard-form">
                            <div class="agent-artifact-form-group">
                                <label for="agent-artifact-note">版本备注</label>
                                <input id="agent-artifact-note" class="form-input" placeholder="说明本次修改、回滚或校订原因">
                            </div>
                            <div class="agent-artifact-form-group flex-1">
                                <label for="agent-artifact-content">当前内容</label>
                                <textarea id="agent-artifact-content" class="form-input agent-artifact-content"></textarea>
                            </div>
                            <div class="agent-artifact-form-actions">
                                <button type="button" id="agent-artifact-save-version" class="btn-primary">保存新版本</button>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- Tab 2: Version History & Comparison -->
                <div class="agent-artifact-tab-pane" id="pane-versions">
                    <div class="agent-artifact-pane-split">
                        <div class="agent-artifact-pane-sidebar">
                            <div class="pane-section-header">
                                <strong>版本演进历史</strong>
                                <span class="text-muted">选择版本可对比或回滚</span>
                            </div>
                            <div id="agent-artifact-version-list" class="agent-artifact-version-list"></div>
                            <div id="agent-artifact-version-pages" class="workspace-pagination"></div>
                        </div>
                        <div class="agent-artifact-pane-main">
                            <div class="pane-section-header">
                                <strong>版本差异对比 (Diff)</strong>
                            </div>
                            <div id="agent-artifact-diff" class="agent-artifact-diff"></div>
                        </div>
                    </div>
                </div>

                <!-- Tab 3: Rendition Deliveries (Data Table) -->
                <div class="agent-artifact-tab-pane" id="pane-renditions">
                    <div class="agent-artifact-pane-scroll">
                        <div class="pane-section-header">
                            <strong>已渲染文档与交付产物</strong>
                            <span class="text-muted">由系统或 Agent 生成的各格式最终产物，支持下载与保存到本机</span>
                        </div>
                        <div id="agent-artifact-rendition-list" class="agent-artifact-rendition-table-wrap"></div>
                    </div>
                </div>

                <!-- Tab 4: Annotations & Proofreading -->
                <div class="agent-artifact-tab-pane" id="pane-annotations">
                    <div class="agent-artifact-pane-scroll">
                        <div class="pane-section-header">
                            <strong>修改与校订批注</strong>
                            <span class="text-muted">对产物具体节点或段落记录修改建议与核对状态</span>
                        </div>
                        <div class="agent-artifact-annotation-form">
                            <div class="agent-artifact-form-field">
                                <label for="agent-artifact-annotation-target" class="form-label">批注目标位置</label>
                                <input id="agent-artifact-annotation-target" class="form-input" maxlength="500" placeholder="例如：分支一 / 第 2 节点">
                            </div>
                            <div class="agent-artifact-form-field">
                                <label for="agent-artifact-annotation-note" class="form-label">修订批注意见</label>
                                <textarea id="agent-artifact-annotation-note" class="form-input" rows="3" maxlength="4000" placeholder="详细说明要修改、校对或补充的具体内容..."></textarea>
                            </div>
                            <div class="agent-artifact-form-actions">
                                <button type="button" id="agent-artifact-annotation-add" class="btn-primary">添加批注</button>
                            </div>
                        </div>
                        <div class="pane-section-subtitle">
                            <strong>批注记录列表</strong>
                        </div>
                        <div id="agent-artifact-annotation-list" class="agent-artifact-version-list"></div>
                    </div>
                </div>
            </div>
        </div>
    `);
    document.body.appendChild(modal);

    // Tab switching
    modal.querySelectorAll('.agent-artifact-tab').forEach(tabBtn => {
        tabBtn.addEventListener('click', () => {
            const tab = tabBtn.dataset.tab;
            modal.querySelectorAll('.agent-artifact-tab').forEach(b => b.classList.toggle('active', b === tabBtn));
            modal.querySelectorAll('.agent-artifact-tab-pane').forEach(p => {
                p.classList.toggle('active', p.id === `pane-${tab}`);
            });
        });
    });

    // Close on button or backdrop click
    modal.addEventListener('click', event => {
        if (event.target.closest('#agent-artifact-close-btn') || event.target === modal) {
            artifactModalRequest++;
            modal.classList.add('hidden');
        }
    });

    // Close on Escape key
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !modal.classList.contains('hidden')) {
            artifactModalRequest++;
            modal.classList.add('hidden');
        }
    });

    return modal;
}

async function loadAgentArtifactAnnotations(modal, artifactId) {
    const list = modal.querySelector('#agent-artifact-annotation-list');
    if (!list) return;
    const response = await apiFetch(`${API_BASE}/agents/artifacts/${encodeURIComponent(artifactId)}/annotations`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        PivotSafeHtml.setHtml(list, '<div class="empty-state compact">批注加载失败</div>');
        return;
    }
    const annotations = Array.isArray(data.annotations) ? data.annotations : [];
    const countBadge = modal.querySelector('#agent-artifact-annotations-count');
    if (countBadge) countBadge.textContent = String(annotations.length);

    PivotSafeHtml.setHtml(list, annotations.map(item => `
        <div class="agent-artifact-version ${item.status === 'resolved' ? 'resolved' : ''}">
            <div><strong>${agentEscape(item.target?.location || item.target?.sheet || item.target?.selector || '指定位置')}</strong><span>${agentEscape(item.note || '')}</span><small>${agentEscape(item.status === 'resolved' ? '已处理' : '待处理')}</small></div>
            <div class="agent-artifact-version-actions">${item.status === 'open' ? `<button type="button" class="btn-secondary" data-artifact-annotation-resolve="${agentEscape(item.id)}">标记已处理</button>` : ''}</div>
        </div>
    `).join('') || '<div class="empty-state compact">暂无修改批注。</div>');
    list.querySelectorAll('[data-artifact-annotation-resolve]').forEach(button => {
        button.addEventListener('click', async () => {
            const res = await apiFetch(`${API_BASE}/agents/artifacts/${encodeURIComponent(artifactId)}/annotations/${encodeURIComponent(button.dataset.artifactAnnotationResolve)}`, {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'resolved' })
            });
            const d = await res.json().catch(() => ({}));
            if (!res.ok) return showToast(d.error || '更新批注失败', 'error');
            await loadAgentArtifactAnnotations(modal, artifactId);
        });
    });
}

function downloadAgentArtifactBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadAgentArtifactRendition(rendition) {
    const shared = window.Pivot.moduleApi('chat.codeDelivery').downloadRendition;
    if (typeof shared === 'function') {
        try { return await shared(rendition); } catch (error) { return showToast(error.message || '下载结果文件失败', 'error'); }
    }
    const tokenRes = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(rendition.id)}/download-token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData.token) return showToast(tokenData.error || '获取下载令牌失败', 'error');
    const fileRes = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(rendition.id)}/download?token=${encodeURIComponent(tokenData.token)}`);
    if (!fileRes.ok) return showToast('下载渲染文档失败', 'error');
    const blob = await fileRes.blob();
    downloadAgentArtifactBlob(`产物-${rendition.id}.${rendition.format}`, blob);
}

async function saveAgentArtifactRenditionToDesktop(rendition) {
    const sharedQueue = window.Pivot.moduleApi('chat.codeDelivery').queueRenditionToDesktop;
    if (typeof sharedQueue === 'function') return sharedQueue(rendition, `产物-${rendition.id}`);
    return showToast('本机交付模块尚未加载，请刷新页面后重试。', 'error');
}

async function loadAgentArtifactRenditions(modal, artifactId) {
    const list = modal.querySelector('#agent-artifact-rendition-list');
    if (!list) return;
    const res = await apiFetch(`${API_BASE}/agents/artifacts/${encodeURIComponent(artifactId)}/renditions`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        PivotSafeHtml.setHtml(list, '<div class="empty-state compact">渲染文档加载失败</div>');
        return;
    }
    const renditions = Array.isArray(data.data) ? data.data : [];
    const countBadge = modal.querySelector('#agent-artifact-renditions-count');
    if (countBadge) countBadge.textContent = String(renditions.length);

    if (renditions.length === 0) {
        PivotSafeHtml.setHtml(list, '<div class="empty-state compact">暂无已渲染文档。请由 Agent 使用 artifact.render 生成，或在公文工作台直接导出。</div>');
        return;
    }

    PivotSafeHtml.setHtml(list, `
        <table class="agent-artifact-data-table">
            <thead>
                <tr>
                    <th class="artifact-col-index" style="width: 68px; text-align: left;">序号</th>
                    <th class="artifact-col-format" style="width: 120px; text-align: left;">产物格式</th>
                    <th class="artifact-col-size" style="width: 140px; text-align: left;">文件大小</th>
                    <th class="artifact-col-digest" style="text-align: left;">内容指纹</th>
                    <th class="artifact-col-actions" style="width: 190px; text-align: left;">操作</th>
                </tr>
            </thead>
            <tbody>
                ${renditions.map((item, index) => `
                    <tr>
                        <td class="artifact-index-cell" style="text-align: left;">${index + 1}</td>
                        <td class="artifact-format-cell" style="text-align: left;">
                            <span class="artifact-format-badge format-${agentEscape(String(item.format || '').toLowerCase())}">
                                ${agentEscape(String(item.format || '').toUpperCase())}
                            </span>
                        </td>
                        <td class="artifact-size-cell" style="text-align: left;">${Number(item.byte_size || 0).toLocaleString()} 字节</td>
                        <td class="artifact-digest-cell" style="text-align: left;">
                            <code class="artifact-digest-code" title="${agentEscape(String(item.content_digest || ''))}">${agentEscape(String(item.content_digest || '-'))}</code>
                        </td>
                        <td class="artifact-actions-cell" style="text-align: left;">
                            <button type="button" class="btn-secondary btn-xs" data-artifact-rendition-download="${agentEscape(item.id)}">下载</button>
                            <button type="button" class="btn-secondary btn-xs" data-artifact-rendition-local="${agentEscape(item.id)}">保存到本机</button>
                        </td>
                    </tr>
                `).join('')}
            </tbody>
        </table>
    `);
    list.querySelectorAll('[data-artifact-rendition-download]').forEach(button => {
        button.addEventListener('click', () => {
            const rendition = renditions.find(item => String(item.id) === String(button.dataset.artifactRenditionDownload));
            if (rendition) void downloadAgentArtifactRendition(rendition);
        });
    });
    list.querySelectorAll('[data-artifact-rendition-local]').forEach(button => {
        button.addEventListener('click', () => {
            const rendition = renditions.find(item => String(item.id) === String(button.dataset.artifactRenditionLocal));
            if (rendition) void saveAgentArtifactRenditionToDesktop(rendition);
        });
    });
}

function safeArtifactTargetId(value) {
    const text = String(value || '').trim();
    return /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(text) ? text : '';
}

function parseStructuredArtifactContent(artifact = {}) {
    const raw = String(artifact.content || '').trim();
    if (!raw || (raw[0] !== '{' && raw[0] !== '[')) return null;
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
        return null;
    }
}

function getAgentArtifactBadgeLabel(type, structuredInfo = null) {
    if (structuredInfo?.badgeLabel) return structuredInfo.badgeLabel;
    if (type === 'mindmap') return '思维导图';
    if (type === 'ppt_master' || type === 'presentation' || /^presentation_[a-f0-9]{16}$/i.test(String(type || ''))) return 'PPT 演示文稿';
    if (type === 'presentation_native') return 'PPT 原稿交付';
    if (type === 'official_writing' || /^official_[a-z0-9_-]+$/i.test(String(type || ''))) return '公文';
    const labels = {
        summary: '摘要文档',
        report: '分析报告',
        content_review_report: '校对报告',
        table: '数据表格',
        code: '代码',
        document: '文档',
        markdown: '文档',
        chart: '图表'
    };
    return labels[type] || '产物';
}

function bindStructuredViewActions(modal, container, artifactTitle) {
    const openMasterBtn = container.querySelector('[data-artifact-open-ppt-master]');
    if (openMasterBtn) {
        openMasterBtn.addEventListener('click', () => {
            modal.classList.add('hidden');
            const taskId = openMasterBtn.dataset.artifactOpenPptMaster;
            void window.Pivot.loadScriptOnce('/chat/apps-workbench-presentation-legacy-viewer.js')
                .then(() => window.Pivot.moduleApi('apps.presentations.legacyViewer').openLegacyMaster(taskId))
                .catch(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({ app: 'presentations', masterTaskId: taskId }));
        });
    }
    const openNativeBtn = container.querySelector('[data-artifact-open-ppt-native]');
    if (openNativeBtn) {
        openNativeBtn.addEventListener('click', () => {
            modal.classList.add('hidden');
            const docId = openNativeBtn.dataset.artifactOpenPptNative;
            void window.Pivot.loadScriptOnce('/chat/apps-workbench-presentation-legacy-viewer.js')
                .then(() => window.Pivot.moduleApi('apps.presentations.legacyViewer').openLegacyNative(docId))
                .catch(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
                    app: 'presentations',
                    nativeDocumentId: docId,
                    title: artifactTitle || ''
                }));
        });
    }
    const openOfficialBtn = container.querySelector('[data-artifact-open-official-doc]');
    if (openOfficialBtn) {
        openOfficialBtn.addEventListener('click', () => {
            modal.classList.add('hidden');
            void window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
                app: 'official-writing',
                docId: openOfficialBtn.dataset.artifactOpenOfficialDoc
            });
        });
    }
    const switchBtn = container.querySelector('[data-artifact-switch-tab]');
    if (switchBtn) {
        switchBtn.addEventListener('click', () => {
            modal.querySelector(`.agent-artifact-tab[data-tab="${switchBtn.dataset.artifactSwitchTab}"]`)?.click();
        });
    }
}

function escapeMultilineArtifactText(value) {
    return agentEscape(String(value ?? '')).replace(/\r?\n/g, '<br>');
}

function renderDocumentIrRunHtml(run) {
    if (!run || typeof run !== 'object') return '';
    let html = escapeMultilineArtifactText(run.text ?? '');
    if (!html) return '';
    if (run.underline) html = `<u>${html}</u>`;
    if (run.italic) html = `<em>${html}</em>`;
    if (run.bold) html = `<strong>${html}</strong>`;
    if (run.revision?.type === 'insert') html = `<ins>${html}</ins>`;
    else if (run.revision?.type === 'delete') html = `<del>${html}</del>`;
    return html;
}

function renderDocumentIrBlockHtml(block, metaTitle, index) {
    if (!block || typeof block !== 'object') return '';
    if (block.type === 'heading') {
        const text = String(block.text || '').trim();
        if (!text) return '';
        const level = Math.min(Math.max(Number(block.level) || 1, 1), 4);
        if (index === 0 && level === 1 && metaTitle && text === metaTitle) return '';
        const tag = ['h2', 'h3', 'h4', 'h5'][level - 1];
        return `<${tag} class="agent-artifact-ir-heading is-level-${level}">${escapeMultilineArtifactText(text)}</${tag}>`;
    }
    if (block.type === 'paragraph') {
        const inner = Array.isArray(block.runs) && block.runs.length
            ? block.runs.map(renderDocumentIrRunHtml).join('')
            : escapeMultilineArtifactText(block.text ?? '');
        return inner ? `<p class="agent-artifact-ir-paragraph">${inner}</p>` : '';
    }
    if (block.type === 'table') {
        const headers = Array.isArray(block.header) ? block.header : [];
        const rows = Array.isArray(block.rows) ? block.rows : [];
        if (!headers.length && !rows.length) return '';
        const headHtml = headers.length
            ? `<thead><tr>${headers.map(cell => `<th scope="col">${escapeMultilineArtifactText(cell)}</th>`).join('')}</tr></thead>`
            : '';
        const bodyHtml = rows.length
            ? `<tbody>${rows.map(row => `<tr>${(Array.isArray(row) ? row : [row]).map(cell => `<td>${escapeMultilineArtifactText(cell)}</td>`).join('')}</tr>`).join('')}</tbody>`
            : '';
        return `<div class="agent-artifact-ir-table-wrap"><table class="data-table agent-artifact-ir-table">${headHtml}${bodyHtml}</table></div>`;
    }
    if (block.type === 'list') {
        const items = Array.isArray(block.items) ? block.items : [];
        if (!items.length) return '';
        const tag = block.ordered ? 'ol' : 'ul';
        return `<${tag} class="agent-artifact-ir-list">${items.map(item => `<li>${escapeMultilineArtifactText(item)}</li>`).join('')}</${tag}>`;
    }
    if (block.type === 'page_break') {
        return '<hr class="agent-artifact-ir-divider">';
    }
    if (block.type === 'image') {
        const alt = String(block.alt || '').trim();
        return `<div class="agent-artifact-ir-media-note">包含受控图片内容${alt ? `（${agentEscape(alt)}）` : ''}，请点击上方「查看交付文件」或前往「渲染产物」下载查看完整图像。</div>`;
    }
    if (block.type === 'audio') {
        return '<div class="agent-artifact-ir-media-note">包含受控语音内容，请点击上方「查看交付文件」或前往「渲染产物」下载播放。</div>';
    }
    return '';
}

function renderStructuredPresentationArtifact(modal, artifact, parsed) {
    const container = modal.querySelector('#agent-artifact-structured-view');
    if (!container) return null;
    const type = String(artifact.type || '');
    const isPptMaster = type === 'ppt_master' || parsed?.engine === 'ppt-master';
    const isPptNative = type === 'presentation_native' && parsed && typeof parsed === 'object' && !Array.isArray(parsed);
    const isStandardPpt = !isPptMaster && !isPptNative && (type === 'presentation' || /^presentation_[a-f0-9]{16}$/i.test(type)) && Array.isArray(parsed?.slides);
    if (!isPptMaster && !isPptNative && !isStandardPpt) return null;

    if (isPptNative) {
        const safeDocId = safeArtifactTargetId(parsed.documentId);
        const report = parsed.report && typeof parsed.report === 'object' ? parsed.report : {};
        const modeLabels = { video: '离线视频导出', export: '原稿导出', save: '原稿版本保存', import: '原稿导入' };
        const metrics = [
            { label: '交付类型', value: modeLabels[parsed.mode] || '原稿与视频交付' },
            ...(Number(parsed.version) > 0 ? [{ label: '原稿版本', value: `第 ${Number(parsed.version)} 版` }] : []),
            ...(Number(report.slideCount) > 0 ? [{ label: '页面数量', value: `${Number(report.slideCount)} 页` }] : []),
            ...(Number(report.durationSeconds) > 0 ? [{ label: '视频时长', value: `${Math.round(Number(report.durationSeconds))} 秒` }] : [])
        ];
        const canOpenNative = Boolean(safeDocId && window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench);
        PivotSafeHtml.setHtml(container, `
            <div class="agent-artifact-structured-card">
                <div class="agent-artifact-structured-head">
                    <div class="agent-artifact-structured-head-copy">
                        <div class="agent-artifact-structured-title-row">
                            <h4>${agentEscape(artifact.title || 'PPT 原稿交付')}</h4>
                            <span class="agent-artifact-status-pill is-passed">已归档交付</span>
                        </div>
                        <p>PPT 原稿或离线视频文件已保存。可前往 PPT 工作台继续编辑原稿，或在「渲染产物」页签下载交付文件。</p>
                    </div>
                    <div class="agent-artifact-structured-actions">
                        ${canOpenNative ? `<button type="button" class="btn-primary" data-artifact-open-ppt-native="${agentEscape(safeDocId)}">在 PPT 工作台打开</button>` : ''}
                        <button type="button" class="btn-secondary" data-artifact-switch-tab="renditions">查看交付文件</button>
                    </div>
                </div>
                ${metrics.length ? `<div class="agent-artifact-meta-grid">${metrics.map(item => `<div class="agent-artifact-meta-item"><span>${agentEscape(item.label)}</span><strong>${agentEscape(item.value)}</strong></div>`).join('')}</div>` : ''}
                <details class="agent-artifact-raw-details">
                    <summary>查看原始记录（只读）</summary>
                    <pre>${agentEscape(JSON.stringify(parsed, null, 2))}</pre>
                </details>
            </div>
        `);
        container.hidden = false;
        bindStructuredViewActions(modal, container, artifact.title || '');
        return { structured: true, badgeLabel: 'PPT 原稿交付', tabLabel: '交付概览', iconKind: 'presentation', defaultTitle: '未命名演示文稿' };
    }

    const safeTaskId = isPptMaster ? safeArtifactTargetId(parsed?.taskId) : '';
    const checks = parsed?.checks && typeof parsed.checks === 'object' ? parsed.checks : {};
    const profile = parsed?.productionProfile && typeof parsed.productionProfile === 'object' ? parsed.productionProfile : {};
    const slideCount = isPptMaster ? Number(checks.slideCount || 0) : parsed.slides.length;
    const statusOk = isPptMaster ? checks.status === 'passed' : true;
    const statusLabel = isPptMaster ? (statusOk ? '已通过核验' : '待复核') : '已生成文稿';
    const opLabels = { generate: '智能整稿生成', beautify: '原稿版式美化', template: '按模板生成', create_template: '模板创建' };
    const modeLabels = { presentation: '演讲演示', briefing: '精读汇报', reading: '阅读材料' };
    const metrics = isPptMaster ? [
        { label: '页面数量', value: slideCount > 0 ? `${slideCount} 页` : '未记录' },
        { label: '核验状态', value: statusLabel },
        { label: '制作方式', value: opLabels[parsed?.operation] || '智能制作' },
        { label: '展示模式', value: modeLabels[profile.consumptionMode] || '标准演示' },
        ...(Number(profile.minimumBodyFontPt) > 0 ? [{ label: '最小正文字号', value: `${Number(profile.minimumBodyFontPt)} 磅` }] : []),
        ...(Number(checks.checkedValues) > 0 ? [{ label: '核验条目', value: `${Number(checks.checkedValues)} 项` }] : [])
    ] : [
        { label: '页面数量', value: `${slideCount} 页` },
        { label: '文稿状态', value: statusLabel }
    ];
    const slideTitles = isStandardPpt
        ? parsed.slides.slice(0, 12).map((slide, idx) => `<li><span>第 ${idx + 1} 页</span><strong>${agentEscape(String(slide?.title || '未命名页面'))}</strong></li>`).join('')
        : '';
    const canOpenMaster = Boolean(safeTaskId && window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench);
    const noteText = isPptMaster
        ? '演示文稿原稿与项目源包已归档保存。可直接前往 PPT 工作台预览、精修或导出，或在上方「渲染产物」页签下载交付文件。'
        : '演示文稿结构数据由 PPT 工作台统一维护，不支持以纯文本方式直接修改。请在上方「渲染产物」页签下载已导出的演示文件。';

    PivotSafeHtml.setHtml(container, `
        <div class="agent-artifact-structured-card">
            <div class="agent-artifact-structured-head">
                <div class="agent-artifact-structured-head-copy">
                    <div class="agent-artifact-structured-title-row">
                        <h4>${agentEscape(artifact.title || parsed?.title || '演示文稿')}</h4>
                        <span class="agent-artifact-status-pill ${statusOk ? 'is-passed' : 'is-warning'}">${agentEscape(statusLabel)}</span>
                    </div>
                    <p>${agentEscape(noteText)}</p>
                </div>
                <div class="agent-artifact-structured-actions">
                    ${canOpenMaster ? `<button type="button" class="btn-primary" data-artifact-open-ppt-master="${agentEscape(safeTaskId)}">在 PPT 工作台打开</button>` : ''}
                    <button type="button" class="btn-secondary" data-artifact-switch-tab="renditions">查看交付文件</button>
                </div>
            </div>
            <div class="agent-artifact-meta-grid">
                ${metrics.map(item => `
                    <div class="agent-artifact-meta-item">
                        <span>${agentEscape(item.label)}</span>
                        <strong>${agentEscape(item.value)}</strong>
                    </div>
                `).join('')}
            </div>
            ${slideTitles ? `<div class="agent-artifact-slide-list"><div class="agent-artifact-slide-list-title">页面目录预览</div><ol>${slideTitles}</ol></div>` : ''}
            <details class="agent-artifact-raw-details">
                <summary>查看原始记录（只读）</summary>
                <pre>${agentEscape(JSON.stringify(parsed, null, 2))}</pre>
            </details>
        </div>
    `);
    container.hidden = false;
    bindStructuredViewActions(modal, container, artifact.title || '');
    return { structured: true, badgeLabel: 'PPT 演示文稿', tabLabel: '交付概览', iconKind: 'presentation', defaultTitle: '未命名演示文稿' };
}

function renderStructuredArtifactView(modal, artifact, parsed) {
    const container = modal.querySelector('#agent-artifact-structured-view');
    if (!container) return null;
    if (!parsed || typeof parsed !== 'object') {
        container.hidden = true;
        PivotSafeHtml.setHtml(container, '');
        return null;
    }

    const presentationView = renderStructuredPresentationArtifact(modal, artifact, parsed);
    if (presentationView) return presentationView;

    const type = String(artifact.type || '');
    const isOfficialType = type === 'official_writing' || /^official_[a-z0-9_-]+$/i.test(type);
    const officialDocId = isOfficialType ? safeArtifactTargetId(parsed.documentId) : '';
    if (officialDocId) {
        const canOpenOfficial = Boolean(window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench);
        PivotSafeHtml.setHtml(container, `
            <div class="agent-artifact-structured-card">
                <div class="agent-artifact-structured-head">
                    <div class="agent-artifact-structured-head-copy">
                        <div class="agent-artifact-structured-title-row">
                            <h4>${agentEscape(artifact.title || '公文文档')}</h4>
                            <span class="agent-artifact-status-pill is-passed">已关联公文工作台</span>
                        </div>
                        <p>该公文正文由公文写作工作台统一维护。请前往公文工作台继续编辑排版，或在「渲染产物」页签下载已导出的文件。</p>
                    </div>
                    <div class="agent-artifact-structured-actions">
                        ${canOpenOfficial ? `<button type="button" class="btn-primary" data-artifact-open-official-doc="${agentEscape(officialDocId)}">在公文工作台打开</button>` : ''}
                        <button type="button" class="btn-secondary" data-artifact-switch-tab="renditions">查看交付文件</button>
                    </div>
                </div>
                <details class="agent-artifact-raw-details">
                    <summary>查看原始记录（只读）</summary>
                    <pre>${agentEscape(JSON.stringify(parsed, null, 2))}</pre>
                </details>
            </div>
        `);
        container.hidden = false;
        bindStructuredViewActions(modal, container, artifact.title || '');
        return { structured: true, badgeLabel: '公文', tabLabel: '公文概览', iconKind: 'document', defaultTitle: '未命名公文' };
    }

    const isDocumentIr = !Array.isArray(parsed) && Array.isArray(parsed.blocks)
        && (String(parsed.ir_version || '') === '1' || ['report', 'official_document', 'table', 'memo'].includes(String(parsed.doc_type || '')));
    if (isDocumentIr) {
        const meta = parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {};
        const docTypeLabels = { report: '分析报告', official_document: '规范公文', table: '数据表格', memo: '工作备忘' };
        const securityLabels = { public: '公开', internal: '内部', confidential: '秘密', secret: '机密' };
        const badgeLabel = docTypeLabels[parsed.doc_type] || '结构化文档';
        const docTitle = String(meta.title || artifact.title || '未命名文档').trim();
        const docSubtitle = String(meta.subtitle || '').trim();
        const metaChips = [
            meta.issuer ? `发文单位：${meta.issuer}` : '',
            meta.doc_number ? `文号：${meta.doc_number}` : '',
            meta.security_level ? `密级：${securityLabels[meta.security_level] || meta.security_level}` : '',
            meta.recipient ? `主送：${meta.recipient}` : ''
        ].filter(Boolean);
        const bodyHtml = parsed.blocks.map((block, index) => renderDocumentIrBlockHtml(block, docTitle, index)).filter(Boolean).join('');
        const signoffParts = [meta.signoff, meta.issued_at].map(v => String(v || '').trim()).filter(Boolean);

        PivotSafeHtml.setHtml(container, `
            <div class="agent-artifact-structured-card agent-artifact-ir-card">
                <div class="agent-artifact-structured-head">
                    <div class="agent-artifact-structured-head-copy">
                        <div class="agent-artifact-structured-title-row">
                            <h4>${agentEscape(docTitle)}</h4>
                            <span class="agent-artifact-status-pill is-passed">${agentEscape(badgeLabel)}</span>
                        </div>
                        ${docSubtitle ? `<p class="agent-artifact-ir-subtitle">${agentEscape(docSubtitle)}</p>` : ''}
                        ${metaChips.length ? `<div class="agent-artifact-ir-meta-chips">${metaChips.map(text => `<span>${agentEscape(text)}</span>`).join('')}</div>` : ''}
                    </div>
                    <div class="agent-artifact-structured-actions">
                        <button type="button" class="btn-primary" data-artifact-switch-tab="renditions">查看交付文件</button>
                    </div>
                </div>
                <article class="agent-artifact-ir-body">
                    ${bodyHtml || '<p class="agent-artifact-ir-paragraph">暂无正文内容，请查看「渲染产物」下载文件。</p>'}
                    ${signoffParts.length ? `<footer class="agent-artifact-ir-signoff">${signoffParts.map(line => `<div>${agentEscape(line)}</div>`).join('')}</footer>` : ''}
                </article>
                <details class="agent-artifact-raw-details">
                    <summary>查看原始记录（只读）</summary>
                    <pre>${agentEscape(JSON.stringify(parsed, null, 2))}</pre>
                </details>
            </div>
        `);
        container.hidden = false;
        bindStructuredViewActions(modal, container, docTitle);
        return { structured: true, badgeLabel, tabLabel: '文档预览', iconKind: 'document', defaultTitle: docTitle };
    }

    container.hidden = true;
    PivotSafeHtml.setHtml(container, '');
    return null;
}

let artifactModalRequest = 0;
async function loadAgentArtifactModal(artifactId, savedArtifact = null) {
    const modal = ensureAgentArtifactModal();
    const request = ++artifactModalRequest;
    const owner = window.Pivot.legacy.currentUser;
    const current = () => request === artifactModalRequest && window.Pivot.legacy.currentUser === owner;
    const url = `${API_BASE}/agents/artifacts/${encodeURIComponent(artifactId)}/versions`;
    const res = await apiFetch(`${url}?view=${savedArtifact ? 'history' : 'summary'}&limit=20`);
    const data = await res.json().catch(() => ({}));
    if (!current()) return;
    if (!res.ok) return showToast(data.error || '版本加载失败', 'error');
    if (savedArtifact && data.currentVersionId !== savedArtifact.current_version_id) return loadAgentArtifactModal(artifactId);
    const artifact = savedArtifact || data.artifact || {};
    const expectedVersion = Number(artifact.current_version || artifact.version || 1);
    const total = data.total ?? data.versions?.length ?? 0;
    const isMindmap = artifact.type === 'mindmap';
    if (isMindmap && window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench) {
        modal.classList.add('hidden');
        return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'mindmaps', artifactId });
    }

    if (isMindmap && !window.Pivot.moduleApi('chat.mindmapEditor')?.mount) {
        try { await window.Pivot.loadScriptOnce('/chat/mindmap-editor.js'); }
        catch (_) { if (current()) showToast('导图编辑器加载失败，请重新打开。', 'error'); return; }
        if (!current()) return;
    }
    const parsedStructured = parseStructuredArtifactContent(artifact);
    const structuredInfo = renderStructuredArtifactView(modal, artifact, parsedStructured);
    const isStructuredView = Boolean(structuredInfo?.structured);

    modal.dataset.artifactType = artifact.type || 'summary';
    modal.dataset.artifactStructured = isStructuredView ? 'true' : 'false';
    const innerModal = modal.querySelector('.agent-artifact-modal');
    if (innerModal) {
        innerModal.dataset.artifactType = artifact.type || 'summary';
        innerModal.dataset.artifactStructured = isStructuredView ? 'true' : 'false';
    }
    const standardForm = modal.querySelector('.agent-artifact-standard-form');
    if (standardForm) standardForm.hidden = isStructuredView;

    modal.querySelector('#agent-artifact-title').textContent = artifact.title || (isMindmap ? '未命名思维导图' : structuredInfo?.defaultTitle || '结果版本');
    const badge = modal.querySelector('#agent-artifact-type-badge');
    if (badge) badge.textContent = getAgentArtifactBadgeLabel(artifact.type, structuredInfo);
    const tabStudioLabel = modal.querySelector('#agent-artifact-tab-studio-label');
    if (tabStudioLabel) tabStudioLabel.textContent = isMindmap ? '导图工作台' : structuredInfo?.tabLabel || '内容编辑';

    const icon = modal.querySelector('#agent-artifact-icon');
    if (icon) {
        PivotSafeHtml.setHtml(icon, isMindmap
            ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><circle cx="3" cy="6" r="2"/><circle cx="3" cy="18" r="2"/><circle cx="21" cy="6" r="2"/><circle cx="21" cy="18" r="2"/><path d="M5 6h4l3 6-3 6H5"/><path d="M19 6h-4l-3 6 3 6h4"/></svg>'
            : structuredInfo?.iconKind === 'presentation'
                ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>'
                : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/></svg>');
    }
    modal.querySelector('#agent-artifact-desc').textContent = `${total} 个版本 · 当前版本 ${expectedVersion}`;
    modal.querySelector('#agent-artifact-content').value = artifact.content || '';
    
    // Mount editor into #pane-studio .agent-artifact-editor
    window.Pivot.moduleApi('chat.mindmapEditor')?.mount?.(modal.querySelector('#pane-studio .agent-artifact-editor') || modal.querySelector('.agent-artifact-editor') || modal, artifact);

    // Reset tab to studio
    modal.querySelectorAll('.agent-artifact-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === 'studio'));
    modal.querySelectorAll('.agent-artifact-tab-pane').forEach(p => p.classList.toggle('active', p.id === 'pane-studio'));

    const versionsCount = modal.querySelector('#agent-artifact-versions-count');
    if (versionsCount) versionsCount.textContent = String(total);

    modal.querySelector('#agent-artifact-note').value = '';
    PivotSafeHtml.setHtml(modal.querySelector('#agent-artifact-diff'), '');
    void loadAgentArtifactRenditions(modal, artifactId);
    void loadAgentArtifactAnnotations(modal, artifactId);
    modal.querySelector('#agent-artifact-annotation-target').value = '';
    modal.querySelector('#agent-artifact-annotation-note').value = '';
    modal.querySelector('#agent-artifact-annotation-add').onclick = async () => {
        const location = modal.querySelector('#agent-artifact-annotation-target').value;
        const note = modal.querySelector('#agent-artifact-annotation-note').value;
        const response = await apiFetch(`${API_BASE}/agents/artifacts/${encodeURIComponent(artifactId)}/annotations`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ location, note })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) return showToast(data.error || '添加批注失败', 'error');
        modal.querySelector('#agent-artifact-annotation-target').value = '';
        modal.querySelector('#agent-artifact-annotation-note').value = '';
        await loadAgentArtifactAnnotations(modal, artifactId);
        showToast('批注已添加', 'success');
    };
    modal.querySelector('#agent-artifact-save-version').onclick = async () => {
        const content = modal.querySelector('#agent-artifact-content').value;
        const note = modal.querySelector('#agent-artifact-note').value;
        const saveRes = await apiFetch(`${API_BASE}/agents/artifacts/${encodeURIComponent(artifactId)}/versions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content, note, expectedVersion })
        });
        const saveData = await saveRes.json().catch(() => ({}));
        if (!current()) return;
        if (!saveRes.ok) return showToast(saveData.error || '保存版本失败', 'error');
        showToast('新版本已保存', 'success');
        await loadAgentArtifacts();
        if (current()) await loadAgentArtifactModal(artifactId, saveData.artifact);
    };
    let pageRequest = 0;
    async function changePage(page) {
        const ticket = ++pageRequest;
        try {
            const response = await apiFetch(`${url}?view=history&page=${page}&limit=20`);
            const result = await response.json();
            if (!current() || ticket !== pageRequest) return;
            if (!response.ok) throw new Error();
            if (result.currentVersionId !== artifact.current_version_id || result.total !== total) {
                return showToast('版本已更新，请保留编辑内容并重新打开。', 'warning');
            }
            renderPage(result);
        } catch (_) {
            if (current() && ticket === pageRequest) showToast('版本列表加载失败，请重新翻页。', 'error');
        }
    }
    function renderPage(result) {
        window.Pivot.legacy.renderWorkspacePagination?.('agent-artifact-version-pages', {
            total, page: result.page || 1, limit: result.limit || 20, onPageChange: changePage
        });
        renderArtifactVersions(modal, artifact, result.versions || [], current, expectedVersion);
    }
    renderPage(data);
    modal.classList.remove('hidden');
}

function renderArtifactVersions(modal, artifact, versions, current, expectedVersion) {
    const artifactId = artifact.id;
    const list = modal.querySelector('#agent-artifact-version-list');
    PivotSafeHtml.setHtml(list, versions.map(version => `
        <div class="agent-artifact-version ${version.id === artifact.current_version_id ? 'current' : ''}">
            <div>
                <strong>版本 ${Number(version.version)}</strong>
                <span>${agentEscape(version.note || '无备注')}</span>
                <small>${agentEscape(formatDateToCN(version.created_at))}</small>
            </div>
            <div class="agent-artifact-version-actions">
                ${version.version > 1 ? `<button type="button" class="btn-secondary" data-artifact-diff="${version.version}">对比上一版</button>` : ''}
                ${version.id !== artifact.current_version_id ? `<button type="button" class="btn-secondary" data-artifact-rollback="${version.version}">回滚</button>` : ''}
            </div>
        </div>
    `).join('') || '<div class="empty-state compact">暂无版本</div>');
    list.querySelectorAll('[data-artifact-diff]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const to = Number(btn.dataset.artifactDiff);
            const diffRes = await apiFetch(`${API_BASE}/agents/artifacts/${encodeURIComponent(artifactId)}/diff?from=${to - 1}&to=${to}`);
            const diffData = await diffRes.json().catch(() => ({}));
            if (!current()) return;
            if (!diffRes.ok) return showToast(diffData.error || '对比失败', 'error');
            PivotSafeHtml.setHtml(modal.querySelector('#agent-artifact-diff'), `
                <div class="diff-header-title">版本 ${to - 1} → 版本 ${to}</div>
                <pre>${agentEscape((diffData.diff || []).filter(row => row.type !== 'same').map(row => `${row.type === 'add' ? '+' : row.type === 'remove' ? '-' : ' '} ${row.text}`).join('\n') || '无差异')}</pre>
            `);
        });
    });
    list.querySelectorAll('[data-artifact-rollback]').forEach(btn => {
        btn.addEventListener('click', () => {
            window.Pivot.legacy.showConfirm('回滚结果版本', `确定回滚到版本 ${btn.dataset.artifactRollback} 吗？会生成一个新的当前版本。`, async () => {
                if (!current()) return;
                const rollbackRes = await apiFetch(`${API_BASE}/agents/artifacts/${encodeURIComponent(artifactId)}/rollback`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ version: Number(btn.dataset.artifactRollback), expectedVersion })
                });
                const rollbackData = await rollbackRes.json().catch(() => ({}));
                if (!current()) return;
                if (!rollbackRes.ok) return showToast(rollbackData.error || '回滚失败', 'error');
                showToast('已回滚并生成新版本', 'success');
                await loadAgentArtifacts();
                if (current()) await loadAgentArtifactModal(artifactId, rollbackData.artifact);
            });
        });
    });
}

async function saveAgentArtifact(runId) {
    const res = await apiFetch(`${API_BASE}/agents/runs/${encodeURIComponent(runId)}/artifacts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return showToast(data.error || '保存结果失败', 'error');
    showToast('结果已沉淀', 'success');
    await loadAgentArtifacts();
}

window.Pivot.exposeModule('agent.artifacts', {
    openVersions: loadAgentArtifactModal,
    saveFromRun: saveAgentArtifact,
    refresh: loadAgentArtifacts
});
