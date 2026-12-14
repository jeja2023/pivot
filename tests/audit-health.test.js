'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { fork } = require('node:child_process');
const path = require('node:path');

test('写入积压、日志新增丢弃和磁盘异常触发监控，重复巡检不刷屏', async t => {
    const queue = require('../server/services/db-write-queue');
    const monitor = require('../server/services/observability');
    const logging = require('../server/logger');
    let backlog = true;
    const seen = [];
    t.mock.method(queue, 'getQueueDiagnostics', () => ({
        auditLogs: { pending: backlog ? 5 : 0, oldestMs: backlog ? 3700000 : 0, dropped: 0, durable: true },
        apiCallLogs: { pending: 0, dropped: 3, oldestMs: 0, durable: false }
    }));
    t.mock.method(logging, 'checkLogDisk', async () => ({ status: 'error', usedRatio: 0.98, freeBytes: 100 }));
    t.mock.method(monitor, 'recordObservabilityEvent', async value => { seen.push(value); return { id: 1 }; });
    const health = require('../server/services/audit-health');
    await health.check();
    assert.equal(health.snapshot().queues[0].unhealthy,true);
    assert.equal(health.snapshot().recentDrops,true);
    assert.equal(health.snapshot().disk.freeBytes,100);
    backlog = false;
    await health.check();
    assert.equal(health.snapshot().queues[0].unhealthy,false);
    for (const key of ['audit.queue-auditLogs','audit.drop-apiCallLogs','audit.disk']) {
        assert.equal(seen.filter(event => event.source === key).length,1);
    }
});

test('慢查询诊断保留耗时和计数，排除业务原文', async () => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const { recordSlowSql, recordSlowRagRetrieval } = require('../server/services/observability');
    const { execute } = require('../server/db/client');
    const sql = await recordSlowSql("SELECT 'sample-private-sql'", 600000, [1]);
    const rag = await recordSlowRagRetrieval({ query:'sample-private-query', durationMs:600000, matches:2 });
    try {
        assert.ok(sql && rag);
        assert.doesNotMatch(JSON.stringify([sql,rag]),/sample-private/);
        assert.match(JSON.stringify(sql), /statementHash/);
        assert.match(JSON.stringify(rag), /matchedCount/);
    } finally {
        for (const event of [sql,rag]) if (event) await execute('DELETE FROM observability_events WHERE id=?',[event.id]);
    }
});

test('异步文件日志退出前可冲刷，运行日志不复制请求正文、查询内容或队列样本', async t => {
    const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(),'pivot-runtime-logs-'));
    t.after(() => fs.rm(dir,{ recursive:true,force:true }));
    const script = `
        const { logger, httpLogger, flushDiagnosticLogs, getLogFileStatus } = require('./server/logger');
        const express = require('express'), app = express();
        app.use(httpLogger);
        app.get('/api/sample/:id', (_req,res)=>res.json({ ok:true }));
        const server = app.listen(0,'127.0.0.1', async () => {
            await fetch('http://127.0.0.1:' + server.address().port + '/api/sample/428?text=sample-private-query');
            logger.info({ requestMessages: 'sample-private-message', batchSample: { item:'sample-private-item' } },'日志冲刷验收');
            server.closeAllConnections(); server.close();
            for(let i=0; i<100 && !getLogFileStatus().ready; i++) await new Promise(r=>setTimeout(r,10));
            flushDiagnosticLogs();
            process.exit(0);
        });`;
    const child = fork('-e',[script],{ cwd:path.resolve(__dirname,'..'), windowsHide:true,
        env:{ ...process.env, LOG_DIR:dir, NODE_ENV:'production', LOG_LEVEL:'info', LOG_HTTP_SAMPLE_PERCENT:'100' },
        stdio:['ignore','ignore','inherit','ipc'] });
    assert.equal((await once(child,'exit'))[0],0);
    const body = await fs.readFile(path.join(dir,'pivot.log'),'utf8');
    assert.match(body,/日志冲刷验收/);
    assert.match(body,/\/api\/sample\/:id/);
    assert.doesNotMatch(body,/sample-private/);
});
