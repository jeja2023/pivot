'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const express = require('express');
const { getPgPool } = require('../server/db/pg-connection');
const { createAppsRouter } = require('../server/routes/apps');
const { getAppAvailability, getAppCatalog, isPinnableApp } = require('../server/services/app-availability');
const { connectorHeartbeatPayload } = require('../server/services/agent-local-connector');
const workspaceAuthMigration = require('../server/db/migrations/workspace-authorizations');
const workspaceRecoveryMigration = require('../server/db/migrations/common-recovery-workspace-authorizations');
const workspaceMemoryMigration = require('../server/db/migrations/workspace-memory-source-lifecycle')[0];
const retirementMigration = require('../server/db/migrations/code-workspace-retirement');

const ACTIVE_TABLES = [
    'workspace_authorization_policy',
    'workspace_authorizations',
    'workspace_memory_source_events'
];
const ARCHIVED_TABLES = ACTIVE_TABLES.map(name => `archived_${name}`);

test('代码开发应用目录、开关和路由已安全下线', async t => {
    const apps = await getAppAvailability();
    assert.equal(apps.some(item => item.id === 'code-workspace'), false);
    assert.equal(isPinnableApp('code-workspace'), false);
    const catalog = await getAppCatalog({ id: 1, username: 'admin', role: 'admin', permissionTier: 'super_admin' });
    assert.equal(catalog.apps.some(item => item.id === 'code-workspace'), false);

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
    const base = `http://127.0.0.1:${server.address().port}/api/apps/code-workspace`;
    const projectId = 'a'.repeat(32);
    for (const req of [
        fetch(`${base}/projects/${projectId}/overview`),
        fetch(`${base}/projects/${projectId}/actions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
        fetch(`${base}/authorizations`),
        fetch(`${base}/turns`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    ]) {
        const res = await req;
        assert.equal(res.status, 404);
        await res.text();
    }
});

test('心跳签名不再兼容已退役的 automaticAuthorization 与 renderCaps 字段', () => {
    const keys = crypto.generateKeyPairSync('ed25519');
    const payload = connectorHeartbeatPayload({
        nonce: 'n-123',
        deviceId: 'dev-1',
        grants: {
            local_workspace: { authorized: true, automaticAuthorization: { id: 'legacy-grant', version: 1 } },
            local_blender: { authorized: true, renderCaps: { maxWidth: 1920 } }
        }
    });
    assert.equal(payload, 'connector:n-123:dev-1');
    const signature = crypto.sign(null, Buffer.from(payload), keys.privateKey);
    assert.equal(crypto.verify(null, Buffer.from(payload), keys.publicKey, signature), true);
});

test('代码开发退役迁移幂等归档全部专属表并兼容历史 checkPg 与回滚', { skip: !process.env.DATABASE_URL }, async () => {
    const client = await getPgPool().connect();
    try {
        await client.query('BEGIN');
        assert.equal(await retirementMigration.checkPg(client), true);
        await retirementMigration.downPg(client);
        const { rows: restored } = await client.query(`
            SELECT table_name FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
        `, [ACTIVE_TABLES]);
        if (restored.length < ACTIVE_TABLES.length) {
            await workspaceAuthMigration.upPg(client);
            await workspaceRecoveryMigration.upPg(client);
            await workspaceMemoryMigration.upPg(client);
        }
        assert.equal(await retirementMigration.checkPg(client), false);
        await client.query("INSERT INTO app_settings (key, value) VALUES ('app_enabled:code-workspace', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'");

        await retirementMigration.upPg(client);
        await retirementMigration.upPg(client);
        assert.equal(await retirementMigration.checkPg(client), true);
        assert.equal(await workspaceAuthMigration.checkPg(client), true);
        assert.equal(await workspaceRecoveryMigration.checkPg(client), true);

        const { rows: active } = await client.query(`
            SELECT table_name FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
        `, [ACTIVE_TABLES]);
        assert.deepEqual(active, []);

        const { rows: archived } = await client.query(`
            SELECT table_name FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
        `, [ARCHIVED_TABLES]);
        assert.equal(archived.length, ARCHIVED_TABLES.length);

        const { rows: settings } = await client.query("SELECT key FROM app_settings WHERE key = 'app_enabled:code-workspace'");
        assert.deepEqual(settings, []);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});
