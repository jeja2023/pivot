// --- 模型管理模块 ---
const pendingTests = new Set();

function formatModelPriceCurrency(value) {
    const raw = String(value || '').trim();
    if (!raw) return '人民币';
    return /[一-龥]/.test(raw) ? raw : '人民币';
}

function ensureModelCostFields() {
    if (document.getElementById('m-input-price')) return;
    const dailyInput = document.getElementById('m-daily-limit');
    const anchorRow = dailyInput?.closest('.model-form-row');
    if (!anchorRow) return;
    const row = document.createElement('div');
    row.className = 'model-form-row model-cost-row';
    PivotSafeHtml.setHtml(row, `
        <div class="form-item">
            <label>输入单价（每百万 Token）</label>
            <input type="number" id="m-input-price" class="form-input" min="0" step="0.000001" placeholder="0 表示不统计成本">
        </div>
        <div class="form-item">
            <label>输出单价（每百万 Token）</label>
            <input type="number" id="m-output-price" class="form-input" min="0" step="0.000001" placeholder="0 表示不统计成本">
        </div>
        <div class="form-item">
            <label>计价币种</label>
            <select id="m-price-currency" class="form-input">
                <option value="人民币">人民币</option>
                <option value="美元">美元</option>
                <option value="欧元">欧元</option>
                <option value="港币">港币</option>
                <option value="日元">日元</option>
                <option value="英镑">英镑</option>
            </select>
        </div>
    `);
    anchorRow.insertAdjacentElement('afterend', row);
}

function renderModelCapabilityBadges(model) {
    const icons = [
        '<span class="model-capability-icon cap-icon text" title="文本模型" aria-label="文本模型"><svg viewBox="0 0 24 24"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/></svg></span>'
    ];

    if (Number(model.supports_vision || 0) === 1) {
        icons.push('<span class="model-capability-icon cap-icon vision" title="支持视觉输入" aria-label="支持视觉输入"><svg viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></span>');
    }

    if (Number(model.supports_reasoning || 0) === 1) {
        icons.push('<span class="model-capability-icon cap-icon reasoning" title="支持思考/推理" aria-label="支持思考/推理"><svg viewBox="0 0 24 24"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M15 14c.2-1 .7-1.7 1.5-2.5A5 5 0 1 0 7.5 11.5C8.3 12.3 8.8 13 9 14"/></svg></span>');
    }

    const toolCallMode = String(model.tool_call_mode || 'auto');
    const toolCallStatus = String(model.tool_call_probe_status || 'unknown');
    if (toolCallMode !== 'disabled' && (Number(model.supports_tool_calls || 0) === 1 || toolCallMode === 'enabled')) {
        icons.push('<span class="model-capability-icon cap-icon reasoning" title="支持 Agent 原生工具调用" aria-label="支持 Agent 原生工具调用"><svg viewBox="0 0 24 24"><path d="M8 5V3"/><path d="M16 5V3"/><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 11h8"/><path d="M8 15h4"/></svg></span>');
    } else if (toolCallMode === 'auto' && toolCallStatus === 'unsupported') {
        icons.push('<span class="model-capability-icon cap-icon text" title="端点不支持原生工具调用，Agent 将使用 JSON 规划回退" aria-label="原生工具调用已回退"><svg viewBox="0 0 24 24"><path d="M12 3v10"/><path d="m8 10 4 4 4-4"/><path d="M5 21h14"/></svg></span>');
    }

    return icons.join('');
}

function canTestModelConnection(model) {
    if (!model || !currentUser?.id) return false;
    if ((model.status || 'active') === 'disabled') return false;
    if (String(model.user_id) === String(currentUser.id)) return true;
    if (!model.user_id) {
        if (isAdminUser()) return true;
        if (!model.allowed_units) return true;
        const units = String(model.allowed_units).split(',').map(u => u.trim()).filter(Boolean);
        const userUnit = String(currentUser.unit || '').trim();
        return Boolean(userUnit && units.includes(userUnit));
    }
    return false;
}

