'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ConcurrencySemaphore } = require('../server/services/concurrency');
const { withPgAdvisoryJobLock } = require('../server/services/maintenance');
const { assertArtifactSources } = require('../server/services/artifact-source-access');

test('P5: ConcurrencySemaphore 优先调度交互队列并统计分队列长度', async () => {
    const sem = new ConcurrencySemaphore({ maxConcurrent: 1, maxQueueSize: 4, queueTimeoutMs: 5000 });
    await sem.acquire({ queueClass: 'interactive' });

    const order = [];
    const bg1 = sem.acquire({ queueClass: 'background' }).then(() => order.push('bg1'));
    const aux1 = sem.acquire({ queueClass: 'auxiliary' }).then(() => order.push('aux1'));
    const fg1 = sem.acquire({ queueClass: 'interactive' }).then(() => order.push('fg1'));

    const status = sem.getStatus();
    assert.equal(status.queued, 3);
    assert.equal(status.interactiveQueued, 1);
    assert.equal(status.backgroundQueued, 2);

    sem.release();
    await fg1;
    sem.release();
    await bg1;
    sem.release();
    await aux1;
    sem.release();

    assert.deepEqual(order, ['fg1', 'bg1', 'aux1']);
    assert.equal(sem.getStatus().queued, 0);
});

test('P5: ConcurrencySemaphore 清空保护策略同时清空交互与后台队列', async () => {
    const sem = new ConcurrencySemaphore({ maxConcurrent: 1, maxQueueSize: 4, queueTimeoutMs: 5000 });
    await sem.acquire({ queueClass: 'interactive' });
    const p1 = sem.acquire({ queueClass: 'interactive' });
    const p2 = sem.acquire({ queueClass: 'background' });

    const rejectedCount = sem.rejectQueuedRequests('过载保护', 'AI_OVERLOADED');
    assert.equal(rejectedCount, 2);
    await assert.rejects(p1, { code: 'AI_OVERLOADED' });
    await assert.rejects(p2, { code: 'AI_OVERLOADED' });
    assert.equal(sem.getStatus().queued, 0);
});

test('P3: withPgAdvisoryJobLock 正常加锁解锁、忙时跳过且异常时仍释放连接', async () => {
    const calls = [];
    const makeClient = (acquired) => ({
        async query(sql, params) {
            calls.push({ sql, params });
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired }] };
            return { rows: [] };
        },
        release() {
            calls.push({ released: true });
        }
    });

    const ran = await withPgAdvisoryJobLock('daily-test', async () => 'ok', { connect: async () => makeClient(true) });
    assert.deepEqual(ran, { skipped: false, value: 'ok' });
    assert.ok(calls.some(c => c.sql?.includes('pg_advisory_unlock')));
    assert.ok(calls.some(c => c.released));

    calls.length = 0;
    let invoked = false;
    const busy = await withPgAdvisoryJobLock('daily-test', async () => { invoked = true; }, { connect: async () => makeClient(false) });
    assert.deepEqual(busy, { skipped: true, reason: 'lock_busy' });
    assert.equal(invoked, false);
    assert.ok(!calls.some(c => c.sql?.includes('pg_advisory_unlock')));
    assert.ok(calls.some(c => c.released));

    calls.length = 0;
    await assert.rejects(
        withPgAdvisoryJobLock('daily-test', async () => { throw new Error('模拟维护任务执行失败'); }, { connect: async () => makeClient(true) }),
        /模拟维护任务执行失败/
    );
    assert.ok(calls.some(c => c.sql?.includes('pg_advisory_unlock')));
    assert.ok(calls.some(c => c.released));
});

test('维护清理复用持锁会话，解锁异常时丢弃连接', async () => {
    const { cleanupRateLimitCounters } = require('../server/services/rate-limit-store');
    const calls = [];
    let released;
    const client = {
        async query(sql) {
            calls.push(sql);
            if (sql.includes('pg_advisory_unlock')) throw new Error('模拟解锁失败');
            return { rows: [{ acquired: true }], rowCount: 3 };
        },
        release(error) { released = error; }
    };
    const result = await withPgAdvisoryJobLock('清理', () => cleanupRateLimitCounters(), {
        reuseSession: true, connect: async () => client
    });
    assert.equal(result.value, 3);
    assert.match(calls[1], /DELETE FROM rate_limit_counters/);
    assert.match(released.message, /模拟解锁失败/);
});

test('P2: assertArtifactSources 支持透传共享 db 执行器避免逐行新建事务', async t => {
    t.mock.method(require('../server/db/client'), 'transaction', () => assert.fail('不应开启独立事务'));
    let calls = 0;
    const fakeDb = {
        async query() { assert.fail('无来源时不应查询后续字段'); },
        async queryOne() {
            calls++;
            return null;
        }
    };
    await assert.rejects(
        assertArtifactSources({ id: 1, type: 'document', finance_analysis_id: 'missing-id' }, { id: 42 }, fakeDb),
        /资金分析已到期或无权访问/
    );
    assert.equal(calls, 1);
});
