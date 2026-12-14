'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash, generateKeyPairSync, sign } = require('node:crypto');
const express = require('express');
const Papa = require('papaparse');
const JSZip = require('jszip');
const { execute, queryOne, query, transaction } = require('../server/db/client');
const { runWithRequestContext } = require('../server/services/request-context');
const { normalizePage, normalizeLimit } = require('../server/http');
const { criticalWriteResponse } = require('../server/services/critical-write-response');
const { auditRequests, logAction } = require('../server/services/operation-audit');
const { createAdminUsersRouter } = require('../server/routes/admin-users');
const { createSettingsRouter } = require('../server/routes/settings');
const { createAgentDeliveryRouter } = require('../server/routes/agent-delivery');
const { createSessionsRouter } = require('../server/routes/sessions');
const { flushAllWrites, enqueueMcpCallLog } = require('../server/services/db-write-queue');
const { SUPER_ADMIN_USERNAME } = require('../server/permissions');
const { recordApiCallLog } = require('../server/routes/openai/helpers');
const center = require('../server/services/audit-center');
const jobs = require('../server/repositories/audit-exports');
const records = require('../server/repositories/audit-records');

async function fixture(t) {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,username,role", [randomUUID()]);
    const admin = await queryOne("SELECT id,username,role FROM users WHERE username=?", [SUPER_ADMIN_USERNAME]);
    const manager = { ...user, role: 'admin' };
    let actor = user;
    const app = express();
    const pass = (_req, _res, next) => next();
    const deps = {
        authMiddleware(req, _res, next) { req.user = actor; next(); },
        adminMiddleware(req, res, next) { if (req.user.role === 'admin') return next(); res.sendStatus(403); },
        upload: { single: () => pass }, normalizePage, normalizeLimit, logAction
    };
    app.use(express.json(), (req, res, next) => {
        req.id = randomUUID();
        res.setHeader('X-Request-Id',req.id);
        runWithRequestContext({ requestId: req.id, userId: actor.id }, next);
    }, criticalWriteResponse, auditRequests);
    app.use('/api', createSessionsRouter(deps), createAdminUsersRouter(deps), createSettingsRouter(deps), createAgentDeliveryRouter(deps));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0,'127.0.0.1',() => resolve(listener));
    });
    t.after(async () => {
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        await flushAllWrites();
        await execute('DELETE FROM audit_logs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM model_usage_events WHERE user_id=?',[user.id]);
        await execute('DELETE FROM api_call_logs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM mcp_call_logs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM messages WHERE user_id=?',[user.id]);
        await execute('DELETE FROM sessions WHERE user_id=?',[user.id]);
        await execute('DELETE FROM models WHERE user_id=?',[user.id]);
        await execute('DELETE FROM users WHERE id=?',[user.id]);
    });
    return { user, manager, admin, as(value) { actor = value; },
        async call(route, method='GET', body, expected=200) {
            const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + route,
                {method,headers:{'content-type':'application/json'},body: JSON.stringify(body)});
            const buffer = Buffer.from(await response.arrayBuffer());
            assert.equal(response.status, expected, '接口 ' + route + ' 返回 ' + response.status);
            await flushAllWrites();
            return { buffer, json: () => JSON.parse(buffer), request: response.headers.get('x-request-id') };
        }
    };
}

