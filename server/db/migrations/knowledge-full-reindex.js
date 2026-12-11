'use strict';

module.exports = [{
    id: '202612110001_knowledge_full_reindex',
    description: '保存全库重建的范围、调度进度和恢复位置。',
    async upPg(client) {
        await client.query(`
            CREATE TABLE IF NOT EXISTS knowledge_full_reindex_runs (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                requested_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
                status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'cancelled')),
                upper_doc_id BIGINT NOT NULL,
                cursor_doc_id BIGINT NOT NULL DEFAULT 0,
                total BIGINT NOT NULL,
                scanned BIGINT NOT NULL DEFAULT 0,
                scheduled BIGINT NOT NULL DEFAULT 0,
                already_processing BIGINT NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                completed_at TIMESTAMPTZ
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_full_reindex_active
                ON knowledge_full_reindex_runs ((true)) WHERE status IN ('queued', 'running');
            DROP TRIGGER IF EXISTS pivot_common_recovery_write ON knowledge_full_reindex_runs;
            CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON knowledge_full_reindex_runs
                FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier();
        `);
    }
}];
