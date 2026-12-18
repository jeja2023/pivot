'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash, generateKeyPairSync, sign } = require('node:crypto');
const express = require('express');
const Papa = require('papaparse');
const JSZip = require('jszip');
const { execute, queryOne, query, transaction } = require('../server/db/client');
const { runWithRequestContext } = require('../server/services/request-context');
const { normalizePage, normalizeLimit } = require('../server/http');
const { criticalWriteResponse } = require('../server/services/critical-write-response');
const { auditRequests, logAction } = require('../server/services/operation-audit');
const { createAdminUsersRouter } = require('../server/routes/admin-users');
const { createSettingsRouter } = require('../server/routes/settings');
const { createModelsRouter } = require('../server/routes/models');
const { createAgentDeliveryRouter } = require('../server/routes/agent-delivery');
const { createSessionsRouter } = require('../server/routes/sessions');
const { flushAllWrites, enqueueMcpCallLog } = require('../server/services/db-write-queue');
const { SUPER_ADMIN_USERNAME } = require('../server/permissions');
const { recordApiCallLog } = require('../server/routes/openai/helpers');
const center = require('../server/services/audit-center');
const jobs = require('../server/repositories/audit-exports');
const records = require('../server/repositories/audit-records');

async function fixture(t, configure) {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,username,role", [randomUUID()]);
    const admin = await queryOne("SELECT id,username,role FROM users WHERE username=?", [SUPER_ADMIN_USERNAME]);
    const manager = { ...user, role: 'admin' };
    let actor = user;
    const app = express();
    const pass = (_req, _res, next) => next();
    const deps = {
        authMiddleware(req, _res, next) { req.user = actor; next(); },
        adminMiddleware(req, res, next) { if (req.user.role === 'admin') return next(); res.sendStatus(403); },
        upload: { single: () => pass }, normalizePage, normalizeLimit, logAction
    };
    app.use(express.json(), (req, res, next) => {
        req.id = randomUUID();
        res.setHeader('X-Request-Id',req.id);
        runWithRequestContext({ requestId: req.id, userId: actor.id }, next);
    }, criticalWriteResponse, auditRequests);
    configure?.(app);
    app.use('/api', createSessionsRouter(deps), createAdminUsersRouter(deps), createSettingsRouter(deps), createAgentDeliveryRouter(deps), createModelsRouter(deps));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0,'127.0.0.1',() => resolve(listener));
    });
    t.after(async () => {
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        await flushAllWrites();
        await execute('DELETE FROM audit_logs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM model_usage_events WHERE user_id=?',[user.id]);
        await execute('DELETE FROM api_call_logs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM mcp_call_logs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM messages WHERE user_id=?',[user.id]);
        await execute('DELETE FROM sessions WHERE user_id=?',[user.id]);
        await execute('DELETE FROM agent_runs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM models WHERE user_id=?',[user.id]);
        await execute('DELETE FROM users WHERE id=?',[user.id]);
    });
    return { user, manager, admin, as(value) { actor = value; },
        async call(route, method='GET', body, expected=200, headers={}) {
            const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + route,
                {method,headers:{'content-type':'application/json',...headers},body: JSON.stringify(body)});
            const buffer = Buffer.from(await response.arrayBuffer());
            assert.equal(response.status, expected, '接口 ' + route + ' 返回 ' + response.status);
            await flushAllWrites();
            return { buffer, json: () => JSON.parse(buffer), request: response.headers.get('x-request-id') };
        }
    };
}

test('系统设置访问只接受有权打开的菜单，按服务端名称记录且可筛选、导出', async t => {
    const { user, manager, admin, as, call } = await fixture(t);
    const route = 'admin/settings/visits';
    await call(route, 'POST', { tab: 'users' }, 403);
    as(manager);
    await call(route, 'POST', { tab: 'tool-policy' }, 403);
    for (const tab of [undefined, ['users'], 'constructor', '未登记菜单', 'a'.repeat(200)]) {
        await call(route, 'POST', { tab }, 400);
    }
    const visit = await call(route, 'POST', { tab: 'users', details: '不应入库', result: 'failed' });
    const filters = new URLSearchParams({ username: user.username, module: 'settings', code: 'settings.visit' });
    const list = (await call('admin/logs?' + filters)).json();
    assert.equal(list.total, 1);
    const [row] = list.data;
    assert.equal(row.action, '访问系统设置');
    assert.equal(row.category, 'access');
    assert.equal((await call('admin/logs?view=focus&' + filters)).json().total, 0);
    assert.equal(row.details, '用户管理');
    assert.equal(row.audit_meta.objectId, 'users');
    assert.equal(row.audit_meta.requestId, visit.request);
    assert.equal(row.audit_meta.result, 'success');
    assert.equal(row.audit_meta.source, 'web');
    const all = await records.listAuditRecords(admin, { username: user.username });
    assert.equal(all.data.filter(r => r.audit_meta.result === 'denied').length, 2);
    assert.doesNotMatch(JSON.stringify(all.data), /不应入库|未登记菜单/);
    as(admin);
    const csv = (await call('admin/logs/export?' + filters)).buffer.toString('utf8');
    assert.match(csv, /访问系统设置.*用户管理/);
});

test('旧附件链接日志只展示归属，筛选和导出不把上传者算作查阅人，原记录保留', async t => {
    const { user, admin, as, call } = await fixture(t);
    as(admin);
    const requestId = randomUUID();
    const meta = { requestId, actorType: 'link', objectType: 'attachments', unit: '上传者部门' };
    await execute(`INSERT INTO audit_logs(user_id,action,details,timestamp,audit_meta)
        VALUES (?,'读取附件','通过受控链接读取','2004-03-03 10:00:00+08',?::jsonb)`, [user.id, JSON.stringify(meta)]);
    const filters = '?requestId=' + requestId;
    const [row] = (await call('admin/logs' + filters)).json().data;
    assert.equal(row.user_id, null);
    assert.equal(row.username, null);
    assert.equal(row.audit_meta.unit, undefined);
    assert.equal(row.audit_meta.actorType, 'link');
    assert.match(row.details, new RegExp('附件所属用户 ID ' + user.id + '，查阅账号未知'));
    assert.equal((await call('admin/logs' + filters + '&username=' + user.username)).json().total, 0);
    assert.equal((await call('admin/logs' + filters + '&dataset=all&details=查阅账号未知')).json().total, 1);
    const csv = (await call('admin/logs/export' + filters)).buffer.toString('utf8');
    const [entry] = Papa.parse(csv, { header: true, skipEmptyLines: true }).data;
    assert.equal(entry['用户'], '受控链接');
    assert.equal(entry['部门'], '');
    const file = await call('admin/compliance/export?start=2004-03-03&end=2004-03-03');
    const zip = await JSZip.loadAsync(file.buffer);
    const logs = Papa.parse(await zip.file('audit_logs.csv').async('string'), { header: true, skipEmptyLines: true });
    const exported = logs.data.find(item => item['Request ID'] === requestId);
    assert.equal(exported.User, '');
    assert.equal(exported.Unit, '');
    assert.equal(exported.Details, row.details);
    const original = await queryOne("SELECT user_id,audit_meta FROM audit_logs WHERE audit_meta->>'requestId'=?", [requestId]);
    assert.deepEqual(original, { user_id: user.id, audit_meta: meta });
});

