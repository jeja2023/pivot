'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatabasePoll, connectionFailure } = require('../server/services/database-poll');
const { createKnowledgeIngestionWorker } = require('../server/services/knowledge-ingestion-jobs');
const { createRegulationImportWorker } = require('../server/services/regulations/import-jobs');

const flush = () => new Promise(resolve => setImmediate(resolve));
const PG_CONN_TIMEOUT = 'Connection terminated due to connection timeout';
const PG_CHECKOUT_TIMEOUT = 'timeout exceeded when trying to connect';
const newConnectionError = () => new Error(PG_CONN_TIMEOUT);
const checkoutError = () => new Error(PG_CHECKOUT_TIMEOUT);

test('独立安全记录区分启用状态查询与持久确认超时，只有周期巡检退避，提交确认仍立即执行', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const repo = require('../server/repositories/analysis-security-journal');
    const journal = require('../server/services/data-analysis/bi/security-journal');
    const keys = ['DATA_ANALYSIS_MODEL_ENABLED', 'DATA_ANALYSIS_SECURITY_JOURNAL_DIR'];
    const original = keys.map(key => process.env[key]);
    t.after(() => keys.forEach((key, i) => {
        if (original[i] === undefined) delete process.env[key];
        else process.env[key] = original[i];
    }));
    keys.forEach(key => { delete process.env[key]; });
    let available = false, probes = 0, confirmations = 0;
    t.mock.method(repo, 'enforcement', async () => {
        probes++;
        if (!available) throw newConnectionError();
        return false;
    });
    t.mock.method(repo, 'withPump', async () => {
        confirmations++;
        throw checkoutError();
    });
    const warnings = [], recovered = [];
    const check = journal.createMaintenanceFlush({
        warn: (info, message) => warnings.push({ info, message }), info: info => recovered.push(info)
    });
    await check();
    await check();
    assert.equal(probes, 1);
    assert.match(warnings[0].message, /启用状态查询失败/);
    assert.equal(warnings[0].info.pgPhase, 'connect');
    assert.equal(warnings[0].info.journalStage, 'enforcement');
    assert.ok(warnings[0].info.pgPool);
    for (let i = 0; i < 4; i++) {
        const delay = warnings.at(-1).info.retryAfterMs;
        assert.ok(delay > 0 && delay <= 5000);
        t.mock.timers.tick(delay);
        await check();
    }
    available = true;
    t.mock.timers.tick(5000);
    await check();
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].disabled, true);
    const disabledProbes = probes;
    t.mock.timers.tick(59999);
    await check();
    assert.equal(probes, disabledProbes);
    t.mock.timers.tick(1);
    await check();
    assert.equal(probes, disabledProbes + 1);
    process.env.DATA_ANALYSIS_MODEL_ENABLED = 'true';
    await check();
    assert.equal(warnings.at(-1).info.pgPhase, 'acquire');
    assert.equal(warnings.at(-1).info.journalStage, 'flush');
    assert.match(warnings.at(-1).message, /持久确认失败/);
    await check();
    assert.equal(confirmations, 1);
    await assert.rejects(journal.committed({ transactionId: '42' }),
        { code: 'ANALYSIS_SECURITY_COMMITTED_PENDING', applied: true, securityConfirmationPending: true });
    assert.equal(confirmations, 2);
    await assert.rejects(journal.flush({ force: true }), { code: 'ANALYSIS_SECURITY_JOURNAL_UNAVAILABLE', status: 503 });
    assert.equal(confirmations, 3);
});

test('数据库轮询区分建连和等待，连接不足时让出，退避有上限且成功后复位', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const pool = { max: 4, total: 4, busy: 4, idle: 0, waiting: 0 };
    let calls = 0, error = newConnectionError();
    const failures = [];
    const poll = createDatabasePoll(() => {
        calls++;
        if (error) throw error;
        return true;
    }, (_, info) => failures.push(info), () => pool);
    await poll.tick();
    assert.equal(calls, 0);
    Object.assign(pool, { total: 3, busy: 3 });
    for (let i = 0; i < 9; i++) {
        await poll.tick();
        const { pgPhase, retryAfterMs, pgPool } = failures[i];
        assert.equal(pgPhase, 'connect');
        assert.deepEqual(pgPool, pool);
        assert.ok(retryAfterMs >= Math.min(60000, 1000 * 2 ** i) && retryAfterMs <= 60000);
        t.mock.timers.tick(retryAfterMs - 1);
        await poll.tick();
        assert.equal(calls, i + 1);
        t.mock.timers.tick(1);
    }
    error = null;
    assert.equal(await poll.tick(), true);
    error = checkoutError();
    await poll.tick();
    assert.equal(failures.at(-1).pgPhase, 'acquire');
    assert.ok(failures.at(-1).retryAfterMs <= 1200);
    assert.equal(connectionFailure(Object.assign(new Error('上游请求超时'), { code: 'ETIMEDOUT' })), null);
});

