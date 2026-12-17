/* 发布运行始终从服务端解析该账号的有效版本，不读取未发布草稿。 */
(function () {
    let requestSequence = 0;
    let lastInputs = null;
    const bridge = () => window.Pivot.moduleApi('agent.workflowBridge');
    const escape = value => window.Pivot.legacy.PivotSafeHtml.escapeAttr(String(value ?? ''));
    function definitions(spec) {
        const values = new Map();
        (spec.nodes || []).filter(node => node.tool === 'workflow.input').forEach(node => values.set(node.input.name, node.input));
        for (const ref of window.Pivot.moduleApi('agent.dagDefinition').references(spec.nodes)) {
            const match = /^(?:run\.)?inputs?\.([\w-]+)/.exec(ref.expression);
            if (match && !values.has(match[1])) values.set(match[1], { name: match[1], label: match[1], type: 'text' });
        }
        return [...values.values()];
    }
    function fields(spec, supplied = {}) {
        return definitions(spec).map(field => {
            const attributes = `data-product-input="${escape(field.name)}" data-value-type="${escape(field.type || 'text')}"`;
            const initial = Object.hasOwn(supplied, field.name) ? supplied[field.name] : field.defaultValue;
            const value = typeof initial === 'object' ? JSON.stringify(initial, null, 2) : String(initial ?? '');
            let control;
            if (field.type === 'file') control = `<input class="form-input" type="file" data-product-file="${escape(field.name)}"><input type="hidden" ${attributes}><span data-file-status="${escape(field.name)}"></span>`;
            else if (field.type === 'boolean') control = `<input type="checkbox" ${attributes} ${initial === true ? 'checked' : ''}>`;
            else if (['array', 'object', 'text'].includes(field.type || 'text')) control = `<textarea class="form-input" rows="3" ${attributes} ${field.required ? 'required' : ''}>${escape(value)}</textarea>`;
            else control = `<input class="form-input" type="${field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'}" ${attributes} value="${escape(value)}" ${field.required ? 'required' : ''}>`;
            return `<label class="workflow-product-field"><span>${escape(field.label || field.name)}${field.required ? ' · 必填' : ''}</span>${control}</label>`;
        }).join('');
    }
    function collect(root, spec) {
        if (root.querySelector('[data-upload-pending="1"]')) throw new Error('资料仍在上传，请完成后再运行。');
        const values = Object.create(null);
        const defs = definitions(spec);
        root.querySelectorAll('[data-product-input]').forEach(control => {
            const name = control.dataset.productInput;
            const type = control.dataset.valueType;
            let value = type === 'boolean' ? control.checked : control.value;
            if (value === '' && defs.find(field => field.name === name)?.required) throw new Error(`请填写“${defs.find(field => field.name === name)?.label || name}”。`);
            if (value !== '' && ['object', 'array', 'file'].includes(type)) {
                try { value = JSON.parse(value); } catch (_) { throw new Error(`“${name}”需要有效的${type === 'array' ? '记录列表' : '对象'}。`); }
                if (type === 'array' ? !Array.isArray(value) : (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(`“${name}”的数据类型不匹配。`);
            }
            if (type === 'number' && value !== '') { value = Number(value); if (!Number.isFinite(value)) throw new Error(`“${name}”必须为有效数字。`); }
            if (value !== '') values[name] = value;
        });
        return window.Pivot.moduleApi('agent.dagDefinition').normalizeRunInputs(values);
    }
    function bindInputFields(panel) {
        window.Pivot.moduleApi('agent.workflowDataFields')?.enhance(panel, '[data-product-input]');
        panel.querySelectorAll('[data-product-file]').forEach(control => control.addEventListener('change', async () => {
            const name = control.dataset.productFile;
            const hidden = [...panel.querySelectorAll('[data-product-input]')].find(input => input.dataset.productInput === name);
            const label = [...panel.querySelectorAll('[data-file-status]')].find(item => item.dataset.fileStatus === name);
            await window.Pivot.moduleApi('agent.workflowAuthoring').uploadFile(control, hidden, label);
        }));
    }

    const scheduleForms = new WeakMap();
    async function loadSchedule(panel, workflowId, version, previous = {}, previousFollow = '') {
        const state = { owner: bridge().userId(), workflowId: String(workflowId), version };
        scheduleForms.set(panel, state);
        panel.replaceChildren();
        panel.classList.toggle('hidden', !workflowId);
        if (!workflowId) return;
        const current = () => scheduleForms.get(panel) === state && state.owner === bridge().userId();
        panel.textContent = '正在读取发布版参数…';
        try {
            const requested = version === 'pin' ? 'published' : version;
            const response = await bridge().request('/agents/workflows/' + encodeURIComponent(workflowId) + '/run-context?scheduleVersion=' + encodeURIComponent(requested));
            const data = await response.json();
            if (!current()) return;
            if (!response.ok || !data.versionId) throw new Error(data.error || '无法读取已发布工作流。');
            if (data.binding?.blockers?.length) throw new Error(data.binding.blockers[0]);
            const markup = fields(data.dagSpec);
            PivotSafeHtml.setHtml(panel, `<strong>发布版 V${escape(data.version)} · ${markup ? '运行参数' : '无需填写运行参数'}</strong>${markup}`);
            panel.querySelectorAll('[data-product-input]').forEach(control => {
                const key = control.dataset.productInput;
                if (!Object.hasOwn(previous, key)) return;
                const value = previous[key];
                if (control.type === 'checkbox') control.checked = value === true;
                else control.value = value == null ? '' : typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
                if (control.dataset.valueType === 'file') {
                    const label = [...panel.querySelectorAll('[data-file-status]')].find(item => item.dataset.fileStatus === key);
                    if (label) label.textContent = value?.name || '';
                }
            });
            bindInputFields(panel);
            const sourceName = window.Pivot.moduleApi('agent.workflowTabularFields')?.inputName(data.dagSpec);
            const source = [...panel.querySelectorAll('[data-product-input]')].find(control => control.dataset.productInput === sourceName);
            if (source) {
                const policy = document.createElement('div');
                PivotSafeHtml.setHtml(policy, '<label><input type="checkbox" data-follow-dataset>每次使用该数据集的当前版本</label><p>每次运行会重新核对来源权限并记录实际版本。月份、币种和来源列沿用本计划填写的值。</p>');
                const checkbox = policy.querySelector('input');
                checkbox.checked = previousFollow === sourceName;
                const refreshPolicy = () => {
                    let isDataset = false;
                    try { isDataset = Boolean(JSON.parse(source.value)?.datasetRef?.id); } catch (_) { /* 原始输入仍可继续编辑。 */ }
                    policy.hidden = checkbox.disabled = !isDataset;
                    if (!isDataset) checkbox.checked = false;
                };
                source.addEventListener('input', refreshPolicy);
                source.addEventListener('change', refreshPolicy);
                panel.append(policy);
                refreshPolicy();
                state.followDatasetInput = () => checkbox.checked && !checkbox.disabled ? sourceName : '';
            }
            state.data = data;
        } catch (error) {
            if (!current()) return;
            panel.textContent = error.message || '发布版参数加载失败。';
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'btn-secondary btn-xs';
            retry.textContent = '重新加载';
            retry.addEventListener('click', () => loadSchedule(panel, workflowId, version, previous, previousFollow));
            panel.append(retry);
        }
    }

    function readSchedule(panel, workflowId, version) {
        const state = scheduleForms.get(panel);
        if (!state?.data || state.workflowId !== String(workflowId) || state.version !== version || state.owner !== bridge().userId()) {
            throw new Error('请等待发布版参数加载完成，或重新加载。');
        }
        return { runContext: state.data, dagInputs: collect(panel, state.data.dagSpec), followDatasetInput: state.followDatasetInput?.() || '' };
    }

    async function launchPrefill(spec, source) {
        if (!source) return {};
        const fields = window.Pivot.moduleApi('agent.workflowTabularFields');
        const name = fields.inputName(spec);
        if (!name) throw new Error('此发布版没有唯一的月报表格输入，可返回后选择带表格引用的工作流。');
        if (source.kind === 'dataset') return { [name]: fields.datasetReference(source) };
        const response = await bridge().request('/attachments/tabular-version', { method: 'POST', body: JSON.stringify({ url: source.url }) });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '附件版本读取失败，请返回附件后重试。');
        return { [name]: fields.fileReference(data) };
    }

    async function open(workflow, launch) {
        if (!workflow) return;
        const experience = window.Pivot.moduleApi('agent.workflowExperience');
        experience.mount();
        if (document.getElementById('automation-editor-view')?.classList.contains('hidden') || String(bridge().current()?.id) !== String(workflow.id)) bridge().openEditor(workflow.id, { readOnly: !workflow.can_edit });
        const sequence = ++requestSequence;
        const userId = bridge().userId();
        const current = () => sequence === requestSequence && bridge().userId() === userId;
        const panel = document.getElementById('workflow-product-run-form');
        panel.hidden = true;
        experience.status('正在读取发布版本和运行依赖…');
        let data, supplied = {}, sourceError = '';
        try {
            const response = await bridge().request(`/agents/workflows/${workflow.id}/run-context`);
            data = await response.json();
            if (!current()) return;
            if (!response.ok) throw new Error(data.error || '无法读取发布版本。');
        } catch (error) { if (current()) experience.status(error.message, 'error'); return; }
        try { supplied = await launchPrefill(data.dagSpec, launch?.source); }
        catch (error) { sourceError = error.message; }
        if (!current()) return;
        const canReuse = () => !launch?.source && lastInputs && lastInputs.userId === userId && lastInputs.versionId === data.versionId && Date.now() - lastInputs.createdAt < 900000;
        const fieldMarkup = fields(data.dagSpec, supplied);
        panel.hidden = false;
        document.getElementById('automation-editor-view').classList.add('workflow-product-run-mode');
        PivotSafeHtml.setHtml(panel, `<div class="workflow-run-card">
            <div class="workflow-run-card-head">
                <div class="workflow-run-card-title-wrap">
                    <div class="workflow-run-card-title-row">
                        <h3>${escape(workflow.name)}</h3>
                        <span class="workflow-run-version-badge">已发布 V${escape(data.version)}</span>
                    </div>
                    <p class="workflow-run-card-desc">${escape(workflow.description || '填写参数并获取本次业务结果。')}</p>
                    <p class="workflow-run-card-note">以下参数属于本次发布版本，草稿修改不会参与运行。</p>
                </div>
                ${workflow.can_edit ? '<div class="workflow-run-card-head-actions"><button type="button" class="btn-secondary" data-edit-workflow>编辑编排</button></div>' : ''}
            </div>
            ${data.binding?.blockers?.length ? `<div class="workflow-run-alert is-warning" data-deps-alert><p role="alert">${escape(data.binding.blockers.join('；'))}</p><button class="btn-secondary" type="button" data-config-deps>配置运行依赖</button></div>` : ''}
            ${sourceError ? `<div class="workflow-run-alert is-error"><p role="alert">${escape(sourceError)}</p></div>` : launch?.source ? `<div class="workflow-run-alert is-info"><p>已带入 ${escape(launch.source.name)}，请核对来源列和统计范围。</p></div>` : ''}
            <form class="workflow-run-form" data-product-form>
                <div class="workflow-run-form-body">
                    ${fieldMarkup || '<p class="workflow-run-no-fields">当前发布版本无需额外填写运行参数，确认运行依赖就绪后即可直接运行。</p>'}
                </div>
                <div class="workflow-run-card-footer">
                    <p class="workflow-run-policy">按当前账号权限读取资料并执行已发布步骤；模型调用可能消耗用量，写入或发送仍遵守原审批规则。</p>
                    <p class="workflow-run-error" data-input-error role="alert"></p>
                    <div class="workflow-product-row workflow-run-actions">
                        <button class="btn-primary" type="submit" ${sourceError ? 'disabled' : ''}>运行发布版</button>
                        <button class="btn-secondary" type="button" data-previous ${canReuse() ? '' : 'disabled'}>使用上次参数</button>
                        <button class="btn-secondary workflow-run-close-btn" type="button" data-close-form>${launch ? '返回来源' : '关闭'}</button>
                    </div>
                </div>
            </form>
        </div>`);
        const dependencyButton = panel.querySelector('[data-config-deps]');
        dependencyButton?.addEventListener('click', () => bridge().openDependencies(workflow.id, { onSaved: async () => {
            if (!current()) return;
            try {
                const response = await bridge().request(`/agents/workflows/${encodeURIComponent(workflow.id)}/run-context`);
                const updated = await response.json();
                if (!current()) return;
                if (!response.ok) throw new Error(updated.error || '无法刷新发布版依赖。');
                if (updated.versionId !== data.versionId) throw new Error('发布版本已变化，请重新打开运行表单。');
                if (updated.binding?.blockers?.length) throw new Error(updated.binding.blockers[0]);
                data = updated;
                dependencyButton.closest('[data-deps-alert]')?.remove();
                experience.status('已更新当前账号的运行依赖，可继续运行。');
            } catch (error) {
                if (current()) experience.status(error.message, 'error');
            }
        } }));
        bindInputFields(panel);
        panel.querySelector('[data-edit-workflow]')?.addEventListener('click', () => { panel.hidden = true; document.getElementById('automation-editor-view').classList.remove('workflow-product-run-mode'); });
        panel.querySelector('[data-close-form]').addEventListener('click', () => {
            close();
            panel.hidden = true;
            document.getElementById('automation-editor-view').classList.remove('workflow-product-run-mode');
            if (launch) window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace(launch.from);
        });
        panel.querySelector('[data-previous]').addEventListener('click', event => {
            if (!canReuse()) { event.target.disabled = true; return; }
            panel.querySelectorAll('[data-product-input]').forEach(control => {
                const value = lastInputs.values[control.dataset.productInput];
                if (value === undefined) return;
                if (control.type === 'checkbox') control.checked = value;
                else control.value = typeof value === 'object' ? JSON.stringify(value, null, 2) : value;
                control.dispatchEvent(new Event('change', { bubbles: true }));
            });
        });
        panel.querySelector('form').addEventListener('submit', async event => {
            event.preventDefault();
            if (!current() || sourceError) return;
            const button = event.target.querySelector('[type="submit"]');
            button.disabled = true;
            try {
                const values = collect(panel, data.dagSpec);
                panel.querySelector('[data-input-error]').textContent = '';
                const run = await bridge().run('published', { workflow, runContext: data, dagInputs: values, inline: true, ...(launch ? { sessionId: launch.sessionId } : {}) });
                if (run && current()) {
                    const hasSensitive = launch?.source || definitions(data.dagSpec).some(field => field.type === 'file' || field.sensitive)
                        || /"[^"\n]*(?:password|token|secret|authorization|api.?key|attachmentId|datasetRef)[^"\n]*"\s*:/i.test(JSON.stringify(values));
                    lastInputs = hasSensitive ? null : { values, userId, versionId: data.versionId, createdAt: Date.now() };
                    panel.querySelector('[data-previous]').disabled = !canReuse();
                }
            } catch (error) { panel.querySelector('[data-input-error]').textContent = error.message; }
            finally { button.disabled = false; }
        });
        panel.querySelector('input,textarea,button')?.focus();
        experience.status(`已载入发布版本 V${data.version} 的参数。`);
    }
    function close() { requestSequence += 1; }
    window.Pivot.registerModule('agent.workflowRunForm', { open, close, fields, collect, definitions, loadSchedule, readSchedule });
})();
