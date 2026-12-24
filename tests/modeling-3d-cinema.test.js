'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const scene = require('../client/common/sandbox-model-scene');
const { applyPatch } = require('../server/services/modeling-3d-patches');
const { describeFilm, buildFilm, readPiece } = require('../server/services/modeling-3d-film');
const { randomUUID } = require('node:crypto');
const { File } = require('node:buffer');

function edit(source, ...operations) {
    return applyPatch(source, { patchId: randomUUID(), operationCount: operations.length, operations, baseRevision: 1 }).parameters;
}

test('三维材质、灯光、影视布景和角色修改使用同一份项目校验', async () => {
    const source = scene.create([{ shape: 'cube', dimensions: [2, 3, 1] }]);
    const id = source.nodes[0].id;
    const changed = edit(source, { op: 'update', id, changes: { surface: 'oak' } },
        { op: 'setLight', exposure: 1.1, environment: 'studio_small_09', shadows: 'soft', intensity: 1.2 },
        { op: 'place', node: { model: 'host', speaking: true, emotion: 'happy', motion: 'wave', cues: [[0, 1, 'A', 0.8]] } });
    assert.equal(changed.light.preset, 'studio');
    assert.equal(changed.light.exposure, 1.1);
    assert.equal(changed.nodes[1].motion, 'wave');
    assert.equal(source.nodes[0].surface, undefined);
    const { buildScene } = await import('../client/common/sandbox-model-geometry.mjs');
    const { batchChange } = await import('../client/common/sandbox-model-scene-tree.mjs');
    const { finishes } = await import('../client/common/sandbox-model-surfaces.mjs');
    assert.deepEqual(Object.keys(finishes).sort(), [...scene.surfaces].sort());
    const objects = scene.create(scene.surfaces.map(surface => ({ surface, dimensions: [2, 1, 3], shape: 'cube' })));
    const group = buildScene(objects);
    const batch = batchChange(objects, objects.nodes.slice(0, 2).map(n => n.id), 'surface', 'brass');
    assert.equal(batch.nodes[0].surface, 'brass');
    assert.equal(batch.nodes[1].metallic, finishes.brass[2]);
    assert.equal(objects.nodes[0].surface, 'oak');
    for (const mesh of group.children) {
        for (const kind of ['map', 'roughnessMap', 'normalMap']) {
            const pixels = mesh.material[kind].image;
            assert.equal(pixels.width, 256);
            assert.ok(new Set(pixels.data).size > 3);
        }
    }
    assert.throws(() => scene.toBlender(objects), /纹理/);
    const stripped = edit(changed, { op: 'update', id, changes: { surface: null } }, { op: 'setLight', environment: null });
    assert.equal(stripped.nodes[0].surface, undefined);
    assert.equal(stripped.light.environment, undefined);
    for (const option of [{ exposure: -1 }, { environment: 'custom' }, { shadows: true }, { intensity: 4 }]) {
        assert.throws(() => edit(source, { op: 'setLight', ...option }));
    }
    for (const changes of [{ motion: 'foreign' }, { end: 61 }, { start: 3, end: 2 }, { strength: 3 },
        { gaze: 'custom' }, { cues: [[0, 2, 'A', 1], [1, 3, 'M', 1]] }, { cues: [[0, 2, 'B', 1]] },
        { cues: Array(1201).fill([0, 0.01, 'M', 1]) }]) {
        assert.throws(() => edit(changed, { op: 'update', id: changed.nodes[1].id, changes }));
    }
    assert.throws(() => edit(source, { op: 'update', id, changes: { surface: 'arbitrary' } }));
    assert.throws(() => edit(source, { op: 'update', id, changes: { motion: 'walk' } }));
    assert.deepEqual(Object.keys(scene.pieceNames).sort(), [...scene.sets].sort());
});

test('三维镜头按权重分配时间，切换不穿插，镜头和焦点都有边界', async () => {
    const { shotAt } = await import('../client/common/sandbox-model-camera.mjs');
    const points = [1, 3, 5].map(x => ({ position: [x, -3, 2], target: [0, 0, 1], fov: 40, focus: x }));
    Object.assign(points[0], { transition: 'cut', span: 1 });
    Object.assign(points[1], { transition: 'linear', span: 3 });
    const tour = { points, sky: 'night', aperture: 2.8, height: 720, fps: 24, seconds: 4 };
    scene.validateTour(tour);
    assert.equal(shotAt(points, 0.249).position[0], 1);
    assert.equal(shotAt(points, 0.25).position[0], 3);
    assert.equal(shotAt(points, 0.625).focus, 4);
    assert.equal(shotAt(points, 1).position[0], 5);
    assert.throws(() => scene.validateTour({ ...tour, aperture: 0.5 }));
    for (const invalid of [{ span: 0 }, { transition: 'unknown' }, { focus: -1 }]) {
        assert.throws(() => scene.validateTour({ ...tour, points: [{ ...points[0], ...invalid }, points[2]] }));
    }
});

