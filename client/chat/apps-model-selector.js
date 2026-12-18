// 应用中心及工作台内的统一模型选择器。
//
// 每个业务应用维护自己的模型与思考程度选择结果，避免业务任务意外继承聊天会话当前选中的模型。
// 对支持思考调节的模型（supports_reasoning === 1 且未禁用思考控制），直接在模型控件内部右侧集成
// 与对话输入框一致的紧凑思考档位徽章与四档滑块浮层（无 / 低 / 高 / 极高），不额外堆叠第二个下拉框。
(function () {
    const STORAGE_PREFIX = 'pivot_app_model:';
    const THINKING_STORAGE_PREFIX = 'pivot_app_thinking:';
    const THINKING_STOPS = ['off', 'low', 'high', 'xhigh'];
    const THINKING_LABELS = {
        off: '无',
        low: '低',
        high: '高',
        xhigh: '极高'
    };
    const modelCatalog = new Map();
    let sharedPopover = null;
    let activePopoverContext = null;

    function getUserScope() {
        const user = typeof currentUser !== 'undefined' ? currentUser : (window.Pivot.legacy.currentUser || {});
        return String(user.id || user.username || 'anonymous');
    }

    function getStorageKey(appId) {
        return `${STORAGE_PREFIX}${getUserScope()}:${String(appId || '').trim()}`;
    }

    function getThinkingStorageKey(appId, modelId) {
        return `${THINKING_STORAGE_PREFIX}${getUserScope()}:${String(appId || '').trim()}:${String(modelId || '').trim()}`;
    }

    function readSavedModelId(appId) {
        try {
            return String(window.localStorage?.getItem(getStorageKey(appId)) || '').trim();
        } catch (_error) {
            return '';
        }
    }

    function saveModelId(appId, modelId) {
        try {
            window.localStorage?.setItem(getStorageKey(appId), String(modelId || ''));
        } catch (_error) {
            // 隐私模式或受限 WebView 无法存储时，保留当前页面选择即可。
        }
    }

    function normalizeThinkingEffort(value) {
        const raw = String(value || '').trim().toLowerCase();
        return THINKING_STOPS.includes(raw) ? raw : '';
    }

    function readSavedThinkingEffort(appId, modelId) {
        if (!modelId) return '';
        try {
            return normalizeThinkingEffort(window.localStorage?.getItem(getThinkingStorageKey(appId, modelId)));
        } catch (_error) {
            return '';
        }
    }

    function saveThinkingEffort(appId, modelId, effort) {
        if (!modelId) return;
        try {
            const normalized = normalizeThinkingEffort(effort);
            if (normalized) window.localStorage?.setItem(getThinkingStorageKey(appId, modelId), normalized);
            else window.localStorage?.removeItem(getThinkingStorageKey(appId, modelId));
        } catch (_error) {
            // 隐私模式或受限 WebView 无法存储时，保留当前页面选择即可。
        }
    }

    function modelSupportsThinkingAdjustment(model) {
        if (Number(model?.supports_reasoning || 0) !== 1) return false;
        const mode = String(model?.thinking_control_mode || 'auto').trim().toLowerCase();
        return mode !== 'none';
    }

    function defaultThinkingEffortForModel(model) {
        if (!modelSupportsThinkingAdjustment(model)) return '';
        if (Number(model?.chat_thinking_enabled || 0) !== 1) return 'off';
        const configured = String(model?.thinking_effort || '').trim().toLowerCase();
        return ['low', 'high', 'xhigh'].includes(configured) ? configured : 'high';
    }

    function rememberModels(models = []) {
        for (const model of models || []) {
            if (model && model.id !== undefined && model.id !== null) {
                modelCatalog.set(String(model.id), model);
            }
        }
    }

    function findModel(modelId) {
        const key = String(modelId || '').trim();
        if (!key) return null;
        if (modelCatalog.has(key)) return modelCatalog.get(key);
        const cached = window.Pivot?.legacy?._cachedModels || [];
        const found = cached.find(item => String(item?.id) === key) || null;
        if (found) modelCatalog.set(key, found);
        return found;
    }

    function modelLabel(model) {
        const personal = model?.user_id ? '（个人）' : '';
        return `${String(model?.name || model?.model_name || '未命名模型')}${personal}`;
    }

    function createSvgIcon(paths, size = 13) {
        if (typeof document?.createElementNS !== 'function') return null;
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        for (const d of paths) {
            const path = document.createElementNS(svgNS, 'path');
            path.setAttribute('d', d);
            svg.appendChild(path);
        }
        return svg;
    }

    function closeThinkingPopover() {
        if (sharedPopover) sharedPopover.classList.add('hidden');
        if (activePopoverContext?.chip) {
            activePopoverContext.chip.setAttribute('aria-expanded', 'false');
            activePopoverContext.chip.classList.remove('is-open');
        }
        activePopoverContext = null;
    }

    function updatePopoverVisuals(effort, model) {
        if (!sharedPopover) return;
        const displayTier = THINKING_STOPS.includes(effort) ? effort : 'high';
        const tierText = THINKING_LABELS[displayTier] || THINKING_LABELS.high;
        const visualIndex = THINKING_STOPS.indexOf(displayTier);
        const progress = visualIndex / (THINKING_STOPS.length - 1);
        const titleEl = sharedPopover.querySelector('.app-thinking-popover-title');
        const modelEl = sharedPopover.querySelector('.app-thinking-popover-model');
        const slider = sharedPopover.querySelector('.thinking-effort-slider');
        if (titleEl) {
            titleEl.textContent = `思考 · ${tierText}`;
            titleEl.classList.toggle('is-off', displayTier === 'off');
        }
        if (modelEl) modelEl.textContent = model ? modelLabel(model) : '';
        if (slider) {
            slider.style.setProperty('--effort-progress', String(progress));
            slider.classList.toggle('is-off', displayTier === 'off');
        }
        sharedPopover.querySelectorAll('.thinking-effort-stop').forEach(btn => {
            const stopIndex = Number(btn.dataset.effortIndex || 0);
            const selected = btn.dataset.thinkingEffort === displayTier;
            btn.classList.toggle('active', selected);
            btn.classList.toggle('is-filled', displayTier !== 'off' && stopIndex < visualIndex);
            btn.setAttribute('aria-checked', selected ? 'true' : 'false');
        });
        sharedPopover.querySelectorAll('[data-effort-scale]').forEach(el => {
            el.classList.toggle('active', el.dataset.effortScale === displayTier);
        });
    }

    function applyChipDisplay(chip, effort) {
        if (!chip) return;
        const normalized = THINKING_STOPS.includes(effort) ? effort : 'high';
        const tierText = THINKING_LABELS[normalized] || THINKING_LABELS.high;
        chip.dataset.thinkingEffort = normalized;
        chip.classList.toggle('is-off', normalized === 'off');
        const textSpan = chip.querySelector?.('.app-thinking-chip-text');
        if (textSpan) textSpan.textContent = tierText;
        chip.title = `当前思考程度：${tierText}，点击调节`;
        chip.setAttribute('aria-label', `思考程度：${tierText}`);
    }

    function applyEffortSelection(ctx, effort, { persist = true } = {}) {
        if (!ctx?.select) return;
        const normalized = normalizeThinkingEffort(effort) || 'high';
        const modelId = String(ctx.select.value || '').trim();
        const model = findModel(modelId);
        applyChipDisplay(ctx.chip, normalized);
        if (persist && modelId) saveThinkingEffort(ctx.appId, modelId, normalized);
        syncAppThinkingChips(ctx.appId, modelId, normalized, ctx.chip);
        updatePopoverVisuals(normalized, model);
    }

    function ensureSharedPopover() {
        if (sharedPopover?.isConnected) return sharedPopover;
        if (!document?.body || typeof document.createElement !== 'function') return null;
        const pop = document.createElement('div');
        pop.id = 'app-thinking-effort-popover';
        pop.className = 'thinking-effort-menu app-thinking-popover hidden';
        pop.setAttribute('role', 'dialog');
        pop.setAttribute('aria-label', '调节思考程度');

        const head = document.createElement('div');
        head.className = 'thinking-effort-popover-head';
        const titles = document.createElement('div');
        titles.className = 'thinking-effort-popover-titles';
        const title = document.createElement('strong');
        title.className = 'thinking-effort-popover-title app-thinking-popover-title';
        title.textContent = '思考 · 高';
        const modelName = document.createElement('span');
        modelName.className = 'app-thinking-popover-model';
        titles.append(title, modelName);

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'btn-secondary thinking-effort-reset-btn';
        resetBtn.title = '恢复模型默认档位';
        resetBtn.setAttribute('aria-label', '恢复模型默认档位');
        const resetIcon = createSvgIcon(['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'], 14);
        if (resetIcon) resetBtn.appendChild(resetIcon);
        resetBtn.addEventListener('click', event => {
            event.stopPropagation();
            if (!activePopoverContext) return;
            const modelId = String(activePopoverContext.select.value || '').trim();
            const model = findModel(modelId);
            if (modelId) saveThinkingEffort(activePopoverContext.appId, modelId, '');
            applyEffortSelection(activePopoverContext, defaultThinkingEffortForModel(model) || 'high', { persist: false });
        });
        head.append(titles, resetBtn);

        const slider = document.createElement('div');
        slider.className = 'thinking-effort-slider';
        slider.setAttribute('role', 'radiogroup');
        slider.setAttribute('aria-label', '思考程度滑块');

        const track = document.createElement('div');
        track.className = 'thinking-effort-track';
        track.setAttribute('aria-hidden', 'true');
        const fill = document.createElement('div');
        fill.className = 'thinking-effort-fill';
        track.appendChild(fill);

        const stopsWrap = document.createElement('div');
        stopsWrap.className = 'thinking-effort-stops';
        THINKING_STOPS.forEach((stop, index) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-secondary thinking-effort-option thinking-effort-stop';
            btn.setAttribute('role', 'radio');
            btn.setAttribute('aria-checked', 'false');
            btn.dataset.thinkingEffort = stop;
            btn.dataset.effortIndex = String(index);
            const fullTitle = stop === 'off' ? '无思考' : `${THINKING_LABELS[stop]}档思考`;
            btn.title = fullTitle;
            btn.setAttribute('aria-label', fullTitle);
            const dot = document.createElement('span');
            dot.className = 'thinking-effort-dot';
            dot.setAttribute('aria-hidden', 'true');
            btn.appendChild(dot);
            btn.addEventListener('click', event => {
                event.stopPropagation();
                if (activePopoverContext) applyEffortSelection(activePopoverContext, stop, { persist: true });
            });
            stopsWrap.appendChild(btn);
        });

        const thumb = document.createElement('span');
        thumb.className = 'thinking-effort-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        slider.append(track, stopsWrap, thumb);

        const pickFromX = clientX => {
            if (!activePopoverContext) return;
            const rect = slider.getBoundingClientRect();
            const usable = Math.max(1, rect.width - 28);
            const ratio = Math.max(0, Math.min(1, (clientX - rect.left - 14) / usable));
            const index = Math.round(ratio * (THINKING_STOPS.length - 1));
            applyEffortSelection(activePopoverContext, THINKING_STOPS[index], { persist: true });
        };
        slider.addEventListener('pointerdown', event => {
            if (event.button !== 0) return;
            event.stopPropagation();
            slider.classList.add('is-dragging');
            slider.setPointerCapture?.(event.pointerId);
            pickFromX(event.clientX);
        });
        slider.addEventListener('pointermove', event => {
            if (!slider.classList.contains('is-dragging')) return;
            pickFromX(event.clientX);
        });
        const stopDrag = event => {
            if (!slider.classList.contains('is-dragging')) return;
            slider.classList.remove('is-dragging');
            if (event?.pointerId !== undefined) slider.releasePointerCapture?.(event.pointerId);
        };
        slider.addEventListener('pointerup', stopDrag);
        slider.addEventListener('pointercancel', stopDrag);
        slider.addEventListener('keydown', event => {
            if (!activePopoverContext) return;
            const cur = activePopoverContext.chip?.dataset?.thinkingEffort || 'high';
            const idx = Math.max(0, THINKING_STOPS.indexOf(cur));
            let nextIdx = idx;
            if (event.key === 'ArrowRight' || event.key === 'ArrowUp') nextIdx = Math.min(THINKING_STOPS.length - 1, idx + 1);
            else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') nextIdx = Math.max(0, idx - 1);
            else if (event.key === 'Home') nextIdx = 0;
            else if (event.key === 'End') nextIdx = THINKING_STOPS.length - 1;
            else if (event.key === 'Escape') {
                event.preventDefault();
                const chip = activePopoverContext.chip;
                closeThinkingPopover();
                chip?.focus?.();
                return;
            } else return;
            event.preventDefault();
            const nextVal = THINKING_STOPS[nextIdx];
            applyEffortSelection(activePopoverContext, nextVal, { persist: true });
            slider.querySelector(`[data-thinking-effort="${nextVal}"]`)?.focus();
        });

        const scale = document.createElement('div');
        scale.className = 'thinking-effort-scale';
        scale.setAttribute('aria-hidden', 'true');
        THINKING_STOPS.forEach(stop => {
            const span = document.createElement('span');
            span.dataset.effortScale = stop;
            span.textContent = THINKING_LABELS[stop];
            scale.appendChild(span);
        });

        pop.append(head, slider, scale);
        document.body.appendChild(pop);
        sharedPopover = pop;

        document.addEventListener('click', event => {
            if (!activePopoverContext) return;
            if (pop.contains(event.target) || activePopoverContext.chip?.contains?.(event.target)) return;
            closeThinkingPopover();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && activePopoverContext) closeThinkingPopover();
        });
        window.addEventListener('resize', closeThinkingPopover);
        return pop;
    }

    function openThinkingPopover(ctx) {
        const pop = ensureSharedPopover();
        if (!pop || !ctx?.chip) return;
        if (activePopoverContext?.chip === ctx.chip && !pop.classList.contains('hidden')) {
            closeThinkingPopover();
            return;
        }
        closeThinkingPopover();
        activePopoverContext = ctx;
        const model = findModel(ctx.select.value);
        const effort = ctx.chip.dataset.thinkingEffort || defaultThinkingEffortForModel(model) || 'high';
        updatePopoverVisuals(effort, model);
        pop.classList.remove('hidden');
        ctx.chip.setAttribute('aria-expanded', 'true');
        ctx.chip.classList.add('is-open');

        if (typeof ctx.chip.getBoundingClientRect === 'function') {
            const rect = ctx.chip.getBoundingClientRect();
            const popW = pop.offsetWidth || 228;
            const popH = pop.offsetHeight || 112;
            const margin = 10;
            let left = rect.right - popW;
            if (left < margin) left = Math.max(margin, rect.left);
            if (left + popW > window.innerWidth - margin) left = Math.max(margin, window.innerWidth - margin - popW);
            let top = rect.bottom + 6;
            if (top + popH > window.innerHeight - margin && rect.top - popH - 6 >= margin) {
                top = rect.top - popH - 6;
            }
            pop.style.left = `${Math.round(left)}px`;
            pop.style.top = `${Math.round(top)}px`;
        }
    }

    function findThinkingChip(select) {
        if (!select) return null;
        if (select._pivotThinkingChip?.isConnected) return select._pivotThinkingChip;
        return null;
    }

    function ensureThinkingChip(appId, select, { anchor = null } = {}) {
        if (!select || !select.parentNode) return null;
        let chip = findThinkingChip(select);
        if (!chip) {
            chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'app-thinking-chip hidden';
            chip.setAttribute('aria-haspopup', 'dialog');
            chip.setAttribute('aria-expanded', 'false');
            const bulb = createSvgIcon(['M9 18h6', 'M10 22h4', 'M15 14c.2-1 .7-1.7 1.5-2.5A5 5 0 1 0 7.5 11.5C8.3 12.3 8.8 13 9 14'], 12);
            const textSpan = document.createElement('span');
            textSpan.className = 'app-thinking-chip-text';
            textSpan.textContent = '高';
            if (bulb) chip.appendChild(bulb);
            chip.appendChild(textSpan);

            if (anchor && anchor.parentNode) {
                anchor.classList?.add('has-thinking-slot');
                anchor.appendChild(chip);
                select._pivotThinkingHost = anchor;
            } else if (typeof select.parentNode.insertBefore === 'function') {
                const combo = document.createElement('div');
                combo.className = 'app-model-combo';
                select.parentNode.insertBefore(combo, select);
                combo.appendChild(select);
                combo.appendChild(chip);
                select.classList?.add('app-model-combo-select');
                select._pivotThinkingHost = combo;
            } else {
                return null;
            }
            select._pivotThinkingChip = chip;
        }
        chip.dataset.pivotAppThinking = String(appId || '');
        if (select.id) chip.dataset.forModelSelect = select.id;
        if (chip.dataset.thinkingBound !== 'true') {
            chip.dataset.thinkingBound = 'true';
            chip.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                if (chip.disabled) return;
                openThinkingPopover({ appId: chip.dataset.pivotAppThinking || appId, select, chip });
            });
        }
        return chip;
    }

    function syncAppThinkingChips(appId, modelId, effort, source) {
        const chips = document.querySelectorAll?.(`[data-pivot-app-thinking="${String(appId || '')}"]`) || [];
        chips.forEach(chip => {
            if (chip === source) return;
            const owner = chip.dataset.forModelSelect ? document.getElementById(chip.dataset.forModelSelect) : null;
            if (owner && String(owner.value || '').trim() !== String(modelId || '').trim()) return;
            if (THINKING_STOPS.includes(effort)) applyChipDisplay(chip, effort);
        });
    }

    function syncThinkingForSelect(appId, select, models = null, options = {}) {
        if (!select) return '';
        if (Array.isArray(models)) rememberModels(models);
        const chip = ensureThinkingChip(appId, select, options);
        if (!chip) return '';
        const host = select._pivotThinkingHost;
        const modelId = String(select.value || '').trim();
        const model = findModel(modelId);
        if (!modelSupportsThinkingAdjustment(model)) {
            chip.classList.add('hidden');
            chip.disabled = true;
            host?.classList?.remove('has-thinking');
            if (activePopoverContext?.chip === chip) closeThinkingPopover();
            return '';
        }
        const saved = readSavedThinkingEffort(appId, modelId);
        const effort = saved || defaultThinkingEffortForModel(model) || 'high';
        applyChipDisplay(chip, effort);
        chip.disabled = Boolean(select.disabled);
        chip.classList.remove('hidden');
        host?.classList?.add('has-thinking');
        if (activePopoverContext?.chip === chip) updatePopoverVisuals(effort, model);
        return effort;
    }

    function setSelectorMessage(select, message) {
        if (!select) return;
        select.replaceChildren();
        const option = document.createElement('option');
        option.value = '';
        option.textContent = message;
        select.appendChild(option);
        select.value = '';
        select.disabled = true;
        const chip = findThinkingChip(select);
        if (chip) {
            chip.classList.add('hidden');
            chip.disabled = true;
            select._pivotThinkingHost?.classList?.remove('has-thinking');
        }
    }

    function syncAppModelSelectors(appId, modelId, source) {
        const selectors = document.querySelectorAll?.(`[data-pivot-app-model="${String(appId || '')}"]`) || [];
        selectors.forEach(select => {
            if (select === source) return;
            const hasModel = Array.from(select.options || []).some(option => String(option.value) === String(modelId));
            if (!hasModel) return;
            select.value = String(modelId);
            select.title = select.selectedOptions[0]?.title || select.selectedOptions[0]?.textContent || '';
            syncThinkingForSelect(appId, select);
        });
    }

    function getSelectedModel(appId, selectorId) {
        const select = typeof selectorId === 'string' ? document.getElementById(selectorId) : selectorId;
        return String(readSavedModelId(appId) || select?.value || '').trim();
    }

    function getSelectedThinkingEffort(appId, selectorId) {
        const select = typeof selectorId === 'string' ? document.getElementById(selectorId) : selectorId;
        const modelId = String(select?.value || readSavedModelId(appId) || '').trim();
        if (!modelId) return '';
        const model = findModel(modelId);
        if (model && !modelSupportsThinkingAdjustment(model)) return '';
        const chip = findThinkingChip(select);
        if (chip && !chip.classList.contains('hidden')) {
            return normalizeThinkingEffort(chip.dataset.thinkingEffort);
        }
        const saved = readSavedThinkingEffort(appId, modelId);
        if (saved) return saved;
        return model ? defaultThinkingEffortForModel(model) : '';
    }

    function attachThinkingControl(appId, selectorId, models = null, options = {}) {
        const select = typeof selectorId === 'string' ? document.getElementById(selectorId) : selectorId;
        if (!select) return '';
        if (Array.isArray(models)) rememberModels(models);
        if (select.dataset.appThinkingObserverBound !== 'true') {
            select.dataset.appThinkingObserverBound = 'true';
            select.addEventListener('change', () => {
                syncThinkingForSelect(appId, select, null, options);
            });
        }
        return syncThinkingForSelect(appId, select, null, options);
    }

    async function refresh(appId, selectorId, { isCurrent = () => true } = {}) {
        const select = typeof selectorId === 'string' ? document.getElementById(selectorId) : selectorId;
        if (!select) return '';

        if (typeof window.Pivot.legacy.loadSelectableModels !== 'function') {
            setSelectorMessage(select, '模型列表未就绪');
            return '';
        }

        const currentId = String(select.value || '').trim();
        select.disabled = true;
        try {
            const { models = [], defaultModelId } = await window.Pivot.legacy.loadSelectableModels();
            if (!isCurrent()) return '';
            if (!models.length) {
                setSelectorMessage(select, '暂无可用模型');
                return '';
            }
            rememberModels(models);

            select.replaceChildren();
            models.forEach(model => {
                const option = document.createElement('option');
                option.value = String(model.id);
                option.textContent = modelLabel(model);
                option.title = typeof window.Pivot.legacy.describeSelectorModel === 'function'
                    ? window.Pivot.legacy.describeSelectorModel(model, false)
                    : option.textContent;
                select.appendChild(option);
            });

            const availableIds = new Set(models.map(model => String(model.id)));
            const savedId = readSavedModelId(appId);
            const preferredId = [currentId, savedId, String(defaultModelId || '')]
                .find(id => id && availableIds.has(id));
            const selectedId = preferredId || String(models[0].id);
            select.value = selectedId;
            select.disabled = false;
            select.title = select.selectedOptions[0]?.title || select.selectedOptions[0]?.textContent || '';
            saveModelId(appId, selectedId);
            syncThinkingForSelect(appId, select, models);
            syncAppModelSelectors(appId, selectedId, select);

            if (select.dataset.appModelSelectorBound !== 'true') {
                select.dataset.appModelSelectorBound = 'true';
                select.addEventListener('change', () => {
                    saveModelId(appId, select.value);
                    select.title = select.selectedOptions[0]?.title || select.selectedOptions[0]?.textContent || '';
                    syncThinkingForSelect(appId, select);
                    syncAppModelSelectors(appId, select.value, select);
                });
            }
            return selectedId;
        } catch (error) {
            if (!isCurrent()) return '';
            console.error('加载应用模型列表失败:', error);
            setSelectorMessage(select, '模型列表加载失败');
            return '';
        }
    }

    const api = { refresh, getSelectedModel, getSelectedThinkingEffort, attachThinkingControl };
    window.Pivot.legacy.PivotAppModels = api;
    window.Pivot?.exposeModule?.('apps.modelSelector', api);
})();