test('审计视图对重复记录逐条分页，翻页和导出共用查询边界', async t => {
    const { user, manager, admin, as, call } = await fixture(t);
    const visitId = randomUUID().replaceAll('-', '');
    const add = (code, meta = {}) => records.insertAudit({ execute }, {
        userId: user.id, action: '审计视图验证', details: code, ipAddress: '192.0.2.1',
        timestamp: '2026-12-16T00:00:20+08:00',
        auditMeta: { code, source: 'web', result: 'success', requestId: randomUUID(), ...meta }
    });
    const poll = () => add('GET /api/announcements/active', { result: 'denied', reason: 'AUTH_MISSING', httpStatus: 401 });
    for (let i = 0; i < 30; i++) await poll();
    await add('GET /api/health', { result: 'failed', reason: 'HEALTH_DB_TIMEOUT' });
    for (let i = 0; i < 2; i++) {
        await add('settings.visit', { objectId: 'logs' });
        await add('audit.read', { visitId });
        await add('POST /api/auth/login', { result: 'denied' });
        await add('settings.change');
    }
    await add('settings.load_failed', { result: 'failed' });
    const base = { username: user.username, action: '审计视图验证', limit: '15' };
    const params = { ...base, view: 'background' };
    const route = options => 'admin/logs?' + new URLSearchParams(options);
    await call(route(params), 'GET', undefined, 403);
    as(manager);
    const first = (await call(route(params))).json();
    assert.equal(first.data[0].category, 'runtime');
    assert.equal(first.total, 31);
    const snapshot = { ...params, boundary: first.boundary };
    await poll();
    const second = (await call(route({ ...snapshot, page: '2' }))).json();
    const last = (await call(route({ ...snapshot, page: '3' }))).json();
    assert.deepEqual([first, second, last].map(page => page.data.length), [15, 15, 1]);
    const rows = [...first.data, ...second.data, ...last.data];
    assert.equal(new Set(rows.map(item => item.audit_meta.requestId)).size, 31);
    assert.ok(rows.every((item, i) => !item.group && (!i || rows[i - 1].id > item.id)));
    const focus = (await call(route({ ...base, view: 'focus' }))).json();
    assert.deepEqual([focus.total, focus.data.length], [5, 5]);
    const all = (await call(route({ ...base, view: 'all', limit: '50' }))).json();
    assert.deepEqual([all.total, all.data.length], [41, 41]);
    await call(route({ ...base, view: 'invalid' }), 'GET', undefined, 400);
    await call(route({ ...snapshot, dataset: 'all' }), 'GET', undefined, 403);
    as(admin);
    const cross = (await call(route({ ...snapshot, dataset: 'all' }))).json();
    assert.equal(cross.total, first.total);
    const csv = (await call('admin/logs/export?' + new URLSearchParams(snapshot))).buffer.toString('utf8');
    const exported = Papa.parse(csv, { header: true, skipEmptyLines: true }).data;
    assert.deepEqual(exported.map(item => item['请求编号']), rows.map(item => item.audit_meta.requestId));
});

test('审计视图区分日常访问、业务和后台任务，异常可追踪，导出遵循同一范围', async t => {
    const { user, admin, as, call } = await fixture(t);
    as(admin);
    const job = { source: 'worker', actorType: 'system', objectType: 'schedules' };
    const examples = [
        ['旧设置访问', '访问系统设置', null],
        ['旧操作码', '访问系统设置', { code: 'POST /api/admin/settings/visits', result: 'success' }],
        ['应用入口', '访问应用', { code: 'app.visit', result: 'success' }],
        ['查阅接口', '查阅接口调用记录', { code: 'audit.api.read', result: 'success' }],
        ['查阅日志', '查阅审计日志', { code: 'audit.read', result: 'success' }],
        ['拒绝访问', '访问系统设置', { code: 'settings.visit', result: 'denied', httpStatus: 403 }],
        ['设置失败', '设置数据加载失败', { code: 'settings.load_failed', result: 'failed' }],
        ['查阅失败', '查阅审计日志', { code: 'audit.read', result: 'failed', httpStatus: 500 }],
        ['改配置', '修改系统运行配置', { code: 'UPDATE_RUNTIME_SETTINGS', result: 'success' }],
        ['导出', '导出审计日志', { code: 'GET /api/admin/logs/export', result: 'success' }],
        ['敏感读取', '查看模型密钥', { code: 'POST /api/models/:id/key', result: 'success' }],
        ['变更授权', '变更本机工具授权', { code: 'device.grants.changed', result: 'success' }],
        ['自动调度', '调度计划', { ...job, code: 'schedule.dispatch', result: 'accepted' }],
        ['调度失败', '计划调度失败', { ...job, code: 'schedule.failed', result: 'failed' }],
        ['轮询拒绝', '读取业务请求', { code: 'GET /api/announcements/active', result: 'denied' }],
        ['健康检查', '读取业务请求', { code: 'GET /api/health', result: 'failed' }],
        ['旧记录', '旧操作', null]
    ];
    for (const [details, action, meta] of examples) {
        await execute('INSERT INTO audit_logs(user_id,action,details,timestamp,audit_meta) VALUES (?,?,?,now(),?::jsonb)',
            [user.id, action, details, meta && JSON.stringify(meta)]);
    }
    const verify = async (view, category, expected) => {
        const params = new URLSearchParams({ username: user.username, view, category, limit: '50' });
        const list = (await call('admin/logs?' + params)).json();
        assert.deepEqual(list.data.map(row => row.details).sort(), expected.slice().sort());
        assert.equal(list.total, expected.length);
        params.set('boundary', list.boundary);
        const csv = (await call('admin/logs/export?' + params)).buffer.toString('utf8');
        const exported = Papa.parse(csv, { header: true, skipEmptyLines: true }).data;
        assert.deepEqual(exported.map(row => row['详情']), list.data.map(row => row.details));
    };
    await verify('focus', '', ['拒绝访问', '设置失败', '查阅失败', '改配置', '导出', '敏感读取', '变更授权', '调度失败']);
    await verify('background', '', ['自动调度', '调度失败', '轮询拒绝', '健康检查']);
    await verify('all', '', examples.map(([name]) => name));
    await verify('all', 'access', ['旧设置访问', '旧操作码', '应用入口', '查阅接口', '查阅日志']);
    await verify('focus', 'task', ['调度失败']);
    await verify('background', 'task', ['自动调度', '调度失败']);
});