test('系统设置访问只接受有权打开的菜单，按服务端名称记录且可筛选、导出', async t => {
    const { user, manager, admin, as, call } = await fixture(t);
    const route = 'admin/settings/visits';
    await call(route, 'POST', { tab: 'users' }, 403);
    as(manager);
    await call(route, 'POST', { tab: 'tool-policy' }, 403);
    for (const tab of [undefined, ['users'], 'constructor', '未登记菜单', 'a'.repeat(200)]) {
        await call(route, 'POST', { tab }, 400);
    }
    const visit = await call(route, 'POST', { tab: 'users', details: '不应入库', result: 'failed' });
    const filters = new URLSearchParams({ username: user.username, module: 'settings', code: 'settings.visit' });
    const list = (await call('admin/logs?' + filters)).json();
    assert.equal(list.total, 1);
    const [row] = list.data;
    assert.equal(row.action, '访问系统设置');
    assert.equal(row.details, '用户管理');
    assert.equal(row.audit_meta.objectId, 'users');
    assert.equal(row.audit_meta.requestId, visit.request);
    assert.equal(row.audit_meta.result, 'success');
    assert.equal(row.audit_meta.source, 'web');
    const all = await records.listAuditRecords(admin, { username: user.username });
    assert.equal(all.data.filter(r => r.audit_meta.result === 'denied').length, 2);
    assert.doesNotMatch(JSON.stringify(all.data), /不应入库|未登记菜单/);
    as(admin);
    const csv = (await call('admin/logs/export?' + filters)).buffer.toString('utf8');
    assert.match(csv, /访问系统设置.*用户管理/);
});

test('设备心跳成功不生成业务操作，注册、拒绝和失败仍有审计', async t => {
    const { admin, user, call } = await fixture(t);
    const deviceId = randomUUID();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const devices = 'agents/local-devices';
    const attest = devices + '/' + deviceId + '/attest';
    async function proof(purpose) {
        const { nonce } = (await call(devices + '/challenge', 'POST', { deviceId, purpose }, 201)).json();
        const signature = sign(null, Buffer.from([purpose, nonce, deviceId].join(':')), privateKey).toString('base64');
        return { nonce, signature };
    }
    await call(devices, 'POST', { deviceId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }), ...await proof('register') }, 201);
    const heartbeat = await call(attest, 'POST', await proof('attest'));
    assert.ok(heartbeat.json().device.last_attested_at);
    const denied = await call(attest, 'POST', { ...await proof('attest'), signature: '' }, 403);
    const failed = await call(attest, 'POST', {}, 400);
    const list = await records.listAuditRecords(admin, { username: user.username });
    assert.ok(list.data.some(row => row.action === '注册本机交付设备'));
    const results = new Map(list.data.map(row => [row.audit_meta.requestId, row.audit_meta.result]));
    assert.equal(results.has(heartbeat.request), false);
    assert.equal(results.get(denied.request), 'denied');
    assert.equal(results.get(failed.request), 'failed');
});

test('实际会话、拒绝、日志查阅与跨来源筛选，旧数据不伪造成功', async t => {
    const { user,manager,admin,as,call } = await fixture(t);
    const id = (await call('sessions','POST',{ title: '合成会话标题' })).json().id;
    await call('sessions/' + id + '/pin','PUT',{ isPinned: true });
    const prompt = await call('sessions/' + id + '/system-prompt','PUT',{ systemPrompt:'敏感原文样本' });
    await call('sessions/' + id + '/export');
    await call('sessions/' + id + '/print');
    await call('sessions/not-existing/system-prompt','PUT',{systemPrompt:'另一个样本'},404);
    await call('admin/logs','GET',undefined,403);
    as(manager);
    await call('admin/logs?dataset=all','GET',undefined,403);
    await call('admin/logs/export','GET',undefined,403);
    await call('admin/compliance/jobs','POST',{},403);
    const found = (await call('admin/logs?objectId=' + id)).json();
    assert.equal(found.total,4);
    assert.equal(found.health, undefined);
    assert.ok(found.data.every(row => row.audit_meta.result==='success'));
    assert.doesNotMatch(JSON.stringify(found), /敏感原文样本|合成会话标题/);
    as(admin);
    const byRequest = (await call('admin/logs?dataset=all&requestId=' + prompt.request)).json();
    assert.equal(byRequest.total,1);
    assert.equal(byRequest.data[0].audit_meta.code,'chat.prompt.update');
    assert.equal(byRequest.data[0].audit_meta.objectId,id);
    const failed = (await call('admin/logs?result=failed&objectId=not-existing')).json();
    assert.equal(failed.data[0].audit_meta.reason,'HTTP_404');
    const denied = (await call('admin/logs?result=denied&username=' + user.username)).json();
    assert.equal(denied.total,4);
    const fixed = (await call('admin/logs?limit=2')).json();
    const next = (await call('admin/logs?limit=2&page=2&boundary=' + fixed.boundary)).json();
    assert.equal(fixed.total,next.total);
    assert.ok(next.data.every(row => !fixed.data.some(a=>a.id===row.id)));
    assert.ok(fixed.health.queues.length >= 4);
    await call('admin/logs?dataset=unknown','GET',undefined,400);
    await call('admin/logs?start=2026-02-30','GET',undefined,400);
    await execute("INSERT INTO audit_logs(user_id,action) VALUES (?,'历史日志')",[user.id]);
    const old = await records.listAuditRecords(admin,{ username:user.username, result:'unknown' });
    assert.ok(old.data.some(row=>row.action==='历史日志' && !row.audit_meta));
});

