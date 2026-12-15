'use strict';

async function limitKnowledgeLockWait(trx) {
    // 只缩短当前事务的锁等待，保留数据库已有的更短限制。
    await trx.execute(`SELECT set_config('lock_timeout',
        LEAST(NULLIF(setting::integer, 0), 2000)::text, true)
        FROM pg_settings WHERE name = 'lock_timeout'`);
}

async function lockKnowledgeDocument(trx, docId, userId) {
    const rows = await trx.query('SELECT id FROM knowledge_docs WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE', [docId, userId]);
    return rows.length > 0;
}

async function lockCurrentKnowledgeLease(trx, { jobId, docId, userId, workerId, attempts }) {
    return trx.queryOne("SELECT id FROM knowledge_ingestion_jobs WHERE id = ? AND doc_id = ? AND user_id = ? AND status = 'running' AND locked_by = ? AND attempts = ? FOR UPDATE", [jobId, docId, userId, workerId, attempts]);
}

module.exports = { limitKnowledgeLockWait, lockKnowledgeDocument, lockCurrentKnowledgeLease };
