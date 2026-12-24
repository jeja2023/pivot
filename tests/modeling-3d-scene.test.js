'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { randomUUID } = require('node:crypto');
const scene = require('../client/common/sandbox-model-scene');
const patches = require('../server/services/modeling-3d-patches');
const projects = require('../server/services/modeling-3d-projects');
const { verifySolids } = require('../server/services/modeling-3d-solids');
const { assist } = require('../server/services/modeling-3d');
const { registerModelingRoutes } = require('../server/routes/apps/modeling-3d');
const { queryOne, execute } = require('../server/db/client');
const { updateAppAvailability } = require('../server/services/app-availability');
const campus = require('./fixtures/modeling-3d/campus.json');

const part = { shape: 'cube', dimensions: [12, 8, 1], location: [2, 0, 3], rotation: [1, 2, 3],
    color: [0.001, 0.42, 0.76], metallic: 0.23, roughness: 0.41 };
const assembly = { ...part, cutters: [{ operation: 'subtract', diameter: 1, x: 2 }, { operation: 'add', diameter: 1, x: -2 }],
    parts: [{ shape: 'sphere', dimensions: [1, 1, 1] }] };
const empty = () => scene.create([], () => randomUUID());
const patch = (baseRevision, operations) => ({ patchId: randomUUID(), baseRevision, operationCount: operations.length, operations });
const apply = (source, ...operations) => patches.applyPatch(source, patch(1, operations)).parameters;
const single = () => apply(empty(), { op: 'add', node: part });

test('三维场景保留 Blender 构件顺序和精度，分组、阵列、选择和交接共用稳定标识', () => {
    const { parts, ...first } = assembly;
    const source = scene.create([first, ...parts]);
    assert.deepEqual(scene.toBlender(source, source.nodes[1].id), { selected: 1, parameters: assembly });
    const id = source.nodes[0].id;
    const result = apply(source, { op: 'group', ids: [id], name: '首层' },
        { op: 'array', id, array: { kind: 'floors', count: 10, step: 3 } }, { op: 'update', id, changes: { name: '各层底板' } });
    assert.equal(result.nodes[0].id, id);
    assert.equal(result.nodes[0].parentId, result.nodes[2].id);
    assert.equal(scene.inspect(result).objects, 11);
    assert.equal(source.nodes[0].type, 'Primitive');
    const linear = apply(result, { op: 'array', id, array: { kind: 'linear', count: 3, step: [1, 2, 3] } });
    assert.deepEqual(scene.toBlender(linear).parameters.parts[1].location, [4, 4, 9]);
    const hidden = apply(result, { op: 'update', id: result.nodes[2].id, changes: { visible: false } });
    assert.deepEqual(scene.toBlender(hidden).parameters, assembly.parts[0]);
    assert.equal(apply(result, { op: 'delete', id }).nodes.length, 2);
    assert.throws(() => apply(result, { op: 'delete', id: result.nodes[2].id }));
});

test('三维场景园区由两批显式补丁创建，真实几何、实例矩阵、裁剪和三角面预算一致', async () => {
    const { buildScene, transformScene } = await import('../client/common/sandbox-model-geometry.mjs');
    const { measure } = await import('../client/common/sandbox-model-mount.mjs');
    const { release } = await import('../client/common/sandbox-model-interaction.mjs');
    const { budget } = require('../client/common/sandbox-model-policy');
    const { Vector3 } = await import('three');
    const model = campus.reduce((src, ops) => apply(src, ...ops), empty());
    assert.equal(model.light.preset, 'soft');
    assert.equal(model.camera.fov, 40);
    const stats = scene.inspect(model);
    assert.equal(stats.objects, 1024);
    assert.equal(stats.triangles, 12288);
    assert.throws(() => scene.toBlender(model), /16/);
    const group = buildScene(model, release);
    const object = group.children[0].children[0];
    assert.ok(object.isInstancedMesh);
    assert.equal(object.count, 1024);
    const measured = measure(group, budget());
    assert.equal(measured.faces, stats.triangles);
    assert.ok(measured.bytes >= 1024 * 64);
    assert.deepEqual(measured.box.getSize(new Vector3()).toArray().map(Math.round), [378, 18, 378]);
    const rotated = transformScene(model, new Vector3(), 2, 90);
    assert.equal(Math.round(scene.offset(rotated.nodes[0].array, 32)[0]), -24);
    assert.ok(release(group) >= 3);
    const plain = buildScene(apply(single(), { op: 'add', node: part }), release);
    assert.ok(plain.children.every(child => child.isMesh && !child.isInstancedMesh));
    release(plain);
});

