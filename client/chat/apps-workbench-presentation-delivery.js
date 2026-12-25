(function () {
    'use strict';
    const api = '/api/apps/presentations';
    const jobs = api + '/delivery/jobs';
    const byId = id => document.getElementById('presentation-' + id);
    const node = (tag, className = '', text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
    const stages = { outline: '大纲', template: '模板预检', model: '模型调用', layout: '页面排版', write: '逐批保存', validation: '校验', export: '导出', readback: '成品回读', cancel: '停止' };
    const names = { native: '可编辑汇报', master: '专用风格', outline: '大纲生成', guided: '智能制作', standard: '标准制作',
        builtin: '内置模板', organization: '单位或个人模板', topic: '主题', text: '文字材料', file: '文件材料',
        complete: '完成', failed: '失败', review: '待核对', partial: '部分草稿', confirm: '待确认拆页', cancelled: '取消',
        timeout: '超时', unsupported: '模板不支持', working: '制作中' };
    const wait = ms => new Promise(resolve => window.setTimeout(resolve, ms));

    function metrics(list, rows = []) {
        const seconds = times => times?.map(value => Math.round(value) + ' 秒').join(' / ') || '暂无记录';
        for (const path of ['native', 'master']) {
            const samples = rows.filter(item => item.path === path);
            const total = field => samples.reduce((sum, sample) => sum + Number(sample[field]), 0);
            const eligible = total('eligible');
            if (!eligible) continue;
            const rate = field => (100 * total(field) / eligible).toFixed(1) + '%';
            list.append(node('p', 'presentation-ai-note', names[path] + ' · 计入 ' + eligible + ' 份，齐稿率 '
                + rate('drafts') + '，正式 PPTX 交付率 ' + rate('deliveries') + '。'));
        }
        for (const item of rows) {
            const row = node('div', 'presentation-issue');
            const label = [names[item.path], names[item.template_kind], item.pages + ' 页', names[item.material_kind], stages[item.stage], names[item.outcome]].filter(Boolean);
            row.append(node('strong', '', label.join(' · ')), node('span', '', '样本 ' + item.samples + '，计入统计 ' + item.eligible
                + '，齐稿 ' + item.drafts + '，PPTX 交付 ' + item.deliveries + '。中位数 / P95 · 确认至齐稿 ' + seconds(item.draft_seconds)
                + '，确认至交付 ' + seconds(item.delivery_seconds) + '，提交至交付 ' + seconds(item.total_seconds)
                + '。平均用量 ' + (item.mean_tokens == null ? '未记录' : Math.round(item.mean_tokens)) + '，平均改动 ' + Number(item.mean_edited_pages).toFixed(1) + ' 页。'));
            list.append(row);
        }
    }

    function bind(state, helpers) {
        const { requestJson, jsonOptions, toast, editorTarget, activeSlide, flush } = helpers;
        const mode = byId('delivery-mode'), template = byId('delivery-template');
        const error = reason => { if (reason?.name !== 'AbortError') toast(reason.message, 'error'); };
        let modal, sequence = 0, pending, picker = null;
        const dialogs = new Set();
        const action = (label, fn, primary = false) => {
            const button = node('button', primary ? 'btn-primary' : 'btn-secondary', label);
            button.type = 'button';
            button.onclick = () => {
                button.disabled = true;
                Promise.resolve().then(fn).catch(error).finally(() => { button.disabled = false; });
            };
            return button;
        };
        function leave() {
            sequence++;
            pending = null;
            for (const box of dialogs) box.close();
            modal = null;
        }
        function dialog(title, dispose, wide = false, parent = null) {
            if (!parent) for (const open of dialogs) open.close();
            const box = modal = node('dialog', 'workspace-modal presentation-delivery-dialog' + (wide ? ' is-wide' : ''));
            dialogs.add(box);
            box.setAttribute('aria-label', title);
            const header = node('div', 'workspace-modal-header');
            const body = node('div', 'workspace-modal-body workspace-scroll-content');
            const footer = node('div', 'workspace-modal-footer workspace-toolbar');
            const close = action('关闭', () => box.close());
            close.classList.add('workspace-modal-close');
            header.append(node('h3', '', title), close);
            box.append(header, body, footer);
            box.addEventListener('close', () => {
                dispose?.();
                dialogs.delete(box);
                box.remove();
                if (modal === box) modal = parent?.open ? parent : null;
            }, { once: true });
            document.body.append(box);
            box.showModal();
            return { box, body, footer };
        }
        function changeMode() {
            const enabled = mode.value === 'native';
            const formats = byId('delivery-formats');
            formats.classList.toggle('hidden', !enabled);
            byId('delivery-template-field').classList.toggle('hidden', !enabled);
            byId('create-master-template').closest('label').classList.toggle('hidden', enabled);
            byId('outline-master-model').closest('label').classList.toggle('hidden', enabled);
            mode.closest('.presentation-outline-config-grid').classList.toggle('is-specialized', !enabled);
            const selected = [...formats.querySelectorAll('input:checked')].map(item => item.value);
            byId('delivery-hint').textContent = !enabled ? '按所选风格逐页制作，完成后可编辑原稿。'
                : !selected.length ? '仅保存可编辑初稿，稍后可从工作台导出。'
                    : selected.includes('html') ? '网页支持离线翻页、图表筛选和逐步展开。PPTX 与 PDF 保留完整静态视图。'
                        : '可同时选择多种格式。取消全部勾选后仅保存初稿，拆页前会请你确认。';
        }
        function templateSwatches(item) {
            const def = item?.definition || item || {};
            const colors = def.theme?.colors || item?.theme?.colors || {};
            const css = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
            const token = name => css?.getPropertyValue(name)?.trim() || '';
            return {
                bg: colors.background || token('--surface-subtle'),
                primary: colors.primary || token('--primary'),
                secondary: colors.secondary || colors.primary || token('--primary'),
                accent: colors.accent || token('--warning'),
                text: colors.text || token('--text-main')
            };
        }
        function makeSwatchBar(item, compact = false) {
            const c = templateSwatches(item);
            if (compact) {
                const bar = node('span', 'presentation-tpl-swatch is-compact');
                bar.setAttribute('aria-hidden', 'true');
                const p = node('i'); p.style.background = c.primary;
                const a = node('i'); a.style.background = c.accent;
                const bg = node('i'); bg.style.background = c.bg;
                bar.append(p, a, bg);
                return bar;
            }
            const slide = node('span', 'presentation-tpl-preview');
            slide.setAttribute('aria-hidden', 'true');
            slide.style.background = c.bg;
            const spine = node('span', 'presentation-tpl-preview-spine');
            spine.style.background = c.primary;
            const body = node('span', 'presentation-tpl-preview-body');
            const accent = node('i', 'presentation-tpl-preview-accent');
            accent.style.background = c.accent;
            const line1 = node('i', 'presentation-tpl-preview-line is-title');
            line1.style.background = c.text;
            const line2 = node('i', 'presentation-tpl-preview-line is-sub');
            line2.style.background = c.text;
            body.append(accent, line1, line2);
            slide.append(spine, body);
            return slide;
        }
        function closePicker(restoreFocus = false) {
            if (!picker || picker.menu.classList.contains('hidden')) return;
            picker.menu.classList.add('hidden');
            picker.menu.style.maxHeight = '';
            picker.menu.style.overflowY = '';
            picker.trigger.setAttribute('aria-expanded', 'false');
            picker.root.classList.remove('is-open');
            if (restoreFocus) picker.trigger.focus();
        }
        function renderPickerState() {
            if (!picker) return;
            const current = state.templates.find(item => item.id === template.value);
            picker.triggerContent.replaceChildren();
            if (current) picker.triggerContent.append(makeSwatchBar(current, true));
            picker.triggerContent.append(node('span', 'presentation-tpl-trigger-name', current?.name || '选择模板'));
            picker.menu.querySelectorAll('[role="option"]').forEach(opt => {
                const active = opt.dataset.templateId === template.value;
                opt.setAttribute('aria-selected', active ? 'true' : 'false');
                opt.classList.toggle('is-selected', active);
            });
        }
        function ensurePicker() {
            if (picker) return picker;
            const root = node('div', 'presentation-tpl-picker');
            const trigger = node('button', 'form-input presentation-tpl-trigger');
            trigger.type = 'button';
            trigger.setAttribute('aria-haspopup', 'listbox');
            trigger.setAttribute('aria-expanded', 'false');
            trigger.setAttribute('aria-label', '选择文稿模板');
            const triggerContent = node('span', 'presentation-tpl-trigger-content');
            const caret = node('span', 'presentation-tpl-caret');
            caret.setAttribute('aria-hidden', 'true');
            trigger.append(triggerContent, caret);
            const menu = node('div', 'presentation-tpl-menu hidden');
            menu.setAttribute('role', 'listbox');
            menu.setAttribute('aria-label', '文稿模板列表');
            root.append(trigger, menu);
            template.parentNode.insertBefore(root, template);
            template.classList.add('hidden');
            template.setAttribute('aria-hidden', 'true');
            template.tabIndex = -1;
            const openPicker = () => {
                const rect = trigger.getBoundingClientRect();
                const spaceBelow = window.innerHeight - rect.bottom;
                const openAbove = spaceBelow < 240 && rect.top > spaceBelow;
                menu.classList.toggle('is-above', openAbove);
                menu.classList.toggle('is-align-left', rect.right < 620);
                menu.style.maxHeight = '';
                menu.style.overflowY = '';
                menu.classList.remove('hidden');
                const available = Math.max(180, (openAbove ? rect.top : spaceBelow) - 24);
                if (menu.scrollHeight > available) {
                    menu.style.maxHeight = Math.floor(available) + 'px';
                    menu.style.overflowY = 'auto';
                }
                trigger.setAttribute('aria-expanded', 'true');
                root.classList.add('is-open');
                const active = menu.querySelector('.is-selected') || menu.querySelector('[role="option"]');
                if (active) active.focus({ preventScroll: true });
            };
            trigger.addEventListener('click', () => {
                if (menu.classList.contains('hidden')) openPicker();
                else closePicker(false);
            });
            root.addEventListener('keydown', event => {
                if (event.key === 'Escape' && !menu.classList.contains('hidden')) {
                    event.preventDefault();
                    event.stopPropagation();
                    closePicker(true);
                    return;
                }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    const opts = [...menu.querySelectorAll('[role="option"]')];
                    if (!opts.length) return;
                    event.preventDefault();
                    if (menu.classList.contains('hidden')) { openPicker(); return; }
                    const idx = Math.max(0, opts.indexOf(document.activeElement));
                    const next = event.key === 'ArrowDown' ? (idx + 1) % opts.length : (idx - 1 + opts.length) % opts.length;
                    opts[next].focus();
                }
            });
            document.addEventListener('click', event => {
                if (picker && !picker.root.contains(event.target)) closePicker(false);
            });
            picker = { root, trigger, triggerContent, menu };
            return picker;
        }
        function rebuildPickerOptions() {
            const p = ensurePicker();
            p.menu.replaceChildren();
            const byTemplateId = new Map(state.templates.map(item => [item.id, item]));
            const groups = [...template.querySelectorAll('optgroup')];
            const renderGroup = (labelText, optionNodes) => {
                if (!optionNodes.length) return;
                if (labelText) p.menu.append(node('div', 'presentation-tpl-group-label', labelText));
                const grid = node('div', 'presentation-tpl-grid');
                for (const optNode of optionNodes) {
                    const tpl = byTemplateId.get(optNode.value);
                    const btn = node('button', 'presentation-tpl-option');
                    btn.type = 'button';
                    btn.setAttribute('role', 'option');
                    btn.dataset.templateId = optNode.value;
                    if (tpl) btn.append(makeSwatchBar(tpl, false));
                    const meta = node('span', 'presentation-tpl-option-meta');
                    meta.append(node('span', 'presentation-tpl-option-name', optNode.textContent || tpl?.name || optNode.value));
                    const tag = Array.isArray(tpl?.tags) && tpl.tags[0] ? String(tpl.tags[0]) : '';
                    if (tag) meta.append(node('span', 'presentation-tpl-option-tag', tag));
                    btn.append(meta);
                    btn.addEventListener('click', () => {
                        template.value = optNode.value;
                        template.dispatchEvent(new Event('change', { bubbles: true }));
                        renderPickerState();
                        closePicker(true);
                    });
                    grid.append(btn);
                }
                p.menu.append(grid);
            };
            if (groups.length) {
                groups.forEach(group => renderGroup(group.label, [...group.querySelectorAll('option')]));
            } else {
                renderGroup('', [...template.querySelectorAll('option')]);
            }
            renderPickerState();
        }
        function configure(request, native = true) {
            window.Pivot.moduleApi('apps.presentations.catalog').populate(template, request.templateId || 'executive-clean');
            rebuildPickerOptions();
            mode.value = native ? 'native' : 'master';
            changeMode();
        }
        template.addEventListener('change', renderPickerState);
        function choice() {
            if (mode.value !== 'native') return undefined;
            const selected = state.templates.find(item => item.id === template.value);
            if (!selected) throw new Error('请选择可用的文稿模板。');
            return { templateId: selected.id, templateVersion: selected.version,
                formats: [...byId('delivery-formats').querySelectorAll('input:checked')].map(input => input.value) };
        }
        mode.onchange = changeMode;
        byId('delivery-formats').onchange = changeMode;
        byId('delivery-preview').onclick = () => {
            const selected = state.templates.find(item => item.id === template.value);
            if (!selected) return;
            const preview = window.Pivot.moduleApi('apps.presentations.templatePreview').openCatalogPreview({
                template: selected, request: apiFetch, node, actions: node('div'), back: () => box.close()
            });
            const { box, body } = dialog('文稿模板', preview.close, true);
            body.append(preview.section);
            preview.start();
        };

        async function readFile(item, current, signal) {
            const path = '/api/agents/renditions/' + encodeURIComponent(item.renditionId);
            const { token } = await requestJson(path + '/download-token', { ...jsonOptions({}), signal });
            if (!current()) return;
            if (!token) throw new Error('文件暂不可用，请刷新交付记录后重试。');
            const response = await apiFetch(path + '/download?token=' + encodeURIComponent(token), { signal });
            if (!response.ok) throw new Error('文件暂不可用，请刷新交付记录后重试。');
            return response.blob();
        }
        async function previewPdf(item, record) {
            if (!record.current() || !record.box.open || modal !== record.box) return;
            const controller = new AbortController();
            const { signal } = controller;
            const { box, body, footer } = dialog('PDF 预览', () => controller.abort(), true, record.box);
            const current = () => box.open && modal === box && record.current() && !signal.aborted;
            const status = node('p', '', '正在加载 PDF…');
            status.setAttribute('role', 'status');
            body.append(status);
            const preview = window.Pivot.moduleApi('apps.pdfPreview');
            let blob;
            try {
                blob = await readFile(item, current, signal);
            } catch (reason) {
                if (current()) status.textContent = reason.message || '无法读取 PDF，请刷新交付记录后重试。';
                return;
            }
            if (!current()) return;
            try {
                await window.Pivot.loadScriptOnce('/chat/apps-workbench-presentation-document-preview.js');
                if (!current()) return;
                const pdf = await preview.load(blob, signal);
                if (!current()) return;
                let index = 0, rendering = false;
                const pager = window.Pivot.moduleApi('apps.presentations.documentPreview').createPager(box, node, delta => show(index + delta));
                footer.replaceWith(pager.footer);
                async function show(target) {
                    if (!current() || rendering || target < 0 || target >= pdf.numPages) return;
                    rendering = true;
                    index = target;
                    pager.update(index, pdf.numPages, record.title);
                    status.textContent = '正在加载第 ' + (index + 1) + ' 页…';
                    body.setAttribute('aria-busy', 'true');
                    try {
                        const canvas = await preview.renderPage(pdf, index + 1, Math.max(1200, body.clientWidth * window.devicePixelRatio),
                            'PDF 第 ' + (index + 1) + ' 页', signal);
                        if (!current()) return;
                        canvas.className = 'presentation-pdf-page';
                        body.replaceChildren(canvas);
                    } catch {
                        if (!current()) return;
                        status.textContent = '本页预览失败，可重试或返回交付记录下载 PDF。';
                        body.replaceChildren(status, action('重试预览', () => show(index)));
                    } finally {
                        body.removeAttribute('aria-busy');
                        rendering = false;
                    }
                }
                await show(0);
            } catch {
                if (current()) status.textContent = 'PDF 预览暂不可用，请关闭后重试或下载文件。';
            }
        }
        async function fileAction(item, preview, record) {
            const { box, title, current } = record;
            const target = () => current() && box.open && modal === box;
            if (!target()) return;
            const blob = await readFile(item, target);
            if (!target()) return;
            if (!preview) {
                helpers.presenter().downloadBlob(helpers.presenter().exportFilename(title, item.format), blob);
                return;
            }
            const html = await blob.text();
            if (!target()) return;
            const key = Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4))).join('-');
            const frame = node('iframe', 'presentation-web-preview');
            frame.title = '离线网页演示';
            frame.setAttribute('sandbox', 'allow-scripts');
            const ready = event => {
                if (!current() || !viewer.open || modal !== viewer || !frame.isConnected || event.source !== frame.contentWindow
                    || event.data?.type !== 'pivot-sandbox-ready' || event.data.token !== key) return;
                window.removeEventListener('message', ready);
                frame.contentWindow.postMessage({ type: 'pivot-sandbox-load', token: key, html }, '*');
            };
            const { body, box: viewer } = dialog('网页演示', () => window.removeEventListener('message', ready), true, box);
            window.addEventListener('message', ready);
            frame.src = '/common/sandbox-runner.html#' + key;
            body.append(frame);
        }
        function results(data, delivery) {
            const { body, box, footer } = delivery?.dialog || dialog('交付记录');
            const record = { box, title: data.title || (!delivery && state.active?.title) || '演示文稿',
                current: delivery?.current || editorTarget(false) };
            body.replaceChildren();
            footer.replaceChildren();
            if (delivery) {
                body.append(node('strong', '', record.title));
                footer.append(action('打开文稿', () => {
                    if (!record.current()) return;
                    box.close();
                    return delivery.openDraft(data.draftId);
                }, true));
            }
            if (data.status === 'review') {
                body.append(node('p', '', '初稿已保存。请补充依据，重新核对后再交付。'));
                if (!delivery) footer.append(action('补充材料与重新确认', () => { box.close(); return candidate('recheck'); }, true));
            }
            if (data.status === 'partial') body.append(node('p', '', '部分草稿已保存，可在工作台补齐缺页。'));
            if (data.status === 'complete') {
                const ready = data.files.filter(item => item.status === 'ready').length;
                const count = data.pageMap?.reduce((sum, page) => sum + page.count, 0) || data.files.find(item => item.checks?.slideCount)?.checks.slideCount;
                body.append(node('p', '', (count ? '已保存 ' + count + ' 页可编辑文稿。' : '文稿已保存。') + (data.files.length
                    ? '已交付 ' + ready + ' / ' + data.files.length + ' 个文件。' : '可从工作台导出文件。')));
            }
            for (const failure of data.failures || []) body.append(node('p', 'presentation-issue is-blocking', '第 ' + failure.page + ' 页 · ' + failure.message));
            if (data.files?.length) {
                const wrap = node('div', 'table-container workspace-table-wrap');
                const table = node('table', 'data-table compact-table presentation-delivery-table');
                table.setAttribute('aria-label', '交付文件');
                const head = table.createTHead().insertRow();
                for (const label of ['文件', '状态', '操作']) {
                    const column = node('th', label === '操作' ? 'text-center' : '', label);
                    column.scope = 'col';
                    head.append(column);
                }
                const rows = table.createTBody();
                for (const item of data.files) {
                    const row = rows.insertRow();
                    const format = item.format.toUpperCase();
                    const file = row.insertCell();
                    file.append(node('strong', '', format), node('span', 'presentation-delivery-version', '版本 ' + (item.version || data.baseVersion)));
                    const status = row.insertCell(), actions = node('div', 'workspace-toolbar');
                    row.insertCell().append(actions);
                    if (item.status === 'ready') {
                        const checked = item.checks?.status === 'passed';
                        status.append(node('span', 'presentation-deck-task-badge' + (checked ? ' is-passed' : ''), checked ? '核验通过' : '已生成'));
                        if (item.format === 'pdf') actions.append(action('预览 PDF', () => previewPdf(item, record)));
                        if (item.format === 'html') actions.append(action('预览网页', () => fileAction(item, true, record)));
                        actions.append(action('下载', () => fileAction(item, false, record)));
                    } else {
                        status.append(node('span', 'presentation-deck-task-badge is-blocked', (stages[item.stage] || '制作') + '失败'),
                            node('p', 'presentation-deck-task-msg', item.error?.message || '请稍后重试。'));
                        if (data.baseDigest) actions.append(action('仅重试 ' + format, async () => {
                            if (!record.current()) return;
                            if (delivery) return delivery.retry(item.format);
                            if (state.dirty || state.active?.version !== data.baseVersion || state.active?.contentDigest !== data.baseDigest) {
                                throw new Error('文稿已变化，请保存后从新版本导出。');
                            }
                            box.close();
                            await exportFiles([item.format]);
                        }));
                    }
                }
                wrap.append(table);
                body.append(wrap);
            } else if (!data.status) body.append(node('p', 'presentation-empty-note', '暂无交付文件。导出后可在这里查看和下载。'));
            if (data.pageMap) {
                const mapping = node('details', 'presentation-delivery-pages');
                mapping.append(node('summary', '', '查看大纲与实际页序'));
                let count = 0;
                data.pageMap.forEach((page, index) => {
                    const range = page.count ? '第 ' + (count + 1) + (page.count > 1 ? '–' + (count + page.count) : '') + ' 页' : '待补';
                    mapping.append(node('p', '', '大纲 ' + (index + 1) + ' · ' + page.title + ' → ' + range));
                    count += page.count;
                });
                body.append(mapping);
            }
        }
        async function monitor(task, signal, ticket) {
            if (!task) throw new Error('暂无交付记录，请先确认大纲。');
            const path = jobs + '/' + encodeURIComponent(task.id);
            const label = byId('outline-confirm-btn');
            pending = path;
            try {
                while (task.status === 'working') {
                    if (ticket !== sequence || signal?.aborted) return;
                    const { phase, page, completed, total, format } = task.progress || {};
                    const status = (stages[phase] || '准备制作') + (format ? ' ' + format.toUpperCase() : '') + (total ? ' ' + (page || completed || 0) + '/' + total : '');
                    if (label?.disabled) label.textContent = status;
                    if (modal?.open) modal.querySelector('[role="status"]')?.replaceChildren(status);
                    await wait(task.pollAfterMs || 1000);
                    if (ticket !== sequence || signal?.aborted) return;
                    ({ task } = await requestJson(path, { signal, cache: 'no-store' }));
                }
            } finally {
                if (ticket === sequence && pending === path) pending = null;
            }
            if (ticket !== sequence || signal?.aborted) return;
            if (task.status !== 'completed') throw new Error(task.error?.message || '交付已停止，请重新发起。');
            return task.result;
        }
        async function viewDelivery(openDraft, initial) {
            const ticket = ++sequence;
            const controller = new AbortController();
            const { signal } = controller;
            const panel = dialog('交付记录', () => controller.abort());
            const { box, body, footer } = panel;
            const current = () => ticket === sequence && box.open && !signal.aborted;
            const status = node('p');
            status.setAttribute('role', 'status');
            function show(result) {
                results(result, { dialog: panel, current, openDraft, retry: format => read({
                    draftId: result.draftId, baseVersion: result.baseVersion, baseDigest: result.baseDigest, formats: [format]
                }, result) });
            }
            const read = async (input, previous) => {
                if (!current()) return;
                status.textContent = input ? '正在重试 ' + input.formats[0].toUpperCase() + '…' : '正在读取交付记录…';
                body.replaceChildren(status);
                footer.replaceChildren();
                try {
                    const { task } = input ? await requestJson(jobs, jsonOptions(input))
                        : await requestJson(jobs + '/latest', { signal, cache: 'no-store' });
                    if (!current()) return;
                    if (!task) { status.textContent = '暂无交付记录。确认大纲并开始制作后，可在这里查看进度。'; return; }
                    if (task.status === 'working') footer.append(action('停止制作', stop));
                    const result = await monitor(task, signal, ticket);
                    if (!current()) return;
                    if (!result?.draftId) throw new Error('此稿需要确认页序，请重新打开已确认大纲。');
                    if (previous) {
                        result.files = previous.files.map(file => result.files.find(next => next.format === file.format) || file);
                        result.pageMap = previous.pageMap;
                    }
                    show(result);
                } catch (reason) {
                    if (!current()) return;
                    status.textContent = reason.message || '读取交付记录失败，请重试。';
                    if (previous) {
                        show(previous);
                        body.prepend(status);
                    } else footer.replaceChildren(action('重新查看', () => read()));
                }
            };
            if (initial) show(initial);
            else await read();
        }
        async function runJob(input, signal) {
            const ticket = ++sequence;
            const request = await requestJson(jobs, jsonOptions(input));
            if (ticket !== sequence || signal?.aborted) return;
            let result = await monitor(request.task, signal, ticket);
            if (result?.status === 'confirm') {
                let offset = 0;
                const changes = result.pageMap.flatMap((page, i) => {
                    const start = offset + 1;
                    offset += page.count;
                    return page.count > 1 ? ['大纲第 ' + (i + 1) + ' 页「' + page.title + '」调整到第 ' + start + '–' + offset + ' 页'] : [];
                });
                if (!await window.Pivot.legacy.showConfirm('确认调整为 ' + result.total + ' 页', changes.join('。') + '。是否按新页序制作？')
                    || ticket !== sequence || signal?.aborted) return;
                result = await monitor((await requestJson(jobs, jsonOptions({ ...input, pagination: result.pagination }))).task, signal, ticket);
            }
            if (!result || signal?.aborted || ticket !== sequence) return;
            if (!result.draftId) throw new Error('分页方案已变化，请重新确认。');
            return result;
        }
        async function produce(input, signal, closeCreation) {
            const result = await runJob(input, signal);
            if (!result || signal.aborted) return;
            closeCreation();
            void helpers.loadDocuments().catch(error);
            return viewDelivery(helpers.openPresentation, result);
        }
        async function stop() {
            if (!pending) return;
            const path = pending;
            pending = null;
            const { task } = await requestJson(path, { method: 'DELETE' });
            if (task?.status === 'cancelled') toast('交付已停止，已保存的页面和文件仍可查看。', 'warning');
        }
        function progress(title) {
            const { body, box, footer } = dialog(title);
            const status = node('p', '', '正在准备…');
            status.setAttribute('role', 'status');
            body.append(status);
            footer.append(action('停止制作', stop));
            return box;
        }
        async function exportFiles(formats) {
            const target = editorTarget();
            if (!await flush() || !target()) return;
            const current = state.active;
            const confirmed = window.Pivot.moduleApi('apps.presentations.persistence').exportApproved(state);
            state.sensitiveExportApproval = null;
            const box = progress('生成交付文件');
            try {
                const result = await runJob({ draftId: current.id, baseVersion: current.version, baseDigest: current.contentDigest,
                    formats, allowSensitiveExport: Boolean(confirmed) });
                if (result && target() && result.draftId === current.id) results(result);
            } finally { if (box.open) box.close(); }
        }
        async function resume() {
            const target = editorTarget(false);
            if (!await flush() || !target()) return;
            const { id, template: selected, generation } = state.active;
            const box = progress('补齐已确认页面');
            try {
                const result = await runJob({ planId: generation.native.planId, revision: 1, digest: generation.native.digest, formats: [],
                    templateId: selected.id, templateVersion: selected.version });
                if (!target() || result?.draftId !== id) return;
                const ticket = sequence;
                await helpers.openPresentation(id);
                if (ticket === sequence && state.active?.id === id) results(result);
            } finally { if (box.open) box.close(); }
        }
        async function candidate(actionName) {
            if (!await flush()) return;
            const original = activeSlide();
            const target = editorTarget();
            const active = state.active;
            const url = api + '/' + encodeURIComponent(active.id) + '/page-candidate';
            const base = { baseVersion: active.version, baseDigest: active.contentDigest, slideId: original.id };
            const send = (action, more = {}) => requestJson(url, jsonOptions({ ...base, action, ...more }));
            const current = () => target() && original.id === activeSlide()?.id && state.active.contentDigest === base.baseDigest;
            if (actionName === 'recheck') {
                const { outline } = await send('recheck');
                if (current()) await helpers.reopen(active.generation.native.planId, outline);
                return;
            }
            async function reload() {
                if (!current()) return;
                await helpers.openPresentation(active.id);
                if (state.active?.id === active.id) helpers.selectPage(original.id);
            }
            if (actionName === 'undo') { await send('undo'); return reload(); }
            const selection = {};
            const ticket = ++sequence;
            if (actionName === 'start') {
                selection.variant = byId('page-variant')?.value || 'balanced';
            } else selection.variant = byId('page-variant').value;
            if (!current() || ticket !== sequence) return;
            const preview = await send('preview', selection);
            if (!current() || ticket !== sequence) return;
            const { box, body, footer } = dialog('单页版式对比', null, true);
            const pair = node('div', 'presentation-free-layout-previews');
            for (const [key, label] of [['original', '原页'], ['candidate', '候选']]) {
                const container = node('div');
                container.append(node('strong', '', label), Object.assign(node('img'), { alt: label, src: preview[key] }));
                pair.append(container);
            }
            body.append(pair);
            footer.append(action('保留原页', () => box.close()), action('采纳候选', async () => {
                if (!current() || ticket !== sequence) throw new Error('当前页面已变化，请重新排版。');
                await send('apply', { ...selection, signature: preview.signature });
                box.close();
                await reload();
            }, true));
        }
        const on = (id, fn) => byId(id).addEventListener('click', () => Promise.resolve().then(fn).catch(error));
        on('export-options-btn', () => helpers.exportOptionsApi.openExportOptions(state));
        on('export-options-cancel-btn', () => byId('export-options-modal').classList.add('hidden'));
        on('export-options-save-btn', () => helpers.exportOptionsApi.saveExportOptions(state, flush, toast));
        for (const format of ['pptx', 'pdf', 'png']) on('export-' + format + '-btn', () =>
            helpers.presenter().exportPresentation(format, state, { saveActive: flush, setSaveState: helpers.setSaveState, activeSlide, toast }));
        on('export-html-btn', () => exportFiles(['html']));
        on('delivery-history', async () => {
            const target = editorTarget(false);
            const data = await requestJson(api + '/' + encodeURIComponent(state.active.id) + '/exports');
            if (target()) results({ files: data.exports });
        });
        on('page-compare', () => candidate('preview'));
        on('page-beautify', () => candidate('start'));
        on('page-undo', () => candidate('undo'));
        on('page-evidence', () => candidate('recheck'));
        function render(canExport, approved) {
            const data = state.active?.generation;
            byId('native-candidate').classList.toggle('hidden', !data?.native || !state.active?.isOwner);
            const blocked = approved ? '本页已批准，请解除批准后再换版。' : data?.pending.length ? '请先补齐缺页。'
                : data?.native?.issues ? '请补充材料并重新确认大纲。' : '';
            for (const id of ['page-compare', 'page-beautify', 'page-variant']) byId(id).disabled = Boolean(blocked);
            byId('candidate-hint').textContent = blocked || '换版前可对比原页和候选，确认后再应用到当前页。';
            byId('page-undo').classList.toggle('hidden', !data?.native?.undoSlide || data.native.undoSlide !== activeSlide()?.id || approved);
            byId('export-html-btn').disabled = !canExport || Boolean(data?.pending.length);
            byId('delivery-history').disabled = !canExport;
        }
        return { configure, choice, produce, viewRecent: openDraft => viewDelivery(openDraft), render, leave, stop, resume, working: () => Boolean(pending) };
    }
    window.Pivot.exposeModule('apps.presentations.delivery', { bind, metrics });
})();
