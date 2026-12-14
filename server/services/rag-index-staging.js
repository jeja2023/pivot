const { query, queryOne, transaction } = require('../db/client');
const { logger } = require('../logger');
const { getBeijingTimestamp } = require('../time');
const { clearKnowledgeGraphForDocument } = require('./knowledge-graph');
const { refreshGraphClaims } = require('./knowledge-graph-facts');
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
            error_message, source_path, source_size, source_hash, created_at, updated_at, index_stage_of
        ) VALUES (?, ?, ?, 'processing', 0, 0, 0, 0, '', ?, ?, ?, ?, ?, ?)
        RETURNING id
    `, [userId, doc.collection_id || null, doc.name, doc.source_path || '', Number(doc.source_size || 0), doc.source_hash || '', now, now, doc.id]);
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

async function swapKnowledgeIndexStage({ docId, stageId, userId, chunkCount, sourceHash, indexStatus = 'ready', coverageWarning = '', extractionCoverage = {}, indexFingerprint = '', enqueueLifecycle = null, lease = null, signal, deps = {} }) {
    const now = getBeijingTimestamp();
    const runTransaction = deps.transaction || transaction;
    const lockLease = deps.lockCurrentKnowledgeLease || lockCurrentKnowledgeLease;
    await runTransaction(async trx => {
        async function assertLease() {
            const held = await lockLease(trx, { ...lease, docId, userId });
            if (!held) throw Object.assign(new Error('知识库索引任务租约已失效，不能切换索引。'), { code: 'KNOWLEDGE_JOB_LEASE_LOST' });
        }
        // 可暂停的重建在发布前锁定租约，避免长时间迁移分块时挡住终止操作。失去租约会回滚整个切换。
        if (lease && !lease.reindexRunId) await assertLease();
        const target = await trx.query('SELECT id FROM knowledge_docs WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE', [docId, userId]);
        if (!target.length) throw new Error('文档已删除或无权访问，无法切换索引');
        const oldIds = await listChunkIds(trx, docId);
        const affectedEntityRows = await trx.query(
            'SELECT DISTINCT entity_id FROM knowledge_entity_mentions WHERE doc_id IN (?, ?)',
            [docId, stageId]
        );
        const affectedEntityIds = (affectedEntityRows || []).map(row => Number(row.entity_id)).filter(Boolean);
        const oldClaimRows = await trx.query(
            "SELECT DISTINCT claim_id FROM knowledge_graph_claim_evidence WHERE source_doc_id = ? AND source_state = 'active'",
            [docId]
        );
        const affectedClaimIds = (oldClaimRows || []).map(row => Number(row.claim_id)).filter(Boolean);
        for (let index = 0; index < oldIds.length; index += CHUNK_BATCH_SIZE) {
            signal?.throwIfAborted();
            const batch = oldIds.slice(index, index + CHUNK_BATCH_SIZE);
            const placeholders = batch.map(() => '?').join(',');
            await trx.execute(`UPDATE knowledge_graph_claim_evidence SET source_state = 'inactive', updated_at = ? WHERE source_doc_id = ? AND source_chunk_id IN (${placeholders}) AND source_state = 'active'`, [now, docId, ...batch]);
            await trx.execute(`DELETE FROM knowledge_relations WHERE source_chunk_id IN (${placeholders}) AND COALESCE(frozen, FALSE) = FALSE AND origin <> 'manual'`, batch);
            await trx.execute(`UPDATE knowledge_relations SET source_chunk_id = NULL, source_state = 'inactive', updated_at = ?
                WHERE source_doc_id = ? AND source_chunk_id IN (${placeholders}) AND (frozen IS TRUE OR origin = 'manual')`, [now, docId, ...batch]);
            await trx.execute(`DELETE FROM knowledge_entity_mentions WHERE chunk_id IN (${placeholders})`, batch);
        }
        await deleteChunkIdsInBatches(trx, docId, oldIds);
        // 修改 doc_id 会阻断 PostgreSQL HOT 更新并写入全部 GIN/向量索引，按批切换避免单条大 UPDATE 击穿 statement_timeout。
        const stageIds = await listChunkIds(trx, stageId);
        for (let index = 0; index < stageIds.length; index += CHUNK_BATCH_SIZE) {
            signal?.throwIfAborted();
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
        if (affectedEntityIds.length) {
            await trx.execute(`
                WITH stats AS (
                    SELECT target.entity_id,
                           COUNT(document.id) AS ev_count,
                           MAX(mention.updated_at) FILTER (WHERE document.id IS NOT NULL) AS last_at
                    FROM unnest(?::bigint[]) AS target(entity_id)
                    LEFT JOIN knowledge_entity_mentions mention
                      ON mention.entity_id = target.entity_id AND COALESCE(mention.source_state, 'active') = 'active'
                    LEFT JOIN knowledge_docs document
                      ON document.id = mention.doc_id AND document.deleted_at IS NULL AND document.index_stage_of IS NULL AND document.status IN ('ready', 'lexical_ready') AND COALESCE(document.is_enabled, 1) <> 0
                    GROUP BY target.entity_id
                )
                UPDATE knowledge_entities entity
                SET evidence_count = CASE WHEN stats.last_at IS NULL THEN 0 ELSE COALESCE(stats.ev_count, 0) END,
                    last_evidence_at = stats.last_at,
                    deleted_at = CASE WHEN entity.origin = 'auto' AND stats.last_at IS NOT NULL AND COALESCE(stats.ev_count, 0) > 0 THEN NULL ELSE entity.deleted_at END,
                    updated_at = CASE WHEN entity.origin = 'auto' THEN ? ELSE entity.updated_at END
                FROM stats
                WHERE entity.id = stats.entity_id
            `, [affectedEntityIds, now]);
        }
        await refreshGraphClaims(affectedClaimIds, { query: trx.query.bind(trx) });
        if (lease?.reindexRunId) await assertLease();
        if (typeof enqueueLifecycle === 'function') await enqueueLifecycle(trx);
    }, { statementTimeoutMs: STAGE_STATEMENT_TIMEOUT_MS });
}

async function recoverAbandonedKnowledgeStages() {
    const rows = await query(`SELECT stage.id FROM knowledge_docs stage
        WHERE stage.index_stage_of IS NOT NULL AND stage.updated_at < NOW() - INTERVAL '1 day'
          AND NOT EXISTS (SELECT 1 FROM knowledge_ingestion_jobs job WHERE job.doc_id = stage.index_stage_of AND job.status = 'running')
        ORDER BY stage.id LIMIT 25`);
    for (const stage of rows) await discardKnowledgeIndexStage(stage.id).catch(error => {
        logger.warn({ code: error.code, stageId: stage.id }, '知识库暂存索引清理失败');
    });
}

module.exports = { CHUNK_BATCH_SIZE, STAGE_STATEMENT_TIMEOUT_MS, createKnowledgeIndexStage, discardKnowledgeIndexStage, swapKnowledgeIndexStage, recoverAbandonedKnowledgeStages };
