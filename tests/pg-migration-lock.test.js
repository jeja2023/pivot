const test = require('node:test');
const assert = require('node:assert/strict');
const { getPgPool } = require('../server/db/pg-connection');
const { runMigrationsPg } = require('../server/db/migrate');
const { withPgInitializationLock } = require('../server/db/initialization-lock');
const { Pool } = require('pg');

test('服务入口在等待主库初始化之前接管停止信号，取消启动不会再监听端口', { skip: !process.env.PG_TEST_SCHEMA }, async () => {
    const { execFile } = require('node:child_process');
    const run = require('node:util').promisify(execFile);
    await withPgInitializationLock(async () => {
        // 子进程使用当前隔离库。用进程事件在 Windows 和 Linux 上模拟相同的停止时机。
        const entry = `
            const { initPromise } = require('./server/index');
            initPromise.then(result => { if (result?.server) process.exit(2); });
            if (!process.emit('SIGTERM')) process.exit(3);
        `;
        const { stdout } = await run(process.execPath, ['-e', entry], {
            cwd: require('node:path').resolve(__dirname, '..'),
            env: { ...process.env, PIVOT_TEST_PG_SYNC: 'false', LOG_LEVEL: 'info' },
            windowsHide: true, timeout: 30000, killSignal: 'SIGKILL'
        });
        assert.match(stdout, /正在取消服务启动/);
        assert.match(stdout, /PostgreSQL 连接池已关闭/);
        assert.doesNotMatch(stdout, /服务已启动|服务器启动失败/);
    });
});

test('启动停止时立即中断等待初始化锁的连接，不执行初始化且只关闭一次', async () => {
    const controller = new AbortController();
    let notify, rejectQuery, closed = 0;
    const waiting = new Promise(resolve => { notify = resolve; });
    const client = {
        async connect() {},
        async query(sql) {
            assert.match(sql, /pg_try_advisory_lock/);
            notify();
            return new Promise((_, reject) => { rejectQuery = reject; });
        },
        async end() { closed++; rejectQuery(new Error('连接已断开')); }
    };
    const startup = withPgInitializationLock(() => assert.fail('取消后不应开始初始化'), {
        pool: {}, createClient: () => client, signal: controller.signal
    });
    await waiting;
    controller.abort();
    assert.equal(closed, 1);
    await assert.rejects(startup, error => error === controller.signal.reason);
    assert.equal(closed, 1);
});

test('初始化锁被占用时可以取消本地重试，不在数据库留下阻塞查询', async () => {
    const controller = new AbortController();
    let attempts = 0, closed = 0;
    const client = {
        async connect() {},
        async query(sql) {
            assert.match(sql, /pg_try_advisory_lock/);
            attempts++;
            return { rows: [{ acquired: false }] };
        },
        async end() { closed++; }
    };
    const startup = withPgInitializationLock(() => assert.fail('未取得锁'), {
        pool: {}, createClient: () => client, signal: controller.signal
    });
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(startup, error => error === controller.signal.reason);
    assert.equal(attempts, 1);
    assert.equal(closed, 1);
});

test('已取得初始化锁时，停止信号不会提前释放保护迁移的连接', async () => {
    const controller = new AbortController();
    let closed = false;
    const client = {
        async connect() {},
        async query() { return { rows: [{ acquired: true }] }; },
        async end() { closed = true; }
    };
    await withPgInitializationLock(async () => {
        controller.abort();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(closed, false);
    }, { pool: {}, createClient: () => client, signal: controller.signal });
    assert.equal(closed, true);
});

test('停止时提交当前迁移并保留下一项供重启执行', { skip: !process.env.DATABASE_URL }, async () => {
    const pool = getPgPool();
    const controller = new AbortController();
    const id = `test_shutdown_${process.pid}_${Date.now()}`;
    const calls = [];
    const migrations = [
        { id: id + '_1', async upPg() { calls.push(1); controller.abort(); } },
        { id: id + '_2', async upPg() { calls.push(2); } }
    ];
    try {
        await assert.rejects(runMigrationsPg({ pool, migrations, signal: controller.signal }), { name: 'AbortError' });
        assert.deepEqual(calls, [1]);
        assert.deepEqual(await runMigrationsPg({ pool, migrations }), [id + '_2']);
        assert.deepEqual(calls, [1, 2]);
    } finally {
        await pool.query('DELETE FROM schema_migrations WHERE id IN ($1, $2)', migrations.map(item => item.id));
    }
});

test('并发迁移在同一 schema 串行执行，已登记的迁移只运行一次', { skip: !process.env.DATABASE_URL }, async () => {
    const id = `test_lock_${process.pid}_${Date.now()}`;
    let executions = 0;
    const migration = { id, async upPg(client) { executions += 1; await client.query('SELECT pg_sleep(0.15)'); } };
    const pool = getPgPool();
    try {
        const results = await Promise.all([
            runMigrationsPg({ pool, migrations: [migration] }),
            runMigrationsPg({ pool, migrations: [migration] })
        ]);
        assert.equal(executions, 1);
        assert.equal(results.flat().filter(value => value === id).length, 1);
    } finally {
        await pool.query('DELETE FROM schema_migrations WHERE id = $1', [id]);
    }
});

test('表结构与种子初始化在同一 schema 跨连接串行，异常后可再次进入', { skip: !process.env.DATABASE_URL }, async () => {
    let active = 0;
    let maximum = 0;
    const operation = async () => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise(resolve => setTimeout(resolve, 80));
        active -= 1;
    };
    await Promise.all([withPgInitializationLock(operation), withPgInitializationLock(operation)]);
    assert.equal(maximum, 1);
    await assert.rejects(withPgInitializationLock(async () => { throw new Error('初始化失败'); }), /初始化失败/);
    await withPgInitializationLock(operation);
    assert.equal(active, 0);
    const singleConnectionPool = new Pool({ ...getPgPool().options, max: 1 });
    try {
        await withPgInitializationLock(() => singleConnectionPool.query('SELECT 1'), { pool: singleConnectionPool });
    } finally {
        await singleConnectionPool.end();
    }
});
