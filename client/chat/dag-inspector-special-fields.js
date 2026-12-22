/* DAG 检查器专用字段：受控资源选择器、变量标签转换与快捷字段定义。 */

function renderDagInspectorChannelBindingField({ fieldName = 'bindingId', label = '渠道绑定', value = '', bindings = [], escapeAttr, escapeHtml } = {}) {
    const safeAttr = typeof escapeAttr === 'function' ? escapeAttr : text => String(text || '');
    const safeHtml = typeof escapeHtml === 'function' ? escapeHtml : text => String(text || '');
    const platforms = { wecom: '企业微信', feishu: '飞书', dingtalk: '钉钉' };
    const active = (Array.isArray(bindings) ? bindings : []).filter(binding => {
        const platform = String(binding?.config?.platform || '').trim().toLowerCase();
        return binding?.status === 'active' && Object.hasOwn(platforms, platform);
    });
    const current = String(value || '').trim();
    const currentKnown = active.some(binding => String(binding.id) === current);
    const options = [
        `<option value="">${active.length ? '请选择受控渠道绑定' : '暂无可用渠道绑定'}</option>`,
        current && !currentKnown ? `<option value="${safeAttr(current)}">${safeHtml(`当前绑定（不可用）：${current}`)}</option>` : '',
        ...active.map(binding => {
            const platform = String(binding?.config?.platform || '').trim().toLowerCase();
            const text = `${platforms[platform]} · ${binding.channelKey || binding.id}`;
            return `<option value="${safeAttr(binding.id)}" ${String(binding.id) === current ? 'selected' : ''}>${safeHtml(text)}</option>`;
        })
    ].join('');
    return `<label class="pivot-dag-inline-field pivot-dag-inline-channel-binding"><span>${safeHtml(label)}</span><select class="form-input" data-pivot-dag-input-field="${safeAttr(fieldName)}" ${active.length || current ? '' : 'disabled aria-disabled="true"'}>${options}</select><small>平台由所选绑定自动确定；可在通知设置中新增或启用渠道。</small></label>`;
}

function renderDagInspectorModelOptions(tool, input) {
    const models = workflowModelOptions();
    const configured = String(input.model || input.modelId || input.model_id || '').trim();
    const selected = models.find(model => [String(model.id), model.model_name].includes(configured));
    const selectedId = String(selected?.id || configured);
    const definition = window.Pivot?.moduleApi?.('agent.dagDefinition');
    const required = definition?.workflowModelCapabilities(tool, input);
    const placeholder = configured && !selected
        ? `<option value="${dagEscapeAttr(configured)}" selected>${dagEscapeHtml(`当前配置（不可用）：${configured}`)}</option>`
        : '<option value="">请选择节点模型</option>';
    return placeholder + models.map(model => {
        const evidence = definition?.modelEvidenceLabel(model.modelEvidence, required);
        const label = [model.name || model.model_name || model.id, evidence].filter(Boolean).join(' · ');
        return `<option value="${dagEscapeAttr(model.id)}" ${String(model.id) === selectedId ? 'selected' : ''}>${dagEscapeHtml(label)}</option>`;
    }).join('');
}

const DAG_INSPECTOR_QUICK_FIELD_GROUPS = {
    'workflow.input': ['name', 'label', 'defaultValue'],
    'agent.llm': ['model', 'prompt'],
    'agent.content_review': ['model'],
    'agent.delegate': ['model'],
    'agent.http': ['method', 'url'],
    'workflow.condition': ['value', 'operator', 'compareTo'],
    'agent.merge': ['fields'],
    'workflow.template': ['template', 'trim', 'missingVariable'],
    'workflow.notify': ['bindingId', 'subject', 'body', 'format']
};

const DAG_INSPECTOR_QUICK_FIELD_LABELS = {
    name: '参数名', label: '展示名称', defaultValue: '默认值', model: '模型', prompt: '提示词',
    method: '请求方法', url: '请求地址', value: '判断值', operator: '判断方式', compareTo: '比较目标',
    fields: '字段映射', template: '模板内容', trim: '清除首尾空白', missingVariable: '缺失变量', bindingId: '渠道绑定', platform: '通知平台', subject: '通知标题', body: '通知正文', format: '消息格式'
};