function renderRetrievalModelServices(settings = {}) {
    const target = document.getElementById('retrieval-model-services-body');
    if (!target) return;
    const isSuperAdmin = isSuperAdminUser();
    const embedding = settings.retrievalModelConfig || settings.embeddingConfig || {};
    const rerank = settings.rerankConfig || {};
    const rag = settings.ragConfig || {};
    const canViewEmbeddingUrl = isSuperAdmin || (Boolean(embedding.isPersonal) && embedding.source?.url === 'user');
    const displayEmbeddingUrl = canViewEmbeddingUrl
        ? (embedding.apiUrl || '未配置服务地址')
        : (embedding.apiUrl ? '********' : '未配置服务地址');
    const embeddingUrlTitle = canViewEmbeddingUrl
        ? displayEmbeddingUrl
        : (embedding.apiUrl ? '服务地址已脱敏' : '未配置服务地址');

    const embeddingReady = Boolean(embedding.apiUrl && embedding.model);
    const rerankReady = rerank.enabled === true;
    const policySummary = `Top ${Number(rag.topK || 0)} · 候选 ${Number(rag.candidateLimit || 0)} · 分块 ${Number(rag.chunkSize || 0)}`;
    const canConfigure = isSuperAdmin;
    const configButton = (section, label) => canConfigure
        ? `<button class="btn-secondary retrieval-model-service-config" type="button" data-retrieval-model-config-open="${section}">${label}</button>`
        : '';
    const testButton = (serviceKey, label = '测试') => `
        <button class="btn-secondary retrieval-model-service-test" type="button" data-retrieval-model-test="${serviceKey}">${label}</button>
    `;
    PivotSafeHtml.setHtml(target, `
        <article class="retrieval-model-service-card ${embeddingReady ? 'is-ready' : 'is-warning'}">
            <strong>向量生成服务</strong>
            <span title="当前向量模型">${escapeHtml(embedding.model || '未配置')}</span>
            <small title="${escapeHtml(embeddingUrlTitle)}">${escapeHtml(displayEmbeddingUrl)}</small>
            <div class="retrieval-model-service-actions">
                ${testButton('embedding', '测试')}
                ${configButton('embedding', '配置')}
            </div>
        </article>
        <article class="retrieval-model-service-card ${rerankReady ? 'is-ready' : 'is-warning'}">
            <strong>重排序服务</strong>
            <span title="当前重排序模型">${escapeHtml(rerank.model || 'BAAI/bge-reranker-v2-m3')}</span>
            <small>${rerank.configured ? `${rerank.enabled ? '已启用' : '已配置，当前未启用'} · ${rerank.protocol === 'llama_cpp' ? 'llama.cpp' : 'TEI'} 协议` : '未配置，使用本地确定性排序'}</small>
            <div class="retrieval-model-service-actions">
                ${testButton('rerank', '测试')}
                ${configButton('rerank', '配置')}
            </div>
        </article>
        <article class="retrieval-model-service-card is-ready">
            <strong>检索策略</strong>
            <span>${escapeHtml(policySummary)}</span>
            <small>策略随系统检索配置保存；法规与知识库共用模型服务。</small>
            <div class="retrieval-model-service-actions">
                ${configButton('policy', '配置策略')}
            </div>
        </article>
    `);
}

window.Pivot?.exposeModule?.('models.retrieval', { renderRetrievalModelServices });

