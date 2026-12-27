'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { queryOne, execute } = require('../server/db/client');

test('进程退出后的加密消费记录可恢复，重复恢复不重复计量，审计满载不丢弃', async () => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    process.env.PIVOT_DB_WRITE_QUEUE_DISABLED = 'false';
    process.env.PIVOT_DB_AUDIT_QUEUE_MAX = '2';
    const id = crypto.randomUUID();
    const record = { deliveryId:id,userId:987654321,modelId:987654322,tokenCount:17,inputTokens:10,outputTokens:7,source:'恢复回归',createdAt:'2026-11-17 12:00:00' };
    const child = spawnSync(process.execPath,['-e',"require('./server/services/critical-write-journal').save('modelUsageEvents',JSON.parse(process.argv[1])).then(()=>process.exit(0)).catch(()=>process.exit(1))",JSON.stringify(record)],{cwd:path.resolve(__dirname,'..'),env:process.env,encoding:'utf8'});
    assert.equal(child.status,0,child.stderr);
    const walDir = path.join(process.env.DATA_DIR, 'critical-write-journal', 'wal');
    const walFiles = (await fs.readdir(walDir)).filter(name => name.startsWith('modelUsageEvents-') && name.endsWith('.wal'));
    assert.ok(walFiles.length >= 1);
    for (const walName of walFiles) {
        const walText = await fs.readFile(path.join(walDir, walName), 'utf8');
        assert.equal(walText.includes('恢复回归'), false);
    }
    const queue=require('../server/services/db-write-queue'),journal=require('../server/services/critical-write-journal');
    try {
        await queue.recoverCriticalWrites();await queue.flushAllWrites();
        await journal.save('modelUsageEvents',record);
        await queue.recoverCriticalWrites();await queue.flushAllWrites();
        assert.equal((await queryOne('SELECT COUNT(*) AS n FROM model_usage_events WHERE delivery_id=?',[id])).n,1);
        assert.equal((await queryOne('SELECT token_count FROM model_daily_consumption WHERE user_id=? AND model_id=?',[record.userId,record.modelId])).token_count,17);
        for(let index=0;index<5;index++)await queue.enqueueAuditLog({action:'恢复回归_'+id,details:String(index)});
        await queue.flushAllWrites();
        assert.equal((await queryOne('SELECT COUNT(*) AS n FROM audit_logs WHERE action=?',['恢复回归_'+id])).n,5);
        await Promise.all(Array.from({length:5},(_,index)=>queue.enqueueAuditLog({action:'并发满载_'+id,details:String(index)})));
        await queue.flushAllWrites();
        assert.equal((await queryOne('SELECT COUNT(*) AS n FROM audit_logs WHERE action=?',['并发满载_'+id])).n,5);
        const orphanDeliveryId = crypto.randomUUID();
        await journal.save('auditLogs', { deliveryId: orphanDeliveryId, userId: 987654329, action: '孤儿用户审计_' + id, details: 'deleted-user', timestamp: '2026-11-17 12:00:00' });
        await queue.recoverCriticalWrites();
        await queue.enqueueAuditLog({ action: '正常后续审计_' + id, details: 'ok' });
        await queue.flushAllWrites();
        const orphanRow = await queryOne('SELECT user_id, audit_meta FROM audit_logs WHERE delivery_id=?', [orphanDeliveryId]);
        assert.ok(orphanRow);
        if (orphanRow.user_id === null) assert.equal(orphanRow.audit_meta?.orphanedUserId, 987654329);
        assert.equal((await queryOne('SELECT COUNT(*) AS n FROM audit_logs WHERE action=?', ['正常后续审计_' + id])).n, 1);
        assert.equal(queue.getQueueDiagnostics().auditLogs.dropped,0);
        const remainingWals = (await fs.readdir(walDir).catch(() => [])).filter(name => name.startsWith('modelUsageEvents-') && name.endsWith('.wal'));
        assert.equal(remainingWals.length, 0);
    }finally{
        await queue.flushAllWrites();
        await execute('DELETE FROM model_usage_events WHERE delivery_id=?',[id]);
        await execute('DELETE FROM model_daily_consumption WHERE user_id=?',[record.userId]);
        await execute('DELETE FROM audit_logs WHERE action IN (?,?,?,?)',['恢复回归_'+id,'并发满载_'+id,'孤儿用户审计_'+id,'正常后续审计_'+id]);
    }
});

test('恢复历史审计沿用原时间或入队时间，缺失时间不取本轮恢复时间', async () => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const queue = require('../server/services/db-write-queue');
    const journal = require('../server/services/critical-write-journal');
    const action = '恢复操作时间_' + crypto.randomUUID();
    const queued = Date.parse('2002-04-30T16:01:02Z');
    const samples = [
        [{ timestamp:'2001-01-01 12:00:00', enqueuedAt: queued }, '2001-01-01 12:00:00'],
        [{ createdAt:'2002-04-30 12:00:00', enqueuedAt: queued }, '2002-04-30 12:00:00'],
        [{ enqueuedAt:queued }, '2002-05-01 00:01:02'],
        [{}, null]
    ];
    try {
        for (const [index, [fields, expected]] of samples.entries()) {
            const deliveryId = crypto.randomUUID();
            await journal.save('auditLogs',{...fields,action,deliveryId,details:String(index)});
            await queue.recoverCriticalWrites();
            await queue.flushAllWrites();
            const row = await queryOne('SELECT timestamp,audit_meta FROM audit_logs WHERE delivery_id=?',[deliveryId]);
            assert.equal(row.timestamp,expected);
            if (index === 2) assert.equal(row.audit_meta.timeSource,'enqueued');
            if (index === 3) assert.equal(row.audit_meta.timeSource,'unknown');
        }
    } finally {
        await execute('DELETE FROM audit_logs WHERE action=?',[action]);
    }
});

test('业务响应等待审计持久确认，失败时不返回成功正文', async () => {
    const {criticalWriteResponse,trackCriticalWrite}=require('../server/services/critical-write-response');
    for(const fail of [false,true]){
        let finish,body;
        const req={},res={end(value){body=value;},removeHeader(){},setHeader(){}};
        criticalWriteResponse(req,res,()=>{});
        const pending=new Promise((resolve,reject)=>{finish=()=>fail?reject(new Error('模拟存储失败')):resolve();});
        trackCriticalWrite(req,pending);res.end('成功');
        assert.equal(body,undefined);finish();await new Promise(resolve=>setImmediate(resolve));
        if(fail){assert.equal(res.statusCode,503);assert.match(body,/AUDIT_PERSISTENCE_UNAVAILABLE/);}
        else assert.equal(body,'成功');
    }
});
