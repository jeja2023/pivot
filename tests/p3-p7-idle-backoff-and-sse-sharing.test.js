'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createDatabasePoll } = require('../server/services/database-poll');
const { createSkillReleaseBreakerRunner } = require('../server/services/agent-skill-breaker');
const { createWorkflowReleaseBreakerRunner } = require('../server/services/agent-workflow-breaker');
const { createMemoryOutcomeMetricsRunner } = require('../server/services/long-term-memory/memory-outcome-metrics');
const { createKnowledgeGraphMaintenanceRunner } = require('../server/services/knowledge-graph');

const root = path.resolve(__dirname, '..');

test('P3: createDatabasePoll 支持连续空闲指数退避、有任务复位、wake 唤醒与强制执行', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
    let calls = 0;
    let nextResult = 0;
    const poll = createDatabasePoll(
        async () => { calls += 1; return nextResult; },
        () => {},
        () => ({ max: 10, total: 2, idle: 2, busy: 0, waiting: 0 }),
        { idleBackoff: { baseMs: 1000, maxMs: 8000, idleThreshold: 2, isIdle: v => !v } }
    );

    // 第 1 次空闲未达阈值，不退避。
    await poll.tick();
    assert.equal(calls, 1);
    assert.equal(poll.ready(), true);

    // 第 2 次空闲达到阈值，退避 1000ms。
    await poll.tick();
    assert.equal(calls, 2);
    assert.equal(poll.ready(), false);
    await poll.tick();
    assert.equal(calls, 2);

    // 推进 1000ms 后执行第 3 次空闲，退避翻倍至 2000ms。
    t.mock.timers.tick(1000);
    await poll.tick();
    assert.equal(calls, 3);
    t.mock.timers.tick(1999);
    await poll.tick();
    assert.equal(calls, 3);

    // wake() 立即解除退避，有任务返回后彻底复位。
    nextResult = 1;
    poll.wake();
    assert.equal(poll.ready(), true);
    await poll.tick();
    assert.equal(calls, 4);
    assert.equal(poll.ready(), true);

    // 进入退避后，tick({ force: true }) 可立即执行。
    nextResult = 0;
    await poll.tick();
    await poll.tick();
    assert.equal(poll.ready(), false);
    await poll.tick({ force: true });
    assert.equal(calls, 7);
});

test('P3: 四个全局后台巡检器支持跨实例咨询锁，锁忙时安全跳过且不执行扫描', async () => {
    const busyLock = async () => ({ skipped: true, reason: 'lock_busy' });
    const acquiredKeys = [];
    const okLock = async (key, op) => { acquiredKeys.push(key); return { skipped: false, value: await op() }; };

    let skillRuns = 0;
    const skillBusy = createSkillReleaseBreakerRunner({ sweep: async () => { skillRuns += 1; }, advisoryLock: busyLock });
    await skillBusy.tick();
    assert.equal(skillRuns, 0);
    const skillOk = createSkillReleaseBreakerRunner({ sweep: async () => { skillRuns += 1; }, advisoryLock: okLock });
    await skillOk.tick();
    assert.equal(skillRuns, 1);

    let wfRuns = 0;
    const wfBusy = createWorkflowReleaseBreakerRunner({ read: async () => { wfRuns += 1; return []; }, advisoryLock: busyLock });
    await wfBusy.tick();
    assert.equal(wfRuns, 0);
    const wfOk = createWorkflowReleaseBreakerRunner({ read: async () => { wfRuns += 1; return []; }, advisoryLock: okLock });
    await wfOk.tick();
    assert.equal(wfRuns, 1);

    let memRuns = 0;
    const memBusy = createMemoryOutcomeMetricsRunner({ deps: { query: async () => { memRuns += 1; return []; } }, advisoryLock: busyLock, logger: { warn() {} } });
    await memBusy.runOnce();
    assert.equal(memRuns, 0);
    const memOk = createMemoryOutcomeMetricsRunner({ deps: { query: async () => { memRuns += 1; return []; } }, advisoryLock: okLock, logger: { warn() {} } });
    await memOk.runOnce();
    assert.equal(memRuns, 1);

    let graphRuns = 0;
    const graphBusy = createKnowledgeGraphMaintenanceRunner({ deps: { execute: async () => { graphRuns += 1; return 0; } }, advisoryLock: busyLock, logger: { warn() {} } });
    await graphBusy.runOnce();
    assert.equal(graphRuns, 0);
    const graphOk = createKnowledgeGraphMaintenanceRunner({ deps: { execute: async () => { graphRuns += 1; return 0; } }, advisoryLock: okLock, logger: { warn() {} } });
    await graphOk.runOnce();
    assert.equal(graphRuns, 1);

    assert.deepEqual(acquiredKeys, [
        'skill_release_breaker',
        'workflow_release_breaker',
        'memory_outcome_metrics',
        'knowledge_graph_gc'
    ]);
});

test('P3: agent-queue 与 chat-turn-ledger 租约续期定时器具备防重入守卫', () => {
    const queueSrc = fs.readFileSync(path.join(root, 'server/services/agent-queue.js'), 'utf8');
    const ledgerSrc = fs.readFileSync(path.join(root, 'server/services/chat-turn-ledger.js'), 'utf8');
    assert.match(queueSrc, /let renewing = false;[\s\S]*if \(renewing\) return;[\s\S]*finally \{\s*renewing = false;\s*\}/);
    assert.match(ledgerSrc, /let renewingTurn = false;[\s\S]*if \(renewingTurn \|\| turn\.releasing \|\| turn\.status !== 'processing'\) return;[\s\S]*\.finally\(\(\) => \{ renewingTurn = false; \}\)/);
});

