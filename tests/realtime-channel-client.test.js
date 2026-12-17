'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('耗时模型操作只提交一次，轮询支持短暂断网、旧服务返回及账号切换', async () => {
    const calls = [];
    let next;
    const sandbox = {
        console, URL, AbortController, Date, Response: globalThis.Response,
        setTimeout(fn, ms) { if (ms < 10000) Promise.resolve().then(fn); return 1; },
        clearTimeout() {},
        localStorage: { removeItem() {} },
        sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
        document: { cookie: 'pivot_csrf_token=test', addEventListener() {}, dispatchEvent() {} },
        window: { location: { origin: 'https://pivot.example.internal' }, Pivot: { legacy: {} } },
        fetch: async (url, options) => { calls.push([url, options.method || 'GET', options.headers.Prefer]); return next(); }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/config.js'), 'utf8'), sandbox);
    const { api, legacy } = sandbox.window.Pivot;
    legacy.currentUser = { id: 8 };
    const run = () => api.fetch('/api/models/123/capability-evidence', { method: 'POST', modelCheck: true });
    const accepted = () => globalThis.Response.json({ task: { id: 'task_a' } }, { status: 202 });
    const replies = [accepted, () => { throw new Error('连接断开'); }, () => globalThis.Response.json({ data: { status: 'working' } }),
        () => globalThis.Response.json({ data: { status: 'completed' } }), () => globalThis.Response.json({ items: ['ok'] })];
    next = () => replies.shift()();
    assert.deepEqual(await (await run()).json(), { items: ['ok'] });
    assert.equal(calls[0][2], 'respond-async');
    assert.deepEqual(calls.map(call => call[1]), ['POST', 'GET', 'GET', 'GET', 'GET']);
    next = () => globalThis.Response.json({ items: [] });
    assert.deepEqual(await (await run()).json(), { items: [] });
    next = () => { legacy.currentUser = { id: 9 }; return accepted(); };
    await assert.rejects(run(), /当前账号/);
    assert.equal(calls.length, 7);
});