function dagInspectorExprToTag(str, nodes = []) {
    if (!str || typeof str !== 'string') return str;
    return str.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, expr) => {
        const trimmed = expr.trim();
        if (/^(?:inputs|input)\.([A-Za-z0-9_-]+)$/.test(trimmed)) {
            const name = RegExp.$1;
            const inputNode = nodes.find(n => n.tool === 'workflow.input' && (n.input?.name === name || n.id === name));
            const label = inputNode?.input?.label || inputNode?.title || inputNode?.input?.name || name;
            return `⟦${label}⟧`;
        }
        if (/^(?:nodes|node)\.([A-Za-z0-9_-]+)\.output(?:\.([A-Za-z0-9_-]+))?$/.test(trimmed)) {
            const nodeId = RegExp.$1;
            const field = RegExp.$2;
            const sourceNode = nodes.find(n => n.id === nodeId);
            const nodeLabel = sourceNode?.title || nodeId;
            if (!field) return `⟦${nodeLabel} → 输出⟧`;
            let fieldLabel = field;
            if (field === 'text') fieldLabel = '文本结果';
            else if (field === 'rows') fieldLabel = '业务记录';
            else if (field === 'count') fieldLabel = '数量';
            else if (sourceNode?.outputSchema?.properties?.[field]?.title) fieldLabel = sourceNode.outputSchema.properties[field].title;
            return `⟦${nodeLabel} → ${fieldLabel}⟧`;
        }
        if (/^(?:nodes|node)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.test(trimmed)) {
            const nodeId = RegExp.$1;
            const field = RegExp.$2;
            const sourceNode = nodes.find(n => n.id === nodeId);
            const nodeLabel = sourceNode?.title || nodeId;
            return `⟦${nodeLabel} → ${field}⟧`;
        }
        return match;
    });
}

function dagInspectorTagToExpr(str, nodes = []) {
    if (!str || typeof str !== 'string') return str;
    return str.replace(/⟦\s*([^⟧]+?)\s*⟧/g, (match, token) => {
        const trimmed = token.trim();
        if (trimmed.includes('→')) {
            const [nodePart, fieldPart] = trimmed.split(/\s*→\s*/);
            const sourceNode = nodes.find(n => n.title === nodePart || n.id === nodePart);
            const nodeId = sourceNode?.id || nodePart;
            if (fieldPart === '输出') return `{{nodes.${nodeId}.output}}`;
            let field = fieldPart;
            if (fieldPart === '文本结果') field = 'text';
            else if (fieldPart === '业务记录') field = 'rows';
            else if (fieldPart === '数量') field = 'count';
            else if (sourceNode?.outputSchema?.properties) {
                const found = Object.entries(sourceNode.outputSchema.properties).find(([, v]) => v?.title === fieldPart);
                if (found) field = found[0];
            }
            return `{{nodes.${nodeId}.output.${field}}}`;
        }
        const inputNode = nodes.find(n => n.tool === 'workflow.input' && (n.input?.label === trimmed || n.title === trimmed || n.input?.name === trimmed || n.id === trimmed));
        if (inputNode) return `{{inputs.${inputNode.input?.name || inputNode.id}}}`;
        const otherNode = nodes.find(n => n.title === trimmed || n.id === trimmed);
        if (otherNode) return `{{nodes.${otherNode.id}.output.text}}`;
        return `{{inputs.${trimmed}}}`;
    });
}

function bindDagInspectorVariablePickerTriggers({ inspector, node, ctx, currentTools, showVariablePicker, cssEscape }) {
    if (!inspector || typeof showVariablePicker !== 'function') return;
    const safeEscape = typeof cssEscape === 'function' ? cssEscape : val => String(val || '');
    const triggerPicker = (button, field, isTagField = false) => {
        const targetInput = inspector.querySelector(`[data-pivot-dag-input-field="${safeEscape(field)}"]`);
        if (!targetInput) return;
        if (isTagField) {
            showVariablePicker({
                anchorEl: button,
                targetInput,
                nodeId: node.id,
                nodes: ctx.spec?.nodes || [],
                tools: typeof currentTools === 'function' ? currentTools() : [],
                expectedType: 'text',
                onSelect: expr => {
                    const tag = dagInspectorExprToTag(expr, ctx.spec?.nodes || []);
                    const pickerModule = window.Pivot?.moduleApi?.('agent.dagVariablePicker');
                    if (pickerModule?.insertTextIntoInput) {
                        pickerModule.insertTextIntoInput(targetInput, tag);
                    } else {
                        targetInput.value = (targetInput.value || '') + tag;
                        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
                    }
                }
            });
        } else {
            showVariablePicker({
                anchorEl: button,
                targetInput,
                nodeId: node.id,
                nodes: ctx.spec?.nodes || [],
                tools: typeof currentTools === 'function' ? currentTools() : []
            });
        }
    };
    inspector.querySelectorAll('[data-pivot-dag-source-pick]').forEach(button => {
        button.addEventListener('click', event => {
            triggerPicker(event.currentTarget, event.currentTarget.dataset.pivotDagSourcePick, true);
        });
    });
    inspector.querySelectorAll('[data-pivot-dag-inline-pick-var]').forEach(button => {
        button.addEventListener('click', event => {
            const field = event.currentTarget.dataset.pivotDagInlinePickVar;
            triggerPicker(event.currentTarget, field, field === 'prompt' || field === 'template');
        });
    });
}

