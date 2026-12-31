// --- 全局组件: Toast ---
function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerText = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
}

const escapeSelectorText = (str) => {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
};

function renderWorkspacePagination(containerOrId, options = {}) {
    const container = typeof containerOrId === 'string' ? document.getElementById(containerOrId) : containerOrId;
    if (!container) return;
    const suppliedTotal = Number(options.total);
    const suppliedLimit = Number(options.limit);
    const suppliedPage = Number(options.page);
    const total = Math.max(Number.isFinite(suppliedTotal) ? suppliedTotal : 0, 0);
    const limit = Math.max(Number.isFinite(suppliedLimit) ? suppliedLimit : 10, 1);
    const totalPages = Math.max(Math.ceil(total / limit), 1);
    // 数据删除、筛选变更或并发刷新后，调用方可能仍持有已不存在的末页。
    // 统一在渲染层钳制页码，避免生成越界的“下一页/末页”按钮。
    const page = Math.min(Math.max(Number.isFinite(suppliedPage) ? suppliedPage : 1, 1), totalPages);
    const onPageChange = typeof options.onPageChange === 'function' ? options.onPageChange : null;
    const onLimitChange = typeof options.onLimitChange === 'function' ? options.onLimitChange : null;
    const rawSizeOptions = Array.isArray(options.pageSizeOptions)
        ? [...new Set(options.pageSizeOptions.map(Number).filter(size => Number.isSafeInteger(size) && size > 0))].sort((a, b) => a - b)
        : [];
    const hasSizeSelector = Boolean(onLimitChange && rawSizeOptions.length > 1);
    const showForSizeSelector = hasSizeSelector && (total > rawSizeOptions[0] || limit !== rawSizeOptions[0]);
    container.replaceChildren();
    if (totalPages <= 1 && !options.alwaysShow && !showForSizeSelector) return;

    const createButton = (label, targetPage, disabled) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary';
        button.disabled = disabled;
        button.dataset.workspacePaginationPage = String(targetPage);
        button.textContent = label;
        button.addEventListener('click', () => {
            if (!button.disabled && onPageChange) onPageChange(targetPage);
        });
        return button;
    };

    const summary = document.createElement('span');
    summary.textContent = `第 ${page} / ${totalPages} 页（共 ${total} 条，每页 ${limit} 条）`;
    const nodes = [
        createButton('首页', 1, page <= 1),
        createButton('上一页', page - 1, page <= 1),
        summary,
        createButton('下一页', page + 1, page >= totalPages),
        createButton('末页', totalPages, page >= totalPages)
    ];
    if (hasSizeSelector) {
        const select = document.createElement('select');
        select.className = 'form-input workspace-pagination-size';
        select.setAttribute('aria-label', '每页显示条数');
        select.title = '每页显示条数';
        const optionValues = rawSizeOptions.includes(limit) ? rawSizeOptions : [...rawSizeOptions, limit].sort((a, b) => a - b);
        optionValues.forEach(size => {
            const option = document.createElement('option');
            option.value = String(size);
            option.textContent = `每页 ${size} 条`;
            option.selected = size === limit;
            select.appendChild(option);
        });
        select.addEventListener('change', () => {
            const nextLimit = Number(select.value);
            if (Number.isSafeInteger(nextLimit) && nextLimit > 0 && nextLimit !== limit) {
                onLimitChange(nextLimit);
            }
        });
        nodes.push(select);
    }
    container.append(...nodes);
};

