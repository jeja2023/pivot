'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { randomUUID } = require('node:crypto');
const { assist } = require('../server/services/modeling-3d');
const { registerModelingRoutes } = require('../server/routes/apps/modeling-3d');
const { updateAppAvailability } = require('../server/services/app-availability');
const { queryOne, execute } = require('../server/db/client');
const { resolveBlenderTurn } = require('../server/services/chat-blender');
const { buildChatRequestState } = require('../server/services/chat-preflight');

const parameters = { shape: 'cube', dimensions: [80, 48, 20], color: [0, 0, 1],
    cutters: [-15, 15].map(x => ({ operation: 'subtract', x, diameter: 10 })),
    parts: [{ shape: 'sphere', dimensions: [5, 5, 5], location: [0, 0, 12] }] };
const input = { selected: 1, instruction: '将选中的球体改成红色金属材质', parameters };

test('三维助手限制可返回字段，拒绝无效输入和模型给出的脚本，咨询不修改场景', async () => {
    let calls = 0;
    const run = (request, response, truncated = false) => assist({ id: 1 }, request, null, {
        model: async () => ({ id: 2 }),
        call: async options => {
            calls++;
            assert.equal(options.jsonObject, true);
            assert.equal(JSON.parse(options.messages.at(-1).content).selected, 1);
            return { content: JSON.stringify(response), truncated };
        }
    });
    for (const body of [{ ...input, instruction: '' }, { ...input, instruction: '字'.repeat(2001) },
        { ...input, selected: 2 }, { ...input, parameters: { ...parameters, executable: '路径' } }]) {
        await assert.rejects(run(body, {}), { status: 400 });
    }
    assert.equal(calls, 0);
    const answer = '示例说明';
    await assert.rejects(run(input, { answer, parameters: { ...parameters, script: '禁止' } }), { status: 422 });
    await assert.rejects(run(input, { answer, parameters }, true), { status: 422 });
    assert.deepEqual(await run({ ...input, instruction: '如何渲染？' }, { answer, parameters, output: 'png' }), { answer });
    assert.deepEqual(await run(input, { answer, parameters, selected: 1, output: 'exe', path: '/tmp' }), { answer, parameters, selected: 1 });
});

test('三维应用接口复核身份、模型和开关，受控聊天拒绝伪造输出、未授权工具和过界场景', async t => {
    const { startFakeUpstream } = require('./security-chat/chat-route-harness');
    const user = await queryOne("SELECT id,username,role FROM users WHERE username='admin'");
    const upstream = await startFakeUpstream({ replyChunks: [JSON.stringify({ answer: '已调整球体', parameters, selected: 1 })] });
    const model = await queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,'三维助手',?,?,'active') RETURNING id",
        [user.id, upstream.url, 'model-' + randomUUID()]);
    const app = express();
    app.use(express.json());
    const audits = [];
    registerModelingRoutes(app, { authMiddleware(req, res, next) {
        if (!req.headers['x-test-user']) return res.sendStatus(401);
        req.user = user;
        next();
    }, logAction: (_req, action) => audits.push(action) });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ code: error.code }));
    const server = await new Promise(resolve => { const item = app.listen(0, '127.0.0.1', () => resolve(item)); });
    const prior = await queryOne("SELECT value FROM app_settings WHERE key = 'app_enabled:modeling-3d'");
    const before = process.env.ALLOW_SENSITIVE_OUTBOUND_URLS;
    process.env.ALLOW_SENSITIVE_OUTBOUND_URLS = 'true';
    t.after(async () => {
        server.closeAllConnections(); server.close();
        await upstream.close();
        if (before === undefined) delete process.env.ALLOW_SENSITIVE_OUTBOUND_URLS;
        else process.env.ALLOW_SENSITIVE_OUTBOUND_URLS = before;
        await execute('DELETE FROM models WHERE id = ?', [model.id]);
        if (prior) await updateAppAvailability(user, 'modeling-3d', prior.value === 'true');
        else await execute("DELETE FROM app_settings WHERE key = 'app_enabled:modeling-3d'");
    });
    const call = (path, body, login = true) => fetch('http://127.0.0.1:' + server.address().port + '/apps/modeling-3d/' + path,
        { headers: { 'content-type': 'application/json', ...(login ? { 'x-test-user': 'test' } : {}) },
            method: body ? 'POST' : 'GET', body: body && JSON.stringify(body) });
    const submit = (extra = {}) => resolveBlenderTurn(buildChatRequestState({ user, body: {
        blenderMode: true, content: '三维建模 · 输出 PNG', modelingScene: { parameters, selected: 1, output: 'png' }, ...extra
    } }), user, true);
    assert.equal((await call('capabilities', null, false)).status, 401);
    await updateAppAvailability(user, 'modeling-3d', false);
    assert.equal((await call('assistant', input)).status, 403);
    assert.equal((await call('scenes/missing')).status, 403);
    assert.match((await submit()).question, /已关闭/);
    await updateAppAvailability(user, 'modeling-3d', true);
    assert.equal((await call('scenes/missing')).status, 404);
    assert.equal((await call('assistant', { ...input, selected: 3 })).status, 400);
    assert.equal((await call('assistant', { ...input, modelId: 99999999 })).status, 403);
    const response = await call('assistant', { ...input, modelId: model.id });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).parameters, parameters);
    assert.ok(audits.includes('三维建模助手'));
    assert.match((await submit({ content: '三维建模 · 输出 GLB' })).question, /无效/);
    assert.match((await submit({ mcpToolAllowlist: [] })).question, /工具选择/);
    assert.match((await submit({ modelingScene: { selected: 1, parameters: { ...parameters, script: '禁止' } } })).question, /无效/);
});

