'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const Papa = require('papaparse');
const { queryOne, execute } = require('../server/db/client');
const { authMiddleware, generateAccessToken, AUTH_COOKIE_NAME } = require('../server/auth');
const { SUPER_ADMIN_USERNAME, isAdmin } = require('../server/permissions');
const { normalizePage, normalizeLimit } = require('../server/http');
const { createAttachmentsRouter } = require('../server/routes/attachments');
const { createAdminUsersRouter } = require('../server/routes/admin-users');
const { runWithRequestContext } = require('../server/services/request-context');
const { criticalWriteResponse } = require('../server/services/critical-write-response');
const { auditRequests, logAction } = require('../server/services/operation-audit');
const { flushAllWrites } = require('../server/services/db-write-queue');

test('带令牌的附件按实际查阅账号审计，仅凭链接读取时不归到上传者', async t => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const admin = await queryOne('SELECT id,username,role,token_version FROM users WHERE username=?', [SUPER_ADMIN_USERNAME]);
    const addUser = () => queryOne("INSERT INTO users(username,password_hash,role,unit) VALUES (?,'hash','user','测试组') RETURNING id,username,role", [randomUUID()]);
    const owner = await addUser();
    const reader = await addUser();
    const session = randomUUID(), token = randomUUID(), requests = [];
    const file = path.join(process.env.PIVOT_UPLOAD_DIR, String(owner.id), session, 'sample.txt');
    const url = `/uploads/${owner.id}/${session}/sample.txt`;
    t.after(async () => {
        await flushAllWrites();
        await execute("DELETE FROM audit_logs WHERE audit_meta->>'requestId'=ANY(?::text[])", [requests]);
        await execute('DELETE FROM attachments WHERE session_id=?', [session]);
        await execute('DELETE FROM sessions WHERE id=?', [session]);
        await execute('DELETE FROM users WHERE id IN (?,?)', [owner.id, reader.id]);
        await fs.rm(file, { force: true });
    });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '附件正文');
    await execute('INSERT INTO sessions(id,user_id,title) VALUES (?,?,?)', [session, owner.id, '测试会话']);
    const attachment = await queryOne(`INSERT INTO attachments(user_id,session_id,file_path,file_name,access_token)
        VALUES (?,?,?,'sample.txt',?) RETURNING id`, [owner.id, session, url.slice(1), token]);

    const app = express(), pass = (_req, _res, next) => next();
    const deps = { authMiddleware, logAction, upload: { single: () => pass }, uploadLimiter: pass, normalizePage, normalizeLimit };
    app.use((req, res, next) => {
        req.id = randomUUID();
        requests.push(req.id);
        res.setHeader('X-Request-Id', req.id);
        runWithRequestContext({ requestId: req.id }, next);
    }, criticalWriteResponse, auditRequests);
    app.use(createAttachmentsRouter(deps));
    app.use('/api', createAdminUsersRouter({ ...deps, adminMiddleware(req, res, next) {
        if (isAdmin(req.user)) return next();
        res.sendStatus(403);
    } }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const access = user => generateAccessToken(user, { sessionIp: '127.0.0.1' });
    const cookie = user => ({ cookie: AUTH_COOKIE_NAME + '=' + access(user) });
    const get = (route, headers = cookie(admin)) => fetch('http://127.0.0.1:' + server.address().port + route, { headers });
    const list = await (await get('/api/attachments?userId=' + owner.id)).json();
    const link = list.data[0].url;
    assert.equal(link, url + '?token=' + token);
    const filters = '?objectType=attachments&objectId=' + attachment.id;
    async function read(route, headers, expectedUser) {
        const response = await get(route, headers);
        assert.equal(response.status, 200);
        assert.equal(await response.text(), '附件正文');
        await flushAllWrites();
        const id = response.headers.get('x-request-id');
        const { data } = await (await get('/api/admin/logs' + filters + '&requestId=' + id)).json();
        assert.equal(data.length, 1);
        const [row] = data;
        assert.equal(row.action, '读取附件');
        assert.equal(row.username, expectedUser?.username ?? null);
        assert.equal(row.user_id, expectedUser?.id ?? null);
        assert.equal(row.audit_meta.actorType, expectedUser ? 'user' : 'link');
        assert.ok(row.details.endsWith('附件所属用户 ID ' + owner.id));
        assert.equal(JSON.stringify(row).includes(token), false);
        return id;
    }
    const adminRequest = await read(link, cookie(admin), admin);
    await read(link, { authorization: 'Bearer ' + access(owner) }, owner);
    const anonymousRequest = await read(link, {}, null);
    await read(link, cookie(reader), reader);
    await read(link, cookie({ ...reader, token_version: 1 }), null);
    assert.equal((await get(url, cookie(reader))).status, 403);
    assert.equal((await get(url + '?token=invalid', {})).status, 401);
    assert.equal((await get(link + '&token=invalid', {})).status, 401);
    const csv = await (await get('/api/admin/logs/export' + filters)).text();
    const rows = Papa.parse(csv, { header: true, skipEmptyLines: true }).data;
    assert.equal(rows.find(row => row['请求编号'] === adminRequest)['用户'], admin.username);
    assert.equal(rows.find(row => row['请求编号'] === anonymousRequest)['用户'], '受控链接');
    await execute("UPDATE users SET status='disabled' WHERE id=?", [owner.id]);
    assert.equal((await get(link, {})).status, 401);
    await execute("UPDATE users SET status='active' WHERE id=?", [owner.id]);
    await execute("UPDATE attachments SET expires_at=NOW()-interval '1 hour' WHERE id=?", [attachment.id]);
    assert.equal((await get(link, {})).status, 401);
    await read(link, cookie(admin), admin);
});
