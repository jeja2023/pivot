'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const axios = require('axios');
const { createOpenAIRouter } = require('../server/routes/openai');
const { createChatFixture, startFakeUpstream } = require('./security-chat/chat-route-harness');
const { aiSemaphore } = require('../server/services/concurrency');
const { getAppSettingRowAsync, setAppSettingAsync, deleteAppSettingAsync } = require('../server/services/app-settings');
const { auditRequests, logAction } = require('../server/services/operation-audit');
const { flushAllWrites } = require('../server/services/db-write-queue');

async function setup(t, handler) {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const key = 'openai_non_stream_timeout_ms';
    const original = await getAppSettingRowAsync(key);
    const upstream = await startFakeUpstream({ handler });
    const fixture = createChatFixture({ prefix: 'openai_timeout', upstreamUrl: upstream.url });
    const app = express();
    const audits = [];
    app.use(express.json(), auditRequests);
    app.use('/v1', createOpenAIRouter({ logAction, authMiddleware(req, _res, next) {
        req.user = fixture.user;
        req.isApiKey = true;
        audits.push(req.operationAudit);
        next();
    } }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await upstream.close();
        await flushAllWrites();
        if (original) await setAppSettingAsync(key, original.value, { updatedAt: original.updated_at, updatedBy: original.updated_by });
        else await deleteAppSettingAsync(key);
        fixture.cleanup();
    });
    return {
        audits,
        setTimeoutMs: value => setAppSettingAsync(key, value),
        post: (body, signal = AbortSignal.timeout(10000)) => fetch(
            'http://127.0.0.1:' + server.address().port + '/v1/' + (body.prompt ? 'completions' : 'chat/completions'),
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
                body: JSON.stringify({ model: String(fixture.modelId), ...body }) })
    };
}

const messages = [{ role: 'user', content: '测试长推理' }];

test('两种补全接口忽略旧超时和外部传入的计时参数，流式及非流式均无倒计时', async t => {
    const { post, setTimeoutMs } = await setup(t);
    const send = t.mock.method(axios, 'post');
    await setTimeoutMs(600000);
    const response = await post({ messages, stream: false, timeout: 1, timeoutMs: 1 });
    assert.equal((await response.json()).choices[0].message.content, '测试回答');
    await setTimeoutMs(360000);
    const completion = await post({ prompt: '测试补全' });
    assert.equal((await completion.json()).choices[0].text, '测试回答');
    const stream = await post({ messages, stream: true });
    assert.match(await stream.text(), /\[DONE\]/);
    assert.deepEqual(send.mock.calls.map(({ arguments: [, data, config] }) => [data.stream, config.timeout]),
        [[false, 0], [false, 0], [true, 0]]);
});

test('非流式等待完整 JSON，即使已超过旧站点保存的时限', async t => {
    const { post, setTimeoutMs } = await setup(t, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"choices":[');
        setTimeout(() => res.end('{"message":{"content":"已完成"}}]}'), 1200);
    });
    await setTimeoutMs(1000);
    const response = await post({ messages });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, '已完成');
    assert.equal(aiSemaphore.getStatus().active, 0);
});

test('兼容重发仍不设置倒计时，网关返回的 504 保留上游诊断', async t => {
    let calls = 0;
    const { post, setTimeoutMs } = await setup(t, (_req, res) => {
        calls++;
        if (calls === 1) {
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'unknown field chat_template_kwargs' } }));
        } else {
            res.writeHead(504, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: '上游网关超时' } }));
        }
    });
    await setTimeoutMs(1000);
    const send = t.mock.method(axios, 'post');
    const response = await post({ messages, chat_template_kwargs: { enable_thinking: false } });
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error.message, '上游网关超时');
    assert.equal(calls, 2);
    const [initial, retry] = send.mock.calls.map(call => call.arguments);
    assert.equal(retry[1].chat_template_kwargs, undefined);
    assert.equal(initial[2].signal, retry[2].signal);
    assert.equal(retry[2].timeout, 0);
});

test('流式生成在响应头之后长时间无数据也等待上游完成，旧空闲和总时限失效', { timeout: 15000 }, async t => {
    for (const name of ['MODEL_STREAM_IDLE_TIMEOUT_MS', 'MODEL_STREAM_MAX_DURATION_MS']) {
        const previous = process.env[name];
        process.env[name] = '5000';
        t.after(() => {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
        });
    }
    const { post } = await setup(t, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        setTimeout(() => res.end('data: {"choices":[{"delta":{"content":"完整回答"}}]}\n\ndata: [DONE]\n\n'), 6300);
    });
    const response = await post({ messages, stream: true });
    const body = await response.text();
    assert.match(body, /完整回答/);
    assert.match(body, /\[DONE\]/);
    assert.equal(aiSemaphore.getStatus().active, 0);
});

async function waitFor(check) {
    for (let i = 0; i < 150 && !check(); i++) await delay(20);
    assert.ok(check());
}

test('调用方在排队或推理中断开即释放资源，不继续发起批量补全', async t => {
    let calls = 0, closed = false;
    const { post } = await setup(t, (_req, res) => {
        calls++;
        res.once('close', () => { closed = true; });
    });
    const max = aiSemaphore.getStatus().max;
    aiSemaphore.updateMaxConcurrent(1);
    t.after(() => aiSemaphore.updateMaxConcurrent(max));
    const first = new AbortController(), second = new AbortController();
    const running = post({ prompt: ['第一条', '第二条'], stream: false }, first.signal);
    await waitFor(() => calls === 1);
    const waiting = post({ messages, stream: false }, second.signal);
    await waitFor(() => aiSemaphore.getStatus().queued === 1);
    second.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
    await waitFor(() => aiSemaphore.getStatus().queued === 0);
    first.abort();
    await assert.rejects(running, { name: 'AbortError' });
    await waitFor(() => closed && aiSemaphore.getStatus().active === 0);
    assert.equal(calls, 1);
});
