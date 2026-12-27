'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const axios = require('axios');
const { createChatFixture, startFakeUpstream } = require('./security-chat/chat-route-harness');
const { runAppsAiCompletion } = require('../server/routes/apps/helpers');
const { aiSemaphore, ConcurrencySemaphore } = require('../server/services/concurrency');
const { acquireModelSlot, getModelEndpointRuntimeStatus } = require('../server/services/model-runtime');
const { callModelTextWithBudget } = require('../server/services/model-text-call');
const { callModelJson } = require('../server/services/agent-model');
const { auxiliaryTimeoutMs } = require('../server/services/model-timeouts');
const { normalizeDagNodePolicy, toolExecutionTimeoutMs } = require('../server/services/agent-dag-utils');
const { getAppSettingRowAsync, setAppSettingAsync, deleteAppSettingAsync } = require('../server/services/app-settings');
const { saveRuntimeConfigAsync, RUNTIME_SETTING_KEYS } = require('../server/services/runtime-settings');
const { createModelsRouter } = require('../server/routes/models');
const tasks = require('../server/services/tool-tasks');
const { flushAllWrites } = require('../server/services/db-write-queue');

const messages = [{ role: 'user', content: '测试推理' }];

async function waitFor(check) {
    for (let i = 0; i < 250; i++) {
        if (await check()) return;
        await delay(20);
    }
    assert.fail('未观察到预期的队列或请求状态');
}

async function settings(t, patch) {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    for (const prop of Object.keys(patch)) {
        const key = RUNTIME_SETTING_KEYS[prop];
        const row = await getAppSettingRowAsync(key);
        t.after(() => row ? setAppSettingAsync(key, row.value, { updatedAt: row.updated_at, updatedBy: row.updated_by }) : deleteAppSettingAsync(key));
    }
    const saved = await saveRuntimeConfigAsync(patch);
    assert.ok(!saved.error, saved.error);
}

async function setup(t, handler) {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const upstream = await startFakeUpstream({ handler });
    const fixture = createChatFixture({ prefix: 'model_wait', upstreamUrl: upstream.url, modelColumns: { max_concurrent: 1 } });
    const model = { id: fixture.modelId, user_id: fixture.userId, url: upstream.url, name: '推理测试', model_name: 'qwen3.8-flash', max_concurrent: 1 };
    const status = () => getModelEndpointRuntimeStatus([model])[0];
    const app = express();
    const authMiddleware = (req, _res, next) => { req.user = fixture.user; next(); };
    app.use(express.json(), createModelsRouter({ authMiddleware, logAction() {}, probeLimiter: (_req, _res, next) => next() }));
    app.post('/ai', authMiddleware, (req, res) => runAppsAiCompletion({ req, res, logAction() {}, messages, source: 'test' }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await upstream.close();
        await flushAllWrites();
        fixture.cleanup();
    });
    const request = (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, options);
    const post = signal => request('/ai', { method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: model.id }) });
    return { post, status, request, model, user: fixture.user };
}

test('应用在全局或端点排队时断开，未发起推理且两层名额可再次使用', async t => {
    let calls = 0;
    const { post, status, model } = await setup(t, (_req, res) => {
        calls++;
        res.end(JSON.stringify({ choices: [{ message: { content: '成功' } }] }));
    });
    const max = aiSemaphore.getStatus().max;
    aiSemaphore.updateMaxConcurrent(1);
    t.after(() => aiSemaphore.updateMaxConcurrent(max));
    for (const global of [true, false]) {
        if (global) await aiSemaphore.acquire();
        const release = global ? () => aiSemaphore.release() : await acquireModelSlot(model);
        const controller = new AbortController();
        const queued = () => global ? aiSemaphore.getStatus().queued : status().models[0].concurrency.queued;
        try {
            const pending = post(controller.signal);
            await waitFor(() => queued() === 1);
            controller.abort();
            await assert.rejects(pending, { name: 'AbortError' });
            await waitFor(() => queued() === 0);
        } finally { release(); }
        assert.equal(status().concurrency.active, 0);
        assert.equal(aiSemaphore.getStatus().active, 0);
    }
    assert.equal(calls, 0);
    assert.equal((await (await post(AbortSignal.timeout(3000))).json()).content, '成功');
    assert.equal(calls, 1);
});

test('调用方排队上限有效，且不能覆盖更短的全局上限', async () => {
    const gate = new ConcurrencySemaphore({ maxConcurrent: 1, queueTimeoutMs: 1000 });
    await gate.acquire();
    for (const timeoutMs of [30, 2000]) {
        let effective;
        const pending = gate.acquire({ timeoutMs, onQueued: info => { effective = info.queueTimeoutMs; } });
        assert.equal(effective, Math.min(1000, timeoutMs));
        await assert.rejects(pending, { code: 'AI_QUEUE_TIMEOUT' });
        assert.equal(gate.getStatus().queued, 0);
    }
    gate.release();
    assert.equal(gate.getStatus().active, 0);
});

