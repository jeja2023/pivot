'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { aiSemaphore, ConcurrencySemaphore } = require('../server/services/concurrency');
const { acquireModelCapacity, acquireModelSlot, getModelEndpointRuntimeStatus } = require('../server/services/model-runtime');
const { trackModelRequest, listModelRequests, taskQueueMessage } = require('../server/services/model-request-monitor');
const { callModelJson } = require('../server/services/agent-model');
const { callModelTextWithBudget } = require('../server/services/model-text-call');
const { RUNTIME_SETTING_DEFINITION_BY_KEY: definitions } = require('../server/services/runtime-settings-defs');

const user = { id: 3031, username: 'queue_test' };
const taskId = 'task_queue_1';
const main = { id: 9141, model_name: 'qwen', url: 'http://127.0.0.1:19211/v1', max_concurrent: 1 };
const other = { id: 9142, model_name: 'other', url: 'http://127.0.0.1:19212/v1', max_concurrent: 1 };
const messages = [{ role: 'user', content: '排队验证' }];

function controlled(t, timeout = 900000) {
    const before = aiSemaphore.getStatus();
    aiSemaphore.updateLimits({ maxConcurrent: 1, maxQueueSize: 8, queueTimeoutMs: timeout });
    t.after(() => {
        aiSemaphore.updateLimits({ maxConcurrent: before.max, maxQueueSize: before.maxQueue, queueTimeoutMs: before.queueTimeoutMs });
        assert.equal(aiSemaphore.getStatus().queued, 0);
        assert.equal(aiSemaphore.getStatus().active, 0);
        assert.equal(listModelRequests().total, 0);
    });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
}

test('全局名额不足时只中止可让位的压缩，后台请求不抢占，不提前归还名额', async t => {
    controlled(t);
    const yieldController = new AbortController();
    const release = await acquireModelCapacity(main, { signal: yieldController.signal, queueClass: 'background', yieldController });
    const background = new AbortController();
    const second = acquireModelCapacity(other, { signal: background.signal, queueClass: 'background' });
    assert.equal(yieldController.signal.aborted, false);
    const foreground = acquireModelCapacity(other);
    assert.ok(yieldController.signal.aborted);
    assert.equal(aiSemaphore.getStatus().queued, 2);
    assert.equal(aiSemaphore.getStatus().active, 1);
    release();
    const done = await foreground;
    assert.equal(aiSemaphore.getStatus().backgroundQueued, 1);
    done();
    (await second)();
    assert.equal(aiSemaphore.yieldControllers.size, 0);
});

test('交互排队内置 15 分钟，切换到端点后只使用全局剩余时间', async t => {
    assert.equal(definitions.ai_queue_timeout_ms.defaultValue, 900000);
    assert.equal(definitions.model_endpoint_queue_timeout_ms.defaultValue, 900000);
    controlled(t);
    const free = await acquireModelSlot(main);
    await aiSemaphore.acquire();
    const seen = [];
    const pending = acquireModelCapacity(main, { signal: new AbortController().signal,
        onQueued: (scope, info) => seen.push([scope, info.queueTimeoutMs]) });
    const rejected = assert.rejects(pending, { code: 'AI_QUEUE_TIMEOUT' });
    try {
        t.mock.timers.tick(899500);
        aiSemaphore.release();
        await turn();
        assert.deepEqual(seen, [['global', 900000], ['endpoint', 500]]);
        assert.equal(aiSemaphore.getStatus().active, 0);
        t.mock.timers.tick(500);
        await rejected;
    } finally { free(); }
});

test('PPT、智能体及批处理在全局队列等待一天仍可取消，清理后不会迟到发包', async t => {
    controlled(t);
    await aiSemaphore.acquire();
    try {
        for (const [source, agent] of [['ppt_page', true], ['agent_planner', true], ['agent_llm_node', true],
            ['presentation_outline', false], ['presentation_storyline', false], ['knowledge_evaluation', false],
            ['data_analysis_semantic_batch', false], ['knowledge_wiki_compile', false]]) {
            const controller = new AbortController();
            const options = { signal: controller.signal, user, source, taskId, page: 8 };
            const result = agent ? callModelJson(main, messages, options)
                : callModelTextWithBudget({ ...options, modelCfg: main, messages });
            const cancelled = assert.rejects(result, { code: 'REQUEST_ABORTED' });
            t.mock.timers.tick(86400000);
            assert.equal(listModelRequests().rows[0].queueClass, 'background', source);
            assert.equal(aiSemaphore.getStatus().queued, 1);
            assert.match(taskQueueMessage(user, taskId), /正在排队/);
            assert.equal(taskQueueMessage({ id: 17 }, taskId), '');
            assert.equal(taskQueueMessage(user, 'other'), '');
            controller.abort();
            await cancelled;
            assert.equal(taskQueueMessage(user, taskId), '');
        }
    } finally { aiSemaphore.release(); }
});