const dagInputNodeReferences = (value, refs = new Set()) => {
    if (typeof value === 'string') {
        const pattern = /\{\{\s*(?:nodes|node)\.([A-Za-z0-9_-]+)\./g;
        let match;
        while ((match = pattern.exec(value)) !== null) refs.add(match[1]);
    } else if (Array.isArray(value)) value.forEach(item => dagInputNodeReferences(item, refs));
    else if (value && typeof value === 'object') Object.values(value).forEach(item => dagInputNodeReferences(item, refs));
    return refs;
};

function bindDagWizardModelEvidence(modelSelect, node, initialInput, fieldsByName) {
    const definition = window.Pivot?.moduleApi?.('agent.dagDefinition');
    const baseLabels = new WeakMap();
    const stops = ['off', 'low', 'high', 'xhigh'];
    const labels = { off: '无', low: '低', high: '高', xhigh: '极高' };
    let combo = modelSelect?.parentElement?.classList?.contains('app-model-combo') ? modelSelect.parentElement : null;
    if (modelSelect && !combo && modelSelect.parentElement) {
        combo = document.createElement('div');
        combo.className = 'app-model-combo';
        modelSelect.parentElement.insertBefore(combo, modelSelect);
        combo.appendChild(modelSelect);
        modelSelect.classList.add('app-model-combo-select');
    }
    const resolveSelectedModel = () => {
        const models = workflowModelOptions();
        const configured = String(modelSelect?.value || initialInput.model || initialInput.modelId || initialInput.model_id || '').trim();
        return models.find(model => [String(model.id), model.model_name].includes(configured)) || null;
    };
    const modelSupportsThinking = model => Number(model?.supports_reasoning || 0) === 1
        && String(model?.thinking_control_mode || 'auto').trim().toLowerCase() !== 'none';
    const defaultEffortFor = model => {
        if (!modelSupportsThinking(model)) return '';
        if (Number(model?.chat_thinking_enabled || 0) !== 1) return 'off';
        const configured = String(model?.thinking_effort || '').trim().toLowerCase();
        return ['low', 'high', 'xhigh'].includes(configured) ? configured : 'high';
    };
    const initialRaw = String(initialInput.thinkingEffort || initialInput.thinking_effort || '').trim().toLowerCase();
    if (modelSelect?.dataset) modelSelect.dataset.wizardThinkingEffort = stops.includes(initialRaw) ? initialRaw : '';
    let thinkingWrap = combo?.querySelector('[data-pivot-dag-wizard-thinking-wrap]') || null;
    const syncThinking = () => {
        if (!combo || !modelSelect) return;
        const model = resolveSelectedModel();
        const supported = modelSupportsThinking(model);
        combo.classList.toggle('has-thinking', supported);
        if (!supported) {
            thinkingWrap?.remove();
            thinkingWrap = null;
            if (modelSelect.dataset) modelSelect.dataset.wizardThinkingEffort = '';
            return;
        }
        const defaultEffort = defaultEffortFor(model);
        const currentRaw = String(modelSelect.dataset?.wizardThinkingEffort || '').trim().toLowerCase();
        const activeEffort = stops.includes(currentRaw) ? currentRaw : defaultEffort;
        const activeIndex = Math.max(0, stops.indexOf(activeEffort));
        const activeLabel = labels[activeEffort] || '高';
        const modelTitle = String(model?.name || model?.model_name || model?.id || '');
        if (!thinkingWrap) {
            thinkingWrap = document.createElement('div');
            thinkingWrap.className = 'thinking-chip-wrap';
            thinkingWrap.dataset.pivotDagWizardThinkingWrap = '1';
            const markup = `
                <button type="button" class="btn-secondary app-thinking-chip" data-wizard-thinking-chip aria-haspopup="dialog" aria-expanded="false" aria-label="思考程度：${activeLabel}" title="点击调节思考程度">
                    <svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6M10 22h4M15 14c.2-1 .7-1.7 1.5-2.5A5 5 0 1 0 7.5 11.5C8.3 12.3 8.8 13 9 14"/></svg>
                    <span data-wizard-thinking-text>${activeLabel}</span>
                </button>
                <div class="thinking-popover" data-wizard-thinking-popover role="dialog" aria-label="调节思考程度" hidden>
                    <div class="thinking-popover-head">
                        <div class="thinking-popover-titles">
                            <strong data-wizard-thinking-title>思考 · ${activeLabel}</strong>
                            <span class="thinking-popover-model" data-wizard-thinking-model></span>
                        </div>
                        <button type="button" class="btn-secondary thinking-reset-icon" data-wizard-thinking-reset title="恢复模型默认档位" aria-label="恢复模型默认档位">
                            <svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
                        </button>
                    </div>
                    <div class="thinking-slider" data-wizard-thinking-slider data-effort-index="${activeIndex}" role="radiogroup" aria-label="思考程度滑块">
                        <div class="thinking-track" aria-hidden="true"><div class="thinking-fill"></div></div>
                        <div class="thinking-stops">
                            ${stops.map((stop, idx) => `<button type="button" class="btn-secondary thinking-stop" role="radio" data-wizard-thinking-stop="${stop}" data-effort-index="${idx}" aria-label="${labels[stop]}档思考"><span class="thinking-dot" aria-hidden="true"></span></button>`).join('')}
                        </div>
                        <span class="thinking-thumb" aria-hidden="true"></span>
                    </div>
                    <div class="thinking-scale" aria-hidden="true">
                        ${stops.map(stop => `<span data-effort-scale="${stop}">${labels[stop]}</span>`).join('')}
                    </div>
                </div>
            `;
            const safeHtml = window.Pivot?.safeHtml || window.Pivot?.legacy?.PivotSafeHtml || (typeof PivotSafeHtml !== 'undefined' ? PivotSafeHtml : null);
            safeHtml?.setHtml?.(thinkingWrap, markup);
            combo.appendChild(thinkingWrap);
            const chip = thinkingWrap.querySelector('[data-wizard-thinking-chip]');
            const popover = thinkingWrap.querySelector('[data-wizard-thinking-popover]');
            const setOpen = open => {
                if (popover) popover.hidden = !open;
                if (chip) chip.setAttribute('aria-expanded', String(Boolean(open)));
            };
            chip?.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                if (popover) setOpen(popover.hidden);
            });
            thinkingWrap.querySelectorAll('[data-wizard-thinking-stop]').forEach(btn => {
                btn.addEventListener('click', event => {
                    event.preventDefault();
                    event.stopPropagation();
                    modelSelect.dataset.wizardThinkingEffort = btn.dataset.wizardThinkingStop;
                    syncThinking();
                });
            });
            thinkingWrap.querySelector('[data-wizard-thinking-reset]')?.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                modelSelect.dataset.wizardThinkingEffort = '';
                syncThinking();
            });
            popover?.addEventListener('click', event => event.stopPropagation());
            document.addEventListener('click', event => {
                if (thinkingWrap && !thinkingWrap.contains(event.target)) setOpen(false);
            });
        }
        const chip = thinkingWrap.querySelector('[data-wizard-thinking-chip]');
        chip?.classList.toggle('is-off', activeEffort === 'off');
        chip?.setAttribute('aria-label', `思考程度：${activeLabel}`);
        const textEl = thinkingWrap.querySelector('[data-wizard-thinking-text]');
        if (textEl) textEl.textContent = activeLabel;
        const titleEl = thinkingWrap.querySelector('[data-wizard-thinking-title]');
        if (titleEl) {
            titleEl.textContent = `思考 · ${activeLabel}`;
            titleEl.classList.toggle('is-off', activeEffort === 'off');
        }
        const modelEl = thinkingWrap.querySelector('[data-wizard-thinking-model]');
        if (modelEl) modelEl.textContent = modelTitle;
        const slider = thinkingWrap.querySelector('[data-wizard-thinking-slider]');
        if (slider) {
            slider.dataset.effortIndex = String(activeIndex);
            slider.classList.toggle('is-off', activeEffort === 'off');
        }
        thinkingWrap.querySelectorAll('[data-wizard-thinking-stop]').forEach(btn => {
            const active = btn.dataset.wizardThinkingStop === activeEffort;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-checked', String(active));
        });
        thinkingWrap.querySelectorAll('[data-effort-scale]').forEach(el => {
            el.classList.toggle('is-active', el.dataset.effortScale === activeEffort);
        });
    };
    const syncModelEvidence = () => {
        if (!modelSelect || !definition) return;
        const required = definition.workflowModelCapabilities(node.tool, {
            responseFormat: fieldsByName.get('responseFormat')?.value ?? initialInput.responseFormat ?? initialInput.response_format,
            outputSchema: fieldsByName.get('outputSchema')?.value ?? initialInput.outputSchema ?? initialInput.output_schema
        });
        const models = new Map(workflowModelOptions().map(model => [String(model.id), model]));
        for (const option of modelSelect.options) {
            const model = models.get(option.value);
            if (!model) continue;
            if (!baseLabels.has(option)) baseLabels.set(option, option.textContent);
            const evidence = definition.modelEvidenceLabel(model.modelEvidence, required);
            option.textContent = [baseLabels.get(option), evidence].filter(Boolean).join(' · ');
        }
        syncThinking();
    };
    modelSelect?.addEventListener?.('change', () => {
        if (modelSelect.dataset) modelSelect.dataset.wizardThinkingEffort = '';
        syncThinking();
    });
    for (const field of ['responseFormat', 'outputSchema']) {
        const control = fieldsByName.get(field);
        control?.addEventListener('input', syncModelEvidence);
        control?.addEventListener('change', syncModelEvidence);
    }
    return syncModelEvidence;
}

