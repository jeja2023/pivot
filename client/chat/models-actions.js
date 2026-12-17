// --- 模型管理动作模块 ---
window.Pivot.legacy.toggleKeyVisibility = async () => {
    const keyInput = document.getElementById('m-key');
    const eyeIcon = document.getElementById('eye-icon');
    const modelId = document.getElementById('m-id').value;

    const hideKey = () => {
        keyInput.type = 'password';
        keyInput.value = '********';
        PivotSafeHtml.setHtml(eyeIcon, `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle>`);
    };

    if (keyInput.type === 'password' && keyInput.value === '********' && modelId) {
        const pwd = await window.Pivot.legacy.showInputPrompt({
            title: '安全验证',
            message: '请输入当前登录密码以查看明文密钥。',
            type: 'password',
            placeholder: '当前登录密码',
            autocomplete: 'current-password'
        });
        if (!pwd) return;

        try {
            const res = await apiFetch(`${API_BASE}/models/${modelId}/key`, {
                method: 'POST',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: pwd })
            });
            const data = await res.json();
            if (res.ok && data.key) {
                keyInput.value = data.key;
                keyInput.type = 'text';
                PivotSafeHtml.setHtml(eyeIcon, `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line>`);
                showToast('已显示明文，5秒后自动隐藏', 'success');
                setTimeout(hideKey, 5000);
            } else {
                showToast(data.error || '获取密钥失败', 'error');
            }
        } catch (e) {
            showToast('请求失败，请检查网络', 'error');
        }
    } else {
        const isPassword = keyInput.type === 'password';
        if (!isPassword && modelId) {
            hideKey();
        } else {
            keyInput.type = isPassword ? 'text' : 'password';
            PivotSafeHtml.setHtml(eyeIcon, isPassword ? `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line>` : `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle>`);
        }
    }
};

window.Pivot.legacy.addModel = async () => {
    const btn = document.getElementById('m-submit-btn');
    if (btn.disabled) return;
    const id = document.getElementById('m-id').value;
    const payload = {
        name: document.getElementById('m-name').value,
        url: document.getElementById('m-url').value,
        model_name: document.getElementById('m-model').value,
        api_key: document.getElementById('m-key').value,
        user_agent: document.getElementById('m-user-agent').value,
        daily_token_limit: parseTokenAmount(document.getElementById('m-daily-limit').value),
        allowed_units: document.getElementById('m-units').value,
        temperature: document.getElementById('m-temp') ? document.getElementById('m-temp').value : undefined,
        max_input_tokens: document.getElementById('m-max-input-tokens') ? parseTokenAmount(document.getElementById('m-max-input-tokens').value) || undefined : undefined,
        max_tokens: document.getElementById('m-max-tokens') ? parseTokenAmount(document.getElementById('m-max-tokens').value) || undefined : undefined,
        context_window_tokens: document.getElementById('m-context-window-tokens') ? parseTokenAmount(document.getElementById('m-context-window-tokens').value) || undefined : undefined,
        max_concurrent: document.getElementById('m-max-concurrent') ? Number(document.getElementById('m-max-concurrent').value || 0) : 0,
        monitor_url: document.getElementById('m-monitor-url') ? document.getElementById('m-monitor-url').value.trim() : '',
        status: document.getElementById('m-status-enabled')?.checked ? 'active' : 'disabled',
        supports_vision: document.getElementById('m-supports-vision')?.checked ? 1 : 0,
        supports_reasoning: document.getElementById('m-supports-reasoning')?.checked ? 1 : 0,
        chat_thinking_enabled: document.getElementById('m-chat-thinking-enabled')?.checked ? 1 : 0,
        thinking_control_mode: document.getElementById('m-thinking-control-mode')?.value || 'auto',
        thinking_effort: document.getElementById('m-thinking-effort')?.value || '',
        tool_call_mode: document.getElementById('m-tool-call-mode')?.value || 'auto',
        input_price_per_million: Number(document.getElementById('m-input-price')?.value || 0),
        output_price_per_million: Number(document.getElementById('m-output-price')?.value || 0),
        price_currency: (document.getElementById('m-price-currency')?.value || '人民币').trim(),
        scope: isSuperAdminUser() ? (document.getElementById('m-scope')?.value || 'personal') : 'personal'
    };
    if (!payload.name || !payload.url) return showToast('模型名称和接口地址不能为空', 'error');
    if (payload.context_window_tokens) {
        if (payload.max_input_tokens && payload.max_input_tokens >= payload.context_window_tokens) {
            return showToast('输入 Token 上限应小于上下文窗口', 'error');
        }
        if (payload.max_tokens && payload.max_tokens >= payload.context_window_tokens) {
            return showToast('输出 Token 上限应小于上下文窗口', 'error');
        }
    }
    const oldText = btn.innerText;
    btn.disabled = true;
    btn.innerText = '正在保存...';
    try {
        const res = await apiFetch(API_BASE + (id ? `/models/${id}` : '/models'), {
            method: id ? 'PUT' : 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(payload)
        });
        if (res.ok) { window.Pivot.legacy.loadModels(id ? (pageState.models || 1) : 1); window.Pivot.legacy.closeModelModal(); showToast(id ? '更新成功' : '添加成功'); }
        else { const err = await res.json(); showToast(err.error || '操作失败', 'error'); }
    } catch (e) { showToast('请求失败', 'error'); }
    finally { btn.disabled = false; btn.innerText = oldText; }
};

