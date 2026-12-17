'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness() {
    let api;
    const context = vm.createContext({ window: { Pivot: { exposeModule(_name, value) { api = value; } } } });
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/chat-task-state.js'), 'utf8'), context);
    return api;
}

function feed(status, seq, events = [], extra = {}) {
    return { run: { id: 'run', session_id: 'session', status, updated_at: '2026-10-20T08:00:00+08:00' },
        cursor: { eventSeq: seq }, nextAfter: seq, events, ...extra };
}

test('开始、完成和乱序历史合并到同一操作，重复事件不增加记录或倒退状态', () => {
    const api = harness();
    const state = api.create('run', 'session');
    const event = (seq, status) => ({ id: `event:${seq}`, seq, kind: 'tool', operationId: 'one', status, at: `2026-10-20T08:00:0${seq}+08:00` });
    api.applyFeed(state, feed('running', 3, [event(2, 'running'), event(3, 'completed')]));
    api.applyFeed(state, feed('running', 3, [event(2, 'running'), event(3, 'completed')]));
    api.applyFeed(state, feed('running', 3, [event(1, 'preparing')]), { history: true });
    assert.equal(api.records(state).length, 1);
    assert.equal(api.records(state)[0].status, 'completed');
    assert.equal(api.records(state)[0].firstSeq, 1);
    assert.equal(api.applyFeed(state, feed('planning', 1)), false);
    api.applyFeed(state, feed('completed', 5));
    api.applyFeed(state, feed('running', 5, [event(1, 'preparing')]), { history: true });
    assert.equal(state.run.status, 'completed');
});

test('内联预览最多显示三项，保留仍在执行的较早操作且不打乱顺序', () => {
    const api = harness();
    const state = api.create('run', 'session');
    const row = (seq, status, kind = 'tool') => ({ id: `event:${seq}`, seq, kind, operationId: `op-${seq}`, status });
    api.applyFeed(state, feed('running', 6, [row(1, 'running'), row(2, 'failed'), row(3, 'completed'), row(4, 'completed'), row(5, 'completed'), row(6, 'completed', 'phase')]));
    const records = api.records(state);
    assert.deepEqual(Array.from(api.recentOperations(records), record => record.seq), [1, 4, 5]);
    assert.equal(records.length, 6);
});

test('独立运行摘要不计入分页记录，完成后清除旧运行，用权限拒绝阻止迟到历史', () => {
    const api = harness();
    const state = api.create('run', 'session');
    const running = { id: 'event:1', seq: 1, kind: 'tool', operationId: 'long-op', status: 'running' };
    const recent = { id: 'event:40', seq: 40, kind: 'tool', operationId: 'short-op', status: 'completed' };
    api.applyFeed(state, feed('running', 40, [recent], { activeOperations: [running], older: { hasMore: true } }));
    assert.deepEqual(Array.from(api.recentOperations(api.records(state), state.activeOperations), row => row.seq), [1, 40]);
    assert.equal(api.records(state).length, 1);
    api.applyFeed(state, feed('running', 40, [running]), { history: true });
    assert.deepEqual(Array.from(api.recentOperations(api.records(state), state.activeOperations), row => row.seq), [1, 40]);
    api.applyFeed(state, feed('running', 41, [], { activeOperations: [] }));
    assert.deepEqual(Array.from(api.recentOperations(api.records(state), state.activeOperations), row => row.seq), [40]);
    api.forbid(state);
    assert.equal(api.applyFeed(state, feed('running', 41, [recent]), { history: true }), false);
    assert.equal(api.records(state).length, 0);
    assert.equal(state.older, null);
    assert.equal(state.activeOperations, null);
});

test('审批、等待提交和终态不会被模型流覆盖，模型输出结束不等于执行成功', () => {
    const api = harness();
    for (const status of ['approval_required', 'needs_input', 'awaiting_commit', 'completed', 'cancelled']) {
        const state = api.create('run', 'session');
        api.applyFeed(state, feed(status, 3));
        assert.equal(api.applyStreaming(state, { completed: true, partialToolCalls: [{ name: 'write' }] }), false);
        assert.equal(state.run.status, status);
    }
    const running = api.create('run', 'session');
    api.applyFeed(running, feed('running', 1));
    assert.equal(api.applyStreaming(running, { completed: true, partialToolCalls: [{ name: 'write' }] }), true);
    assert.equal(running.run.status, 'running');
    assert.doesNotMatch(api.summary(running), /完成/);
});

test('断线保留已确认状态，跨会话数据无效，未返回操作结果不会被标记完成', () => {
    const api = harness();
    const state = api.create('run', 'session');
    api.applyFeed(state, feed('running', 2, [{ id: 'e', seq: 2, kind: 'tool', operationId: 'op', status: 'running' }]));
    state.connection = 'unavailable';
    assert.match(api.summary(state), /无法确认/);
    assert.equal(state.run.status, 'running');
    assert.equal(api.applyFeed(state, { ...feed('completed', 3), run: { id: 'run', session_id: 'other' } }), false);
    api.applyFeed(state, feed('cancelled', 4));
    assert.equal(api.records(state)[0].status, 'uncertain');
});

test('跨节点流式状态提示不允许步骤或完成状态倒退', () => {
    const api = harness();
    const state = api.create('run', 'session');
    api.applyFeed(state, feed('running', 1));
    assert.equal(api.applyStreaming(state, { metadataOnly: true, step: 2, completed: true, partialToolCalls: [] }), true);
    assert.equal(api.applyStreaming(state, { metadataOnly: true, step: 1, completed: false, partialToolCalls: [] }), false);
    assert.equal(api.applyStreaming(state, { metadataOnly: true, step: 2, completed: false, partialToolCalls: [] }), false);
    assert.equal(state.streaming.step, 2);
    assert.equal(state.streaming.completed, true);
    assert.equal(api.applyStreaming(state, { metadataOnly: true, step: 3, completed: false, partialToolCalls: [{}] }), true);
    assert.equal(state.streaming.preparingTool, true);
});

test('对话任务卡在事件序号不变时也展示最新排队提示，取得名额后清除', () => {
    const api = harness(), state = api.create('run', 'session');
    const queued = feed('planning', 1);
    queued.run.modelQueueMessage = '模型请求正在排队，已等待 10 分 1 秒。';
    api.applyFeed(state, queued);
    assert.equal(api.summary(state), queued.run.modelQueueMessage);
    api.applyFeed(state, feed('planning', 1));
    assert.doesNotMatch(api.summary(state), /正在排队/);
});
