(function () {
    'use strict';
    let state, helpers, bound = false, catalog = null, preview = null, previewButton = null;
    const byId = id => document.getElementById(id);
    function node(tag, className = '', text = '') { const item = document.createElement(tag); if (className) item.className = className; if (text) item.textContent = text; return item; }
    function svgIcon(paths, size = 18) {
        const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        el.setAttribute('width', String(size)); el.setAttribute('height', String(size));
        el.setAttribute('viewBox', '0 0 24 24'); el.setAttribute('fill', 'none');
        el.setAttribute('stroke', 'currentColor'); el.setAttribute('stroke-width', '2');
        el.setAttribute('stroke-linecap', 'round'); el.setAttribute('stroke-linejoin', 'round');
        for (const [tag, attrs] of paths) {
            const child = document.createElementNS('http://www.w3.org/2000/svg', tag);
            for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v);
            el.appendChild(child);
        }
        return el;
    }
    function action(label, operation, primary = false) { const button = node('button', primary ? 'btn-primary' : 'btn-secondary', label); button.type = 'button'; button.addEventListener('click', () => Promise.resolve(operation()).catch(showError)); return button; }
    function showError(error) { const message = error.message || '模板操作失败，请重试。'; const status = byId('presentation-catalog-status'); if (status) status.textContent = message; helpers.toast(message, 'error'); }
    const legacy = template => ['business-blue', 'forest-green'].includes(template.id);
    function createChoices(templates) { return templates.filter(item => !legacy(item) || item.id === state.active?.template?.id); }
    function populate(select, selected = '') {
        select.replaceChildren();
        const groups = [['用途模板', item => item.ownerType === 'system' && !legacy(item)], ['单位与个人模板', item => item.ownerType !== 'system'], ['历史主题配色', legacy]];
        for (const [name, match] of groups) {
            const choices = state.templates.filter(item => match(item) && (!legacy(item) || item.id === selected));
            if (!choices.length) continue;
            const group = node('optgroup'); group.label = name; choices.forEach(template => group.appendChild(new Option(template.name, template.id))); select.appendChild(group);
        }
        if (selected) select.value = selected;
        if (!select.value && select.options.length) select.value = select.options[0].value;
    }
    async function free() {
        if (typeof helpers.openCreationMode === 'function') return helpers.openCreationMode();
        helpers.openCreateModal('executive-clean');
    }
    async function preserve() {
        const { engine } = await helpers.requestJson('/api/apps/presentations/master/info');
        if (engine.enabled && engine.generationReady !== false) return window.Pivot.moduleApi('apps.presentations.master').open({ operation: 'edit_native', profile: 'default', template: null });
        return window.Pivot.moduleApi('apps.presentations.native').open();
    }
    function updateTabs(activeGroup) {
        byId('presentation-catalog-tabs')?.querySelectorAll('.presentation-catalog-tab').forEach(tab => {
            tab.classList.toggle('is-active', tab.dataset.catalogGroup === activeGroup);
        });
    }
    function ensureModal() {
        if (byId('presentation-catalog-modal')) return;
        const overlay = node('div', 'modal-overlay hidden'); overlay.id = 'presentation-catalog-modal';
        // 模板弹窗仅允许通过关闭按钮或选用模板关闭，点击弹窗外遮罩层不关闭。
        overlay.addEventListener('click', event => {
            if (event.target === overlay) event.stopPropagation();
        });
        const modal = node('section', 'workspace-modal presentation-catalog-dialog');
        modal.id = 'presentation-catalog-dialog';
        modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', '演示模板库');

        const head = node('div', 'presentation-create-dialog-head');
        const titleRow = node('div', 'presentation-create-dialog-title-row');
        const titleGroup = node('div', 'presentation-create-dialog-title-group');
        titleGroup.append(
            node('h3', '', '演示模板库'),
            node('p', '', '内置标准模板、单位品牌规范与制作主题；支持按模板直接创建或套用到当前文稿。')
        );
        const closeBtn = node('button', 'btn-secondary workspace-modal-close', '关闭');
        closeBtn.type = 'button'; closeBtn.setAttribute('aria-label', '关闭');
        closeBtn.addEventListener('click', closeCatalog);
        modal.addEventListener('keydown', event => {
            if (event.key === 'Escape' && preview) {
                event.preventDefault();
                event.stopPropagation();
                closePreview(true);
            }
        });
        titleRow.append(titleGroup, closeBtn);
        head.appendChild(titleRow);

        const body = node('div', 'workspace-modal-body presentation-catalog-body-wrap'); body.id = 'presentation-catalog-list';

        const tip = node('div', 'presentation-catalog-tip');
        tip.append(
            svgIcon([['circle', { cx: '12', cy: '12', r: '10' }], ['line', { x1: '12', y1: '16', x2: '12', y2: '12' }], ['line', { x1: '12', y1: '8', x2: '12.01', y2: '8' }]], 15),
            node('span', '', '选用前可点击「预览」查看版式或风格示例。单位模板用来统一品牌与版式，历史主题可在对应分类中查看。')
        );
        body.appendChild(tip);

        const tabs = node('div', 'presentation-catalog-tabs');
        tabs.id = 'presentation-catalog-tabs';
        const tabDefs = [
            ['all', '全部模板'],
            ['organization', '单位与个人'],
            ['starter', '通用用途'],
            ['engine', 'PPT Master'],
            ['theme', '历史主题']
        ];
        tabDefs.forEach(([val, label]) => {
            const tab = node('button', 'presentation-catalog-tab' + (val === 'all' ? ' is-active' : ''), label);
            tab.type = 'button';
            tab.dataset.catalogGroup = val;
            tab.addEventListener('click', () => {
                const filter = byId('presentation-catalog-filter');
                if (filter) { filter.value = val; filter.dispatchEvent(new Event('change')); }
            });
            tabs.appendChild(tab);
        });

        const bar = node('div', 'presentation-catalog-toolbar');
        const filter = node('select', 'form-input presentation-catalog-filter-hidden');
        filter.id = 'presentation-catalog-filter'; filter.setAttribute('aria-label', '模板来源');
        for (const [value, label] of Object.entries({ all: '全部模板', organization: '单位与个人', starter: '通用用途', engine: 'PPT Master', theme: '历史主题配色' })) {
            filter.appendChild(new Option(label, value));
        }
        filter.addEventListener('change', () => {
            updateTabs(filter.value);
            render();
        });

        const actionsWrap = node('div', 'presentation-catalog-toolbar-actions');

        const searchWrap = node('div', 'presentation-catalog-search-wrap');
        searchWrap.appendChild(svgIcon([['circle', { cx: '11', cy: '11', r: '8' }], ['line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' }]], 14));
        const search = node('input', 'form-input presentation-catalog-search-input');
        search.id = 'presentation-catalog-search'; search.type = 'search'; search.placeholder = '搜索模板名称或用途…'; search.setAttribute('aria-label', '搜索模板');
        search.addEventListener('input', render);
        searchWrap.appendChild(search);

        const file = node('input', 'hidden'); file.type = 'file'; file.accept = '.pptx,.json'; file.id = 'presentation-catalog-import-file';
        const upload = action('+ 导入单位模板', () => file.click(), true);
        upload.id = 'presentation-catalog-import';
        upload.setAttribute('aria-label', '导入单位模板');
        upload.classList.add('hidden', 'btn-primary', 'presentation-catalog-import-btn');
        file.addEventListener('change', async () => {
            if (!file.files?.[0]) return; upload.disabled = true;
            try {
                await helpers.importTemplate(file.files[0]);
                await helpers.reloadTemplates();
                catalog = await helpers.requestJson('/api/apps/presentations/template-catalog');
                render();
                helpers.toast('单位模板导入成功。');
            } catch (error) { showError(error); }
            finally { upload.disabled = false; file.value = ''; }
        });

        actionsWrap.append(searchWrap, upload);
        bar.append(tabs, actionsWrap, file, filter);

        const status = node('p', 'presentation-empty-note presentation-catalog-status');
        status.id = 'presentation-catalog-status'; status.setAttribute('aria-live', 'polite');

        const scroll = node('div', 'table-container presentation-catalog-table-wrap');
        const table = node('table', 'data-table compact-table presentation-catalog-table');
        const headRow = node('tr'), thead = node('thead'), tbody = node('tbody');
        tbody.id = 'presentation-catalog-body';
        const headers = [
            { title: '序号', className: 'presentation-catalog-seq-th' },
            { title: '模板名称', className: 'presentation-catalog-name-th' },
            { title: '说明', className: 'presentation-catalog-desc-th' },
            { title: '来源', className: 'presentation-catalog-source-th' },
            { title: '版本', className: 'presentation-catalog-version-th' },
            { title: '可用方式', className: 'presentation-catalog-supported-th' },
            { title: '操作', className: 'presentation-catalog-controls-th text-center' }
        ];
        for (const h of headers) headRow.appendChild(node('th', h.className, h.title));
        thead.appendChild(headRow); table.append(thead, tbody); scroll.appendChild(table);

        const emptyBox = node('div', 'presentation-catalog-empty hidden');
        emptyBox.id = 'presentation-catalog-empty';

        body.append(bar, status, scroll, emptyBox);
        modal.append(head, body);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
    }
    function closePreview(restoreFocus = false) {
        if (!preview) return;
        preview.close(); preview = null;
        byId('presentation-catalog-list').classList.remove('hidden');
        if (restoreFocus) previewButton?.focus();
        previewButton = null;
    }
    function closeCatalog() {
        closePreview();
        byId('presentation-catalog-modal').classList.add('hidden');
    }
    function templateActions(template, inPreview = false) {
        const buttons = node('div', 'presentation-catalog-actions');
        if (template.supportedEngines.includes('structured')) {
            buttons.appendChild(action(state.active ? '应用到当前文稿' : '按此模板创建', () => use(template), true));
            if (!state.active) buttons.appendChild(action('创建模板封面', () => use(template, 'structured', true)));
        }
        if (template.supportedEngines.includes('master')) {
            if (inPreview && template.native?.alternative) {
                const alternative = catalog.templates.find(item => item.id === template.native.alternative);
                if (alternative) {
                    buttons.appendChild(node('span', 'presentation-catalog-template-desc', '此风格仅用于专用制作。'));
                    buttons.appendChild(action('预览替代模板', () => showPreview(alternative, previewButton)));
                }
            }
            const button = action(template.ownerType === 'engine' ? '使用此制作模板' : '保留单位模板设计', () => use(template, 'master'), template.ownerType === 'engine');
            button.disabled = !catalog.engine.enabled || catalog.engine.generationReady === false;
            if (button.disabled) button.title = catalog.engine.generationReady === false ? '请更新独立PPT制作镜像。' : catalog.engine.message;
            buttons.appendChild(button);
            if (button.disabled && inPreview) {
                const fallback = action('改用可编辑汇报', () => {
                    closeCatalog(); helpers.openCreationMode();
                    helpers.toast('请在大纲确认页选择文稿模板，专用风格会保留在模板库中。', 'info');
                });
                fallback.title = '可编辑汇报使用独立的文稿模板，可同时导出多种格式。';
                buttons.appendChild(fallback);
            }
        }
        return buttons;
    }
    function showPreview(template, trigger) {
        closePreview();
        preview = window.Pivot.moduleApi('apps.presentations.templatePreview').openCatalogPreview({
            template, request: apiFetch, node, actions: templateActions(template, true), back: () => closePreview(true)
        });
        previewButton = trigger;
        byId('presentation-catalog-list').classList.add('hidden');
        byId('presentation-catalog-dialog').appendChild(preview.section);
        preview.start();
    }
    async function use(template, engine = 'structured', blank = false) {
        if (engine === 'master' && (!catalog.engine.enabled || catalog.engine.generationReady === false)) {
            throw new Error(catalog.engine.generationReady === false ? '请更新独立PPT制作镜像。' : catalog.engine.message);
        }
        if (state.dirty && !await helpers.flush()) return;
        closeCatalog();
        if (engine === 'master') {
            return window.Pivot.moduleApi('apps.presentations.master').open({ operation: template.ownerType === 'engine' ? 'generate' : 'edit_native', profile: 'default',
                template: template.ownerType === 'engine' ? { type: 'runtime', id: template.id, name: template.name, description: template.description || '', version: template.version || '', kind: template.kind || 'style' } : { type: 'organization', id: template.id, version: template.version, name: template.name, description: template.description || '' } });
        }
        if (state.active) return helpers.applyTemplate(template.id);
        if (blank) return helpers.createBlank(template.id);
        helpers.openCreateModal(template.id);
    }
    function render() {
        const host = byId('presentation-catalog-body');
        if (!host || !catalog) return;
        host.replaceChildren();
        const group = byId('presentation-catalog-filter')?.value || 'all';
        const query = (byId('presentation-catalog-search')?.value || '').trim().toLowerCase();
        updateTabs(group);

        if (catalog.templates) {
            byId('presentation-catalog-tabs')?.querySelectorAll('.presentation-catalog-tab').forEach(tab => {
                const g = tab.dataset.catalogGroup;
                let count = 0;
                if (g === 'all') count = catalog.templates.filter(item => !item.legacyTheme).length;
                else if (g === 'organization') count = catalog.templates.filter(item => item.catalogGroup === 'organization').length;
                else if (g === 'starter') count = catalog.templates.filter(item => item.catalogGroup === 'starter').length;
                else if (g === 'engine') count = catalog.templates.filter(item => item.catalogGroup === 'engine').length;
                else if (g === 'theme') count = catalog.templates.filter(item => item.catalogGroup === 'theme').length;
                const labels = { all: '全部模板', organization: '单位与个人', starter: '通用用途', engine: 'PPT Master', theme: '历史主题' };
                tab.textContent = `${labels[g] || g} (${count})`;
            });
        }

        const choices = catalog.templates.filter(item => (group === 'all' ? !item.legacyTheme : item.catalogGroup === group) && `${item.name} ${item.description || ''}`.toLowerCase().includes(query));
        const status = byId('presentation-catalog-status');
        const tableWrap = document.querySelector('.presentation-catalog-table-wrap');
        const emptyBox = byId('presentation-catalog-empty');

        if (choices.length) {
            if (tableWrap) tableWrap.classList.remove('hidden');
            if (emptyBox) emptyBox.classList.add('hidden');
            if (status) status.textContent = `${choices.length}个可见模板。PPT Master模板通过完整制作流程使用；单位PPTX模板可选择保留原稿设计。`;
            for (let i = 0; i < choices.length; i++) {
                const template = choices[i];
                const tr = node('tr');
                const seq = node('td', 'presentation-catalog-seq-cell', String(i + 1));
                const name = node('td', 'presentation-catalog-name-cell', template.name);
                name.title = template.name;

                const desc = node('td', 'presentation-catalog-desc-cell', template.description || '—');
                desc.title = template.description || template.name;

                const source = node('td', 'presentation-catalog-source-cell');
                const badgeClass = template.sourceLabel === '内置' ? 'is-system' : template.sourceLabel === 'PPT Master' ? 'is-engine' : 'is-org';
                const badge = node('span', 'presentation-source-badge ' + badgeClass, template.sourceLabel);
                source.appendChild(badge);

                const version = node('td', 'presentation-catalog-version-cell', String(template.version));

                const supported = node('td', 'presentation-catalog-supported-cell');
                if (template.supportedEngines.includes('structured')) {
                    supported.textContent = '在线编辑';
                }
                if (template.supportedEngines.includes('master')) {
                    supported.textContent += (supported.textContent ? '、' : '') + '完整制作';
                }

                const controls = node('td', 'presentation-catalog-controls-cell text-center');
                const buttons = templateActions(template);
                const previewAction = action('预览', () => showPreview(template, previewAction));
                previewAction.setAttribute('aria-label', '预览 ' + template.name);
                buttons.prepend(previewAction);
                controls.appendChild(buttons);
                tr.append(seq, name, desc, source, version, supported, controls);
                host.appendChild(tr);
            }
        } else {
            if (tableWrap) tableWrap.classList.add('hidden');
            if (emptyBox) {
                emptyBox.classList.remove('hidden');
                emptyBox.replaceChildren();
                const icon = svgIcon([['path', { d: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z' }]], 38);
                const title = node('h4', 'presentation-empty-title', group === 'organization' ? '暂无单位与个人模板' : '当前没有匹配模板');
                const desc = node('p', 'presentation-empty-desc', group === 'organization' ? '单位规范模板由管理员导入和发布后全员可见，支持锁定统一品牌标识、规范字体与版式。' : '请尝试切换其他分类或清除搜索关键词。');
                emptyBox.append(icon, title, desc);
                if (group === 'organization' && catalog.canManageTemplates) {
                    const uploadBtn = action('立即导入单位模板', () => byId('presentation-catalog-import-file')?.click(), true);
                    emptyBox.appendChild(uploadBtn);
                }
            }
            if (status) status.textContent = '当前没有匹配模板。单位模板由管理员导入和发布后显示。';
        }
    }
    async function open(group = 'all') {
        ensureModal(); closePreview(); byId('presentation-catalog-modal').classList.remove('hidden');
        const status = byId('presentation-catalog-status');
        if (status) status.textContent = '正在加载当前账号可用模板。';
        const filter = byId('presentation-catalog-filter');
        if (filter) filter.value = group;
        updateTabs(group);
        catalog = await helpers.requestJson('/api/apps/presentations/template-catalog');
        const activeGroup = filter?.value || group;
        updateTabs(activeGroup);
        byId('presentation-catalog-import').classList.toggle('hidden', !catalog.canManageTemplates);
        render();
    }
    function bind(currentState, currentHelpers) {
        state = currentState; helpers = currentHelpers; if (bound) return; bound = true;
        document.addEventListener('click', event => {
            if (event.target.closest?.('[data-presentation-catalog-open]')) void open(event.target.closest('[data-presentation-catalog-open]').dataset.presentationCatalogOpen || 'all').catch(showError);
            if (event.target.closest?.('[data-presentation-preserve]')) void preserve().catch(error => helpers.toast(error.message, 'error'));
        });
    }
    window.Pivot.exposeModule('apps.presentations.catalog', { bind, open, free, populate, createChoices });
})();
