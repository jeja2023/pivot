'use strict';

module.exports = {
    id: '202612140003_knowledge_reindex_control',
    description: '关联知识库重建批次与索引任务，暂停期间保留文档的唯一活动任务。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE knowledge_full_reindex_runs
                ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'full',
                ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;
            ALTER TABLE knowledge_ingestion_jobs ADD COLUMN IF NOT EXISTS reindex_run_id BIGINT
                REFERENCES knowledge_full_reindex_runs(id);
            UPDATE knowledge_ingestion_jobs j SET reindex_run_id = r.id
                FROM knowledge_full_reindex_runs r
                WHERE j.status IN ('queued', 'running', 'retry_wait', 'failed', 'cancelled') AND j.reindex_run_id IS NULL
                  AND substring(j.payload_json FROM '"fullReindexRunId"[[:space:]]*:[[:space:]]*([0-9]+)') = r.id::text;
            -- 旧版勾选和筛选重建未保存批次，只将能确认的手动重建逐份接入，不能按时间合并不同请求。
            WITH legacy AS (
                SELECT j.id, j.doc_id, j.created_at, u.id AS actor
                FROM knowledge_ingestion_jobs j
                JOIN users u ON u.id::text = substring(j.payload_json FROM '"requestedBy":([0-9]+),')
                WHERE j.status IN ('queued', 'running', 'retry_wait') AND j.reindex_run_id IS NULL
                  AND j.priority = 0 AND j.job_type = 'index'
                  AND j.payload_json = '{"requestedBy":' || u.id::text || ',"force":true,"resumeCoverage":false,"refreshOcrLocations":false}'
            ), inserted AS (
                INSERT INTO knowledge_full_reindex_runs (kind, requested_by, status, upper_doc_id, total, scanned, scheduled, created_at, completed_at)
                SELECT 'single', actor, 'completed', doc_id, 1, 1, 1, created_at, created_at FROM legacy
                RETURNING id, upper_doc_id
            )
            UPDATE knowledge_ingestion_jobs j SET reindex_run_id = i.id FROM legacy l
                JOIN inserted i ON i.upper_doc_id = l.doc_id WHERE l.id = j.id;
            CREATE INDEX IF NOT EXISTS idx_knowledge_ingestion_reindex_run
                ON knowledge_ingestion_jobs (reindex_run_id, status) WHERE reindex_run_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_knowledge_ingestion_reindex_active
                ON knowledge_ingestion_jobs (reindex_run_id) WHERE reindex_run_id IS NOT NULL
                AND status IN ('queued', 'running', 'retry_wait', 'paused');
            CREATE INDEX IF NOT EXISTS idx_knowledge_reindex_actor
                ON knowledge_full_reindex_runs (requested_by, id DESC) WHERE kind <> 'full';
            CREATE INDEX IF NOT EXISTS idx_knowledge_reindex_full
                ON knowledge_full_reindex_runs (id DESC) WHERE kind = 'full';
            DROP INDEX IF EXISTS idx_knowledge_ingestion_jobs_active_doc;
            CREATE UNIQUE INDEX idx_knowledge_ingestion_jobs_active_doc ON knowledge_ingestion_jobs(doc_id, job_type)
                WHERE status IN ('queued', 'running', 'retry_wait', 'paused');
        `);
    },
    async downPg(client) {
        await client.query(`
            UPDATE knowledge_ingestion_jobs SET status = 'queued', stage = 'queued' WHERE status = 'paused';
            DROP INDEX IF EXISTS idx_knowledge_ingestion_jobs_active_doc;
            CREATE UNIQUE INDEX idx_knowledge_ingestion_jobs_active_doc ON knowledge_ingestion_jobs(doc_id, job_type)
                WHERE status IN ('queued', 'running', 'retry_wait');
            ALTER TABLE knowledge_ingestion_jobs DROP COLUMN IF EXISTS reindex_run_id;
            DELETE FROM knowledge_full_reindex_runs WHERE kind <> 'full';
            ALTER TABLE knowledge_full_reindex_runs DROP COLUMN IF EXISTS paused_at, DROP COLUMN IF EXISTS kind;
        `);
    }
};
