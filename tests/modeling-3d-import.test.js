'use strict';
const test = require('node:test');
const { Blob } = require('node:buffer');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const policy = require('../client/common/sandbox-model-policy');
const { validFile } = require('../client/common/sandbox-delivery');
const { normalizeBlenderTask } = require('../server/services/local-blender-tools');
const { buildAllowedAssetMap, buildSandboxRunnerCsp } = require('../server/services/sandbox-preview-assets');
const { draco, textured, campus, building, pack } = require('./helpers/modeling-scenes');
const config = { quality: true, compression: true, ceiling: 'standard' };
const file = data => new Blob([data], { type: 'model/gltf-binary' });
const inspect = async (bytes, flags = config) => (await import('../client/common/sandbox-model-formats.mjs'))
    .inspectModel(Uint8Array.from(bytes).buffer, 'glb', null, { flags });

test('参数场景与 Blender 任务共用尺寸、字段、对象和布尔边界', () => {
    const grant = { adapterVersion: 2, booleanVersion: 1, activationId: 'a'.repeat(32) };
    const input = { shape: 'cube', dimensions: [0.001, 1000, 5] };
    const apply = value => normalizeBlenderTask('blender.create', value, grant);
    assert.equal(policy.validateModelParameters(building), building);
    assert.deepEqual(apply(input).dimensions, input.dimensions);
    assert.throws(() => policy.validateModelParameters({ empty: true }));
    assert.throws(() => policy.validateModelParameters({ empty: true, script: '无效' }));
    const cutter = { diameter: 2, operation: 'subtract' };
    const item = { shape: 'cube', dimensions: [10, 10, 5], cutters: Array(4).fill(cutter) };
    for (const value of [{ ...input, dimensions: [1001, 1, 1] }, { ...input, dimensions: [1, 2, '3'] },
        { ...input, location: [0, 0, 10001] }, { ...input, parts: Array(16).fill(input) }, { ...input, path: '非法' },
        { ...input, parts: [{ ...input, shape: 'mesh' }] }, { ...item, parts: Array(4).fill(item) },
        { ...item, cutters: [{ ...cutter, x: 4 }] }, { ...item, cutters: Array(5).fill(cutter) }]) {
        assert.throws(() => policy.validateModelParameters(value), { message: policy.message });
        assert.throws(() => apply(value), { message: policy.message });
    }
    const browser = {};
    vm.runInNewContext(fs.readFileSync('client/common/sandbox-model-policy.js', 'utf8'), browser);
    assert.throws(() => browser.PivotModelPolicy.validateModelParameters({ ...input, dimensions: [1, 1, 10000] }), { message: policy.message });
});

test('未注入配置时压缩与画质默认关闭，GLB 放量独立受控，组合预算按真实资源累加', async () => {
    const { combine, checkSize, checkBudget } = await import('../client/common/sandbox-model-budget.mjs');
    assert.deepEqual(policy.features(), { compression: false, quality: false, longRender: false, ceiling: 'legacy' });
    assert.deepEqual(policy.features({ compression: 1, quality: 'true', ceiling: 'constructor' }), policy.features());
    assert.equal(policy.budget().triangles, 300000);
    assert.equal(policy.budget(config, 'obj').encoded, 16777216);
    assert.throws(() => checkSize(16777217, policy.budget()));
    assert.throws(() => checkSize(0, policy.budget()));
    assert.equal(policy.budget({ ceiling: 'light' }).triangles, 500000);
    assert.equal(policy.budget({ ceiling: 'professional' }).encoded, 250 * 1048576);
    for (const key of ['encoded', 'decoded', 'memory', 'images', 'textures', 'materials', 'vertices', 'triangles', 'nodes', 'meshes']) {
        const limit = policy.budget()[key];
        assert.throws(() => checkBudget({ [key]: limit + 1 }, policy.budget()));
        assert.throws(() => combine([{ [key]: limit }, { [key]: 1 }], policy.budget()), /组合场景/);
    }
    const map = buildAllowedAssetMap();
    for (const name of ['worker', 'draco', 'meshopt']) assert.ok(map.has('model/vendor/sandbox/model-codecs/' + name + '.mjs'));
    assert.match(buildSandboxRunnerCsp('localhost'), /worker-src blob:; connect-src 'none'/);
});

test('压缩 GLB 在宿主与查看器得到相同判断，真实解码坐标覆盖伪造包围盒', async () => {
    for (const input of [draco(), textured(1)]) {
        assert.equal(await validFile(file(input)), false);
        assert.equal(await validFile(file(input), config), true);
        const { stats, json } = await inspect(input);
        assert.ok(stats.memory >= stats.decoded && stats.triangles > 0);
        assert.ok(json.accessors[0].max.every(Number.isFinite));
    }
    const bytes = textured(1, json => { json.accessors[0].max = [9e32, 0, 0]; });
    assert.deepEqual((await inspect(bytes)).json.accessors[0].max, [100, 2.25, 50]);
    const large = textured();
    await assert.rejects(inspect(large, { compression: true }), /三角面/);
    assert.equal((await inspect(large)).stats.triangles, 1000000);
    assert.equal(await validFile(file(campus())), true);
    assert.ok((await inspect(campus(), {})).stats.instanceBytes >= 1024 * 64);
});

