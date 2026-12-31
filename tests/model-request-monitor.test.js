'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { SUPER_ADMIN_USERNAME } = require('../server/permissions');
const { createAdminStatsRouter } = require('../server/routes/admin-stats');
const { createOpenAIRouter } = require('../server/routes/openai');
const { runAppsAiCompletion } = require('../server/routes/apps/helpers');
const { createChatFixture, startFakeUpstream, startChatRouteServer, postChat } = require('./security-chat/chat-route-harness');
const { aiSemaphore } = require('../server/services/concurrency');
const { getModelEndpointRuntimeStatus, acquireModelSlot } = require('../server/services/model-runtime');
const { callModelJson } = require('../server/services/agent-model');
const { flushAllWrites } = require('../server/services/db-write-queue');
const monitor = require('../server/services/model-request-monitor');
const { trackChatStream } = require('../server/services/chat-stream-transport');
const user = { id: 712, username: 'monitor-test' };
const messages = [{ role: 'user', content: '不能写入监控的正文' }];
const snapshot = () => monitor.listModelRequests().rows;
async function waitUntil(check) {
    for (let n = 0; n < 300; n++) {
        if (check()) return;
        await delay(10);
    }
    assert.fail('未观察到预期的模型请求状态');
}

test('推理计时排除队列，十分钟提示与三十分钟告警各一次，均不停止模型，流程结束后不再告警', t => {
    const event = t.mock.method(require('../server/services/observability'), 'recordObservabilityEvent', async () => ({}));
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 5000 });
    const task = monitor.trackModelRequest({ id: 88, name: '测试', url: '私有地址', api_key: '私有凭据' }, {
        user, taskId: 'tooltask_check', source: 'ppt_page', page: 8, messages
    });
    t.after(() => task.finish());
    t.mock.timers.tick(1800001);
    assert.equal(event.mock.callCount(), 0);
    monitor.modelQueueStage(task.signal, 'preparing');
    monitor.modelRequestSent(task.signal, true);
    t.mock.timers.tick(599999);
    monitor.modelRequestSent(task.signal, true);
    assert.equal(event.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(event.mock.callCount(), 1);
    assert.equal(snapshot()[0].severity, 'warning');
    monitor.modelDataReceived(task.signal);
    t.mock.timers.tick(1200000);
    assert.deepEqual(event.mock.calls.map(c => c.arguments[0].severity), ['warning', 'critical']);
    const row = snapshot()[0];
    assert.equal(row.queueMs, 1800001);
    assert.equal(row.inferenceMs, 1800000);
    assert.equal(row.lastDataMs, 1200000);
    assert.equal(row.stage, 'streaming');
    assert.equal(row.page, 8);
    assert.equal(row.taskId, 'tooltask_check');
    assert.equal(task.signal.aborted, false);
    assert.doesNotMatch(JSON.stringify(row), /私有地址|私有凭据|不能写入|api_key/);
    assert.doesNotMatch(JSON.stringify(event.mock.calls.map(call => call.arguments)), /私有地址|私有凭据|不能写入|monitor-test/);
    monitor.modelRequestFinished(task.signal);
    const ended = monitor.trackModelRequest({}, { user });
    monitor.modelRequestSent(ended.signal, false);
    ended.finish();
    t.mock.timers.tick(3600000);
    assert.equal(event.mock.callCount(), 2);
    assert.equal(snapshot().length, 0);
});

test('无进度中断移除活动请求后，十分钟提示和三十分钟告警仍以同一请求编号落库', async t => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const previous = process.env.PIVOT_CHAT_STREAM_STALL_MS;
    process.env.PIVOT_CHAT_STREAM_STALL_MS = '1800000';
    t.after(() => {
        if (previous === undefined) delete process.env.PIVOT_CHAT_STREAM_STALL_MS;
        else process.env.PIVOT_CHAT_STREAM_STALL_MS = previous;
    });
    const events = t.mock.method(require('../server/services/observability'), 'recordObservabilityEvent');
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const task = trackChatStream({ id: 97 }, { user, signal: new AbortController().signal });
    t.after(() => task.finish());
    const id = snapshot()[0].id;
    monitor.modelRequestSent(task.signal, true);
    // 模拟一次延迟唤醒跨过两档，提交写入后立即恢复真实时钟，避免快进数据库连接超时。
    t.mock.timers.tick(1800000);
    t.mock.timers.reset();
    assert.equal(task.signal.reason.code, 'MODEL_STREAM_STALLED');
    assert.equal(snapshot().length, 0);
    const rows = await Promise.all(events.mock.calls.map(call => call.result));
    assert.ok(rows.every(Boolean), '监控事件应成功写入隔离数据库');
    assert.deepEqual(rows.map(row => [row.severity, Number(row.threshold_ms)]), [['warning', 600000], ['critical', 1800000]]);
    for (const row of rows) {
        const details = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
        assert.equal(details.requestId, id);
    }
});

