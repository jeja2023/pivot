'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const axios = require('axios');
const { createOpenAIRouter } = require('../server/routes/openai');
const { createChatFixture, startFakeUpstream } = require('./security-chat/chat-route-harness');
const { DEFAULT_FORWARD_TIMEOUT_MS } = require('../server/services/model-forwarder');
const { aiSemaphore } = require('../server/services/concurrency');
const { saveRuntimeConfigAsync } = require('../server/services/runtime-settings');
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
        setTimeoutMs: value => saveRuntimeConfigAsync({ [key]: value }),
        post: (body, signal = AbortSignal.timeout(10000)) => fetch(
            'http://127.0.0.1:' + server.address().port + '/v1/' + (body.prompt ? 'completions' : 'chat/completions'),
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
                body: JSON.stringify({ model: String(fixture.modelId), ...body }) })
    };
}

const messages = [{ role: 'user', content: '测试长推理' }];

test('两种补全接口在新请求读取非流式超时，外部参数不能覆盖，流式保留原时限', async t => {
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
        [[false, 600000], [false, 360000], [true, DEFAULT_FORWARD_TIMEOUT_MS]]);
});

test('非流式未读完整 JSON 时按时中止上游并返回 504，审计区分调用方断开', async t => {
    let closed = false;
    const { post, setTimeoutMs, audits } = await setup(t, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"choices":[');
        const timer = setInterval(() => res.write(' '), 100);
        res.on('close', () => { clearInterval(timer); closed = true; });
    });
    await setTimeoutMs(1000);
    const response = await post({ messages });
    assert.equal(response.status, 504);
    const { error } = await response.json();
    assert.equal(error.code, 'OPENAI_NON_STREAM_TIMEOUT');
    assert.match(error.message, /1 秒/);
    assert.equal(audits[0].reason, error.code);
    await waitFor(() => closed);
    assert.equal(aiSemaphore.getStatus().active, 0);
});

test('上游拒绝思考参数时重发共用原截止，等待响应头超时仍返回 504', async t => {
    let calls = 0;
    const { post, setTimeoutMs } = await setup(t, (_req, res) => {
        calls++;
        if (calls === 1) {
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'unknown field chat_template_kwargs' } }));
        }
    });
    await setTimeoutMs(1000);
    const send = t.mock.method(axios, 'post');
    const response = await post({ messages, chat_template_kwargs: { enable_thinking: false } });
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error.code, 'OPENAI_NON_STREAM_TIMEOUT');
    assert.equal(calls, 2);
    const [initial, retry] = send.mock.calls.map(call => call.arguments);
    assert.equal(retry[1].chat_template_kwargs, undefined);
    assert.equal(initial[2].signal, retry[2].signal);
    assert.equal(initial[2].signal.aborted, true);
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
