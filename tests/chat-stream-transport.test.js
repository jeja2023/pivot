'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { createChatModelStream } = require('../server/services/chat-stream-completion');
const { trackChatStream, readChatStream } = require('../server/services/chat-stream-transport');
const { modelRequestSent, modelQueueStage, listModelRequests, stopModelRequest } = require('../server/services/model-request-monitor');
const { readTypedEnv } = require('../server/config/env-registry');

const minute = 60000;

function timedRequest(t, { limit = 10, record = async () => ({}), watchProgress = true } = {}) {
    const previous = process.env.PIVOT_CHAT_STREAM_STALL_MS;
    process.env.PIVOT_CHAT_STREAM_STALL_MS = String(limit * minute);
    t.after(() => {
        if (previous === undefined) delete process.env.PIVOT_CHAT_STREAM_STALL_MS;
        else process.env.PIVOT_CHAT_STREAM_STALL_MS = previous;
    });
    const timeline = [];
    const events = t.mock.method(require('../server/services/observability'), 'recordObservabilityEvent', event => {
        timeline.push(event.severity);
        return record(event);
    });
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5000 });
    const parent = new AbortController();
    const request = trackChatStream({ id: 73 }, {
        signal: parent.signal, taskId: 'chat-test', watchProgress, log: { warn: data => timeline.push(data.code) }
    });
    t.after(() => request.finish());
    const { signal } = request;
    signal.addEventListener('abort', () => timeline.push('中断'));
    const id = listModelRequests().rows[0].id;
    modelQueueStage(signal, 'preparing');
    return { request, signal, id, timeline, events, parent };
}

test('发送前准备不计时，首次发出十分钟后先记录提示，再停止无进度对话', t => {
    const { signal, id, timeline, events, parent } = timedRequest(t);
    t.mock.timers.tick(2 * minute);
    modelRequestSent(signal, true);
    t.mock.timers.tick(9 * minute);
    modelRequestSent(signal, true);
    t.mock.timers.tick(minute - 1);
    assert.deepEqual(timeline, []);
    t.mock.timers.tick(1);
    assert.deepEqual(timeline, ['warning', 'MODEL_STREAM_STALLED', '中断']);
    assert.equal(events.mock.calls[0].arguments[0].details.requestId, id);
    assert.equal(events.mock.calls[0].arguments[0].durationMs, 10 * minute);
    assert.equal(signal.reason.code, 'MODEL_STREAM_STALLED');
    assert.equal(parent.signal.aborted, false);
    assert.equal(listModelRequests().total, 0);
    t.mock.timers.tick(30 * minute);
    assert.equal(events.mock.callCount(), 1);
});

test('有效输出只延后无进度截止，第三十分钟同时到期先告警再中断', t => {
    const { request, signal, timeline, events } = timedRequest(t);
    modelRequestSent(signal, true);
    for (let i = 0; i < 4; i++) {
        t.mock.timers.tick(5 * minute);
        request.progress();
    }
    t.mock.timers.tick(10 * minute - 1);
    assert.deepEqual(timeline, ['warning']);
    t.mock.timers.tick(1);
    assert.deepEqual(timeline, ['warning', 'critical', 'MODEL_STREAM_STALLED', '中断']);
    assert.deepEqual(events.mock.calls.map(call => call.arguments[0].thresholdMs), [10 * minute, 30 * minute]);
    assert.equal(signal.reason.code, 'MODEL_STREAM_STALLED');
});

test('自定义五分钟无进度截止不会提前产生十分钟提示', t => {
    const { signal, timeline } = timedRequest(t, { limit: 5 });
    modelRequestSent(signal, true);
    t.mock.timers.tick(5 * minute);
    assert.deepEqual(timeline, ['MODEL_STREAM_STALLED', '中断']);
    t.mock.timers.tick(40 * minute);
    assert.deepEqual(timeline, ['MODEL_STREAM_STALLED', '中断']);
});