const describeSelectorModel = (model, simple = false) => {
    if (simple) {
        let suffix = '';
        if (Number(model.supports_vision || 0) === 1) suffix += ' 👁️';
        if (Number(model.supports_reasoning || 0) === 1) suffix += ' 🧠';
        return model.name + (model.user_id ? ' (个人)' : '') + suffix;
    }
    const parts = [model.name];
    if (model.user_id) parts.push('个人');
    if (Number(model.supports_vision || 0) === 1) parts.push('视觉输入');
    if (Number(model.supports_video || 0) === 1) parts.push('视频输入');
    if (Number(model.supports_reasoning || 0) === 1) parts.push('思考模型');
    if (model.model_name && model.model_name !== model.name) parts.push(model.model_name);
    const limit = Number(model.daily_token_limit || 0);
    if (limit > 0) parts.push(`每日额度: ${limit.toLocaleString()}`);
    if (!model.user_id && model.allowed_units) parts.push(`可见范围: ${model.allowed_units}`);
    return parts.join(' | ');
};

let _lastContextUsageMeta = null;

function updateContextUsage(meta = null) {
    _lastContextUsageMeta = meta ? { ...meta } : null;
    window.Pivot.moduleApi('chat.contextCompaction')?.sync?.(meta?.compaction);
    const pill = document.getElementById('context-usage-pill');
    const ring = document.getElementById('context-usage-ring');
    if (!pill || !ring) return;

    pill.classList.remove('is-warn', 'is-critical', 'is-empty');

    if (!meta) {
        ring.style.setProperty('--progress', '0');
        pill.classList.add('is-empty');
        pill.dataset.tooltip = '上下文用量: -';
        pill.removeAttribute('title');
        if (!pill.disabled) pill.setAttribute('aria-label', '当前会话上下文用量，点击手动压缩');
        return;
    }

    const effectiveThreshold = Math.max(0, Number(meta.effectiveThreshold ?? meta.threshold ?? 0));
    const percent = Math.min(100, Math.max(0, Number(meta.percent || 0)));
    const archived = Number(meta.archivedCount || 0);
    const summaryCount = Number(meta.summaryCount || 0);
    const active = Number(meta.totalTokens ?? meta.activeTokens ?? 0).toLocaleString();
    const limit = effectiveThreshold.toLocaleString();
    const status = String(meta.status || 'ok');

    ring.style.setProperty('--progress', percent);
    const tooltipParts = [`上下文用量: ${percent}% (已用 ${active}, 阈值 ${limit})`];
    
    if (archived > 0 || summaryCount > 0) {
        tooltipParts.push(`归档: ${archived}, 摘要: ${summaryCount}`);
    }
    tooltipParts.push('点击手动压缩');
    const tooltipText = tooltipParts.join(' | ');
    pill.dataset.tooltip = tooltipText;
    pill.removeAttribute('title');
    if (!pill.disabled) pill.setAttribute('aria-label', tooltipText);

    if (status === 'critical') pill.classList.add('is-critical');
    else if (status === 'warn') pill.classList.add('is-warn');
};

function compactCurrentSessionContext() {
    return window.Pivot.moduleApi('chat.contextCompaction').run?.();
}

function isSelectableModelForCurrentUser(model) {
    if ((model?.status || 'active') === 'disabled') return false;
    if (!model?.user_id) return true;
    return String(model.user_id) === String(currentUser?.id);
}


let _uploadRuntimeLimits = null;
function applyUploadRuntimeLimits(limits = {}) {
    _uploadRuntimeLimits = { ...(_uploadRuntimeLimits || {}), ...(limits || {}) };
    const maxAttachments = limits?.maxAttachmentsPerMessage;
    if (maxAttachments !== undefined && typeof window.Pivot.legacy.setMaxPendingAttachments === 'function') {
        window.Pivot.legacy.setMaxPendingAttachments(maxAttachments);
    } else if (maxAttachments !== undefined) {
        window.Pivot.legacy.MAX_PENDING_ATTACHMENTS = maxAttachments;
    }
    window.Pivot.getModule?.('rag.documents')?.setKnowledgeUploadRuntimeLimits?.(_uploadRuntimeLimits);
};

