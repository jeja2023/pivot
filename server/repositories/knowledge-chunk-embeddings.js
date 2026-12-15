'use strict';

const { query, transaction } = require('../db/client');
const { limitKnowledgeLockWait, lockCurrentKnowledgeLease } = require('./knowledge-ingestion-lease');

async function listMissingChunkEmbeddings({ doc, userId, profile }, afterId, limit) {
    return query(`
        SELECT c.id, c.heading_path, c.content
        FROM knowledge_chunks c JOIN knowledge_docs d ON d.id = c.doc_id
        WHERE d.id = ? AND d.user_id = ? AND d.source_hash = ? AND d.deleted_at IS NULL
          AND d.index_stage_of IS NULL AND d.status IN ('ready', 'lexical_ready')
          AND COALESCE(d.lifecycle_status, 'published') NOT IN ('expired', 'archived')
          AND c.id > ? AND (c.embedding IS NULL OR COALESCE(c.embedding_profile, '') <> ?)
        ORDER BY c.id LIMIT ?
    `, [doc.id, userId, doc.source_hash, afterId, profile, limit]);
}

// 模型请求在事务外完成。每批只锁当前文档与本次租约，保留原分块、版本和引用标识。
async function saveChunkEmbeddings({ doc, userId, profile, lease, signal }, vectors, finalize) {
    return transaction(async trx => {
        signal?.throwIfAborted();
        await limitKnowledgeLockWait(trx);
        const current = await trx.queryOne(`SELECT id FROM knowledge_docs
            WHERE id = ? AND user_id = ? AND source_hash = ? AND deleted_at IS NULL
              AND index_stage_of IS NULL AND status IN ('ready', 'lexical_ready')
              AND COALESCE(lifecycle_status, 'published') NOT IN ('expired', 'archived')
            FOR UPDATE`, [doc.id, userId, doc.source_hash]);
        if (!current) return { skipped: true };
        if (!await lockCurrentKnowledgeLease(trx, { ...lease, docId: doc.id, userId })) {
            throw Object.assign(new Error('索引任务已停止，不能补齐向量。'), { code: 'KNOWLEDGE_JOB_LEASE_LOST' });
        }
        signal?.throwIfAborted();
        if (vectors.length) {
            await trx.execute(`UPDATE knowledge_chunks c
                SET embedding = item.embedding::vector, embedding_profile = ?, embedding_dimensions = item.dimensions
                FROM jsonb_to_recordset(?::jsonb) AS item(id bigint, embedding text, dimensions integer)
                WHERE c.doc_id = ? AND c.id = item.id
                  AND (c.embedding IS NULL OR COALESCE(c.embedding_profile, '') <> ?)`,
            [profile, JSON.stringify(vectors), doc.id, profile]);
        }
        if (!finalize) return {};
        const coverage = await trx.queryOne(`SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE embedding IS NULL OR COALESCE(embedding_profile, '') <> ?) AS missing
            FROM knowledge_chunks WHERE doc_id = ?`, [profile, doc.id]);
        const chunkCount = Number(coverage.total);
        const missingEmbeddings = Number(coverage.missing);
        if (!chunkCount || chunkCount !== Number(doc.chunk_count)) return { skipped: true };
        const indexStatus = missingEmbeddings ? 'lexical_ready' : 'ready';
        await trx.execute(`UPDATE knowledge_docs SET status = ?, updated_at = NOW()
            WHERE id = ? AND user_id = ?`, [indexStatus, doc.id, userId]);
        if (!missingEmbeddings) {
            await trx.execute(`UPDATE knowledge_document_versions v SET embedding_profile = ?, updated_at = NOW()
                FROM knowledge_documents d WHERE d.legacy_doc_id = ? AND d.owner_user_id = ?
                  AND d.deleted_at IS NULL AND v.id = d.current_version_id AND v.document_id = d.id
                  AND v.legacy_doc_id = d.legacy_doc_id AND v.status = 'published'
                  AND v.embedding_profile IS DISTINCT FROM ?`, [profile, doc.id, userId, profile]);
        }
        return { chunkCount, missingEmbeddings, indexStatus, degraded: missingEmbeddings > 0 };
    });
}

module.exports = { listMissingChunkEmbeddings, saveChunkEmbeddings };
