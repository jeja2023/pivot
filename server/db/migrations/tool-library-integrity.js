'use strict';

module.exports = [{
    id: '202612110002_tool_library_integrity',
    description: 'Fence OAuth credential updates and support durable tool library jobs.',
    async upPg(client) {
        await client.query(`
            ALTER TABLE connection_accounts ADD COLUMN IF NOT EXISTS auth_revision BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE connection_accounts ADD COLUMN IF NOT EXISTS endpoint_digest TEXT NOT NULL DEFAULT '';
            ALTER TABLE connection_accounts ADD COLUMN IF NOT EXISTS connector_digest TEXT NOT NULL DEFAULT '';
            ALTER TABLE connection_authorization_requests ADD COLUMN IF NOT EXISTS auth_revision BIGINT;
            ALTER TABLE connection_authorization_requests ADD COLUMN IF NOT EXISTS endpoint_digest TEXT NOT NULL DEFAULT '';
            ALTER TABLE connection_authorization_requests ADD COLUMN IF NOT EXISTS connector_digest TEXT NOT NULL DEFAULT '';
            UPDATE connection_authorization_requests SET status = 'expired', updated_at = NOW()
                WHERE auth_revision IS NULL AND status IN ('pending', 'processing');
            UPDATE connection_accounts a SET auth_state = 'unconnected', auth_revision = a.auth_revision + 1,
                last_error = '连接需要重新授权以绑定当前工具服务。', updated_at = NOW()
                FROM connector_definitions d WHERE d.id = a.connector_id AND d.auth_type = 'oauth2'
                AND a.auth_state IN ('authorizing', 'active', 'expiring', 'refresh_failed') AND a.connector_digest = '';
            ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS observed_catalog_release_id BIGINT REFERENCES tool_catalog_releases(id) ON DELETE SET NULL;
            ALTER TABLE tool_tasks ADD COLUMN IF NOT EXISTS dispatch_kind TEXT NOT NULL DEFAULT '';
            UPDATE tool_tasks SET status = 'failed', error_code = 'TOOL_TASK_INTERRUPTED',
                error_message = '升级前的工具任务未能确认结果，请重新提交。', updated_at = NOW()
                WHERE dispatch_kind = '' AND status = 'working' AND input_request->'toolRef' IS NOT NULL AND input_request->'input' IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_tool_tasks_library_dispatch ON tool_tasks(created_at, id)
                WHERE dispatch_kind = 'tool_library' AND status = 'working';
        `);
    }
}];
