'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { normalizeBlenderTask, blenderDefinitions } = require('../server/services/local-blender-tools');
const { chooseBlender, runBlender } = require('../desktop/local-blender');
const { sanitizeLocalGrant } = require('../desktop/local-authorizations');

const geometry = { shape: 'cube', dimensions: [2, 3, 4], location: [1, 0, 0], rotation: [0, 0, 0], color: [0.1, 0.3, 0.7] };
const metadata = { adapterVersion: 1, activationId: 'b'.repeat(32) };

test('Blender 仅接受有限参数和固定格式，不暴露本机程序路径', () => {
    assert.equal(blenderDefinitions(1).length, 4);
    assert.equal(blenderDefinitions().length, 5);
    const advanced = { ...metadata, adapterVersion: 2 };
    const assembly = { ...geometry, parts: [geometry] };
    assert.throws(() => normalizeBlenderTask('blender.create', assembly, metadata));
    const bored = { ...geometry, cutters: [{ operation: 'subtract', diameter: 0.5, x: 0.4 }] };
    const capable = { ...advanced, booleanVersion: 1 };
    assert.throws(() => normalizeBlenderTask('blender.create', bored, advanced));
    assert.equal(normalizeBlenderTask('blender.create', bored, capable).cutters[0].diameter, 0.5);
    for (const extra of [{ diameter: 0 }, { x: 1 }, { operation: 'script' }, { command: '禁止' }]) {
        assert.throws(() => normalizeBlenderTask('blender.create', { ...geometry, cutters: [{ ...bored.cutters[0], ...extra }] }, capable));
    }
    for (const parts of [[{ ...geometry, command: '禁止' }], [assembly], Array(16).fill(geometry), [{ ...geometry, metallic: 1.1 }]]) {
        assert.throws(() => normalizeBlenderTask('blender.create', { ...geometry, parts }, advanced));
    }
    assert.throws(() => normalizeBlenderTask('blender.revise', { sourceDigest: 'a'.repeat(64), objectName: 'Cube' }, advanced));
    for (const extra of [{ script: 'print(1)' }, { executable: 'other' }, { dimensions: [1, 0, 1] }, { format: 'py' },
        { location: [Infinity, 0, 1] }, { color: [0, 1, 2] }, { shape: 'custom' }, { output: 'other' }]) {
        assert.throws(() => normalizeBlenderTask('blender.export', { ...geometry, format: 'glb', ...extra }, metadata));
    }
    assert.throws(() => normalizeBlenderTask('blender.inspect', { file: 'x.blend' }, metadata));
    assert.throws(() => normalizeBlenderTask('blender.script', {}, metadata));
    assert.equal(sanitizeLocalGrant('local_blender', { ...metadata, executable: 'private' }).executable, undefined);
});

test('真实 Blender 后台建模、检查副本、渲染和三种单文件导出', {
    skip: !process.env.PIVOT_TEST_BLENDER && '未指定本机 Blender 测试程序', timeout: 240000
}, async t => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-model-test-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 4 }));
    const confirm = async () => true;
    const grant = await chooseBlender(async () => ({ filePaths: [process.env.PIVOT_TEST_BLENDER] }), confirm);
    const run = async (name, parameters) => runBlender({
        grant, toolName: name, tempRoot, check: async () => {}, confirm,
        input: { ...normalizeBlenderTask(name, parameters, grant), runId: 'task', sessionOwner: 'owner' },
        choose: async options => ({ filePaths: [options.filters ? path.join(tempRoot, 'Pivot-cube.blend') : tempRoot] })
    });
    const model = await run('blender.create', geometry);
    assert.equal(model.output.retained, true);
    assert.ok(!JSON.stringify(model).includes(tempRoot));
    const scene = await run('blender.inspect', {});
    assert.equal(scene.objectCount, 1);
    assert.deepEqual(scene.objects[0].dimensions, geometry.dimensions);
    for (const format of ['glb', 'stl', 'obj', 'png']) {
        const result = format === 'png' ? await run('blender.render', geometry) : await run('blender.export', { ...geometry, format });
        assert.equal(result.format, format);
        const data = fs.readFileSync(path.join(tempRoot, result.output.fileName));
        assert.ok(data.length > 80);
        if (format === 'glb') assert.equal(data.toString('ascii', 0, 4), 'glTF');
        if (format === 'png') assert.equal(data.toString('hex', 0, 4), '89504e47');
    }
    assert.equal(fs.readdirSync(tempRoot, { withFileTypes: true }).filter(item => item.isFile()).length, 5);
    const source = path.join(tempRoot, 'Pivot-cube.blend');
    const original = fs.readFileSync(source);
    const change = { objectName: scene.objects[0].name, sourceDigest: scene.sourceDigest, dimensions: [6, 7, 8], color: [1, 0.1, 0.2] };
    await assert.rejects(run('blender.revise', { ...change, sourceDigest: 'a'.repeat(64) }), /不同/);
    const revision = await run('blender.revise', change);
    assert.deepEqual(revision.dimensions, change.dimensions);
    assert.deepEqual(fs.readFileSync(source), original);
    assert.notEqual(revision.output.digest, model.output.digest);
    const assembly = { ...geometry, metallic: 0.25, roughness: 0.2, parts: [
        { shape: 'sphere', dimensions: [2, 2, 2], location: [-2, 0, 0] },
        { shape: 'cylinder', dimensions: [1, 1, 2], location: [4, 0, 0] }
    ] };
    const preview = await run('blender.render', { ...assembly, lighting: 'soft', view: 'front' });
    const exported = await run('blender.export', { ...assembly, format: 'glb' });
    assert.equal(preview.objectCount, 3);
    assert.equal(exported.modelParameterDigest, preview.modelParameterDigest);
    const glb = fs.readFileSync(path.join(tempRoot, exported.output.fileName));
    const gltf = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8'));
    assert.equal(gltf.meshes.length, 3);
    for (const operation of ['subtract', 'add', 'intersect']) {
        const part = { ...geometry, cutters: [{ operation, diameter: 0.5, x: 0.45 }] };
        if (operation === 'subtract') part.cutters.push({ operation, diameter: 0.5, x: -0.45 });
        const output = await run('blender.export', { ...part, format: 'glb' });
        const file = fs.readFileSync(path.join(tempRoot, output.output.fileName));
        const result = JSON.parse(file.subarray(20, 20 + file.readUInt32LE(12)).toString());
        const mesh = result.meshes[0].primitives[0];
        assert.ok(result.materials[mesh.material].pbrMetallicRoughness.baseColorFactor.every((v, i) =>
            Math.abs(v - [...part.color, 1][i]) < 0.0001));
        const bounds = result.accessors[mesh.attributes.POSITION];
        assert.ok(result.accessors[mesh.indices].count > 36);
        assert.ok(Math.abs(bounds.max[1] - bounds.min[1] - (operation === 'add' ? 7 : 4)) < 0.001);
        if (operation === 'intersect') assert.ok(Math.abs(bounds.max[0] - bounds.min[0] - 0.5) < 0.001);
        assert.notEqual(output.modelParameterDigest, model.modelParameterDigest);
    }
    assert.notEqual(preview.output.fileName, 'Pivot-cube.png');
    assert.deepEqual(fs.readdirSync(path.join(tempRoot, 'interactive-temporary')), []);
});
