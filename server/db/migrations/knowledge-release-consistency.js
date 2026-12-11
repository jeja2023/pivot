'use strict';

module.exports = [{
    id: '202612100002_knowledge_release_consistency',
    description: '知识库同步恢复、来源身份、索引暂存、文章版本、评测快照与治理分页。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE knowledge_docs ADD COLUMN IF NOT EXISTS index_stage_of BIGINT;
            ALTER TABLE knowledge_docs ADD COLUMN IF NOT EXISTS source_item_revision TEXT NOT NULL DEFAULT '';
            ALTER TABLE knowledge_document_versions ADD COLUMN IF NOT EXISTS title_snapshot TEXT NOT NULL DEFAULT '';
            ALTER TABLE knowledge_document_versions ADD COLUMN IF NOT EXISTS article_markdown TEXT;
            ALTER TABLE knowledge_source_sync_runs ADD COLUMN IF NOT EXISTS approval_id BIGINT;
            ALTER TABLE knowledge_source_sync_runs ADD COLUMN IF NOT EXISTS lease_id TEXT;
            ALTER TABLE knowledge_source_sync_runs ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
            ALTER TABLE knowledge_source_sync_runs ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE knowledge_wiki_compile_runs ADD COLUMN IF NOT EXISTS lease_id TEXT;
            ALTER TABLE knowledge_wiki_compile_runs ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
            ALTER TABLE knowledge_eval_cases ADD COLUMN IF NOT EXISTS expected_no_answer BOOLEAN;
            ALTER TABLE knowledge_eval_runs ADD COLUMN IF NOT EXISTS case_snapshot JSONB;
            ALTER TABLE knowledge_eval_runs ADD COLUMN IF NOT EXISTS lease_id TEXT;
            ALTER TABLE knowledge_eval_runs ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
            ALTER TABLE knowledge_eval_results ADD COLUMN IF NOT EXISTS case_snapshot JSONB;

            UPDATE knowledge_source_sync_runs
            SET status = 'failed', error_message = '上次服务退出时同步尚未完成，请重新发起。', completed_at = NOW(), updated_at = NOW()
            WHERE status = 'running' AND lease_id IS NULL;

            CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_source_sync_active
            ON knowledge_source_sync_runs(source_id) WHERE status IN ('queued', 'running');
            CREATE INDEX IF NOT EXISTS idx_knowledge_source_sync_queue
            ON knowledge_source_sync_runs(status, lease_until, id) WHERE status IN ('queued', 'running');
            CREATE INDEX IF NOT EXISTS idx_knowledge_eval_run_queue
            ON knowledge_eval_runs(status, lease_until, id) WHERE status IN ('queued', 'retry_wait', 'running');
            CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_eval_snapshotted_result
            ON knowledge_eval_results(run_id, case_id) WHERE case_snapshot IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_knowledge_documents_owner_cursor
            ON knowledge_documents(owner_user_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
            CREATE INDEX IF NOT EXISTS idx_knowledge_documents_source_uri
            ON knowledge_documents(source_id, canonical_uri) WHERE deleted_at IS NULL;

            WITH verified_mappings AS (
                SELECT p.document_id, p.source_id, MIN(p.canonical_uri) AS canonical_uri
                FROM knowledge_wiki_external_pages p
                WHERE p.document_id IS NOT NULL AND p.canonical_uri <> ''
                GROUP BY p.document_id, p.source_id HAVING COUNT(DISTINCT p.canonical_uri) = 1
            )
            UPDATE knowledge_documents d SET canonical_uri = m.canonical_uri
            FROM verified_mappings m
            WHERE m.document_id = d.id AND m.source_id = d.source_id AND d.deleted_at IS NULL
              AND d.canonical_uri LIKE 'uploads/knowledge_docs/%'
              AND NOT EXISTS (SELECT 1 FROM knowledge_documents other WHERE other.source_id = d.source_id
                  AND other.canonical_uri = m.canonical_uri AND other.id <> d.id AND other.deleted_at IS NULL);
        `);
    }
}];
