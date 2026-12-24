import { scene } from './sandbox-model-construction.mjs';
import { showPerformance, readPerformance } from './sandbox-model-cinema.mjs';

const el = id => document.getElementById(id);
const draftId = () => 'draft_' + Array.from(crypto.getRandomValues(new Uint32Array(4))).join('_');
export const nodeTitle = (item, index, names) => (item.visible === false ? '已隐藏 · ' : '') +
    (item.name || ({ Group: '分组', AssetRef: '资产', Terrain: '地形', SetPiece: '内置布景' }[item.type] || names[item.shape]) + ' ' + (index + 1))
    + (item.type === 'Instance' ? ' × ' + scene.count(item) : '');

export function patchSummary(model, patch, names) {
    const labels = { add: '添加', update: '修改', delete: '删除', array: '调整阵列', group: '分组', setCamera: '设置机位',
        setLight: '设置灯光', buildWorld: '创建完整场景与漫游路线', setTour: '设置漫游视频',
        buildFilm: '创建影视试拍场景与路线', place: '添加内置素材' };
    const counts = new Map();
    const removed = [];
    for (const step of patch.operations) {
        counts.set(step.op, (counts.get(step.op) || 0) + 1);
        if (step.op === 'delete') {
            const index = model.nodes.findIndex(n => n.id === step.id);
            if (index >= 0) removed.push(nodeTitle(model.nodes[index], index, names));
        }
    }
    return [...counts].map(([op, count]) => labels[op] + ' ' + count + ' 项').join('、')
        + (removed.length ? '。将移除' + removed.join('、') : '');
}

export function appendNode(model, selected, spec) {
    const current = model.nodes[selected];
    const parentId = current?.type === 'Group' ? current.id : current?.parentId;
    const item = { id: draftId(), type: 'Primitive', ...spec };
    if (parentId) item.parentId = parentId;
    return { ...model, nodes: [...model.nodes, item] };
}

export function groupNode(model, selected) {
    const current = model.nodes[selected];
    const group = { id: draftId(), type: 'Group', name: '分组 ' + (model.nodes.length + 1) };
    if (current.parentId) group.parentId = current.parentId;
    const nodes = model.nodes.map(n => n === current ? { ...n, parentId: group.id } : n);
    return { ...model, nodes: [...nodes, group] };
}

export function rememberCamera(model, camera, controls) {
    const zUp = point => [point.x, -point.z, point.y];
    return { ...model, camera: { type: 'Camera', id: model.camera?.id || draftId(),
        position: zUp(camera.position), target: zUp(controls.target), fov: camera.fov } };
}

export function restoreCamera(spec, camera, controls) {
    if (!spec) return;
    const set = (target, [x, y, z]) => target.set(x, z, -y);
    set(camera.position, spec.position);
    set(controls.target, spec.target);
    camera.fov = spec.fov;
    const distance = camera.position.distanceTo(controls.target);
    controls.minDistance = Math.min(controls.minDistance, distance);
    controls.maxDistance = Math.max(controls.maxDistance, distance);
    controls.update();
    camera.updateProjectionMatrix();
}