test('设置变更和审计共同回滚，缓存只发布已提交值，访问和异常可关联', async t => {
    const { admin, as, call } = await fixture(t);
    const settings = require('../server/services/app-settings');
    const visitId = randomUUID().replaceAll('-', '');
    const headers = { 'x-pivot-settings-visit': visitId };
    const keys = ['allow_public_registration','rag_rerank_enabled','rag_rerank_api_key','max_concurrent_ai_requests','max_ai_queue_size'];
    const previous = await query('SELECT * FROM app_settings WHERE key=ANY(?::text[])', [keys]);
    t.after(async () => {
        await execute('DELETE FROM app_settings WHERE key=ANY(?::text[])', [keys]);
        for (const row of previous) await settings.setAppSettingAsync(row.key, row.value, { updatedBy: row.updated_by, updatedAt: row.updated_at });
        await settings.refreshAppSettingsCache();
        await execute("DELETE FROM audit_logs WHERE audit_meta->>'visitId'=?", [visitId]);
    });
    as(admin);
    await call('admin/users/registration','PUT',{allowPublicRegistration:'false'},400);
    for (const key of keys) await settings.setAppSettingAsync(key, key.startsWith('max_') ? '10' : 'false');
    await call('admin/settings/visits','POST',{tab:'global-params'},200,headers);
    await call('admin/settings/load-failures','POST',{tab:'global-params'},200,headers);
    const failure = t.mock.method(records, 'insertAudit', async () => { throw new Error('模拟审计写入失败'); });
    await call('admin/users/registration','PUT',{allowPublicRegistration:true},500,headers);
    await call('admin/settings/runtime','PUT',{max_concurrent_ai_requests:3,max_ai_queue_size:21},500,headers);
    failure.mock.restore();
    await call('admin/settings','PUT',{rag_rerank_enabled:true,default_model_id:2147483647},400,headers);
    for (const key of keys) {
        const expected = key.startsWith('max_') ? '10' : 'false';
        assert.equal(settings.getAppSettingValue(key),expected);
        assert.equal((await queryOne('SELECT value FROM app_settings WHERE key=?',[key])).value,expected);
    }
    await call('admin/users/registration','PUT',{allowPublicRegistration:true},200,headers);
    assert.equal(settings.getAppSettingValue('allow_public_registration'),'true');
    await call('admin/settings','PUT',{rag_rerank_enabled:true,rag_rerank_api_key:'合成新配置内容'},200,headers);
    const linked = await records.listAuditRecords(admin,{visitId});
    assert.equal(linked.total,7);
    assert.equal(linked.data.find(row=>row.audit_meta.code==='settings.load_failed').audit_meta.result,'failed');
    const update = linked.data.find(row=>row.action==='修改系统设置' && row.audit_meta.result==='success');
    assert.ok(update.audit_meta.changes.some(item=>item.label==='重排序' && item.before==='否' && item.after==='是'));
    assert.ok(update.audit_meta.changes.some(item=>item.label==='重排序服务密钥' && item.after==='已更新'));
    assert.doesNotMatch(JSON.stringify(linked),/合成新配置内容/);
    const exported = (await call('admin/logs/export?visitId=' + visitId)).buffer.toString();
    assert.match(exported,/重排序服务密钥/);
    assert.doesNotMatch(exported,/合成新配置内容/);
});

test('新增用户和模型可按类型追踪，模型修改只输出脱敏对比', async t => {
    const { admin, user, manager, as, call } = await fixture(t);
    as(manager);
    const username = 'audit_' + randomUUID().slice(0,8);
    const added = (await call('admin/users','POST',{ username, password:'Example-Aa1!' })).json().user;
    t.after(async () => execute('DELETE FROM users WHERE id=?',[added.id]));
    const found = await records.listAuditRecords(admin,{ username:user.username,objectType:'users',objectId:String(added.id) });
    assert.equal(found.data[0].action,'创建用户');
    as(admin);
    const roleChange = await call('admin/users/' + added.id, 'PUT', { nickname:'回归用户',unit:'测试部门',role:'admin',status:'active' });
    const [update] = (await records.listAuditRecords(admin, { requestId:roleChange.request })).data;
    assert.deepEqual(update.audit_meta.changes, [{ label:'角色', before:'普通用户', after:'管理员' }]);
    const viewed = await call('admin/users/' + added.id + '/messages');
    const [read] = (await records.listAuditRecords(admin,{ requestId:viewed.request })).data;
    assert.equal(read.action, '查阅用户会话记录');
    assert.equal(read.audit_meta.feature, '用户管理');
    as(manager);
    const body = { name: username, url:'https://example.com/v1', model_name:'sample', api_key:'audit-sample-key' };
    await call('models','POST',body);
    const model = await queryOne('SELECT id FROM models WHERE user_id=? AND name=?',[user.id,username]);
    await call('models/'+model.id,'PUT',{...body,api_key:'audit-updated-key',max_concurrent:3});
    const logs = await records.listAuditRecords(admin,{username:user.username, objectType:'models', objectId:String(model.id)});
    assert.deepEqual(logs.data.map(row=>row.action),['修改模型','添加模型']);
    assert.ok(logs.data[0].audit_meta.changes.some(item=>item.label==='并发上限' && item.after==='3'));
    assert.doesNotMatch(JSON.stringify(logs),/audit-sample-key|audit-updated-key|example\.com/);
});

test('匿名登录状态检查不产生拒绝，直接提交缺少凭证的续期请求仍保留拒绝审计', async t => {
    const { admin, call } = await fixture(t, app => {
        const pass = (_req, _res, next) => next();
        app.use('/api', require('../server/routes/auth').createAuthRouter({
            authMiddleware: pass, loginLimiter: pass, isPublicRegistrationEnabled: () => false, logAction
        }));
    });
    const check = await call('auth/me');
    assert.equal(check.json().hasRefreshToken, false);
    assert.equal((await records.listAuditRecords(admin, { requestId: check.request })).total, 0);
    const denied = await call('auth/refresh', 'POST', {}, 401);
    const list = await records.listAuditRecords(admin, { requestId: denied.request, category: 'security', result: 'denied' });
    assert.equal(list.total, 1);
    assert.equal(list.data[0].audit_meta.reason, 'REFRESH_TOKEN_MISSING');
});

