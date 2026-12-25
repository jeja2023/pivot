'use strict';

const RETIRED_TABLES = [
    'modeling_3d_events',
    'modeling_3d_jobs',
    'modeling_3d_workers',
    'modeling_3d_grants',
    'modeling_3d_files',
    'modeling_3d_assets',
    'modeling_3d_patches',
    'modeling_3d_projects'
];

const RETIREMENT_MIGRATION_ID = '202612250001_modeling_3d_retirement';

async function isModeling3dRetired(client) {
    const { rows } = await client.query(`
        SELECT EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_name = 'schema_migrations'
        ) AS has_table
    `);
    if (!rows[0]?.has_table) return false;
    const res = await client.query('SELECT 1 FROM schema_migrations WHERE id = $1 LIMIT 1', [RETIREMENT_MIGRATION_ID]);
    return res.rowCount > 0;
}

module.exports = {
    id: RETIREMENT_MIGRATION_ID,
    description: '彻底下线三维建模与本机 Blender 能力，删除全部 modeling_3d_* 业务表及相关应用开关记录。',
    isModeling3dRetired,
    async upPg(client) {
        await client.query("SET LOCAL lock_timeout = '5s'");
        for (const table of RETIRED_TABLES) {
            await client.query(`
                DO $$
                BEGIN
                    EXECUTE format('DROP TABLE IF EXISTS %I.%I CASCADE', current_schema(), '${table}');
                END
                $$;
            `);
        }
        await client.query(`
            DO $$
            BEGIN
                IF to_regclass(format('%I.app_settings', current_schema())) IS NOT NULL THEN
                    DELETE FROM app_settings WHERE key = 'app_enabled:modeling-3d';
                END IF;
                IF to_regclass(format('%I.agent_local_connector_tasks', current_schema())) IS NOT NULL THEN
                    UPDATE agent_local_connector_tasks
                    SET state = 'cancelled', claim_token_hash = NULL, lease_expires_at = NULL, updated_at = NOW()
                    WHERE grant_type = 'local_blender' AND state IN ('pending', 'claimed');
                END IF;
                IF to_regclass(format('%I.agent_local_connector_grants', current_schema())) IS NOT NULL THEN
                    DELETE FROM agent_local_connector_grants WHERE grant_type = 'local_blender';
                END IF;
            END
            $$;
        `);
    },
    async checkPg(client) {
        const { rows } = await client.query(`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = current_schema()
              AND table_name = ANY($1::text[])
        `, [RETIRED_TABLES]);
        return rows.length === 0;
    }
};
