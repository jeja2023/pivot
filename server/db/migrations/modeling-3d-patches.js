'use strict';

module.exports = {
    id: '202612230001_modeling_3d_patches',
    description: '按三维项目保存增量补丁回执，历史快照轮换后仍防止重复提交。',
    async upPg(client) {
        await client.query(`CREATE TABLE IF NOT EXISTS modeling_3d_patches (
            project_id TEXT NOT NULL REFERENCES modeling_3d_projects(id) ON DELETE CASCADE,
            patch_id TEXT NOT NULL,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            digest TEXT NOT NULL,
            revision INTEGER NOT NULL,
            selected_id TEXT,
            operations_json JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (project_id, patch_id)
        )`);
        for (const table of ['modeling_3d_projects', 'modeling_3d_patches']) {
            await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON "${table}";
                CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${table}"
                FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()`);
        }
    },
    async checkPg(client) {
        if (await require('./modeling-3d-retirement').isModeling3dRetired(client)) return true;
        const result = await client.query(`SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema()
            AND c.relname IN ('modeling_3d_projects', 'modeling_3d_patches') AND t.tgname = 'pivot_common_recovery_write'
            AND t.tgenabled = 'O' AND t.tgtype = 62`);
        return result.rowCount === 2;
    },
    async downPg(client) {
        await client.query('DROP TABLE IF EXISTS modeling_3d_patches');
    }
};
