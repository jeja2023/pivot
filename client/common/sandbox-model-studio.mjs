/* 三维场景编辑器只处理参数。原始网格及本机文件路径不通过消息传递。 */
import { hitTest } from './sandbox-model-interaction.mjs';
import { policy } from './sandbox-model-budget.mjs';
import { stillPanel } from './sandbox-model-still.mjs';
import { tourPanel } from './sandbox-model-tour.mjs';
import { library } from './sandbox-model-library.mjs';
import { prepareResources } from './sandbox-model-resources.mjs';
import { construct, scene } from './sandbox-model-construction.mjs';
import { editor, appendNode, groupNode, nodeTitle, patchSummary, rememberCamera, restoreCamera } from './sandbox-model-scene-editor.mjs';
import * as THREE from 'three';
import { names, buildScene, defaultPart, baseColor, transformScene } from './geometry.mjs';

const el = id => document.getElementById(id);
const token = location.hash.slice(1);
const send = (action, data = {}) => window.parent.postMessage({ type: 'pivot-studio', token, action, ...data }, '*');
const shapeNames = { cube: 'box', cylinder: 'round', sphere: 'sphere', rectangle: 'rectangle', polygon: 'polygon' };
const axes = ['X', 'Y', 'Z'];
const cutterFields = policy.modelProperties(true).cutters.items.properties;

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
function toolShape() {
    const rectangle = el('cutter-kind').value === 'rectangle';
    el('tool-width-label').textContent = rectangle ? '工具宽度' : '工具直径';
    el('tool-depth-field').hidden = !rectangle;
}
function geometryFields(spec) {
    for (const key of ['location', 'rotation']) {
        const host = el(key);
        const angle = key === 'rotation';
        host.replaceChildren();
        axes.forEach((axis, index) => numberField(host, axis, key + index,
            policy.geometry[key].items.minimum, policy.geometry[key].items.maximum, spec[key]?.[index] ?? 0,
            axis, (angle ? '旋转 ' : '位置 ') + axis));
    }
    if (scene.external(spec)) return;
    el('shape').value = shapeNames[spec.shape];
    ['width', 'depth', 'height'].forEach((id, index) => { el(id).value = spec.dimensions[index]; });
    el('color').value = '#' + new THREE.Color(...(spec.color || baseColor)).getHexString();
    syncColorHex(el('color').value);
    el('roughness').value = spec.roughness ?? 0.45;
    el('metallic').value = spec.metallic ?? 0;
    const first = spec.cutters?.[0];
    el('operation').value = first?.operation || 'none';
    el('cutter-kind').value = first?.shape || 'cylinder';
    el('diameter').value = first?.width || first?.diameter || Math.min(...spec.dimensions.slice(0, 2)) / 3;
    el('tool-depth').value = first?.depth || el('diameter').value;
    toolShape();
    el('offset-x').value = first?.x || 0;
    el('offset-y').value = first?.y || 0;
    el('diameter-field').hidden = !first;
    el('extra-cutters').replaceChildren();
    for (const tool of spec.cutters?.slice(1) || []) addTool(tool);
}
let toolSeq = 0;
function addTool(tool) {
    const container = el('extra-cutters');
    if (container.childElementCount >= policy.limits.partTools - 1) throw new Error('每个物体可添加 4 个圆柱工具。');
    const row = document.createElement('div');
    row.className = 'tool-row';
    const action = el('operation').cloneNode(true);
    action.removeAttribute('id');
    action.setAttribute('aria-label', '附加工具操作');
    action.querySelector('[value="none"]').remove();
    action.value = tool.operation;
    const fields = document.createElement('div');
    fields.className = 'triple';
    const prefix = 'tool-' + (++toolSeq);
    numberField(fields, tool.width ? '工具宽度' : '工具直径', prefix + '-d', cutterFields.diameter.minimum, cutterFields.diameter.maximum, tool.width || tool.diameter);
    if (tool.depth) numberField(fields, '工具深度', prefix + '-depth', cutterFields.diameter.minimum, cutterFields.diameter.maximum, tool.depth);
    numberField(fields, '偏移 X', prefix + '-x', cutterFields.x.minimum, cutterFields.x.maximum, tool.x || 0);
    numberField(fields, '偏移 Y', prefix + '-y', cutterFields.y.minimum, cutterFields.y.maximum, tool.y || 0);
    row.append(action, button('移除', () => { row.remove(); el('properties').dispatchEvent(new Event('input')); }), fields);
    container.append(row);
}