test('监控按请求分页，完成、重复停止、用户取消均不会中止兄弟请求', t => {
    const parent = new AbortController();
    const requests = Array.from({ length: 12 }, () => monitor.trackModelRequest({}, { user, signal: parent.signal }));
    t.after(() => parent.abort());
    assert.equal(monitor.listModelRequests().rows.length, 10);
    assert.equal(monitor.listModelRequests(2).rows.length, 2);
    const target = snapshot()[0].id;
    assert.equal(monitor.stopModelRequest(target).id, target);
    assert.equal(monitor.stopModelRequest(target), null);
    assert.equal(requests.filter(item => item.signal.aborted).length, 1);
    assert.equal(parent.signal.aborted, false);
    parent.abort();
    assert.equal(snapshot().length, 0);
});

async function setup(t, handler) {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const upstream = await startFakeUpstream({ handler });
    const fixture = createChatFixture({ prefix: 'model_watch', upstreamUrl: upstream.url, modelColumns: { max_concurrent: 1 } });
    const model = { id: fixture.modelId, name: '测试模型', model_name: 'fixture', url: upstream.url, max_concurrent: 1 };
    const logs = [];
    const app = express();
    const auth = (req, res, next) => { req.user = fixture.user; next(); };
    app.use(express.json());
    app.use('/stats', createAdminStatsRouter({
        authMiddleware(req, res, next) {
            const actor = req.get('x-test-actor');
            if (!actor) return res.sendStatus(401);
            req.user = actor === 'super' ? { id: 1, username: SUPER_ADMIN_USERNAME, role: 'admin' }
                : { id: 2, username: 'manager', role: actor };
            next();
        },
        adminMiddleware(_req, _res, next) { next(); },
        logAction(req, action, details, options) { logs.push({ actor: req.user.id, action, details, options }); }
    }));
    app.use('/v1', createOpenAIRouter({ authMiddleware: auth, logAction() {} }));
    app.post('/ai', auth, (req, res) => runAppsAiCompletion({ req, res, messages, source: 'application', stream: req.body.stream, logAction() {} }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await upstream.close();
        await flushAllWrites();
        fixture.cleanup();
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = (id, actor = 'super') => fetch(base + '/stats/model-requests' + (id ? '/' + id + '/stop' : ''), {
        method: id ? 'POST' : 'GET', headers: actor ? { 'x-test-actor': actor } : {}
    });
    const send = (path, stream) => fetch(base + path, { method: 'POST', signal: AbortSignal.timeout(7000),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: String(model.id), stream, messages }) });
    return { request, send, logs, model, fixture, owner: fixture.user, status: () => getModelEndpointRuntimeStatus([model])[0] };
}

test('全局模型管理权限保护列表与停止，真实非流式和流式推理中断均会释放资源并写审计', async t => {
    let closed = 0, started = 0;
    const f = await setup(t, (_req, res) => {
        started++;
        res.once('close', () => closed++);
        if (started % 2 === 0) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: {"choices":[{"delta":{"content":"私有推理内容"}}]}\n\n');
        }
    });
    for (const path of ['/v1/chat/completions', '/ai']) {
        for (const stream of [false, true]) {
            const pending = f.send(path, stream);
            await waitUntil(() => started > closed && snapshot()[0]?.stage === (stream ? 'streaming' : 'waiting'));
            const response = await f.request();
            assert.match(response.headers.get('cache-control'), /no-store/);
            const item = (await response.json()).rows[0];
            assert.equal(item.userId, f.owner.id);
            assert.equal(item.stream, stream);
            assert.equal(item.queueClass, 'interactive');
            for (const actor of ['', 'user', 'admin']) {
                assert.equal((await f.request(null, actor)).status, actor ? 403 : 401);
                assert.equal((await f.request(item.id, actor)).status, actor ? 403 : 401);
            }
            assert.equal((await f.request(item.id)).status, 200);
            const result = await pending;
            if (!stream) assert.equal(result.status, 409);
            assert.match(await result.text(), /MODEL_ADMIN_STOPPED/);
            await waitUntil(() => closed === started && aiSemaphore.getStatus().active === 0);
            assert.equal(snapshot().length, 0);
            assert.equal(f.status().consecutiveFailures, 0);
            assert.equal(f.status().concurrency.active, 0);
            assert.equal(f.logs.at(-1).options.objectId, item.id);
            assert.equal(f.logs.at(-1).actor, 1);
            assert.equal((await f.request(item.id)).status, 409);
            assert.equal(f.logs.at(-1).options.reason, 'MODEL_REQUEST_INACTIVE');
        }
    }
    assert.equal(closed, 4);
    assert.doesNotMatch(JSON.stringify(f.logs), /私有推理内容|不能写入/);
});

