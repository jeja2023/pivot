'use strict';

// 只跟踪业务状态变化，不为心跳、进度、文本更新复制记录。事件与业务行同事务提交。
const sources = [
    ['agent_runs', 'agent', '任务', 'status'],
    ['chat_conversation_turns', 'chat', '对话轮次', 'status'],
    ['document_jobs', 'document', '文档作业', 'status'],
    ['transcription_jobs', 'speech', '转写作业', 'status'],
    ['analysis_query_jobs', 'analysis', '分析作业', 'status'],
    ['agent_artifact_delivery_intents', 'delivery', '文件交付', 'state'],
    ['audit_export_jobs', 'audit', '合规包', 'status']
];

module.exports = [{
    id: '202612140001_operation_audit',
    description: '统一操作审计、任务状态与分卷合规包',
    async upPg(client) {
        await client.query(`
            ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS audit_meta JSONB;
            ALTER TABLE model_usage_events ADD COLUMN IF NOT EXISTS audit_meta JSONB;
            ALTER TABLE api_call_logs ADD COLUMN IF NOT EXISTS audit_meta JSONB;
            ALTER TABLE mcp_call_logs ADD COLUMN IF NOT EXISTS audit_meta JSONB;
            CREATE INDEX IF NOT EXISTS idx_audit_time_id ON audit_logs ("timestamp" DESC NULLS LAST,id DESC);
            CREATE INDEX IF NOT EXISTS idx_audit_request ON audit_logs ((audit_meta->>'requestId')) WHERE audit_meta IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_audit_run ON audit_logs ((audit_meta->>'runId')) WHERE audit_meta IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_audit_operation ON audit_logs ((audit_meta->>'operationId')) WHERE audit_meta IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_mcp_log_time ON mcp_call_logs(created_at,id);
            CREATE TABLE IF NOT EXISTS audit_export_jobs (
                id UUID PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                filters JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL,
                completed_at TIMESTAMPTZ, bytes BIGINT, error_code TEXT
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_one_export ON audit_export_jobs(user_id) WHERE status='queued';
            CREATE INDEX IF NOT EXISTS idx_audit_expiry ON audit_export_jobs(expires_at);
            CREATE TABLE IF NOT EXISTS audit_export_parts (
                job_id UUID REFERENCES audit_export_jobs(id) ON DELETE CASCADE,
                part INTEGER NOT NULL, content BYTEA NOT NULL, PRIMARY KEY(job_id, part)
            );
            ${require('./operation-transition-sql')(false)}
        `);
        for (const table of ['audit_export_jobs', 'audit_export_parts']) {
            await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON ${table};
                CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${table}
                FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()`);
        }
        for (const [table, domain, label, column] of sources) {
            await client.query(`DROP TRIGGER IF EXISTS pivot_operation_state ON ${table};
                CREATE TRIGGER pivot_operation_state AFTER INSERT OR UPDATE OF ${column} ON ${table}
                FOR EACH ROW EXECUTE FUNCTION pivot_operation_transition('${domain}','${label}')`);
        }
    },
    async downPg(client) {
        for (const [table] of sources) await client.query(`DROP TRIGGER IF EXISTS pivot_operation_state ON ${table}`);
        // 旧服务可忽略新列。回退时保留历史证据和到期前的导出任务。
        await client.query('DROP FUNCTION IF EXISTS pivot_operation_transition()');
    }
}];
