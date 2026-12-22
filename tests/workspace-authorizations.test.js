'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { registerWorkspaceTurns } = require('../server/routes/apps/workspace-turns');
const { queryOne } = require('../server/db/client');

test('限时授权迁移可重复初始化及回退，回退测试只在隔离事务中执行', {
    skip: !/^pivot_test_/.test(process.env.PG_TEST_SCHEMA || '')
}, async () => {
    const migration = require('../server/db/migrations/workspace-authorizations');
    const client = await require('../server/db/pg-connection').getPgPool().connect();
    try {
        await client.query('BEGIN');
        const schema = 'workspace_migration_' + process.pid + '_' + Date.now();
        await client.query(`CREATE SCHEMA "${schema}"`);
        await client.query(`SET LOCAL search_path TO "${schema}"`);
        await client.query('CREATE TABLE users(id BIGINT PRIMARY KEY)');
        await migration.upPg(client);
        assert.ok(await migration.checkPg(client));
        await migration.downPg(client);
        assert.ok(!await migration.checkPg(client));
        await migration.upPg(client);
        await migration.upPg(client);
        assert.ok(await migration.checkPg(client));
        const policy = await client.query('SELECT * FROM workspace_authorization_policy');
        assert.equal(policy.rowCount, 1);
        assert.equal(policy.rows[0].epoch, 0);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});

test('限时授权管理接口拒绝未登录、普通账号、无效开关和越界历史页', async t => {
    const admin = await queryOne("SELECT id,username,role FROM users WHERE username='admin'");
    const app = express();
    app.use(express.json());
    registerWorkspaceTurns(app, {
        authMiddleware(req, res, next) {
            if (!req.get('actor')) return res.sendStatus(401);
            req.user = req.get('actor') === 'admin' ? admin : { ...admin, username: 'other', role: 'user' };
            next();
        },
        automationGuard(_req, _res, next) { next(); },
        logAction() {}
    });
    const server = await new Promise(resolve => {
        const listener = app.listen(0,'127.0.0.1', () => resolve(listener));
    });
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port + '/apps/code-workspace/authorizations';
    const put = (actor, enabled) => fetch(url, { method: 'PUT', headers: { actor, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await put('member', false)).status, 403);
    assert.equal((await put('admin','false')).status, 400);
    assert.equal((await fetch(url + '?page=0', { headers: { actor: 'member' } })).status, 400);
    assert.equal((await fetch(url + '/invalid', { method: 'DELETE', headers: { actor: 'member' } })).status, 404);
    const response = await fetch(url, { headers: { actor: 'member' } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).canManage, false);
});
