/* 全局参数目录和编辑状态。独立操作区不参与参数收集或文本索引。 */
/* global isSuperAdminUser */
(() => {
    const byId = id => document.getElementById(id);
    const account = () => window.Pivot.legacy.currentUser?.id;
    const units = { ms: '秒', bytes: 'MiB', tokens: 'Token', chars: '字符', percent: '%' };
    const factor = item => item.unit === 'ms' ? 1000 : item.unit === 'bytes' ? 1048576 : 1;
    const labels = {
        sampling_temperature: '温度（Temperature）', sampling_top_p: '采样概率上限（Top P）',
        sampling_presence_penalty: '存在惩罚（Presence）', sampling_frequency_penalty: '频率惩罚（Frequency）'
    };
    let root, owner, groups = [], fields = [], active = 0, busy = '', lastSaved = '';
    const editable = () => owner === account() && isSuperAdminUser();
    const isDirty = () => editable() && fields.some(field => field.changed);

    function format(item, value) {
        if (item.valueType === 'boolean') return value ? '开启' : '关闭';
        return [String(value / factor(item)), units[item.unit]].filter(Boolean).join(' ');
    }

    function fill({ item, input }, value) {
        if (input.type === 'checkbox') input.checked = value === 1;
        else input.value = String(value / factor(item));
    }

    function read({ input, item }) {
        if (input.type === 'checkbox') return Number(input.checked);
        if (input.value === String(item.value / factor(item))) return item.value;
        const match = input.value.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*([km万亿]?)$/i);
        if (!match) return NaN;
        const suffix = match[2].toLowerCase();
        if (suffix && input.inputMode !== 'text') return NaN;
        const multiplier = { k: 1000, m: 1000000, 万: 10000, 亿: 100000000 }[suffix] || factor(item);
        const value = Number(match[1]) * multiplier;
        if (!Number.isFinite(value) || item.valueType === 'float') return value;
        // 秒和容量转换回毫秒与字节，保留原始整数精度。
        const rounded = Math.round(value);
        return Math.abs(value - rounded) <= Number.EPSILON * Math.max(1, Math.abs(value)) ? rounded : NaN;
    }

    function renderMeta(container, entries) {
        container.replaceChildren();
        entries.forEach(([key, val, mono]) => {
            if (!val) return;
            const item = document.createElement('span');
            item.className = 'runtime-meta-item';
            const k = document.createElement('span');
            k.className = 'runtime-meta-key';
            k.textContent = key;
            const v = document.createElement(mono ? 'code' : 'span');
            v.className = 'runtime-meta-val';
            v.textContent = val;
            item.append(k, v);
            container.append(item);
        });
    }

    function makeField(input, item, hint) {
        const row = byId('runtime-row-template').content.firstElementChild.cloneNode(true);
        input.replaceWith(row);
        row.classList.toggle('is-boolean', input.type === 'checkbox');
        row.querySelector('.runtime-value').prepend(input);
        input.id ||= 'runtime-setting-' + item.key;
        const label = row.querySelector('label');
        label.htmlFor = input.id;
        label.textContent = labels[item.key] || item.label;
        const help = row.querySelector('.runtime-hint');
        help.id = input.id + '-hint';
        help.textContent = hint;
        const feedback = row.querySelector('.runtime-feedback');
        feedback.id = input.id + '-feedback';
        const summary = row.querySelector('summary');
        summary.id = input.id + '-range';
        input.setAttribute('aria-describedby', [help.id, summary.id, feedback.id].join(' '));
        const range = format(item, item.min) + ' – ' + format(item, item.max);
        summary.textContent = '默认 ' + format(item, item.defaultValue) + (input.type === 'checkbox' ? '' : ' · 范围 ' + range) + ' · 详情';
        const env = [item.env].flat().filter(Boolean).join(' / ');
        const source = item.source === 'settings' ? (item.updatedBy ? '管理员保存' : '系统已存配置') : (item.defaultEnv ? '环境变量' : '内置默认');
        renderMeta(row.querySelector('.runtime-meta'), [
            ['配置键', item.key, true],
            ['当前来源', source, false],
            ['环境变量', env, true],
            ['内置值', format(item, item.builtInDefault ?? item.defaultValue), false],
            ['更新时间', item.updatedAt || '', false]
        ]);
        const field = {
            row, input, item, feedback, range,
            reset: row.querySelector('[data-action="reset"]'), undo: row.querySelector('[data-action="undo"]'),
            search: [label.textContent, item.label, hint, item.key, env].join(' ').toLowerCase()
        };
        for (const button of [field.reset, field.undo]) {
            button.setAttribute('aria-label', button.textContent + ' ' + label.textContent);
            button.addEventListener('click', () => {
                fill(field, button === field.reset ? item.defaultValue : item.value);
                update();
                input.focus();
            });
        }
        fill(field, item.value);
        return field;
    }

    function select(index) {
        active = index;
        byId('runtime-search').value = '';
        byId('runtime-changes').checked = false;
        filter();
        const content = root.closest('.admin-content');
        if (content) content.scrollTop = 0;
    }

    function filter() {
        const query = byId('runtime-search').value.trim().toLowerCase();
        const changes = byId('runtime-changes').checked;
        const filtering = Boolean(query || changes);
        byId('runtime-clear').hidden = !filtering;
        const selectBox = byId('runtime-category');
        selectBox.value = filtering ? '' : String(active);
        let visible = 0;
        groups.forEach(({ section, title, button, rows, keywords }, index) => {
            const matches = title.toLowerCase().includes(query) || keywords.includes(query);
            let count = 0;
            for (const field of rows) {
                field.row.hidden = (changes && !field.changed) || (!matches && !field.search.includes(query));
                if (!field.row.hidden) count++;
            }
            section.hidden = filtering ? (rows.length ? !count : changes || !matches) : index !== active;
            if (!section.hidden) visible++;
            button.setAttribute('aria-pressed', String(!filtering && index === active));
            const changed = rows.filter(field => field.changed).length;
            button.classList.toggle('has-changes', Boolean(changed));
            button.lastElementChild.textContent = changed ? changed + ' 项已改' : rows.length || '';
        });
        const empty = byId('runtime-empty');
        empty.hidden = visible > 0;
        empty.textContent = changes && !query ? '暂无未保存的更改。' : '没有匹配的参数，请更换关键词或清除筛选。';
        window.Pivot.moduleApi('settings.scale').scheduleSettingsWorkspaceScale?.();
    }

    function update() {
        if (!fields.length) {
            byId('runtime-settings-page-refresh').disabled = Boolean(busy);
            return;
        }
        const canEdit = editable();
        const values = Object.fromEntries(fields.map(field => [field.item.key, read(field)]));
        let count = 0, errors = 0;
        for (const field of fields) {
            const { item, input, row, feedback, reset, undo } = field;
            const value = values[item.key];
            field.changed = value !== item.value;
            field.invalid = !Number.isFinite(value) || value < item.min || value > item.max;
            if (field.changed) count++;
            if (field.invalid) errors++;
            input.disabled = !canEdit || Boolean(busy);
            input.setAttribute('aria-invalid', String(field.invalid));
            row.classList.toggle('is-changed', field.changed);
            const unitEl = row.querySelector('.runtime-value .runtime-unit');
            const unitText = input.type === 'checkbox' ? format(item, value) : units[item.unit] || '';
            unitEl.textContent = unitText;
            unitEl.hidden = !unitText;
            reset.hidden = !canEdit;
            reset.disabled = Boolean(busy) || value === item.defaultValue;
            undo.hidden = !canEdit || !field.changed;
            undo.disabled = Boolean(busy);
            let message = field.changed ? format(item, item.value) + ' → ' + format(item, value) : '';
            let tone = field.changed ? 'changed' : '';
            if (field.invalid) {
                tone = 'error';
                message = '请输入有效数值，范围 ' + field.range;
                if (item.unit === 'bytes') message += '，换算后须为整数个字节';
                if (item.unit === 'ms') message += '，最多三位小数';
            } else if (item.key === 'context_reserved_output_tokens' && values.model_context_window_tokens > 0 &&
                value > Math.max(512, Math.floor(values.model_context_window_tokens * 0.75))) {
                tone = 'warning';
                message += (message ? ' · ' : '') + '按当前全局窗口计算，实际输出预留会被限制。';
            } else if (item.key === 'rag_top_k_max' && value > values.rag_candidate_limit_max) {
                tone = 'warning';
                message += (message ? ' · ' : '') + '引用上限高于候选片段上限，请核对检索设置。';
            }
            feedback.hidden = !message;
            feedback.dataset.tone = tone;
            feedback.textContent = message;
        }
        byId('runtime-count').textContent = String(count);
        byId('runtime-changes')?.closest('.runtime-filter-chip')?.classList.toggle('has-changes', count > 0);
        const discard = byId('runtime-discard');
        discard.hidden = !count || !canEdit;
        discard.disabled = Boolean(busy);
        const save = byId('runtime-settings-page-save');
        save.classList.toggle('hidden', !canEdit);
        save.disabled = !count || Boolean(errors || busy) || !canEdit;
        save.textContent = busy === 'save' ? '保存中…' : count ? '保存更改（' + count + '）' : '保存更改';
        byId('runtime-settings-page-refresh').disabled = Boolean(busy);
        const progress = busy === 'save' ? '保存中…' : busy === 'refresh' ? '刷新中…' : '';
        const statusEl = root.querySelector('[data-runtime-status]');
        statusEl.dataset.state = progress ? 'busy' : errors ? 'error' : count ? 'dirty' : canEdit ? 'ready' : 'readonly';
        statusEl.textContent = progress || (errors ? errors + ' 项输入有误，请按提示修正' :
            count ? '将保存全部分类中已修改的 ' + count + ' 项' :
            [canEdit ? '保存后应用于全站' : '只读 · 仅系统最高管理员可修改', lastSaved].filter(Boolean).join(' · '));
        filter();
    }

    function discard() {
        if (!root || busy) return;
        fields.forEach(field => fill(field, field.item.value));
        byId('runtime-changes').checked = false;
        update();
    }

    async function confirmDiscard() {
        if (!isDirty()) return true;
        if (busy) return false;
        const accepted = await window.Pivot.legacy.showConfirm('放弃未保存的更改？', '所有分类中的参数将恢复到上次保存的值。');
        if (accepted) discard();
        return accepted;
    }

    function bind() {
        const search = byId('runtime-search');
        search.addEventListener('input', filter);
        byId('runtime-changes').addEventListener('change', filter);
        byId('runtime-category').addEventListener('change', event => select(Number(event.target.value)));
        byId('runtime-clear').addEventListener('click', () => { select(active); search.focus(); });
        byId('runtime-discard').addEventListener('click', confirmDiscard);
        root.addEventListener('input', event => {
            if (event.target.matches('[data-runtime-key]')) update();
        });
        root.addEventListener('toggle', event => {
            if (event.target.matches('details')) window.Pivot.moduleApi('settings.scale').scheduleSettingsWorkspaceScale?.();
        }, true);
    }

    function clearPrivateInputs() {
        window.Pivot.moduleApi('settings.stealth').clearSecret?.();
        if (!byId('skill-signing-import-key-id')) return;
        byId('skill-signing-import-key-id').value = '';
        byId('skill-signing-import-private-key').value = '';
    }

    function resetAccount() {
        clearPrivateInputs();
        window.Pivot.legacy.currentRuntimeConfig = {};
        if (!root) return;
        fields = [];
        groups = [];
        owner = null;
        busy = '';
        root.querySelector('.runtime-layout').hidden = true;
        byId('runtime-discard').hidden = true;
        byId('runtime-settings-page-save').disabled = true;
        byId('runtime-settings-page-refresh').disabled = false;
        root.querySelector('[data-runtime-status]').textContent = '正在读取运行配置…';
    }

    function render(config, hint, force = false) {
        const panel = byId('tab-content-global-params');
        if (!panel) return;
        if (root !== panel) {
            root = panel;
            bind();
        }
        if (!force && editable() && (isDirty() || busy)) return;
        const items = new Map((config?.items || []).map(item => [item.key, item]));
        const layout = root.querySelector('.runtime-layout');
        if (!items.size) {
            resetAccount();
            root.querySelector('[data-runtime-status]').textContent = '参数不可用，请检查权限或刷新重试。';
            return;
        }
        if (owner !== account() || !isSuperAdminUser()) clearPrivateInputs();
        if (owner !== account()) {
            active = 0;
            byId('runtime-search').value = '';
            byId('runtime-changes').checked = false;
        }
        owner = account();
        const nav = root.querySelector('.runtime-nav');
        const dropdown = byId('runtime-category');
        nav.replaceChildren();
        const results = new Option('筛选结果', '');
        results.disabled = true;
        dropdown.replaceChildren(results);
        let independentDividerAdded = false;
        groups = [...root.querySelectorAll('.runtime-group')].map((section, index) => {
            const title = section.querySelector('h4').textContent;
            const isIndependent = section.classList.contains('runtime-independent');
            if (isIndependent && !independentDividerAdded) {
                independentDividerAdded = true;
                const divider = document.createElement('span');
                divider.className = 'runtime-nav-divider';
                divider.setAttribute('aria-hidden', 'true');
                divider.textContent = '独立操作';
                nav.append(divider);
            }
            const button = document.createElement('button');
            button.type = 'button';
            button.className = isIndependent ? 'btn-secondary is-independent' : 'btn-secondary';
            const labelSpan = document.createElement('span');
            labelSpan.className = 'runtime-nav-label';
            labelSpan.textContent = title;
            const badgeSpan = document.createElement('span');
            badgeSpan.className = 'runtime-nav-badge';
            button.append(labelSpan, badgeSpan);
            button.addEventListener('click', () => select(index));
            nav.append(button);
            dropdown.add(new Option(title, String(index)));
            const rows = [];
            for (const input of section.querySelectorAll('[data-runtime-key]')) {
                const item = items.get(input.dataset.runtimeKey);
                input.closest('.runtime-row')?.replaceWith(input);
                input.hidden = !item;
                if (item) rows.push(makeField(input, item, hint(item)));
            }
            const keywords = section.classList.contains('runtime-independent')
                ? (section.querySelector('p').textContent + ' ' + [...section.querySelectorAll('label, summary')].map(el => el.textContent).join(' ')).toLowerCase() : '';
            return { section, title, button, rows, keywords };
        });
        fields = groups.flatMap(group => group.rows);
        root.querySelectorAll('.runtime-private').forEach(section => { section.hidden = !editable(); });
        root.querySelector('.runtime-readonly').hidden = editable();
        const timestamp = config.items.map(item => item.updatedAt).filter(Boolean).sort().pop();
        lastSaved = timestamp ? '最近更新 ' + timestamp : '';
        layout.hidden = false;
        if (force) byId('runtime-changes').checked = false;
        update();
    }

    function collect(panel) {
        if (!editable() || panel !== root || busy) return {};
        update();
        const invalid = fields.find(field => field.invalid);
        if (invalid) {
            select(groups.findIndex(group => group.rows.includes(invalid)));
            invalid.input.focus();
            return {};
        }
        return Object.fromEntries(fields.filter(field => field.changed).map(field => [field.item.key, read(field)]));
    }

    function containsLoadedFields(config) {
        const keys = new Set(config?.items?.map(item => item.key));
        return keys.size > 0 && fields.every(field => keys.has(field.item.key));
    }

    function setBusy(message) {
        busy = message;
        if (root) update();
    }

    window.Pivot.exposeModule('settings.runtime', {
        render, isDirty, discard, confirmDiscard, collect, setBusy, resetAccount, clearPrivateInputs, containsLoadedFields,
        isBusy: () => Boolean(busy), isRefreshing: () => busy === 'refresh'
    });
})();