window.Pivot.legacy.loadModels = async function(page = 1) {
    pageState.models = page;
    const [modelRes, settingsRes] = await Promise.all([
        apiFetch(`${API_BASE}/models?page=${page}&limit=${pageState.limit}`, { headers: authHeaders() }),
        apiFetch(`${API_BASE}/settings`, { headers: authHeaders() })
    ]);

    if (modelRes.status === 401) {
        handleUnauthorized();
        return;
    }
    const result = await modelRes.json();
    const settings = settingsRes.ok ? await settingsRes.json() : {};
    renderRetrievalModelServices(settings);
    window.Pivot.getModule?.('settings.retrievalForm')?.updateEmbeddingSettingsForm?.(settings.retrievalModelConfig || settings.embeddingConfig, settings.rerankConfig);
    window.Pivot.legacy.bindEmbeddingModalEvents?.();
    const personalDefaultId = settings.personalDefaultModelId;
    const globalDefaultId = settings.defaultModelId;
    const data = result.data || [];
    const total = result.total || 0;
    
    if (page === 1) refreshModelSelector();

    PivotSafeHtml.setHtml(document.getElementById('model-list-body'), data.map((m, idx) => {
        const isGlobalModel = !m.user_id;
        const isModelDisabled = (m.status || 'active') === 'disabled';
        const isPersonalDefault = String(m.id) === String(personalDefaultId);
        const isGlobalDefault = isGlobalModel && String(m.id) === String(globalDefaultId);
        const isSuperAdmin = isSuperAdminUser();
        const isMyModel = String(m.user_id) === String(currentUser?.id);
        
        let defaultBtn = '';
        if (!isModelDisabled) {
            if (isSuperAdmin) {
                if (isGlobalDefault) {
                    defaultBtn = `<button class="btn-secondary" data-model-action="set-global-default" data-model-id="" data-page="${page}">取消默认</button>`;
                } else if (isGlobalModel) {
                    defaultBtn = `<button class="btn-secondary" data-model-action="set-global-default" data-model-id="${m.id}" data-page="${page}">设为默认</button>`;
                } else if (isMyModel && isPersonalDefault) {
                    defaultBtn = `<button class="btn-secondary" data-model-action="set-personal-default" data-model-id="" data-page="${page}">取消个人默认</button>`;
                } else if (isMyModel) {
                    defaultBtn = `<button class="btn-secondary" data-model-action="set-personal-default" data-model-id="${m.id}" data-page="${page}">设为个人默认</button>`;
                }
            } else {
                if (isPersonalDefault) {
                    defaultBtn = `<button class="btn-secondary" data-model-action="set-personal-default" data-model-id="" data-page="${page}">取消默认</button>`;
                } else if (isMyModel) {
                    defaultBtn = `<button class="btn-secondary" data-model-action="set-personal-default" data-model-id="${m.id}" data-page="${page}">设为默认</button>`;
                }
            }
        }

        const isOwnModel = String(m.user_id) === String(currentUser?.id);
        const canEdit = isOwnModel || (isSuperAdmin && isGlobalModel);
        const canDelete = canEdit;
        let toggleStatusBtn = '';
        if (canEdit) {
            if (isModelDisabled) {
                toggleStatusBtn = `<button class="btn-secondary" data-model-action="toggle-status" data-model-id="${m.id}" data-target-status="active" data-page="${page}" title="开启该模型">开启</button>`;
            } else {
                toggleStatusBtn = `<button class="btn-secondary" data-model-action="toggle-status" data-model-id="${m.id}" data-target-status="disabled" data-page="${page}" title="关闭该模型（停用但保留配置）">关闭</button>`;
            }
        }
        
        let displayUrl = escapeHtml(m.url);
        if (isSuperAdmin) {
            if (!isGlobalModel && !isOwnModel) displayUrl = '********';
        } else {
            if (!isOwnModel) displayUrl = '********';
        }

        const capabilityBadge = renderModelCapabilityBadges(m);
        const priceCurrency = formatModelPriceCurrency(m.price_currency);
        const scopeText = m.user_id ? '仅本人' : (m.allowed_units || '全部');
        const safeScope = escapeHtml(scopeText);

        return `
        <tr id="model-row-${m.id}" class="model-row ${isModelDisabled ? 'is-disabled' : ''}">
            <td class="text-center">${(page - 1) * pageState.limit + idx + 1}</td>
            <td title="${escapeHtml(m.name)}">
                <div class="model-name-cell">
                    <span>${escapeHtml(m.name)}${m.user_id ? ' <small>(私有)</small>' : ' <small>(全局)</small>'}${isModelDisabled ? ' <span class="model-status-tag is-disabled">(已停用)</span>' : ''}</span>
                </div>
            </td>
            <td title="${displayUrl}">${displayUrl}</td>
            <td title="${Number(m.daily_token_limit || 0).toLocaleString()} Tokens / ${escapeHtml(priceCurrency)} ${Number(m.input_price_per_million || 0)}/${Number(m.output_price_per_million || 0)}">${formatTokenAmount(m.daily_token_limit)} / <small>${escapeHtml(priceCurrency)} ${Number(m.input_price_per_million || 0)}/${Number(m.output_price_per_million || 0)}</small></td>
            <td class="model-capability-cell"><div class="model-capability-icons">${capabilityBadge}</div></td>
            <td title="${safeScope}">${safeScope}</td>
            <td title="${escapeHtml(m.owner_nickname || m.owner_name || '全局')}">${escapeHtml(m.owner_nickname || m.owner_name || '全局')}</td>
            <td class="text-center">
                ${isModelDisabled
                    ? '<span class="model-status-badge is-disabled" title="已停用（关闭）">已停用</span>'
                    : `<span class="status-dot status-unknown" id="status-${m.id}" title="未检测"></span><span class="model-status-badge is-active">已启用</span><small id="latency-${m.id}"></small>`}
            </td>
            <td title="${escapeHtml(formatDateToCN(m.created_at))}">${escapeHtml(formatDateToCN(m.created_at))}</td>
            <td class="text-center">
                <div style="display: flex; gap: 4px; justify-content: center; align-items: center;">
                    ${!isModelDisabled && canTestModelConnection(m) ? `<button class="btn-secondary" data-model-action="test" data-model="${encodeActionArg(m)}">测试</button>` : ''}
                    ${!isModelDisabled && canEdit ? `<button class="btn-secondary" data-model-action="capability" data-model-id="${m.id}">能力验证</button>` : ''}
                    ${!isModelDisabled && canEdit ? `<button class="btn-secondary" data-model-action="planning-capability" data-model-id="${m.id}">规划验证</button>` : ''}
                    ${canEdit ? `<button class="btn-secondary" data-model-action="invalidate-capability" data-model-id="${m.id}" title="模型部署更新后作废已有评测">作废评测</button>` : ''}
                    ${defaultBtn}
                    ${toggleStatusBtn}
                    ${canEdit ? `<button class="btn-secondary" data-model-action="edit" data-model="${encodeActionArg(m)}">编辑</button>` : ''}
                    ${canDelete ? `<button class="btn-danger" data-model-action="delete" data-model-id="${m.id}">删除</button>` : ''}
                </div>
            </td>
        </tr>
    `; }).join(''));

    data.filter(model => !canTestModelConnection(model)).forEach(model => {
        document.querySelector(`#model-row-${model.id} [data-model-action="test"]`)?.remove();
    });
    
    renderPagination('models', total, page);
    window.Pivot.legacy.scheduleSettingsWorkspaceScale?.();
}

