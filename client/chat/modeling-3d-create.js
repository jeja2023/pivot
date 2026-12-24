/* 项目创建后可按本次明确选择启动一次漫游，重新打开项目时不再自动出片。 */
(function () {
    'use strict';

    function openCreateModal({ createEl, createBtn, currentSession, load, enterStudio }) {
        const { active, controller } = currentSession;
        const scene = window.Pivot.moduleApi('chat.modelScene');
        const projectsApi = window.Pivot.moduleApi('apps.modelingProjects');
        const overlay = createEl('div', 'modal-overlay');
        overlay.id = 'm3d-create-modal';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', '新建三维项目');

        const modal = createEl('div', 'workspace-modal m3d-create-dialog');
        const header = createEl('div', 'workspace-modal-header');
        header.append(createEl('h3', '', '新建三维项目'));

        const body = createEl('div', 'workspace-modal-body m3d-create-body');
        const nameLabel = createEl('label', 'm3d-create-field', '项目名称');
        const nameInput = createEl('input', 'form-input');
        nameInput.id = 'm3d-create-name';
        nameInput.maxLength = 60;
        nameInput.placeholder = '例如：轴承座安装板';
        nameLabel.append(nameInput);

        const shapeLabel = createEl('label', 'm3d-create-field', '初始形状');
        const shapeSelect = createEl('select', 'form-input');
        shapeSelect.id = 'm3d-create-shape';
        shapeSelect.add(new Option('长方体（含贯穿孔）', 'cube'));
        shapeSelect.add(new Option('圆柱体', 'cylinder'));
        shapeSelect.add(new Option('球体', 'sphere'));
        shapeSelect.add(new Option('空白项目', 'empty'));
        shapeSelect.add(new Option('AI 描述创建', 'ai'));
        shapeSelect.add(new Option('人物与实景漫游（试拍）', 'film'));
        shapeSelect.add(new Option('一句话场景与漫游（内置规划）', 'world'));
        shapeLabel.append(shapeSelect);

        const promptLabel = createEl('label', 'm3d-create-field m3d-create-prompt-field', '模型描述');
        promptLabel.hidden = true;
        const promptInput = createEl('textarea', 'form-input m3d-create-prompt');
        promptInput.id = 'm3d-create-prompt';
        promptInput.maxLength = 2000;
        promptInput.rows = 3;
        promptInput.placeholder = '例如：做一个 100×60×12mm 的安装底板，四角各有一个直径 8mm 的通孔，中心带高 18mm 的凸台';
        promptLabel.append(promptInput);

        shapeSelect.addEventListener('change', () => {
            const isAi = ['ai', 'world', 'film'].includes(shapeSelect.value);
            previewBtn.hidden = !isAi;
            promptLabel.hidden = !isAi;
            const builtin = shapeSelect.value === 'world';
            nameInput.placeholder = isAi ? '留空使用场景描述命名' : '例如：轴承座安装板';
            exportOption.hidden = !isAi;
            promptInput.placeholder = builtin ? '秋日山间小镇，湖泊、森林、鹿群、游客和汽车，日落时沿街漫游 12 秒，8K' : '描述要创建的模型或场景';
            const film = shapeSelect.value === 'film';
            if (film) promptInput.placeholder = '现代办公大厅，一位女建筑师微笑着讲话，从全景推到面部特写，8K，8 秒';
            filmHint.hidden = !film;
            planHint.hidden = !builtin;
            if (isAi) promptInput.focus();
        });

        const planHint = createEl('p', 'field-hint', '风格化街区，最多六类地块。可选楼群、住宅、湖泊、森林、牧场、花园、广场、田野。支持沿街、航拍或环绕，1 至 60 秒，最高 8K。');
        planHint.hidden = true;
        const filmHint = createEl('p', 'field-hint', '可描述主持与嘉宾、点头、挥手、行走、夜景和镜头。支持现代大厅、临江会客厅、商务街区、宫殿和园林。先预览可继续编排动作与对白口型。');
        filmHint.hidden = true;
        const exportOption = createEl('label', 'inline-check');
        const exportTour = createEl('input', '');
        exportTour.type = 'checkbox';
        exportTour.id = 'm3d-auto-tour';
        exportOption.hidden = true;
        exportOption.append(exportTour, document.createTextNode(' 创建后直接生成漫游 MP4，下载前确认。8K 编码可能耗时较长。'));
        const errorMsg = createEl('p', 'm3d-create-error');
        errorMsg.hidden = true;

        const footer = createEl('div', 'm3d-create-footer');
        let pendingCreation;
        const cancelBtn = createBtn('取消', 'btn-secondary', () => overlay.remove());
        const previewBtn = createBtn('先预览', 'btn-secondary', () => create(true));
        previewBtn.id = 'm3d-preview';
        previewBtn.hidden = true;
        previewBtn.title = '进入工作台继续调整，确认后创建项目';
        const submitBtn = createBtn('创建项目', 'btn-primary', () => create(false));
        async function create(preview) {
            const shape = shapeSelect.value;
            const instruction = promptInput.value.trim();
            const described = ['ai', 'world', 'film'].includes(shape);
            const movie = described && exportTour.checked;
            const name = nameInput.value.trim() || (described ? instruction.replace(/\s+/g, ' ').slice(0, 40) : '');
            if (!name || described && !instruction) {
                errorMsg.textContent = described ? '请填写场景或模型描述。' : '请填写项目名称。';
                errorMsg.hidden = false;
                (described ? promptInput : nameInput).focus();
                return;
            }
            const trigger = preview ? previewBtn : submitBtn;
            if (trigger.disabled) return;
            submitBtn.disabled = previewBtn.disabled = true;
            errorMsg.hidden = true;
            try {
                let parameters, initialPatch;
                if (shape === 'empty') {
                    parameters = scene.create();
                } else if (pendingCreation?.shape === shape && pendingCreation.instruction === instruction
                    && pendingCreation.name === name && pendingCreation.movie === movie) {
                    initialPatch = pendingCreation.patch;
                } else if (described) {
                    trigger.textContent = '正在生成…';
                    const activeModelId = document.getElementById('model-selector')?.value || undefined;
                    const response = await apiFetch(API_BASE + '/apps/modeling-3d/assistant', {
                        signal: controller.signal,
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            instruction,
                            create: true, baseRevision: 0,
                            ...(shape === 'ai' ? { modelId: activeModelId, ...(movie ? { movie: true } : {}) }
                                : { planner: shape === 'film' ? 'film' : 'builtin' })
                        })
                    });
                    const reply = await response.json().catch(() => null);
                    if (!response.ok || !reply) {
                        throw new Error(reply?.error?.message || reply?.error || 'AI 生成模型失败，请稍后重试。');
                    }
                    if (!reply.patch) {
                        throw new Error(reply.answer || 'AI 未生成可用几何模型，请补充尺寸或形状描述后重试。');
                    }
                    initialPatch = reply.patch;
                    pendingCreation = { name, shape, movie, instruction, patch: initialPatch, reply };
                } else if (shape === 'cylinder') {
                    parameters = scene.create([{ shape: 'cylinder', dimensions: [40, 40, 32] }]);
                } else if (shape === 'sphere') {
                    parameters = scene.create([{ shape: 'sphere', dimensions: [40, 40, 40] }]);
                } else {
                    parameters = scene.create([{ shape: 'cube', dimensions: [80, 48, 16], cutters: [{ operation: 'subtract', diameter: 24 }] }]);
                }
                if (!overlay.isConnected || !active()) return;
                if (preview) {
                    const reply = pendingCreation?.reply;
                    if (!reply?.preview) throw new Error('服务端未提供预览，请检查站点版本。');
                    scene.validate(reply.preview.parameters);
                    overlay.remove();
                    return enterStudio({ draft: { name, movie, instruction, reply } });
                }
                const created = await projectsApi.access(active, 'save', { name, parameters, initialPatch }, controller.signal);
                if (!active() || !overlay.isConnected) return;
                overlay.remove();
                if (created.versions.some(v => v.parameters.tour)) {
                    return enterStudio({ openProjectId: created.id, autoTourRevision: movie ? created.revision : undefined });
                }
                await load();
            } catch (error) {
                errorMsg.textContent = error?.message || '创建项目失败，请重试。';
                errorMsg.hidden = false;
                submitBtn.disabled = previewBtn.disabled = false;
                submitBtn.textContent = '创建项目';
                previewBtn.textContent = '先预览';
            }
        }
        submitBtn.id = 'm3d-create-submit';
        footer.append(cancelBtn, previewBtn, submitBtn);

        body.append(nameLabel, shapeLabel, promptLabel, planHint, filmHint, exportOption, errorMsg);
        modal.append(header, body, footer);
        overlay.append(modal);
        overlay.addEventListener('click', event => { if (event.target === overlay) overlay.remove(); });
        nameInput.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submitBtn.click(); }
        });
        controller.signal.addEventListener('abort', () => overlay.remove(), { once: true });
        document.body.append(overlay);
        nameInput.focus();
    }

    window.Pivot.exposeModule('apps.modelingCreate', { openCreateModal });
}());