test('三维场景拒绝非法树、隐藏字段、外链、越权节点和超预算实例，不改动原快照', () => {
    const model = single();
    const id = model.nodes[0].id;
    const initial = globalThis.structuredClone(model);
    const bad = [{ op: 'delete', id: 'other' }, { op: 'move', id }, { op: 'group', name: 'a', ids: ['other'] },
        { op: 'add', node: { ...part, id } }, { op: 'add', node: { ...part, path: 'file:///tmp' } },
        { op: 'setLight', preset: 'studio', script: '代码' }, { op: 'setLight', preset: 'https://invalid' },
        { op: 'setCamera', camera: { position: [0, 0, 0], target: [0, 0, 0], fov: 60 } },
        { op: 'array', id, array: { kind: 'linear', count: 4097, step: [1, 0, 0] } },
        { op: 'array', id, array: { kind: 'floors', count: 11, step: 1000 } },
        { op: 'array', id, array: { kind: 'grid', columns: 32, rows: 32, step: [2, 3], url: 'https://invalid' } },
        ...[{ type: 'AssetRef' }, { name: 'https://invalid' }, { name: '<script>' }, { visible: 0 }, { parentId: id },
            { dimensions: [0, 0, 0] }, { assetId: 'x' }, { id }, { color: [0, 0, Infinity] }, { cutters: [] }]
            .map(changes => ({ op: 'update', id, changes }))];
    for (const step of bad) assert.throws(() => apply(model, { op: 'update', id, changes: { name: '修改' } }, step));
    assert.deepEqual(model, initial);
    assert.throws(() => apply(model, { op: 'update', id, changes: { shape: 'sphere' } },
        { op: 'array', id, array: { kind: 'linear', step: [2, 0, 0], count: 110 } }), /预算/);
    assert.throws(() => scene.validate({ ...model, nodes: [...model.nodes, ...model.nodes] }));
    assert.throws(() => scene.validate({ ...model, nodes: [{ id: 'a', type: 'Group', parentId: 'b' }, { id: 'b', type: 'Group', parentId: 'a' }] }));
    for (const type of ['Terrain', 'AssetRef']) assert.throws(() => scene.validate({ ...model, nodes: [{ id, type, assetId: 'foreign' }] }));
    assert.throws(() => patches.validatePatch({ ...patch(1, bad), operationCount: 1 }));
    assert.throws(() => patches.validatePatch(patch(1, Array(33).fill(bad[0]))));
});

test('三维场景矩形布尔使用离线线程复核实际结果，拒绝空体和非法多边形', async () => {
    const rect = { shape: 'rectangle', width: 2, depth: 2, operation: 'subtract' };
    const source = single();
    const id = source.nodes[0].id;
    const edit = changes => apply(source, { op: 'update', id, changes });
    const valid = edit({ cutters: [rect] });
    const stats = await verifySolids(valid);
    assert.ok(stats.triangles > 12);
    // 仅按基础长方体估算时可放入预算，实际布尔结果乘以实例数后必须拒绝。
    const drilled = edit({ cutters: [{ operation: 'subtract', diameter: 2 }] });
    const excessive = apply(drilled, { op: 'array', id, array: { kind: 'grid', columns: 32, rows: 32, step: [20, 12] } });
    await assert.rejects(verifySolids(excessive), /预算/);
    assert.throws(() => scene.toBlender(valid));
    assert.throws(() => edit({ cutters: [{ ...rect, width: 12 }] }));
    await assert.rejects(verifySolids(edit({ cutters: [-3, 3].map(x => ({ ...rect, operation: 'intersect', x })) })), /布尔/);
    const ctrl = new AbortController();
    const pending = verifySolids(valid, ctrl.signal);
    ctrl.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    for (const points of [[[0, 0], [0, 0.2], [0, 0.4]], [[0, 0], [0.1, 0], [0.1, 0.00001]],
        [[0, 0], [0.5, 0.5], [0.5, 0], [0, 0.3]], Array(49).fill([0, 0])]) {
        assert.throws(() => edit({ shape: 'polygon', points }));
    }
    const triangle = edit({ shape: 'polygon', points: [[-0.5, -0.5], [0.5, -0.5], [0, 0.5]] });
    const { buildScene } = await import('../client/common/sandbox-model-geometry.mjs');
    assert.equal(buildScene(triangle).children[0].geometry.attributes.position.count, 24);
});