document.getElementById('model-list-body')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-model-action]');
    if (!button) return;
    const action = button.dataset.modelAction;
    const modelId = button.dataset.modelId || null;
    const page = Number.parseInt(button.dataset.page, 10) || pageState.models || 1;
    const model = button.dataset.model ? JSON.parse(decodeURIComponent(button.dataset.model)) : null;

    if (action === 'test' && model) return window.Pivot.legacy.testExistingModel(model);
    if (['capability', 'planning-capability', 'invalidate-capability'].includes(action) && modelId) {
        const endpoint = `/api/models/${encodeURIComponent(modelId)}/capability-evidence`;
        const planning = action === 'planning-capability';
        const invalidate = action === 'invalidate-capability';
        const label = button.textContent;
        const userId = currentUser?.id;
        const stateLabels = { passed: '通过', failed: '未通过', unavailable: '请求未完成', stale: '需重新验证', unverified: '尚未验证' };
        const display = data => (data.items || []).map(item => [
            `${item.label} · ${stateLabels[item.status] || stateLabels.unverified}`,
            item.expiresAt && item.status === 'passed' ? `有效至 ${formatDateToCN(item.expiresAt)}` : item.reason
        ].filter(Boolean).join('，')).join('\n');
        button.disabled = true;
        try {
            const current = await apiFetch(endpoint);
            const previous = await current.json();
            if (userId !== currentUser?.id) return;
            if (!current.ok) throw new Error(previous.error || '无法读取模型能力记录。');
            const description = invalidate
                ? '作废后，使用此模型的拟稿、工作流或自主任务可能需要重新验证。确认继续？'
                : `${planning ? '评测两个月报样例的计划、工具选择和交付判断，最多请求模型四次。' : '运行三个基础样例，验证中文问答、JSON 输出和工具参数。'}验证会消耗所选模型的用量。是否开始？`;
            if (!await window.Pivot.legacy.showConfirm(label, `${display(previous)}\n\n${description}`)) return;
            if (userId !== currentUser?.id) return;
            button.setAttribute('aria-busy', 'true');
            button.textContent = invalidate ? '作废中…' : '验证中…';
            const response = await apiFetch(endpoint, invalidate ? { method: 'DELETE' } : { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ profile: planning ? 'planning' : 'basic' }) });
            const data = await response.json();
            if (userId !== currentUser?.id) return;
            if (!response.ok) throw new Error(data.error || `${label}失败。`);
            await window.Pivot.legacy.showAlert(invalidate ? '原评测已作废' : '模型能力验证结果', display(data));
        } catch (error) {
            if (userId === currentUser?.id) showToast(error.message || `${label}失败。`, 'error');
        } finally {
            button.disabled = false;
            button.removeAttribute('aria-busy');
            button.textContent = label;
        }
        return;
    }
    if (action === 'edit' && model) return window.Pivot.legacy.prepareEditModel(model);
    if (action === 'delete' && modelId) return window.Pivot.legacy.deleteModel(modelId);
    if (action === 'toggle-status' && modelId) {
        const targetStatus = button.dataset.targetStatus || 'disabled';
        return window.Pivot.legacy.toggleModelStatus(modelId, targetStatus, page);
    }
    if (action === 'set-global-default') {
        await window.Pivot.legacy.setGlobalDefaultModel(modelId, button);
        return window.Pivot.legacy.loadModels(page);
    }
    if (action === 'set-personal-default') {
        await window.Pivot.legacy.saveMyDefaultModel(modelId, button);
        return window.Pivot.legacy.loadModels(page);
    }
});