test('后台拒绝保留安全路由模板，分类查询与原始导出共用边界', async t => {
    const { user, admin, manager, as, call } = await fixture(t, app => {
        app.use('/api', require('../server/auth').csrfMiddleware);
        app.get('/api/health', async (req, res) => {
            const snapshot = await require('../server/services/system-health').getPublicSystemHealthSnapshot({
                audit: req.operationAudit, databaseProbe: async () => ({ status: 'error', reason: 'HEALTH_DB_TIMEOUT' }),
                memoryProbe: () => ({ status: 'ok' })
            });
            res.status(503).json(snapshot);
        });
    });
    const redacted = '不应入库';
    const known = await call('agents/local-devices/challenge?sample=private-query', 'POST', { value: redacted }, 403);
    const attest = await call('agents/local-devices/private-device/attest', 'POST', {}, 403);
    const unknown = await call('unlisted/private-path', 'POST', {}, 403);
    await call('health', 'GET', undefined, 503);
    as(manager);
    const filters = new URLSearchParams({ category: 'background', username: user.username, result: 'denied' });
    const list = (await call('admin/logs?' + filters)).json();
    assert.equal(list.total, 2);
    assert.ok(list.data.every(row => row.category === 'background' && row.audit_meta.reason === 'CSRF_INVALID'));
    assert.deepEqual(list.data.map(row => row.details).sort(), ['/api/agents/local-devices/:deviceId/attest', '/api/agents/local-devices/challenge']);
    const security = await records.listAuditRecords(manager, { category: 'security', requestId: unknown.request });
    assert.equal(security.data[0].details, '/api');
    assert.doesNotMatch(JSON.stringify([list, security]), /private-query|private-device|private-path|不应入库/);
    const runtime = await records.listAuditRecords(manager, { category: 'runtime', username: user.username });
    assert.equal(runtime.data[0].audit_meta.reason, 'HEALTH_DB_TIMEOUT');
    assert.equal(runtime.data[0].audit_meta.result, 'failed');
    await call('admin/logs?category=invalid', 'GET', undefined, 400);
    await call('admin/logs/export?' + filters, 'GET', undefined, 403);
    filters.set('boundary', list.boundary);
    await call('agents/local-devices/challenge', 'POST', {}, 403);
    as(admin);
    const csv = (await call('admin/logs/export?' + filters)).buffer.toString('utf8');
    const parsed = Papa.parse(csv, { header: true, skipEmptyLines: true });
    assert.deepEqual(parsed.data.map(row => row['请求编号']).sort(), [known.request, attest.request].sort());
});

test('独立助手只省略成功保活、已确认的空轮询，实际操作及异常仍可追踪', async t => {
    const { admin, user, call } = await fixture(t, app => {
        app.post('/api/mcp/helper/touch', (req, res) => {
            if (req.body.save) logAction(req, '显式保留记录', '测试');
            res.status(req.body.status).json({ success: true });
        });
        app.post('/api/mcp/helper/channel', (req, res) => {
            if (req.body.testCase === 'idle') req.operationAudit.idlePoll = true;
            if (req.body.testCase === 'changed') req.operationAudit.grantsChanged = true;
            res.status(req.body.status).json({ success: req.body.success !== false });
        });
        app.get('/api/apps/presentations/:id/sync-state', (_req, res) => res.json({ version: 1 }));
    });
    const touch = 'mcp/helper/touch', channel = 'mcp/helper/channel';
    const absent = [
        await call(touch, 'POST', { status: 200 }),
        await call(channel, 'POST', { testCase: 'idle', status: 200 }),
        await call('apps/presentations/example/sync-state')
    ];
    const kept = [
        await call(touch, 'POST', { status: 200, save: true }),
        await call(touch, 'POST', { status: 403 }, 403),
        await call(channel, 'POST', { testCase: 'idle', status: 503 }, 503),
        await call(channel, 'POST', { testCase: 'idle', status: 200, success: false }),
        await call(channel, 'POST', { status: 200, idlePoll: true }),
        await call(channel, 'POST', { testCase: 'changed', status: 200 })
    ];
    const list = await records.listAuditRecords(admin, { username: user.username });
    const byRequest = new Map(list.data.map(row => [row.audit_meta.requestId, row]));
    assert.ok(absent.every(item => !byRequest.has(item.request)));
    assert.deepEqual(kept.map(item => byRequest.get(item.request)?.audit_meta.result),
        ['success', 'denied', 'failed', 'failed', 'success', 'success']);
    assert.equal(byRequest.get(kept[1].request).category, 'background');
    assert.equal(byRequest.get(kept[5].request).category, 'security');
    assert.equal(byRequest.get(kept[5].request).action, '变更本机工具授权');
});

test('设备心跳成功不生成业务操作，注册、拒绝和失败仍有审计', async t => {
    const { admin, user, call } = await fixture(t);
    const deviceId = randomUUID();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const devices = 'agents/local-devices';
    const attest = devices + '/' + deviceId + '/attest';
    async function proof(purpose) {
        const { nonce } = (await call(devices + '/challenge', 'POST', { deviceId, purpose }, 201)).json();
        const signature = sign(null, Buffer.from([purpose, nonce, deviceId].join(':')), privateKey).toString('base64');
        return { nonce, signature };
    }
    await call(devices, 'POST', { deviceId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }), ...await proof('register') }, 201);
    const heartbeat = await call(attest, 'POST', await proof('attest'));
    assert.ok(heartbeat.json().device.last_attested_at);
    const denied = await call(attest, 'POST', { ...await proof('attest'), signature: '' }, 403);
    const failed = await call(attest, 'POST', {}, 400);
    const list = await records.listAuditRecords(admin, { username: user.username });
    assert.ok(list.data.some(row => row.action === '注册本机交付设备'));
    const results = new Map(list.data.map(row => [row.audit_meta.requestId, row.audit_meta.result]));
    assert.equal(results.has(heartbeat.request), false);
    assert.equal(results.get(denied.request), 'denied');
    assert.equal(results.get(failed.request), 'failed');
});

test('实际会话、拒绝、日志查阅与跨来源筛选，旧数据不伪造成功', async t => {
    const { user,manager,admin,as,call } = await fixture(t);
    const id = (await call('sessions','POST',{ title: '合成会话标题' })).json().id;
    await call('sessions/' + id + '/pin','PUT',{ isPinned: true });
    const prompt = await call('sessions/' + id + '/system-prompt','PUT',{ systemPrompt:'敏感原文样本' });
    await call('sessions/' + id + '/export');
    await call('sessions/' + id + '/print');
    await call('sessions/not-existing/system-prompt','PUT',{systemPrompt:'另一个样本'},404);
    await call('admin/logs','GET',undefined,403);
    as(manager);
    await call('admin/logs?dataset=all','GET',undefined,403);
    await call('admin/logs/export','GET',undefined,403);
    await call('admin/compliance/jobs','POST',{},403);
    const found = (await call('admin/logs?objectId=' + id)).json();
    assert.equal(found.total,4);
    assert.equal(found.health, undefined);
    assert.ok(found.data.every(row => row.audit_meta.result==='success'));
    assert.doesNotMatch(JSON.stringify(found), /敏感原文样本|合成会话标题/);
    as(admin);
    const byRequest = (await call('admin/logs?dataset=all&requestId=' + prompt.request)).json();
    assert.equal(byRequest.total,1);
    assert.equal(byRequest.data[0].audit_meta.code,'chat.prompt.update');
    assert.equal(byRequest.data[0].audit_meta.objectId,id);
    const failed = (await call('admin/logs?result=failed&objectId=not-existing')).json();
    assert.equal(failed.data[0].audit_meta.reason,'HTTP_404');
    const denied = (await call('admin/logs?result=denied&username=' + user.username)).json();
    assert.equal(denied.total,4);
    const fixed = (await call('admin/logs?limit=2')).json();
    const next = (await call('admin/logs?limit=2&page=2&boundary=' + fixed.boundary)).json();
    assert.equal(fixed.total,next.total);
    assert.ok(next.data.every(row => !fixed.data.some(a=>a.id===row.id)));
    assert.ok(fixed.health.queues.length >= 4);
    await call('admin/logs?dataset=unknown','GET',undefined,400);
    await call('admin/logs?start=2026-02-30','GET',undefined,400);
    await execute("INSERT INTO audit_logs(user_id,action) VALUES (?,'历史日志')",[user.id]);
    const old = await records.listAuditRecords(admin,{ username:user.username, result:'unknown' });
    assert.ok(old.data.some(row=>row.action==='历史日志' && !row.audit_meta));
});