async function loadSelectableModels() {
    const owner = currentUser?.id;
    const [modelRes, settingsRes] = await Promise.all([
        apiFetch(`${API_BASE}/models?page=1&limit=100`, { headers: authHeaders() }),
        apiFetch(`${API_BASE}/settings`, { headers: authHeaders() })
    ]);
    if (!modelRes.ok) throw new Error('加载可用模型列表失败');

    const { data = [] } = await modelRes.json();
    const settings = settingsRes.ok ? await settingsRes.json() : {};
    if (currentUser?.id !== owner) return { models: [], defaultModelId: null, settings: {} };
    window.Pivot.legacy._cachedModels = data;
    applyUploadRuntimeLimits(settings.uploadLimits);
    const defaultModelId = settings.personalDefaultModelId || settings.defaultModelId;

    const models = data.filter(isSelectableModelForCurrentUser);

    return { models, defaultModelId, settings };
};

function setModelTriggerFallbackText(text) {
    const nameEl = document.getElementById('selected-model-name');
    if (nameEl) {
        nameEl.textContent = text;
    }
    syncThinkingEffortForModel(null);
}

let modelSelectorRefresh = null;

function refreshModelSelector() {
    const refresh = { owner: currentUser?.id };
    modelSelectorRefresh = refresh;
    refresh.promise = populateModelSelector(refresh).finally(() => {
        if (modelSelectorRefresh === refresh) modelSelectorRefresh = null;
    });
    return refresh.promise;
}

async function ensureSelectedModel() {
    const field = document.getElementById('model-selector');
    if (!field || field.value) return field?.value || '';
    const owner = currentUser?.id;
    if (!owner) return '';
    await (modelSelectorRefresh?.owner === owner ? modelSelectorRefresh.promise : refreshModelSelector());
    return currentUser?.id === owner ? field.value : '';
}

async function populateModelSelector(refresh) {
    const hiddenInput = document.getElementById('model-selector');
    const triggerBtn = document.getElementById('model-selector-btn');
    const dropdownList = document.getElementById('model-dropdown-list');
    if (!hiddenInput || !triggerBtn || !dropdownList) return;

    try {
        const { models, defaultModelId } = await loadSelectableModels();
        if (modelSelectorRefresh !== refresh || refresh.owner !== currentUser?.id) return;

        if (models.length === 0) {
            setModelTriggerFallbackText('暂无可用模型');
            triggerBtn.disabled = true;
            hiddenInput.value = '';
            return;
        }
        triggerBtn.disabled = false;

        PivotSafeHtml.setHtml(dropdownList, models.map(model => {
            const hasVision = Number(model.supports_vision || 0) === 1;
            const hasVideo = Number(model.supports_video || 0) === 1;
            const hasReasoning = Number(model.supports_reasoning || 0) === 1;
            const description = escapeSelectorText(describeSelectorModel(model));

            const textIcon = `
                <div class="cap-icon text" title="文本模型">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/></svg>
                </div>`;
            
            const visionIcon = hasVision ? `
                <div class="cap-icon vision" title="支持视觉输入">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>
                </div>` : '';
            const videoIcon = hasVideo ? `
                <div class="cap-icon video" title="支持视频输入">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="2" y="5" width="13" height="14" rx="2"/><path d="m15 10 7-4v12l-7-4z"/></svg>
                </div>` : '';
            const reasoningIcon = hasReasoning ? `
                <div class="cap-icon reasoning" title="支持推理/思考">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M15 14c.2-1 .7-1.7 1.5-2.5A5 5 0 1 0 7.5 11.5C8.3 12.3 8.8 13 9 14"/></svg>
                </div>` : '';
            
            return `
                <div class="model-item" data-id="${model.id}" role="option" title="${description}" aria-label="${description}">
                    <span class="model-item-name">${escapeSelectorText(model.name)}${model.user_id ? ' (个人)' : ''}</span>
                    <div class="model-item-caps" aria-hidden="true">
                        ${textIcon}${visionIcon}${videoIcon}${reasoningIcon}
                    </div>
                </div>
            `;
        }).join(''));
        dropdownList.querySelectorAll('.model-item').forEach(item => {
            item.addEventListener('click', () => selectDropdownModel(item.dataset.id));
        });

        let initialId = hiddenInput.value;
        if (!initialId || !models.some(m => String(m.id) === String(initialId))) {
            initialId = (defaultModelId && models.some(m => String(m.id) === String(defaultModelId))) ? defaultModelId : models[0].id;
        }
        selectDropdownModel(initialId, false);
        
    } catch (e) {
        if (modelSelectorRefresh !== refresh || refresh.owner !== currentUser?.id) return;
        console.error('刷新模型列表失败:', e);
        setModelTriggerFallbackText('列表加载失败');
    }
};