test('渠道使用独立游标并在无消费者时不推进，重连携带已处理游标', () => {
    const sources = [];
    class Source {
        constructor(url) { this.url = url; this.handlers = {}; this.closed = false; sources.push(this); }
        addEventListener(type, handler) { this.handlers[type] = handler; }
        close() { this.closed = true; }
        emit(type, event) { this.handlers[type]?.(event); }
    }
    let api;
    const values = new Map();
    const context = { currentUser: { id: 42 }, currentSessionId: '', API_BASE: '/api', EventSource: Source,
        sessionStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
        document: { hidden: false, addEventListener() {} }, setTimeout, clearTimeout,
        window: { EventSource: Source, addEventListener() {}, Pivot: {
            moduleApi: () => ({}), exposeModule(_name, value) { api = value; }
        } } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/chat-task-controller.js'), 'utf8'), context);
    const stopPresentation = api.subscribe(() => {});
    sources[0].emit('connected', { data: JSON.stringify({ channelFeed: true }) });
    assert.equal(sources.length, 1);
    const received = [];
    const stopChannel = api.subscribe((type, event) => { if (type === 'agent.channel') received.push(event.data); }, { channel: true });
    assert.equal(sources[1].url, '/api/events/channels');
    sources[1].emit('channel.connected', { lastEventId: '7' });
    sources[0].emit('agent.channel', { data: '{"deliveryId":"4","body":"one"}' });
    sources[1].emit('agent.channel', { lastEventId: '8', data: '{"deliveryId":"4","body":"one"}' });
    assert.deepEqual(received, ['{"deliveryId":"4","body":"one"}']);
    assert.equal(values.get('pivot_channel_cursor_42'), '8');
    stopChannel();
    assert.equal(sources[1].closed, true);
    const stopAgain = api.subscribe(() => {}, { channel: true });
    assert.equal(sources[2].url, '/api/events/channels?after=8');
    sources[0].emit('connected', { data: '{}' });
    assert.equal(sources[2].closed, true);
    sources[0].emit('connected', { data: JSON.stringify({ channelFeed: true }) });
    assert.equal(sources[3].url, '/api/events/channels?after=8');
    const fail = api.subscribe(() => { throw new Error('消费者处理失败'); }, { channel: true });
    sources[3].emit('channel.connected', { lastEventId: '8' });
    sources[3].emit('agent.channel', { lastEventId: '9', data: '{"deliveryId":"5","body":"two"}' });
    assert.equal(sources[3].closed, true);
    assert.equal(values.get('pivot_channel_cursor_42'), '8');
    fail();
    stopAgain(); stopPresentation();
    assert.equal(sources[0].closed, true);
});

test('旧服务未声明独立渠道能力时不会建立新端点连接', () => {
    const sources = [];
    class Source {
        constructor(url) { this.url = url; this.handlers = {}; sources.push(this); }
        addEventListener(type, handler) { this.handlers[type] = handler; }
        close() {}
    }
    let api;
    const context = { currentUser: { id: 7 }, currentSessionId: '', API_BASE: '/api', EventSource: Source,
        sessionStorage: { getItem() {}, setItem() {} }, document: { hidden: false, addEventListener() {} }, setTimeout, clearTimeout,
        window: { EventSource: Source, addEventListener() {}, Pivot: { moduleApi: () => ({}), exposeModule(_name, value) { api = value; } } } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/chat-task-controller.js'), 'utf8'), context);
    const stop = api.subscribe(() => {}, { channel: true });
    sources[0].handlers.connected({ data: '{}' });
    assert.equal(sources.length, 1);
    stop();
});

test('EventSource 因 401 进入 CLOSED 状态时自动刷新令牌并重建实时连接', async () => {
    const sources = [];
    class Source {
        constructor(url) { this.url = url; this.handlers = {}; this.readyState = 1; this.closed = false; sources.push(this); }
        addEventListener(type, handler) { this.handlers[type] = handler; }
        close() { this.closed = true; this.readyState = 2; }
    }
    Source.CLOSED = 2;

    let api;
    let refreshCalls = 0;
    const docListeners = new Map();
    const context = {
        currentUser: { id: 9 },
        currentSessionId: '',
        API_BASE: '/api',
        EventSource: Source,
        sessionStorage: { getItem() {}, setItem() {} },
        document: { hidden: false, addEventListener(type, handler) { docListeners.set(type, handler); } },
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout() {},
        window: {
            EventSource: Source,
            addEventListener() {},
            Pivot: {
                api: {
                    refreshAccessToken: async () => { refreshCalls += 1; return true; }
                },
                moduleApi: () => ({}),
                exposeModule(_name, value) { api = value; }
            }
        }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/chat-task-controller.js'), 'utf8'), context);

    const stop = api.subscribe(() => {});
    assert.equal(sources.length, 1);
    sources[0].readyState = Source.CLOSED;
    sources[0].onerror({});
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(refreshCalls, 1, 'EventSource 永久关闭时应主动刷新访问令牌');
    assert.equal(sources.length, 2, '刷新成功后应自动重建 /api/events 实时连接');
    assert.equal(sources[1].url, '/api/events?channels=1');

    // 外部 apiFetch 刷新令牌后也应自动拉起已关闭的连接。
    sources[1].readyState = Source.CLOSED;
    docListeners.get('pivot:auth-refreshed')?.();
    assert.equal(sources.length, 3);
    stop();
});

test('config.js 在访问令牌临近过期前主动静默续期并广播刷新事件，跨标签已续期时直接复用', async () => {
    const timers = [];
    const dispatched = [];
    const fetchCalls = [];
    const now = Date.now();
    let meResponse = { authenticated: true, user: { id: 1 }, csrfToken: 'c1', tokenExpiresAt: now + 60 * 1000 };
    const sandbox = {
        console,
        URL,
        AbortController,
        Date,
        setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
        clearTimeout() {},
        localStorage: { getItem() { return null; }, removeItem() {} },
        sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
        document: { cookie: '', hidden: false, addEventListener() {}, dispatchEvent: event => { dispatched.push(event); } },
        window: {
            location: { origin: 'https://pivot.example.internal' },
            CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
            Pivot: {
                legacy: {},
                authSession: { run: fn => fn() }
            }
        },
        fetch: async (url, options = {}) => {
            fetchCalls.push({ url: String(url), method: options.method || 'GET' });
            if (String(url).endsWith('/auth/me')) {
                return { ok: true, status: 200, json: async () => meResponse, clone() { return this; } };
            }
            if (String(url).endsWith('/auth/refresh')) {
                const nextExp = Date.now() + 8 * 60 * 60 * 1000;
                meResponse = { authenticated: true, user: { id: 1 }, csrfToken: 'c2', tokenExpiresAt: nextExp };
                return { ok: true, status: 200, json: async () => ({ success: true, csrfToken: 'c2', tokenExpiresAt: nextExp }), clone() { return this; } };
            }
            return { ok: true, status: 200, json: async () => ({}), clone() { return this; } };
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../client/chat/config.js'), 'utf8'), sandbox);
    sandbox.window.Pivot.legacy.currentUser = { id: 1 };

    // 1. 预约到期前主动刷新 -> /auth/me 仍临近过期 -> 必须调用 /auth/refresh 并广播事件
    sandbox.window.Pivot.api.scheduleProactiveTokenRefresh(now + 60 * 1000);
    assert.equal(timers.length, 1);
    timers[0].fn();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetchCalls.filter(call => call.url.endsWith('/auth/refresh')).length, 1);
    assert.equal(dispatched.filter(ev => ev.type === 'pivot:auth-refreshed').length, 1);

    // 2. 另一页签已完成刷新（meResponse.tokenExpiresAt 已在 8 小时后）-> 再次主动刷新应复用而不重复调用 /auth/refresh
    await sandbox.window.Pivot.api.refreshAccessToken({ proactive: true });
    assert.equal(fetchCalls.filter(call => call.url.endsWith('/auth/refresh')).length, 1, '另一标签已续期时不得重复刷新');
});

test('切回前台且令牌已过期时先关闭旧 EventSource 完成续期再重连，且 apiFetch 先续期再发业务请求', async () => {
    const sources = [];
    class Source {
        constructor(url) { this.url = url; this.handlers = {}; this.readyState = 1; this.closed = false; sources.push(this); }
        addEventListener(type, handler) { this.handlers[type] = handler; }
        close() { this.closed = true; this.readyState = 2; }
    }
    Source.CLOSED = 2;

    let api;
    let nearExpiry = false;
    const events = [];
    const docListeners = new Map();
    const doc = { hidden: false, addEventListener(type, handler) { docListeners.set(type, handler); } };
    const context = {
        currentUser: { id: 12 },
        currentSessionId: '',
        API_BASE: '/api',
        EventSource: Source,
        sessionStorage: { getItem() {}, setItem() {} },
        document: doc,
        setTimeout: fn => { fn(); return 1; },
        clearTimeout() {},
        window: {
            EventSource: Source,
            addEventListener() {},
            Pivot: {
                api: {
                    isTokenNearExpiry: () => nearExpiry,
                    isTokenRefreshing: () => false,
                    refreshAccessToken: async () => {
                        events.push('refresh');
                        nearExpiry = false;
                        return true;
                    }
                },
                moduleApi: () => ({}),
                exposeModule(_name, value) { api = value; }
            }
        }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/chat-task-controller.js'), 'utf8'), context);

    const stop = api.subscribe(() => {});
    assert.equal(sources.length, 1);
    // 模拟休眠唤醒：令牌已过有效期，切回前台必须先关闭旧连接、先续期，再创建新 EventSource
    nearExpiry = true;
    doc.hidden = false;
    docListeners.get('visibilitychange')?.();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sources[0].closed, true, '唤醒发现令牌过期应先关闭旧 EventSource');
    assert.deepEqual(events, ['refresh']);
    assert.equal(sources.length, 2, '续期完成后应新建实时连接');
    stop();

    // 验证 config.js：令牌已过期时普通业务 apiFetch 必须先续期，再发送业务请求（不产生先 401 后重试）
    const order = [];
    let refreshed = false;
    const fetchSandbox = {
        console,
        URL,
        AbortController,
        Date,
        setTimeout: () => 1,
        clearTimeout() {},
        localStorage: { getItem() { return null; }, removeItem() {} },
        sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
        document: { cookie: '', hidden: false, addEventListener() {}, dispatchEvent() {} },
        window: {
            location: { origin: 'https://pivot.example.internal' },
            CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
            Pivot: { legacy: {} }
        },
        fetch: async url => {
            const target = String(url);
            order.push(target);
            if (target.endsWith('/auth/me')) {
                return { ok: true, status: 200, json: async () => ({ authenticated: false, hasRefreshToken: true }) };
            }
            if (target.endsWith('/auth/refresh')) {
                refreshed = true;
                return { ok: true, status: 200, json: async () => ({ csrfToken: 'c3', tokenExpiresAt: Date.now() + 3600_000 }), clone() { return this; } };
            }
            assert.equal(refreshed, true, '业务请求发出前必须已完成令牌续期');
            return { ok: true, status: 200, json: async () => ({ ok: true }), clone() { return this; } };
        }
    };
    vm.createContext(fetchSandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../client/chat/config.js'), 'utf8'), fetchSandbox);
    fetchSandbox.window.Pivot.legacy.currentUser = { id: 12 };
    fetchSandbox.window.Pivot.api.scheduleProactiveTokenRefresh(Date.now() - 1000);
    const res = await fetchSandbox.window.Pivot.api.fetch('/api/chat/sessions');
    assert.equal(res.status, 200);
    assert.deepEqual(order, ['/api/auth/me', '/api/auth/refresh', '/api/chat/sessions']);
});

test('跨标签页退出同步：同源其他标签页广播 logout 后立即断开实时连接并回到登录页', () => {
    const subscribers = [];
    const broadcasts = [];
    let detached = 0;
    let showedAuth = 0;
    const sandbox = {
        console,
        URL,
        AbortController,
        Date,
        setTimeout: () => 1,
        clearTimeout() {},
        localStorage: { getItem() { return null; }, removeItem() {} },
        sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
        document: { cookie: '', hidden: false, addEventListener() {}, dispatchEvent() {} },
        window: {
            location: { origin: 'https://pivot.example.internal' },
            Pivot: {
                legacy: {
                    showAuth: () => { showedAuth += 1; }
                },
                moduleApi: name => name === 'chat.tasks' ? { detachAll: () => { detached += 1; } } : {},
                authSession: {
                    run: fn => fn(),
                    broadcast: (type, extra) => broadcasts.push({ type, extra }),
                    subscribe: fn => { subscribers.push(fn); return () => {}; }
                }
            }
        },
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}), clone() { return this; } })
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../client/chat/config.js'), 'utf8'), sandbox);
    sandbox.window.Pivot.legacy.currentUser = { id: 18 };
    assert.equal(subscribers.length, 1);

    // 收到其他标签页的 logout 广播 -> 立刻清理本地会话与实时流，不再向外回环广播
    subscribers[0]({ type: 'logout', tabId: 'other-tab' });
    assert.equal(sandbox.window.Pivot.legacy.currentUser, null);
    assert.equal(showedAuth, 1);
    assert.equal(broadcasts.length, 0);
    assert.equal(detached, 0);
});