export function editor(numberField, readNumber, names) {
    const kind = el('array-kind');
    const fields = el('array-fields');
    const shapes = el('shape');
    const parent = el('node-parent');
    const properties = el('properties');
    const groupHidden = Array.from(properties.children).filter(child =>
        child.matches('.field-group,.inline-field') && !['node-fields', 'part-select-row'].includes(child.id));
    function arrayFields(array = {}) {
        fields.replaceChildren();
        if (kind.value === 'none') return;
        const row = () => {
            const div = document.createElement('div');
            div.className = 'triple';
            fields.append(div);
            return div;
        };
        const counts = row();
        if (kind.value === 'grid') {
            numberField(counts, '列数', 'array-columns', 1, 4096, array.columns ?? 2);
            numberField(counts, '行数', 'array-rows', 1, 4096, array.rows ?? 2);
            numberField(counts, '阵列角度', 'array-angle', -360, 360, array.angle ?? 0);
        } else numberField(counts, kind.value === 'floors' ? '层数' : '数量', 'array-count', 2, 4096, array.count ?? 2);
        if (kind.value === 'floors') numberField(counts, '层高', 'array-step', 0.001, 10000, array.step ?? Number(el('height').value));
        else {
            const steps = row();
            const grid = kind.value === 'grid';
            const defaults = [Number(el('width').value) * 1.2, grid ? Number(el('depth').value) * 1.2 : 0, 0];
            for (let i = 0; i < (grid ? 2 : 3); i++) {
                numberField(steps, '间距 ' + 'XYZ'[i], 'array-step-' + i, -10000, 10000, array.step?.[i] ?? defaults[i]);
            }
        }
    }
    kind.onchange = () => arrayFields();
    shapes.addEventListener('change', () => { el('polygon-field').hidden = shapes.value !== 'polygon'; });
    function show(model, selected) {
        const item = model.nodes[selected];
        showPerformance(item, model.light);
        const group = item?.type === 'Group';
        const resource = scene.external(item);
        groupHidden.forEach(child => { child.hidden = group || resource && !['location-group', 'rotation-group'].includes(child.id); });
        el('resource-transform').hidden = !resource;
        if (resource) {
            el('actor-fields').hidden = !scene.cast.includes(item.model);
            if (!el('actor-fields').hidden) {
                el('actor-emotion').value = item.emotion;
                el('actor-speaking').checked = item.speaking;
            }
            el('resource-label').textContent = scene.piece(item) ? '内置影视素材 · 第 ' + item.edition + ' 版'
                : (item.type === 'Terrain' ? '地形' : '代理') + ' · 第 ' + item.version + ' 版 · ' + item.digest.slice(0, 12);
            el('resource-scale').value = item.scale || 1;
        }
        el('polygon-field').hidden = item?.shape !== 'polygon';
        el('add-cutter').hidden = group || resource;
        el('node-name').value = item.name || '';
        el('scene-unit').value = model.unit;
        el('polygon-points').value = (item.points || [[-0.5, -0.5], [0.5, -0.5], [0, 0.5]]).map(pair => pair.join(' ')).join('\n');
        el('node-visible').checked = item.visible !== false;
        el('node-light').value = model.light.preset;
        el('clear-camera').disabled = !model.camera;
        parent.replaceChildren(new Option('场景根节点', ''));
        model.nodes.forEach((n, i) => {
            if (n.type === 'Group' && n.id !== item.id) parent.add(new Option(nodeTitle(n, i, names), n.id));
        });
        parent.value = item.parentId || '';
        el('array-field').hidden = group || resource;
        kind.value = item.array?.kind || 'none';
        arrayFields(item.array);
    }
    function read(model, selected, formPart) {
        const before = model.nodes[selected];
        const item = { ...before, visible: el('node-visible').checked };
        if (el('node-name').value.trim()) item.name = el('node-name').value.trim();
        else delete item.name;
        if (parent.value) item.parentId = parent.value;
        else delete item.parentId;
        if (scene.external(item)) {
            if (scene.cast.includes(item.model)) {
                item.emotion = el('actor-emotion').value;
                item.speaking = el('actor-speaking').checked;
            }
            item.scale = readNumber('resource-scale');
            for (const key of ['location', 'rotation']) item[key] = [0, 1, 2].map(i => readNumber(key + i));
        } else if (item.type !== 'Group') {
            const spec = formPart();
            if (spec.shape === 'polygon') {
                spec.points = el('polygon-points').value.trim().split(/\n/).map(line => line.trim().split(/[\s,，]+/).map(Number));
            }
            for (const key of scene.solid) delete item[key];
            Object.assign(item, spec);
            item.type = kind.value === 'none' ? 'Primitive' : 'Instance';
            delete item.array;
            if (kind.value === 'grid') item.array = { kind: 'grid', columns: readNumber('array-columns'), rows: readNumber('array-rows'),
                step: [readNumber('array-step-0'), readNumber('array-step-1')], angle: readNumber('array-angle') };
            if (kind.value === 'linear' || kind.value === 'floors') item.array = { kind: kind.value, count: readNumber('array-count'),
                step: kind.value === 'floors' ? readNumber('array-step') : [0, 1, 2].map(i => readNumber('array-step-' + i)) };
        }
        const nodes = model.nodes.map(n => n === before ? item : n);
        const light = { ...model.light, preset: el('node-light').value };
        readPerformance(item, light, readNumber);
        return scene.validate({ ...model, unit: el('scene-unit').value, nodes, light });
    }
    return { show, read };
}