test('应用读取按执行的业务记录，建模草稿不受心跳过滤，后台详情轮询不刷屏', async t => {
    const { user,admin } = await fixture(t);
    const app = express();
    app.use((req,_res,next) => { req.user=user; next(); },criticalWriteResponse,auditRequests);
    const done = (_req,res) => res.json({ success:true });
    const regulations = express.Router();
    regulations.get('/documents/search',done);
    regulations.get('/search/hybrid',done);
    app.use('/api/apps/regulations', regulations);
    app.put('/api/apps/data-analysis/models/:modelId/draft',done);
    app.get('/api/apps/mindmaps/:id',done);
    app.get('/api/apps/official-writing/documents/:clientId',done);
    app.get('/api/apps/presentations/:id',done);
    app.get('/api/apps/data-analysis/datasets/:id',done);
    for (const id of ['ocr','pdf-tools','transcription']) app.get('/api/apps/'+id+'/jobs/:id',done);
    const server = app.listen(0,'127.0.0.1');
    await require('node:events').once(server,'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const visit = async (path, options) => {
        const response = await fetch('http://127.0.0.1:'+server.address().port+'/api/apps/'+path, options);
        assert.equal(response.status,200);
        await response.json();
    };
    await visit('data-analysis/models/m1/draft',{method:'PUT'});
    for (const path of ['regulations/documents/search?q=private-query','regulations/search/hybrid?q=private-query',
        'mindmaps/51','official-writing/documents/d1','presentations/52','data-analysis/datasets/53']) await visit(path);
    for (const appId of ['ocr','pdf-tools','transcription']) {
        const path = appId+'/jobs/71';
        await visit(path);
        await visit(path, { headers:{ 'X-Pivot-App-View':'detail' } });
    }
    await flushAllWrites();
    const list = await records.listAuditRecords(admin,{ username:user.username });
    assert.equal(list.total,10);
    assert.doesNotMatch(JSON.stringify(list), /private-query|业务请求/);
    assert.equal(list.data.find(row=>row.audit_meta.objectId==='m1').action,'保存数据模型草稿');
    assert.equal(list.data.filter(row=>row.audit_meta.objectId==='71').length,3);
});

test('升级不推测空时间和 IP，历史任务使用来源时间，真实新变化仍进入当日', async t => {
    const { user, admin } = await fixture(t);
    const id = randomUUID();
    await execute("INSERT INTO audit_logs(user_id,action,timestamp) VALUES (?,'知识库旧记录',NULL)",[user.id]);
    const [legacy] = require('../server/db/migrations/audit-logs-timestamp-repair');
    await legacy.upPg({query:async () => assert.fail('不能通过相邻行或迁移时间回填历史记录')});
    const old = await queryOne("SELECT timestamp,ip_address FROM audit_logs WHERE user_id=? AND action='知识库旧记录'",[user.id]);
    assert.equal(old.timestamp,null);
    assert.equal(old.ip_address,null);
    try {
        await execute(`INSERT INTO agent_runs(id,user_id,goal,status,created_at)
            VALUES (?,?,'时间核验','queued','2002-05-01 23:59:59+08')`,[id,user.id]);
        await execute("UPDATE agent_runs SET status='completed',completed_at='2002-05-02 00:00:01+08' WHERE id=?",[id]);
        const day = async date => (await records.listAuditRecords(admin,{runId:id,start:date,end:date})).data;
        assert.deepEqual((await day('2002-05-01')).map(row=>row.timestamp),['2002-05-01 23:59:59']);
        assert.deepEqual((await day('2002-05-02')).map(row=>row.timestamp),['2002-05-02 00:00:01']);
        await execute("UPDATE agent_runs SET status='queued' WHERE id=?",[id]);
        const recent = await queryOne("SELECT COUNT(*) AS n FROM audit_logs WHERE audit_meta->>'runId'=? AND timestamp>now()-interval '1 minute'",[id]);
        assert.equal(recent.n,1);
    } finally {
        await execute('DELETE FROM agent_runs WHERE id=?',[id]);
        await execute("DELETE FROM audit_logs WHERE audit_meta->>'runId'=?",[id]);
    }
});

test('任务终态和操作记录与业务事务一致，回滚不留成功事件', async t => {
    const { user,admin } = await fixture(t);
    const id = randomUUID();
    t.after(async () => execute('DELETE FROM audit_logs WHERE audit_meta->>\'runId\'=?',[id]));
    await execute("INSERT INTO agent_runs(id,user_id,goal,status) VALUES (?,?,'回归样本','queued')",[id,user.id]);
    try {
        await assert.rejects(transaction(async trx => {
            await trx.execute("UPDATE agent_runs SET status='completed' WHERE id=?",[id]);
            throw new Error('模拟回滚');
        }), /模拟回滚/);
        await execute("UPDATE agent_runs SET status='awaiting_approval' WHERE id=?",[id]);
        await execute("UPDATE agent_runs SET status='waiting_approval' WHERE id=?",[id]);
        await execute("UPDATE agent_runs SET status='partial' WHERE id=?",[id]);
        await execute("UPDATE agent_runs SET status='partial' WHERE id=?",[id]);
        const data = await records.listAuditRecords(admin,{ runId:id, dataset:'all' });
        assert.deepEqual(data.data.map(row=>row.audit_meta.result),['partial','pending','pending','accepted']);
        assert.ok(data.data.every(row => row.category === 'task'));
        const focus = await records.listAuditRecords(admin, { runId: id, view: 'focus' });
        assert.deepEqual(focus.data.map(row => row.audit_meta.result), ['partial']);
        assert.ok(data.data.every(row=>row.username===user.username && row.audit_meta.operationId===id));
    } finally { await execute('DELETE FROM agent_runs WHERE id=?',[id]); }
});