async function setup(t) {
    const admin = await queryOne("SELECT id,username,role FROM users WHERE username='admin'");
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,?,'user','active') RETURNING id,username,role",
        ['modeling_' + randomUUID().slice(0, 8), 'test-hash']);
    const prior = await queryOne("SELECT value FROM app_settings WHERE key = 'app_enabled:modeling-3d'");
    await updateAppAvailability(admin, 'modeling-3d', true);
    t.after(async () => {
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
        if (prior) await updateAppAvailability(admin, 'modeling-3d', prior.value === 'true');
        else await execute("DELETE FROM app_settings WHERE key = 'app_enabled:modeling-3d'");
    });
    return { user, admin };
}

test('三维助手只在确认后保存多轮预览，新对象引用、选择范围与项目版本均经过复核', async t => {
    const { user, admin } = await setup(t);
    const row = await projects.saveProject(user, { name: '多轮设计', parameters: scene.create([part]) });
    const id = row.versions[0].parameters.nodes[0].id;
    const input = { projectId: row.id, baseRevision: 1, selectedId: id, instruction: '可以帮我再添加一块底板吗？' };
    const calls = [];
    const ask = (extra, operations, actor = user) => assist(actor, { ...input, ...extra }, null, {
        model: async () => ({ id: 8 }),
        call: async ({ messages }) => {
            calls.push(JSON.parse(messages[1].content));
            return { content: JSON.stringify({ answer: '请确认调整。', operations }) };
        }
    });
    const add = [{ op: 'add', ref: '$a', node: { ...part, name: '第二块底板' } }];
    const first = await ask({}, add);
    const second = first.preview.selectedId;
    assert.match(second, /^preview_/);
    assert.equal(first.preview.parameters.nodes.length, 2);
    const next = { selectedId: second, selectedIds: [second, id], pendingPatch: first.patch, instruction: '把两块编为一组' };
    const group = await ask(next, [{ op: 'group', ids: [id, second], name: '底板组' }]);
    assert.equal(calls[1].pending.remaining, 31);
    assert.deepEqual(calls[1].selection.map(n => n.id), [second, id]);
    assert.equal(calls[1].selected.name, '第二块底板');
    const continued = { selectedId: group.preview.selectedId, pendingPatch: group.patch, instruction: '隐藏刚才的分组' };
    const last = await ask(continued, [{ op: 'update', id: continued.selectedId, changes: { visible: false } }]);
    assert.equal(last.patch.operationCount, 3);
    assert.equal(scene.visible(last.preview.parameters).length, 0);
    assert.equal((await projects.openProject(user, row.id)).revision, 1);
    for (const extra of [{ selectedIds: [id, id] }, { selectedIds: [id, 'foreign'] }, { selectedIds: [second] },
        { selectedId: second }, { pendingPatch: { ...first.patch, baseRevision: 0 } },
        { pendingPatch: patch(1, [{ op: 'delete', id: 'foreign' }]) }]) {
        await assert.rejects(ask(extra, add), { status: 400 });
    }
    await assert.rejects(ask(next, add, admin), { status: 404 });
    assert.equal(calls.length, 3);
    for (const instruction of ['请问如何添加底板？', '不要修改，只给建议', '只给方案']) {
        assert.equal((await ask({ instruction }, add)).patch, undefined);
    }
    const receipt = await projects.submitPatch(user, row.id, last.patch);
    assert.equal(receipt.revision, 2);
    const nodes = receipt.version.parameters.nodes;
    assert.ok(nodes.every(n => !n.id.startsWith('preview_')));
    assert.equal(nodes[0].parentId, nodes[2].id);
    assert.equal(nodes[1].parentId, nodes[2].id);
    assert.equal(nodes[2].visible, false);
    assert.equal((await projects.submitPatch(user, row.id, last.patch)).replayed, true);
    await assert.rejects(ask(next, add), { status: 409 });
});

