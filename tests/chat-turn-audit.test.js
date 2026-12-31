'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { TextDecoderStream } = require('node:stream/web');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { createChatFixture, startFakeUpstream } = require('./security-chat/chat-route-harness');
const { createChatRouter } = require('../server/routes/chat');
const { createSessionsRouter } = require('../server/routes/sessions');
const { auditRequests, logAction } = require('../server/services/operation-audit');
const { criticalWriteResponse } = require('../server/services/critical-write-response');
const { runWithRequestContext } = require('../server/services/request-context');
const { flushAllWrites } = require('../server/services/db-write-queue');
const { query, queryOne } = require('../server/db/client');
const turns = require('../server/repositories/chat-conversation-turns');
const { aiSemaphore } = require('../server/services/concurrency');
const { listModelRequests } = require('../server/services/model-request-monitor');

// 使用真实停止、删除和审计中间件，控制模型流的首段和结束时机。
async function startTurn(t, { empty = false, resumable = true, waitForHeaders = false } = {}) {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const events = new EventEmitter();
    const upstream = await startFakeUpstream({ handler(_req, res) {
        if (!waitForHeaders) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: empty ? '' : '已生成的部分回复。'.repeat(24) } }] }) + '\n\n');
        }
        events.emit('opened', res);
    } });
    const fixture = createChatFixture({ prefix: 'turn_audit', upstreamUrl: upstream.url });
    const { sessionId, userId, modelId } = fixture;
    const clientRequestId = randomUUID();
    const app = express();
    const warnings = [];
    const authMiddleware = (req, _res, next) => {
        req.user = { ...fixture.user };
        req.log = { info() {}, warn: (data, msg) => warnings.push([data?.code, msg]), error: (data, msg) => warnings.push([data?.code, msg]) };
        next();
    };
    app.use(express.json(), (req, _res, next) => {
        req.id = randomUUID();
        runWithRequestContext({ requestId: req.id }, next);
    }, criticalWriteResponse, auditRequests);
    app.use('/api', createChatRouter({ authMiddleware, logAction, chatLimiter: (_req, _res, next) => next(),
        autoAgent: false, autoExecutionEnabled: false }), createSessionsRouter({ authMiddleware, logAction }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await upstream.close();
        fixture.cleanup();
    });
    const base = 'http://127.0.0.1:' + server.address().port + '/api';
    const signal = AbortSignal.timeout(15000);
    const post = (path, data) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal });
    const opened = once(events, 'opened', { signal });
    const response = await post('/chat', { sessionId, modelId, clientRequestId, content: '请解释一个概念。',
        chatMode: 'normal', resumeOnDisconnect: resumable, autoRouteEnabled: false, ragEnabled: false });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    async function read(until) {
        while (!until || !text.includes(until)) {
            const { value, done } = await reader.read();
            if (done) break;
            text += value;
        }
        if (until) assert.ok(text.includes(until), text);
        return text;
    }
    const [stream] = await opened;
    if (!empty && !waitForHeaders) await read('已生成的部分回复');
    return {
        warnings, read, stream,
        disconnect: () => reader.cancel(),
        finish: () => stream.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
        async stop() {
            const result = await post('/chat/turns/' + clientRequestId + '/stop', { sessionId });
            assert.equal((await result.json()).success, true);
        },
        async remove() {
            const result = await fetch(base + '/sessions/' + sessionId, { method: 'DELETE', signal });
            assert.equal((await result.json()).success, true);
        },
        async removeQuestion() {
            const turn = await turns.getTurnStatus(sessionId, userId, clientRequestId);
            const result = await fetch(base + '/messages/' + turn.user_message_id, { method: 'DELETE', signal });
            assert.equal((await result.json()).success, true);
        },
        async verify(result, reason, saved, webReason = reason, webResult = result) {
            const turn = await queryOne('SELECT id FROM chat_conversation_turns WHERE session_id = ? AND user_id = ?', [sessionId, userId]);
            let rows;
            for (let i = 0; i < 100; i++) {
                await flushAllWrites();
                rows = await query(`SELECT audit_meta->>'source' AS source, audit_meta->>'result' AS result, audit_meta->>'reason' AS reason
                    FROM audit_logs WHERE audit_meta->>'operationId' = ? AND audit_meta->>'result' <> 'accepted' ORDER BY source`, [turn.id]);
                if (rows.length >= 2) break;
                await delay(60);
            }
            assert.deepEqual(rows, [{ source: 'web', result: webResult, reason: webReason }, { source: 'worker', result, reason }]);
            const row = await queryOne(`SELECT outcome, lease_token, assistant_message_id,
                (SELECT COUNT(*)::int FROM messages WHERE conversation_turn_id = t.id AND role = 'assistant') AS replies
                FROM chat_conversation_turns t WHERE id = ?`, [turn.id]);
            assert.equal(row.lease_token, null);
            assert.equal(row.outcome.status, result === 'failed' ? 'error' : result);
            assert.equal(row.outcome.code ?? null, reason);
            assert.equal(Boolean(row.assistant_message_id), saved);
            assert.equal(row.replies, Number(saved));
        }
    };
}

