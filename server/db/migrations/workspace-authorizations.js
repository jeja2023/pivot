'use strict';

module.exports = {
    id: '202612220001_workspace_authorizations',
    description: '保存项目限时授权及站点停用批次，撤权后旧设备心跳不能恢复授权。',
    async upPg(client) {
        await client.query(`CREATE TABLE IF NOT EXISTS workspace_authorization_policy (
            singleton BOOLEAN PRIMARY KEY CHECK (singleton), enabled BOOLEAN NOT NULL, epoch INTEGER NOT NULL DEFAULT 0,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_by BIGINT
        );
        INSERT INTO workspace_authorization_policy (singleton,enabled) VALUES (TRUE,TRUE) ON CONFLICT DO NOTHING;
        CREATE TABLE IF NOT EXISTS workspace_authorizations (
            id TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, device_id TEXT NOT NULL,
            scope JSONB NOT NULL, epoch INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ, reason TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_workspace_authorizations_owner ON workspace_authorizations(user_id,device_id,created_at DESC);`);
    },
    async checkPg(client) {
        const result = await client.query(`SELECT table_name FROM information_schema.tables
            WHERE table_schema=current_schema() AND table_name IN ('workspace_authorizations','workspace_authorization_policy','archived_workspace_authorizations','archived_workspace_authorization_policy')`);
        const names = new Set(result.rows.map(row => row.table_name));
        return (names.has('workspace_authorizations') && names.has('workspace_authorization_policy'))
            || (names.has('archived_workspace_authorizations') && names.has('archived_workspace_authorization_policy'));
    },
    async downPg(client) {
        await client.query('DROP TABLE IF EXISTS workspace_authorizations,workspace_authorization_policy');
    }
};
