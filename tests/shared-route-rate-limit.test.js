const test = require('node:test');
const assert = require('node:assert/strict');
const { createRateLimitStore } = require('../server/services/rate-limit-store');

test('独立限流存储实例共享计数并隔离不同路由', { skip: !process.env.DATABASE_URL }, async () => {
    const prefix = `test:${process.pid}:${Date.now()}`;
    const a = createRateLimitStore(prefix);
    const b = createRateLimitStore(prefix);
    const other = createRateLimitStore(`${prefix}:other`);
    a.init({ windowMs: 60000 }); b.init({ windowMs: 60000 }); other.init({ windowMs: 60000 });
    try {
        assert.equal((await a.increment('user_1')).totalHits, 1);
        assert.equal((await b.increment('user_1')).totalHits, 2);
        assert.equal((await other.increment('user_1')).totalHits, 1);
        assert.equal((await b.increment('user_2')).totalHits, 1);
    } finally {
        await a.resetKey('user_1'); await a.resetKey('user_2'); await other.resetKey('user_1');
    }
});

test('跨自然分钟边界的连续请求保持在同一限流窗口内计数，超窗后重置', async () => {
    const dbClientPath = require.resolve('../server/db/client');
    const storePath = require.resolve('../server/services/rate-limit-store');
    const originalDb = require.cache[dbClientPath];
    const originalStore = require.cache[storePath];
    const originalNow = Date.now;
    const rows = new Map();
    let fakeNow = 1_700_000_039_995; // 距离下一个 60s 整分钟边界仅差 5ms

    try {
        Date.now = () => fakeNow;
        require.cache[dbClientPath] = {
            id: dbClientPath,
            filename: dbClientPath,
            loaded: true,
            exports: {
                query: async (_sql, [key, windowStart, resetAt]) => {
                    const existing = rows.get(key);
                    const next = !existing || existing.reset_at_ms <= windowStart
                        ? { window_start_ms: windowStart, reset_at_ms: resetAt, hits: 1 }
                        : { window_start_ms: existing.window_start_ms, reset_at_ms: existing.reset_at_ms, hits: existing.hits + 1 };
                    rows.set(key, next);
                    return [{ hits: next.hits, reset_at_ms: next.reset_at_ms }];
                },
                execute: async () => 0
            }
        };
        delete require.cache[storePath];
        const { createRateLimitStore: createMockStore } = require('../server/services/rate-limit-store');
        const a = createMockStore('boundary');
        const b = createMockStore('boundary');
        a.init({ windowMs: 60_000 });
        b.init({ windowMs: 60_000 });

        assert.equal((await a.increment('user_1')).totalHits, 1);
        fakeNow += 20; // 跨越 60s 整分钟边界
        assert.equal((await b.increment('user_1')).totalHits, 2);
        fakeNow += 60_000; // 真正超过首击后 60s 窗口
        assert.equal((await b.increment('user_1')).totalHits, 1);
    } finally {
        Date.now = originalNow;
        if (originalDb) require.cache[dbClientPath] = originalDb;
        else delete require.cache[dbClientPath];
        if (originalStore) require.cache[storePath] = originalStore;
        else delete require.cache[storePath];
    }
});