test('内置试拍区分主持与嘉宾访谈和单人镜头，生成的角色能在确认前继续调整', () => {
    const { describeFilm } = require('../server/services/modeling-3d-film');
    const plan = describeFilm('临江会客厅，女主持与男嘉宾访谈，窗外夜景');
    assert.equal(plan.second, true);
    assert.equal(describeFilm('临江会客厅，女主持单人介绍嘉宾').second, false);
    const base = empty();
    const steps = [{ op: 'buildFilm', plan }];
    const preview = patches.applyPatch(base, patch(1, steps), { preview: true });
    const actors = preview.parameters.nodes.filter(n => scene.cast.includes(n.model));
    assert.deepEqual(actors.map(n => n.model), ['host', 'guest']);
    const result = patches.applyPatch(base, patch(1, [...steps, { op: 'update', id: actors[1].id, changes: { emotion: 'happy' } }]));
    assert.equal(result.parameters.nodes.find(n => n.model === 'guest').emotion, 'happy');
});

test('一句话世界按描述建模，8K 时间线随项目持久化，重试和错误路线均不损坏已保存场景', async t => {
    const { user, admin } = await setup(t);
    const request = { create: true, baseRevision: 0, planner: 'builtin',
        instruction: '日落时的山间小镇，森林、湖泊、鹿群、游客、车辆和公园，8K 沿街漫游 12 秒 30 帧' };
    const reply = await assist(user, request, null, { model: () => assert.fail('内置规划不得调用模型') });
    const project = await projects.saveProject(user, { name: '黄昏小镇', initialPatch: reply.patch });
    const retry = await projects.saveProject(user, { name: '黄昏小镇', initialPatch: reply.patch });
    assert.equal(retry.id, project.id);
    assert.equal(retry.replayed, true);
    const snapshot = (await projects.openProject(user, project.id)).versions[0].parameters;
    const stats = scene.inspect(snapshot);
    assert.ok(stats.objects > 1000 && stats.triangles < 300000);
    assert.equal(snapshot.unit, 'm');
    assert.equal(snapshot.tour.height, 4320);
    assert.equal(snapshot.tour.sky, 'dusk');
    assert.equal(snapshot.tour.seconds * snapshot.tour.fps, 360);
    assert.equal(snapshot.tour.points.length, 7);
    for (const name of ['鹿群', '行人', '道路车辆', '远山', '坡屋顶', '湖面', '树冠']) assert.ok(snapshot.nodes.some(n => n.name === name));
    await assert.rejects(projects.openProject(admin, project.id), { status: 404 });
    await assert.rejects(projects.submitPatch(user, project.id, patch(1, reply.patch.operations)), { status: 400 });
    for (const invalid of [{ height: 8640 }, { fps: 1 }, { seconds: 61 }, { encoder: 'cmd' },
        { points: snapshot.tour.points.slice(0, 1) }, { points: Array(2).fill(snapshot.tour.points[0]) }]) {
        await assert.rejects(projects.submitPatch(user, project.id, patch(1, [{ op: 'setTour', tour: { ...snapshot.tour, ...invalid } }])), { status: 400 });
    }
    const orbit = { ...snapshot.tour, points: [] };
    const result = await projects.submitPatch(user, project.id, patch(1, [{ op: 'setTour', tour: orbit }]));
    assert.equal(result.revision, 2);
    const saved = await projects.openProject(user, project.id);
    assert.deepEqual(saved.versions[1].parameters.tour, orbit);
    assert.deepEqual(saved.versions[0].parameters, snapshot);
    assert.deepEqual(saved.versions[1].parameters.nodes, snapshot.nodes);
});

