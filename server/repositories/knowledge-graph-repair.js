'use strict';

const { readKnowledgeRows } = require('./knowledge-read-budget');
const { isPgStatementTimeout } = require('../db/client');
const { logger } = require('../logger');

// 列表与详情只附加当前版本的修复状态，不返回任务载荷、异常或其他版本记录。
async function attachGraphRepairStatus(docs) {
    const candidates = docs.filter(doc => doc.product_document_id && ['ready', 'lexical_ready'].includes(doc.status));
    if (!candidates.length) return;
    const rows = await readKnowledgeRows(`
        SELECT event.legacy_doc_id, event.user_id, event.status
        FROM knowledge_source_lifecycle_outbox event
        JOIN knowledge_documents product ON product.id = event.document_id
            AND product.owner_user_id = event.user_id AND product.legacy_doc_id = event.legacy_doc_id
            AND product.current_version_id::text = event.payload_json->>'versionId'
        WHERE event.legacy_doc_id = ANY(?::bigint[]) AND event.event_type = 'graph_repair'
            AND event.status IN ('pending', 'claimed', 'failed')
    `, [candidates.map(doc => doc.id)], 1200).catch(error => {
        if (!isPgStatementTimeout(error) && error.code !== 'PG_POOL_ACQUIRE_TIMEOUT') throw error;
        logger.warn({ code: error.code }, '图谱补建状态查询超时，保留资料列表');
        return null;
    });
    if (!rows) {
        for (const doc of candidates) doc.graph_repair_status = 'unknown';
        return;
    }
    const byDoc = new Map(rows.map(row => [Number(row.legacy_doc_id), row]));
    for (const doc of candidates) {
        const event = byDoc.get(Number(doc.id));
        if (event && Number(event.user_id) === Number(doc.user_id)) {
            doc.graph_repair_status = event.status === 'failed' ? 'failed' : 'pending';
        }
    }
}

async function lockGraphRebuild(trx, { userId, docId, requireEnabled, repair }) {
    const doc = await trx.queryOne(`SELECT d.name, d.chunk_count, d.product_document_id
        FROM knowledge_docs d
        WHERE d.id = ? AND d.user_id = ? AND d.deleted_at IS NULL AND d.index_stage_of IS NULL
          AND d.status IN ('ready','lexical_ready')
          AND (NOT ?::boolean OR (COALESCE(d.is_enabled, 1) = 1 AND COALESCE(d.lifecycle_status, 'published') NOT IN ('expired','archived')))
        FOR UPDATE OF d`, [docId, userId, Boolean(requireEnabled || repair)]);
    if (!doc) return null;
    // 等待文档锁后再用新快照核对发布版本，避免读取并发切换前的旧版本号。
    if (doc.product_document_id) {
        const product = await trx.queryOne(`SELECT current_version_id FROM knowledge_documents
            WHERE id = ? AND owner_user_id = ? AND legacy_doc_id = ? AND deleted_at IS NULL FOR SHARE`,
        [doc.product_document_id, userId, docId]);
        doc.current_version_id = product?.current_version_id;
    }
    if (!repair) return doc;
    if (Number(doc.product_document_id) !== repair.documentId || Number(doc.current_version_id) !== repair.versionId) return null;
    const held = await trx.queryOne(`SELECT id FROM knowledge_source_lifecycle_outbox WHERE id = ? AND user_id = ?
        AND legacy_doc_id = ? AND document_id = ? AND event_type = 'graph_repair' AND payload_json->>'versionId' = ?
        AND status = 'claimed' AND locked_by = ? FOR UPDATE`,
    [repair.eventId, userId, docId, repair.documentId, String(repair.versionId), repair.workerId]);
    return held ? doc : null;
}

async function finishGraphRepair(trx, doc, userId, docId) {
    if (!doc.current_version_id) return;
    // 手动重建也能收尾同版本的待办或失败记录。
    await trx.execute(`UPDATE knowledge_source_lifecycle_outbox SET status = 'completed', handled_at = NOW(),
        locked_at = NULL, locked_by = '', last_error = '', updated_at = NOW()
        WHERE legacy_doc_id = ? AND user_id = ? AND document_id = ? AND event_type = 'graph_repair'
            AND status <> 'completed' AND payload_json->>'versionId' = ?`,
    [docId, userId, doc.product_document_id, String(doc.current_version_id)]);
}

module.exports = { attachGraphRepairStatus, lockGraphRebuild, finishGraphRepair };
