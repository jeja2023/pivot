'use strict';

const ARCHIVED_TABLES = [
    'workspace_authorization_policy',
    'workspace_authorizations',
    'workspace_memory_source_events'
];

async function renameWorkspaceTables(client, restore = false) {
    await client.query("SET LOCAL lock_timeout = '5s'");
    for (const table of ARCHIVED_TABLES) {
        const source = restore ? `archived_${table}` : table;
        const target = restore ? table : `archived_${table}`;
        await client.query(`
            DO $$
            DECLARE
                schema_name text := current_schema();
            BEGIN
                IF to_regclass(format('%I.%I', schema_name, '${source}')) IS NULL THEN
                    RETURN;
                END IF;
                IF to_regclass(format('%I.%I', schema_name, '${target}')) IS NOT NULL THEN
                    RAISE EXCEPTION '代码开发原表和归档表同时存在，需人工核对：%', '${table}';
                END IF;
                EXECUTE format('ALTER TABLE %I.%I RENAME TO %I', schema_name, '${source}', '${target}');
            END
            $$;
        `);
    }
}

module.exports = {
    id: '202612250002_code_workspace_retirement',
    description: '安全下线代码开发应用：归档授权策略、限时授权与记忆来源事件表，清理开关与在途本机连接器授权任务，保留历史会话/审计/运行记录。',
    async upPg(client) {
        await renameWorkspaceTables(client, false);
        await client.query(`
            DO $$
            BEGIN
                IF to_regclass(format('%I.app_settings', current_schema())) IS NOT NULL THEN
                    DELETE FROM app_settings WHERE key = 'app_enabled:code-workspace';
                END IF;
                IF to_regclass(format('%I.agent_local_connector_tasks', current_schema())) IS NOT NULL THEN
                    UPDATE agent_local_connector_tasks
                    SET state = 'cancelled', claim_token_hash = NULL, lease_expires_at = NULL, updated_at = NOW()
                    WHERE grant_type = 'local_workspace' AND state IN ('pending', 'claimed');
                END IF;
                IF to_regclass(format('%I.agent_local_connector_grants', current_schema())) IS NOT NULL THEN
                    DELETE FROM agent_local_connector_grants WHERE grant_type = 'local_workspace';
                END IF;
            END
            $$;
        `);
    },
    async downPg(client) {
        await renameWorkspaceTables(client, true);
    },
    async checkPg(client) {
        const { rows } = await client.query(`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = current_schema()
              AND table_name = ANY($1::text[])
        `, [ARCHIVED_TABLES]);
        return rows.length === 0;
    }
};
