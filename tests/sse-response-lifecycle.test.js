'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSseResponseWriter } = require('../server/services/sse-response');

function response() {
    const res = new EventEmitter();
    res.write = () => false;
    res.destroy = () => { res.destroyed = true; res.emit('close'); };
    return res;
}

test('大量挂起小帧按原顺序排空，消费过的帧不会二次发送', async () => {
    const res = response();
    res.writableNeedDrain = true;
    const frames = [];
    res.write = value => {
        frames.push(Number(String(value)));
        if (frames.length % 1300 === 0) { res.writableNeedDrain = true; return false; }
        return true;
    };
    const writer = createSseResponseWriter(res, { setHeaders: false, heartbeatMs: 0 });
    const expected = Array.from({ length: 3200 }, (_, index) => index);
    expected.forEach(value => writer.writeRaw(String(value)));
    const drained = writer.waitForDrain();
    while (res.writableNeedDrain) {
        res.writableNeedDrain = false;
        res.emit('drain');
    }
    assert.equal(await drained, true);
    assert.deepEqual(frames, expected);
    res.emit('close');
});

test('反复发生背压时不重复注册 drain 监听，结束后释放待处理资源', () => {
    const res = response(); const writer = createSseResponseWriter(res, { setHeaders: false, heartbeatMs: 0 });
    for (let index = 0; index < 50; index += 1) {
        writer.writeData({ index });
        res.emit('drain');
        assert.equal(res.listenerCount('drain'), 1);
    }
    writer.cleanup();
    assert.equal(res.listenerCount('drain'), 0); assert.equal(res.listenerCount('close'), 0);
    assert.equal(writer.isWritable(), false);
});

test('主动停止时立即结束所有背压等待，不等待超时或保留结束监听', async () => {
    const res = response(); res.writableNeedDrain = true;
    const writer = createSseResponseWriter(res, { setHeaders: false, heartbeatMs: 0 });
    writer.writeData('等待发送');
    const pending = writer.waitForDrain(30000);
    writer.cleanup();
    assert.equal(await pending, false);
    assert.equal(res.listenerCount('drain'), 0); assert.equal(res.listenerCount('close'), 0);
});
