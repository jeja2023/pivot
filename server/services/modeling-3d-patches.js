'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { canonicalJson } = require('./canonical-json');
const scene = require('../../client/common/sandbox-model-scene');
const { check: ensureScene, keys, identifier } = scene;
const ops = ['add', 'update', 'delete', 'array', 'group', 'setCamera', 'setLight', 'buildWorld', 'setTour', 'buildFilm', 'place'];
const owns = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
const initialProjectId = (userId, patchId) => 'model_' + digest([userId, patchId]);

// 草稿标识只在本次提交内用于关联父子关系。保留当前项目历史中的标识，拒绝借用其他项目的节点。
function assignIds(value, versions) {
    scene.validate(value);
    const known = new Map(), assigned = new Map();
    for (const version of versions) {
        const v = version.parameters;
        for (const item of [...v.nodes, v.light, v.camera].filter(Boolean)) known.set(item.id, item.type);
    }
    for (const item of [...value.nodes, value.light, value.camera].filter(Boolean)) {
        const prior = known.get(item.id);
        if (!prior) {
            ensureScene(item.id.startsWith('draft_'), '节点不属于本项目，请重新打开并核对历史版本。');
            assigned.set(item.id, randomUUID());
        } else ensureScene(prior === item.type || [prior, item.type].every(k => ['Primitive', 'Instance'].includes(k)));
    }
    function replace(item) {
        if (!item) return null;
        const result = { ...item, id: assigned.get(item.id) || item.id };
        if (assigned.has(item.parentId)) result.parentId = assigned.get(item.parentId);
        return result;
    }
    return { parameters: { ...value, nodes: value.nodes.map(replace), light: replace(value.light), camera: replace(value.camera) },
        assigned: Object.fromEntries(assigned) };
}

function validatePatch(patch) {
    const names = ['patchId', 'baseRevision', 'operationCount', 'operations'];
    keys(patch, names, names);
    ensureScene(identifier(patch.patchId) && Number.isSafeInteger(patch.baseRevision) && patch.baseRevision >= 0
        && Array.isArray(patch.operations) && patch.operations.length === patch.operationCount
        && patch.operationCount > 0 && patch.operationCount <= scene.limits.operations, '补丁标识、修订号或操作数无效，每批最多 32 步。');
    for (const action of patch.operations) ensureScene(ops.includes(action?.op), '不支持此建模操作，请重新描述要求。');
    let bytes;
    try { bytes = Buffer.byteLength(JSON.stringify(patch)); } catch { ensureScene(false); }
    ensureScene(bytes <= 65536, '补丁过大，请分批提交。');
    try { return digest(patch); } catch { ensureScene(false); }
}

