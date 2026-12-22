/* 三维场景编辑器只处理参数。原始网格及本机文件路径不通过消息传递。 */
import * as THREE from 'three';
import { names, unpack, pack, buildScene, defaultPart, baseColor, transformScene } from './geometry.mjs';

const el = id => document.getElementById(id);
const token = location.hash.slice(1);
const send = (action, data = {}) => window.parent.postMessage({ type: 'pivot-studio', token, action, ...data }, '*');
const shapeNames = { cube: 'box', cylinder: 'round', sphere: 'sphere' };
const axes = ['X', 'Y', 'Z'];

function numberField(parent, title, id, min, max, value, axis, ariaLabel) {
    const label = document.createElement('label');
    const field = document.createElement('input');
    field.type = 'number';
    field.className = 'form-input';
    field.id = id;
    field.min = min;
    field.max = max;
    field.step = 'any';
    field.value = value;
    if (ariaLabel) field.setAttribute('aria-label', ariaLabel);
    if (axis) {
        label.className = 'axis-field';
        const tag = document.createElement('span');
        tag.className = 'axis-label';
        tag.dataset.axis = axis.toLowerCase();
        tag.textContent = title;
        label.append(tag, field);
    } else {
        label.textContent = title;
        label.append(field);
    }
    parent.append(label);
}
function syncColorHex(value) {
    const hexEl = el('color-hex');
    if (hexEl) hexEl.textContent = String(value || '').toUpperCase();
}
function syncInstructionHeight() {
    const box = el('instruction');
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = Math.min(Math.max(box.scrollHeight, 34), 104) + 'px';
}
function button(title, action) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'btn-secondary';
    item.textContent = title;
    item.onclick = action;
    return item;
}
function setProjectTitle(name) {
    el('project-title').textContent = name || '未命名项目';
}
function geometryFields(spec) {
    el('shape').value = shapeNames[spec.shape];
    ['width', 'depth', 'height'].forEach((id, index) => { el(id).value = spec.dimensions[index]; });
    el('color').value = '#' + new THREE.Color(...(spec.color || baseColor)).getHexString();
    syncColorHex(el('color').value);
    el('roughness').value = spec.roughness ?? 0.45;
    el('metallic').value = spec.metallic ?? 0;
    for (const key of ['location', 'rotation']) {
        const host = el(key);
        const angle = key === 'rotation';
        host.replaceChildren();
        axes.forEach((axis, index) => numberField(host, axis, key + index,
            angle ? -360 : -10000, angle ? 360 : 10000, spec[key]?.[index] ?? 0,
            axis, (angle ? '旋转 ' : '位置 ') + axis));
    }
    const first = spec.cutters?.[0];
    el('operation').value = first?.operation || 'none';
    el('diameter').value = first?.diameter || Math.min(...spec.dimensions.slice(0, 2)) / 3;
    el('offset-x').value = first?.x || 0;
    el('offset-y').value = first?.y || 0;
    el('diameter-field').hidden = !first;
    el('extra-cutters').replaceChildren();
    for (const tool of spec.cutters?.slice(1) || []) addTool(tool);
}
let toolSeq = 0;
function addTool(tool) {
    const container = el('extra-cutters');
    if (container.childElementCount >= 3) throw new Error('每个物体可添加 4 个圆柱工具。');
    const row = document.createElement('div');
    row.className = 'tool-row';
    const action = el('operation').cloneNode(true);
    action.removeAttribute('id');
    action.setAttribute('aria-label', '附加圆柱操作');
    action.querySelector('[value="none"]').remove();
    action.value = tool.operation;
    const fields = document.createElement('div');
    fields.className = 'triple';
    const prefix = 'tool-' + (++toolSeq);
    numberField(fields, '工具直径', prefix + '-d', 0.001, 10000, tool.diameter);
    numberField(fields, '偏移 X', prefix + '-x', -10000, 10000, tool.x || 0);
    numberField(fields, '偏移 Y', prefix + '-y', -10000, 10000, tool.y || 0);
    row.append(action, button('移除', () => { row.remove(); el('properties').dispatchEvent(new Event('input')); }), fields);
    container.append(row);
}