test('长队列让出全局名额给空闲端点，重新取得名额后继续，不超发也不重复释放', async t => {
    controlled(t, 1000);
    const held = await acquireModelSlot(main);
    const monitored = trackModelRequest(main, { user, source: 'ppt_page', page: 7, taskId });
    const waiting = acquireModelCapacity(main, monitored);
    await turn();
    assert.equal(listModelRequests().rows[0].stage, 'endpoint');
    assert.equal(aiSemaphore.getStatus().active, 0);
    t.mock.timers.tick(86400001);
    assert.match(taskQueueMessage(user, taskId), /第 7 页/);
    const releaseOther = await acquireModelCapacity(other);
    held();
    await turn();
    assert.equal(listModelRequests().rows[0].stage, 'global');
    assert.equal(aiSemaphore.getStatus().active, 1);
    assert.equal(aiSemaphore.getStatus().queued, 1);
    t.mock.timers.tick(86400001);
    releaseOther();
    const release = await waiting;
    assert.equal(listModelRequests().rows[0].stage, 'preparing');
    assert.equal(taskQueueMessage(user, taskId), '');
    assert.equal(aiSemaphore.getStatus().active, 1);
    release();
    release();
    monitored.finish();
    assert.equal(getModelEndpointRuntimeStatus([main, other]).every(row => row.concurrency.active === 0), true);
});

test('辅助调用排队保留原信号预算，切换队列不延长，也不被更短的交互时限中断', async t => {
    controlled(t, 1000);
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 120000);
    const aux = trackModelRequest(main, { signal: controller.signal, user, source: 'chat_title' });
    assert.equal(aux.queueClass, 'auxiliary');
    await aiSemaphore.acquire();
    const free = await acquireModelSlot(main);
    const pending = assert.rejects(acquireModelCapacity(main, aux), { code: 'REQUEST_ABORTED' });
    try {
        t.mock.timers.tick(119000);
        assert.equal(aiSemaphore.getStatus().queued, 1);
        aiSemaphore.release();
        await turn();
        assert.equal(listModelRequests().rows[0].stage, 'endpoint');
        t.mock.timers.tick(1000);
        await pending;
        assert.equal(aux.signal.aborted, true);
    } finally { clearTimeout(deadline); free(); aux.finish(); }
});

test('后台持续排队仍遵守容量、熔断和显式取消，普通非模型信号量仍有时限', async t => {
    controlled(t);
    const gate = new ConcurrencySemaphore({ maxConcurrent: 1, maxQueueSize: 1, queueTimeoutMs: 1000 });
    const options = { signal: new AbortController().signal, waitForSignal: true };
    await gate.acquire();
    const cancelled = assert.rejects(gate.acquire(options), { code: 'AI_ENDPOINT_CIRCUIT_OPEN' });
    await assert.rejects(gate.acquire(options), { code: 'AI_QUEUE_FULL' });
    t.mock.timers.tick(900000);
    assert.equal(gate.getStatus().queued, 1);
    gate.rejectQueuedRequests('端点已熔断', 'AI_ENDPOINT_CIRCUIT_OPEN');
    await cancelled;
    const bounded = assert.rejects(gate.acquire({ signal: options.signal }), { code: 'AI_QUEUE_TIMEOUT' });
    t.mock.timers.tick(1000);
    await bounded;
    gate.release();
});

test('等待端点后重新排队时取消，会归还已取得的模型与端点名额', async t => {
    controlled(t);
    const free = await acquireModelSlot(main);
    const controller = new AbortController();
    const pending = acquireModelCapacity(main, { signal: controller.signal, queueClass: 'background' });
    const rejected = assert.rejects(pending, { code: 'REQUEST_ABORTED' });
    await turn();
    const releaseOther = await acquireModelCapacity(other);
    free();
    await turn();
    assert.equal(aiSemaphore.getStatus().queued, 1);
    controller.abort();
    await rejected;
    assert.equal(aiSemaphore.getStatus().active, 1);
    assert.equal(aiSemaphore.getStatus().queued, 0);
    const endpoint = getModelEndpointRuntimeStatus([main, other]).find(item => item.models.some(model => model.id === main.id));
    assert.equal(endpoint.concurrency.active, 0);
    assert.equal(endpoint.models[0].concurrency.active, 0);
    releaseOther();
});

test('较短的任务等待预算优先于后台策略，信号量的队列容量不能被无时限等待绕开', async t => {
    controlled(t);
    await aiSemaphore.acquire();
    try {
        const pending = assert.rejects(acquireModelCapacity(main, {
            signal: new AbortController().signal, queueClass: 'background', timeoutMs: 2000
        }), { code: 'AI_QUEUE_TIMEOUT' });
        t.mock.timers.tick(2000);
        await pending;
        assert.equal(aiSemaphore.getStatus().queued, 0);
    } finally { aiSemaphore.release(); }
});

test('调度延迟时不会把已超过截止时间的交互请求放行', async t => {
    controlled(t);
    const gate = new ConcurrencySemaphore({ maxConcurrent: 1, queueTimeoutMs: 1000 });
    await gate.acquire();
    const expired = assert.rejects(gate.acquire(), { code: 'AI_QUEUE_TIMEOUT' });
    t.mock.timers.setTime(Date.now() + 1200);
    gate.release();
    await expired;
    assert.equal(gate.getStatus().active, 0);
    assert.equal(gate.getStatus().queued, 0);
});