function setModelDropdownOpen(open) {
    const container = document.getElementById('model-selector-container');
    const trigger = document.getElementById('model-selector-btn');
    const dropdown = document.getElementById('model-dropdown-list');
    if (!container || !trigger || !dropdown) return;
    const nextOpen = Boolean(open);
    if (nextOpen) setThinkingEffortMenuOpen(false);
    container.classList.toggle('is-open', nextOpen);
    dropdown.classList.toggle('hidden', !nextOpen);
    trigger.setAttribute('aria-expanded', (nextOpen || container.classList.contains('is-thinking-open')) ? 'true' : 'false');
    if (nextOpen) {
        const active = dropdown.querySelector('.model-item.active') || dropdown.querySelector('.model-item');
        active?.classList.add('is-keyboard-active');
        active?.scrollIntoView({ block: 'nearest' });
    } else {
        dropdown.querySelectorAll('.model-item.is-keyboard-active').forEach(item => item.classList.remove('is-keyboard-active'));
    }
}

function moveModelDropdownActive(delta) {
    const dropdown = document.getElementById('model-dropdown-list');
    const items = Array.from(dropdown?.querySelectorAll('.model-item') || []);
    if (items.length === 0) return;
    let index = items.findIndex(item => item.classList.contains('is-keyboard-active'));
    if (index < 0) index = items.findIndex(item => item.classList.contains('active'));
    const nextIndex = (Math.max(index, 0) + delta + items.length) % items.length;
    items.forEach(item => item.classList.remove('is-keyboard-active'));
    items[nextIndex].classList.add('is-keyboard-active');
    items[nextIndex].scrollIntoView({ block: 'nearest' });
}

function selectDropdownModel(id, shouldClose = true) {
    const hiddenInput = document.getElementById('model-selector');
    const models = window.Pivot.legacy._cachedModels || [];
    const model = models.find(m => String(m.id) === String(id));
    if (!model) return;

    hiddenInput.value = id;
    document.getElementById('selected-model-name').innerText = model.name + (model.user_id ? ' (个人)' : '');
    
    const hasVision = Number(model.supports_vision || 0) === 1;

    document.querySelectorAll('.model-item').forEach(el => {
        const selected = String(el.dataset.id) === String(id);
        el.classList.toggle('active', selected);
        el.classList.toggle('is-keyboard-active', selected);
        el.setAttribute('aria-selected', String(selected));
    });

    // 更新上传按钮状态
    const hasVideo = Number(model.supports_video || 0) === 1;
    const uploadBtn = document.getElementById('chat-tools-menu-btn');
    if (uploadBtn) {
        uploadBtn.disabled = false;
        uploadBtn.style.opacity = '1';
        uploadBtn.style.cursor = 'pointer';
        if (hasVideo) {
            uploadBtn.title = '添加附件或打开应用。MP4 视频最长 60 秒，仅分析画面。';
        } else if (hasVision) {
            uploadBtn.title = '添加文件、图片或打开应用';
        } else {
            uploadBtn.title = '添加附件或打开应用。发送图片需使用支持图片的模型。';
        }
    }

    const hasPendingImages = (window.Pivot.legacy.pendingAttachments || []).some(file => typeof window.Pivot.legacy.isChatImageAttachment === 'function'
        ? window.Pivot.legacy.isChatImageAttachment(file)
        : String(file?.type || '').startsWith('image/'));
    if (hasPendingImages && !hasVision) {
        showToast('当前模型不支持图片视觉分析，请切换到支持图片的模型或移除图片。', 'warning');
    }

    if (shouldClose) {
        setModelDropdownOpen(false);
    }
    syncThinkingEffortForModel(model);
    if (currentSessionId && String(_lastContextUsageMeta?.modelId || '') !== String(model.id)) {
        updateContextUsage(null);
        void window.Pivot.legacy.refreshCurrentContextUsage?.();
    }
    hiddenInput.dispatchEvent(new Event('change'));
};