test('连接池满时暂缓个人学习，审批仍执行，恢复后继续学习', { skip: !process.env.PG_TEST_SCHEMA }, async t => {
    assert.match(process.env.PG_TEST_SCHEMA, /^pivot_test_/);
    const scheduler = require('../server/services/agent-schedules');
    const pool = { options: { max: 2 }, totalCount: 2, idleCount: 0, waitingCount: 0 };
    t.mock.method(require('../server/db/pg-connection'), 'peekPgPool', () => pool);
    let learning = 0, approvals = 0;
    scheduler.configureAgentSchedules({
        runLearningJobs: () => { learning++; },
        runApprovalTimeouts: () => { approvals++; }
    });
    const runner = scheduler.startAgentScheduleRunner();
    t.after(() => runner.stop());
    await runner.tick();
    assert.deepEqual([learning, approvals], [0, 1]);
    pool.idleCount = 1;
    await runner.tick();
    assert.deepEqual([learning, approvals], [1, 2]);
});

test('法规导入的同一次领取超时只告警一次，定时器继续工作并等待停机', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    let tick, reject, claims = 0, pressure = false;
    const warnings = [];
    const worker = createRegulationImportWorker({
        poolSnapshot: () => ({ saturated: pressure }),
        recoverJobs: async () => {},
        claimJob: async () => {
            if (++claims === 2) return new Promise((_, fail) => { reject = fail; });
            return null;
        },
        logger: { warn(info, message) { warnings.push({ info, message }); } },
        setIntervalFn(fn) { tick = fn; return {}; }, clearIntervalFn() {}
    });
    await worker.start();
    for (let i = 0; i < 5; i++) { tick(); await flush(); }
    assert.equal(claims, 2);
    reject(checkoutError());
    await flush();
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].message, '法规导入任务调度失败');
    assert.equal(warnings[0].info.pgPhase, 'acquire');
    tick();
    await flush();
    assert.equal(claims, 2);
    t.mock.timers.tick(2000);
    pressure = true;
    tick();
    await flush();
    assert.equal(claims, 2);
    pressure = false;
    tick();
    await flush();
    assert.equal(claims, 3);
    await worker.shutdown();
    tick();
    await flush();
    assert.equal(claims, 3);
});

test('知识库启动建连超时后自动重试，慢恢复只报告一次，连接紧张仍续租已有任务', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const timers = [], warnings = [];
    let reject, complete, recoveries = 0, claims = 0, renewals = 0, pressure = false;
    const worker = createKnowledgeIngestionWorker({
        queue: {
            async recoverExpiredLeases() {
                recoveries++;
                if (recoveries === 1) throw newConnectionError();
                if (recoveries === 3) return new Promise((_, fail) => { reject = fail; });
            },
            async claimNext() { claims++; return { id: 90835, attempts: 1 }; },
            async updateStage() { return true; },
            async renewLease() { renewals++; return true; },
            async complete() {}
        },
        processJob: async () => new Promise(resolve => { complete = resolve; }),
        poolSnapshot: () => ({ saturated: pressure }),
        logger: { warn(info, message) { warnings.push({ info, message }); } },
        setIntervalFn(fn) { timers.push(fn); return {}; }, clearIntervalFn() {}
    });
    await worker.start();
    assert.equal(warnings.length, 1);
    assert.equal(claims, 0);
    t.mock.timers.tick(2000);
    timers[0]();
    await flush();
    assert.equal(claims, 1);
    for (let i = 0; i < 6; i++) { timers[0](); await flush(); }
    assert.equal(recoveries, 3);
    reject(newConnectionError());
    await flush();
    assert.equal(warnings.length, 2);
    assert.equal(warnings[1].message, '知识库索引任务租约恢复失败');
    pressure = true;
    timers[1]();
    await flush();
    assert.equal(renewals, 1);
    complete({});
    await worker.shutdown();
    assert.equal(claims, 1);
});
