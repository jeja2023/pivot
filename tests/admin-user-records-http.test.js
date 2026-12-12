'use strict';

const express = require('express');
const compression = require('compression');
const Papa = require('papaparse');
const { assert, test, createAdminUsersRouter } = require('./security-helpers');
const { createChatFixture } = require('./security-chat/chat-route-harness');
const { execute } = require('../server/db/client');
const { SUPER_ADMIN_USERNAME } = require('../server/permissions');

test('用户记录导出受系统管理员权限保护，跨批保留原文、筛选和编号，审计不记录正文', async t => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const owner = createChatFixture({ prefix: 'record_export', role: 'user' });
    const other = createChatFixture({ prefix: 'record_other', role: 'user' });
    t.after(() => { other.cleanup(); owner.cleanup(); });
    const audit = [];
    const app = express();
    app.use(compression());
    app.use(require('../server/services/critical-write-response').criticalWriteResponse);
    let actor = { username: 'manager', role: 'admin' };
    const pass = (_req, _res, next) => next();
    app.use(createAdminUsersRouter({
        authMiddleware(req, _res, next) { req.user = actor; next(); },
        adminMiddleware: pass, upload: { single: () => pass },
        logAction(_req, action, details) { audit.push({ action, details }); }
    }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const url = `http://127.0.0.1:${server.address().port}/admin/users/${owner.userId}/messages`;
    const download = url + '/export';
    assert.equal((await fetch(download)).status, 403);
    actor = { username: SUPER_ADMIN_USERNAME, role: 'admin' };
    for (const invalid of ['?includeDeleted=unknown', '?sessionId=a&sessionId=b', '?sessionId=' + 'x'.repeat(129)]) {
        assert.equal((await fetch(download + invalid)).status, 400);
    }
    assert.equal((await fetch(download.replace(`/${owner.userId}/`, '/0/'))).status, 400);
    assert.equal(audit.length, 0);

    const input = '=1+2,"原始输入"\n下一行';
    const output = '长回复'.repeat(9000) + '\n最后一行';
    const add = (role, content, deleted = false, user = owner) => execute(`
        INSERT INTO messages (user_id, session_id, role, content, token_count, deleted_at)
        VALUES (?, ?, ?, ?, 9876, CASE WHEN ? THEN NOW() END)`, [user.userId, user.sessionId, role, content, deleted]);
    await add('user', '没有回复');
    await add('user', input);
    await add('assistant', output);
    await add('user', '删除记录', true);
    await add('assistant', '删除回复', true);
    await add('user', '其他用户', false, other);
    await execute(`INSERT INTO messages (session_id, user_id, role, content)
        SELECT ?, ?, 'user', '问题' || n FROM generate_series(1, 51) n`, [owner.sessionId, owner.userId]);

    const read = async params => {
        const response = await fetch(download + params, { signal: AbortSignal.timeout(10000) });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /^text\/csv/);
        assert.match(response.headers.get('cache-control'), /no-store/);
        const parsed = Papa.parse(await response.text(), { header: true, skipEmptyLines: true });
        assert.deepEqual(parsed.errors, []);
        return parsed.data;
    };
    const filtered = await read('?sessionId=' + owner.sessionId);
    assert.equal(filtered.length, 53);
    assert.equal(filtered[0].模型输出, '');
    assert.equal(filtered[1].用户输入, "'" + input);
    assert.equal(filtered[1].模型输出, output);
    assert.equal(filtered[1]['输出 Token'], '9876');
    assert.equal(filtered.at(-1).序号, '53');
    assert.equal(filtered.at(-1).用户输入, '问题51');
    assert.deepEqual(await read('?sessionId=' + other.sessionId), []);
    const all = await read('?includeDeleted=true');
    const page = await (await fetch(url + '?includeDeleted=true&limit=15&page=4')).json();
    assert.equal(all.length, 54);
    assert.equal(page.total, all.length);
    assert.equal(all[45].用户输入, page.data[0].user_content);
    assert.equal(all[45].时间, page.data[0].created_at);
    assert.equal(all[51].状态, '已删除');
    assert.equal(all[51].模型输出, '删除回复');
    assert.equal(page.data.at(-2).user_content, input);
    assert.equal(page.data.at(-2).assistant_content, output);
    assert.equal(audit.length, 3);
    assert.match(audit.at(-1).details, /54 条/);
    assert.doesNotMatch(JSON.stringify(audit), /长回复|原始输入|删除回复/);
});
