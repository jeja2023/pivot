'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const express = require('express');
const Papa = require('papaparse');
const { queryOne, execute } = require('../server/db/client');
const { createAdminStatsRouter } = require('../server/routes/admin-stats');
const { escapeCsvCell } = require('../server/csv');

test('用量明细导出跨一万行保持范围、顺序、转义和审计，空结果仍有表头', async t => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const actor = await queryOne("INSERT INTO users(username,password_hash,role,nickname) VALUES (?,'hash','user','=名称') RETURNING id,role,username", [randomUUID()]);
    const other = await queryOne("INSERT INTO users(username,password_hash,role) VALUES (?,'hash','user') RETURNING id", [randomUUID()]);
    t.after(async () => {
        for (const user of [actor, other]) {
            await execute('DELETE FROM model_usage_events WHERE user_id=?', [user.id]);
            await execute('DELETE FROM models WHERE user_id=?', [user.id]);
            await execute('DELETE FROM users WHERE id=?', [user.id]);
        }
    });
    const model = await queryOne("INSERT INTO models(user_id,name,model_name,url) VALUES (?,'统计样本','fixture','http://localhost') RETURNING id", [actor.id]);
    const app = express(), audit = [];
    app.use(require('compression')());
    app.use(require('../server/services/critical-write-response').criticalWriteResponse);
    app.use(createAdminStatsRouter({
        authMiddleware(req, res, next) { req.user = actor; next(); },
        adminMiddleware(_req, res) { res.sendStatus(403); },
        logAction(_req, action, details) { audit.push({ action, details }); }, escapeCsvCell
    }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const url = 'http://127.0.0.1:' + server.address().port + '/details';
    const date = '?startDate=2026-12-01&endDate=2026-12-01';
    async function download(query) {
        const response = await fetch(url + '/export' + query);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('cache-control'), /no-store/);
        const csv = await response.text();
        assert.match(csv, /^时间,用户名/);
        return Papa.parse(csv, { header: true, skipEmptyLines: true }).data;
    }
    assert.deepEqual(await download(date), []);
    await execute(`INSERT INTO model_usage_events(user_id,model_id,token_count,created_at)
        SELECT ?, ?, i, '2026-12-01 08:00:00+08' FROM generate_series(1,10001) i`, [actor.id, model.id]);
    await execute(`INSERT INTO model_usage_events(user_id,model_id,token_count,created_at)
        VALUES (?,?,20,'2026-12-01 08:00:00+08'),(?,?,20,'2026-12-02 00:00:00+08')`, [other.id, model.id, actor.id, model.id]);
    const page = await (await fetch(url + date + '&limit=2')).json();
    assert.equal(page.total, 10001);
    const rows = await download(date);
    assert.equal(rows.length, page.total);
    assert.equal(rows[0].显示名, "'=名称");
    assert.deepEqual(rows.slice(0, 2).map(row => Number(row.总Token)), page.data.map(row => row.token_count));
    assert.ok(rows.every((row, i) => row.用户名 === actor.username && Number(row.总Token) === 10001 - i));
    assert.equal(audit.at(-1).action, '导出用量明细');
    assert.match(audit.at(-1).details, /10001/);
});