async function checkSingleModelStatus(id, source = 'manual') {
    if (pendingTests.has(id)) return;
    const dot = document.getElementById(`status-${id}`);
    const latencyEl = document.getElementById(`latency-${id}`);
    if (!dot) return;
    pendingTests.add(id);
    const startTime = Date.now();
    try {
        const res = await apiFetch('/api/models/test', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ id, source })
        });
        const duration = Date.now() - startTime;
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success !== false) {
            dot.className = 'status-dot status-online';
            dot.title = '在线';
            if (latencyEl) latencyEl.innerText = `${duration}ms`;
            if (source === 'manual') showToast('连接成功');
        } else {
            dot.className = 'status-dot status-offline';
            dot.title = data.error || '连接失败';
            if (latencyEl) latencyEl.innerText = '';
            if (source === 'manual') showToast('连接失败: ' + (data.error || '未知错误'), 'error');
        }
    } catch (e) {
        dot.className = 'status-dot status-offline';
        dot.title = '网络错误';
        if (source === 'manual') showToast('网络错误', 'error');
    } finally {
        pendingTests.delete(id);
    }
}

const remoteModelSelect = document.getElementById('m-model-select');
const remoteModelList = document.getElementById('m-model-select-container');
const fetchModelsButton = document.querySelector('[data-static-action="fetch-remote-models"]');
let remoteModelRequest = null;

function resetRemoteModelList() {
    remoteModelRequest?.abort();
    remoteModelRequest = null;
    if (fetchModelsButton) fetchModelsButton.disabled = false;
    remoteModelSelect?.replaceChildren();
    remoteModelList?.classList.add('hidden');
}

function applyRemoteModelSelection() {
    const modelId = remoteModelSelect.value;
    if (!modelId) return;
    document.getElementById('m-model').value = modelId;
    const name = document.getElementById('m-name');
    if (!name.value.trim() || name.value === name.dataset.autoName) {
        name.value = modelId;
        name.dataset.autoName = modelId;
    }
}

remoteModelSelect?.addEventListener('change', applyRemoteModelSelection);
document.getElementById('m-name')?.addEventListener('input', event => delete event.target.dataset.autoName);
document.getElementById('m-model')?.addEventListener('input', event => {
    if (remoteModelSelect) remoteModelSelect.value = event.target.value;
});
for (const field of ['m-url', 'm-key', 'm-user-agent']) {
    document.getElementById(field)?.addEventListener('input', resetRemoteModelList);
}

window.Pivot.legacy.fetchRemoteModels = async () => {
    const url = document.getElementById('m-url').value.trim();
    if (!url) return showToast('请先填写接口地址', 'error');
    if (remoteModelRequest) return;
    const request = new AbortController();
    remoteModelRequest = request;
    fetchModelsButton.disabled = true;
    try {
        showToast('正在获取模型列表…', 'info');
        const res = await apiFetch(`${API_BASE}/models/fetch-remote`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: request.signal,
            body: JSON.stringify({
                id: document.getElementById('m-id').value,
                url,
                api_key: document.getElementById('m-key').value,
                user_agent: document.getElementById('m-user-agent').value
            })
        });
        const data = await res.json().catch(() => ({}));
        if (request.signal.aborted) return;
        if (!res.ok || !data.success) throw new Error(data.error || `获取模型列表失败（HTTP ${res.status}）`);
        const ids = Array.isArray(data.models) ? data.models.filter(id => typeof id === 'string' && id.trim()) : [];
        if (!ids.length) throw new Error('未获取到可用模型，请检查接口地址和密钥。');

        const current = document.getElementById('m-model').value.trim();
        remoteModelSelect.replaceChildren(new Option('请选择模型', ''), ...ids.map(id => new Option(id, id)));
        if (ids.includes(current)) remoteModelSelect.value = current;
        if (!current && ids.length === 1) {
            remoteModelSelect.value = ids[0];
            applyRemoteModelSelection();
        }
        remoteModelList.classList.remove('hidden');
        showToast(`成功获取 ${ids.length} 个模型`);
    } catch (error) {
        if (!request.signal.aborted) showToast(error.message, 'error');
    } finally {
        if (remoteModelRequest === request) {
            remoteModelRequest = null;
            fetchModelsButton.disabled = false;
        }
    }
};

window.Pivot.legacy.openModelModal = () => {
    ensureModelCostFields();
    window.Pivot.legacy.resetModelForm();
    document.getElementById('model-modal-title').innerText = '添加新模型';
    window.Pivot.legacy.updateModelScopeControls?.();
    document.getElementById('model-modal-container').classList.remove('hidden');
};
window.Pivot.legacy.closeModelModal = () => {
    resetRemoteModelList();
    document.getElementById('model-modal-container').classList.add('hidden');
};