test('调整辅助时限不影响智能体推理。模型节点仅继承显式限制，普通工具仍受限', async t => {
    await settings(t, { modelAuxiliaryTimeoutMs: 1000 });
    assert.equal(auxiliaryTimeoutMs(), 1000);
    const { model, user } = await setup(t);
    const send = t.mock.method(axios, 'post', async () => ({ data: { choices: [{ message: { content: '完成' } }] } }));
    await callModelJson(model, messages, { user, timeoutMs: 1 });
    assert.equal(send.mock.calls[0].arguments[2].timeout, 0);
    const run = { tool_timeout_ms: 120000 };
    for (const tool of ['agent.llm', 'agent.delegate', 'agent.content_review', 'presentation.review', 'agent.image_generate', 'agent.text_to_speech']) {
        assert.equal(normalizeDagNodePolicy({ tool, timeoutMs: 0 }, run, 120000).timeoutMs, Infinity);
        assert.equal(normalizeDagNodePolicy({ tool, timeoutMs: 45000 }, run, 120000).timeoutMs, 45000);
        assert.equal(toolExecutionTimeoutMs(tool, { ...run, metadata: { explicitToolTimeout: true } }, 120000), 120000);
    }
    assert.equal(toolExecutionTimeoutMs('agent.http', run, 120000), 120000);
});

test('用户主动停止长推理时关闭上游并释放名额，取消不触发共享熔断', async t => {
    let started = 0, closed = 0;
    const { model, user, status } = await setup(t, (_req, res) => {
        started++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"choices":[');
        res.once('close', () => { closed++; });
    });
    for (const call of [
        signal => callModelJson(model, messages, { user, signal }),
        signal => callModelTextWithBudget({ modelCfg: model, user, messages, signal })
    ]) {
        const controller = new AbortController();
        const pending = call(controller.signal);
        await waitFor(() => started > closed);
        controller.abort();
        await assert.rejects(pending, { code: 'ERR_CANCELED' });
        await waitFor(() => started === closed);
    }
    assert.equal(closed, 2);
    assert.equal(status().consecutiveFailures, 0);
    assert.equal(status().concurrency.active, 0);
    assert.equal(aiSemaphore.getStatus().active, 0);
});

test('模型能力验证支持后台查询，结果按原接口复核权限，任务表不保存模型响应', async t => {
    const { request, model, user } = await setup(t, (req, res) => {
        let data = '';
        req.on('data', chunk => { data += chunk; });
        req.on('end', () => {
            if (JSON.parse(data).stream) return res.end('data: [DONE]\n\n');
            res.end(JSON.stringify({ choices: [{ message: { content: '星期三' } }] }));
        });
    });
    const path = '/models/' + model.id + '/capability-evidence';
    const response = await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'respond-async' }, body: '{}' });
    assert.equal(response.status, 202);
    const { task } = await response.json();
    assert.equal(task.status, 'working');
    assert.equal(await tasks.getForUser(task.id, { id: user.id + 1 }), null);
    await waitFor(async () => (await tasks.getForUser(task.id, user)).status !== 'working');
    const saved = await tasks.getForUser(task.id, user);
    assert.equal(saved.status, 'completed');
    assert.doesNotMatch(JSON.stringify(saved), /星期三|api_key/);
    const result = await (await request(path)).json();
    assert.equal(result.items.find(item => item.capability === 'chinese_qa').status, 'passed');
});

test('智能体在发出请求前多次本地校验失败不熔断，连续网关故障仍触发保护', async t => {
    let requests = 0;
    const { model, user, status } = await setup(t, (_req, res) => {
        requests++;
        res.writeHead(504);
        res.end('gateway timeout');
    });
    for (let i = 0; i < 3; i++) {
        await assert.rejects(callModelJson(model, messages, {
            user, beforeProviderRequest() { throw new Error('预算已用完'); }
        }), /预算已用完/);
    }
    assert.equal(status().errorCount, 0);
    assert.equal(requests, 0);
    for (let i = 0; i < 3; i++) {
        await assert.rejects(callModelJson(model, messages, { user }), error => error.response?.status === 504);
    }
    assert.equal(status().errorCount, 3);
    assert.equal(status().concurrency.active, 0);
    assert.ok(status().circuitOpenMs > 0);
    await assert.rejects(callModelJson(model, messages, { user }), { code: 'AI_ENDPOINT_CIRCUIT_OPEN' });
    assert.equal(requests, 3);
});

test('后台检查拒绝同目标重复提交，取消会停止等待，任务记录不返回底层错误详情', async t => {
    const { user, model } = await setup(t);
    const { startModelCheck } = require('../server/services/model-check-tasks');
    const launch = operation => startModelCheck(user, 'model.capability_check', model.id, operation);
    let cancelled = false, started = false, ended = false;
    const end = tasks.endExecution;
    t.mock.method(tasks, 'endExecution', (...args) => { end(...args); ended = true; });
    const first = await launch(async ({ signal }) => {
        started = true;
        await once(signal, 'abort');
        cancelled = true;
    });
    await waitFor(() => started);
    await assert.rejects(launch(() => {}), { code: 'MODEL_CHECK_BUSY' });
    await tasks.requestCancel(first.id, user);
    await waitFor(() => cancelled && ended);
    assert.equal((await tasks.getForUser(first.id, user)).status, 'cancelled');
    ended = false;
    const next = await launch(() => { throw new Error('测试私有模型内容'); });
    await waitFor(() => ended);
    const saved = await tasks.getForUser(next.id, user);
    assert.equal(saved.status, 'failed');
    assert.doesNotMatch(JSON.stringify(saved), /测试私有模型内容/);
});