test('任务终态和操作记录与业务事务一致，回滚不留成功事件', async t => {
    const { user,admin } = await fixture(t);
    const id = randomUUID();
    t.after(async () => execute('DELETE FROM audit_logs WHERE audit_meta->>\'runId\'=?',[id]));
    await execute("INSERT INTO agent_runs(id,user_id,goal,status) VALUES (?,?,'回归样本','queued')",[id,user.id]);
    try {
        await assert.rejects(transaction(async trx => {
            await trx.execute("UPDATE agent_runs SET status='completed' WHERE id=?",[id]);
            throw new Error('模拟回滚');
        }), /模拟回滚/);
        await execute("UPDATE agent_runs SET status='partial' WHERE id=?",[id]);
        await execute("UPDATE agent_runs SET status='partial' WHERE id=?",[id]);
        const data = await records.listAuditRecords(admin,{ runId:id, dataset:'all' });
        assert.deepEqual(data.data.map(row=>row.audit_meta.result),['partial','accepted']);
        assert.ok(data.data.every(row=>row.username===user.username && row.audit_meta.operationId===id));
    } finally { await execute('DELETE FROM agent_runs WHERE id=?',[id]); }
});

test('失败回复已保存时仍标记业务失败，接纳与终态按轮次关联', async t => {
    const { user,admin } = await fixture(t);
    const sid = randomUUID(), id = randomUUID();
    await execute('INSERT INTO sessions(id,user_id) VALUES (?,?)',[sid,user.id]);
    await execute('INSERT INTO chat_conversation_turns(id,user_id,session_id,request_key,input_hash) VALUES (?,?,?,?,?)',
        [id,user.id,sid,randomUUID(),'0'.repeat(64)]);
    await execute("UPDATE chat_conversation_turns SET status='completed',outcome=?::jsonb WHERE id=?",
        [JSON.stringify({ status:'error', code:'MODEL_EMPTY_RESPONSE', durationMs:3200, text:'不应出现的业务内容' }),id]);
    const result = await records.listAuditRecords(admin,{operationId:id});
    assert.equal(result.total,2);
    assert.deepEqual(result.data.map(r=>r.audit_meta.result),['failed','accepted']);
    assert.equal(result.data[0].audit_meta.reason,'MODEL_EMPTY_RESPONSE');
    assert.equal(result.data[0].audit_meta.durationMs,3200);
    assert.doesNotMatch(JSON.stringify(result),/不应出现的业务内容/);
    await execute("DELETE FROM audit_logs WHERE audit_meta->>'operationId'=?",[id]);
});