test('停止端点排队中的智能体请求，不会向模型发包，也不影响原任务取消信号', async t => {
    let sent = 0;
    const f = await setup(t, () => sent++);
    const release = await acquireModelSlot(f.model);
    const parent = new AbortController();
    try {
        const pending = callModelJson(f.model, messages, { user: f.owner, signal: parent.signal, monitorSource: 'ppt_page', taskId: 'tooltask_example', page: 7 });
        const rejected = assert.rejects(pending, { code: 'MODEL_ADMIN_STOPPED' });
        await waitUntil(() => snapshot()[0]?.stage === 'endpoint');
        assert.equal(snapshot()[0].purpose, 'PPT 页面填槽');
        assert.equal(snapshot()[0].queueClass, 'background');
        assert.equal(aiSemaphore.getStatus().active, 0);
        assert.equal((await f.request(snapshot()[0].id)).status, 200);
        await rejected;
        assert.equal(parent.signal.aborted, false);
        assert.equal(sent, 0);
        assert.equal(aiSemaphore.getStatus().active, 0);
    } finally { release(); parent.abort(); }
});

test('停止全局队列中单条调用时其他调用保持原排序', async t => {
    const f = await setup(t, (_req, res) => res.end(JSON.stringify({ choices: [{ message: { content: '完成' } }] })));
    const max = aiSemaphore.getStatus().max;
    aiSemaphore.updateMaxConcurrent(1);
    t.after(() => aiSemaphore.updateMaxConcurrent(max));
    await aiSemaphore.acquire();
    const controller = new AbortController();
    t.after(() => controller.abort());
    const call = taskId => callModelJson(f.model, messages, { user: f.owner, taskId, signal: controller.signal });
    const first = call('task_first');
    const second = assert.rejects(call('task_second'), { code: 'MODEL_ADMIN_STOPPED' });
    try {
        await waitUntil(() => snapshot().length === 2);
        const target = snapshot().find(item => item.taskId === 'task_second');
        assert.equal(target.stage, 'global');
        assert.equal((await f.request(target.id)).status, 200);
        await second;
        assert.equal(aiSemaphore.getStatus().queued, 1);
    } finally { aiSemaphore.release(); }
    assert.equal(await first, '完成');
    assert.equal(snapshot().length, 0);
    assert.equal(f.status().errorCount, 0);
});

test('管理员停止 PPT 推理会释放模型槽位，原任务信号不被取消', async t => {
    let closed = false;
    const f = await setup(t, (_req, res) => {
        res.on('close', () => { closed = true; });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"choices":[');
    });
    const controller = new AbortController();
    t.after(() => controller.abort());
    const pending = callModelJson(f.model, messages, { user: f.owner, signal: controller.signal, taskId: 'tooltask_1', monitorSource: 'ppt_page', page: 8 });
    const stopped = assert.rejects(pending, { code: 'MODEL_ADMIN_STOPPED' });
    await waitUntil(() => snapshot()[0]?.stage === 'waiting');
    await delay(60);
    const item = snapshot()[0];
    assert.equal(item.page, 8);
    assert.equal((await f.request(item.id)).status, 200);
    await stopped;
    await waitUntil(() => closed);
    assert.equal(controller.signal.aborted, false);
    assert.equal(aiSemaphore.getStatus().active, 0);
    assert.equal(f.status().errorCount, 0);
});

test('主对话生成中停止时保留中断原因，不登记端点故障', { timeout: 15000 }, async t => {
    const f = await setup(t, (req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            if (!JSON.parse(body).stream) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ choices: [{ message: { content: '固定标题' } }] }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: {"choices":[{"delta":{"content":"部分结果"}}]}\n\n');
        });
    });
    const server = await startChatRouteServer({ fixture: f.fixture });
    try {
        const pending = postChat(server.port, { sessionId: f.fixture.sessionId, modelId: f.fixture.modelId,
            content: '介绍一下晴天的天空', chatMode: 'normal', mcpEnabled: false, ragEnabled: false, ragPreference: 'disabled' });
        await waitUntil(() => snapshot().some(row => row.stage === 'streaming' && row.purpose === '对话'));
        const item = snapshot().find(row => row.purpose === '对话');
        assert.equal((await f.request(item.id)).status, 200);
        const result = await pending;
        assert.match(result.sseText, /MODEL_ADMIN_STOPPED|管理员已停止/);
        await waitUntil(() => !snapshot().some(row => row.id === item.id));
        assert.equal(f.status().consecutiveFailures, 0);
    } finally { await server.close(); }
});