const THINKING_EFFORT_STORAGE_PREFIX = 'pivot_chat_thinking_effort:';
const THINKING_EFFORT_STOPS = ['off', 'low', 'high', 'xhigh'];
const THINKING_EFFORT_LABELS = {
    off: '无',
    low: '低',
    high: '高',
    xhigh: '极高'
};
let activeThinkingModel = null;
let activeThinkingModelId = '';

function getModelDefaultThinkingEffort(model) {
    const defaultEnabled = Number(model?.chat_thinking_enabled || 0) === 1;
    if (!defaultEnabled) return 'off';
    const defaultEffort = String(model?.thinking_effort || '').trim().toLowerCase();
    return ['low', 'high', 'xhigh'].includes(defaultEffort) ? defaultEffort : '';
}

function readStoredThinkingEffort(modelId) {
    if (!modelId) return null;
    try {
        const value = sessionStorage.getItem(`${THINKING_EFFORT_STORAGE_PREFIX}${modelId}`);
        return THINKING_EFFORT_STOPS.includes(value) ? value : null;
    } catch (_) {
        return null;
    }
}

function writeStoredThinkingEffort(modelId, value) {
    if (!modelId) return;
    try {
        if (THINKING_EFFORT_STOPS.includes(value)) {
            sessionStorage.setItem(`${THINKING_EFFORT_STORAGE_PREFIX}${modelId}`, value);
        } else {
            sessionStorage.removeItem(`${THINKING_EFFORT_STORAGE_PREFIX}${modelId}`);
        }
    } catch (_) {
        // 浏览器禁用 sessionStorage 时仅保留当前内存态。
    }
}

function setThinkingEffortMenuOpen(open) {
    const container = document.getElementById('model-selector-container');
    const trigger = document.getElementById('model-selector-btn');
    const menu = document.getElementById('thinking-effort-menu');
    if (!container || !trigger || !menu) return;
    const nextOpen = Boolean(open);
    if (nextOpen) setModelDropdownOpen(false);
    container.classList.toggle('is-thinking-open', nextOpen);
    menu.classList.toggle('hidden', !nextOpen);
    trigger.setAttribute('aria-expanded', (nextOpen || container.classList.contains('is-open')) ? 'true' : 'false');
}

