'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { getPgPool } = require('../server/db/pg-connection');
const { createAppsRouter } = require('../server/routes/apps');
const { getAppAvailability, getAppCatalog, isPinnableApp } = require('../server/services/app-availability');
const projectsMigration = require('../server/db/migrations/modeling-3d-projects');
const patchesMigration = require('../server/db/migrations/modeling-3d-patches');
const resourcesMigration = require('../server/db/migrations/modeling-3d-resources');
const jobsStageMigration = require('../server/db/migrations/modeling-3d-jobs-stage');
const retirementMigration = require('../server/db/migrations/modeling-3d-retirement');

const RETIRED_TABLES = [
    'modeling_3d_projects',
    'modeling_3d_patches',
    'modeling_3d_assets',
    'modeling_3d_files',
    'modeling_3d_grants',
    'modeling_3d_workers',
    'modeling_3d_jobs',
    'modeling_3d_events'
];

test('三维建模应用目录和路由已彻底下线', async t => {
    const apps = await getAppAvailability();
    assert.equal(apps.some(item => item.id === 'modeling-3d'), false);
    assert.equal(isPinnableApp('modeling-3d'), false);
    const catalog = await getAppCatalog({ id: 1, username: 'admin', role: 'admin', permissionTier: 'super_admin' });
    assert.equal(catalog.apps.some(item => item.id === 'modeling-3d'), false);

    const app = express();
    app.use(express.json());
    app.use('/api', createAppsRouter({
        authMiddleware: (req, _res, next) => { req.user = { id: 1, username: 'admin', role: 'admin' }; next(); },
        logAction: () => {},
        uploadLimiter: (_req, _res, next) => next(),
        upload: { single: () => (_req, _res, next) => next(), array: () => (_req, _res, next) => next() }
    }));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const base = `http://127.0.0.1:${server.address().port}/api/apps/modeling-3d`;
    for (const req of [
        fetch(`${base}/projects`),
        fetch(`${base}/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
        fetch(`${base}/assistant`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
        fetch(`${base}/assets`),
        fetch(`${base}/renders`)
    ]) {
        const res = await req;
        assert.equal(res.status, 404);
        await res.text();
    }
});

test('三维建模退役迁移幂等删除全部 modeling_3d_* 表并清理关联开关', { skip: !process.env.DATABASE_URL }, async () => {
    const client = await getPgPool().connect();
    try {
        await client.query('BEGIN');
        assert.equal(await retirementMigration.checkPg(client), true);
        await projectsMigration.upPg(client);
        await patchesMigration.upPg(client);
        await resourcesMigration.upPg(client);
        await jobsStageMigration.upPg(client);
        assert.equal(await retirementMigration.checkPg(client), false);
        await client.query("INSERT INTO app_settings (key, value) VALUES ('app_enabled:modeling-3d', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'");

        await retirementMigration.upPg(client);
        await retirementMigration.upPg(client);
        assert.equal(await retirementMigration.checkPg(client), true);

        const { rows: remaining } = await client.query(`
            SELECT table_name FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
        `, [RETIRED_TABLES]);
        assert.deepEqual(remaining, []);

        const { rows: settings } = await client.query("SELECT key FROM app_settings WHERE key = 'app_enabled:modeling-3d'");
        assert.deepEqual(settings, []);

        // 退役迁移已记录后，历史建表/补列迁移的 checkPg 应放行，避免每次重启循环重建再删除。
        assert.equal(await projectsMigration.checkPg(client), true);
        assert.equal(await patchesMigration.checkPg(client), true);
        assert.equal(await resourcesMigration.checkPg(client), true);
        assert.equal(await jobsStageMigration.checkPg(client), true);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});

test('重复执行三维建模历史与退役迁移时保持幂等且不再触发重建与告警', { skip: !process.env.DATABASE_URL }, async () => {
    const { runMigrationsPg } = require('../server/db/migrate');
    const secondRun = await runMigrationsPg({
        migrations: [projectsMigration, patchesMigration, resourcesMigration, jobsStageMigration, retirementMigration]
    });
    assert.deepEqual(secondRun, []);
});