export function startStudio({ show, release, status, readNumber, draw, canvas, camera, controls, pivot, light, terrainChanged, importedTransform, selectImported, selectImportedAt, removeImported, movieSource }) {
    const compact = document.body.classList.contains('preview-only');
    const still = stillPanel(camera, controls);
    const nodeEditor = editor(numberField, readNumber, names);
    let calculation, proposal;
    const discard = () => { proposal = null; el('pending-patch').hidden = true; };
    el('cancel-build').onclick = () => calculation?.abort();
    el('cutter-kind').onchange = toolShape;
    window.addEventListener('pagehide', () => calculation?.abort(), { once: true });
    let model, group, selected = 0, revision = 0, project, dirty = false, busy = false, running = false;
    let previous = [], next = [], history = [], pendingEdit = false, loading = document.body.dataset.loading === 'true';
    let importChanges = [], importIndex = 0;
    const importHistories = new Map();
    let importedDirty = false;
    const attempt = fn => async () => {
        try { await fn(); } catch (error) { status(/[\u3400-\u9fff]/.test(error.message) ? error.message : '模型生成失败，请检查参数。', true); }
    };
    const action = (id, fn) => { el(id).onclick = attempt(fn); };
    const tour = tourPanel({ camera, controls, send, status, applyEdits,
        review: (input, signal) => panels.rpc('review', input, signal),
        suggest: async (value, version) => {
            if (proposal) throw new Error('请先处理现有建模建议。');
            await receive({ type: 'studio-suggestion', revision: version, value });
            setAssistantOpen(true);
        },
        environment: async (signal, sky) => {
            if (!group?.hasSet) return null;
            return panels.rpc('lighting', { edition: 1, model: scene.environmentMap(scene.visible(model), sky) }, signal);
        },
        current: () => ({ model, project, dirty: dirty || pendingEdit, proposal, source: movieSource().source, version: revision, restricted: !!group?.hasResources,
            locked: !!calculation || busy || loading || movieSource().importing }),
        applyTour: route => render({ ...model, tour: route }, selected)
    });
    const panels = library({ send, action, camera, controls, status,
        current: () => ({ model, project, dirty: dirty || pendingEdit, update }),
        async append(spec) {
            await applyEdits();
            await render(appendNode(model, selected, spec), model.nodes.length);
        }
    });
    const snapshot = () => ({ model, selected });
    const clearConversation = () => { discard(); history = []; el('conversation').replaceChildren(); };
    function update() {
        const locked = !!calculation || busy;
        tour.update(locked || loading);
        panels.update(locked);
        el('undo').disabled = locked || (model ? !previous.length : importIndex === 0);
        el('redo').disabled = locked || (model ? !next.length : importIndex >= importChanges.length - 1);
        el('properties').disabled = locked || (!model && loading);
        const current = model?.nodes[selected];
        el('remove-part').disabled = locked || !current || model.nodes.some(n => n.parentId === current.id);
        el('add-part').disabled = locked || !current || model.nodes.length >= scene.limits.nodes;
        el('transform').disabled = locked || !model || group?.userData.empty;
        for (const id of ['empty-add-cube', 'empty-add-cylinder', 'empty-add-sphere']) el(id).disabled = locked;
        const noHandoff = !!group?.hasResources || !!group?.hasSet;
        el('blender').disabled = !model || !!group?.userData.empty || noHandoff || locked || running;
        el('blender-section').hidden = !model || group?.userData.empty && !model.nodes.length || noHandoff;
        el('submit-ai').disabled = !model || locked || !!proposal;
        el('apply-patch').disabled = el('discard-patch').disabled = locked;
        el('save-project').disabled = !model || locked;
        el('restore-revision').disabled = locked;
        el('to-chat').disabled = locked || noHandoff || (!model && !running);
        el('to-chat').title = noHandoff ? '请隐藏资产与布景后再带到对话' : '带到对话';
        el('open').disabled = el('file').disabled = loading || locked;
        el('cancel-build').hidden = !calculation;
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
        if (!model.nodes.length) {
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
        const parts = model.nodes;
        const part = parts[index];
        nodeEditor.show(model, selected);
        if (part.type !== 'Group') geometryFields(part);
        const partSelect = el('part-select');
        el('part-select-row').hidden = parts.length <= 1;
        partSelect.replaceChildren();
        parts.forEach((item, i) => partSelect.add(new Option(nodeTitle(item, i, names), String(i))));
        partSelect.value = String(index);
        clearOutline();
        const target = group.getObjectByProperty('nodeId', part.id);
        if (parts.length > 1 && !compact && target && group.parent) {
            outline = new THREE.BoxHelper(target, new THREE.Color(getComputedStyle(document.body).getPropertyValue('--primary').trim()));
            group.parent.parent.parent.add(outline);
        }
        draw();
        update();
    }
    async function render(parameters, index = 0, mode = 'edit') {
        if (calculation) throw new Error('请等待计算完成或取消计算。');
        let buffers, resources;
        if (parameters.nodes.some(n => n.cutters || scene.external(n))) {
            calculation = new AbortController();
            update();
            status(parameters.nodes.some(n => n.cutters) ? '正在计算布尔工具…' : '正在核对受控资源…');
            try {
                buffers = await construct(parameters, calculation.signal, (n, total) => status('布尔运算 ' + n + ' / ' + total));
                resources = await prepareResources(parameters, buffers, calculation.signal, panels.rpc, { camera, controls, draw, status, terrainChanged });
            } finally {
                calculation = null;
                loading = false;
                update();
            }
        }
        const object = buildScene(parameters, release, buffers, resources);
        try {
            const single = parameters.nodes.length === 1 && parameters.nodes[0].type === 'Primitive';
            show(object, object.userData.empty ? '空白画布' : single ? names[parameters.nodes[0].shape] : '组合模型');
        } catch (error) { release(object); throw error; }
        discard();
        importedDirty = false;
        importHistories.clear();
        light(parameters.light.preset);
        el('lighting').value = parameters.light.preset;
        restoreCamera(parameters.camera, camera, controls);
        for (const resource of resources?.values() || []) resource.startTerrain?.();
        if (mode === 'reset') { previous = []; next = []; clearConversation(); }
        else if (mode === 'edit') {
            if (model) previous = [...previous, snapshot()].slice(-50);
            next = [];
        }
        model = parameters;
        group = object;
        tour.sync(model.tour, mode === 'reset' || mode === 'travel');
        dirty = mode !== 'reset';
        revision++;
        loading = false;
        focus(Math.max(0, Math.min(index, model.nodes.length - 1)));
        if (object.userData.empty && model.nodes.length) status('没有可见构件，请在对象属性中显示节点或添加对象。');
    }
    function formPart() {
        const shape = Object.keys(shapeNames).find(key => shapeNames[key] === el('shape').value);
        const dimensions = ['width', 'depth', 'height'].map(readNumber);
        const cutters = [];
        if (el('operation').value !== 'none') {
            const x = readNumber('offset-x'), y = readNumber('offset-y');
            const diameter = readNumber('diameter');
            const size = el('cutter-kind').value === 'rectangle' ? { shape: 'rectangle', width: diameter, depth: readNumber('tool-depth') } : { diameter };
            cutters.push({ operation: el('operation').value, ...size, x, y });
        }
        for (const row of el('extra-cutters').children) {
            const values = [...row.querySelectorAll('input')].map(input => readNumber(input.id));
            const [x, y] = values.slice(-2);
            const size = values.length === 4 ? { shape: 'rectangle', width: values[0], depth: values[1] } : { diameter: values[0] };
            cutters.push({ operation: row.querySelector('select').value, ...size, x, y });
        }
        const part = { shape, dimensions, location: axes.map((_, i) => readNumber('location' + i)),
            rotation: axes.map((_, i) => readNumber('rotation' + i)),
            color: new THREE.Color(el('color').value).toArray(), metallic: readNumber('metallic'), roughness: readNumber('roughness') };
        const before = model.nodes[selected];
        if (before && new THREE.Color(...(before.color || baseColor)).getHexString() === el('color').value.slice(1)) {
            if (before.color) part.color = before.color;
            else delete part.color;
        }
        if (cutters.length) part.cutters = cutters;
        return part;
    }
    async function applyEdits(force = false) {
        if (calculation) throw new Error('请等待计算完成或取消计算。');
        if (!pendingEdit && !force) return;
        if (model?.nodes[selected]) await render(nodeEditor.read(model, selected, formPart), selected);
    }
    async function travel(from, to, delta) {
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
            const target = from[from.length - 1];
            await render(target.model, target.selected, 'travel');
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
        const wasParametric = !!model;
        model = group = null;
        if (wasParametric) tour.sync(undefined, true);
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
    action('save-project', async () => {
        await applyEdits();
        discard();
        if (!model) return;
        remote('save', { id: project?.id, revision: project?.revision,
            parameters: model, name: project?.name || el('project-title').textContent, sceneRevision: revision });
    });
    el('part-select').onchange = attempt(async () => {
        // 提交先前的编辑会重建下拉选项，须提前记住用户刚选择的对象。
        const target = Number(el('part-select').value);
        try {
            await applyEdits();
            focus(target);
        } finally {
            el('part-select').value = String(selected);
        }
    });
    const first = spec => render(appendNode(model, 0, spec));
    action('empty-add-cube', () => first(defaultPart()));
    action('empty-add-cylinder', () => first({ shape: 'cylinder', dimensions: [40, 40, 32] }));
    action('empty-add-sphere', () => first({ shape: 'sphere', dimensions: [40, 40, 40] }));
    action('group-node', async () => {
        await applyEdits();
        await render(groupNode(model, selected), model.nodes.length);
    });
    action('capture-camera', async () => {
        const saved = rememberCamera(model, camera, controls);
        await applyEdits();
        await render({ ...model, camera: saved.camera }, selected);
    });
    action('clear-camera', async () => {
        await applyEdits();
        await render({ ...model, camera: null }, selected);
    });
    if (el('import-select')) {
        el('import-select').onchange = () => {
            if (model || !selectImported) return;
            const info = selectImported(el('import-select').value);
            activateImported(info);
            update();
        };
    }
    action('remove-import', async () => {
        if (model || !removeImported) return;
        const id = el('import-select')?.value;
        if (!id) return;
        const info = removeImported(id);
        if (!info) return;
        if (info.empty) {
            importedDirty = false;
            importHistories.clear();
            await render(scene.create(), 0, 'reset');
            setProjectTitle('空白画布');
            status('已移除全部导入模型，当前为空白画布。');
            return;
        }
        for (const key of info.removed || [id]) importHistories.delete(key);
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
    action('restore-revision', async () => {
        const version = project?.versions.find(item => String(item.revision) === el('project-revision').value);
        if (!version) throw new Error('请重新选择要恢复的版本。');
        await applyEdits();
        await render(version.parameters);
        status('已恢复第 ' + version.revision + ' 版。保存时将创建新版本。');
    });
    action('undo', () => travel(previous, next, -1));
    action('redo', () => travel(next, previous, 1));
    action('generate', () => applyEdits(true));
    el('properties').oninput = event => {
        if (event.target === el('part-select')) return;
        discard();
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
        discard();
        if (el('operation').value === 'none') { el('operation').value = 'subtract'; el('diameter-field').hidden = false; }
        else addTool({ operation: 'subtract', diameter: Math.min(readNumber('width'), readNumber('depth')) / 6 });
        pendingEdit = true;
        update();
    });
    action('add-part', async () => {
        await applyEdits();
        const current = model.nodes[selected];
        const dimensions = current.dimensions || [40, 40, 16];
        const location = [...(current.location || [0, 0, 0])];
        location[0] += dimensions[0] * 1.2;
        return render(appendNode(model, selected, { shape: 'cube', dimensions, location }), model.nodes.length);
    });
    action('remove-part', () => render({ ...model, nodes: model.nodes.filter((_, i) => i !== selected) }));
    action('transform', async () => {
        const scale = readNumber('scale'), angle = readNumber('angle');
        await applyEdits();
        await render(transformScene(model, pivot(), scale, angle), selected);
        status('已调整当前模型。导出将包含本次变换。');
    });
    let pointer;
    canvas.addEventListener('pointerdown', event => { pointer = [event.clientX, event.clientY]; });
    canvas.addEventListener('pointerup', event => {
        if (calculation || busy || !pointer || Math.hypot(event.clientX - pointer[0], event.clientY - pointer[1]) > 4 || compact) return;
        if (!group) {
            const info = selectImportedAt?.(event);
            if (info) {
                activateImported(info);
                update();
            }
            return;
        }
        const box = canvas.getBoundingClientRect();
        const hit = hitTest(group, camera, { x: (event.clientX - box.x) / box.width * 2 - 1,
            y: 1 - (event.clientY - box.y) / box.height * 2 });
        let target = hit?.object;
        while (target && !target.nodeId) target = target.parent;
        const index = target ? model.nodes.findIndex(n => n.id === target.nodeId) : -1;
        if (index >= 0) attempt(async () => { await applyEdits(); focus(index); })();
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
    action('discard-patch', () => { discard(); update(); status('已放弃建议，原场景未变。'); });
    action('apply-patch', () => {
        if (!proposal || proposal.revision !== revision || dirty || pendingEdit) throw new Error('场景已变化，请重新发送要求。');
        remote('patch', { patch: proposal.patch, revision, projectId: project.id });
        status('正在校验并保存补丁…');
    });
    action('submit-ai', async () => {
        const instruction = el('instruction').value.trim();
        if (!instruction || !model || busy) return;
        await applyEdits();
        if (dirty || !project) throw new Error('请先保存手动改动，再基于该版本发送要求。');
        remote('assistant', { instruction, revision, projectId: project.id, baseRevision: project.revision,
            selectedId: model.nodes[selected]?.id ?? null,
            history: history.map(item => ({ role: item.role, content: item.content.slice(0, 500) })) });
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
        const normalized = Object.prototype.hasOwnProperty.call(thinkingLabels, effort) ? effort : 'high';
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
    const handoff = () => model ? scene.toBlender(model, model.nodes[selected]?.id) : {};
    action('to-chat', async () => {
        if (model) await applyEdits();
        remote('chat', handoff());
    });
    action('connection', () => send('connect'));
    function prepareOutput(output) {
        setInspectorOpen(true);
        el('blender-format').value = output;
        still.sync();
        el('blender-section').open = true;
        el('blender').scrollIntoView({ block: 'nearest' });
        el('run-blender').focus();
        status('已选择 ' + output.toUpperCase() + '，请核对模型后点击“提交操作”。');
    }
    action('run-blender', async () => {
        await applyEdits();
        remote('blender', { ...still.settings(), ...handoff() });
    });
    for (const id of ['approve', 'reject', 'cancel', 'refresh']) action(id, () => remote(id));
    const receive = async data => {
        if (data.type === 'studio-movie') return tour.result(data);
        panels.receive(data);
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
            still.connect(data);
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
            const latest = data.row.versions[data.row.versions.length - 1];
            const changed = !data.opening && (data.sceneRevision !== revision || pendingEdit);
            if (data.opening) await render(latest.parameters, 0, 'reset');
            else if (!changed) {
                const map = data.row.assigned || {};
                // 服务器签发的正式标识同时替换画布、撤销和重做栈的草稿引用。
                const rekey = n => ({ ...n, id: map[n.id] || n.id, ...(n.parentId ? { parentId: map[n.parentId] || n.parentId } : {}) });
                for (const entry of [...previous, ...next]) {
                    entry.model = { ...entry.model, nodes: entry.model.nodes.map(rekey), light: rekey(entry.model.light),
                        camera: entry.model.camera && rekey(entry.model.camera) };
                }
                model = latest.parameters;
                group.traverse(node => { if (map[node.nodeId]) node.nodeId = map[node.nodeId]; });
                focus(selected);
            }
            dirty = changed;
            setProject(data.row);
            if (data.opening && model?.tour) {
                tour.show();
                setInspectorOpen(true);
            }
            status(data.opening ? '已打开项目。'
                : '已保存第 ' + project.revision + ' 版。' + (changed ? '画布还有未保存的改动。' : ''));
            if (data.opening && data.autoTour && model?.tour) el('tour-export').click();
        }
        if (data.type === 'studio-patch') {
            const result = data.receipt;
            if (!proposal || result.patchId !== proposal.patch.patchId || result.revision !== project.revision + 1
                || data.revision !== revision || pendingEdit) return status('项目已变化，请重新打开并核对最新版本。', true);
            const parameters = result.version.parameters;
            const index = parameters.nodes.findIndex(n => n.id === (result.selectedId || model.nodes[selected]?.id));
            try { await render(parameters, Math.max(0, index)); }
            catch { return status('补丁已保存，预览未完成。可重试同一补丁或重新打开项目。', true); }
            dirty = false;
            setProject({ ...project, revision: result.revision, versions: [...project.versions, result.version].slice(-30) });
            if (parameters.tour) tour.show();
            status('补丁已保存为第 ' + result.revision + ' 版。撤销后保存可恢复。');
        }
        if (data.type === 'studio-scene') {
            if (!loading) return;
            await render(data.parameters, 0, 'reset');
            setProjectTitle('对话模型');
            dirty = true;
            update();
            if (data.output && !compact) prepareOutput(data.output);
        }
        if (data.type === 'studio-suggestion') {
            if (data.revision !== revision || !model || pendingEdit) return status('场景已变化，未应用较早的建议。请按当前模型重试。', true);
            const value = data.value;
            addMessage('assistant', value.answer);
            if (value.patch && project && value.patch.baseRevision === project.revision) {
                proposal = { patch: value.patch, revision };
                el('patch-summary').textContent = patchSummary(model, value.patch, names);
                el('pending-patch').hidden = false;
                el('apply-patch').textContent = '应用并保存（' + value.patch.operationCount + ' 步）';
                update();
                return status('建议待确认，应用后将在服务器保存新版本。');
            }
            status('已收到助手回复。');
        }
        if (data.type === 'studio-job') {
            const first = !running || data.approval && el('approve').hidden;
            running = !!data.busy;
            if (first) setInspectorOpen(true);
            if (el('blender-section')) el('blender-section').open = true;
            el('job').hidden = false;
            el('job-text').textContent = data.text;
            el('job-progress').hidden = !data.rendering;
            el('approve').hidden = el('reject').hidden = !data.approval;
            el('cancel').hidden = !running || !!data.approval;
            el('refresh').hidden = !data.retry;
            if (first || !running) el('job').scrollIntoView({ block: 'nearest' });
            status(String(data.text || '').split('\n')[0]);
            update();
        }
    };
    window.addEventListener('message', event => {
        if (event.source !== window.parent || !event.data || event.data.token !== token) return;
        if (compact && event.data.type !== 'studio-scene') return;
        attempt(() => receive(event.data))();
    });
    if (!loading) attempt(() => render(scene.create([defaultPart()]), 0, 'reset'))();
    else { status('正在载入已核验模型…'); update(); }
    function requestImport() {
        if (loading) return;
        // 仅当存在未保存的参数化改动时弹确认；已处于导入模式时直接叠加导入下一个模型。
        if (model && (dirty || pendingEdit)) send('confirm-import', { dirty: true });
        else el('file')?.click();
    }
    function requestLeave(action) {
        tour.cancel();
        send(action, { dirty: dirty || pendingEdit || importedDirty, imported: importedDirty });
    }
    send('ready');
    return { imported, applyEdits, requestImport, activateImported, hasSavedCamera: () => !!model?.camera,
        requestBack: () => requestLeave('back-projects') };
}
