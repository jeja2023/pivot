(function () {
    'use strict';

    const types = { bar: '柱形图', line: '折线图', area: '面积图', pie: '饼图', doughnut: '环形图', radar: '雷达图' };
    const element = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };

    function validate(candidate, chart) {
        const data = chart ? candidate?.data : candidate;
        const columns = data?.columns, rows = data?.rows;
        if (!Array.isArray(columns) || columns.length < (chart ? 2 : 1) || columns.length > (chart ? 12 : 20)) {
            throw new Error(chart ? '图表需要一列分类和 1 至 11 列数值。' : '表格需要 1 至 20 列。');
        }
        if (!Array.isArray(rows) || rows.length > (chart ? 500 : 100) || chart && !rows.length) {
            throw new Error(chart ? '图表需要 1 至 500 行数据。' : '表格需要有效的行数组，最多 100 行。');
        }
        const string = (raw, max, label, blank = false) => {
            if (!['number', 'string'].includes(typeof raw) || !blank && !String(raw).trim()
                || String(raw).length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(String(raw))) {
                throw new Error(label + '内容无效，请填写' + max + '字以内的文字。');
            }
            return String(raw);
        };
        const result = {
            columns: columns.map((name, i) => string(name, chart ? 100 : 200, '第 ' + (i + 1) + ' 列名称').trim()),
            rows: rows.map((row, i) => {
                if (!Array.isArray(row) || row.length !== columns.length) throw new Error('第 ' + (i + 1) + ' 行需要 ' + columns.length + ' 列。');
                return row.map((value, j) => {
                    const label = '第 ' + (i + 1) + ' 行第 ' + (j + 1) + ' 列';
                    if (!chart || j === 0) return string(value, chart ? 160 : 2000, label, !chart);
                    if (!['string', 'number'].includes(typeof value) || !String(value).trim() || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > 1e15) {
                        throw new Error(label + '请填写绝对值不超过 10 的 15 次方的数字。');
                    }
                    return Number(value);
                });
            })
        };
        if (!chart) return result;
        if (typeof candidate.chartType !== 'string' || !Object.hasOwn(types, candidate.chartType)) throw new Error('请选择可用的图表类型。');
        if (['pie', 'doughnut'].includes(candidate.chartType) && (columns.length !== 2 || result.rows.some(row => row[1] < 0) || !result.rows.some(row => row[1] > 0))) {
            throw new Error('饼图或环形图需要一个非负序列，且至少有一个正数。多系列或负值可使用柱形图。');
        }
        const options = candidate.options ?? {};
        if (typeof options !== 'object' || Array.isArray(options) || ['showLabels', 'showLegend', 'stacked'].some(key =>
            options[key] !== undefined && typeof options[key] !== 'boolean')) throw new Error('图表选项无效，图例、数据标签和堆叠开关请填写布尔值。');
        if (options.barOrientation !== undefined && !['vertical', 'horizontal'].includes(String(options.barOrientation))) {
            throw new Error('柱形方向仅支持纵向或横向。');
        }
        if (options.colors !== undefined && (!Array.isArray(options.colors) || options.colors.length > 12)
            || [...(options.colors || []), options.background, options.textColor, options.gridColor].some(color => color !== undefined && (typeof color !== 'string' || !/^#[a-f0-9]{6}$/iu.test(color)))
            || options.labelFontSize !== undefined && !(Number.isFinite(options.labelFontSize) && options.labelFontSize >= 10 && options.labelFontSize <= 32)) {
            throw new Error('图表颜色或字号无效，请检查高级设置。颜色使用六位十六进制，字号为 10 至 32。');
        }
        if (data.metric && result.columns.length === 2 && result.columns[1] === data.metric.displayName) result.metric = { ...data.metric };
        return { title: string(candidate.title ?? '', 240, '图表标题', true), chartType: candidate.chartType,
            data: result, options: { ...options, colors: options.colors || [] } };
    }

    function open(target, { active, selectedElement, canMutateSlide, recordHistory, renderEditor, toast }) {
        if (!target || target.locked || !canMutateSlide() || !['chart', 'table'].includes(target.type)) return;
        const chart = target.type === 'chart';
        const id = target.id;
        const snapshot = JSON.stringify(target);
        const draft = JSON.parse(JSON.stringify(chart ? { title: target.title || '', chartType: target.chartType, data: target.data, options: target.options }
            : { columns: target.columns, rows: target.rows }));
        const data = chart ? draft.data : draft;
        const dialog = element('dialog', 'workspace-modal presentation-data-editor');
        dialog.id = 'presentation-data-editor';
        const title = element('h3', '', chart ? '编辑图表数据' : '编辑表格数据');
        title.id = 'presentation-data-editor-title';
        dialog.setAttribute('aria-labelledby', title.id);
        const header = element('div', 'workspace-modal-header');
        const body = element('div', 'workspace-modal-body');
        const footer = element('div', 'workspace-modal-footer');
        const error = element('p', 'presentation-data-error');
        error.setAttribute('role', 'alert');
        const grid = element('div', 'presentation-data-grid');
        const source = element('textarea', 'form-input');
        source.id = 'presentation-element-data';
        source.rows = 15;
        source.spellcheck = false;
        source.setAttribute('aria-label', '高级 JSON 数据');
        source.hidden = true;
        const button = (label, handler, primary = false) => {
            const btn = element('button', primary ? 'btn-primary' : 'btn-secondary', label);
            btn.type = 'button';
            btn.addEventListener('click', () => {
                error.textContent = '';
                try { handler(); } catch (failure) {
                    error.textContent = failure instanceof SyntaxError ? 'JSON 格式有误，请检查引号、逗号和括号。' : failure.message;
                    error.scrollIntoView({ block: 'nearest' });
                }
            });
            return btn;
        };
        function field(label, value, change, numeric = false) {
            const input = element(numeric || chart ? 'input' : 'textarea', 'form-input');
            if (numeric) input.inputMode = 'decimal';
            if (!chart) input.rows = 1;
            input.setAttribute('aria-label', label);
            input.value = value;
            input.addEventListener('input', () => change(input.value));
            return input;
        }
        const tools = element('div', 'presentation-data-tools');
        const form = element('div', 'presentation-data-visual');
        if (chart) {
            draft.options = { ...(draft.options || {}) };
            const kind = element('select', 'form-input');
            kind.setAttribute('aria-label', '图表类型');
            for (const [value, label] of Object.entries(types)) kind.appendChild(new Option(label, value));
            kind.value = draft.chartType;
            const orientation = element('select', 'form-input');
            orientation.setAttribute('aria-label', '柱形方向');
            orientation.append(new Option('纵向柱形', 'vertical'), new Option('横向条形', 'horizontal'));
            orientation.value = draft.options.barOrientation === 'horizontal' ? 'horizontal' : 'vertical';
            orientation.addEventListener('change', () => { draft.options.barOrientation = orientation.value; });
            const stackedWrap = element('label', 'presentation-checkbox-pill');
            const stackedBox = element('input');
            stackedBox.type = 'checkbox';
            stackedBox.checked = Boolean(draft.options.stacked);
            stackedBox.setAttribute('aria-label', '堆叠展示');
            stackedBox.addEventListener('change', () => { draft.options.stacked = stackedBox.checked; });
            stackedWrap.append(stackedBox, element('span', '', '堆叠'));
            const syncChartControls = () => {
                orientation.hidden = draft.chartType !== 'bar';
                stackedWrap.hidden = !['bar', 'area', 'line'].includes(draft.chartType);
            };
            kind.addEventListener('change', () => { draft.chartType = kind.value; syncChartControls(); });
            syncChartControls();
            const name = field('图表标题', draft.title, value => { draft.title = value; });
            name.placeholder = '图表标题';
            form.append(name, kind, orientation, stackedWrap);
        }
        function renderGrid() {
            const table = element('table', 'data-table compact-table');
            const head = table.createTHead().insertRow();
            head.appendChild(element('th', '', '序号'));
            data.columns.forEach((name, column) => {
                const th = element('th');
                th.appendChild(field('第 ' + (column + 1) + ' 列名称', name, value => { data.columns[column] = value; }));
                head.appendChild(th);
            });
            const tbody = table.createTBody();
            data.rows.forEach((values, i) => {
                const row = tbody.insertRow();
                row.append(element('th', '', i + 1));
                values.forEach((value, j) => row.insertCell().appendChild(field('第 ' + (i + 1) + ' 行第 ' + (j + 1) + ' 列',
                    value, next => { values[j] = next; }, chart && j > 0)));
            });
            grid.replaceChildren(table);
        }
        tools.append(button('增加一行', () => {
            if (data.rows.length >= (chart ? 500 : 100)) throw new Error('已达到行数上限。');
            data.rows.push(data.columns.map((_, j) => chart ? (j ? 0 : '分类 ' + (data.rows.length + 1)) : ''));
            renderGrid();
            grid.scrollTop = grid.scrollHeight;
        }), button('移除末行', () => {
            if (chart && data.rows.length <= 1) throw new Error('图表至少保留一行数据。');
            data.rows.pop();
            renderGrid();
        }), button(chart ? '增加系列' : '增加一列', () => {
            if (data.columns.length >= (chart ? 12 : 20)) throw new Error('已达到列数上限。');
            data.columns.push((chart ? '系列 ' : '字段 ') + (data.columns.length + (chart ? 0 : 1)));
            data.rows.forEach(row => row.push(chart ? 0 : ''));
            renderGrid();
            grid.scrollLeft = grid.scrollWidth;
        }), button(chart ? '移除末系列' : '移除末列', () => {
            if (data.columns.length <= (chart ? 2 : 1)) throw new Error('已达到最少列数。');
            data.columns.pop();
            data.rows.forEach(row => row.pop());
            renderGrid();
        }));
        renderGrid();
        form.append(tools, grid);
        const value = () => validate(source.hidden ? draft : JSON.parse(source.value), chart);
        const toggle = button('高级 JSON', () => {
            if (source.hidden) {
                source.value = JSON.stringify(draft, null, 2);
            } else {
                const parsed = value();
                Object.assign(data, chart ? parsed.data : parsed);
                if (chart) {
                    Object.assign(draft, { ...parsed, data });
                    form.querySelector('input').value = draft.title;
                    form.querySelector('select').value = draft.chartType;
                }
                renderGrid();
            }
            source.hidden = !source.hidden;
            form.hidden = !source.hidden;
            toggle.textContent = source.hidden ? '高级 JSON' : '返回表格';
            if (!source.hidden) source.focus();
        });
        header.append(title, toggle);
        body.append(form, source, error);
        footer.append(button('取消', () => dialog.close()), button('应用数据', () => {
            const next = value();
            const current = selectedElement();
            if (!active() || !canMutateSlide() || current?.id !== id || current.locked || JSON.stringify(current) !== snapshot) {
                throw new Error('文稿或所选对象已变化。请保留输入，关闭后重新打开当前数据。');
            }
            Object.assign(current, next);
            recordHistory();
            dialog.close();
            renderEditor();
            toast('数据已应用，可撤销本次修改。');
        }, true));
        dialog.append(header, body, footer);
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        document.body.append(dialog);
        dialog.showModal();
    }
    window.Pivot.exposeModule('apps.presentations.dataEditor', { open, validate });
})();