function syncModelVideoControl(model = {}) {
    const button = document.getElementById('modal-model-video');
    const status = document.getElementById('modal-model-video-status');
    if (!button || !status) return;
    const enabled = Number(model.supports_video) === 1;
    button.dataset.modelId = model.id || '';
    button.dataset.enabled = enabled ? 'true' : 'false';
    button.ariaBusy = 'false';
    button.disabled = !model.id || (!enabled && model.status === 'disabled');
    button.textContent = enabled ? '停用视频输入' : '验证并启用';
    status.textContent = enabled ? '端点已通过视频验证。' : '以已保存的配置向端点发送测试视频。';
    if (!model.id) status.textContent = '保存模型后可用测试视频验证。';
    else if (!enabled && model.status === 'disabled') status.textContent = '启用模型后可以验证视频能力。';
}

document.getElementById('modal-model-video')?.addEventListener('click', async event => {
    const button = event.currentTarget;
    const { modelId, enabled } = button.dataset;
    if (!modelId || button.disabled) return;
    const status = document.getElementById('modal-model-video-status');
    const idleLabel = button.textContent;
    button.disabled = true;
    button.ariaBusy = 'true';
    button.textContent = enabled === 'true' ? '停用中…' : '验证中…';
    status.textContent = enabled === 'true' ? '正在停用视频输入…' : '正在验证已保存的模型端点…';
    try {
        const res = await apiFetch(`${API_BASE}/models/${encodeURIComponent(modelId)}/video-input`, {
            method: 'PATCH',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ enabled: enabled !== 'true' })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '视频配置更新失败');
        if (button.dataset.modelId === modelId) {
            syncModelVideoControl({ id: modelId, status: document.getElementById('m-id').dataset.savedStatus, supports_video: data.supports_video });
        }
        if (data.usage?.inputTokens && button.dataset.modelId === modelId) {
            status.textContent += `测试输入 ${data.usage.inputTokens.toLocaleString()} Tokens。`;
        }
        window.Pivot.legacy.loadModels?.(pageState.models || 1);
        window.Pivot.legacy.refreshModelSelector?.();
    } catch (error) {
        if (button.dataset.modelId === modelId) {
            button.ariaBusy = 'false';
            button.disabled = false;
            button.textContent = idleLabel;
            status.textContent = error.message || '视频配置更新失败，请重试。';
        }
    }
});

function syncModelTestButtonVisibility() {
    const testBtn = document.getElementById('modal-model-test');
    if (!testBtn) return;
    const statusEnabledEl = document.getElementById('m-status-enabled');
    const idEl = document.getElementById('m-id');
    const savedDisabled = Boolean(idEl?.value) && idEl?.dataset?.savedStatus === 'disabled';
    const canTest = !savedDisabled && (!statusEnabledEl || statusEnabledEl.checked);
    testBtn.hidden = !canTest;
    testBtn.classList.toggle('hidden', !canTest);
}

document.getElementById('m-status-enabled')?.addEventListener('change', () => {
    syncModelTestButtonVisibility();
});

