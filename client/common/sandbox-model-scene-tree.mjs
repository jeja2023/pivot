import * as THREE from 'three';
import { scene } from './sandbox-model-construction.mjs';
import { nodeTitle, groupNode } from './sandbox-model-scene-editor.mjs';
import { finishes } from './sandbox-model-surfaces.mjs';

const el = id => document.getElementById(id);

// 分组本身没有变换。移动组与组内对象时，每个子构件只应平移一次。
function targets(model, ids) {
    const byId = new Map(model.nodes.map(n => [n.id, n]));
    const selected = new Set(ids);
    const inherited = n => {
        while (n.parentId) {
            if (selected.has(n.parentId)) return true;
            n = byId.get(n.parentId);
        }
        return false;
    };
    return {
        selected,
        roots: model.nodes.filter(n => selected.has(n.id) && !inherited(n)),
        parts: model.nodes.filter(n => n.type !== 'Group' && (selected.has(n.id) || inherited(n)))
    };
}

export function batchChange(model, ids, command, value) {
    const { selected, roots, parts } = targets(model, ids);
    scene.check(ids.length > 1 && selected.size === ids.length && ids.every(id => model.nodes.some(n => n.id === id)),
        '所选对象已变化，请重新选择。');
    let nodes;
    if (command === 'group') {
        const next = groupNode(model, model.nodes.indexOf(roots[0]));
        const parent = next.nodes[next.nodes.length - 1];
        if (roots.some(n => n.parentId !== parent.parentId)) delete parent.parentId;
        nodes = next.nodes.map((n, i) => roots.includes(model.nodes[i]) ? { ...n, parentId: parent.id } : n);
    } else if (command === 'delete') {
        scene.check(!model.nodes.some(n => selected.has(n.parentId) && !selected.has(n.id)), '分组仍有未选中的子节点，请先移出或选中全部子节点。');
        nodes = model.nodes.filter(n => !selected.has(n.id));
    } else if (command === 'show' || command === 'hide') {
        nodes = model.nodes.map(n => selected.has(n.id) ? { ...n, visible: command === 'show' } : n);
    } else if (command === 'move') {
        scene.check(parts.length && value.some(v => v !== 0), '请选择可移动的构件，并至少填写一个非零偏移量。');
        nodes = model.nodes.map(n => parts.includes(n)
            ? { ...n, location: value.map((v, i) => v + (n.location?.[i] || 0)) } : n);
    } else if (command === 'surface') {
        scene.check(scene.surfaces.includes(value) && parts.length && parts.every(n => !scene.external(n)),
            '批量设置材质仅支持基础构件与阵列，请重新选择。');
        const [, color, metallic, roughness] = finishes[value];
        nodes = model.nodes.map(n => parts.includes(n) ? { ...n, surface: value, color, metallic, roughness } : n);
    } else {
        scene.check(command === 'paint' && parts.length && parts.every(n => !scene.external(n)), '批量着色仅支持基础构件与阵列，请重新选择。');
        const color = new THREE.Color(value).toArray();
        nodes = model.nodes.map(n => parts.includes(n) ? { ...n, color } : n);
    }
    return scene.validate({ ...model, nodes });
}