function renderDagInspectorModelField(toolName, input, label, escape) {
    const models = typeof workflowModelOptions === 'function' ? workflowModelOptions() : [];
    const configured = String(input.model || input.modelId || input.model_id || '').trim();
    const selectedModel = models.find(item => [String(item.id), item.model_name].includes(configured));
    const supportsThinking = Number(selectedModel?.supports_reasoning || 0) === 1
        && String(selectedModel?.thinking_control_mode || 'auto').trim().toLowerCase() !== 'none';
    const thinkingStops = ['off', 'low', 'high', 'xhigh'];
    const thinkingLabels = { off: '无', low: '低', high: '高', xhigh: '极高' };
    const modelDefault = !supportsThinking ? ''
        : (Number(selectedModel?.chat_thinking_enabled || 0) !== 1 ? 'off'
            : (['low', 'high', 'xhigh'].includes(String(selectedModel?.thinking_effort || '').toLowerCase())
                ? String(selectedModel.thinking_effort).toLowerCase() : 'high'));
    const rawEffort = String(input.thinkingEffort || input.thinking_effort || '').trim().toLowerCase();
    const activeEffort = thinkingStops.includes(rawEffort) ? rawEffort : modelDefault;
    const activeIndex = Math.max(0, thinkingStops.indexOf(activeEffort));
    const activeLabel = thinkingLabels[activeEffort] || '高';
    const modelTitle = escape(selectedModel?.name || selectedModel?.model_name || configured || '未选择模型');
    const thinkingHtml = supportsThinking ? `<div class="thinking-chip-wrap" data-pivot-dag-thinking-wrap>
        <button type="button" class="btn-secondary app-thinking-chip${activeEffort === 'off' ? ' is-off' : ''}" data-pivot-dag-thinking-chip aria-haspopup="dialog" aria-expanded="false" aria-label="思考程度：${activeLabel}" title="当前思考程度：${activeLabel}，点击调节">
            <svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6M10 22h4M15 14c.2-1 .7-1.7 1.5-2.5A5 5 0 1 0 7.5 11.5C8.3 12.3 8.8 13 9 14"/></svg>
            <span data-pivot-dag-thinking-text>${activeLabel}</span>
        </button>
        <div class="thinking-popover" data-pivot-dag-thinking-popover role="dialog" aria-label="调节思考程度" hidden>
            <div class="thinking-popover-head">
                <div class="thinking-popover-titles">
                    <strong data-pivot-dag-thinking-title class="${activeEffort === 'off' ? 'is-off' : ''}">思考 · ${activeLabel}</strong>
                    <span class="thinking-popover-model">${modelTitle}</span>
                </div>
                <button type="button" class="btn-secondary thinking-reset-icon" data-pivot-dag-thinking-reset data-default-effort="${modelDefault}" title="恢复模型默认档位" aria-label="恢复模型默认档位">
                    <svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
                </button>
            </div>
            <div class="thinking-slider${activeEffort === 'off' ? ' is-off' : ''}" data-pivot-dag-thinking-slider data-effort-index="${activeIndex}" role="radiogroup" aria-label="思考程度滑块">
                <div class="thinking-track" aria-hidden="true"><div class="thinking-fill"></div></div>
                <div class="thinking-stops">
                    ${thinkingStops.map((stop, idx) => `<button type="button" class="btn-secondary thinking-stop${stop === activeEffort ? ' is-active' : ''}" role="radio" aria-checked="${stop === activeEffort}" data-pivot-dag-thinking-stop="${stop}" data-effort-index="${idx}" aria-label="${thinkingLabels[stop]}档思考"><span class="thinking-dot" aria-hidden="true"></span></button>`).join('')}
                </div>
                <span class="thinking-thumb" aria-hidden="true"></span>
            </div>
            <div class="thinking-scale" aria-hidden="true">
                ${thinkingStops.map(stop => `<span data-effort-scale="${stop}" class="${stop === activeEffort ? 'is-active' : ''}">${thinkingLabels[stop]}</span>`).join('')}
            </div>
        </div>
    </div>` : '';
    return `<label class="pivot-dag-inline-field is-wide"><span>${label}</span><div class="app-model-combo${supportsThinking ? ' has-thinking' : ''}"><select class="form-input app-model-combo-select" data-pivot-dag-input-field="model">${renderDagInspectorModelOptions(toolName, input)}</select>${thinkingHtml}</div></label>`;
}