window.Pivot.legacy.prepareEditModel = (model) => {
    ensureModelCostFields();
    resetRemoteModelList();
    delete document.getElementById('m-name').dataset.autoName;
    const idEl = document.getElementById('m-id');
    idEl.value = model.id;
    idEl.dataset.savedStatus = (model.status || 'active') === 'disabled' ? 'disabled' : 'active';
    const scopeEl = document.getElementById('m-scope');
    if (scopeEl) scopeEl.value = model.user_id ? 'personal' : 'global';
    document.getElementById('m-name').value = model.name;
    document.getElementById('m-url').value = model.url;
    document.getElementById('m-model').value = model.model_name;
    document.getElementById('m-key').value = model.api_key || '';
    document.getElementById('m-user-agent').value = model.user_agent || '';
    document.getElementById('m-daily-limit').value = formatTokenInputValue(model.daily_token_limit);
    document.getElementById('m-units').value = model.allowed_units || '';
    const tempEl = document.getElementById('m-temp');
    if (tempEl) tempEl.value = model.temperature !== null && model.temperature !== undefined ? model.temperature : '';
    const maxTokensEl = document.getElementById('m-max-tokens');
    if (maxTokensEl) maxTokensEl.value = formatTokenInputValue(model.max_tokens);
    const maxInputTokensEl = document.getElementById('m-max-input-tokens');
    if (maxInputTokensEl) maxInputTokensEl.value = formatTokenInputValue(model.max_input_tokens);
    const contextWindowTokensEl = document.getElementById('m-context-window-tokens');
    if (contextWindowTokensEl) contextWindowTokensEl.value = formatTokenInputValue(model.context_window_tokens);
    const maxConcurrentEl = document.getElementById('m-max-concurrent');
    if (maxConcurrentEl) maxConcurrentEl.value = model.max_concurrent || '';
    const monitorUrlEl = document.getElementById('m-monitor-url');
    if (monitorUrlEl) monitorUrlEl.value = model.monitor_url || '';
    const toolCallModeEl = document.getElementById('m-tool-call-mode');
    if (toolCallModeEl) toolCallModeEl.value = ['auto', 'enabled', 'disabled'].includes(model.tool_call_mode) ? model.tool_call_mode : 'auto';
    const toolCallProbeEl = document.getElementById('m-tool-call-probe-status');
    if (toolCallProbeEl) {
        const status = String(model.tool_call_probe_status || 'unknown');
        const details = String(model.tool_call_probe_error || '').trim();
        const labels = {
            supported: '已验证支持原生工具调用。',
            unsupported: '端点不支持原生工具调用，Agent 将自动使用 JSON 规划回退。',
            degraded: '最近一次原生工具调用异常，Agent 将尝试自动回退。',
            unknown: '尚未探测；自动模式会在首次 Agent 调用中验证。'
        };
        toolCallProbeEl.textContent = `${labels[status] || labels.unknown}${details ? ` 原因：${details}` : ''}`;
    }
    const supportsVisionEl = document.getElementById('m-supports-vision');
    if (supportsVisionEl) supportsVisionEl.checked = Number(model.supports_vision || 0) === 1;
    syncModelVideoControl(model);
    const supportsReasoningEl = document.getElementById('m-supports-reasoning');
    if (supportsReasoningEl) supportsReasoningEl.checked = Number(model.supports_reasoning || 0) === 1;
    const chatThinkingEnabledEl = document.getElementById('m-chat-thinking-enabled');
    if (chatThinkingEnabledEl) chatThinkingEnabledEl.checked = Number(model.chat_thinking_enabled || 0) === 1;
    const thinkingControlModeEl = document.getElementById('m-thinking-control-mode');
    if (thinkingControlModeEl) {
        const mode = String(model.thinking_control_mode || 'auto').trim();
        thinkingControlModeEl.value = ['auto', 'chat_template_kwargs', 'reasoning_effort', 'thinking_disabled', 'soft_switch', 'none'].includes(mode) ? mode : 'auto';
    }
    const thinkingEffortEl = document.getElementById('m-thinking-effort');
    if (thinkingEffortEl) {
        const effort = String(model.thinking_effort || '').trim().toLowerCase();
        thinkingEffortEl.value = ['low', 'high', 'xhigh'].includes(effort) ? effort : '';
    }
    const inputPriceEl = document.getElementById('m-input-price');
    if (inputPriceEl) inputPriceEl.value = model.input_price_per_million || '';
    const outputPriceEl = document.getElementById('m-output-price');
    if (outputPriceEl) outputPriceEl.value = model.output_price_per_million || '';
    const currencyEl = document.getElementById('m-price-currency');
    if (currencyEl) currencyEl.value = formatModelPriceCurrency(model.price_currency);
    const statusEnabledEl = document.getElementById('m-status-enabled');
    if (statusEnabledEl) statusEnabledEl.checked = (model.status || 'active') !== 'disabled';
    syncModelTestButtonVisibility();
    document.getElementById('model-modal-title').innerText = '编辑模型配置';
    window.Pivot.legacy.updateModelScopeControls?.(model);
    document.getElementById('model-modal-container').classList.remove('hidden');
};

window.Pivot.legacy.testExistingModel = async (model) => {
    if ((model?.status || 'active') === 'disabled') return showToast('该模型尚未开启，开启后方可进行测试', 'warning');
    if (!canTestModelConnection(model)) return showToast('无权测试该模型', 'error');
    if (pendingTests.has(model.id)) return showToast('该模型正在检测，请稍后再试', 'info');
    showToast('正在测试连接...', 'info');
    await checkSingleModelStatus(model.id, 'manual');
};

window.Pivot.legacy.testModelConfig = async () => {
    const button = document.getElementById('modal-model-test');
    if (button?.disabled) return;
    const idEl = document.getElementById('m-id');
    const statusEnabledEl = document.getElementById('m-status-enabled');
    const savedDisabled = Boolean(idEl?.value) && idEl?.dataset?.savedStatus === 'disabled';
    if (savedDisabled || (statusEnabledEl && !statusEnabledEl.checked)) {
        return showToast('该模型尚未开启，开启后方可进行测试', 'warning');
    }
    const id = idEl.value;
    const url = document.getElementById('m-url').value;
    const api_key = document.getElementById('m-key').value;
    const model_name = document.getElementById('m-model').value;
    if (button) button.disabled = true;
    try { await testConnection(url, api_key, model_name, id); }
    finally { if (button) button.disabled = false; }
};