export function sceneTree({ action, select, edit, numberField, readNumber, status, names }) {
    const tree = el('scene-tree'), search = el('tree-search');
    let model, ids = [], matches = [];
    const folded = new Set();
    for (const [i, axis] of ['X', 'Y', 'Z'].entries()) {
        numberField(el('batch-offset'), '偏移 ' + axis, 'batch-axis-' + i, -20000, 20000, 0, axis);
    }
    const choose = async (id, multi) => {
        const next = !multi ? [id] : ids.includes(id) ? ids.filter(key => key !== id) : [id, ...ids];
        if (!next.length) return refresh();
        if (next.length > scene.limits.operations) {
            refresh();
            return status('一次最多选择 32 个节点，建议按分组选择。', true);
        }
        try { await select(next); } catch (error) { refresh(); status(error.message, true); }
    };
    function refresh() {
        const scroll = tree.scrollTop;
        const active = document.activeElement?.dataset.treeKey;
        const query = search.value.trim().toLowerCase();
        const byId = new Map(), children = new Map(), labels = new Map();
        matches = [];
        for (const [i, n] of (model?.nodes || []).entries()) {
            byId.set(n.id, n);
            if (!children.has(n.parentId)) children.set(n.parentId, []);
            children.get(n.parentId).push(n);
            labels.set(n.id, nodeTitle(n, i, names));
            if (labels.get(n.id).toLowerCase().includes(query)) matches.push(n.id);
        }
        const visible = new Set(matches);
        for (const id of matches) {
            let n = byId.get(id);
            while (n.parentId) {
                visible.add(n.parentId);
                n = byId.get(n.parentId);
            }
        }
        function branch(parent, hidden = false) {
            const list = document.createElement('ul');
            for (const n of children.get(parent) || []) {
                if (!visible.has(n.id)) continue;
                const li = document.createElement('li'), row = document.createElement('div');
                row.className = 'tree-row';
                const label = labels.get(n.id);
                const checked = ids.includes(n.id);
                row.dataset.selected = String(checked);
                const expanded = !!query || !folded.has(n.id);
                if (children.has(n.id)) {
                    const toggle = document.createElement('button');
                    toggle.className = 'btn-secondary tree-toggle';
                    toggle.type = 'button';
                    toggle.textContent = expanded ? '−' : '+';
                    toggle.setAttribute('aria-expanded', String(expanded));
                    toggle.setAttribute('aria-label', (expanded ? '折叠' : '展开') + label);
                    toggle.disabled = !!query;
                    toggle.dataset.treeKey = 'group-' + n.id;
                    toggle.onclick = () => {
                        if (expanded) folded.add(n.id);
                        else folded.delete(n.id);
                        refresh();
                    };
                    row.append(toggle);
                }
                const check = document.createElement('input');
                check.type = 'checkbox';
                check.checked = checked;
                check.dataset.treeKey = 'check-' + n.id;
                check.setAttribute('aria-label', '选择' + label);
                check.onchange = () => choose(n.id, true);
                const pick = document.createElement('button');
                pick.className = 'btn-secondary tree-pick';
                pick.type = 'button';
                pick.dataset.treeKey = 'pick-' + n.id;
                pick.textContent = (hidden ? '上级隐藏 · ' : '') + label;
                pick.title = pick.textContent;
                pick.setAttribute('aria-current', String(n.id === ids[0]));
                pick.onclick = event => choose(n.id, event.ctrlKey || event.metaKey || event.shiftKey);
                row.append(check, pick);
                li.append(row);
                if (expanded && children.has(n.id)) li.append(branch(n.id, hidden || n.visible === false));
                list.append(li);
            }
            return list;
        }
        tree.replaceChildren(branch(undefined));
        if (!matches.length) tree.textContent = '没有匹配的对象';
        tree.scrollTop = scroll;
        if (active) Array.from(tree.querySelectorAll('[data-tree-key]')).find(item => item.dataset.treeKey === active)?.focus();
        el('tree-select-all').disabled = !matches.length || matches.length > scene.limits.operations;
        el('tree-clear').disabled = ids.length < 2;
        el('tree-hint').textContent = matches.length > scene.limits.operations
            ? '匹配超过 32 项，请缩小搜索范围或选择分组。' : '勾选多项或按 Ctrl / ⌘ / Shift 点击画布。普通属性仅修改主对象。';
    }
    search.oninput = refresh;
    action('tree-select-all', () => select(matches.slice()));
    action('tree-clear', () => select(ids.slice(0, 1)));
    for (const key of scene.surfaces) el('batch-finish').add(new Option(finishes[key][0], key));
    for (const command of ['group', 'show', 'hide', 'move', 'paint', 'surface', 'delete']) {
        action('batch-' + command, async () => {
            const value = command === 'move' ? [0, 1, 2].map(i => readNumber('batch-axis-' + i))
                : command === 'surface' ? el('batch-finish').value : el('batch-color').value;
            await edit(command, value);
            el('batch-confirm').hidden = true;
        });
    }
    action('batch-remove', () => {
        el('batch-warning').textContent = '将从画布移除选中的 ' + ids.length + ' 个节点及其阵列实例。可通过撤销恢复。';
        el('batch-confirm').hidden = false;
        el('batch-cancel').focus();
    });
    action('batch-cancel', () => { el('batch-confirm').hidden = true; el('batch-remove').focus(); });
    return {
        choose,
        sync(value, keys, locked, preview) {
            el('scene-panel').hidden = !value?.nodes.length;
            el('tree-controls').disabled = locked;
            el('batch-edit').disabled = preview;
            el('batch-edit').hidden = keys.length < 2 || preview;
            if (model === value && (!keys || keys.join() === ids.join())) return;
            model = value;
            ids = keys || [];
            el('tree-count').textContent = '· ' + ids.length + ' / ' + (model?.nodes.length || 0);
            el('batch-confirm').hidden = true;
            if (ids.length > 1) {
                const { parts } = targets(model, ids);
                const color = parts.find(n => n.color)?.color;
                if (color) el('batch-color').value = '#' + new THREE.Color(...color).getHexString();
            }
            refresh();
        }
    };
}