test('拒绝外链、脚本化材质、伪造压缩元数据、解码后越界及超限纹理', async () => {
    const ext = json => json.bufferViews[1].extensions.EXT_meshopt_compression;
    const corrupted = [
        json => { json.images[0].uri = 'https://invalid.local/图.png'; },
        json => { json.buffers[1].uri = 'file:///local.bin'; },
        json => { json.extensionsRequired.push('未知扩展'); },
        json => { json.materials[0].extensions = { KHR_techniques_webgl: {} }; },
        json => { json.materials[0].extras = { script: '无效' }; },
        json => { json.animations = [{}]; },
        json => { json.skins = [{}]; },
        json => { ext(json).byteLength = 1; },
        json => { ext(json).byteOffset = 999999; },
        json => { ext(json).byteStride = 0; },
        json => { json.buffers[1].byteLength = 900000000; },
        json => { json.accessors[0].count = json.accessors[1].count = 5150; },
        json => { json.nodes[0].children = [0]; },
        json => { json.nodes[0].scale = [1e12, 1e12, 1e12]; },
        json => { json.nodes[0].scale = [0, 0, 0]; },
        json => { json.bufferViews[1].byteLength = 0; },
        json => { json.textures[0].source = 1; }
    ].map(fn => textured(1, fn));
    const png = textured(1);
    png.writeUInt32BE(32768, 28 + png.readUInt32LE(12) + 16);
    corrupted.push(png);
    const raw = draco();
    const end = 20 + raw.readUInt32LE(12);
    const json = JSON.parse(raw.subarray(20, end).toString());
    json.accessors[0].count++;
    corrupted.push(pack(json, raw.subarray(end + 8)));
    for (const input of corrupted) {
        await assert.rejects(inspect(input));
        assert.equal(await validFile(file(input), config), false);
    }
});

test('主线程回退可取消且不记录文件、路径或解码异常原文', async () => {
    const { prepareModel } = await import('../client/common/sandbox-model-import.mjs');
    const { record, safeFailure } = await import('../client/common/sandbox-model-budget.mjs');
    const controller = new AbortController();
    await assert.rejects(prepareModel(file(textured(3)), 'glb', { flags: config, signal: controller.signal,
        progress(stage) { if (stage === 1) controller.abort(); } }), { name: 'AbortError' });
    const logged = record('预检', '拒绝', { vertices: 50, filename: '机密', token: '机密', payload: new Uint8Array(2) });
    assert.deepEqual(logged, { stage: '预检', result: '拒绝', vertices: 50 });
    assert.doesNotMatch(safeFailure(new Error('读取失败 C:\\机密\\文件')), /机密/);
});

test('BVH 点击和框选按需建立，移除释放空间索引和被替换的材质贴图，裁剪面随尺度变化', async () => {
    const THREE = await import('three');
    const { hitTest, boxHits, release, originalMaterial, clipping } = await import('../client/common/sandbox-model-interaction.mjs');
    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
    camera.position.z = 5;
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2, 80, 80), new THREE.MeshBasicMaterial({ map: new THREE.Texture() }));
    root.add(mesh);
    originalMaterial(mesh);
    mesh.material = new THREE.MeshStandardMaterial();
    assert.ok(!mesh.geometry.boundsTree);
    assert.equal(hitTest(root, camera, { x: 0, y: 0 }).object, mesh);
    assert.ok(mesh.geometry.boundsTree);
    assert.equal(boxHits(root, camera, { x: -0.2, y: -0.2 }, { x: 0.2, y: 0.2 }).size, 1);
    assert.equal(boxHits(root, camera, { x: 0.8, y: 0.8 }, { x: 1, y: 1 }).size, 0);
    assert.equal(release(root), 4);
    assert.ok(!mesh.geometry.boundsTree);
    for (const radius of [1e-10, 1, 5e11]) for (const distance of [radius / 10, radius * 3, radius * 50]) {
        const { near, far } = clipping(radius, distance);
        assert.ok(near > 0 && far > distance + radius && far / near < 60000);
        if (distance > radius) assert.ok(near < distance - radius);
    }
});

test('浏览器扫描拒绝新 API 和超出最低基线的语法，允许 Three.js 射线方法', () => {
    const { checkBrowserSource } = require('../scripts/check_model_browser');
    for (const source of ['items.at(-1)', 'Object.hasOwn(options, key)', 'array.toSorted()', 'using resource = acquire()']) {
        assert.throws(() => checkBrowserSource(source, '样例'));
    }
    checkBrowserSource('ray.at(t, target)', '射线');
});

test('实体导出排除预览代理，按显式矩阵展开实例并保留源场景资源', async () => {
    const THREE = await import('three');
    const { serialize } = await import('../client/common/sandbox-model-export.mjs');
    const root = new THREE.Group();
    const geometry = new THREE.BoxGeometry();
    const material = new THREE.MeshStandardMaterial();
    const model = new THREE.InstancedMesh(geometry, material, 2);
    model.setMatrixAt(0, new THREE.Matrix4().makeTranslation(1, 0, 0));
    model.setMatrixAt(1, new THREE.Matrix4().makeTranslation(3, 0, 0));
    model.visible = false;
    model.userData.pivotDetail = 'full';
    const proxy = new THREE.Mesh(geometry, material);
    proxy.userData.pivotDetail = 'proxy';
    root.add(model, proxy);
    const output = await serialize(root, 'stl');
    assert.equal(output.getUint32(80, true), 24);
    assert.equal(output.getFloat32(96, true), 1.5);
    assert.equal(output.getFloat32(96 + 12 * 50, true), 3.5);
    assert.equal(root.children.length, 2);
    assert.equal(model.visible, false);
    assert.equal(model.material, material);
});
