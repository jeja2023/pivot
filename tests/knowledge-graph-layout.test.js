'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const context = { window: { Pivot: {} }, Math };
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/rag-graph-layout.js'), 'utf8'), context);
const { buildGraphNodeLayout } = context.window.Pivot.ragGraphLayout;

test('力导向按实际连边聚集二跳节点，并在窄屏保留独立圆形命中区域', () => {
    const ids = Array.from({ length: 53 }, (_, index) => index + 1);
    const hubs = [2, 3, 4, 5];
    const leaves = ids.slice(5);
    const link = (from, to) => ({ source_entity_id: from, target_entity_id: to });
    const relations = [...hubs.map(id => link(1, id)), ...leaves.map((id, index) => link(hubs[index % hubs.length], id))];
    const width = 250, height = 400;
    const positions = buildGraphNodeLayout(ids, relations, width, height);
    assert.equal(positions.size, ids.length);
    assert.equal(positions.get(1).x, width / 2);
    assert.equal(positions.get(1).y, height / 2);
    const distance = (first, second) => {
        const a = positions.get(first), b = positions.get(second);
        return Math.hypot(a.x - b.x, a.y - b.y);
    };
    const linked = leaves.reduce((total, id, index) => total + distance(id, hubs[index % hubs.length]), 0);
    const unlinked = leaves.reduce((total, id, index) => total + distance(id, hubs[(index + 2) % hubs.length]), 0);
    assert.ok(linked < unlinked, `相连和未相连的二跳节点总距离为 ${linked} / ${unlinked}`);
    for (const [index, id] of ids.entries()) {
        const { x, y, radius } = positions.get(id);
        assert.ok(x >= radius && x + radius <= width && y >= radius && y + radius <= height, `节点 ${id} 超出画布`);
        for (const other of ids.slice(index + 1)) {
            assert.ok(distance(id, other) >= radius + positions.get(other).radius, `节点 ${id} 和 ${other} 重叠`);
        }
    }
    const rewired = buildGraphNodeLayout(ids, [...relations.slice(0, -1), link(2, leaves.at(-1))], width, height);
    assert.notDeepEqual(rewired.get(leaves.at(-1)), positions.get(leaves.at(-1)));
});

test('概览不固定首个节点，重新平衡时保留拖动的位置', () => {
    const ids = [1, 2, 3, 4, 5, 6];
    const relations = [[1, 2], [2, 3], [4, 5], [4, 6]].map(([source, target]) => ({ source_entity_id: source, target_entity_id: target }));
    const initial = buildGraphNodeLayout(ids, relations, 600, 420, { centerId: null });
    assert.equal(initial.get(1).fixed, false);
    const anchor = { x: 140, y: 185 };
    const previousPositions = new Map(initial).set(4, anchor);
    const adjusted = buildGraphNodeLayout(ids, relations, 600, 420, { centerId: null, previousPositions, anchorId: 4 });
    assert.equal(adjusted.get(4).x, anchor.x);
    assert.equal(adjusted.get(4).y, anchor.y);
    assert.notEqual(adjusted.get(5).x, initial.get(5).x);
});
