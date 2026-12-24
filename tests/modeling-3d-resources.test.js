'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const express = require('express');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { queryOne, execute } = require('../server/db/client');
const { updateAppAvailability } = require('../server/services/app-availability');
const { registerModelingRoutes } = require('../server/routes/apps/modeling-3d');
const { publish } = require('../server/services/modeling-3d-publish');
const assets = require('../server/services/modeling-3d-assets');
const queue = require('../server/services/modeling-3d-renders');
const jobs = require('../server/repositories/modeling-3d-renders');
const projects = require('../server/services/modeling-3d-projects');
const worker = require('../scripts/modeling_gpu_worker');
const scene = require('../client/common/sandbox-model-scene');
const { proxy, draco, pack } = require('./helpers/modeling-scenes');
const { readTypedEnv } = require('../server/config/env-registry');

const camera = { position: [0, -18, 12], target: [0, 0, 0], up: [0, 2 / Math.sqrt(13), 3 / Math.sqrt(13)],
    near: 0.01, far: 1000, fov: 40, aspect: 16 / 9 };
const still = { resolution: '1920x1080', samples: 64, engine: 'cycles', lighting: 'studio', denoiser: 'none', format: 'png', camera };
const submission = row => ({ id: randomUUID(), projectId: row.id, revision: row.revision, settings: { still, high: false } });
const makeNode = ({ assetId, version, digest, type }) => ({ type, assetId, version, digest, id: 'draft_' + randomUUID() });
const project = (user, ...refs) => projects.saveProject(user, { name: '场景', parameters: {
    ...scene.create(), nodes: [
        { id: 'draft_cube', type: 'Instance', shape: 'cube', dimensions: [1, 2, 3], array: { kind: 'linear', count: 2, step: [4, 0, 0] } },
        ...refs.map(makeNode)] } });
const png = (width, height = width) => sharp({ create: { width, height, channels: 3, background: 'green' } }).png().toBuffer();

test('阶段 4 默认配置保持已批准的开启策略，服务器队列仍需单独开启', () => {
    for (const name of ['ASSETS', 'COMPRESSION', 'QUALITY', 'LONG_RENDER']) {
        assert.equal(readTypedEnv('PIVOT_MODEL_' + name, {}), true);
    }
    assert.equal(readTypedEnv('PIVOT_MODEL_CEILING', {}), 'standard');
    assert.equal(readTypedEnv('PIVOT_MODEL_RENDER_QUEUE', {}), false);
});

async function setup(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'model-test-'));
    const admin = await queryOne("SELECT id,username,role FROM users WHERE username='admin'");
    const prior = await queryOne("SELECT value FROM app_settings WHERE key = 'app_enabled:modeling-3d'");
    await updateAppAvailability(admin, 'modeling-3d', true);
    const env = { PIVOT_MODEL_CEILING: 'legacy', PIVOT_MODEL_ASSETS: 'true',
        PIVOT_MODEL_RENDER_QUEUE: 'true', PIVOT_MODEL_RENDER_SLOTS: '2' };
    const saved = { ...process.env };
    Object.assign(process.env, env);
    const users = [], ids = [];
    for (let i = 0; i < 2; i++) users.push(await queryOne(
        "INSERT INTO users(username,password_hash,role,status) VALUES (?,?,'user','active') RETURNING id,username,role",
        ['render_' + randomUUID().slice(0, 10), 'test-hash']));
    const [user, other] = users;
    const manifest = (type = 'AssetRef') => {
        const assetId = randomUUID();
        ids.push(assetId);
        return { type, assetId, version: 1, users: [user.id], tiers: ['legacy'], source: '测试', license: '自制', name: '组件',
            ...(type === 'Terrain' ? { width: 40, depth: 40, height: 3 } : { high: false, textures: [] }) };
    };
    async function save(data, grant = false) {
        await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(data));
        return publish(dir, grant);
    }
    const grant = (ref, list = []) => save({ assetId: ref.assetId, version: ref.version, users: list }, true);
    await fs.writeFile(path.join(dir, 'proxy.glb'), proxy());
    await fs.writeFile(path.join(dir, 'height.png'), await png(129));
    const workers = [randomUUID(), randomUUID(), randomUUID()];
    t.after(async () => {
        for (const id of workers) await jobs.offline(id);
        for (const id of ids) await execute('DELETE FROM modeling_3d_assets WHERE asset_id = ?', [id]);
        for (const person of users) await execute('DELETE FROM users WHERE id = ?', [person.id]);
        await fs.rm(dir, { recursive: true, force: true });
        if (prior) await updateAppAvailability(admin, 'modeling-3d', prior.value === 'true');
        else await execute("DELETE FROM app_settings WHERE key = 'app_enabled:modeling-3d'");
        for (const key of Object.keys(env)) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    });
    return { dir, user, other, manifest, save, grant, workers };
}

test('地形按距离和视点细分，限制区块并保持相邻边界与索引正确', async () => {
    const { selectTiles, terrainMesh, tileBytes, tileLimit } = await import('../client/common/sandbox-model-terrain.mjs');
    const spec = { width: 4096, depth: 4096, height: 10, levels: 7 };
    assert.deepEqual(selectTiles(spec, [0, 0, 10000]), ['0_0_0']);
    const near = selectTiles(spec, [0, 0, 6]);
    assert.ok(near.length > 1 && near.length <= tileLimit && near.some(key => key.startsWith('7_')));
    assert.ok(!near.includes('1_0_0'));
    const left = terrainMesh(spec, '1_0_0', Buffer.alloc(tileBytes));
    const right = terrainMesh(spec, '1_1_0', Buffer.alloc(tileBytes));
    assert.deepEqual(left.position.slice(96, 99), right.position.slice(0, 3));
    assert.equal(Math.max(...left.index), left.position.length / 3 - 1);
});