test('管理员在到期前停止后不补写提示，也不重复报告无进度中断', t => {
    const { signal, id, timeline } = timedRequest(t);
    modelRequestSent(signal, true);
    t.mock.timers.tick(10 * minute - 1);
    stopModelRequest(id);
    t.mock.timers.tick(40 * minute);
    assert.equal(signal.reason.code, 'MODEL_ADMIN_STOPPED');
    assert.deepEqual(timeline, ['中断']);
});

test('观测写入未完成时也能按时中断，每档事件仅提交一次', t => {
    const { signal, timeline } = timedRequest(t, { limit: 30, record: () => new Promise(() => {}) });
    modelRequestSent(signal, true);
    t.mock.timers.tick(30 * minute);
    t.mock.timers.tick(30 * minute);
    assert.deepEqual(timeline, ['warning', 'critical', 'MODEL_STREAM_STALLED', '中断']);
    assert.equal(listModelRequests().total, 0);
});

test('提示写入抛错、告警写入被拒绝，仍按时停止并只通知一次', async t => {
    const failures = t.mock.method(require('../server/logger').logger, 'warn', () => {});
    const { signal, timeline } = timedRequest(t, { limit: 30, record(event) {
        if (event.severity === 'warning') throw new Error('同步写入失败');
        return Promise.reject(new Error('异步写入失败'));
    } });
    modelRequestSent(signal, true);
    t.mock.timers.tick(10 * minute);
    t.mock.timers.tick(20 * minute);
    assert.equal(signal.reason.code, 'MODEL_STREAM_STALLED');
    assert.deepEqual(timeline, ['warning', 'critical', 'MODEL_STREAM_STALLED', '中断']);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failures.mock.callCount(), 2);
});

test('持续有进度的普通对话超过三十分钟不被监控中断，完成后清除静默截止', t => {
    const { request, signal, timeline } = timedRequest(t);
    modelRequestSent(signal, true);
    for (let i = 0; i < 8; i++) {
        t.mock.timers.tick(5 * minute);
        request.progress();
    }
    assert.equal(signal.aborted, false);
    request.finish();
    t.mock.timers.tick(30 * minute);
    assert.deepEqual(timeline, ['warning', 'critical']);
    assert.equal(listModelRequests().total, 0);
});

test('未启用无进度保护的请求仍按累计时间提示和告警', t => {
    const { signal, timeline } = timedRequest(t, { watchProgress: false });
    modelRequestSent(signal, true);
    t.mock.timers.tick(40 * minute);
    assert.deepEqual(timeline, ['warning', 'critical']);
    assert.equal(signal.aborted, false);
});

function fixture(t) {
    t.mock.method(require('../server/services/observability'), 'recordObservabilityEvent', async () => ({}));
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const parent = new AbortController();
    const monitored = trackChatStream({ id: 73 }, { signal: parent.signal, taskId: 'chat-test' });
    const stream = new PassThrough();
    const progress = t.mock.fn(monitored.progress);
    const modelStream = createChatModelStream({ disableChatThinking: true, refreshStallTimer: progress,
        usage: { count() {}, observe() {} }, writeContent() {} });
    t.after(() => { monitored.finish(); stream.destroy(); });
    const start = async () => {
        modelRequestSent(monitored.signal, true);
        try {
            await readChatStream({ stream, monitored, modelStream });
            return modelStream.finish();
        } finally { monitored.finish(); }
    };
    return { start, stream, progress, parent };
}