async function testConnection(url, api_key, model_name, id = null) {
    if (!id && !url) return showToast('请输入接口地址', 'error');
    showToast('正在测试连接...', 'info');
    const startTime = Date.now();
    try {
        const res = await apiFetch('/api/models/test', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ id, url, api_key, model_name, user_agent: document.getElementById('m-user-agent').value, source: 'manual' })
        });
        const duration = Date.now() - startTime;
        const data = await res.json().catch(() => ({}));
        if (id) {
            const dot = document.getElementById(`status-${id}`);
            const latencyEl = document.getElementById(`latency-${id}`);
            if (dot) {
                if (res.ok && data.success !== false) {
                    dot.className = 'status-dot status-online';
                    dot.title = '在线';
                    if (latencyEl) latencyEl.innerText = `${duration}ms`;
                } else {
                    dot.className = 'status-dot status-offline';
                    dot.title = data.error || '连接失败';
                    if (latencyEl) latencyEl.innerText = '';
                }
            }
        }
        if (res.ok && data.success === false) return showToast('连接失败: ' + (data.error || '未知错误'), 'error');
        if (res.ok) showToast('连接成功');
        else showToast('连接失败: ' + (data.error || '未知错误'), 'error');
    } catch (e) { showToast('网络错误', 'error'); }
}

// refreshModelSelector 已在 ui.js 中定义
window.Pivot.legacy.resetModelForm = () => {
    ensureModelCostFields();
    resetRemoteModelList();
    delete document.getElementById('m-name').dataset.autoName;
    ['m-id', 'm-name', 'm-url', 'm-model', 'm-key', 'm-user-agent', 'm-daily-limit', 'm-units', 'm-temp', 'm-max-input-tokens', 'm-max-tokens', 'm-context-window-tokens', 'm-max-concurrent', 'm-monitor-url', 'm-input-price', 'm-output-price'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    const currencyEl = document.getElementById('m-price-currency');
    if (currencyEl) currencyEl.value = '人民币';
    const toolCallModeEl = document.getElementById('m-tool-call-mode');
    if (toolCallModeEl) toolCallModeEl.value = 'auto';
    const toolCallProbeEl = document.getElementById('m-tool-call-probe-status');
    if (toolCallProbeEl) toolCallProbeEl.textContent = '首次调用时自动探测，不支持时回退到 JSON 规划。';
    const scopeEl = document.getElementById('m-scope');
    if (scopeEl) scopeEl.value = 'personal';
    const supportsVisionEl = document.getElementById('m-supports-vision');
    if (supportsVisionEl) supportsVisionEl.checked = false;
    syncModelVideoControl();
    const supportsReasoningEl = document.getElementById('m-supports-reasoning');
    if (supportsReasoningEl) supportsReasoningEl.checked = false;
    const chatThinkingEnabledEl = document.getElementById('m-chat-thinking-enabled');
    if (chatThinkingEnabledEl) chatThinkingEnabledEl.checked = false;
    const thinkingControlModeEl = document.getElementById('m-thinking-control-mode');
    if (thinkingControlModeEl) thinkingControlModeEl.value = 'auto';
    const thinkingEffortEl = document.getElementById('m-thinking-effort');
    if (thinkingEffortEl) thinkingEffortEl.value = '';
    const statusEnabledEl = document.getElementById('m-status-enabled');
    if (statusEnabledEl) statusEnabledEl.checked = true;
    const idEl = document.getElementById('m-id');
    if (idEl) idEl.dataset.savedStatus = '';
    syncModelTestButtonVisibility();
    const keyInput = document.getElementById('m-key');
    if (keyInput) keyInput.type = 'password';
};

window.Pivot.legacy.updateModelScopeControls = () => {
    const isSuperAdmin = isSuperAdminUser();
    const scopeWrap = document.getElementById('m-scope-wrap');
    const scopeUnitsRow = scopeWrap?.closest('.model-scope-units-row');
    const scopeEl = document.getElementById('m-scope');
    const unitsEl = document.getElementById('m-units');
    if (scopeWrap) scopeWrap.classList.toggle('hidden', !isSuperAdmin);
    if (scopeUnitsRow) scopeUnitsRow.classList.toggle('scope-hidden', !isSuperAdmin);
    if (scopeEl) {
        scopeEl.disabled = !isSuperAdmin;
        if (!isSuperAdmin) scopeEl.value = 'personal';
    }
    const isGlobal = isSuperAdmin && scopeEl?.value === 'global';
    if (unitsEl) {
        unitsEl.disabled = !isGlobal;
        unitsEl.placeholder = isGlobal ? '多个部门用逗号分隔，留空表示全部可见' : '个人模型不需要设置可见部门';
    }
};
