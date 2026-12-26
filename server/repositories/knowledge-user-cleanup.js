'use strict';

const { enqueueKnowledgeSourceLifecycleEventsBatch } = require('../services/knowledge-source-lifecycle');

async function cleanupDeletedUserKnowledgeData(trx, targetUserId, now) {
    const activeDocs = await trx.query(
        'SELECT id, product_document_id, collection_id FROM knowledge_docs WHERE user_id = ? AND deleted_at IS NULL',
        [targetUserId]
    );
    const activeCollections = await trx.query(
        'SELECT id FROM knowledge_collections WHERE user_id = ? AND deleted_at IS NULL',
        [targetUserId]
    );
    const deletedCollectionIds = [...new Set([
        ...(activeDocs || []).map(row => row.collection_id),
        ...(activeCollections || []).map(row => row.id)
    ].filter(Boolean))];
    await trx.execute('UPDATE knowledge_docs SET deleted_at = ?, deleted_by_user = 0, is_enabled = 0, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL', [now, now, targetUserId]);
    await trx.execute("UPDATE knowledge_documents SET deleted_at = ?, lifecycle_status = 'archived', updated_at = ? WHERE owner_user_id = ? AND deleted_at IS NULL", [now, now, targetUserId]);
    await trx.execute('UPDATE knowledge_collections SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL', [now, now, targetUserId]);
    await trx.execute("UPDATE knowledge_sources SET deleted_at = ?, status = 'paused', updated_at = ? WHERE user_id = ? AND deleted_at IS NULL", [now, now, targetUserId]);
    await trx.execute(`
        UPDATE knowledge_wiki_pages page
        SET deleted_at = ?, updated_at = ?
        FROM knowledge_wiki_spaces space
        WHERE page.space_id = space.id AND space.owner_user_id = ? AND page.deleted_at IS NULL
    `, [now, now, targetUserId]);
    await trx.execute("UPDATE knowledge_wiki_spaces SET deleted_at = ?, status = 'paused', updated_at = ? WHERE owner_user_id = ? AND deleted_at IS NULL", [now, now, targetUserId]);
    await trx.execute(`
        UPDATE knowledge_ingestion_jobs
        SET status = 'cancelled', stage = 'cancelled', locked_by = '', locked_at = NULL,
            next_retry_at = NULL, completed_at = ?, updated_at = ?
        WHERE user_id = ? AND status IN ('queued', 'running', 'retry_wait', 'paused')
    `, [now, now, targetUserId]);
    await trx.execute(`
        UPDATE knowledge_wiki_compile_runs run
        SET status = 'cancelled', stage = 'cancelled', locked_by = NULL, locked_at = NULL,
            error_message = '所属账号已删除', completed_at = ?, updated_at = ?
        FROM knowledge_wiki_spaces space
        WHERE run.space_id = space.id AND space.owner_user_id = ? AND run.status IN ('queued', 'running')
    `, [now, now, targetUserId]);
    await trx.execute(`
        UPDATE knowledge_eval_runs
        SET status = 'cancelled', lease_id = NULL, lease_until = NULL,
            error_message = '所属账号已删除', completed_at = ?, updated_at = ?
        WHERE user_id = ? AND status IN ('queued', 'running', 'retry_wait')
    `, [now, now, targetUserId]);
    await trx.execute(`
        UPDATE knowledge_source_sync_runs run
        SET status = 'failed', error_message = '所属账号已删除', completed_at = ?, updated_at = ?
        FROM knowledge_sources source
        WHERE run.source_id = source.id AND source.user_id = ? AND run.status IN ('queued', 'running')
    `, [now, now, targetUserId]);
    await trx.execute(`
        UPDATE knowledge_full_reindex_runs
        SET status = 'cancelled', paused_at = NULL, completed_at = ?, updated_at = ?
        WHERE requested_by = ? AND status IN ('queued', 'running')
    `, [now, now, targetUserId]);
    await trx.execute('UPDATE knowledge_eval_cases SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL', [now, now, targetUserId]);
    await trx.execute('UPDATE knowledge_tags SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL', [now, now, targetUserId]);
    if (activeDocs?.length) {
        await enqueueKnowledgeSourceLifecycleEventsBatch(activeDocs.map(doc => ({
            userId: targetUserId,
            legacyDocId: doc.id,
            documentId: doc.product_document_id,
            eventType: 'source_deleted'
        })), { trx });
    }
    return deletedCollectionIds;
}

module.exports = { cleanupDeletedUserKnowledgeData };