window.Pivot.legacy.deleteModel = (id) => {
    window.Pivot.legacy.showConfirm('删除模型', '确定要删除该模型配置吗？', async () => {
        const res = await apiFetch(`${API_BASE}/models/${id}`, { method: 'DELETE', headers: authHeaders() });
        if (res.ok) { showToast('模型已删除'); window.Pivot.legacy.loadModels(pageState.models); }
    });
};

window.Pivot.legacy.toggleModelStatus = (modelId, targetStatus, page = 1) => {
    const isDisabling = targetStatus === 'disabled';
    const title = isDisabling ? '关闭模型' : '开启模型';
    const message = isDisabling
        ? '确定要关闭该模型吗？关闭后将停用该模型，不再在对话与应用中提供调用，但会完整保留模型配置。'
        : '确定要开启该模型吗？开启后将在可用模型列表中恢复提供。';

    window.Pivot.legacy.showConfirm(title, message, async () => {
        try {
            const res = await apiFetch(`${API_BASE}/models/${modelId}/status`, {
                method: 'PATCH',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ status: targetStatus })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                showToast(isDisabling ? '模型已关闭（已停用）' : '模型已开启（已启用）', 'success');
                await window.Pivot.legacy.loadModels(page);
                if (window.Pivot.legacy.refreshModelSelector) {
                    window.Pivot.legacy.refreshModelSelector();
                }
            } else {
                showToast(data.error || '操作失败', 'error');
            }
        } catch (e) {
            showToast('请求失败，请检查网络', 'error');
        }
    });
};

window.Pivot.legacy.setGlobalDefaultModel = async (modelId, btn = null) => {
    if (btn) {
        btn.innerText = modelId ? '取消默认' : '设为默认';
        btn.style.borderColor = modelId ? 'var(--danger)' : 'var(--primary)';
        btn.style.color = modelId ? 'var(--danger)' : 'var(--primary)';
    }
    try {
        const res = await apiFetch(`${API_BASE}/admin/settings`, {
            method: 'PUT',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ default_model_id: modelId })
        });
        if (res.ok) {
            showToast(modelId ? '已设为系统默认模型' : '已取消系统默认设置');
            const selector = document.getElementById('model-selector');
            if (selector) selector.value = modelId;
        }
        else { const data = await res.json(); showToast(data.error || '设置失败', 'error'); }
    } catch (e) { showToast('设置失败', 'error'); }
};