function applyThinkingEffortSelection(value, { persist = false } = {}) {
    const normalized = THINKING_EFFORT_STOPS.includes(value) ? value : '';
    const displayTier = normalized || 'high';
    const hiddenInput = document.getElementById('thinking-effort-selector');
    const trigger = document.getElementById('model-selector-btn');
    const label = document.getElementById('thinking-effort-label');
    const popoverTitle = document.getElementById('thinking-effort-popover-title');
    const slider = document.getElementById('thinking-effort-slider');
    const tierText = THINKING_EFFORT_LABELS[displayTier] || THINKING_EFFORT_LABELS.high;
    const visualIndex = THINKING_EFFORT_STOPS.indexOf(displayTier);
    const progress = visualIndex / (THINKING_EFFORT_STOPS.length - 1);

    if (hiddenInput) hiddenInput.value = normalized;
    if (label) label.textContent = tierText;
    if (popoverTitle) {
        popoverTitle.textContent = tierText;
        popoverTitle.classList.toggle('is-off', displayTier === 'off');
    }
    if (slider) {
        slider.style.setProperty('--effort-progress', String(progress));
        slider.classList.toggle('is-off', displayTier === 'off');
    }
    if (trigger) {
        if (activeThinkingModel) {
            trigger.title = `当前思考档位：${tierText}，点击调节档位或切换模型`;
        } else {
            trigger.title = '切换模型';
        }
    }
    document.querySelectorAll('.thinking-effort-stop').forEach(option => {
        const stopIndex = Number(option.dataset.effortIndex || 0);
        const selected = option.dataset.thinkingEffort === displayTier;
        option.classList.toggle('active', selected);
        option.classList.toggle('is-filled', displayTier !== 'off' && stopIndex < visualIndex);
        option.setAttribute('aria-checked', selected ? 'true' : 'false');
    });
    document.querySelectorAll('[data-effort-scale]').forEach(el => {
        el.classList.toggle('active', el.dataset.effortScale === displayTier);
    });
    if (persist && activeThinkingModelId) {
        writeStoredThinkingEffort(activeThinkingModelId, normalized);
    }
}

function syncThinkingEffortForModel(model) {
    const label = document.getElementById('thinking-effort-label');
    const trigger = document.getElementById('model-selector-btn');
    setThinkingEffortMenuOpen(false);
    const supportsReasoning = Number(model?.supports_reasoning || 0) === 1;
    activeThinkingModel = supportsReasoning ? model : null;
    activeThinkingModelId = supportsReasoning ? String(model?.id || '') : '';
    if (label) label.classList.toggle('hidden', !supportsReasoning);
    if (trigger) trigger.setAttribute('aria-haspopup', supportsReasoning ? 'dialog' : 'listbox');
    const modelNameEl = document.getElementById('thinking-effort-model-name');
    if (modelNameEl) modelNameEl.textContent = model?.name || '当前模型';
    if (!supportsReasoning) {
        applyThinkingEffortSelection('', { persist: false });
        return;
    }
    const stored = readStoredThinkingEffort(activeThinkingModelId);
    if (stored) {
        applyThinkingEffortSelection(stored, { persist: false });
        return;
    }
    applyThinkingEffortSelection(getModelDefaultThinkingEffort(model), { persist: false });
}

function getSelectedThinkingEffort() {
    if (!activeThinkingModel) return '';
    const value = String(document.getElementById('thinking-effort-selector')?.value || '').trim().toLowerCase();
    return THINKING_EFFORT_STOPS.includes(value) ? value : '';
}

