'use strict';

const { randomUUID } = require('node:crypto');

// 调用方已在同一事务中按权限选出并锁定文档。只允许活动任务唯一索引吸收并发入队冲突。
async function insertKnowledgeReindexJobs(trx, docs, { runId, requestedBy, full = false }) {
    if (!docs.length) return new Set();
    const payload = { force: true, requestedBy, ...(full ? { fullReindexRunId: Number(runId) } : {}) };
    const rows = await trx.query(`
        INSERT INTO knowledge_ingestion_jobs (
            doc_id, user_id, job_type, stage, status, priority, idempotency_key,
            payload_json, reindex_run_id, created_at, updated_at
        )
        SELECT doc_id, user_id, 'index', 'queued', 'queued', ?, job_key, ?, ?, NOW(), NOW()
        FROM unnest(?::bigint[], ?::bigint[], ?::text[]) AS batch(doc_id, user_id, job_key)
        ORDER BY doc_id
        ON CONFLICT (doc_id, job_type) WHERE status IN ('queued', 'running', 'retry_wait', 'paused')
        DO NOTHING RETURNING doc_id
    `, [full ? -5 : 0, JSON.stringify(payload), runId, docs.map(doc => doc.id),
        docs.map(doc => doc.user_id), docs.map(doc => `index:${doc.id}:${randomUUID()}`)]);
    return new Set(rows.map(row => Number(row.doc_id)));
}

async function lockProcessingDocumentsForCancellation(trx, runIds) {
    // 只有未发布的文档要在取消后写回错误状态，其他文档仍可在索引切换途中终止。
    await trx.query(`SELECT d.id FROM knowledge_docs d
        JOIN knowledge_ingestion_jobs j ON j.doc_id = d.id
        WHERE j.reindex_run_id = ANY(?::bigint[]) AND j.status IN ('queued', 'running', 'retry_wait', 'paused')
          AND d.deleted_at IS NULL AND d.status = 'processing' AND COALESCE(d.chunk_count, 0) = 0
        ORDER BY d.id FOR UPDATE OF d`, [runIds]);
}

module.exports = { insertKnowledgeReindexJobs, lockProcessingDocumentsForCancellation };
