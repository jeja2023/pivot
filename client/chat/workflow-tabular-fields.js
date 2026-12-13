/* 表格参数使用同一引用格式，来源列由用户核对。 */
(function () {
    const { escapeAttr } = window.Pivot.legacy.PivotSafeHtml;
    const roles = { region: ['地区', 'region'], amount: ['金额', 'amount'], id: ['记录编号', 'id'], date: ['日期', 'date'], currency: ['币种', 'currency'] };
    const option = (value, label, selected) => `<option value="${escapeAttr(value)}" ${selected ? 'selected' : ''}>${escapeAttr(label)}</option>`;

    function inputName(spec) {
        const names = new Set();
        for (const node of spec.nodes.filter(item => item.tool === 'analysis.monthlySummary')) {
            const expression = /^\s*{{\s*((?:run\.)?inputs?\.[\w-]+|nodes\.[\w-]+\.output\.value)\s*}}\s*$/.exec(node.input?.source)?.[1];
            if (!expression) continue;
            const fromNode = /^nodes\.([\w-]+)\./.exec(expression);
            const inputNode = spec.nodes.find(item => item.tool === 'workflow.input' && item.input?.type === 'object'
                && (fromNode ? item.id === fromNode[1] : item.input.name === expression.split('.').at(-1)));
            if (inputNode) names.add(inputNode.input.name);
        }
        return names.size === 1 ? [...names][0] : '';
    }

    function datasetReference(dataset) {
        const fields = {};
        for (const role of ['region', 'amount']) {
            const column = dataset.columns?.find(item => roles[role].includes(item.name) || roles[role].includes(item.key));
            fields[role] = column?.key || '';
        }
        return { version: 1, datasetRef: { id: dataset.id, version: Number(dataset.sourceVersion ?? dataset.version), fields } };
    }

    function fileReference(file, fields = {}) {
        return { version: 1, fileRef: { attachmentId: Number(file.attachmentId), sha256: file.sha256, fields: { region: '地区', amount: '金额', ...fields } } };
    }

    function addSaveDatasetButton(target, raw, reference, assign) {
        const bridge = window.Pivot.moduleApi('agent.workflowBridge');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary btn-xs';
        button.textContent = '另存为个人数据集';
        const status = document.createElement('p');
        status.setAttribute('role', 'status');
        target.append(button, status);
        button.addEventListener('click', async () => {
            const ownerId = bridge.userId(), original = raw.value;
            const current = () => button.isConnected && bridge.userId() === ownerId && raw.value === original;
            button.disabled = true;
            try {
                if (!await window.Pivot.legacy.showConfirm('另存为个人数据集', '将把当前固定文件完整导入数据分析，并用新数据集填入此参数。是否继续？') || !current()) return;
                status.textContent = '正在导入个人数据集…';
                const { attachmentId, sha256, fields } = reference;
                const response = await bridge.request('/apps/data-analysis/datasets/from-workflow-attachment', { method: 'POST', body: JSON.stringify({ attachmentId, sha256 }) });
                const data = await response.json();
                if (!current()) return;
                if (!response.ok) throw new Error(data.error || '数据集另存失败，请重试。');
                const next = datasetReference(data.dataset);
                for (const [role, name] of Object.entries(fields)) {
                    const column = data.dataset.columns.find(item => item.name === name || item.key === name);
                    if (column) next.datasetRef.fields[role] = column.key;
                }
                assign(next);
                window.Pivot.legacy.showToast?.('已另存个人数据集，请核对来源列。', 'success');
            } catch (error) {
                if (current()) status.textContent = error.message || '数据集另存失败，请重试。';
            } finally { button.disabled = false; }
        });
    }

    function addDatasetPicker(target, raw, value, assign) {
        const bridge = window.Pivot.moduleApi('agent.workflowBridge');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary btn-xs';
        button.textContent = '选择数据集';
        const surface = document.createElement('div');
        target.append(button, surface);
        button.addEventListener('click', async () => {
            if (button.disabled) return;
            const ownerId = bridge.userId();
            const initial = raw.value;
            const current = () => button.isConnected && bridge.userId() === ownerId && raw.value === initial;
            button.disabled = true;
            surface.textContent = '正在读取获授权的数据集…';
            try {
                const response = await bridge.request('/apps/data-analysis/datasets');
                const body = await response.json();
                if (!current()) return;
                if (!response.ok) throw new Error(body.error || '无法读取数据集。');
                const datasets = (body.datasets || []).filter(item => !item.truncated && !item.scopeUnknown && Number(item.rowCount) > 0 && item.columns?.length >= 2);
                if (!datasets.length) { surface.textContent = '没有包含至少两列的完整数据集。'; return; }
                const preferred = datasets.find(item => item.id === value.datasetRef?.id && item.sourceVersion === value.datasetRef?.version);
                PivotSafeHtml.setHtml(surface, `<label>数据集<select class="form-input" data-workflow-dataset>${option('', '请选择', !preferred)}${datasets.map(item => option(item.id, `${item.name} · V${item.sourceVersion}`, item === preferred)).join('')}</select></label><div data-workflow-column-mapping></div>`);
                const select = surface.querySelector('select');
                const mapping = surface.querySelector('[data-workflow-column-mapping]');
                const showMapping = () => {
                    const dataset = datasets.find(item => item.id === select.value);
                    if (!dataset) { mapping.replaceChildren(); return; }
                    const reference = datasetReference(dataset);
                    const fields = dataset === preferred ? value.datasetRef.fields : reference.datasetRef.fields;
                    PivotSafeHtml.setHtml(mapping, Object.entries(roles).map(([role, [label]]) => `<label>${label}<select class="form-input" data-workflow-column="${role}">${option('', '请选择', !fields[role])}${dataset.columns.map(col => option(col.key, col.name, [col.key, col.name].includes(fields[role]))).join('')}</select></label>`).join('') + '<p role="status"></p><button type="button" class="btn-primary btn-xs">使用此版本和列</button>');
                    mapping.querySelector('button').addEventListener('click', () => {
                        if (!current()) return;
                        const selected = Object.fromEntries([...mapping.querySelectorAll('select')].filter(control => control.value).map(control => [control.dataset.workflowColumn, control.value]));
                        if (!selected.region || !selected.amount || new Set(Object.values(selected)).size !== Object.values(selected).length) {
                            mapping.querySelector('p').textContent = '请选择不同的地区和金额列，各业务字段不能使用同一列。'; return;
                        }
                        reference.datasetRef.fields = selected;
                        assign(reference);
                    });
                };
                select.addEventListener('change', showMapping);
                showMapping();
                select.focus();
            } catch (error) {
                if (current()) surface.textContent = error.message || '无法读取数据集，请重试。';
            } finally { if (button.isConnected) button.disabled = false; }
        });
    }

    window.Pivot.registerModule('agent.workflowTabularFields', { inputName, datasetReference, fileReference, addDatasetPicker, addSaveDatasetButton });
})();
