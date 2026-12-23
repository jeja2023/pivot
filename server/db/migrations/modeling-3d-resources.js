'use strict';

const tables = ['modeling_3d_assets', 'modeling_3d_files', 'modeling_3d_grants', 'modeling_3d_workers', 'modeling_3d_jobs', 'modeling_3d_events'];

module.exports = {
    id: '202612230002_modeling_3d_resources',
    description: '版本化三维资源、账号授权、独立渲染队列和渲染记录。',
    async upPg(client) {
        await client.query(`
            CREATE TABLE IF NOT EXISTS modeling_3d_assets (
                asset_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
                digest TEXT NOT NULL, manifest JSONB NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(asset_id, version)
            );
            CREATE TABLE IF NOT EXISTS modeling_3d_files (
                asset_id TEXT NOT NULL, version INTEGER NOT NULL, part TEXT NOT NULL,
                digest TEXT NOT NULL, content BYTEA NOT NULL,
                PRIMARY KEY(asset_id, version, part),
                FOREIGN KEY(asset_id, version) REFERENCES modeling_3d_assets ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS modeling_3d_grants (
                asset_id TEXT NOT NULL, version INTEGER NOT NULL,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                PRIMARY KEY(user_id, asset_id, version),
                FOREIGN KEY(asset_id, version) REFERENCES modeling_3d_assets ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_modeling_grant_version ON modeling_3d_grants(asset_id, version);
            CREATE TABLE IF NOT EXISTS modeling_3d_workers (
                id TEXT PRIMARY KEY, caps JSONB NOT NULL, heartbeat TIMESTAMPTZ NOT NULL
            );
            CREATE TABLE IF NOT EXISTS modeling_3d_jobs (
                id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                project_id TEXT NOT NULL REFERENCES modeling_3d_projects(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL, snapshot JSONB NOT NULL, settings JSONB NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('queued','running','failed','cancelled','completed','expired')),
                attempts INTEGER NOT NULL DEFAULT 0, worker_id TEXT, lease TEXT, lease_until TIMESTAMPTZ,
                stage TEXT, reason TEXT, result BYTEA, digest TEXT, expires_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_modeling_job_status ON modeling_3d_jobs(status, created_at);
            CREATE INDEX IF NOT EXISTS idx_modeling_job_owner ON modeling_3d_jobs(user_id, project_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_modeling_job_project ON modeling_3d_jobs(project_id);
            CREATE TABLE IF NOT EXISTS modeling_3d_events (
                id BIGSERIAL PRIMARY KEY, user_id INTEGER, subject TEXT NOT NULL, action TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_modeling_event_subject ON modeling_3d_events(subject, created_at);
        `);
        for (const name of tables) await client.query(`
            DROP TRIGGER IF EXISTS pivot_common_recovery_write ON "${name}";
            CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${name}"
            FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()`);
    },
    async checkPg(client) {
        const result = await client.query(`SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE n.nspname = current_schema() AND c.relname = ANY($1) AND NOT t.tgisinternal
            AND p.proname = 'pivot_common_recovery_write_barrier'
            AND t.tgname = 'pivot_common_recovery_write' AND t.tgenabled = 'O' AND t.tgtype = 62`, [tables]);
        return result.rowCount === tables.length;
    },
    async downPg(client) {
        for (const name of [...tables].reverse()) await client.query(`DROP TABLE IF EXISTS "${name}"`);
    }
};