// --- 初始化 ---
document.addEventListener('DOMContentLoaded', () => {
    // 清理早期版本遗留的幽灵开关，避免已移除 DOM 的旧本地配置静默影响 RAG。
    try { localStorage.removeItem('pivot_chat_rag_enabled'); } catch (_) {}
    renderCopyright();
    if (window.Pivot.legacy.showAuth) window.Pivot.legacy.showAuth();
    
    const container = document.getElementById('model-selector-container');
    const trigger = document.getElementById('model-selector-btn');
    const dropdown = document.getElementById('model-dropdown-list');
    const thinkingMenu = document.getElementById('thinking-effort-menu');
    const thinkingSlider = document.getElementById('thinking-effort-slider');
    const thinkingResetBtn = document.getElementById('thinking-effort-reset-btn');
    const thinkingModelLink = document.getElementById('thinking-effort-model-link');
    
    if (container && trigger && dropdown) {
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            if (container.classList.contains('is-open')) {
                setModelDropdownOpen(false);
                return;
            }
            if (container.classList.contains('is-thinking-open')) {
                setThinkingEffortMenuOpen(false);
                return;
            }
            if (activeThinkingModel && thinkingMenu) {
                setThinkingEffortMenuOpen(true);
                return;
            }
            setModelDropdownOpen(true);
        });
        trigger.addEventListener('keydown', (e) => {
            const isModelOpen = container.classList.contains('is-open');
            const isThinkingOpen = container.classList.contains('is-thinking-open');
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setModelDropdownOpen(true);
                moveModelDropdownActive(e.key === 'ArrowDown' ? 1 : -1);
                return;
            }
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (isModelOpen) {
                    const active = dropdown.querySelector('.model-item.is-keyboard-active') || dropdown.querySelector('.model-item.active');
                    if (active) selectDropdownModel(active.dataset.id);
                    return;
                }
                if (isThinkingOpen) {
                    setThinkingEffortMenuOpen(false);
                    return;
                }
                if (activeThinkingModel && thinkingMenu) {
                    setThinkingEffortMenuOpen(true);
                    thinkingSlider?.querySelector('.thinking-effort-stop.active')?.focus();
                    return;
                }
                setModelDropdownOpen(true);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                setModelDropdownOpen(false);
                setThinkingEffortMenuOpen(false);
            }
        });
        
        document.addEventListener('click', (e) => {
            if (!container.contains(e.target)) {
                setModelDropdownOpen(false);
                setThinkingEffortMenuOpen(false);
            }
        });
    }

    if (thinkingMenu) {
        const pickEffortFromClientX = (clientX) => {
            if (!thinkingSlider) return;
            const rect = thinkingSlider.getBoundingClientRect();
            const usableWidth = Math.max(1, rect.width - 28);
            const ratio = Math.max(0, Math.min(1, (clientX - rect.left - 14) / usableWidth));
            const index = Math.round(ratio * (THINKING_EFFORT_STOPS.length - 1));
            applyThinkingEffortSelection(THINKING_EFFORT_STOPS[index], { persist: true });
        };
        thinkingMenu.addEventListener('click', (e) => {
            const option = e.target.closest('.thinking-effort-stop');
            if (!option) return;
            e.stopPropagation();
            applyThinkingEffortSelection(option.dataset.thinkingEffort || '', { persist: true });
        });
        thinkingSlider?.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            thinkingSlider.classList.add('is-dragging');
            thinkingSlider.setPointerCapture?.(e.pointerId);
            pickEffortFromClientX(e.clientX);
        });
        thinkingSlider?.addEventListener('pointermove', (e) => {
            if (!thinkingSlider.classList.contains('is-dragging')) return;
            pickEffortFromClientX(e.clientX);
        });
        const stopSliderDrag = (e) => {
            if (!thinkingSlider?.classList.contains('is-dragging')) return;
            thinkingSlider.classList.remove('is-dragging');
            if (e?.pointerId !== undefined) thinkingSlider.releasePointerCapture?.(e.pointerId);
        };
        thinkingSlider?.addEventListener('pointerup', stopSliderDrag);
        thinkingSlider?.addEventListener('pointercancel', stopSliderDrag);
        thinkingSlider?.addEventListener('keydown', (e) => {
            const current = getSelectedThinkingEffort();
            const curIndex = Math.max(0, THINKING_EFFORT_STOPS.indexOf(current || 'high'));
            let nextIndex = curIndex;
            if (e.key === 'ArrowRight' || e.key === 'ArrowUp') nextIndex = Math.min(THINKING_EFFORT_STOPS.length - 1, curIndex + 1);
            else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') nextIndex = Math.max(0, curIndex - 1);
            else if (e.key === 'Home') nextIndex = 0;
            else if (e.key === 'End') nextIndex = THINKING_EFFORT_STOPS.length - 1;
            else if (e.key === 'Escape') {
                e.preventDefault();
                setThinkingEffortMenuOpen(false);
                trigger?.focus();
                return;
            } else return;
            e.preventDefault();
            const nextVal = THINKING_EFFORT_STOPS[nextIndex];
            applyThinkingEffortSelection(nextVal, { persist: true });
            thinkingSlider.querySelector(`[data-thinking-effort="${nextVal}"]`)?.focus();
        });
        thinkingResetBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (activeThinkingModelId) writeStoredThinkingEffort(activeThinkingModelId, '');
            applyThinkingEffortSelection(getModelDefaultThinkingEffort(activeThinkingModel), { persist: false });
        });
        thinkingModelLink?.addEventListener('click', (e) => {
            e.stopPropagation();
            setThinkingEffortMenuOpen(false);
            setModelDropdownOpen(true);
        });
    }
});