function shortStallLimit(t) {
    const key = 'PIVOT_CHAT_STREAM_STALL_MS';
    const previous = process.env[key];
    process.env[key] = '1000';
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}

async function readUntilClosed(turn) {
    // 原实现要等 HTTP 响应结束才会处理错误。限制复现时间，避免遗留后台请求。
    const fallback = setTimeout(() => turn.stream.end(), 3500);
    try {
        const closed = turn.stream.closed || once(turn.stream, 'close', { signal: AbortSignal.timeout(5000) });
        const [text] = await Promise.all([turn.read(), closed]);
        assert.equal(turn.stream.writableEnded, false, '应由 Pivot 主动关闭未结束的上游响应');
        assert.equal(aiSemaphore.getStatus().active, 0);
        assert.equal(listModelRequests().total, 0);
        return text;
    } finally { clearTimeout(fallback); }
}

test('上游在正文前报告错误后只保活，及时关闭请求并保留一条可重试的错误记录', async t => {
    const turn = await startTurn(t, { empty: true });
    turn.stream.write('data: {"error":{"message":"上游内部详情"}}\n\n: keep-alive\n\n');
    const text = await readUntilClosed(turn);
    assert.match(text, /MODEL_STREAM_ERROR/);
    assert.match(text, /"retryable":true/);
    assert.doesNotMatch(text, /上游内部详情/);
    await turn.verify('failed', 'MODEL_STREAM_ERROR', true);
});

for (const waitForHeaders of [true, false]) {
    test('普通对话无进度时解除占用并提示重试，' + (waitForHeaders ? '等待响应头' : '只收到保活和空增量'), async t => {
        shortStallLimit(t);
        const turn = await startTurn(t, { empty: true, waitForHeaders });
        const ping = waitForHeaders ? null : setInterval(() => {
            turn.stream.write(': ping\n\ndata: {"choices":[{"delta":{"content":""}}]}\n\n');
        }, 100);
        t.after(() => clearInterval(ping));
        const text = await readUntilClosed(turn);
        const errors = text.split('\n').filter(line => line.startsWith('data: ') && line.includes('"error":'));
        assert.equal(errors.length, 1);
        assert.match(errors[0], /"code":"MODEL_STREAM_STALLED"/);
        assert.match(text, /重试/);
        assert.match(text, /"retryable":true/);
        await turn.verify('failed', 'MODEL_STREAM_STALLED', true);
    });
}

test('持续生成超过等待上限后停顿，按最后的新内容计时并仅保留一条未完成回复', async t => {
    shortStallLimit(t);
    const turn = await startTurn(t);
    for (let i = 0; i < 4; i++) {
        await delay(300);
        turn.stream.write('data: {"choices":[{"delta":{"content":"后续正文"}}]}\n\n');
    }
    const text = await readUntilClosed(turn);
    const partial = text.split('\n').find(line => line.includes('"partial":true'));
    assert.match(partial, /后续正文后续正文后续正文后续正文/);
    assert.match(partial, /MODEL_STREAM_STALLED/);
    assert.match(partial, /重试/);
    await turn.verify('interrupted', 'MODEL_STREAM_STALLED', true, 'MODEL_STREAM_STALLED', 'failed');
});