function applyPatch(source, patch, { preview = false } = {}) {
    validatePatch(patch);
    const value = globalThis.structuredClone(scene.validate(source));
    const refs = new Map();
    let selectedId = null;
    const target = key => {
        const item = value.nodes.find(n => n.id === (refs.get(key) || key));
        ensureScene(item, '目标节点不属于当前项目或已被移除，请重新选择。');
        return item;
    };
    function append(item, ref) {
        if (ref !== undefined) {
            ensureScene(typeof ref === 'string' && /^\$[a-zA-Z0-9_]{1,20}$/.test(ref) && !refs.has(ref));
            refs.set(ref, item.id);
        }
        if (owns(item, 'parentId')) item.parentId = target(item.parentId).id;
        value.nodes.push(item);
        selectedId = item.id;
    }
    const aliases = new Map();
    for (const [index, step] of patch.operations.entries()) {
        const start = value.nodes.length;
        switch (step.op) {
        case 'buildFilm':
            keys(step, ['op', 'plan'], ['plan']);
            ensureScene(!source.nodes.length && !value.nodes.length, '请在空白项目中布置影视场景。');
            selectedId = require('./modeling-3d-film').buildFilm(value, step.plan);
            break;
        case 'place':
            keys(step, ['op', 'node', 'ref'], ['node']);
            keys(step.node, ['model', 'name', ...scene.actorFields, 'location', 'rotation', 'scale', 'parentId'], ['model']);
            append({ type: 'SetPiece', id: randomUUID(), edition: 1, ...step.node }, step.ref);
            break;
        case 'buildWorld':
            keys(step, ['op', 'plan'], ['plan']);
            ensureScene(!source.nodes.length && !value.nodes.length, '请在空白项目中生成整个场景。');
            require('./modeling-3d-world').buildWorld(value, step.plan);
            selectedId = value.nodes[0].id;
            break;
        case 'setTour':
            keys(step, ['op', 'tour'], ['tour']);
            value.tour = scene.validateTour(step.tour);
            break;
        case 'add': {
            keys(step, ['op', 'node', 'ref'], ['node']);
            keys(step.node, ['name', 'parentId', 'visible', ...scene.solid]);
            append({ ...step.node, type: 'Primitive', id: randomUUID() }, step.ref);
            break;
        }
        case 'update': {
            keys(step, ['op', 'id', 'changes'], ['id', 'changes']);
            const item = target(step.id);
            const changes = step.changes;
            keys(changes, ['name', 'visible', 'parentId', ...(scene.external(item) ? ['location', 'rotation', 'scale'] : scene.solid),
                ...(scene.piece(item) && scene.cast.includes(item.model) ? scene.actorFields : [])]);
            ensureScene(Object.keys(changes).length);
            for (const [key, v] of Object.entries(changes)) {
                if (v === null && ['parentId', 'cutters', 'points', 'surface', 'cues', 'start', 'end'].includes(key)) delete item[key];
                else item[key] = key === 'parentId' ? target(v).id : v;
            }
            selectedId = item.id;
            break;
        }
        case 'delete': {
            keys(step, ['op', 'id'], ['id']);
            const item = target(step.id);
            ensureScene(!value.nodes.some(n => n.parentId === item.id), '请先移出组内构件，再删除空组。');
            value.nodes.splice(value.nodes.indexOf(item), 1);
            if (selectedId === item.id) selectedId = null;
            break;
        }
        case 'array': {
            keys(step, ['op', 'id', 'array'], ['id', 'array']);
            const item = target(step.id);
            ensureScene(item.type === 'Primitive' || item.type === 'Instance');
            item.type = step.array === null ? 'Primitive' : 'Instance';
            if (step.array === null) delete item.array;
            else item.array = step.array;
            selectedId = item.id;
            break;
        }
        case 'group': {
            keys(step, ['op', 'name', 'ids', 'parentId', 'ref'], ['name', 'ids']);
            ensureScene(Array.isArray(step.ids) && step.ids.length <= scene.limits.nodes);
            const children = step.ids.map(target);
            ensureScene(new Set(children).size === children.length);
            const item = { id: randomUUID(), type: 'Group', name: step.name };
            if (owns(step, 'parentId')) item.parentId = step.parentId;
            append(item, step.ref);
            for (const child of children) child.parentId = item.id;
            break;
        }
        case 'setCamera':
            keys(step, ['op', 'camera'], ['camera']);
            if (step.camera === null) value.camera = null;
            else {
                keys(step.camera, ['position', 'target', 'fov']);
                value.camera = { ...step.camera, type: 'Camera', id: value.camera?.id || randomUUID() };
            }
            break;
        case 'setLight':
            keys(step, ['op', 'preset', ...scene.lightingFields]);
            ensureScene(Object.keys(step).length > 1);
            for (const key of ['preset', ...scene.lightingFields]) {
                if (step[key] === null && key !== 'preset') delete value.light[key];
                else if (owns(step, key)) value.light[key] = step[key];
            }
            break;
        }
        // 续编只能引用本批前序步骤实际创建的节点。预览使用稳定别名，正式提交仍签发新标识。
        for (let i = start; i < value.nodes.length; i++) {
            const id = value.nodes[i].id;
            const alias = 'preview_' + index + '_' + (i - start);
            ensureScene(!source.nodes.some(n => n.id === alias));
            refs.set(alias, id);
            aliases.set(id, alias);
        }
        // 中间步骤同样校验，防止非法字段在后续删除时逃过检查并写入回执。
        scene.validate(value);
    }
    if (preview) {
        for (const n of value.nodes) {
            if (aliases.has(n.id)) n.id = aliases.get(n.id);
            if (aliases.has(n.parentId)) n.parentId = aliases.get(n.parentId);
        }
        selectedId = aliases.get(selectedId) || selectedId;
        scene.validate(value);
    }
    return { parameters: value, selectedId };
}

module.exports = { assignIds, validatePatch, applyPatch, initialProjectId };