test('三维建模项目接口支持永久保存、版本递增、并发冲突、跨账号隔离、迁入幂等与删除', async t => {
    const admin = await queryOne("SELECT id,username,role FROM users WHERE username='admin'");
    const otherUser = await queryOne(
        "INSERT INTO users(username,password_hash,role,status) VALUES (?,?,?,?) RETURNING id,username,role",
        ['m3d_other_' + randomUUID().slice(0, 8), 'test-hash', 'user', 'active']
    );
    const app = express();
    app.use(express.json());
    registerModelingRoutes(app, {
        authMiddleware(req, res, next) {
            const role = req.headers['x-test-user'];
            if (!role) return res.sendStatus(401);
            req.user = role === 'other' ? otherUser : admin;
            next();
        },
        logAction: () => {}
    });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message, code: error.code }));
    const server = await new Promise(resolve => { const item = app.listen(0, '127.0.0.1', () => resolve(item)); });
    const createdIds = [];
    t.after(async () => {
        server.closeAllConnections();
        server.close();
        for (const id of createdIds) await execute('DELETE FROM modeling_3d_projects WHERE id = ?', [id]);
        await execute('DELETE FROM users WHERE id = ?', [otherUser.id]);
    });
    const call = (path, { method = 'GET', body, role = 'admin' } = {}) => fetch(
        'http://127.0.0.1:' + server.address().port + '/apps/modeling-3d/' + path,
        {
            method,
            headers: { 'content-type': 'application/json', ...(role ? { 'x-test-user': role } : {}) },
            body: body ? JSON.stringify(body) : undefined
        }
    );

    await updateAppAvailability(admin, 'modeling-3d', true);
    assert.equal((await call('projects', { role: '' })).status, 401);

    const createdRes = await call('projects', { method: 'POST', body: { name: '永久保存测试', parameters } });
    assert.equal(createdRes.status, 200);
    const created = await createdRes.json();
    createdIds.push(created.id);
    assert.equal(created.revision, 1);
    assert.equal(created.versions.length, 1);

    const listRes = await call('projects');
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    const row = listData.rows.find(item => item.id === created.id);
    assert.ok(row);
    assert.equal(row.objectCount, 2);
    assert.equal(row.versionCount, 1);

    const conflictRes = await call('projects', {
        method: 'POST',
        body: { id: created.id, revision: 99, name: '冲突更新', parameters }
    });
    assert.equal(conflictRes.status, 409);

    const updatedRes = await call('projects', {
        method: 'POST',
        body: { id: created.id, revision: 1, name: '永久保存测试 v2', parameters }
    });
    assert.equal(updatedRes.status, 200);
    const updated = await updatedRes.json();
    assert.equal(updated.revision, 2);
    assert.equal(updated.versions.length, 2);

    assert.equal((await call('projects/' + created.id, { role: 'other' })).status, 404);
    assert.equal((await call('projects/' + created.id, { method: 'DELETE', role: 'other' })).status, 404);

    const legacyId = 'legacy-' + randomUUID().slice(0, 8);
    createdIds.push(legacyId);
    const importBody = { projects: [{ id: legacyId, name: '旧版迁入项目', revision: 1, versions: [{ revision: 1, updated: Date.now(), parameters }] }] };
    const import1 = await (await call('projects/import', { method: 'POST', body: importBody })).json();
    assert.equal(import1.imported, 1);
    const import2 = await (await call('projects/import', { method: 'POST', body: importBody })).json();
    assert.equal(import2.imported, 0);
    assert.equal(import2.skipped, 1);

    assert.equal((await call('projects/' + created.id, { method: 'DELETE' })).status, 200);
    assert.equal((await call('projects/' + created.id)).status, 404);
});