export function startStudio({ show, release, status, readNumber, draw, canvas, camera, pivot, importedTransform, selectImported, selectImportedAt, removeImported }) {
    const compact = document.body.classList.contains('preview-only');
    let model, group, selected = 0, revision = 0, project, dirty = false, busy = false, running = false;
    let previous = [], next = [], history = [], pendingEdit = false, loading = document.body.dataset.loading === 'true';
    let importChanges = [], importIndex = 0;
    const importHistories = new Map();
    let importedDirty = false;
    const attempt = fn => () => {
        try { fn(); } catch (error) { status(/[\u3400-\u9fff]/.test(error.message) ? error.message : '模型生成失败，请检查参数。', true); }
    };
    const action = (id, fn) => { el(id).onclick = attempt(fn); };
    const snapshot = () => ({ model, selected });
    const clearConversation = () => { history = []; el('conversation').replaceChildren(); };
    function update() {
        el('undo').disabled = model ? !previous.length : importIndex === 0;
        el('redo').disabled = model ? !next.length : importIndex >= importChanges.length - 1;
        el('properties').disabled = !model && loading;
        el('remove-part').disabled = !model?.parts?.length;
        el('add-part').disabled = !model || (model.parts?.length || 0) >= 15;
        el('blender').disabled = !model || !!model.empty || busy || running;
        el('submit-ai').disabled = !model || busy;
        el('save-project').disabled = !model || busy;
        el('restore-revision').disabled = busy;
        el('to-chat').disabled = busy || (!model && !running);
        el('open').disabled = el('file').disabled = loading || busy;
    }
    let outline;
    function clearOutline() {
        if (outline) { outline.removeFromParent(); release(outline); outline = null; }
    }
    function syncInspectorMode(mode) {
        if (el('empty-properties')) el('empty-properties').hidden = mode !== 'empty';
        if (el('properties')) el('properties').hidden = mode !== 'parametric';
        if (el('imported-properties')) el('imported-properties').hidden = mode !== 'imported';
        if (el('transform-section')) el('transform-section').hidden = mode !== 'parametric';
        if (el('blender-section')) el('blender-section').hidden = mode !== 'parametric';
    }
    function focus(index) {
        if (model?.empty === true) {
            selected = 0;
            pendingEdit = false;
            syncInspectorMode('empty');
            clearOutline();
            draw();
            update();
            return;
        }
        syncInspectorMode('parametric');
        selected = index;
        pendingEdit = false;
        const parts = unpack(model);
        const part = parts[index];
        geometryFields(part);
        const partSelect = el('part-select');
        el('part-select-row').hidden = parts.length <= 1;
        partSelect.replaceChildren();
        parts.forEach((item, i) => partSelect.add(new Option(names[item.shape] + ' ' + (i + 1), String(i))));
        partSelect.value = String(index);
        clearOutline();
        if (parts.length > 1 && !compact) {
            outline = new THREE.BoxHelper(group.children[index], new THREE.Color(getComputedStyle(document.body).getPropertyValue('--primary').trim()));
            group.parent.parent.parent.add(outline);
        }
        draw();
        update();
    }
    function render(parameters, index = 0, mode = 'edit') {
        const isEmpty = parameters?.empty === true;
        importedDirty = false;
        importHistories.clear();
        syncInspectorMode(isEmpty ? 'empty' : 'parametric');
        const object = isEmpty ? new THREE.Group() : buildScene(parameters, release);
        if (isEmpty) object.userData.empty = true;
        try {
            show(object, isEmpty ? '空白画布' : (unpack(parameters).length === 1 ? names[parameters.shape] : '组合模型'));
        } catch (error) { release(object); throw error; }
        if (mode === 'reset') { previous = []; next = []; clearConversation(); }
        else if (mode === 'edit') {
            if (model) previous = [...previous, snapshot()].slice(-50);
            next = [];
        }
        model = parameters;
        group = object;
        dirty = mode !== 'reset';
        revision++;
        loading = false;
        focus(Math.min(index, group.children.length - 1));
    }
    function formPart() {
        const shape = Object.keys(shapeNames).find(key => shapeNames[key] === el('shape').value);
        const dimensions = ['width', 'depth', 'height'].map(readNumber);
        const cutters = [];
        if (el('operation').value !== 'none') {
            const x = readNumber('offset-x'), y = readNumber('offset-y');
            cutters.push({ operation: el('operation').value, diameter: readNumber('diameter'), x, y });
        }
        for (const row of el('extra-cutters').children) {
            const [diameter, x, y] = [...row.querySelectorAll('input')].map(input => readNumber(input.id));
            cutters.push({ operation: row.querySelector('select').value, diameter, x, y });
        }
        const part = { shape, dimensions, location: axes.map((_, i) => readNumber('location' + i)),
            rotation: axes.map((_, i) => readNumber('rotation' + i)),
            color: new THREE.Color(el('color').value).toArray(), metallic: readNumber('metallic'), roughness: readNumber('roughness') };
        if (cutters.length) part.cutters = cutters;
        return part;
    }
    function applyEdits(force = false) {
        if (!pendingEdit && !force) return;
        const parts = model ? unpack(model) : [];
        parts[selected] = formPart();
        render(pack(parts), selected, model ? 'edit' : 'reset');
    }
    function travel(from, to, delta) {
        if (!model) {
            const state = importChanges[importIndex + delta];
            if (state) {
                importIndex += delta;
                syncImportForm(state);
                importedTransform(state);
                if (importSelectId()) importHistories.set(importSelectId(), { states: importChanges, index: importIndex });
            }
        } else if (from.length) {
            const current = snapshot();
            const target = from.at(-1);
            render(target.model, target.selected, 'travel');
            from.pop();
            to.push(current);
        }
        update();
    }
    function setProject(row) {
        project = row;
        setProjectTitle(row?.name);
        const revisions = el('project-revision');
        revisions.replaceChildren();
        const versions = row?.versions || [];
        el('project-history').hidden = versions.length < 2;
        for (const version of versions.slice(0, -1).reverse()) {
            const label = '第 ' + version.revision + ' 版 · ' + new Date(version.updated).toLocaleString('zh-CN');
            revisions.add(new Option(label, String(version.revision)));
        }
        update();
    }
    const defaultImportState = () => ({
        scale: 1,
        pos: [0, 0, 0],
        rot: [0, 0, 0],
        overrideMaterial: false,
        color: '#8fb6a9',
        metallic: 0.1,
        roughness: 0.45
    });
    function syncImportForm(state) {
        if (!state) return;
        if (el('import-scale')) el('import-scale').value = state.scale;
        ['x', 'y', 'z'].forEach((axis, i) => {
            if (el('import-pos-' + axis)) el('import-pos-' + axis).value = state.pos[i];
            if (el('import-rot-' + axis)) el('import-rot-' + axis).value = state.rot[i];
        });
        if (el('import-override-material')) el('import-override-material').checked = Boolean(state.overrideMaterial);
        if (el('import-color')) el('import-color').value = state.color;
        if (el('import-metallic')) el('import-metallic').value = state.metallic;
        if (el('import-roughness')) el('import-roughness').value = state.roughness;
    }
    function readImportForm() {
        const num = (id, min, max, fallback = 0) => {
            const v = Number(el(id)?.value);
            return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
        };
        return {
            scale: num('import-scale', 0.01, 100, 1),
            pos: [num('import-pos-x', -10000, 10000, 0), num('import-pos-y', -10000, 10000, 0), num('import-pos-z', -10000, 10000, 0)],
            rot: [num('import-rot-x', -360, 360, 0), num('import-rot-y', -360, 360, 0), num('import-rot-z', -360, 360, 0)],
            overrideMaterial: Boolean(el('import-override-material')?.checked),
            color: el('import-color')?.value || '#8fb6a9',
            metallic: num('import-metallic', 0, 1, 0.1),
            roughness: num('import-roughness', 0, 1, 0.45)
        };
    }
    function applyImportState(state, pushHistory = true) {
        if (pushHistory) {
            importChanges = [...importChanges.slice(0, importIndex + 1), state].slice(-50);
            importIndex = importChanges.length - 1;
        }
        importedDirty = true;
        if (importSelectId()) importHistories.set(importSelectId(), { states: importChanges, index: importIndex });
        syncImportForm(state);
        importedTransform(state);
        update();
    }
    function importSelectId() { return el('import-select')?.value || null; }
    function activateImported(info) {
        if (!info) return;
        const id = info.activeId || importSelectId();
        const saved = id && importHistories.get(id);
        importChanges = saved?.states || [info.state];
        importIndex = saved?.index ?? 0;
        if (!importChanges[importIndex]) {
            importChanges = [info.state];
            importIndex = 0;
        }
        syncImportList(info.items, id);
        syncImportForm(importChanges[importIndex]);
    }
    function syncImportList(items = [], activeId = null) {
        const row = el('import-select-row');
        const select = el('import-select');
        if (!row || !select) return;
        row.hidden = items.length === 0;
        select.replaceChildren();
        items.forEach((item, index) => select.add(new Option(`${index + 1}. ${item.name}`, item.id)));
        if (activeId) select.value = activeId;
    }
    function imported(payload = {}) {
        clearOutline();
        model = group = null;
        selected = 0;
        revision++;
        loading = false;
        dirty = pendingEdit = false;
        const initial = payload.state || defaultImportState();
        const items = Array.isArray(payload.items) ? payload.items : [];
        for (const id of [...importHistories.keys()]) if (!items.some(item => item.id === id)) importHistories.delete(id);
        if (payload.activeId && !importHistories.has(payload.activeId)) {
            importHistories.set(payload.activeId, { states: [initial], index: 0 });
        }
        const current = payload.activeId ? importHistories.get(payload.activeId) : null;
        importChanges = current?.states || [initial];
        importIndex = current?.index ?? 0;
        importedDirty = true;
        clearConversation();
        setProject(null);
        syncInspectorMode('imported');
        syncImportList(items, payload.activeId);
        syncImportForm(initial);
        setInspectorOpen(window.innerWidth > 690);
        setProjectTitle(el('model-name').textContent);
    }
    function remote(action, data = {}) {
        if (busy) return;
        busy = true;
        update();
        send(action, data);
    }
    action('save-project', () => {
        applyEdits();
        if (!model) return;
        remote('save', { id: project?.id, revision: project?.revision,
            parameters: model, name: project?.name || el('project-title').textContent, sceneRevision: revision });
    });
    el('part-select').onchange = attempt(() => {
        // 提交先前的编辑会重建下拉选项，须提前记住用户刚选择的对象。
        const target = Number(el('part-select').value);
        try {
            applyEdits();
            focus(target);
        } finally {
            el('part-select').value = String(selected);
        }
    });
    action('empty-add-cube', () => render({ shape: 'cube', dimensions: [80, 48, 16], cutters: [{ operation: 'subtract', diameter: 24 }] }, 0, 'edit'));
    action('empty-add-cylinder', () => render({ shape: 'cylinder', dimensions: [40, 40, 32] }, 0, 'edit'));
    action('empty-add-sphere', () => render({ shape: 'sphere', dimensions: [40, 40, 40] }, 0, 'edit'));
    if (el('import-select')) {
        el('import-select').onchange = () => {
            if (model || !selectImported) return;
            const info = selectImported(el('import-select').value);
            activateImported(info);
            update();
        };
    }
    action('remove-import', () => {
        if (model || !removeImported) return;
        const id = el('import-select')?.value;
        if (!id) return;
        const info = removeImported(id);
        if (!info) return;
        if (info.empty) {
            importedDirty = false;
            importHistories.clear();
            render({ empty: true }, 0, 'reset');
            setProjectTitle('空白画布');
            status('已移除全部导入模型，当前为空白画布。');
            return;
        }
        importHistories.delete(id);
        activateImported(info);
        setProjectTitle(el('model-name').textContent);
        status(`已移除所选模型，剩余 ${info.items.length} 个。`);
        update();
    });
    action('apply-import', () => {
        if (model) return;
        applyImportState(readImportForm(), true);
        status('已应用导入模型调整，可撤销或导出模型。');
    });
    action('reset-import', () => {
        if (model) return;
        applyImportState(defaultImportState(), true);
        status('已重置导入模型的变换与材质。');
    });
    if (el('import-override-material')) {
        el('import-override-material').onchange = () => {
            if (!model) applyImportState(readImportForm(), true);
        };
    }
    action('back-projects', () => requestLeave('back-projects'));
    action('restore-revision', () => {
        const version = project?.versions.find(item => String(item.revision) === el('project-revision').value);
        if (!version) throw new Error('请重新选择要恢复的版本。');
        applyEdits();
        render(version.parameters);
        status('已恢复第 ' + version.revision + ' 版。保存时将创建新版本。');
    });
    action('undo', () => travel(previous, next, -1));
    action('redo', () => travel(next, previous, 1));
    action('generate', () => applyEdits(true));
    el('properties').oninput = event => {
        if (event.target === el('part-select')) return;
        syncColorHex(el('color').value);
        pendingEdit = true;
        update();
    };
    el('shape').onchange = () => {
        if (el('shape').value === 'round') el('depth').value = el('width').value;
        if (el('shape').value === 'sphere') {
            el('depth').value = el('height').value = el('width').value;
            el('operation').value = 'none';
            el('diameter-field').hidden = true;
        }
    };
    el('operation').onchange = () => { el('diameter-field').hidden = el('operation').value === 'none'; };
    action('add-cutter', () => {
        if (el('operation').value === 'none') { el('operation').value = 'subtract'; el('diameter-field').hidden = false; }
        else addTool({ operation: 'subtract', diameter: Math.min(readNumber('width'), readNumber('depth')) / 6 });
        pendingEdit = true;
        update();
    });
    action('add-part', () => {
        applyEdits();
        const parts = unpack(model);
        const [width, depth, height] = parts[selected].dimensions;
        const location = [...(parts[selected].location || [0, 0, 0])];
        location[0] += width * 1.2;
        parts.push({ shape: 'cube', dimensions: [width, depth, height], location });
        render(pack(parts), parts.length - 1);
    });
    action('remove-part', () => {
        const parts = unpack(model);
        parts.splice(selected, 1);
        render(pack(parts), 0);
    });
    action('transform', () => {
        applyEdits();
        const scale = readNumber('scale'), angle = readNumber('angle');
        render(transformScene(model, pivot(), scale, angle), selected);
        status('已调整当前模型。导出将包含本次变换。');
    });
    let pointer;
    canvas.addEventListener('pointerdown', event => { pointer = [event.clientX, event.clientY]; });
    canvas.addEventListener('pointerup', event => {
        if (!pointer || Math.hypot(event.clientX - pointer[0], event.clientY - pointer[1]) > 4 || compact) return;
        if (!group) {
            const info = selectImportedAt?.(event);
            if (info) {
                activateImported(info);
                update();
            }
            return;
        }
        const box = canvas.getBoundingClientRect();
        const ray = new THREE.Raycaster();
        ray.setFromCamera({ x: (event.clientX - box.x) / box.width * 2 - 1, y: 1 - (event.clientY - box.y) / box.height * 2 }, camera);
        const hit = ray.intersectObjects(group.children)[0];
        const index = hit ? group.children.indexOf(hit.object) : -1;
        if (index >= 0) attempt(() => { applyEdits(); focus(index); })();
    });
    const addMessage = (role, content) => {
        const item = document.createElement('p');
        item.className = role;
        const who = document.createElement('strong');
        who.textContent = role === 'user' ? '我' : '助手';
        item.append(who, document.createTextNode(content));
        const log = el('conversation');
        log.append(item);
        if (log.childElementCount > 24) log.firstElementChild.remove();
        log.scrollTop = log.scrollHeight;
        history = [...history, { role, content }].slice(-6);
    };
    action('submit-ai', () => {
            const instruction = el('instruction').value.trim();
            if (!instruction || !model || busy) return;
            applyEdits();
            remote('assistant', { instruction, parameters: model, selected, revision, history });
            addMessage('user', instruction);
            el('instruction').value = '';
            syncInstructionHeight();
            el('submit-ai').hidden = true;
            el('stop-ai').hidden = false;
            status('助手正在处理选中对象…');
    });
    el('instruction').oninput = syncInstructionHeight;
    let modelMeta = new Map();
    const thinkingOrder = ['off', 'low', 'high', 'xhigh'];
    const thinkingLabels = { off: '无', low: '低', high: '高', xhigh: '极高' };
    const applyThinkingUi = effort => {
        const normalized = Object.hasOwn(thinkingLabels, effort) ? effort : 'high';
        const label = thinkingLabels[normalized];
        const index = thinkingOrder.indexOf(normalized);
        const chip = el('thinking-chip');
        const text = el('thinking-chip-text');
        const title = el('thinking-popover-title');
        const modelText = el('thinking-popover-model');
        const slider = el('thinking-slider');
        if (chip) {
            chip.dataset.thinkingEffort = normalized;
            chip.classList.toggle('is-off', normalized === 'off');
            chip.setAttribute('aria-label', '思考程度：' + label);
            chip.title = '当前思考程度：' + label + '，点击调节';
        }
        if (text) text.textContent = label;
        if (title) {
            title.textContent = '思考 · ' + label;
            title.classList.toggle('is-off', normalized === 'off');
        }
        if (modelText) modelText.textContent = el('model-select')?.selectedOptions[0]?.textContent || '';
        if (slider) {
            slider.dataset.effortIndex = String(index);
            slider.classList.toggle('is-off', normalized === 'off');
        }
        for (const stop of document.querySelectorAll('.thinking-stop')) {
            const active = stop.dataset.thinkingEffort === normalized;
            stop.classList.toggle('is-active', active);
            stop.setAttribute('aria-checked', String(active));
        }
        for (const scale of document.querySelectorAll('[data-effort-scale]')) {
            scale.classList.toggle('is-active', scale.dataset.effortScale === normalized);
        }
    };
    const setThinkingPopoverOpen = open => {
        const pop = el('thinking-popover');
        const chip = el('thinking-chip');
        if (pop) pop.hidden = !open;
        if (chip) chip.setAttribute('aria-expanded', String(Boolean(open)));
    };
    const syncThinkingSelect = () => {
        const control = el('thinking-control');
        if (!control) return;
        const meta = modelMeta.get(el('model-select')?.value || '');
        if (!meta?.supportsThinking) {
            control.hidden = true;
            setThinkingPopoverOpen(false);
            return;
        }
        control.hidden = false;
        applyThinkingUi(meta.thinkingEffort || meta.defaultThinkingEffort || 'high');
    };
    el('model-select').onchange = () => {
        if (el('model-select').value) {
            syncThinkingSelect();
            send('select-model', { modelId: el('model-select').value });
        }
    };
    action('thinking-chip', () => {
        const pop = el('thinking-popover');
        if (pop) setThinkingPopoverOpen(pop.hidden);
    });
    for (const stop of document.querySelectorAll('.thinking-stop')) {
        stop.onclick = () => {
            const effort = stop.dataset.thinkingEffort;
            const meta = modelMeta.get(el('model-select')?.value || '');
            if (meta) meta.thinkingEffort = effort;
            applyThinkingUi(effort);
            send('select-thinking', { thinkingEffort: effort });
        };
    }
    action('thinking-reset', () => {
        const meta = modelMeta.get(el('model-select')?.value || '');
        if (!meta) return;
        const effort = meta.defaultThinkingEffort || 'high';
        meta.thinkingEffort = effort;
        applyThinkingUi(effort);
        send('select-thinking', { thinkingEffort: effort });
        setThinkingPopoverOpen(false);
    });
    document.addEventListener('click', event => {
        if (!event.target.closest?.('#thinking-control')) setThinkingPopoverOpen(false);
    });
    const setInspectorOpen = open => {
        const drawer = el('inspector-drawer');
        const btn = el('toggle-inspector');
        drawer.inert = !open;
        drawer.dataset.open = String(open);
        if (btn) btn.setAttribute('aria-pressed', String(Boolean(open)));
    };
    const setAssistantOpen = open => {
        const panel = el('assistant');
        const btn = el('toggle-ai');
        if (panel) panel.hidden = !open;
        if (btn) btn.setAttribute('aria-pressed', String(Boolean(open)));
        if (open) el('instruction')?.focus();
    };
    action('toggle-inspector', () => setInspectorOpen(el('inspector-drawer')?.dataset.open !== 'true'));
    action('close-inspector', () => setInspectorOpen(false));
    action('toggle-ai', () => setAssistantOpen(Boolean(el('assistant')?.hidden)));
    action('close-ai', () => setAssistantOpen(false));
    el('instruction').onkeydown = event => {
        if (event.key === 'Enter' && !event.isComposing && !event.shiftKey) { event.preventDefault(); el('submit-ai').click(); }
    };
    action('stop-ai', () => send('stop-ai'));
    action('to-chat', () => {
        if (model) applyEdits();
        remote('chat', { parameters: model, selected });
    });
    action('connection', () => send('connect'));
    function prepareOutput(output) {
        setInspectorOpen(true);
        el('blender-format').value = output;
        el('blender').scrollIntoView({ block: 'nearest' });
        el('run-blender').focus();
        status('已选择 ' + output.toUpperCase() + '，请核对模型后点击“提交操作”。');
    }
    action('run-blender', () => {
        applyEdits();
        remote('blender', { output: el('blender-format').value, parameters: model, selected,
            view: el('view').value, lighting: el('lighting').value });
    });
    for (const id of ['approve', 'reject', 'cancel', 'refresh']) action(id, () => remote(id));
    const receive = data => {
        if (data.type === 'studio-error') {
            loading = false;
            status(data.message, true);
            update();
        }
        if (data.type === 'studio-idle') {
            busy = false;
            el('submit-ai').hidden = false;
            el('stop-ai').hidden = true;
            update();
        }
        if (data.type === 'studio-connection') {
            el('connection').textContent = data.text;
            el('connection').classList.toggle('online', !!data.online);
        }
        if (data.type === 'studio-request-close') requestLeave('close-app');
        if (data.type === 'studio-models') {
            const select = el('model-select');
            const rows = Array.isArray(data.rows) ? data.rows : [];
            modelMeta = new Map(rows.map(row => [row.id, row]));
            select.replaceChildren();
            for (const row of rows) select.add(new Option(row.name, row.id));
            if (!rows.length) select.add(new Option(data.error || '暂无可用模型', ''));
            select.disabled = !rows.length;
            if (data.selected && rows.some(row => row.id === data.selected)) select.value = data.selected;
            select.title = select.selectedOptions[0]?.textContent || '选择用于建模助手的大模型';
            syncThinkingSelect();
        }
        if (data.type === 'studio-import-allowed') {
            el('file')?.click();
        }
        if (data.type === 'studio-project') {
            if (data.opening) render(data.row.versions.at(-1).parameters, 0, 'reset');
            dirty = !data.opening && data.sceneRevision !== revision;
            setProject(data.row);
            status(data.opening ? '已打开项目。' : '已保存第 ' + project.revision + ' 版。');
        }
        if (data.type === 'studio-scene') {
            if (!loading) return;
            render(data.parameters, 0, 'reset');
            setProjectTitle('对话模型');
            dirty = true;
            update();
            if (data.output && !compact) prepareOutput(data.output);
        }
        if (data.type === 'studio-suggestion') {
            if (data.revision !== revision || !model || pendingEdit) return status('场景已变化，未应用较早的建议。请按当前模型重试。', true);
            const value = data.value;
            if (value.parameters) render(value.parameters, value.selected);
            addMessage('assistant', value.answer);
            status(value.parameters ? '场景已更新，可以撤销。' : '已收到助手回复。');
            if (value.output) prepareOutput(value.output);
        }
        if (data.type === 'studio-job') {
            running = !!data.busy;
            setInspectorOpen(true);
            if (el('blender-section')) el('blender-section').open = true;
            el('job').hidden = false;
            el('job-text').textContent = data.text;
            el('approve').hidden = el('reject').hidden = !data.approval;
            el('cancel').hidden = !running || !!data.approval;
            el('refresh').hidden = !data.retry;
            el('job').scrollIntoView({ block: 'nearest' });
            status(data.text);
            update();
        }
    };
    window.addEventListener('message', event => {
        if (event.source !== window.parent || !event.data || event.data.token !== token) return;
        if (compact && event.data.type !== 'studio-scene') return;
        attempt(() => receive(event.data))();
    });
    if (!loading) render(defaultPart(), 0, 'reset');
    else { status('正在载入已核验模型…'); update(); }
    function requestImport() {
        if (loading) return;
        // 仅当存在未保存的参数化改动时弹确认；已处于导入模式时直接叠加导入下一个模型。
        if (model && !model.empty && (dirty || pendingEdit)) send('confirm-import', { dirty: true });
        else el('file')?.click();
    }
    function requestLeave(action) {
        send(action, { dirty: dirty || pendingEdit || importedDirty, imported: importedDirty });
    }
    send('ready');
    return { imported, applyEdits, requestImport, requestBack: () => requestLeave('back-projects') };
}