test('合规任务并发领取唯一，失败无半包，重新申请可恢复', async t => {
    const { admin } = await fixture(t);
    const job = await jobs.enqueue(admin.id,{ start:'2010-01-01',end:'2010-01-01' });
    const generated = jobs.processNext(async (_trx,_filters,consume)=>{
        await consume(Buffer.from('test'));
        assert.equal(await jobs.processNext(async () => { throw new Error('不应重复接纳'); }),false);
        throw new Error('模拟导出失败');
    });
    await assert.rejects(generated,/模拟导出失败/);
    assert.equal((await jobs.getJob(admin.id,job.id)).status,'failed');
    assert.equal((await query('SELECT part FROM audit_export_parts WHERE job_id=?',[job.id])).length,0);
    const retry = await jobs.enqueue(admin.id,{ start:'2010-01-01',end:'2010-01-01' });
    await assert.rejects(jobs.enqueue(admin.id,{}),{status:409});
    await center.processExports();
    assert.equal((await jobs.getJob(admin.id,retry.id)).status,'ready');
    await execute('DELETE FROM audit_export_jobs WHERE id=ANY(?::uuid[])',[[job.id,retry.id]]);
});

test('审计文件跨五万条完整输出，合规包对齐独立计量、跨日、多行、任务归属和失效清理', {timeout:120000}, async t => {
    const { user,admin,manager,as,call } = await fixture(t);
    const sid = randomUUID();
    const model = await queryOne("INSERT INTO models(user_id,name,model_name,url) VALUES (?,'样本','sample','http://localhost') RETURNING id",[user.id]);
    await execute("INSERT INTO sessions(id,user_id,created_at) VALUES (?,?,'2004-02-29 11:00:00+08')",[sid,user.id]);
    await execute(`INSERT INTO messages(session_id,user_id,model_id,role,content,token_count,created_at,usage_recorded_separately)
        VALUES (?,?,?,'user','正文',30,'2004-02-29 10:00:00+08',true)`,[sid,user.id,model.id]);
    await execute("INSERT INTO model_usage_events(user_id,model_id,token_count,created_at) VALUES(?,?,30,'2004-02-29 10:00:00+08')",[user.id,model.id]);
    await execute(`INSERT INTO audit_logs(user_id,action,details,timestamp)
        SELECT ?,'跨批日志', CASE WHEN i=1 THEN '首行'||chr(10)||'第二行' ELSE i::text END,
        '2004-02-29 23:59:59.123456+08' FROM generate_series(1,50001) i`,[user.id]);
    const filters = { start:'2004-02-29',end:'2004-02-29' };
    as(admin);
    const suffix = '?' + new URLSearchParams(filters);
    const list = (await call('admin/logs' + suffix)).json();
    assert.equal(list.total,50001);
    const csv = (await call('admin/logs/export' + suffix)).buffer;
    const rows = value => Papa.parse(value.toString(),{ header:true,skipEmptyLines:true }).data;
    assert.equal(rows(csv).length,50001);
    const job = (await call('admin/compliance/jobs','POST',filters,202)).json().job;
    await center.processExports();
    const ready = await jobs.getJob(admin.id, job.id);
    assert.equal(ready.status,'ready');
    assert.equal(await jobs.getJob(user.id,job.id),null);
    as(manager);
    await call('admin/compliance/jobs/' + job.id + '/download','GET',undefined,403);
    as(admin);
    for (const path of ['admin/compliance/export' + suffix,'admin/compliance/jobs/' + job.id + '/download']) {
        const packageFile = await JSZip.loadAsync((await call(path)).buffer,{ checkCRC32:true });
        const manifest = JSON.parse(await packageFile.file('manifest.json').async('string'));
        assert.ok(manifest.complete);
        assert.equal(manifest.datasets.find(d=>d.name==='audit_logs').written,50001);
        for (const file of manifest.files) {
            const data = await packageFile.file(file.name).async('nodebuffer');
            assert.equal(file.sha256,createHash('sha256').update(data).digest('hex'));
            assert.equal(file.rows,rows(data).length);
        }
        const details = rows(await packageFile.file('usage_details.csv').async('string'));
        assert.equal(details.length,1);
        assert.equal(details[0]['Total Tokens'],'30');
        const costs = rows(await packageFile.file('model_costs.csv').async('string'));
        assert.equal(costs.find(r=>Number(r['Model ID'])===model.id)['Total Tokens'],'30');
    }
    await execute("UPDATE audit_export_jobs SET expires_at=now()-interval '1 minute' WHERE id=?",[job.id]);
    await jobs.expire();
    assert.equal(await jobs.getJob(admin.id,job.id),null);
    assert.equal((await query('SELECT part FROM audit_export_parts WHERE job_id=?',[job.id])).length,0);
});