test('分析作业区分取消和等待重试，合规包与列表共用后台事件发起人', async t => {
    const { user, admin, call, as } = await fixture(t);
    const runId = randomUUID();
    await execute("UPDATE users SET unit='业务一部' WHERE id=?", [user.id]);
    await execute(`INSERT INTO analysis_audit_events(id,run_id,action,outcome)
        VALUES (?,?,'job_failed','retry_wait'),(?,?,'job_failed','cancelled')`,[randomUUID(),runId,randomUUID(),runId]);
    await execute(`INSERT INTO audit_logs(action,details,timestamp,audit_meta) VALUES
        ('后台测试','合规包归属','2004-03-02 17:00:00+08',?::jsonb)`,
        [JSON.stringify({initiatorId:user.id,runId,actorType:'system',source:'worker'})]);
    t.after(async () => {
        await execute("DELETE FROM audit_logs WHERE audit_meta->>'runId'=?",[runId]);
        await execute('DELETE FROM analysis_audit_events WHERE run_id=?',[runId]);
    });
    as(admin);
    const events = await records.listAuditRecords(admin,{ dataset:'analysis',runId });
    assert.deepEqual(events.data.map(item => item.audit_meta.result).sort(),['cancelled','pending']);
    const [row] = (await records.listAuditRecords(admin,{runId})).data;
    const file = await call('admin/compliance/export?start=2004-03-02&end=2004-03-02');
    const zip = await JSZip.loadAsync(file.buffer);
    const csv = Papa.parse(await zip.file('audit_logs.csv').async('string'), { header:true,skipEmptyLines:true });
    const exported = csv.data.find(item => item['Run ID'] === runId);
    assert.equal(exported.User,user.username);
    assert.equal(exported.Unit,'业务一部');
    assert.equal(exported.User,row.username);
    assert.equal(exported.Unit,row.unit);
    assert.equal(exported['Actor Type'],'system');
});

test('失败回复已保存时仍标记业务失败，接纳与终态按轮次关联', async t => {
    const { user,admin } = await fixture(t);
    const sid = randomUUID(), id = randomUUID();
    await execute('INSERT INTO sessions(id,user_id) VALUES (?,?)',[sid,user.id]);
    await execute('INSERT INTO chat_conversation_turns(id,user_id,session_id,request_key,input_hash) VALUES (?,?,?,?,?)',
        [id,user.id,sid,randomUUID(),'0'.repeat(64)]);
    await execute("UPDATE chat_conversation_turns SET status='completed',outcome=?::jsonb WHERE id=?",
        [JSON.stringify({ status:'error', code:'MODEL_EMPTY_RESPONSE', durationMs:3200, text:'不应出现的业务内容' }),id]);
    const result = await records.listAuditRecords(admin,{operationId:id});
    assert.equal(result.total,2);
    assert.deepEqual(result.data.map(r=>r.audit_meta.result),['failed','accepted']);
    assert.equal(result.data[0].audit_meta.reason,'MODEL_EMPTY_RESPONSE');
    assert.equal(result.data[0].audit_meta.durationMs,3200);
    assert.doesNotMatch(JSON.stringify(result),/不应出现的业务内容/);
    await records.insertAudit({ execute }, { userId: user.id, action: '发送消息', details: '发送消息到会话',
        ipAddress: '192.0.2.2', timestamp: result.data[0].timestamp,
        auditMeta: { module: 'chat', code: 'POST /api/chat', result: 'accepted', operationId: id, objectType: 'sessions', objectId: sid } });
    const turn = await records.listAuditRecords(admin, { username: user.username, view: 'focus' });
    assert.deepEqual(turn.data.map(row => row.action).sort(), ['发送消息', '对话轮次状态变更'].sort());
    const tasks = await records.listAuditRecords(admin, { operationId: id, view: 'background' });
    assert.deepEqual(tasks.data.map(row => row.audit_meta.result), ['failed', 'accepted']);
    await execute("DELETE FROM audit_logs WHERE audit_meta->>'operationId'=?",[id]);
});

test('合规任务并发领取唯一，失败无半包，重新申请可恢复', async t => {
    const { admin } = await fixture(t);
    const job = await jobs.enqueue(admin.id,{ start:'2010-01-01',end:'2010-01-01' });
    const generated = jobs.processNext(async (_trx,_filters,consume)=>{
        await consume(Buffer.from('test'));
        assert.equal(await jobs.processNext(async () => { throw new Error('不应重复接纳'); }),false);
        throw new Error('模拟导出失败');
    });
    await assert.rejects(generated,/模拟导出失败/);
    assert.equal((await jobs.getJob(admin.id,job.id)).status,'failed');
    assert.equal((await query('SELECT part FROM audit_export_parts WHERE job_id=?',[job.id])).length,0);
    const retry = await jobs.enqueue(admin.id,{ start:'2010-01-01',end:'2010-01-01' });
    await assert.rejects(jobs.enqueue(admin.id,{}),{status:409});
    await center.processExports();
    assert.equal((await jobs.getJob(admin.id,retry.id)).status,'ready');
    await execute('DELETE FROM audit_export_jobs WHERE id=ANY(?::uuid[])',[[job.id,retry.id]]);
});

