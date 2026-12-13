'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Response } = globalThis;

const source = fs.readFileSync(path.join(__dirname, '../client/chat/local-helper.js'), 'utf8');

function fixture() {
    let api, pairId = 0;
    const listeners = {};
    const requests = [];
    const storage = new Map();
    const route = {
        touch: () => Response.json({}),
        revoke: () => Response.json({ revoked: 1 }),
        pairings: () => Response.json({ id: String(++pairId), binding: '测试绑定' })
    };
    vm.runInNewContext(source, {
        API_BASE: '/api',
        apiFetch: async (url, options) => {
            const name = url.split('/').at(-1);
            requests.push({ name, options });
            return route[name](options);
        },
        window: {
            Pivot: { legacy: { currentUser: { id: 1 } }, exposeModule(_name, value) { api = value; } },
            setInterval() {},
            addEventListener(name, callback) { listeners[name] = callback; }
        },
        document: { hidden: false, addEventListener(name, callback) { listeners[name] = callback; } },
        sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }
    });
    return { api, listeners, requests, route, saved: () => JSON.parse(storage.get('pivot_web_helper_1') || 'null') };
}

function invalidPair() {
    return Response.json({ code: 'LOCAL_HELPER_PAIR_INVALID' }, { status: 403 });
}

function createDeferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

test('续期遇到网络、限流或服务错误时保留配对，恢复在线后继续续期', async () => {
    const { api, listeners, route, requests, saved } = fixture();
    const pair = await api.create();
    for (const failure of [
        () => { throw new TypeError('测试网络中断'); },
        () => Response.json({}, { status: 429 }),
        () => new Response('服务暂不可用', { status: 503 }),
        () => Response.json({ code: 'CSRF_INVALID' }, { status: 403 })
    ]) {
        route.touch = failure;
        const status = await api.status();
        assert.equal(status.available, false);
        assert.match(status.message, /暂时无法读取/);
        assert.equal(saved().id, pair.id);
    }
    route.touch = () => Response.json({});
    const before = requests.length;
    listeners.online();
    assert.equal(await api.touch(), true);
    assert.equal(requests.length, before + 1);
    assert.equal(saved().id, pair.id);
});

test('旧续期的明确失效响应不能删除重配记录，当前配对失效时才清理', async () => {
    const { api, route, saved } = fixture();
    await api.create();
    const pending = createDeferred();
    route.touch = () => pending.promise;
    const oldTouch = api.touch();
    const fresh = await api.create();
    pending.resolve(invalidPair());
    assert.equal(await oldTouch, false);
    assert.equal(saved().id, fresh.id);
    route.touch = invalidPair;
    assert.equal(await api.touch(), false);
    assert.equal(saved(), null);
});

test('迟到的撤销响应只移除发起撤销时的配对', async () => {
    const { api, route, saved } = fixture();
    await api.create();
    const pending = createDeferred();
    route.revoke = () => pending.promise;
    const revoking = api.revoke();
    const fresh = await api.create();
    pending.resolve(Response.json({ revoked: 1 }));
    await revoking;
    assert.equal(saved().id, fresh.id);
});