test('诊断默认只记元数据，临时留存按密钥编号和时限限制，过期清理不影响审计',async t=>{
    const { user,admin } = await fixture(t);
    const key = await queryOne("INSERT INTO api_keys(user_id,name,key_hash,key_preview,status) VALUES (?,'测试',?,'test','active') RETURNING id",[user.id,randomUUID()]);
    const previous = [process.env.AUDIT_API_CAPTURE_KEY_ID,process.env.AUDIT_API_CAPTURE_UNTIL];
    try {
        const record = () => recordApiCallLog({user,isApiKey:true,apiKeyId:key.id},{name:'样本'},[{role:'user',content:'诊断数据',password:'隐藏内容'}],{responseText:'回复内容'});
        delete process.env.AUDIT_API_CAPTURE_UNTIL;
        record();
        process.env.AUDIT_API_CAPTURE_KEY_ID=String(key.id);
        process.env.AUDIT_API_CAPTURE_UNTIL=new Date(Date.now()+60000).toISOString();
        record();
        enqueueMcpCallLog({userId:user.id,toolName:'sample',status:'success',createdAt:'2004-02-28 10:00:00'});
        await flushAllWrites();
        const calls = await query('SELECT request_messages,response_text FROM api_call_logs WHERE user_id=? ORDER BY id',[user.id]);
        assert.equal(calls[0].request_messages,'');
        assert.equal(calls[0].response_text,'');
        assert.match(calls[1].request_messages,/诊断数据/);
        assert.doesNotMatch(calls[1].request_messages,/隐藏内容/);
        const summary = await records.listAuditRecords(admin,{dataset:'api',username:user.username});
        assert.equal(summary.total,2);
        assert.doesNotMatch(JSON.stringify(summary),/诊断数据|回复内容/);
        await execute("UPDATE api_call_logs SET created_at=now()-interval '2 days' WHERE user_id=?",[user.id]);
        await records.expireCapture();
        assert.equal((await queryOne("SELECT COUNT(*) AS count FROM api_call_logs WHERE user_id=? AND response_text<>''",[user.id])).count,0);
        await records.cleanupTools(30);
        assert.equal((await queryOne('SELECT COUNT(*) AS count FROM mcp_call_logs WHERE user_id=?',[user.id])).count,0);
    } finally {
        for (const [i,name] of ['AUDIT_API_CAPTURE_KEY_ID','AUDIT_API_CAPTURE_UNTIL'].entries()) {
            if (previous[i]===undefined) delete process.env[name]; else process.env[name]=previous[i];
        }
        await execute('DELETE FROM api_call_logs WHERE user_id=?',[user.id]);
        await execute('DELETE FROM api_keys WHERE id=?',[key.id]);
    }
});