test('审计文件跨五万条完整输出，合规包对齐独立计量、跨日、多行、任务归属和失效清理', {timeout:120000}, async t => {
    const { user,admin,manager,as,call } = await fixture(t);
    const sid = randomUUID();
    const model = await queryOne("INSERT INTO models(user_id,name,model_name,url) VALUES (?,'样本','sample','http://localhost') RETURNING id",[user.id]);
    await execute("INSERT INTO sessions(id,user_id,created_at) VALUES (?,?,'2004-02-29 11:00:00+08')",[sid,user.id]);
    await execute(`INSERT INTO messages(session_id,user_id,model_id,role,content,token_count,created_at,usage_recorded_separately)
        VALUES (?,?,?,'user','正文',30,'2004-02-29 10:00:00+08',true)`,[sid,user.id,model.id]);
    await execute("INSERT INTO model_usage_events(user_id,model_id,token_count,created_at) VALUES(?,?,30,'2004-02-29 10:00:00+08')",[user.id,model.id]);
    await execute(`INSERT INTO audit_logs(user_id,action,details,timestamp)
        SELECT ?,'跨批日志', CASE WHEN i=1 THEN '首行'||chr(10)||'第二行' ELSE i::text END,
        '2004-02-29 23:59:59.123456+08' FROM generate_series(1,50001) i`,[user.id]);
    const filters = { start:'2004-02-29',end:'2004-02-29' };
    as(admin);
    const suffix = '?' + new URLSearchParams(filters);
    const list = (await call('admin/logs' + suffix)).json();
    assert.equal(list.total,50001);
    const last = (await call('admin/logs' + suffix + '&view=all&limit=15&page=3334')).json();
    assert.deepEqual([last.total, last.data.length], [50001, 6]);
    const empty = (await call('admin/logs' + suffix + '&view=all&limit=15&page=3335')).json();
    assert.deepEqual([empty.total, empty.data.length], [50001, 0]);
    const csv = (await call('admin/logs/export' + suffix)).buffer;
    const rows = value => Papa.parse(value.toString(),{ header:true,skipEmptyLines:true }).data;
    assert.equal(rows(csv).length,50001);
    const job = (await call('admin/compliance/jobs','POST',filters,202)).json().job;
    await center.processExports();
    const ready = await jobs.getJob(admin.id, job.id);
    assert.equal(ready.status,'ready');
    assert.equal(await jobs.getJob(user.id,job.id),null);
    as(manager);
    await call('admin/compliance/jobs/' + job.id + '/download','GET',undefined,403);
    as(admin);
    for (const path of ['admin/compliance/export' + suffix,'admin/compliance/jobs/' + job.id + '/download']) {
        const packageFile = await JSZip.loadAsync((await call(path)).buffer,{ checkCRC32:true });
        const manifest = JSON.parse(await packageFile.file('manifest.json').async('string'));
        assert.ok(manifest.complete);
        assert.equal(manifest.datasets.find(d=>d.name==='audit_logs').written,50001);
        for (const file of manifest.files) {
            const data = await packageFile.file(file.name).async('nodebuffer');
            assert.equal(file.sha256,createHash('sha256').update(data).digest('hex'));
            assert.equal(file.rows,rows(data).length);
        }
        const details = rows(await packageFile.file('usage_details.csv').async('string'));
        assert.equal(details.length,1);
        assert.equal(details[0]['Total Tokens'],'30');
        const costs = rows(await packageFile.file('model_costs.csv').async('string'));
        assert.equal(costs.find(r=>Number(r['Model ID'])===model.id)['Total Tokens'],'30');
    }
    await execute("UPDATE audit_export_jobs SET expires_at=now()-interval '1 minute' WHERE id=?",[job.id]);
    await jobs.expire();
    assert.equal(await jobs.getJob(admin.id,job.id),null);
    assert.equal((await query('SELECT part FROM audit_export_parts WHERE job_id=?',[job.id])).length,0);

    // 服务端删除合规包：非超管拒绝、生成中返回 409、就绪后直接级联删除并写审计
    const deletable = (await call('admin/compliance/jobs','POST',filters,202)).json().job;
    await call('admin/compliance/jobs/' + deletable.id,'DELETE',undefined,409);
    await center.processExports();
    as(manager);
    await call('admin/compliance/jobs/' + deletable.id,'DELETE',undefined,403);
    as(admin);
    const removed = (await call('admin/compliance/jobs/' + deletable.id,'DELETE',undefined,200)).json();
    assert.deepEqual(removed, { deleted: true, id: deletable.id });
    assert.equal((await call('admin/compliance/jobs')).json().job, null);
    assert.equal((await query('SELECT part FROM audit_export_parts WHERE job_id=?',[deletable.id])).length,0);
    await call('admin/compliance/jobs/' + deletable.id,'DELETE',undefined,404);
});

test('诊断默认只记元数据，临时留存按密钥编号和时限限制，过期清理不影响审计',async t=>{
    const { user,admin } = await fixture(t);
    const key = await queryOne("INSERT INTO api_keys(user_id,name,key_hash,key_preview,status) VALUES (?,'测试',?,'test','active') RETURNING id",[user.id,randomUUID()]);
    const previous = [process.env.AUDIT_API_CAPTURE_KEY_ID,process.env.AUDIT_API_CAPTURE_UNTIL];
    try {
        const record = () => recordApiCallLog({user,isApiKey:true,apiKeyId:key.id},{name:'样本'},[{role:'user',content:'诊断数据',password:'隐藏内容'}],{responseText:'回复内容'});
        delete process.env.AUDIT_API_CAPTURE_UNTIL;
        record();
        process.env.AUDIT_API_CAPTURE_KEY_ID=String(key.id);
        process.env.AUDIT_API_CAPTURE_UNTIL=new Date(Date.now()+60000).toISOString();
        record();
        enqueueMcpCallLog({userId:user.id,toolName:'sample',status:'success',createdAt:'2004-02-28 10:00:00'});
        await flushAllWrites();
        const calls = await query('SELECT request_messages,response_text FROM api_call_logs WHERE user_id=? ORDER BY id',[user.id]);
        assert.equal(calls[0].request_messages,'');
        assert.equal(calls[0].response_text,'');
        assert.match(calls[1].request_messages,/诊断数据/);
        assert.doesNotMatch(calls[1].request_messages,/隐藏内容/);
        const summary = await records.listAuditRecords(admin,{dataset:'api',username:user.username});
        assert.equal(summary.total,2);
        assert.doesNotMatch(JSON.stringify(summary),/诊断数据|回复内容/);
        await execute("UPDATE api_call_logs SET created_at=now()-interval '2 days' WHERE user_id=?",[user.id]);
        await records.expireCapture();
        assert.equal((await queryOne("SELECT COUNT(*) AS count FROM api_call_logs WHERE user_id=? AND response_text<>''",[user.id])).count,0);
        await records.cleanupTools(30);
        assert.equal((await queryOne('SELECT COUNT(*) AS count FROM mcp_call_logs WHERE user_id=?',[user.id])).count,0);
    } finally {
        for (const [i,name] of ['AUDIT_API_CAPTURE_KEY_ID','AUDIT_API_CAPTURE_UNTIL'].entries()) {
            if (previous[i]===undefined) delete process.env[name]; else process.env[name]=previous[i];
        }
        await execute('DELETE FROM api_call_logs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM api_keys WHERE id=?',[key.id]);
    }
});

test('GET SSE 实时推送长连接正常断开不记中断误报，但鉴权拒绝与 POST 流式中断照常审计', async t => {
    const http = require('node:http');
    const { user, admin } = await fixture(t);
    const app = express();
    app.use((req, _res, next) => { req.id = randomUUID(); runWithRequestContext({ requestId: req.id }, next); });
    app.use(criticalWriteResponse);
    app.use(auditRequests);
    app.get('/api/events', (req, res) => {
        if (req.query.deny === '1') {
            req.user = user;
            return res.status(401).json({ error: '未登录' });
        }
        req.user = user;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.flushHeaders();
        res.write('event: connected\ndata: {}\n\n');
    });
    app.post('/api/chat', (req, res) => {
        req.user = user;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.flushHeaders();
        res.write('data: {"delta":"hi"}\n\n');
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
    const port = server.address().port;

    const abortAfterHeaders = (method, urlPath) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: urlPath }, res => {
            res.once('data', () => {
                req.destroy();
                setTimeout(resolve, 60);
            });
        });
        req.on('error', err => {
            if (err.code === 'ECONNRESET') return;
            reject(err);
        });
        req.end();
    });

    // 1. GET /api/events 正常建立 SSE 后由客户端断开 -> 不应产生中断误报
    await abortAfterHeaders('GET', '/api/events');
    // 2. GET /api/events 鉴权失败（401） -> 应照常记 denied 审计
    const denied = await fetch(`http://127.0.0.1:${port}/api/events?deny=1`);
    assert.equal(denied.status, 401);
    // 3. POST /api/chat 业务流式输出被客户端中断 -> 应照常记 interrupted 审计
    await abortAfterHeaders('POST', '/api/chat');

    await flushAllWrites();
    const list = await records.listAuditRecords(admin, { username: user.username });
    const eventsInterrupted = list.data.filter(r => r.details === '/api/events' && r.audit_meta?.result === 'interrupted');
    const eventsDenied = list.data.filter(r => r.details === '/api/events' && r.audit_meta?.result === 'denied');
    const chatInterrupted = list.data.filter(r => r.details === '/api/chat' && r.audit_meta?.result === 'interrupted');

    assert.equal(eventsInterrupted.length, 0, '正常关闭 GET /api/events 长连接不应写入中断审计日志');
    assert.equal(eventsDenied.length, 1, 'GET /api/events 返回 401 时应保留拒绝审计记录');
    assert.equal(chatInterrupted.length, 1, 'POST /api/chat 流式中断应继续写入中断审计记录');
    assert.equal(chatInterrupted[0].audit_meta?.reason, 'CLIENT_CLOSED');
});

