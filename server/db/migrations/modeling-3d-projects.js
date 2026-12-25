'use strict';

module.exports = {
    id: '202612210101_modeling_3d_projects',
    description: '新增三维建模项目持久化表，按账号隔离并保留最近 30 个参数历史版本。',
    async upPg(client) {
        await client.query(`CREATE TABLE IF NOT EXISTS modeling_3d_projects (
            id TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1,
            object_count INTEGER NOT NULL DEFAULT 1,
            versions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_modeling_3d_projects_user_updated
            ON modeling_3d_projects (user_id, updated_at DESC);`);
    },
    async checkPg(client) {
        if (await require('./modeling-3d-retirement').isModeling3dRetired(client)) return true;
        const res = await client.query(`SELECT 1
            FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = 'modeling_3d_projects'`);
        return res.rowCount > 0;
    },
    async downPg(client) {
        await client.query('DROP TABLE IF EXISTS modeling_3d_projects');
    }
};