(() => {
    const CAPABILITY_STATES = {
        passed: { label: '通过', tone: 'passed' },
        failed: { label: '未通过', tone: 'failed' },
        unavailable: { label: '请求未完成', tone: 'warning' },
        stale: { label: '需重新验证', tone: 'warning' },
        unverified: { label: '尚未验证', tone: 'unverified' }
    };

    const modalState = {
        overlay: null,
        seq: 0,
        modelId: null,
        modelName: '',
        isDisabled: false,
        loading: false,
        busyAction: '',
        items: [],
        triggerBtn: null
    };

    function mergeItems(existing = [], incoming = [], replaceAll = false) {
        const nextList = Array.isArray(incoming) ? incoming.map(item => ({ ...item })) : [];
        if (replaceAll || !Array.isArray(existing) || existing.length === 0) return nextList;
        const merged = existing.map(item => ({ ...item }));
        nextList.forEach((item) => {
            const idx = merged.findIndex(prev => (
                (prev.capability && item.capability && prev.capability === item.capability)
                || (prev.label && item.label && prev.label === item.label)
            ));
            if (idx >= 0) {
                merged[idx] = { ...merged[idx], ...item };
            } else {
                merged.push(item);
            }
        });
        return merged;
    }

    function setFeedback(message = '', tone = 'info') {
        const box = document.getElementById('model-capability-feedback');
        if (!box) return;
        const text = String(message || '').trim();
        box.className = `model-capability-feedback ${text ? `is-${tone}` : 'hidden'}`;
        box.textContent = text;
    }

    function renderItems() {
        const listEl = document.getElementById('model-capability-list');
        const summaryEl = document.getElementById('model-capability-summary');
        if (!listEl) return;
        const items = modalState.items;
        if (modalState.loading && items.length === 0) {
            if (summaryEl) summaryEl.textContent = '读取中…';
            PivotSafeHtml.setHtml(listEl, '<div class="model-capability-empty">正在读取模型能力评测记录…</div>');
            return;
        }
        if (!items.length) {
            if (summaryEl) summaryEl.textContent = '暂无记录';
            PivotSafeHtml.setHtml(listEl, '<div class="model-capability-empty">暂无能力评测记录，可在下方发起基础或规划验证。</div>');
            return;
        }
        const passedCount = items.filter(item => item.status === 'passed').length;
        if (summaryEl) {
            summaryEl.textContent = passedCount > 0 ? `已通过 ${passedCount} / ${items.length}` : '尚未通过任何项';
        }
        PivotSafeHtml.setHtml(listEl, items.map((item) => {
            const stateMeta = CAPABILITY_STATES[item.status] || CAPABILITY_STATES.unverified;
            const detail = item.expiresAt && item.status === 'passed'
                ? `有效至 ${formatDateToCN(item.expiresAt)}`
                : (item.reason || item.scenario || '');
            return `
                <div class="model-capability-row" data-capability-item="${escapeHtml(item.capability || item.label || '')}">
                    <div class="model-capability-row-main">
                        <strong class="model-capability-row-name">${escapeHtml(item.label || item.capability || '未命名能力')}</strong>
                        ${detail ? `<span class="model-capability-row-meta">${escapeHtml(detail)}</span>` : ''}
                    </div>
                    <span class="model-capability-pill is-${stateMeta.tone}">${escapeHtml(stateMeta.label)}</span>
                </div>
            `;
        }).join(''));
    }

    function syncControls() {
        const overlay = modalState.overlay;
        if (!overlay) return;
        const busy = Boolean(modalState.busyAction);
        const disabled = Boolean(modalState.isDisabled);
        const basicBtn = overlay.querySelector('[data-capability-run="basic"]');
        const planningBtn = overlay.querySelector('[data-capability-run="planning"]');
        const invalidateBtn = overlay.querySelector('[data-capability-invalidate]');
        const closeBtn = overlay.querySelector('[data-capability-close]');
        const runHint = document.getElementById('model-capability-run-hint');

        if (basicBtn) {
            basicBtn.disabled = busy || disabled || modalState.loading;
            basicBtn.setAttribute('aria-busy', modalState.busyAction === 'basic' ? 'true' : 'false');
            basicBtn.textContent = modalState.busyAction === 'basic' ? '基础验证中…' : '开始基础验证';
        }
        if (planningBtn) {
            planningBtn.disabled = busy || disabled || modalState.loading;
            planningBtn.setAttribute('aria-busy', modalState.busyAction === 'planning' ? 'true' : 'false');
            planningBtn.textContent = modalState.busyAction === 'planning' ? '规划验证中…' : '开始规划验证';
        }
        if (invalidateBtn) {
            invalidateBtn.disabled = busy || modalState.loading;
            invalidateBtn.setAttribute('aria-busy', modalState.busyAction === 'invalidate' ? 'true' : 'false');
            invalidateBtn.textContent = modalState.busyAction === 'invalidate' ? '作废中…' : '作废评测';
        }
        if (closeBtn) closeBtn.disabled = busy;
        if (runHint) {
            runHint.textContent = disabled
                ? '当前模型已停用，启用后可发起新的能力验证。'
                : '验证会直接请求所选模型并消耗模型用量。';
        }
    }

    function closeModal(force = false) {
        if (!force && modalState.busyAction) return;
        const overlay = modalState.overlay;
        if (!overlay) return;
        overlay.classList.add('hidden');
        modalState.seq += 1;
        modalState.loading = false;
        modalState.busyAction = '';
        const trigger = modalState.triggerBtn;
        modalState.triggerBtn = null;
        if (trigger && typeof trigger.focus === 'function' && document.contains(trigger)) {
            trigger.focus();
        }
    }

    async function runProfile(profile) {
        if (modalState.busyAction || modalState.isDisabled || !modalState.modelId) return;
        const seq = modalState.seq;
        const userId = currentUser?.id;
        const endpoint = `/api/models/${encodeURIComponent(modalState.modelId)}/capability-evidence`;
        const isPlanning = profile === 'planning';

        modalState.busyAction = profile;
        syncControls();
        setFeedback(
            isPlanning
                ? '正在运行规划能力验证（最多请求模型 4 次），请稍候…'
                : '正在运行基础能力验证（3 个基础样例），请稍候…',
            'info'
        );
        try {
            const response = await apiFetch(endpoint, {
                method: 'POST', modelCheck: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ profile })
            });
            const data = await response.json().catch(() => ({}));
            if (userId !== currentUser?.id) {
                closeModal(true);
                return;
            }
            if (seq !== modalState.seq) return;
            if (!response.ok) throw new Error(data.error || `${isPlanning ? '规划验证' : '能力验证'}失败。`);
            modalState.items = mergeItems(modalState.items, data.items, false);
            renderItems();
            const passed = (data.items || []).filter(item => item.status === 'passed').length;
            const total = (data.items || []).length;
            setFeedback(
                `${isPlanning ? '规划能力验证' : '基础能力验证'}已完成${total ? `（本次通过 ${passed} / ${total} 项）` : ''}，最新结果已同步。`,
                total > 0 && passed === total ? 'success' : 'warning'
            );
        } catch (error) {
            if (userId === currentUser?.id && seq === modalState.seq) {
                const msg = error.message || `${isPlanning ? '规划验证' : '能力验证'}失败。`;
                setFeedback(msg, 'error');
                showToast(msg, 'error');
            }
        } finally {
            if (seq === modalState.seq) {
                modalState.busyAction = '';
                syncControls();
            }
        }
    }

    async function invalidateEvidence() {
        if (modalState.busyAction || !modalState.modelId) return;
        const seq = modalState.seq;
        const userId = currentUser?.id;
        const confirmed = await window.Pivot.legacy.showConfirm(
            '作废评测',
            '作废后，使用此模型的拟稿、工作流或自主任务可能需要重新验证。确认继续？'
        );
        if (!confirmed) return;
        if (userId !== currentUser?.id) {
            closeModal(true);
            return;
        }
        if (seq !== modalState.seq) return;

        const endpoint = `/api/models/${encodeURIComponent(modalState.modelId)}/capability-evidence`;
        modalState.busyAction = 'invalidate';
        syncControls();
        setFeedback('正在作废当前评测记录…', 'info');
        try {
            const response = await apiFetch(endpoint, { method: 'DELETE' });
            const data = await response.json().catch(() => ({}));
            if (userId !== currentUser?.id) {
                closeModal(true);
                return;
            }
            if (seq !== modalState.seq) return;
            if (!response.ok) throw new Error(data.error || '作废评测失败。');
            modalState.items = Array.isArray(data.items)
                ? mergeItems([], data.items, true)
                : modalState.items.map(item => ({ ...item, status: 'unverified', expiresAt: null, reason: '' }));
            renderItems();
            setFeedback('原评测已作废', 'success');
        } catch (error) {
            if (userId === currentUser?.id && seq === modalState.seq) {
                const msg = error.message || '作废评测失败。';
                setFeedback(msg, 'error');
                showToast(msg, 'error');
            }
        } finally {
            if (seq === modalState.seq) {
                modalState.busyAction = '';
                syncControls();
            }
        }
    }

    function ensureModal() {
        if (modalState.overlay && document.body.contains(modalState.overlay)) {
            return modalState.overlay;
        }
        const overlay = document.createElement('div');
        overlay.id = 'model-capability-modal';
        overlay.className = 'modal-overlay model-capability-overlay hidden';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'model-capability-modal-title');
        PivotSafeHtml.setHtml(overlay, `
            <div class="modal workspace-modal model-capability-dialog">
                <header class="model-capability-header">
                    <div class="model-capability-header-main">
                        <span class="model-capability-header-icon" aria-hidden="true">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                                <path d="m9 12 2 2 4-4"></path>
                            </svg>
                        </span>
                        <div class="model-capability-header-copy">
                            <h3 id="model-capability-modal-title">模型能力验证</h3>
                            <p id="model-capability-modal-subtitle"></p>
                        </div>
                    </div>
                    <button type="button" class="btn-secondary btn-danger-outline workspace-modal-close" data-capability-close>关闭</button>
                </header>
                <div class="model-capability-body">
                    <div id="model-capability-feedback" class="model-capability-feedback hidden" role="status" aria-live="polite"></div>
                    <section class="model-capability-section">
                        <div class="model-capability-section-head">
                            <h4>当前评测状态</h4>
                            <span id="model-capability-summary" class="model-capability-summary"></span>
                        </div>
                        <div id="model-capability-list" class="model-capability-list"></div>
                    </section>
                    <section class="model-capability-section">
                        <div class="model-capability-section-head">
                            <h4>发起验证</h4>
                            <span id="model-capability-run-hint" class="model-capability-hint"></span>
                        </div>
                        <div class="model-capability-actions-grid">
                            <article class="model-capability-action-card">
                                <strong>基础能力验证</strong>
                                <p>运行 3 个基础样例，验证中文问答、JSON 结构化输出与原生工具参数。</p>
                                <button type="button" class="btn-primary model-capability-run-btn" data-capability-run="basic">开始基础验证</button>
                            </article>
                            <article class="model-capability-action-card">
                                <strong>规划能力验证</strong>
                                <p>评测 2 个月报样例的计划、工具选择与交付判断，最多请求模型 4 次。</p>
                                <button type="button" class="btn-secondary model-capability-run-btn" data-capability-run="planning">开始规划验证</button>
                            </article>
                        </div>
                    </section>
                    <section class="model-capability-invalidate-bar">
                        <div class="model-capability-invalidate-copy">
                            <strong>作废已有评测</strong>
                            <p>模型部署更新后可作废评测；作废后拟稿、工作流或自主任务可能需要重新验证。</p>
                        </div>
                        <button type="button" class="btn-secondary btn-danger-outline" data-capability-invalidate>作废评测</button>
                    </section>
                </div>
            </div>
        `);
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay || event.target.closest('[data-capability-close]')) {
                closeModal(false);
                return;
            }
            const runBtn = event.target.closest('[data-capability-run]');
            if (runBtn) {
                runProfile(runBtn.dataset.capabilityRun);
                return;
            }
            if (event.target.closest('[data-capability-invalidate]')) {
                invalidateEvidence();
            }
        });
        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            const el = modalState.overlay;
            if (!el || el.classList.contains('hidden')) return;
            const confirmEl = document.getElementById('confirm-container');
            if (confirmEl && !confirmEl.classList.contains('hidden')) return;
            closeModal(false);
        });
        document.body.appendChild(overlay);
        modalState.overlay = overlay;
        return overlay;
    }

    async function openModelCapabilityModal({ modelId, modelName, isDisabled = false, triggerBtn = null }) {
        const overlay = ensureModal();
        const seq = ++modalState.seq;
        const userId = currentUser?.id;

        modalState.modelId = modelId;
        modalState.modelName = modelName || `模型 #${modelId}`;
        modalState.isDisabled = Boolean(isDisabled);
        modalState.loading = true;
        modalState.busyAction = '';
        modalState.items = [];
        modalState.triggerBtn = triggerBtn;

        const subtitleEl = document.getElementById('model-capability-modal-subtitle');
        if (subtitleEl) {
            subtitleEl.textContent = `${modalState.modelName}${isDisabled ? '（已停用）' : ''}`;
        }
        setFeedback('', 'info');
        renderItems();
        syncControls();
        overlay.classList.remove('hidden');

        try {
            const response = await apiFetch(`/api/models/${encodeURIComponent(modelId)}/capability-evidence`);
            const data = await response.json().catch(() => ({}));
            if (userId !== currentUser?.id) {
                closeModal(true);
                return;
            }
            if (seq !== modalState.seq) return;
            if (!response.ok) throw new Error(data.error || '无法读取模型能力记录。');
            modalState.items = mergeItems([], data.items, true);
        } catch (error) {
            if (userId === currentUser?.id && seq === modalState.seq) {
                const msg = error.message || '无法读取模型能力记录。';
                setFeedback(msg, 'error');
                showToast(msg, 'error');
            }
        } finally {
            if (seq === modalState.seq) {
                modalState.loading = false;
                renderItems();
                syncControls();
            }
        }
    }

    window.Pivot?.exposeModule?.('models.capability', { openModelCapabilityModal });
})();