test('漫游规划区分自然步道和城镇，可在空地定制地标，拒绝非法方案与伪造帧', async () => {
    const { describe } = require('../server/services/modeling-3d-world');
    const plan = describe('清晨在冬季山林里航拍森林、湖水和绵羊，4K，3秒');
    const wild = apply(empty(), { op: 'buildWorld', plan });
    assert.equal(wild.tour.points.length, 5);
    assert.equal(wild.tour.height, 2160);
    assert.equal(wild.tour.sky, 'dawn');
    assert.ok(wild.nodes.some(n => n.name === '绵羊') && !wild.nodes.some(n => n.name === '中央大道'));
    assert.throws(() => apply(empty(), { op: 'buildWorld', plan: { ...plan, script: 'test' } }));
    assert.throws(() => apply(empty(), { op: 'buildWorld', plan: { ...plan, plots: ['forest'] } }));
    const instruction = '8K 环绕航拍一个雪山脚下的城镇，在广场添加水塔';
    const request = { instruction, create: true, baseRevision: 0, movie: true };
    const generate = operations => assist({ id: 1 }, request, null, {
        model: async () => ({ id: 4 }),
        call: async ({ messages }) => {
            assert.match(messages[0].content, /buildWorld/);
            assert.match(JSON.parse(messages[1].content).output, /setTour/);
            return { content: JSON.stringify({ answer: '建议设置地标。', operations }) };
        }
    });
    const add = { op: 'add', node: { shape: 'cylinder', dimensions: [4, 4, 12], name: '水塔', location: [-33, -38, 6] } };
    const custom = describe(instruction);
    custom.plots[0] = 'clearing';
    const proposed = await generate([{ op: 'buildWorld', plan: custom }, add]);
    const parameters = patches.applyPatch(empty(), proposed.patch).parameters;
    assert.ok(parameters.nodes.some(n => n.name === '水塔'));
    assert.deepEqual(parameters.tour.points, []);
    const single = await generate([add]);
    assert.equal(patches.applyPatch(empty(), single.patch).parameters.tour.height, 4320);
    const { makeMovie } = await import('../client/common/modeling-tour-mp4.mjs');
    const tour = { ...parameters.tour, seconds: 1 };
    await assert.rejects(makeMovie(tour, [], () => true));
    const { Blob } = require('node:buffer');
    const frames = Array(24).fill(new Blob([new Uint8Array(32)]));
    await assert.rejects(makeMovie(tour, frames, () => true));
    await assert.rejects(makeMovie(tour, frames, () => false));
});