test('P7: 多标签页通过 BroadcastChannel 共享单一 SSE 连接、按需代开渠道流并支持主标签退出故障切换', async () => {
    const busPeers = new Map();
    class MockBroadcastChannel {
        constructor(name) {
            this.name = name;
            this.onmessage = null;
            if (!busPeers.has(name)) busPeers.set(name, new Set());
            busPeers.get(name).add(this);
        }
        postMessage(data) {
            const peers = busPeers.get(this.name) || new Set();
            for (const peer of peers) {
                if (peer === this || typeof peer.onmessage !== 'function') continue;
                peer.onmessage({ data: JSON.parse(JSON.stringify(data)) });
            }
        }
        close() {
            busPeers.get(this.name)?.delete(this);
        }
    }

    function createTab(userId) {
        const sources = [];
        const winListeners = new Map();
        const intervals = [];
        const timeouts = [];
        class Source {
            constructor(url) {
                this.url = url;
                this.handlers = {};
                this.readyState = 1;
                this.closed = false;
                sources.push(this);
            }
            addEventListener(type, handler) { this.handlers[type] = handler; }
            close() { this.closed = true; this.readyState = 2; }
            emit(type, event) { this.handlers[type]?.(event); }
        }
        Source.CLOSED = 2;

        let api;
        const storage = new Map();
        const context = {
            currentUser: { id: userId },
            currentSessionId: '',
            API_BASE: '/api',
            Date,
            Math,
            EventSource: Source,
            BroadcastChannel: MockBroadcastChannel,
            sessionStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
            document: { hidden: false, addEventListener() {} },
            setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timeouts.push(entry); return entry; },
            clearTimeout: entry => { if (entry) entry.cleared = true; },
            setInterval: (fn, ms) => { const entry = { fn, ms, cleared: false }; intervals.push(entry); return entry; },
            clearInterval: entry => { if (entry) entry.cleared = true; },
            window: {
                EventSource: Source,
                BroadcastChannel: MockBroadcastChannel,
                setInterval: (fn, ms) => { const entry = { fn, ms, cleared: false }; intervals.push(entry); return entry; },
                clearInterval: entry => { if (entry) entry.cleared = true; },
                addEventListener(type, handler) { winListeners.set(type, handler); },
                Pivot: {
                    moduleApi: () => ({}),
                    exposeModule(_name, value) { api = value; }
                }
            }
        };
        vm.runInNewContext(fs.readFileSync(path.join(root, 'client/chat/chat-task-controller.js'), 'utf8'), context);
        return {
            api,
            sources,
            winListeners,
            flushTimeouts() {
                while (timeouts.length) {
                    const entry = timeouts.shift();
                    if (!entry.cleared) entry.fn();
                }
            }
        };
    }

    const tab1 = createTab(88);
    const tab2 = createTab(88);
    const otherUserTab = createTab(99);

    const events1 = [];
    const events2 = [];
    const eventsOther = [];

    // 标签 1 先启动并当选主标签。
    const stop1 = tab1.api.subscribe((type, ev) => events1.push([type, ev?.data]));
    tab1.flushTimeouts();
    assert.equal(tab1.sources.length, 1);
    assert.equal(tab1.sources[0].url, '/api/events?channels=1');
    tab1.sources[0].emit('connected', { data: JSON.stringify({ channelFeed: true }) });

    // 同账号标签 2 启动后收到主标签应答，转为从标签，零新建 EventSource。
    const stop2 = tab2.api.subscribe((type, ev) => events2.push([type, ev?.data]), { channel: true });
    tab2.flushTimeouts();
    assert.equal(tab2.sources.length, 0, '从标签不应额外打开 EventSource');
    // 从标签需要渠道流，主标签应按需代开 /api/events/channels。
    assert.equal(tab1.sources.length, 2);
    assert.equal(tab1.sources[1].url, '/api/events/channels');

    // 不同账号标签 3 完全隔离，独立当选自己的主标签，且不接收账号 88 的广播事件。
    const stopOther = otherUserTab.api.subscribe((type, ev) => eventsOther.push([type, ev?.data]));
    otherUserTab.flushTimeouts();
    assert.equal(otherUserTab.sources.length, 1);

    // 主标签收到业务事件和渠道事件时，从标签同步收到转发，不同账号不泄露。
    tab1.sources[0].emit('chat.session_title', { data: '{"sessionId":1,"title":"汇总"}' });
    tab1.sources[1].emit('channel.connected', { lastEventId: '10' });
    tab1.sources[1].emit('agent.channel', { lastEventId: '11', data: '{"deliveryId":"d1","body":"通知"}' });
    assert.ok(events2.some(([type, data]) => type === 'chat.session_title' && data.includes('汇总')));
    assert.ok(events2.some(([type, data]) => type === 'agent.channel' && data.includes('通知')));
    assert.equal(eventsOther.some(([type]) => type === 'chat.session_title' || type === 'agent.channel'), false);

    // 主标签触发 pagehide 释放领导权，从标签自动接管打开 SSE 连接。
    tab1.winListeners.get('pagehide')?.();
    tab2.flushTimeouts();
    assert.equal(tab1.sources[0].closed, true);
    assert.equal(tab1.sources[1].closed, true);
    assert.equal(tab2.sources.length, 1, '主标签退出后从标签应自动接管并建立 SSE 连接');
    assert.equal(tab2.sources[0].url, '/api/events?channels=1');

    stop1();
    stop2();
    stopOther();
});