test('网页离开后允许续跑的对话仍会在无进度时停止，不再续租', async t => {
    shortStallLimit(t);
    const turn = await startTurn(t, { empty: true });
    const closed = once(turn.stream, 'close', { signal: AbortSignal.timeout(5000) });
    await turn.disconnect();
    await closed;
    await turn.verify('failed', 'MODEL_STREAM_STALLED', true);
    assert.equal(aiSemaphore.getStatus().active, 0);
});

for (const empty of [false, true]) {
    test('主动停止记中断，' + (empty ? '无正文不写错误消息' : '已公开正文只保存一次'), { timeout: 20000 }, async t => {
        const turn = await startTurn(t, { empty });
        await turn.stop();
        await turn.read();
        await turn.verify('interrupted', 'CHAT_CANCELLED', !empty, 'USER_STOPPED');
    });
}

test('会话删除后网页断开，后台检测到删除直接取消，不再尝试保存', async t => {
    const save = t.mock.method(turns, 'saveClaimedReply');
    const turn = await startTurn(t);
    await turn.remove();
    await turn.disconnect();
    await turn.verify('cancelled', 'CHAT_SESSION_DELETED', false);
    assert.equal(save.mock.callCount(), 0);
    assert.deepEqual(turn.warnings, []);
});

test('等待模型响应头时删除会话，释放轮次并通知仍在线的网页', async t => {
    const turn = await startTurn(t, { waitForHeaders: true });
    await turn.remove();
    assert.match(await turn.read(), /CHAT_SESSION_DELETED/);
    await turn.verify('cancelled', 'CHAT_SESSION_DELETED', false);
});

test('会话在轮询前删除，回复提交时仍识别为已取消', async t => {
    t.mock.method(turns, 'readTurnStopRequest', async () => ({ status: 'processing', stop_requested: false }));
    const turn = await startTurn(t);
    await turn.remove();
    turn.finish();
    const text = await turn.read();
    assert.match(text, /CHAT_SESSION_DELETED/);
    assert.doesNotMatch(text, /CHAT_SAVE_FAILED/);
    await turn.verify('cancelled', 'CHAT_SESSION_DELETED', false);
    assert.deepEqual(turn.warnings, []);
});

for (const empty of [false, true]) {
    test('不可续跑的对话删除后断开仍记取消，' + (empty ? '未收到正文' : '已接收部分正文'), async t => {
        const turn = await startTurn(t, { resumable: false, empty });
        await turn.remove();
        await turn.disconnect();
        await turn.verify('cancelled', 'CHAT_SESSION_DELETED', false);
        assert.deepEqual(turn.warnings, []);
    });
}

test('不可续跑的对话仅断网仍记连接中断并保存已生成内容', async t => {
    const turn = await startTurn(t, { resumable: false });
    await turn.disconnect();
    await turn.verify('interrupted', null, true, 'CLIENT_CLOSED');
});

test('正常结束时保存故障仍记失败，原始数据库原因码只进运行日志', async t => {
    t.mock.method(turns, 'saveClaimedReply', async () => { throw Object.assign(new Error('内部错误详情'), { code: '40001' }); });
    const turn = await startTurn(t);
    turn.finish();
    const text = await turn.read();
    assert.match(text, /CHAT_SAVE_FAILED/);
    assert.doesNotMatch(text, /内部错误详情|40001/);
    await turn.verify('failed', 'CHAT_SAVE_FAILED', false);
    assert.ok(turn.warnings.some(([code]) => code === '40001'));
});

test('停止时原提问已变化，保留具体冲突原因，不误记为删除或通用保存失败', async t => {
    const turn = await startTurn(t);
    await turn.removeQuestion();
    await turn.stop();
    assert.match(await turn.read(), /CHAT_REQUEST_CHANGED/);
    await turn.verify('failed', 'CHAT_REQUEST_CHANGED', false);
});