function bindDagInspectorThinking(inspector, node, ctx) {
    const thinkingWrap = inspector.querySelector('[data-pivot-dag-thinking-wrap]');
    if (thinkingWrap) {
        const chip = thinkingWrap.querySelector('[data-pivot-dag-thinking-chip]');
        const popover = thinkingWrap.querySelector('[data-pivot-dag-thinking-popover]');
        const stops = ['off', 'low', 'high', 'xhigh'];
        const labels = { off: '无', low: '低', high: '高', xhigh: '极高' };
        const setOpen = open => {
            if (popover) popover.hidden = !open;
            if (chip) chip.setAttribute('aria-expanded', String(Boolean(open)));
        };
        const applyEffort = (effort, persist) => {
            const normalized = Object.hasOwn(labels, effort) ? effort : 'high';
            const label = labels[normalized];
            const idx = Math.max(0, stops.indexOf(normalized));
            if (persist) {
                node.input = node.input && typeof node.input === 'object' ? node.input : {};
                ctx.recordHistory?.();
                if (effort) node.input.thinkingEffort = normalized;
                else delete node.input.thinkingEffort;
                delete node.input.thinking_effort;
                ctx.flushOut?.();
            }
            if (chip) {
                chip.classList.toggle('is-off', normalized === 'off');
                chip.setAttribute('aria-label', `思考程度：${label}`);
                chip.title = `当前思考程度：${label}，点击调节`;
            }
            const textEl = thinkingWrap.querySelector('[data-pivot-dag-thinking-text]');
            if (textEl) textEl.textContent = label;
            const titleEl = thinkingWrap.querySelector('[data-pivot-dag-thinking-title]');
            if (titleEl) {
                titleEl.textContent = `思考 · ${label}`;
                titleEl.classList.toggle('is-off', normalized === 'off');
            }
            const slider = thinkingWrap.querySelector('[data-pivot-dag-thinking-slider]');
            if (slider) {
                slider.dataset.effortIndex = String(idx);
                slider.classList.toggle('is-off', normalized === 'off');
            }
            thinkingWrap.querySelectorAll('[data-pivot-dag-thinking-stop]').forEach(btn => {
                const active = btn.dataset.pivotDagThinkingStop === normalized;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-checked', String(active));
            });
            thinkingWrap.querySelectorAll('[data-effort-scale]').forEach(el => {
                el.classList.toggle('is-active', el.dataset.effortScale === normalized);
            });
        };
        chip?.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (popover) setOpen(popover.hidden);
        });
        thinkingWrap.querySelectorAll('[data-pivot-dag-thinking-stop]').forEach(btn => {
            btn.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                applyEffort(btn.dataset.pivotDagThinkingStop, true);
            });
        });
        thinkingWrap.querySelector('[data-pivot-dag-thinking-reset]')?.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            applyEffort(event.currentTarget.dataset.defaultEffort || 'high', false);
            delete node.input.thinkingEffort;
            delete node.input.thinking_effort;
            ctx.flushOut?.();
        });
        popover?.addEventListener('click', event => event.stopPropagation());
        inspector.addEventListener('click', event => {
            if (!thinkingWrap.contains(event.target)) setOpen(false);
        });
    }
}
