(function () {
    'use strict';
    const byId = id => document.getElementById(id);
    function node(tag, className = '', text = '') {
        const element = document.createElement(tag); if (className) element.className = className; if (text) element.textContent = text; return element;
    }
    function svgIcon(paths, size = 16) {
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
    function formatBytes(bytes) {
        if (!bytes || bytes <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(1024));
        return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + units[i];
    }
    function field(label, key, type = 'text', options) {
        const wrapper = node('label', 'presentation-master-field modal-form-field'), input = node(options ? 'select' : type === 'textarea' ? 'textarea' : 'input', 'form-input');
        input.id = 'presentation-master-' + key;
        if (options) Object.entries(options).forEach(([value, text]) => input.appendChild(new Option(text, value)));
        else if (type === 'textarea') input.rows = 2;
        else input.type = type;
        const caption = node('span', 'modal-form-label', label);
        wrapper.append(caption, input); return wrapper;
    }
    function section(title, iconPaths, className = '') {
        const element = node('section', 'presentation-master-section ' + className);
        const header = node('div', 'presentation-master-section-head');
        if (iconPaths) {
            const iconBox = node('span', 'presentation-master-section-icon');
            iconBox.appendChild(svgIcon(iconPaths, 14));
            header.appendChild(iconBox);
        }
        header.appendChild(node('h4', '', title));
        element.appendChild(header); return element;
    }
    function fileField(label, key, accept, hint, fileTypeLabel) {
        const wrapper = node('div', 'presentation-master-field modal-form-field'), caption = node('span', 'modal-form-label', label);
        const input = node('input', 'hidden'); input.type = 'file'; input.id = 'presentation-master-' + key;
        input.accept = accept; input.multiple = true; input.setAttribute('aria-label', label);
        caption.id = input.id + '-label'; wrapper.setAttribute('role', 'group'); wrapper.setAttribute('aria-labelledby', caption.id);

        const dropzone = node('div', 'presentation-master-dropzone');
        const dropMain = node('div', 'presentation-master-dropzone-main');
        const dropIconBox = node('span', 'presentation-master-dropzone-icon');
        dropIconBox.appendChild(svgIcon([['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '17 8 12 3 7 8' }], ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }]], 18));
        const dropText = node('div', 'presentation-master-dropzone-content');
        const dropPrompt = node('p', 'presentation-master-dropzone-title', '拖拽文件至此或点击上传');
        const dropSub = node('p', 'presentation-master-dropzone-subtitle', fileTypeLabel || '支持格式：' + accept);
        const selection = node('span', 'presentation-master-file-selection', '未选择任何文件');
        selection.id = input.id + '-selection';
        selection.setAttribute('aria-live', 'polite');
        dropText.append(dropPrompt, dropSub, selection);
        dropMain.append(dropIconBox, dropText);

        const picker = node('div', 'presentation-master-dropzone-actions');
        const browse = node('button', 'btn-secondary presentation-master-browse-btn', '选择文件');
        const clear = node('button', 'btn-secondary presentation-master-clear-btn hidden', '清除');
        browse.type = clear.type = 'button';
        browse.setAttribute('aria-label', '选择' + label);
        clear.setAttribute('aria-label', '清除' + label);
        const note = node('small', 'presentation-master-hint', hint);
        note.id = input.id + '-hint';
        browse.setAttribute('aria-describedby', note.id + ' ' + selection.id);
        picker.append(browse, clear);

        dropzone.append(dropMain, picker);

        const fileList = node('div', 'presentation-master-file-list hidden');

        dropzone.addEventListener('click', event => {
            if (event.target.closest('button')) return;
            input.click();
        });
        dropzone.addEventListener('dragover', event => { event.preventDefault(); dropzone.classList.add('is-dragover'); });
        dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
        dropzone.addEventListener('drop', event => {
            event.preventDefault(); dropzone.classList.remove('is-dragover');
            if (event.dataTransfer?.files?.length) {
                input.files = event.dataTransfer.files;
                input.dispatchEvent(new Event('change'));
            }
        });

        browse.addEventListener('click', () => input.click());
        clear.addEventListener('click', () => { resetFiles(key); browse.focus(); });

        function renderFileList(files) {
            fileList.replaceChildren();
            if (!files.length) { fileList.classList.add('hidden'); return; }
            fileList.classList.remove('hidden');
            files.forEach((file, index) => {
                const item = node('div', 'presentation-master-file-item');
                const ext = file.name.split('.').pop()?.toUpperCase() || 'FILE';
                const extBadge = node('span', 'presentation-master-ext-badge', ext);
                const info = node('div', 'presentation-master-file-info');
                const fileName = node('span', 'presentation-master-file-name', file.name);
                fileName.title = file.name;
                const fileSize = node('span', 'presentation-master-file-size', formatBytes(file.size));
                info.append(fileName, fileSize);
                const removeBtn = node('button', 'presentation-master-file-remove', '×');
                removeBtn.type = 'button'; removeBtn.title = '移除此文件';
                removeBtn.setAttribute('aria-label', '移除文件 ' + file.name);
                removeBtn.addEventListener('click', event => {
                    event.stopPropagation();
                    if (typeof globalThis.DataTransfer === 'function') {
                        const dt = new globalThis.DataTransfer();
                        for (let i = 0; i < input.files.length; i++) {
                            if (i !== index) dt.items.add(input.files[i]);
                        }
                        input.files = dt.files;
                        input.dispatchEvent(new Event('change'));
                    }
                });
                item.append(extBadge, info, removeBtn);
                fileList.appendChild(item);
            });
        }

        input.addEventListener('change', () => {
            let files = [...input.files];
            const allowed = new Set(input.accept.split(',').map(value => value.trim()).filter(Boolean));
            const rejected = files.filter(file => !allowed.has(file.name.slice(file.name.lastIndexOf('.')).toLowerCase()));
            if (rejected.length) {
                files = files.filter(file => !rejected.includes(file));
                const filtered = new globalThis.DataTransfer();
                files.forEach(file => filtered.items.add(file));
                input.files = filtered.files;
                if (typeof showToast === 'function') showToast('已移除当前入口不支持的文件类型。', 'warning');
            }
            selection.textContent = files.length ? `已选择${files.length}个文件：${files.map(file => file.name).join('、')}` : '未选择任何文件';
            selection.classList.toggle('is-selected', files.length > 0);
            dropzone.classList.toggle('has-files', files.length > 0);
            clear.classList.toggle('hidden', !files.length);
            renderFileList(files);
        });

        wrapper.append(caption, input, dropzone, fileList, note);
        return wrapper;
    }
    function resetFiles(key) {
        for (const name of key ? [key] : ['material-files', 'source']) {
            const input = byId('presentation-master-' + name);
            if (input) { input.value = ''; input.dispatchEvent(new Event('change')); }
        }
    }
    function addSuggestions(input, suggestions, label) {
        const chips = node('div', 'presentation-master-chips');
        chips.setAttribute('role', 'group'); chips.setAttribute('aria-label', label);
        for (const [name, text] of suggestions) {
            const chip = node('button', 'presentation-master-chip', name);
            chip.type = 'button'; chip.title = '添加：' + text;
            chip.addEventListener('click', () => {
                const current = input.value.trim();
                if (!current.includes(text)) {
                    const next = current ? current + '\n' + text : text;
                    if (next.length > input.maxLength) { input.focus(); return; }
                    input.value = next;
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                }
                input.focus();
            });
            chips.appendChild(chip);
        }
        input.parentElement.appendChild(chips);
    }
    function updateTemplateLock(locked) {
        const lockNotice = byId('presentation-master-lock-notice');
        if (lockNotice) lockNotice.classList.toggle('hidden', !locked);
        const input = byId('presentation-master-source');
        if (input) input.accept = (locked ? '' : '.pptx,') + '.png,.jpg,.jpeg,.webp,.wav,.mp3,.ogg,.mp4';
        const sourceHint = byId('presentation-master-source-hint');
        if (sourceHint) sourceHint.textContent = locked
            ? '可选，最多 20 个图片和音视频素材。选用模板时请移除另选的 PPTX 原稿。'
            : '可选，支持 1 份原稿及最多 20 个补充素材。图片和音视频也可作为制作素材。';
    }
    function mount() {
        const form = node('div', 'presentation-master-form');
        const columns = node('div', 'presentation-master-columns');

        const requirements = section('制作要求与目标定位', [['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }], ['polyline', { points: '14 2 14 8 20 8' }], ['line', { x1: '16', y1: '13', x2: '8', y2: '13' }], ['line', { x1: '16', y1: '17', x2: '8', y2: '17' }], ['polyline', { points: '10 9 9 9 8 9' }]]);
        const settings = node('div', 'presentation-master-grid');
        settings.append(field('文稿名称', 'title'), field('制作模型', 'model', 'text', {}));
        window.Pivot.moduleApi('apps.presentations.goals').mount(settings, 'presentation-master');
        settings.querySelectorAll('.presentation-master-field').forEach(wrapper => {
            wrapper.classList.add('modal-form-field');
            const span = wrapper.querySelector('span');
            if (span) span.classList.add('modal-form-label');
        });

        const audienceWrapper = settings.querySelector('#presentation-master-audience')?.parentElement;
        if (audienceWrapper) {
            const chips = node('div', 'presentation-master-chips');
            ['决策层', '评审组', '汇报', '内训', '客户'].forEach((shortLabel, idx) => {
                const fullTags = ['决策层', '评审组', '业务汇报', '团队内训', '外部客户'];
                const tag = fullTags[idx];
                const chip = node('button', 'presentation-master-chip', shortLabel);
                chip.type = 'button';
                chip.title = '填入受众：' + tag;
                chip.addEventListener('click', () => {
                    const audienceInput = byId('presentation-master-audience');
                    if (!audienceInput) return;
                    const current = audienceInput.value.trim();
                    if (!current) audienceInput.value = tag;
                    else if (!current.includes(tag)) audienceInput.value = current + '、' + tag;
                    audienceInput.focus();
                });
                chips.appendChild(chip);
            });
            audienceWrapper.appendChild(chips);
        }

        const purpose = settings.querySelector('#presentation-master-purpose');
        const consumption = settings.querySelector('#presentation-master-consumption').parentElement, duration = settings.querySelector('#presentation-master-duration').parentElement;
        const pages = field('目标页数（1至40）', 'pages', 'number');
        const pagesLabel = pages.querySelector('.modal-form-label');
        pagesLabel?.classList.add('presentation-master-pages-label');
        const pagesTip = node('span', 'presentation-master-badge-tip', '建议8~16页');
        pagesLabel?.appendChild(pagesTip);

        settings.insertBefore(pages, purpose.parentElement);
        settings.append(purpose.parentElement, field('制作要求', 'instruction', 'textarea'));
        addSuggestions(purpose, [
            ['工作汇报', '让受众了解工作进展、成果和下一步计划。'],
            ['决策支持', '帮助受众了解备选方案、利弊和需要决策的事项。'],
            ['项目评审', '说明项目目标、实施进展、风险及应对措施。'],
            ['培训讲解', '帮助受众理解核心知识并掌握实际操作方法。']
        ], '整稿目的快捷输入');
        addSuggestions(settings.querySelector('#presentation-master-instruction'), [
            ['提炼重点', '围绕主题提炼重点，按逻辑组织内容，每页突出一个核心观点。'],
            ['依据材料', '以提供的材料为依据，保留关键数字和结论，不编造未提供的事实。'],
            ['图表呈现', '适合比较的数据使用清晰图表，并标注指标和单位。'],
            ['简洁风格', '采用简洁、专业的视觉风格，保持字体和版式一致。']
        ], '制作要求快捷输入');
        requirements.append(settings);

        const sources = section('参考材料与多媒体素材', [['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }]]);
        const materialFiles = fileField('文件材料', 'material-files', '.doc,.docx,.pdf,.txt,.md', '最多10份，单份≤10MB；读取文字内容（扫描件请先识别，图片/嵌入附件不参与解析）。', '支持 Word (.doc/.docx)、PDF、TXT、Markdown');
        const supplementField = field('补充文字材料（可选）', 'material', 'textarea');
        supplementField.classList.add('presentation-master-material-field');
        sources.append(materialFiles, supplementField, fileField('原稿与图片、音视频', 'source', '.pptx,.png,.jpg,.jpeg,.webp,.wav,.mp3,.ogg,.mp4', '可选，支持 1 份原稿及最多 20 个补充素材。图片和音视频也可作为制作素材。', '支持 PPTX 原稿、图片 (PNG/JPG/WEBP)、音视频 (WAV/MP3/MP4)'));
        const imagePurpose = field('补充图片用途', 'image-purpose', 'text', { evidence: '读取图片内容', decorative: '仅作排版素材' });
        sources.appendChild(imagePurpose);

        columns.append(requirements, sources);

        const generation = section('生成策略与高级配置', [['path', { d: 'M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16z' }], ['path', { d: 'M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z' }], ['line', { x1: '12', y1: '2', x2: '12', y2: '4' }], ['line', { x1: '12', y1: '20', x2: '12', y2: '22' }], ['line', { x1: '20', y1: '12', x2: '22', y2: '12' }], ['line', { x1: '2', y1: '12', x2: '4', y2: '12' }]], 'presentation-master-section-wide');
        const lockNotice = node('div', 'presentation-master-lock-notice hidden');
        lockNotice.id = 'presentation-master-lock-notice';
        lockNotice.append(
            svgIcon([['rect', { x: '3', y: '11', width: '18', height: '11', rx: '2', ry: '2' }], ['path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' }]], 13),
            node('span', '', '已由当前制作模板锁定最佳工作方式与生成方案')
        );
        generation.querySelector('.presentation-master-section-head').appendChild(lockNotice);

        const modes = node('div', 'presentation-master-grid-4');
        modes.append(field('工作方式', 'operation', 'text', { generate: '生成完整演示', create_template: '创建可复用模板（需确认方案）', edit_native: '保留原稿设计并编辑' }),
            field('生成方式', 'profile', 'text', { default: '自主规划与逐页 AI 精排', quick: '快速生成初稿', beautify: '美化 PPTX 原稿', image_to_pptx: '根据图片重建' }), consumption, duration);

        const advanced = node('details', 'presentation-master-advanced'), limits = node('div', 'presentation-master-grid');
        advanced.appendChild(node('summary', '', '高级设置 · 模型预算与执行轮次'));
        limits.append(field('累计模型预算（令牌，0 为不限）', 'budget', 'number'), field('执行轮次上限（5至160）', 'steps', 'number'));
        advanced.append(limits); generation.append(modes, advanced);

        form.append(columns, generation);

        for (const [key, value, min, max] of [['pages', 8, 1, 40], ['budget', '', 0], ['steps', 80, 5, 160]]) {
            const input = form.querySelector('#presentation-master-' + key); input.value = value; input.min = min; if (max !== undefined) input.max = max; input.step = 1;
        }
        form.querySelector('#presentation-master-budget').placeholder = '新建不限，续跑沿用原预算';
        for (const [key, max] of [['title', 120], ['instruction', 16000], ['material', 120000]]) form.querySelector('#presentation-master-' + key).maxLength = max;
        form.querySelector('#presentation-master-title').placeholder = '如：2026年度业务规划汇报';
        form.querySelector('#presentation-master-audience').placeholder = '如：管理层、评审组、客户';
        form.querySelector('#presentation-master-instruction').placeholder = '说明重点章节、视觉风格（沉稳严谨/现代简约等）及需保留的关键数字或结论';
        form.querySelector('#presentation-master-purpose').placeholder = '希望受众看完后了解什么或采取什么行动';
        form.querySelector('#presentation-master-material').placeholder = '可直接粘贴事实论据、经营数据或核心结论，与上传的文件材料一起作为制作依据';
        return form;
    }
    function selectPrimaryFile(files, { operation, profile, template, decorativeImages }) {
        const decks = files.filter(file => /\.pptx$/i.test(file.name));
        const image = files.find(file => /\.(?:png|jpe?g|webp)$/i.test(file.name));
        if (template && decks.length) throw new Error('所选模板已确定原稿来源。请在文件列表移除 PPTX 原稿后继续，图片和音视频可以保留。');
        if (decks.length > 1) throw new Error('请只保留一份 PPTX 原稿，再开始制作。');
        if (profile === 'image_to_pptx' && (decks.length || !image)) throw new Error('根据图片重建需要 PNG、JPEG 或 WebP 图片，请移除 PPTX 原稿并选择图片。');
        if (profile === 'beautify' && !decks.length) throw new Error('美化原稿需要一份 PPTX 文件，请选择原稿。');
        if (operation === 'edit_native' && template?.type !== 'organization' && !decks.length) throw new Error('保留原稿设计并编辑需要一份 PPTX 文件，请选择原稿或单位模板。');
        if (template) return null;
        return decks[0] || (!decorativeImages || profile === 'image_to_pptx' ? image : null);
    }
    function snapshot() {
        const files = [...byId('presentation-master-material-files').files];
        if (files.length > 10) throw new Error('单次最多上传10份文件材料，请减少后重试。');
        for (const file of files) {
            if (!/\.(docx?|pdf|txt|md)$/i.test(file.name)) throw new Error('文件材料格式不支持，请选择提示中列出的文档或文本文件。');
            if (file.size > 10 * 1024 * 1024) throw new Error(`材料“${file.name}”超过10兆字节，请拆分后上传。`);
        }
        return { files, text: byId('presentation-master-material').value.trim() };
    }
    async function extract(snapshot, requestJson, { signal, ensureCurrent }) {
        const materials = snapshot.text ? [{ title: '本次补充文字', text: snapshot.text }] : [];
        for (const file of snapshot.files) {
            ensureCurrent();
            const body = new FormData(); body.append('file', file);
            const { material } = await requestJson('/api/apps/presentations/materials/extract', { method: 'POST', body, signal });
            ensureCurrent();
            if (material?.truncated || material?.text?.length > 120000) throw new Error(`材料“${file.name}”超过十二万字，请拆分后上传，避免遗漏内容。`);
            if (!material?.text?.trim()) throw new Error(`材料“${file.name}”未提取到文字，请检查内容或先进行文字识别。`);
            materials.push({ ...material, id: `file_${materials.length + 1}`, title: file.name, locator: `文件 ${file.name}` });
        }
        return materials;
    }
    function renderTemplateCard(card, selectedTemplate, { onPickTemplate, onClearTemplate } = {}) {
        if (!card) return;
        card.replaceChildren();

        const content = node('div', 'presentation-master-hero-content');
        const iconWrap = node('div', 'presentation-master-hero-icon');
        const textWrap = node('div', 'presentation-master-hero-text');
        const headerRow = node('div', 'presentation-master-hero-header-row');
        const actions = node('div', 'presentation-master-hero-actions');

        if (selectedTemplate) {
            card.classList.add('is-template-active');
            iconWrap.appendChild(svgIcon([['rect', { x: '2', y: '3', width: '20', height: '14', rx: '2', ry: '2' }], ['line', { x1: '8', y1: '21', x2: '16', y2: '21' }], ['line', { x1: '12', y1: '17', x2: '12', y2: '21' }]], 22));

            const title = node('strong', 'presentation-master-hero-title', `制作模板：${selectedTemplate.name || '所选模板'}`);
            const badge = node('span', 'presentation-source-badge is-engine', 'PPT Master 官方模板');
            headerRow.append(title, badge);
            if (selectedTemplate.version) headerRow.append(node('span', 'presentation-version-badge', 'v' + selectedTemplate.version));

            const descText = selectedTemplate.description || '结论先行，以证据支持决策；内置结构化版式与论证骨架。';
            const desc = node('p', 'presentation-master-hero-desc', descText);
            textWrap.append(headerRow, desc);

            const changeBtn = node('button', 'btn-secondary presentation-master-hero-btn', '更换模板');
            changeBtn.type = 'button';
            changeBtn.addEventListener('click', () => onPickTemplate?.());

            const clearBtn = node('button', 'btn-secondary presentation-master-hero-btn', '改用自由设计');
            clearBtn.type = 'button';
            clearBtn.addEventListener('click', () => onClearTemplate?.());

            actions.append(changeBtn, clearBtn);
        } else {
            card.classList.remove('is-template-active');
            iconWrap.appendChild(svgIcon([['polygon', { points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2' }]], 22));

            const title = node('strong', 'presentation-master-hero-title', '未指定固定模板，将按主题和材料自由设计。');
            const badge = node('span', 'presentation-source-badge is-system', 'AI 自适应排版');
            headerRow.append(title, badge);

            const desc = node('p', 'presentation-master-hero-desc', '大模型根据您的文稿主题、核心论据与材料自适应推导全套视觉风格、内容逻辑与版式层次。');
            textWrap.append(headerRow, desc);

            const pickBtn = node('button', 'btn-secondary presentation-master-hero-btn', '从模板库挑选模板');
            pickBtn.type = 'button';
            pickBtn.addEventListener('click', () => onPickTemplate?.());
            actions.append(pickBtn);
        }

        content.append(iconWrap, textWrap);
        card.append(content, actions);
    }

    window.Pivot.exposeModule('apps.presentations.masterForm', { mount, snapshot, extract, resetFiles, updateTemplateLock, renderTemplateCard, selectPrimaryFile });
})();
