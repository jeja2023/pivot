'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');
const { getPgPool } = require('./pg-connection');

const INITIALIZATION_LOCK_TIMEOUT_MS = 10 * 60 * 1000;

async function acquireInitializationLock(client, signal) {
    // PostgreSQL 等锁时可能无法及时发现客户端断开。短查询之间在本地等待，保留原有十分钟上限。
    const deadline = Date.now() + INITIALIZATION_LOCK_TIMEOUT_MS;
    while (Date.now() < deadline) {
        signal?.throwIfAborted();
        const result = await client.query("SELECT pg_try_advisory_lock(hashtext('pivot:initialization'), hashtext(current_schema())) AS acquired");
        if (result.rows[0].acquired) return;
        const remaining = deadline - Date.now();
        if (remaining > 0) await delay(Math.min(500, remaining), undefined, { signal });
    }
    throw new Error('等待数据库初始化锁超时，请检查其他实例是否仍在升级后重试。');
}

async function withPgInitializationLock(operation, { pool = getPgPool(), createClient = options => new Client(options), signal } = {}) {
    signal?.throwIfAborted();
    // 独立连接只持有会话锁，不占用应用连接池；连接池大小为 1 时也能完成初始化。
    const client = createClient(pool.options);
    let closing;
    const close = () => closing ??= client.end();
    // 仅在等待锁时可断开独立连接。进入初始化后必须持锁至操作结束。
    const cancelWait = () => { close().catch(() => {}); };
    try {
        await client.connect();
        signal?.throwIfAborted();
        signal?.addEventListener('abort', cancelWait, { once: true });
        try {
            await acquireInitializationLock(client, signal);
        } catch (err) {
            signal?.throwIfAborted();
            throw err;
        } finally {
            signal?.removeEventListener('abort', cancelWait);
        }
        signal?.throwIfAborted();
        return await operation();
    } finally {
        await close();
    }
}

module.exports = { withPgInitializationLock };
