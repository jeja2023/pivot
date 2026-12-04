const { queryOne, transaction } = require('../db/client');
const { logger } = require('../logger');
const { getBeijingTimestamp } = require('../time');
const { clearKnowledgeGraphForDocument } = require('./knowledge-graph');
const { lockCurrentKnowledgeLease } = require('../repositories/knowledge-ingestion-lease');

const CHUNK_BATCH_SIZE = 200;
const STAGE_STATEMENT_TIMEOUT_MS = 120_000;

async function listChunkIds(executor, targetDocId) {
    const rows = await executor.query('SELECT id FROM knowledge_chunks WHERE doc_id = ? ORDER BY id ASC', [targetDocId]);
    return (rows || []).map(row => row.id).filter(Boolean);
}

async function deleteChunkIdsInBatches(executor, docId, chunkIds) {
    for (let index = 0; index < chunkIds.length; index += CHUNK_BATCH_SIZE) {
        const batch = chunkIds.slice(index, index + CHUNK_BATCH_SIZE);
        const placeholders = batch.map(() => '?').join(',');
        await executor.execute(`DELETE FROM knowledge_chunks WHERE id IN (${placeholders}) AND doc_id = ?`, [...batch, docId]);
    }
}

async function createKnowledgeIndexStage({ doc, userId }) {
    const now = getBeijingTimestamp();
    return await queryOne(`
        INSERT INTO knowledge_docs (
            user_id, collection_id, name, status, is_enabled, chunk_count, indexed_chunks, progress,
            error_message, source_path, source_size, source_hash, created_at, updated_at
        ) VALUES (?, ?, ?, 'processing', 0, 0, 0, 0, '', ?, ?, ?, ?, ?)
        RETURNING id
    `, [userId, doc.collection_id || null, doc.name, doc.source_path || '', Number(doc.source_size || 0), doc.source_hash || '', now, now]);
}

async function discardKnowledgeIndexStage(stageId, deps = {}) {
    if (!stageId) return;
    const clearGraph = deps.clearKnowledgeGraphForDocument || clearKnowledgeGraphForDocument;
    const runTransaction = deps.transaction || transaction;
    try { await clearGraph(stageId); } catch (error) {
        logger.warn({ err: error.message, docId: stageId }, '清理知识库暂存图谱失败');
    }
    // 分批先删分块再删暂存文档，避免外键 ON DELETE CASCADE 一次性更新 3 个 GIN + 向量索引触发 20s statement_timeout。
    await runTransaction(async trx => {
        const chunkIds = await listChunkIds(trx, stageId);
        await deleteChunkIdsInBatches(trx, stageId, chunkIds);
        await trx.execute('DELETE FROM knowledge_docs WHERE id = ?', [stageId]);
    }, { statementTimeoutMs: STAGE_STATEMENT_TIMEOUT_MS });
}

async function swapKnowledgeIndexStage({ docId, stageId, userId, chunkCount, sourceHash, indexStatus = 'ready', coverageWarning = '', extractionCoverage = {}, indexFingerprint = '', enqueueLifecycle = null, lease = null, deps = {} }) {
    const now = getBeijingTimestamp();
    const runTransaction = deps.transaction || transaction;
    const lockLease = deps.lockCurrentKnowledgeLease || lockCurrentKnowledgeLease;
    await runTransaction(async trx => {
        if (lease) {
            const held = await lockLease(trx, { ...lease, docId, userId });
            if (!held) throw Object.assign(new Error('知识库索引任务租约已失效，不能切换索引。'), { code: 'KNOWLEDGE_JOB_LEASE_LOST' });
        }
        const target = await trx.query('SELECT id FROM knowledge_docs WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE', [docId, userId]);
        if (!target.length) throw new Error('文档已删除或无权访问，无法切换索引');
        const oldIds = await listChunkIds(trx, docId);
        for (let index = 0; index < oldIds.length; index += CHUNK_BATCH_SIZE) {
            const batch = oldIds.slice(index, index + CHUNK_BATCH_SIZE);
            const placeholders = batch.map(() => '?').join(',');
            await trx.execute(`DELETE FROM knowledge_relations WHERE source_chunk_id IN (${placeholders})`, batch);
            await trx.execute(`DELETE FROM knowledge_entity_mentions WHERE chunk_id IN (${placeholders})`, batch);
        }
        await deleteChunkIdsInBatches(trx, docId, oldIds);
        // 修改 doc_id 会阻断 PostgreSQL HOT 更新并写入全部 GIN/向量索引，按批切换避免单条大 UPDATE 击穿 statement_timeout。
        const stageIds = await listChunkIds(trx, stageId);
        for (let index = 0; index < stageIds.length; index += CHUNK_BATCH_SIZE) {
            const batch = stageIds.slice(index, index + CHUNK_BATCH_SIZE);
            const placeholders = batch.map(() => '?').join(',');
            await trx.execute(`UPDATE knowledge_chunks SET doc_id = ? WHERE id IN (${placeholders}) AND doc_id = ?`, [docId, ...batch, stageId]);
        }
        await trx.execute('UPDATE knowledge_entity_mentions SET doc_id = ? WHERE doc_id = ?', [docId, stageId]);
        await trx.execute('UPDATE knowledge_relations SET source_doc_id = ? WHERE source_doc_id = ?', [docId, stageId]);
        await trx.execute('UPDATE knowledge_graph_claim_evidence SET source_doc_id = ? WHERE source_doc_id = ?', [docId, stageId]);
        await trx.execute('UPDATE knowledge_entities SET source_doc_id = ? WHERE source_doc_id = ?', [docId, stageId]);
        await trx.execute(`
            UPDATE knowledge_docs
            SET status = ?, chunk_count = ?, indexed_chunks = ?, progress = 100,
                error_message = ?, source_hash = ?, extraction_coverage_json = ?::jsonb, index_fingerprint = ?, processed_at = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL
        `, [indexStatus === 'lexical_ready' ? 'lexical_ready' : 'ready', chunkCount, chunkCount, String(coverageWarning).slice(0, 1000), sourceHash || '', JSON.stringify(extractionCoverage || {}), indexFingerprint, now, now, docId, userId]);
        await trx.execute('DELETE FROM knowledge_docs WHERE id = ?', [stageId]);
        if (typeof enqueueLifecycle === 'function') await enqueueLifecycle(trx);
    }, { statementTimeoutMs: STAGE_STATEMENT_TIMEOUT_MS });
}

module.exports = { CHUNK_BATCH_SIZE, STAGE_STATEMENT_TIMEOUT_MS, createKnowledgeIndexStage, discardKnowledgeIndexStage, swapKnowledgeIndexStage };