test('六个角色的蒙皮权重归一，动作和口型逐帧取样且不跨越静音段', async () => {
    const { actingPose, influences, joints } = await import('../client/common/sandbox-model-performance.mjs');
    for (const key of scene.cast) {
        const data = await readPiece(key, 1);
        const offset = data.readUInt32LE(12) + 20;
        const json = JSON.parse(data.toString('utf8', 20, offset));
        const body = json.nodes.find(n => ['Tailored', 'Silk'].includes(n.name));
        const pos = json.accessors[json.meshes[body.mesh].primitives[0].attributes.POSITION];
        const base = offset + 8 + json.bufferViews[pos.bufferView].byteOffset;
        const used = new Set();
        for (let i = 0; i < pos.count; i++) {
            const row = influences(data.readFloatLE(base + 12*i), data.readFloatLE(base + 12*i + 4), body.name === 'Silk');
            assert.ok(row.length <= 4 && Math.abs(row.reduce((sum, [, w]) => sum + w, 0) - 1) < 0.00001);
            for (const [index] of row) used.add(index);
        }
        assert.ok(used.size >= 10);
    }
    const actor = { model: 'host', motion: 'wave', speaking: true, cues: [[0, 0.3, 'A', 1], [0.7, 0.9, 'O', 0.8]] };
    const sample = t => actingPose(actor, 0, [actor], t, 2);
    assert.ok(sample(0.1).weights.Jaw_Lower > 0);
    assert.equal(sample(0.5).weights.Jaw_Lower, 0);
    assert.equal(sample(0.8).weights.ow_08, 0.8);
    assert.equal(sample(0.8).rotations.length, joints.length);
    assert.notDeepEqual(sample(0.8).rotations[4], sample(1.2).rotations[4]);
    actor.motion = 'walk';
    assert.ok(sample(1.4).offset[2] > sample(0.4).offset[2]);
    actor.motion = 'sit';
    assert.ok(sample(0).offset[1] < -0.3);
    const set = scene.create();
    buildFilm(set, describeFilm('夜景，临江会客厅，女主持挥手致意，2 秒'));
    assert.equal(set.tour.sky, 'night');
    assert.equal(set.nodes.find(n => n.model === 'host').motion, 'wave');
});

test('三维本机取样能识别近黑、过亮、镜头不动和亮度跳变，保留暗调内容', async () => {
    const { inspectPixels, diagnostics } = await import('../client/common/sandbox-model-inspection.mjs');
    const read = n => inspectPixels(new Uint8ClampedArray(4 * 96 * 54).fill(n), 96, 54);
    const issues = diagnostics([read(0), read(0), read(255)]);
    for (const word of ['近黑', '溢出', '对比度低', '接近静止', '变化较大']) assert.ok(issues.some(s => s.includes(word)));
    const samples = [0, 5, 10].map(delta => inspectPixels(
        Uint8ClampedArray.from({ length: 4 * 96 * 54 }, (_, i) => 8 + Math.floor(i / 4) % 30 + delta), 96, 54));
    assert.deepEqual(diagnostics(samples), []);
});

test('三维渲染交付检查项目、路线、资产、帧序号和设备范围', async () => {
    const { deliveryPlan } = await import('../client/common/sandbox-model-delivery.mjs');
    const model = scene.create([{ shape: 'cube', dimensions: [2, 2, 2] }]);
    const current = { model, project: { revision: 3 }, source: {} };
    const local = { format: 'png', position: 'last', height: 2160 };
    assert.equal(deliveryPlan(current, local).frame, 143);
    for (const flag of ['dirty', 'proposal', 'restricted']) assert.ok(deliveryPlan({ ...current, [flag]: true }, local).reason);
    assert.ok(deliveryPlan(current, { ...local, changed: true }).reason);
    assert.ok(deliveryPlan(current, { ...local, position: 'custom', custom: 145 }).reason);
    const remote = { ...local, format: 'serverMovie', queue: true };
    assert.ok(deliveryPlan(current, remote).reason);
    current.model = scene.create();
    buildFilm(current.model, describeFilm('现代大厅，女建筑师，720p，2 秒'));
    assert.ok(deliveryPlan(current, { ...remote, queue: false }).reason);
    assert.equal(deliveryPlan(current, remote).settings.movie.resolution, '1280x720');
    assert.equal(deliveryPlan(current, { ...remote, format: 'exr' }).settings.frame, 47);
});

test('三维本地对白限制 PCM 采样格式、时长和边界，静音不生成动作', async () => {
    const { readWave, speechCues } = await import('../client/common/sandbox-model-dialogue.mjs');
    const bytes = require('./helpers/modeling-cinema').silence();
    const read = () => readWave(new File([bytes], '原声.wav'));
    const sound = await read();
    assert.equal(sound.rate, 8000);
    assert.equal(sound.samples.length, 8000);
    assert.deepEqual(speechCues(sound), []);
    bytes.writeUInt16LE(3, 20);
    await assert.rejects(read(), /WAV/);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt32LE(32000, 40);
    await assert.rejects(read(), /WAV/);
});