test('三维建模桥接在缺少 AbortSignal.any 的旧版浏览器下仍可发起并取消助手请求', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const code = fs.readFileSync(path.resolve(__dirname, '../client/chat/modeling-3d-bridge.js'), 'utf8');
    const posted = [];
    const requests = [];
    let exposed = null;
    class CompatAbortSignal {}
    const sandbox = {
        AbortController,
        AbortSignal: CompatAbortSignal,
        clearTimeout,
        setTimeout,
        API_BASE: '/api',
        apiFetch: async (url, init) => {
            requests.push({ url, signal: init.signal });
            if (url.endsWith('/assistant')) {
                const mode = JSON.parse(init.body).instruction;
                if (mode === 'wait') {
                    return new Promise((_resolve, reject) => {
                        init.signal.addEventListener('abort', () => reject(new Error('请求已取消')), { once: true });
                    });
                }
                return { ok: true, json: async () => ({ answer: 'ok' }) };
            }
            return { ok: true, json: async () => ({}) };
        },
        document: { getElementById: () => null },
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        window: {
            localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
            Pivot: {
                legacy: { showConfirm: async () => true },
                moduleApi: name => name === 'apps.modelingProjects' ? { scene: v => v } : {},
                exposeModule: (_name, api) => { exposed = api; }
            }
        }
    };
    vm.runInNewContext(code, sandbox, { filename: 'modeling-3d-bridge.js' });
    assert.ok(exposed?.bind);

    const session = new AbortController();
    const handle = exposed.bind({
        signal: session.signal,
        active: () => true,
        post: msg => posted.push(msg),
        owner: '1',
        options: {}
    });

    await handle({ action: 'assistant', parameters, instruction: 'normal', history: [], selected: 0, revision: 1 });
    assert.equal(posted.some(item => item.type === 'studio-suggestion' && item.revision === 1), true);
    assert.equal(requests[0].signal instanceof AbortSignal, true);
    assert.equal(requests[0].signal.aborted, false);

    const pendingStop = handle({ action: 'assistant', parameters, instruction: 'wait', history: [], selected: 0, revision: 2 });
    await handle({ action: 'stop-ai' });
    await pendingStop;
    assert.equal(requests[1].signal.aborted, true);
    assert.equal(posted.some(item => item.type === 'studio-error' && item.message === '已停止生成，原场景已保留。'), true);

    const pendingSession = handle({ action: 'assistant', parameters, instruction: 'wait', history: [], selected: 0, revision: 3 });
    session.abort();
    await pendingSession;
    assert.equal(requests[2].signal.aborted, true);
});