test('三维受控发布验证静态代理、六种贴图和版本，鉴权接口仅返回授权代理及指定区块', async t => {
    const { dir, manifest, save, user, other, grant, workers } = await setup(t);
    const input = manifest();
    input.textures = ['albedo', 'normal', 'roughness', 'metalness', 'ao', 'emissive'];
    for (const slot of input.textures) await fs.writeFile(path.join(dir, slot + '.png'), await png(8));
    const asset = await save(input);
    await assert.rejects(save(input));
    const terrain = await save(manifest('Terrain'));
    const version = await save({ ...input, version: 2, tiers: ['standard'] });
    assert.notEqual(version.digest, asset.digest);
    await assert.rejects(project(user, version), { status: 403 });
    await assert.rejects(save({ ...manifest(), path: '高模' }));
    await assert.rejects(save({ ...manifest(), textures: ['hdr'] }));
    await assert.rejects(save({ ...manifest(), tiers: ['legacy', 'legacy'] }));
    const original = proxy(), offset = 20 + original.readUInt32LE(12);
    const detached = JSON.parse(original.toString('utf8', 20, offset));
    detached.nodes.push({ mesh: 0 });
    await fs.writeFile(path.join(dir, 'proxy.glb'), pack(detached, original.subarray(offset + 8)));
    await assert.rejects(save(manifest()), /未使用/);
    await fs.writeFile(path.join(dir, 'proxy.glb'), Buffer.alloc(0));
    await assert.rejects(save(manifest()), /非空/);
    await fs.writeFile(path.join(dir, 'proxy.glb'), draco());
    await assert.rejects(save(manifest()));
    await fs.writeFile(path.join(dir, 'height.png'), await png(128));
    await assert.rejects(save(manifest('Terrain')));
    const app = express();
    app.use(express.json());
    let automationRequests = 0;
    app.locals.automationLimiter = (_req, _res, next) => { automationRequests++; next(); };
    registerModelingRoutes(app, { authMiddleware(req, res, next) {
        if (!req.headers.account) return res.sendStatus(401);
        req.user = req.headers.account === 'owner' ? user : other;
        next();
    }, logAction() {} });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const api = (url, body, account = 'owner') => fetch('http://127.0.0.1:' + server.address().port + '/apps/modeling-3d/' + url,
        { method: body ? 'POST' : 'GET', headers: { account, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.equal((await api('assets', null, '')).status, 401);
    assert.equal((await api('sets/1/office', null, '')).status, 401);
    assert.equal((await api('sets/1/unknown')).status, 400);
    assert.equal((await api('lighting/1/office')).status, 400);
    const builtIn = await api('sets/1/office');
    assert.equal(builtIn.headers.get('content-type').split(';')[0], 'model/gltf-binary');
    assert.equal(assets.sha(Buffer.from(await builtIn.arrayBuffer())), builtIn.headers.get('X-Content-SHA256'));
    const light = await api('lighting/1/studio_small_09');
    assert.equal(light.headers.get('content-type').split(';')[0], 'application/octet-stream');
    assert.equal(assets.sha(Buffer.from(await light.arrayBuffer())), light.headers.get('X-Content-SHA256'));
    assert.equal((await (await api('assets', null, 'other')).json()).rows.length, 0);
    assert.equal((await (await api('assets')).json()).rows.length, 2);
    const request = r => { const { id: _id, ...ref } = makeNode(r); return ref; };
    const ref = request(asset);
    assert.equal((await api('preview', ref, 'other')).status, 403);
    assert.equal((await api('preview', { ...ref, part: 'high' })).status, 400);
    assert.equal((await api('preview', { ...ref, digest: '0'.repeat(64) })).status, 403);
    const data = Buffer.from(await (await api('preview', ref)).arrayBuffer());
    assert.equal(assets.sha(data), asset.layers.proxy.digest);
    const json = JSON.parse(data.toString('utf8', 20, 20 + data.readUInt32LE(12)));
    assert.equal(json.images.length, 5);
    assert.equal(json.materials[0].pbrMetallicRoughness.metallicFactor, 1);
    const tiles = { ...request(terrain), tiles: ['1_0_0', '1_0_1'] };
    assert.equal((await (await api('preview', tiles)).arrayBuffer()).byteLength, 4356);
    const badTile = Buffer.alloc(4);
    await execute("UPDATE modeling_3d_files SET content = ?, digest = ? WHERE asset_id = ? AND part = '1_0_1'",
        [badTile, assets.sha(badTile), terrain.assetId]);
    assert.equal((await api('preview', tiles)).status, 403);
    for (const batch of [['1_2_0'], ['1_00_0'], ['2_0_0','2_0_0'], ['3_0_0'], ['../'], Array(65).fill('0_0_0')]) {
        assert.equal((await api('preview', { ...tiles, tiles: batch })).status, 400);
    }
    await grant(asset);
    assert.equal((await api('preview', ref)).status, 403);
    assert.equal(automationRequests, 0);
    const row = await project(user);
    const body = submission(row);
    assert.equal((await api('renders', body)).status, 503);
    assert.equal((await api('renders', body, 'other')).status, 404);
    assert.equal((await api('renders', { ...body, path: '任意' })).status, 400);
    assert.equal((await api('renders/' + body.id + '/result')).status, 404);
    await jobs.heartbeat(workers[0], { exr: true, high: false });
    assert.equal((await api('renders', body)).status, 200);
    assert.ok(automationRequests > 0);
    assert.equal((await api('renders/' + body.id + '/cancel', { unexpected: '参数' })).status, 400);
    assert.equal((await api('renders/' + body.id + '/cancel', {}, 'other')).status, 409);
    assert.equal((await api('renders/' + body.id + '/cancel', {})).status, 200);
    assert.equal((await api('renders/' + body.id + '/retry', {})).status, 200);
    const claimed = await queue.claim(workers[0]);
    assert.equal(await jobs.renew(claimed, 'Blender 出片'), 1);
    const url = 'renders?projectId=' + row.id;
    assert.equal((await (await api(url)).json()).rows[0].stage, 'Blender 出片');
    assert.deepEqual((await (await api(url, null, 'other')).json()).rows, []);
    const output = await png(1920, 1080);
    assert.ok(await queue.complete(claimed, output, assets.sha(output)));
    const pathToResult = 'renders/' + body.id + '/result';
    assert.equal((await api(pathToResult, undefined, 'other')).status, 404);
    const download = await api(pathToResult);
    assert.equal(download.headers.get('x-content-sha256'), assets.sha(output));
    assert.equal(download.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), output);
    await projects.deleteProject(user, row.id);
    assert.equal((await api(pathToResult)).status, 404);
});

test('资产撤权后本人能删除受限项目，资产开关独立控制目录和已授权项目预览', async t => {
    const { manifest, save, user, other, grant } = await setup(t);
    const asset = await save(manifest());
    const row = await project(user, asset);
    await assert.rejects(project(other, asset), { status: 403 });
    const list = async () => (await projects.listProjects(user)).rows.find(item => item.id === row.id);
    assert.equal((await list()).objectCount, 3);
    await grant(asset);
    assert.deepEqual(Object.keys(await list()).sort(), ['id', 'name', 'restricted', 'updated']);
    assert.equal((await list()).restricted, true);
    assert.deepEqual((await projects.listProjects(other)).rows, []);
    await grant(asset, [user.id]);
    process.env.PIVOT_MODEL_RENDER_QUEUE = 'false';
    assert.equal((await assets.catalog(user)).rows.length, 1);
    assert.equal((await projects.openProject(user, row.id)).revision, 1);
    const { id: _id, ...ref } = makeNode(asset);
    assert.deepEqual((await assets.preview(user, ref)).data, proxy());
    process.env.PIVOT_MODEL_ASSETS = 'false';
    process.env.PIVOT_MODEL_RENDER_QUEUE = 'true';
    assert.equal(queue.enabled(), true);
    await assert.rejects(assets.catalog(user), { status: 403, code: 'MODEL_ASSET_DENIED' });
    await assert.rejects(assets.preview(user, ref), { status: 403 });
    await assert.rejects(projects.openProject(user, row.id), { status: 403 });
    assert.equal((await list()).restricted, true);
    assert.ok((await projects.deleteProject(user, row.id)).deleted);
});

test('授权在快照、补丁重放、历史恢复、续租和交付复核，撤权不能提交结果', async t => {
    const { manifest, save, user, other, grant, workers } = await setup(t);
    const asset = await save(manifest());
    const terrain = await save(manifest('Terrain'));
    await assert.rejects(project(other, asset), { status: 403 });
    await assert.rejects(project(user, terrain, terrain), /地形/);
    await assert.rejects(project(user, { ...asset, version: 2 }), { status: 403 });
    const row = await project(user, asset, terrain);
    const original = row.versions[0].parameters;
    assert.throws(() => scene.toBlender(original), /受控/);
    const assistant = require('../server/services/modeling-3d-assistant');
    const edit = { projectId: row.id, baseRevision: 1, selectedId: original.nodes[1].id, instruction: '移动资产' };
    const { messages } = await assistant.prepare(user, edit);
    assert.equal(messages.some(m => m.content.includes(asset.assetId) || m.content.includes(asset.digest)), false);
    for (const changes of [{ version: 2 }, { assetId: terrain.assetId }, { path: '本地' }, { digest: terrain.digest }]) {
        assert.throws(() => assistant.suggestion(original, edit, { operations: [{ op: 'update', id: edit.selectedId, changes }] }, {}), { status: 422 });
    }
    const patch = { patchId: randomUUID(), baseRevision: 1, operationCount: 1, operations: [
        { op: 'update', id: original.nodes[1].id, changes: { scale: 2 } }] };
    const updated = await projects.submitPatch(user, row.id, patch);
    const job = submission({ id: row.id, revision: 2 });
    await jobs.heartbeat(workers[0], { exr: true, high: true });
    await assert.rejects(queue.submit(user, { ...job, settings: { still, high: true } }), /高模/);
    await queue.submit(user, job);
    const claimed = await queue.claim(workers[0]);
    await queue.checkLease(claimed);
    const data = await png(1920, 1080);
    await grant(asset);
    assert.equal((await queue.list(user, row.id)).rows.length, 0);
    await assert.rejects(queue.submit(user, job), { status: 403 });
    await assert.rejects(queue.complete(claimed, data, assets.sha(data)), { status: 403 });
    await assert.rejects(queue.checkLease(claimed), { status: 403 });
    await assert.rejects(projects.openProject(user, row.id), { status: 403 });
    await assert.rejects(projects.submitPatch(user, row.id, patch), { status: 403 });
    await grant(asset, [user.id]);
    assert.ok(await queue.complete(claimed, data, assets.sha(data)));
    assert.equal((await queue.list(user, row.id)).rows[0].status, 'completed');
    const current = updated.version.parameters;
    await projects.saveProject(user, { name: '移除资产', id: row.id, revision: 2,
        parameters: { ...current, nodes: current.nodes.filter(n => !scene.resource(n)) } });
    await grant(asset);
    assert.equal((await projects.openProject(user, row.id)).versions.length, 1);
    await assert.rejects(queue.result(user, job.id), { status: 403 });
    process.env.PIVOT_MODEL_ASSETS = 'false';
    await assert.rejects(assets.catalog(user), { status: 403 });
});

test('排队后资产撤权或账号停用不发放快照，恢复授权后可重新提交原任务', async t => {
    const { user, workers, manifest, save, grant } = await setup(t);
    const asset = await save(manifest());
    const projectRow = await project(user, asset);
    const request = submission(projectRow);
    const workerId = workers[0];
    await jobs.heartbeat(workerId, { exr: false, high: false });
    await queue.submit(user, request);
    await grant(asset);
    assert.equal(await queue.claim(workerId), null);
    const queryState = () => queryOne('SELECT status, attempts, lease FROM modeling_3d_jobs WHERE id = ?', [request.id]);
    assert.deepEqual(await queryState(), { status: 'failed', attempts: 0, lease: null });
    await assert.rejects(queue.control(user, request.id, 'retry'), { status: 403 });
    await grant(asset, [user.id]);
    await queue.control(user, request.id, 'retry');
    await execute("UPDATE users SET status='disabled' WHERE id = ?", [user.id]);
    assert.equal(await queue.claim(workerId), null);
    assert.deepEqual(await queryState(), { status: 'failed', attempts: 0, lease: null });
    await execute("UPDATE users SET status='active' WHERE id = ?", [user.id]);
    await queue.control(user, request.id, 'retry');
    assert.equal((await queue.claim(workerId)).attempts, 1);
});

test('队列按已接纳的版本重查，重试复用原机位，设备能力不能跨进程拼接', async t => {
    const { user, workers } = await setup(t);
    const row = await project(user);
    const input = submission(row);
    await jobs.heartbeat(workers[0], { high: false, exr: true });
    await jobs.heartbeat(workers[1], { high: true, exr: false });
    assert.equal((await queue.list(user, row.id)).highExr, false);
    await assert.rejects(queue.submit(user, { ...input, settings: { high: false, still: { ...still, lighting: 'soft' } } }), /灯光/);
    const receipt = await queue.submit(user, input);
    const snapshot = row.versions[0].parameters;
    await projects.saveProject(user, { id: row.id, revision: 1, name: row.name,
        parameters: { ...snapshot, light: { ...snapshot.light, preset: 'soft' } } });
    await jobs.offline(workers[0]);
    await jobs.offline(workers[1]);
    assert.deepEqual(await queue.submit(user, { ...input, settings: { high: false, still } }), receipt);
    await assert.rejects(queue.submit(user, { ...input, id: randomUUID() }), { status: 409 });
    await assert.rejects(queue.submit(user, { ...input, revision: 2 }), { code: 'MODEL_RENDER_REQUEST_REUSED' });
    await jobs.heartbeat(workers[2], { high: true, exr: true });
    assert.equal((await queue.list(user, row.id)).highExr, true);
    for (let i = 1; i <= 3; i++) {
        const job = await queue.claim(workers[2]);
        assert.equal(job.revision, 1);
        assert.equal(job.attempts, i);
        assert.deepEqual(job.snapshot, snapshot);
        assert.deepEqual(job.settings.still.camera, camera);
        await assert.rejects(queue.checkLease({ ...job, settings: { high: false, still: { ...still, samples: 128 } } }), { status: 403 });
        assert.ok(await jobs.finish(job, null, '测试失败'));
        if (i < 3) await queue.control(user, job.id, 'retry');
    }
    await assert.rejects(queue.control(user, input.id, 'retry'), { status: 409 });
});

test('GPU 队列并发配额、心跳、取消、租约过期和重试拒绝迟到提交，结果按账号隔离和到期释放', async t => {
    const { user, other, workers } = await setup(t);
    const [a, b] = await Promise.all([project(user), project(other)]);
    const first = submission(a);
    await assert.rejects(queue.submit(user, first), { status: 503 });
    await jobs.heartbeat(workers[0], { exr: false, high: false });
    await execute("UPDATE modeling_3d_workers SET heartbeat = NOW() - INTERVAL '46 seconds' WHERE id = ?", [workers[0]]);
    assert.equal((await queue.list(user, a.id)).workers, 0);
    for (const id of workers) await jobs.heartbeat(id, { exr: false, high: false });
    await assert.rejects(queue.submit(user, { ...first, settings: { still: { ...still, format: 'mp4' }, high: false } }), { status: 400 });
    await assert.rejects(queue.submit(user, { ...first, settings: { still: { ...still, format: 'exr' }, high: false } }), { status: 503 });
    await Promise.all([queue.submit(user, first), queue.submit(user, first)]);
    await assert.rejects(queue.submit(user, { ...first, settings: { still: { ...still, samples: 128 }, high: false } }),
        { status: 409, code: 'MODEL_RENDER_REQUEST_REUSED' });
    const batch = await Promise.allSettled(Array.from({ length: 4 }, () => queue.submit(user, submission(a))));
    assert.equal(batch.filter(r => r.reason?.status === 429).length, 1);
    await queue.submit(other, submission(b));
    const claimed = (await Promise.all(workers.map(id => queue.claim(id)))).filter(Boolean);
    assert.equal(claimed.length, 2);
    const job = claimed.find(j => j.user_id === user.id);
    const second = claimed.find(j => j.user_id === other.id);
    assert.equal(await jobs.renew(job), 1);
    await assert.rejects(queue.control(other, job.id, 'cancel'), { status: 409 });
    await queue.control(user, job.id, 'cancel');
    assert.equal(await jobs.renew(job), 0);
    assert.equal(await jobs.finish(job, null, '已取消'), false);
    await queue.control(user, job.id, 'retry');
    const idle = workers.find(id => !claimed.some(c => c.worker_id === id));
    assert.equal(await queue.claim(idle), null);
    assert.equal(await jobs.releaseStopped({ ...job, lease: randomUUID() }), 0);
    assert.equal(await queue.claim(idle), null);
    assert.equal(await jobs.releaseStopped(job), 1);
    assert.equal(await jobs.releaseStopped(job), 0);
    await execute("UPDATE modeling_3d_jobs SET lease_until = NOW() - INTERVAL '1 second' WHERE id = ?", [second.id]);
    await jobs.maintain();
    assert.equal(await jobs.renew(second), 0);
    assert.equal((await queue.control(other, second.id, 'retry')).status, 'queued');
    const next = await queue.claim(workers[0]);
    assert.ok(next);
    const owner = next.user_id === user.id ? user : other;
    const data = await png(1920, 1080);
    await assert.rejects(queue.complete(next, data, '0'.repeat(64)));
    const wrong = await png(32);
    await assert.rejects(queue.complete(next, wrong, assets.sha(wrong)), { code: 'BLENDER_INVALID_OUTPUT' });
    const incomplete = Buffer.concat([data.subarray(0, 64), data.subarray(-12)]);
    await assert.rejects(queue.complete(next, incomplete, assets.sha(incomplete)), { code: 'BLENDER_INVALID_OUTPUT' });
    assert.ok(await queue.complete(next, data, assets.sha(data)));
    assert.deepEqual((await queue.result(owner, next.id)).data, data);
    await assert.rejects(queue.result(owner === user ? other : user, next.id), { status: 404 });
    const downloads = () => queryOne("SELECT COUNT(*)::int AS n FROM modeling_3d_events WHERE subject = ? AND action = '下载结果'", [next.id]);
    assert.equal((await downloads()).n, 1);
    await execute('UPDATE modeling_3d_jobs SET result = ? WHERE id = ?', [wrong, next.id]);
    await assert.rejects(queue.result(owner, next.id), { status: 404 });
    assert.equal((await downloads()).n, 1);
    await execute("UPDATE modeling_3d_jobs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ?", [next.id]);
    await assert.rejects(queue.result(owner, next.id), { status: 404 });
    await jobs.maintain();
    assert.deepEqual(await queryOne('SELECT status, result FROM modeling_3d_jobs WHERE id = ?', [next.id]), { status: 'expired', result: null });
    assert.ok(Number((await queryOne('SELECT COUNT(*) AS total FROM modeling_3d_events WHERE subject = ?', [next.id])).total) >= 5);
    process.env.PIVOT_MODEL_RENDER_QUEUE = 'false';
    await assert.rejects(queue.claim(workers[1]), { status: 403 });
});

test('内置影视素材与项目绑定，AI 编排现代或古装人物，视频只能交给具有对应能力的进程', async t => {
    const { user, other, workers, dir } = await setup(t);
    const film = require('../server/services/modeling-3d-film');
    const { assist } = require('../server/services/modeling-3d');
    for (const place of ['hall', 'atrium', 'court', 'city', 'garden']) {
        const plan = film.describeFilm('现代街区，两位演员在交谈，8K');
        const draft = scene.create();
        film.buildFilm(draft, { ...plan, place, deer: !['hall', 'atrium'].includes(place) });
        assert.ok(scene.inspect(draft).triangles <= 300000);
    }
    const { applyPatch } = require('../server/services/modeling-3d-patches');
    for (const model of scene.sets) {
        const data = await film.readPiece(model, 1);
        const json = JSON.parse(data.toString('utf8', 20, 20 + data.readUInt32LE(12)));
        const triangles = json.meshes.flatMap(m => m.primitives).reduce((n, p) => n + json.accessors[p.indices].count / 3, 0);
        const actor = scene.cast.includes(model);
        assert.ok(triangles <= (actor ? 80000 : ['atrium', 'hall'].includes(model) ? 40000 : 20000), model);
        assert.ok(json.images.every(a => !a.uri) && !json.buffers[0].uri);
        if (actor) assert.ok(json.meshes.some(m => m.extras?.targetNames?.includes('Eyes_Closed_Max')));
    }
    await assert.rejects(film.readPiece('missing', 1));
    await assert.rejects(film.readPiece('hall', 2));
    const input = { instruction: '现代办公大厅，女建筑师微笑说话，推进到人物特写，8K 5秒', create: true, baseRevision: 0 };
    const proposal = await assist(user, { ...input, planner: 'film' });
    const row = await projects.saveProject(user, { name: '现代大厅', initialPatch: proposal.patch });
    const parameters = row.versions[0].parameters;
    const lady = parameters.nodes.find(n => n.model === 'architect');
    const { review } = require('../server/services/modeling-3d-review');
    const photo = 'data:image/jpeg;base64,' + (await sharp(await png(256)).jpeg().toBuffer()).toString('base64');
    const compare = { projectId: row.id, baseRevision: 1, references: [photo], frames: [photo, photo, photo] };
    const model = async () => ({ supports_vision: 1, id: 3 });
    await assert.rejects(review(other, compare, null, { model }), { status: 404 });
    await assert.rejects(review(user, compare, null, { model: async () => ({ supports_vision: 0 }) }), { status: 400 });
    await assert.rejects(review(user, { ...compare, references: ['bad'] }, null, { model }), { status: 400 });
    const feedback = await review(user, compare, null, { model, call: async ({ messages }) => {
        assert.equal(messages[1].content.filter(c => c.type === 'image_url').length, 4);
        return { content: '人物还需复核。' };
    } });
    assert.equal(feedback.revision, 1);
    assert.match(feedback.answer, /复核/);
    const suggest = changes => review(user, compare, null, { model, call: async () => ({
        content: JSON.stringify({ answer: '建议调整表情', operations: [{ op: 'update', id: lady.id, changes }] })
    }) });
    assert.equal((await suggest({ visible: false })).patch, undefined);
    const adjustment = await suggest({ emotion: 'thinking' });
    assert.equal(adjustment.patch.baseRevision, row.revision);
    assert.equal(applyPatch(parameters, adjustment.patch).parameters.nodes.find(n => n.id === lady.id).emotion, 'thinking');
    assert.equal((await projects.openProject(user, row.id)).revision, 1);
    assert.equal(lady.emotion, 'happy');
    assert.equal(lady.speaking, true);
    assert.equal(parameters.tour.height, 4320);
    assert.throws(() => scene.toBlender(parameters));
    const plan = film.describeFilm('古代宫殿，朝臣紧张陈述');
    const suggestion = await assist(user, input, null, { model: async () => ({ id: 3 }), call: async ({ messages }) => {
        assert.match(messages[0].content, /buildFilm/);
        return { content: JSON.stringify({ answer: '试拍', operations: [{ op: 'buildFilm', plan }] }) };
    } });
    const period = applyPatch(scene.create(), suggestion.patch).parameters;
    assert.ok(period.nodes.some(n => n.model === 'envoy' && n.emotion === 'thinking'));
    assert.ok(period.nodes.some(n => n.model === 'hall'));
    const bad = globalThis.structuredClone(parameters);
    bad.nodes.find(n => n.model === 'architect').url = '/test';
    assert.throws(() => scene.validate(bad));
    const settings = { high: false, movie: { format: 'mp4', samples: 32, resolution: '7680x4320', fps: 24, seconds: 5 } };
    const submit = { projectId: row.id, revision: 1, id: randomUUID(), settings };
    await jobs.heartbeat(workers[0], { exr: true, high: true });
    await assert.rejects(queue.submit(user, submit), { status: 503 });
    await jobs.heartbeat(workers[1], { movie: true });
    await assert.rejects(queue.submit(other, submit), { status: 404 });
    await assert.rejects(queue.submit(user, { ...submit, settings: { ...settings, movie: { ...settings.movie, fps: 30 } } }), { status: 400 });
    assert.equal((await queue.submit(user, submit)).format, 'mp4');
    assert.equal(await queue.claim(workers[0]), null);
    const job = await queue.claim(workers[1]);
    assert.equal(job.id, submit.id);
    const spec = await worker.prepare(dir, job, await queue.checkLease(job), new AbortController().signal);
    assert.equal(spec.items.find(n => n.model === 'architect').emotion, 'happy');
    assert.equal(spec.still.resolution, '7680x4320');
    assert.deepEqual(spec.tour, parameters.tour);
    const fake = Buffer.alloc(64);
    fake.write('ftyp', 4);
    await assert.rejects(queue.complete(job, fake, assets.sha(fake)));
    await queue.control(user, job.id, 'cancel');
    await assert.rejects(queue.checkLease(job), { status: 403 });
    assert.equal(await jobs.renew(job), 0);
});

test('三维画面复检按同一修订累加受限调整，不发送口型、不隐式保存、无效建议不改变场景', async t => {
    const { user, other, manifest, save } = await setup(t);
    const { review } = require('../server/services/modeling-3d-review');
    const model = async () => ({ id: 4, supports_vision: 1 });
    const value = scene.create([{ shape: 'cube', dimensions: [1, 1, 1] }]);
    value.nodes.push({ id: 'draft_role', type: 'SetPiece', model: 'host', edition: 1, emotion: 'neutral',
        speaking: true, cues: [[0, 1, 'M', 0.9]] });
    const row = await projects.saveProject(user, { name: '视觉校样', parameters: value });
    const frame = 'data:image/jpeg;base64,' + (await sharp(await png(160)).jpeg().toBuffer()).toString('base64');
    const input = { frames: [frame, frame, frame], references: [], projectId: row.id, baseRevision: 1, goal: 'portrait' };
    const role = row.versions[0].parameters.nodes[1].id;
    const light = { op: 'setLight', exposure: 1.2, shadows: 'soft' };
    const turn = async (request, operations) => review(user, request, null, { model, call: async ({ messages }) => {
        const content = messages[1].content;
        const data = JSON.parse(content.at(-1).text);
        assert.equal(data.actors[0].cues, undefined);
        assert.equal(data.editableTour, false);
        assert.equal(content.filter(m => m.type === 'image_url').length, request.pendingPatch ? 6 : 3);
        if (request.pendingPatch) assert.equal(data.lighting.exposure, 1.2);
        const issue = { category: 'focus', frame: 'first', severity: 'notice', detail: '检查焦点。' };
        return { content: JSON.stringify({ answer: '建议调整。', operations, findings: [issue, { ...issue, frame: 'invalid' }] }) };
    } });
    const first = await turn(input, [light]);
    assert.equal(first.findings.length, 1);
    assert.equal(first.preview.parameters.light.exposure, 1.2);
    const next = { ...input, round: 2, pendingPatch: first.patch, originalFrames: input.frames };
    const second = await turn(next, [{ op: 'update', id: role, changes: { gaze: 'front' } }]);
    assert.equal(second.patch.operationCount, 2);
    assert.equal(second.preview.parameters.nodes[1].gaze, 'front');
    assert.deepEqual(second.preview.parameters.nodes[1].cues, [[0, 1, 'M', 0.9]]);
    assert.equal((await turn(next, [light])).patch, undefined);
    for (const step of [{ op: 'delete', id: role }, { op: 'update', id: role, changes: { cues: [] } },
        { op: 'setLight', environment: 'none' }, { op: 'setTour', tour: { points: [] } }]) {
        assert.equal((await turn(next, [step])).patch, undefined);
        await assert.rejects(review(user, { ...next, pendingPatch: { ...first.patch, operations: [step] } }, null, { model }), { status: 400 });
    }
    assert.equal((await projects.openProject(user, row.id)).revision, 1);
    await assert.rejects(review(other, next, null, { model }), { status: 404 });
    for (const change of [{ round: 4 }, { originalFrames: [frame] }, { goal: 'invalid' }, { pendingPatch: null }]) {
        await assert.rejects(review(user, { ...next, ...change }, null, { model }), { status: 400 });
    }
    const restricted = await project(user, await save(manifest()));
    await assert.rejects(review(user, { ...input, projectId: restricted.id }, null, { model }), { status: 400 });
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(review(user, input, abort.signal, { model }), { name: 'AbortError' });
    await assert.rejects(review(user, next, null, { model, call: async () => {
        await projects.submitPatch(user, row.id, second.patch);
        return { content: '{"answer":"较早的结果"}' };
    } }), { status: 409 });
});

test('三维指定帧交付复核机位、时间、设备和角色动作，重复提交沿用任务', async t => {
    const { user, workers, dir } = await setup(t);
    const { frameCamera, shotAt } = await import('../client/common/sandbox-model-camera.mjs');
    const { actingPose } = await import('../client/common/sandbox-model-performance.mjs');
    const { assist } = require('../server/services/modeling-3d');
    const proposal = await assist(user, { planner: 'film', create: true, baseRevision: 0, instruction: '现代大厅，女建筑师挥手，720p，2 秒' });
    const row = await projects.saveProject(user, { name: '选帧', initialPatch: proposal.patch });
    const snapshot = row.versions[0].parameters, frame = 24;
    const request = submission(row);
    request.settings = { frame, high: false, still: { ...still, format: 'exr', lighting: snapshot.light.preset, camera: frameCamera(snapshot.tour, frame) } };
    await jobs.heartbeat(workers[0], { exr: true });
    for (const bad of [-1, 48, 17, 0.5]) {
        await assert.rejects(queue.submit(user, { ...request, settings: { ...request.settings, frame: bad } }), { status: 400 });
    }
    const saved = await queue.submit(user, request);
    assert.equal(saved.frame, frame);
    assert.equal((await queue.submit(user, request)).id, saved.id);
    const job = await queue.claim(workers[0]);
    const spec = await worker.prepare(dir, job, await queue.checkLease(job), new AbortController().signal);
    const actor = snapshot.nodes.find(n => n.model === 'architect');
    assert.deepEqual(spec.items.find(i => i.emotion).poses[0], actingPose(actor, 0, [actor], 1, 2));
    assert.equal(spec.frame.focus, shotAt(snapshot.tour.points, 24 / 47).focus);
    assert.equal(spec.tour, undefined);
    assert.equal(spec.still.format, 'exr');
    await queue.control(user, job.id, 'cancel');
    await jobs.releaseStopped(job);
});

test('真实 Blender 按指定帧和对焦距离输出可读取的 EXR', {
    skip: !process.env.PIVOT_TEST_BLENDER && '未指定本机 Blender 测试程序', timeout: 100000
}, async t => {
    const { dir } = await setup(t);
    const { frameCamera } = await import('../client/common/sandbox-model-camera.mjs');
    const { describeFilm, buildFilm } = require('../server/services/modeling-3d-film');
    const snapshot = scene.create();
    buildFilm(snapshot, describeFilm('现代大厅，女建筑师挥手，2 秒，720p'));
    snapshot.tour.aperture = 2.8;
    const frame = 24;
    const settings = { high: false, frame, still: { ...still, format: 'exr', lighting: snapshot.light.preset,
        resolution: '320x180', samples: 1, camera: frameCamera(snapshot.tour, frame) } };
    const spec = await worker.prepare(dir, { snapshot, settings }, new Map(), new AbortController().signal);
    await fs.writeFile(path.join(dir, 'request.json'), JSON.stringify(spec));
    await fs.copyFile('desktop/blender-runner.py', path.join(dir, 'common.py'));
    await fs.copyFile('scripts/modeling_gpu.py', path.join(dir, 'runner.py'));
    await promisify(execFile)(process.env.PIVOT_TEST_BLENDER, ['--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
        '--python-exit-code', '1', '--python-expr',
        "import runpy,bpy; fn=runpy.run_path('runner.py')['render']; fn.__globals__['gpu']=lambda:'CPU'; fn(); " +
        "assert abs(bpy.context.scene.camera.data.dof.aperture_fstop-2.8)<.001; " +
        "assert abs(bpy.context.scene.camera.data.dof.focus_distance-fn.__globals__['request']['frame']['focus'])<.001; " +
        "assert tuple(bpy.data.images.load(str(fn.__globals__['base']/'output.exr')).size)==(320,180)"],
    { cwd: dir, windowsHide: true, timeout: 82000 });
    assert.equal((await fs.readFile(path.join(dir, 'output.exr'))).readUInt32LE(0), 20000630);
});

test('真实 Blender 从内置数字人项目生成短视频并逐帧解码核对', {
    skip: !process.env.PIVOT_TEST_BLENDER && '未指定本机 Blender 测试程序', timeout: 240000
}, async t => {
    const { dir } = await setup(t);
    const film = require('../server/services/modeling-3d-film');
    const movie = require('../server/services/modeling-3d-movie');
    const snapshot = scene.create();
    film.buildFilm(snapshot, film.describeFilm('现代办公大厅，女建筑师微笑说话，1 秒，720p'));
    snapshot.nodes.push({ id: randomUUID(), type: 'Primitive', shape: 'cube', dimensions: [2, 1, 0.15],
        location: [0, 0, -0.1], surface: 'oak' });
    snapshot.light.shadows = 'soft';
    snapshot.tour.points[0].transition = 'ease';
    snapshot.tour.points[0].span = 2;
    snapshot.tour.aperture = 4;
    snapshot.nodes.find(n => n.model === 'architect').motion = 'wave';
    const config = { resolution: '320x180', samples: 1, fps: 24, seconds: 1 };
    const spec = await worker.prepare(dir, { snapshot, settings: { movie: config, high: false } }, new Map(), new AbortController().signal);
    assert.equal(spec.shots.length, 24);
    assert.equal(spec.joints.length, 13);
    assert.equal(spec.items.find(n => n.model === 'architect').poses.length, 24);
    assert.ok((await fs.stat(path.join(dir, 'oak-normalMap.png'))).size > 1000);
    await fs.writeFile(path.join(dir, 'request.json'), JSON.stringify(spec));
    await fs.copyFile('desktop/blender-runner.py', path.join(dir, 'common.py'));
    await fs.copyFile('scripts/modeling_gpu.py', path.join(dir, 'runner.py'));
    await promisify(execFile)(process.env.PIVOT_TEST_BLENDER,
        ['--background', '--factory-startup', '--disable-autoexec', '--offline-mode', '--python-exit-code', '1',
            '--python-expr', "import runpy; fn=runpy.run_path('runner.py')['render']; fn.__globals__['gpu']=lambda:'CPU'; print(fn())"],
        { cwd: dir, windowsHide: true, timeout: 210000 });
    const data = await fs.readFile(path.join(dir, 'output.mp4'));
    await movie.verifyMovie(data, config);
    await assert.rejects(movie.verifyMovie(data, { ...config, resolution: '7680x4320' }));
    await assert.rejects(movie.verifyMovie(data.subarray(0, data.length / 2), config));
});

test('真实 Blender 解析代理、高模、地形和实例，测试进程使用 CPU 小样验证画面和清单映射', {
    skip: !process.env.PIVOT_TEST_BLENDER && '未指定本机 Blender 测试程序', timeout: 120000
}, async t => {
    const { dir, user, save, manifest, workers } = await setup(t);
    const blender = args => promisify(execFile)(process.env.PIVOT_TEST_BLENDER, ['--background', '--factory-startup', '--disable-autoexec',
        '--offline-mode', '--python-exit-code', '1', ...args], { cwd: dir, windowsHide: true, timeout: 55000 });
    await blender(['--python-expr', "import bpy; bpy.ops.wm.save_as_mainfile(filepath=bpy.path.abspath('//high.blend'),compress=False)"]);
    const asset = await save({ ...manifest(), high: true });
    const terrain = await save(manifest('Terrain'));
    const row = await project(user, asset, terrain);
    await jobs.heartbeat(workers[0], { high: true, exr: true });
    const input = submission(row);
    input.settings.high = true;
    await queue.submit(user, input);
    const job = await queue.claim(workers[0]);
    const spec = await worker.prepare(dir, job, await queue.checkLease(job), new AbortController().signal);
    assert.ok(spec.items.some(n => n.high) && spec.items.some(n => n.locations.length === 2));
    assert.ok(spec.items.length >= 3);
    spec.still.resolution = '320x180';
    spec.still.samples = 1;
    assert.equal(job.settings.still.resolution, '1920x1080');
    await fs.writeFile(path.join(dir, 'request.json'), JSON.stringify(spec));
    await fs.copyFile('desktop/blender-runner.py', path.join(dir, 'common.py'));
    await fs.copyFile('scripts/modeling_gpu.py', path.join(dir, 'runner.py'));
    await blender(['--python-expr', "import runpy; fn=runpy.run_path('runner.py')['render']; fn.__globals__['gpu']=lambda: 'CPU'; print(fn())"]);
    const output = await fs.readFile(path.join(dir, 'output.png'));
    assert.equal(output.readUInt32BE(16), 320);
    const stats = await sharp(output).stats();
    assert.ok(stats.channels[0].stdev > 1);
    t.diagnostic('生成测试静帧 ' + output.length + ' 字节，摘要 ' + assets.sha(output));
});

test('独立工作进程用真实 Blender 探测 GPU，无设备拒绝上线，有设备完成队列 PNG 并复核下载', {
    skip: !process.env.PIVOT_TEST_BLENDER && '未指定本机 Blender 测试程序', timeout: 300000
}, async t => {
    const { user, workers } = await setup(t);
    const controller = new AbortController(), exe = process.env.PIVOT_TEST_BLENDER;
    const row = await project(user);
    let caps;
    try { caps = await worker.execute(exe, null, controller.signal); }
    catch (error) {
        assert.equal(error.code, 'MODEL_GPU_OFFLINE');
        assert.equal((await queue.list(user, row.id)).workers, 0);
        await assert.rejects(queue.submit(user, submission(row)), { status: 503 });
        t.diagnostic('已验证无 GPU 时拒绝上线，本次未执行 GPU 出片。');
        return;
    }
    await jobs.heartbeat(workers[0], caps);
    const input = submission(row);
    await queue.submit(user, input);
    const job = await queue.claim(workers[0]);
    const timer = setInterval(() => jobs.renew(job).catch(() => controller.abort()), 3000);
    try {
        assert.ok(await worker.execute(exe, job, controller.signal));
        const output = await queue.result(user, input.id);
        assert.equal(output.digest, assets.sha(output.data));
        t.diagnostic('已在 ' + caps.gpu + ' 上渲染，摘要 ' + output.digest);
    } finally { clearInterval(timer); }
});
