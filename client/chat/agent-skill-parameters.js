(function () {
    const forms = new WeakMap();

    function labelFor(name, field) {
        return String(field.title || name);
    }

    async function uploadDataset(file, field, status, host, state) {
        const account = window.Pivot.legacy.currentUser?.id;
        const form = new FormData();
        form.append('file', file);
        form.append('name', file.name.replace(/\.[^.]+$/, ''));
        const current = () => forms.get(host) === state && window.Pivot.legacy.currentUser?.id === account;
        status.textContent = '正在导入到数据分析…';
        try {
            const res = await apiFetch(`${API_BASE}/apps/data-analysis/datasets`, { method: 'POST', body: form, timeoutMs: 300000 });
            const data = await res.json();
            if (!res.ok || !data.dataset?.id) throw new Error(data.error?.message || data.error || '导入失败，请在数据分析中查看。');
            if (!current()) return;
            const dataset = data.dataset;
            if (dataset.truncated || dataset.scopeUnknown || Number(dataset.sourceRowCount) > Number(dataset.rowCount)) {
                status.textContent = '数据集已导入，但覆盖范围不完整。请在数据分析中核对后重新导入。';
                return;
            }
            field.value = dataset.id;
            state.datasetPending = false;
            const columns = (dataset.columns || []).slice(0, 30).map(column => `${column.name}（${column.key}）`);
            status.textContent = `已导入 ${dataset.rowCount} 行。${columns.length ? ` 字段 ${columns.join('、')}。` : ''}`;
        } catch (error) {
            if (current()) status.textContent = error.message || '导入失败，请重试。';
        } finally {
            if (current()) state.uploading = false;
        }
    }

    function show(host, option, values = {}, { allowUpload = false } = {}) {
        if (!host) return;
        const schema = option?.dataset.inputSchema ? JSON.parse(option.dataset.inputSchema) : null;
        const state = { fields: [], uploading: false, datasetPending: false };
        forms.set(host, state);
        host.replaceChildren();
        host.classList.toggle('hidden', !schema);
        if (!schema) return;
        for (const [name, field] of Object.entries(schema.properties)) {
            const label = document.createElement('label');
            label.className = 'modal-form-field';
            const caption = document.createElement('span');
            caption.textContent = labelFor(name, field) + (schema.required?.includes(name) ? '（必填）' : '');
            const choices = field.enum || (field.type === 'boolean' ? [true, false] : null);
            const control = document.createElement(choices ? 'select' : 'input');
            control.className = 'form-input';
            if (choices) {
                control.add(new Option('请选择', ''));
                choices.forEach((value, index) => control.add(new Option(field.enumLabels?.[index] || (field.type === 'boolean' ? (value ? '是' : '否') : String(value)), String(index))));
                const selected = choices.findIndex(value => value === values[name]);
                control.value = selected === -1 ? '' : String(selected);
            } else {
                control.type = field.type === 'string' ? 'text' : 'number';
                control.value = values[name] ?? '';
                if (field.type !== 'string') control.step = field.type === 'integer' ? '1' : 'any';
                if (field.maxLength > 0 && field.type === 'string') control.maxLength = field.maxLength;
            }
            label.append(caption, control);
            if (field.description) {
                const hint = document.createElement('small');
                hint.textContent = field.description;
                label.append(hint);
            }
            host.append(label);
            state.fields.push({ name, field, choices, control });
            if (allowUpload && name === 'datasetId' && field.type === 'string' && !choices) {
                const uploadLabel = document.createElement('label');
                uploadLabel.className = 'modal-form-field';
                const uploadCaption = document.createElement('span');
                uploadCaption.textContent = '从 Excel 或 CSV 导入数据集';
                const file = document.createElement('input');
                file.type = 'file';
                file.accept = '.xlsx,.xls,.csv';
                file.className = 'form-input';
                const status = document.createElement('small');
                status.setAttribute('role', 'status');
                control.addEventListener('input', () => {
                    if (state.uploading) return;
                    if (control.value.trim()) state.datasetPending = false;
                    status.textContent = '';
                });
                file.addEventListener('change', async () => {
                    if (!file.files?.[0] || state.uploading) return;
                    // 一旦选择替代文件，旧标识不能继续作为本次确认的输入。
                    control.value = '';
                    control.disabled = true;
                    state.datasetPending = true;
                    state.uploading = true;
                    file.disabled = true;
                    await uploadDataset(file.files[0], control, status, host, state);
                    control.disabled = false;
                    file.disabled = false;
                    file.value = '';
                });
                uploadLabel.append(uploadCaption, file, status);
                host.append(uploadLabel);
            }
        }
    }

    function read(host) {
        const state = forms.get(host);
        if (state?.uploading) throw new Error('请等数据集导入完成后再提交。');
        if (state?.datasetPending) throw new Error('新文件尚未完整导入，请重新导入或手动确认有效的数据集标识。');
        return Object.fromEntries((state?.fields || []).filter(item => item.control.value.trim() !== '').map(({ name, field, choices, control }) => [
            name, choices ? choices[Number(control.value)] : field.type === 'string' ? control.value : Number(control.value)
        ]));
    }

    function populateRunSelect(skills) {
        const select = document.getElementById('agent-skill-select');
        if (!select) return;
        const host = document.getElementById('agent-skill-parameters');
        const previous = select.value;
        const options = [new Option('按账号设置匹配', '')];
        for (const skill of skills) {
            if (String(skill.status || 'enabled') !== 'enabled' || !skill.releaseId) continue;
            const option = new Option(`${skill.title || skill.name} · v${skill.version || ''}`, String(skill.releaseId));
            if (skill.inputSchema) option.dataset.inputSchema = JSON.stringify(skill.inputSchema);
            options.push(option);
        }
        select.replaceChildren(...options);
        if (options.some(option => option.value === previous)) select.value = previous;
        const render = values => show(host, select.selectedOptions[0], values, { allowUpload: true });
        select.onchange = () => render();
        let values;
        try { if (select.value === previous) values = read(host); } catch (_) { return; }
        render(values);
    }

    window.Pivot.exposeModule('agent.skillParameters', { show, read, populateRunSelect });
})();