test('GET SSE 实时推送长连接正常断开不记中断误报，但鉴权拒绝与 POST 流式中断照常审计', async t => {
    const http = require('node:http');
    const { user, admin } = await fixture(t);
    const app = express();
    app.use((req, _res, next) => { req.id = randomUUID(); runWithRequestContext({ requestId: req.id }, next); });
    app.use(criticalWriteResponse);
    app.use(auditRequests);
    app.get('/api/events', (req, res) => {
        if (req.query.deny === '1') {
            req.user = user;
            return res.status(401).json({ error: '未登录' });
        }
        req.user = user;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.flushHeaders();
        res.write('event: connected\ndata: {}\n\n');
    });
    app.post('/api/chat', (req, res) => {
        req.user = user;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.flushHeaders();
        res.write('data: {"delta":"hi"}\n\n');
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
    const port = server.address().port;

    const abortAfterHeaders = (method, urlPath) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: urlPath }, res => {
            res.once('data', () => {
                req.destroy();
                setTimeout(resolve, 60);
            });
        });
        req.on('error', err => {
            if (err.code === 'ECONNRESET') return;
            reject(err);
        });
        req.end();
    });

    // 1. GET /api/events 正常建立 SSE 后由客户端断开 -> 不应产生中断误报
    await abortAfterHeaders('GET', '/api/events');
    // 2. GET /api/events 鉴权失败（401） -> 应照常记 denied 审计
    const denied = await fetch(`http://127.0.0.1:${port}/api/events?deny=1`);
    assert.equal(denied.status, 401);
    // 3. POST /api/chat 业务流式输出被客户端中断 -> 应照常记 interrupted 审计
    await abortAfterHeaders('POST', '/api/chat');

    await flushAllWrites();
    const list = await records.listAuditRecords(admin, { username: user.username });
    const eventsInterrupted = list.data.filter(r => r.details === '/api/events' && r.audit_meta?.result === 'interrupted');
    const eventsDenied = list.data.filter(r => r.details === '/api/events' && r.audit_meta?.result === 'denied');
    const chatInterrupted = list.data.filter(r => r.details === '/api/chat' && r.audit_meta?.result === 'interrupted');

    assert.equal(eventsInterrupted.length, 0, '正常关闭 GET /api/events 长连接不应写入中断审计日志');
    assert.equal(eventsDenied.length, 1, 'GET /api/events 返回 401 时应保留拒绝审计记录');
    assert.equal(chatInterrupted.length, 1, 'POST /api/chat 流式中断应继续写入中断审计记录');
    assert.equal(chatInterrupted[0].audit_meta?.reason, 'CLIENT_CLOSED');
});