test('普通对话默认等待十分钟，排队、保活、空增量、用量和空白不算生成进度', async t => {
    assert.equal(readTypedEnv('PIVOT_CHAT_STREAM_STALL_MS', {}), 600000);
    const limit = readTypedEnv('PIVOT_CHAT_STREAM_STALL_MS');
    const { start, stream, progress, parent } = fixture(t);
    t.mock.timers.tick(limit * 2);
    const result = start();
    t.mock.timers.tick(limit - 1);
    stream.write(': ping\n\nevent: ping\ndata: keep-alive\n\ndata: ping\n\ndata: \n\ndata: {"usage":{"total_tokens":8}}\n\n');
    stream.write('data: {"choices":[{"delta":{"content":" ","reasoning_content":""}}]}\n\n');
    assert.equal(progress.mock.callCount(), 0);
    assert.equal(stream.destroyed, false);
    t.mock.timers.tick(1);
    await assert.rejects(result, { code: 'MODEL_STREAM_STALLED' });
    assert.equal(stream.destroyed, true);
    assert.equal(parent.signal.aborted, false);
});

test('隐藏思考仍算进度，分片错误帧立即收尾且迟到的完成帧不会将失败改成成功', async t => {
    const { start, stream, progress } = fixture(t);
    const result = start();
    stream.write('data: {"choices":[{"delta":{"reasoning_content":"仅思考"}}]}\n\n');
    assert.equal(progress.mock.callCount(), 1);
    stream.write('event: response.reasoning_summary_text.delta\ndata: {"delta":"思考摘要"}\n\n');
    assert.equal(progress.mock.callCount(), 2);
    for (const byte of Buffer.from('event: error\r\ndata: {"message":"上游内部详情"}\r\n')) stream.write(Buffer.from([byte]));
    assert.equal(stream.destroyed, false);
    stream.write('\r\ndata: {"type":"response.completed"}\n\n');
    assert.equal(stream.destroyed, true);
    const final = await result;
    assert.equal(final.interruption.code, 'MODEL_STREAM_ERROR');
    assert.equal(final.assistantContent, '');
    assert.doesNotMatch(JSON.stringify(final), /仅思考|思考摘要|上游内部详情/);
});

for (const [frame, code] of [
    ['data: [DONE]\n\n', null],
    ['data: {"type":"response.completed"}\n\n', null],
    ['data: {"type":"response.incomplete"}\n\n', 'MODEL_STREAM_INCOMPLETE'],
    ['data: {"type":"response.failed"}\n\n', 'MODEL_STREAM_ERROR'],
    ['data: {"choices":[{"finish_reason":"error"}]}\n\n', 'MODEL_STREAM_ERROR'],
    ['{"error":{"message":"上游错误"}}', 'MODEL_STREAM_ERROR'],
    ['{"choices":[{"message":{"content":"已有正文"},"finish_reason":"stop"}]}', null]
]) {
    test('无需等待 HTTP 连接关闭即可处理终态 ' + frame.trim(), async t => {
        const { start, stream } = fixture(t);
        const result = start();
        if (frame.startsWith('data:')) stream.write('data: {"choices":[{"delta":{"content":"已有正文"}}]}\n\n');
        stream.write(frame);
        assert.equal(stream.destroyed, true);
        stream.emit('error', new Error('迟到的连接错误'));
        const final = await result;
        assert.equal(final.interruption?.code ?? null, code);
        if (frame.startsWith('data:') || !code) assert.equal(final.assistantContent, '已有正文');
    });
}

test('仅收到 finish_reason 也能结束，短暂等待末尾用量且不被保活续期', async t => {
    const { start, stream } = fixture(t);
    const result = start();
    t.mock.timers.tick(readTypedEnv('PIVOT_CHAT_STREAM_STALL_MS') - 1);
    stream.write('data: {"choices":[{"delta":{"content":"回答"},"finish_reason":"stop"}]}\n\n');
    t.mock.timers.tick(200);
    stream.write('data: {"choices":[],"usage":{"total_tokens":23}}\n\n: ping\n\n');
    assert.equal(stream.destroyed, false);
    t.mock.timers.tick(300);
    assert.equal(stream.destroyed, true);
    const final = await result;
    assert.equal(final.assistantContent, '回答');
    assert.equal(final.interruption, null);
    assert.equal(final.apiUsage.total_tokens, 23);
});