function renderCopyright() {
    document.querySelectorAll('.copyright-text').forEach(el => {
        el.innerText = APP_COPYRIGHT;
    });
}

// --- 全局图片预览 (支持聊天记录中点击放大) ---
function closeImageViewer() {
    document.getElementById('image-viewer-modal').classList.add('hidden');
    document.getElementById('viewer-img').src = '';
}

function setSelectedThinkingEffort(value, { persist = true } = {}) {
    if (!activeThinkingModel) return '';
    const normalized = String(value || '').trim().toLowerCase();
    if (!THINKING_EFFORT_STOPS.includes(normalized)) return '';
    applyThinkingEffortSelection(normalized, { persist });
    return normalized;
}

window.Pivot.exposeModule('chat.thinkingEffort', {
    getSelected: getSelectedThinkingEffort,
    setSelected: setSelectedThinkingEffort,
    getLabel: value => THINKING_EFFORT_LABELS[String(value || '').trim().toLowerCase()] || '',
    syncForModel: syncThinkingEffortForModel
});

window.Pivot.exposeModule('chat.ui', {
    showToast,
    applyUploadRuntimeLimits,
    closeImageViewer,
    compactCurrentSessionContext,
    describeSelectorModel,
    getContextUsageMeta: () => (_lastContextUsageMeta ? { ..._lastContextUsageMeta } : null),
    getUploadRuntimeLimits: () => (_uploadRuntimeLimits ? { ..._uploadRuntimeLimits } : null),
    isSelectableModelForCurrentUser,
    loadSelectableModels,
    refreshModelSelector,
    ensureSelectedModel,
    renderWorkspacePagination,
    selectDropdownModel,
    updateContextUsage
}, {
    applyUploadRuntimeLimits: 'applyUploadRuntimeLimits',
    closeImageViewer: 'closeImageViewer',
    compactCurrentSessionContext: 'compactCurrentSessionContext',
    describeSelectorModel: 'describeSelectorModel',
    isSelectableModelForCurrentUser: 'isSelectableModelForCurrentUser',
    loadSelectableModels: 'loadSelectableModels',
    refreshModelSelector: 'refreshModelSelector',
    renderWorkspacePagination: 'renderWorkspacePagination',
    selectDropdownModel: 'selectDropdownModel',
    updateContextUsage: 'updateContextUsage'
});

// 使用事件委托，监听聊天区域内所有的图片点击（排除自带全屏查看器的 Mermaid/SVG 图形卡片与附件预览卡片）
document.addEventListener('DOMContentLoaded', () => {
    const msgContainer = document.getElementById('message-container');
    if (msgContainer) {
        msgContainer.addEventListener('click', (e) => {
            if (e.target.tagName !== 'IMG') return;
            if (e.target.closest('[data-mermaid-card], [data-attachment-preview]')) return;
            const viewer = document.getElementById('image-viewer-modal');
            const viewerImg = document.getElementById('viewer-img');
            if (!viewer || !viewerImg) return;
            viewerImg.src = e.target.src; // 获取被点击图片的真实地址
            viewer.classList.remove('hidden');
        });
    }
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const viewer = document.getElementById('image-viewer-modal');
        if (viewer && !viewer.classList.contains('hidden')) closeImageViewer();
    });
});