test('可续跑对话断开连接时延迟审计：后台完成不记 499，手动停止记 USER_STOPPED，超时记真实失败原因', async t => {
    const http = require('node:http');
    const { user, admin } = await fixture(t);
    const app = express();
    app.use((req, _res, next) => { req.id = randomUUID(); runWithRequestContext({ requestId: req.id }, next); });
    app.use(criticalWriteResponse);
    app.use(auditRequests);
    app.post('/api/chat', (req, res) => {
        req.user = user;
        const mode = String(req.query.mode || 'complete');
        const opId = `ct_${mode}_${randomUUID().slice(0, 8)}`;
        req.operationAudit.operationId = opId;
        req.operationAudit.deferOnDisconnect = () => true;
        logAction(req, '发送消息', `发送消息到会话: s_${mode}`, {
            result: 'accepted', objectType: 'sessions', objectId: `s_${mode}`, operationId: opId, immediate: true
        });
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.flushHeaders();
        res.write('data: {"delta":"working"}\n\n');
        res.once('close', () => {
            setTimeout(() => {
                if (mode === 'stop') {
                    req.operationAudit.settle({ interrupted: true, reason: 'USER_STOPPED' });
                } else if (mode === 'max_duration') {
                    req.operationAudit.settle({ failed: true, reason: 'MODEL_STREAM_MAX_DURATION' });
                } else {
                    req.operationAudit.settle();
                }
            }, 40);
        });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
    const port = server.address().port;

    const abortAfterChunk = (mode) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/chat?mode=${mode}` }, res => {
            res.once('data', () => {
                req.destroy();
                setTimeout(resolve, 120);
            });
        });
        req.on('error', err => {
            if (err.code === 'ECONNRESET') return;
            reject(err);
        });
        req.end();
    });

    await abortAfterChunk('complete');
    await abortAfterChunk('stop');
    await abortAfterChunk('max_duration');

    await flushAllWrites();
    const list = await records.listAuditRecords(admin, { username: user.username });
    const fallbackChat = list.data.filter(r => r.details === '/api/chat');
    const completeFallback = fallbackChat.filter(r => String(r.audit_meta?.operationId || '').startsWith('ct_complete_'));
    const stopFallback = fallbackChat.filter(r => String(r.audit_meta?.operationId || '').startsWith('ct_stop_'));
    const maxDurFallback = fallbackChat.filter(r => String(r.audit_meta?.operationId || '').startsWith('ct_max_duration_'));

    assert.equal(completeFallback.length, 0, '分离续跑后台成功完成时不应写入 499 CLIENT_CLOSED 兜底错误');
    assert.equal(stopFallback.length, 1, '用户主动停止时应记录一条中断审计');
    assert.equal(stopFallback[0].audit_meta?.result, 'interrupted');
    assert.equal(stopFallback[0].audit_meta?.reason, 'USER_STOPPED');
    assert.equal(stopFallback[0].audit_meta?.httpStatus, 499);
    assert.equal(maxDurFallback.length, 1, '后台命中最大时长上限时应记录一条失败审计');
    assert.equal(maxDurFallback[0].audit_meta?.result, 'failed');
    assert.equal(maxDurFallback[0].audit_meta?.reason, 'MODEL_STREAM_MAX_DURATION');
});

test('子挂载路由保留完整前缀，且普通只读 GET 切页取消不记 499 噪音但敏感读取中断与 5xx 照常审计', async t => {
    const http = require('node:http');
    const { user, admin } = await fixture(t);
    const app = express();
    app.use((req, _res, next) => { req.id = randomUUID(); runWithRequestContext({ requestId: req.id }, next); });
    app.use(criticalWriteResponse);
    app.use(auditRequests);

    const ocrRouter = express.Router();
    ocrRouter.get('/capabilities', (req, res) => {
        req.user = user;
        if (req.query.fail === '1') return res.status(503).json({ error: 'OCR 服务不可用' });
        // 模拟外部 OCR /health 探测耗时，等待客户端切页主动取消。
    });
    app.use('/api/apps/ocr', ocrRouter);

    app.get('/api/admin/logs/export', (req, res) => {
        req.user = user;
        res.setHeader('Content-Disposition', 'attachment; filename="logs.csv"');
        res.flushHeaders();
        res.write('id\n');
    });

    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
    const port = server.address().port;

    const abortRequest = (urlPath, waitForData = false) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: urlPath }, res => {
            if (waitForData) {
                res.once('data', () => { req.destroy(); setTimeout(resolve, 60); });
            }
        });
        req.on('error', err => {
            if (err.code === 'ECONNRESET') return;
            reject(err);
        });
        req.end();
        if (!waitForData) setTimeout(() => { req.destroy(); setTimeout(resolve, 60); }, 40);
    });

    // 1. 普通只读 GET /api/apps/ocr/capabilities 切页取消 -> 不记 499 噪音
    await abortRequest('/api/apps/ocr/capabilities', false);
    // 2. 同一子挂载接口返回 503 -> 照常记 failed，且保留完整路径 /api/apps/ocr/capabilities 与 document 模块
    const failRes = await fetch(`http://127.0.0.1:${port}/api/apps/ocr/capabilities?fail=1`);
    assert.equal(failRes.status, 503);
    // 3. 敏感导出接口中断 -> 照常记 interrupted
    await abortRequest('/api/admin/logs/export', true);

    await flushAllWrites();
    const list = await records.listAuditRecords(admin, { username: user.username });
    const ocrInterrupted = list.data.filter(r => String(r.details).includes('capabilities') && r.audit_meta?.result === 'interrupted');
    const ocrFailed = list.data.filter(r => r.details === '/api/apps/ocr/capabilities' && r.audit_meta?.result === 'failed');
    const exportInterrupted = list.data.filter(r => r.details === '/api/admin/logs/export' && r.audit_meta?.result === 'interrupted');

    assert.equal(ocrInterrupted.length, 0, '普通只读 GET 探活被前端切页取消不应产生 499 中断审计噪音');
    assert.equal(ocrFailed.length, 1, '子挂载接口 503 应保留完整前缀 /api/apps/ocr/capabilities');
    assert.equal(ocrFailed[0].audit_meta?.module, 'document');
    assert.equal(exportInterrupted.length, 1, '敏感导出下载中断应照常记录 interrupted');
});