test('三维场景迁移保留历史、节点和排队快照，重复执行后可继续保存和恢复', async t => {
    const { user } = await setup(t);
    const id = randomUUID();
    const stored = { schemaVersion: 2, ...single() };
    const versions = [{ revision: 1, updated: 100, parameters: { empty: true } },
        { revision: 2, updated: 200, parameters: stored }, { revision: 3, updated: 300, parameters: assembly }];
    const migration = require('../server/db/migrations/modeling-3d-scenes');
    const client = await require('../server/db/pg-connection').getPgPool().connect();
    const read = () => queryOne('SELECT revision, object_count, versions_json FROM modeling_3d_projects WHERE id = ?', [id]);
    try {
        await client.query('BEGIN');
        await client.query('INSERT INTO modeling_3d_projects(id,user_id,name,revision,versions_json) VALUES ($1,$2,$3,3,$4)',
            [id, user.id, '历史项目', JSON.stringify(versions)]);
        await client.query(`INSERT INTO modeling_3d_jobs(id,user_id,project_id,revision,snapshot,settings,status)
            VALUES ($1,$2,$1,2,$3,'{}','queued')`, [id, user.id, stored]);
        await migration.upPg(client);
        await client.query('COMMIT');
        const before = await read();
        assert.equal(before.object_count, 2);
        assert.equal(before.revision, 3);
        assert.deepEqual(before.versions_json.map(v => v.updated), [100, 200, 300]);
        const job = await queryOne('SELECT snapshot FROM modeling_3d_jobs WHERE id = ?', [id]);
        assert.deepEqual(job.snapshot, before.versions_json[1].parameters);
        assert.deepEqual(job.snapshot.nodes, stored.nodes);
        assert.deepEqual(Object.keys(job.snapshot).sort(), ['camera', 'light', 'nodes', 'unit']);
        await client.query('BEGIN');
        await migration.upPg(client);
        await client.query('COMMIT');
        assert.deepEqual(await read(), before);
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
    const opened = await projects.openProject(user, id);
    assert.deepEqual(opened.versions[0].parameters.nodes, []);
    const source = opened.versions[2].parameters;
    assert.deepEqual(scene.toBlender(source).parameters, assembly);
    const edited = globalThis.structuredClone(source);
    edited.nodes[1].color = [1, 0, 0];
    edited.nodes.push({ type: 'Group', id: 'draft_group' });
    edited.nodes[0].parentId = 'draft_group';
    const save = (revision, parameters) => projects.saveProject(user, { id, name: '新项目', revision, parameters });
    await assert.rejects(save(3, { ...edited, nodes: [{ ...edited.nodes[1], id: 'foreign' }] }), { status: 400 });
    const row = await save(3, edited);
    const latest = row.versions.at(-1).parameters;
    assert.equal(latest.nodes[0].parentId, row.assigned.draft_group);
    assert.notEqual(latest.nodes[2].id, 'draft_group');
    assert.deepEqual(scene.toBlender(latest).parameters, { ...assembly, parts: [{ ...assembly.parts[0], color: [1, 0, 0] }] });
    const restored = await save(4, row.versions[2].parameters);
    assert.deepEqual(restored.versions.at(-1).parameters, source);
    await assert.rejects(save(5, assembly), { status: 400 });
    assert.equal((await read()).revision, 5);
});

test('三维场景接口按账号与应用开关隔离，补丁并发幂等、回滚、审计、冲突摘要和历史轮换', async t => {
    const { user, admin } = await setup(t);
    const { id } = await projects.saveProject(user, { name: '园区', parameters: scene.create() });
    const app = express(), logs = [];
    app.use(express.json());
    registerModelingRoutes(app, {
        authMiddleware(req, res, next) {
            const identity = req.headers['x-user'];
            if (!identity) return res.sendStatus(401);
            req.user = identity === 'owner' ? user : admin;
            next();
        },
        logAction: (req, action, detail) => logs.push([req.user.id, action, detail])
    });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const send = (body, who = 'owner') => fetch('http://127.0.0.1:' + server.address().port + '/apps/modeling-3d/projects/' + id + '/patches',
        { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': who }, body: JSON.stringify(body) });
    const initial = patch(1, campus[0]);
    assert.equal((await send(initial, '')).status, 401);
    assert.equal((await send(initial, 'other')).status, 404);
    await updateAppAvailability(admin, 'modeling-3d', false);
    assert.equal((await send(initial)).status, 403);
    await updateAppAvailability(admin, 'modeling-3d', true);
    await assert.rejects(projects.submitPatch(user, id, initial, null, async () => { throw new Error('审计失败'); }), /审计失败/);
    assert.equal((await projects.openProject(user, id)).revision, 1);
    const same = await Promise.all([send(initial), send(initial)]);
    const results = await Promise.all(same.map(r => r.json()));
    assert.deepEqual(results.map(r => r.replayed).sort(), [false, true]);
    assert.deepEqual(results[0].version, results[1].version);
    assert.equal((await send({ ...patch(2, campus[1]), patchId: initial.patchId })).status, 409);
    assert.equal((await send(patch(2, [{ op: 'delete', id: 'other' }]))).status, 400);
    assert.equal((await send(patch(2, [{ op: 'add', node: { ...part, script: '恶意内容' } }]))).status, 400);
    const race = await Promise.all([send(patch(2, campus[1])), send(patch(2, campus[1]))]);
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    const { current } = await race.find(r => r.status === 409).json();
    assert.equal(current.revision, 3);
    assert.equal(current.objectCount, 1024);
    assert.equal(current.versions, undefined);
    assert.ok(logs.some(([actor, action, detail]) => actor === user.id && action.includes('提交') && detail.includes(initial.patchId)));
    assert.ok(logs.some(([, action]) => action.includes('未完成')));
    assert.doesNotMatch(JSON.stringify(logs), /恶意内容/);
    for (let n = 3; n < 33; n++) await projects.submitPatch(user, id, patch(n, [{ op: 'setLight', preset: n % 2 ? 'studio' : 'soft' }]));
    const { versions } = await projects.openProject(user, id);
    assert.equal(versions.length, 30);
    assert.equal(versions[0].revision, 4);
    const replay = await (await send(initial)).json();
    assert.equal(replay.revision, 2);
    assert.equal(replay.currentRevision, 33);
    assert.equal(replay.version, null);
    await projects.deleteProject(user, id);
    assert.equal(await queryOne('SELECT patch_id FROM modeling_3d_patches WHERE project_id = ?', [id]), null);
});

test('三维场景AI 连续使用小补丁，空项目创建、咨询、非法响应、截断和过期版本不产生隐式保存', async t => {
    const { user, admin } = await setup(t);
    let calls = 0;
    const ask = (input, response, truncated = false, actor = user) => assist(actor, { instruction: '建立园区', ...input }, null, {
        model: async () => ({ id: 8 }),
        call: async ({ messages }) => {
            calls++;
            const context = JSON.parse(messages.at(-1).content);
            assert.ok(!context.nodes && !context.parameters && context.directory.length <= 40);
            if (input.selectedId) assert.equal(context.selected.id, input.selectedId);
            return { content: JSON.stringify({ answer: '建议修改', ...response }), truncated };
        }
    });
    const first = await ask({ create: true, baseRevision: 0 }, { operations: campus[0] });
    assert.equal(first.parameters, undefined);
    const row = await projects.saveProject(user, { name: '园区', initialPatch: first.patch });
    const retry = await projects.saveProject(user, { name: '园区', initialPatch: first.patch });
    assert.equal(retry.id, row.id);
    assert.equal(retry.replayed, true);
    await assert.rejects(projects.saveProject(user, { name: '园区', initialPatch: { ...first.patch, operations: campus[1], operationCount: 2 } }), { status: 409 });
    const selectedId = row.versions[0].parameters.nodes[0].id;
    const base = { projectId: row.id, baseRevision: 1, selectedId };
    await assert.rejects(ask(base, {}, false, admin), { status: 404 });
    await assert.rejects(ask({ ...base, selectedId: 'foreign' }, {}), { status: 400 });
    await assert.rejects(ask({ ...base, parameters: assembly }, {}), { status: 400 });
    assert.equal(calls, 1);
    assert.deepEqual(await ask({ ...base, instruction: '如何修改？' }, { operations: campus[1] }), { answer: '建议修改' });
    await assert.rejects(ask(base, { parameters: assembly }), { status: 422 });
    await assert.rejects(ask(base, { operations: [{ op: 'delete', id: 'foreign' }] }), { status: 422 });
    await assert.rejects(ask(base, { operations: campus[1] }, true), { status: 422 });
    for (let i = 1; i <= 5; i++) {
        const operations = i === 1 ? campus[1] : [{ op: 'update', id: selectedId, changes: { metallic: i / 10 } }];
        const answer = await ask({ ...base, baseRevision: i }, { operations });
        assert.equal((await projects.openProject(user, row.id)).revision, i);
        const receipt = await projects.submitPatch(user, row.id, answer.patch);
        assert.equal(receipt.revision, i + 1);
        assert.equal(scene.inspect(receipt.version.parameters).objects, 1024);
    }
    await assert.rejects(ask(base, {}), { status: 409 });
    const more = Array.from({ length: 25 }, (_, i) => ({ op: 'add', node: { ...part, name: '独立构件' + i } }));
    await projects.submitPatch(user, row.id, patch(6, more));
    const expanded = await projects.submitPatch(user, row.id, patch(7, more));
    assert.equal(expanded.version.parameters.nodes.length, 52);
    const lastId = expanded.version.parameters.nodes.at(-1).id;
    const ops = [{ op: 'update', id: lastId, changes: { name: '最终目标' } }];
    const change = await ask({ ...base, selectedId: lastId, baseRevision: 8 }, { operations: ops });
    const saved = await projects.submitPatch(user, row.id, change.patch);
    assert.equal(saved.version.parameters.nodes.at(-1).name, '最终目标');
    assert.deepEqual(saved.version.parameters.nodes.slice(0, -1), expanded.version.parameters.nodes.slice(0, -1));
    await assert.rejects(assist(user, { ...base, baseRevision: 9, instruction: '继续修改' }, null, {
        model: async () => ({ id: 8 }),
        call: async () => {
            await projects.submitPatch(user, row.id, patch(9, campus[1]));
            return { content: JSON.stringify({ answer: '待确认', operations: ops }) };
        }
    }), { status: 409 });
});