test('可续跑对话断开连接时延迟审计：后台完成不记 499，手动停止记 USER_STOPPED，超时记真实失败原因', async t => {
    const http = require('node:http');
    const { user, admin } = await fixture(t);
    const app = express();
    app.use((req, _res, next) => { req.id = randomUUID(); runWithRequestContext({ requestId: req.id }, next); });
    app.use(criticalWriteResponse);
    app.use(auditRequests);
    app.post('/api/chat', (req, res) => {
        req.user = user;
        const mode = String(req.query.mode || 'complete');
        const opId = `ct_${mode}_${randomUUID().slice(0, 8)}`;
        req.operationAudit.operationId = opId;
        req.operationAudit.deferOnDisconnect = () => true;
        logAction(req, '发送消息', `发送消息到会话: s_${mode}`, {
            result: 'accepted', objectType: 'sessions', objectId: `s_${mode}`, operationId: opId, immediate: true
        });
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.flushHeaders();
        res.write('data: {"delta":"working"}\n\n');
        res.once('close', () => {
            setTimeout(() => {
                if (mode === 'stop') {
                    req.operationAudit.settle({ interrupted: true, reason: 'USER_STOPPED' });
                } else if (mode === 'max_duration') {
                    req.operationAudit.settle({ failed: true, reason: 'MODEL_STREAM_MAX_DURATION' });
                } else {
                    req.operationAudit.settle();
                }
            }, 40);
        });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
    const port = server.address().port;

    const abortAfterChunk = (mode) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/chat?mode=${mode}` }, res => {
            res.once('data', () => {
                req.destroy();
                setTimeout(resolve, 120);
            });
        });
        req.on('error', err => {
            if (err.code === 'ECONNRESET') return;
            reject(err);
        });
        req.end();
    });

    await abortAfterChunk('complete');
    await abortAfterChunk('stop');
    await abortAfterChunk('max_duration');

    await flushAllWrites();
    const list = await records.listAuditRecords(admin, { username: user.username });
    const fallbackChat = list.data.filter(r => r.details === '/api/chat');
    const completeFallback = fallbackChat.filter(r => String(r.audit_meta?.operationId || '').startsWith('ct_complete_'));
    const stopFallback = fallbackChat.filter(r => String(r.audit_meta?.operationId || '').startsWith('ct_stop_'));
    const maxDurFallback = fallbackChat.filter(r => String(r.audit_meta?.operationId || '').startsWith('ct_max_duration_'));

    assert.equal(completeFallback.length, 0, '分离续跑后台成功完成时不应写入 499 CLIENT_CLOSED 兜底错误');
    assert.equal(stopFallback.length, 1, '用户主动停止时应记录一条中断审计');
    assert.equal(stopFallback[0].audit_meta?.result, 'interrupted');
    assert.equal(stopFallback[0].audit_meta?.reason, 'USER_STOPPED');
    assert.equal(stopFallback[0].audit_meta?.httpStatus, 499);
    assert.equal(maxDurFallback.length, 1, '后台命中最大时长上限时应记录一条失败审计');
    assert.equal(maxDurFallback[0].audit_meta?.result, 'failed');
    assert.equal(maxDurFallback[0].audit_meta?.reason, 'MODEL_STREAM_MAX_DURATION');
});

test('子挂载路由保留完整前缀，且普通只读 GET 切页取消不记 499 噪音但敏感读取中断与 5xx 照常审计', async t => {
    const http = require('node:http');
    const { user, admin } = await fixture(t);
    const app = express();
    app.use((req, _res, next) => { req.id = randomUUID(); runWithRequestContext({ requestId: req.id }, next); });
    app.use(criticalWriteResponse);
    app.use(auditRequests);

    const ocrRouter = express.Router();
    ocrRouter.get('/capabilities', (req, res) => {
        req.user = user;
        if (req.query.fail === '1') return res.status(503).json({ error: 'OCR 服务不可用' });
        // 模拟外部 OCR /health 探测耗时，等待客户端切页主动取消。
    });
    app.use('/api/apps/ocr', ocrRouter);

    app.get('/api/admin/logs/export', (req, res) => {
        req.user = user;
        res.setHeader('Content-Disposition', 'attachment; filename="logs.csv"');
        res.flushHeaders();
        res.write('id\n');
    });

    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
    const port = server.address().port;

    const abortRequest = (urlPath, waitForData = false) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: urlPath }, res => {
            if (waitForData) {
                res.once('data', () => { req.destroy(); setTimeout(resolve, 60); });
            }
        });
        req.on('error', err => {
            if (err.code === 'ECONNRESET') return;
            reject(err);
        });
        req.end();
        if (!waitForData) setTimeout(() => { req.destroy(); setTimeout(resolve, 60); }, 40);
    });

    // 1. 普通只读 GET /api/apps/ocr/capabilities 切页取消 -> 不记 499 噪音
    await abortRequest('/api/apps/ocr/capabilities', false);
    // 2. 同一子挂载接口返回 503 -> 照常记 failed，且保留完整路径 /api/apps/ocr/capabilities 与 document 模块
    const failRes = await fetch(`http://127.0.0.1:${port}/api/apps/ocr/capabilities?fail=1`);
    assert.equal(failRes.status, 503);
    // 3. 敏感导出接口中断 -> 照常记 interrupted
    await abortRequest('/api/admin/logs/export', true);

    await flushAllWrites();
    const list = await records.listAuditRecords(admin, { username: user.username });
    const ocrInterrupted = list.data.filter(r => String(r.details).includes('capabilities') && r.audit_meta?.result === 'interrupted');
    const ocrFailed = list.data.filter(r => r.details === '/api/apps/ocr/capabilities' && r.audit_meta?.result === 'failed');
    const exportInterrupted = list.data.filter(r => r.details === '/api/admin/logs/export' && r.audit_meta?.result === 'interrupted');

    assert.equal(ocrInterrupted.length, 0, '普通只读 GET 探活被前端切页取消不应产生 499 中断审计噪音');
    assert.equal(ocrFailed.length, 1, '子挂载接口 503 应保留完整前缀 /api/apps/ocr/capabilities');
    assert.equal(ocrFailed[0].audit_meta?.module, 'document');
    assert.equal(exportInterrupted.length, 1, '敏感导出下载中断应照常记录 interrupted');
});
