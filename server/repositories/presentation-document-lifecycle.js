'use strict';

const { transaction } = require('../db/client');

function remove(tenantId, userId, clientId) {
    return transaction(async trx => {
        const document = await trx.queryOne(`
            UPDATE presentation_documents SET deleted_at=NOW(),updated_at=NOW(),status='archived'
            WHERE tenant_id=? AND owner_user_id=? AND client_id=? AND deleted_at IS NULL RETURNING id,artifact_id`,
        [tenantId, userId, clientId]);
        if (!document) return null;
        await trx.execute("UPDATE presentation_remote_sessions SET status='closed',closed_at=NOW(),updated_at=NOW() WHERE presentation_id=? AND status='active'", [document.id]);
        await trx.execute('DELETE FROM presentation_shared_presence WHERE presentation_id=?', [document.id]);
        if (document.artifact_id) {
            await trx.execute(`UPDATE agent_artifacts SET status='deleted',updated_at=NOW()
                WHERE id=? AND user_id=? AND type='presentation' AND run_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM presentation_documents WHERE artifact_id=? AND deleted_at IS NULL)`,
            [document.artifact_id, userId, document.artifact_id]);
        }
        return document;
    });
}

async function restore(tenantId, userId, clientId) {
    return transaction(async trx => {
        const doc = await trx.queryOne(`SELECT id,artifact_id FROM presentation_documents
            WHERE tenant_id=? AND owner_user_id=? AND client_id=? AND status='archived' FOR UPDATE`, [tenantId, userId, clientId]);
        if (!doc) return null;
        // 只恢复与该文稿一起归档的个人产物。已停止的投屏和在线状态不随恢复重启。
        if (doc.artifact_id) await trx.execute(`UPDATE agent_artifacts SET status='active',updated_at=NOW()
            WHERE id=? AND user_id=? AND type='presentation' AND run_id IS NULL AND status='deleted'
            AND EXISTS (SELECT 1 FROM presentation_documents WHERE id=? AND deleted_at=agent_artifacts.updated_at)`,
        [doc.artifact_id, userId, doc.id]);
        return trx.queryOne(`UPDATE presentation_documents SET deleted_at=NULL, status='draft', updated_at=NOW()
            WHERE id=? AND tenant_id=? AND owner_user_id=? RETURNING id`, [doc.id, tenantId, userId]);
    });
}

async function purge(tenantId, userId, clientId) {
    return transaction(async trx => {
        const doc = await trx.queryOne(`SELECT id,artifact_id FROM presentation_documents
            WHERE tenant_id=? AND owner_user_id=? AND client_id=? AND (status='archived' OR deleted_at IS NOT NULL) FOR UPDATE`, [tenantId, userId, clientId]);
        if (!doc) return null;
        await trx.execute('DELETE FROM presentation_documents WHERE id=? AND tenant_id=? AND owner_user_id=?', [doc.id, tenantId, userId]);
        if (doc.artifact_id) {
            await trx.execute(`UPDATE agent_artifacts SET status='deleted',updated_at=NOW()
                WHERE id=? AND user_id=? AND type='presentation' AND run_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM presentation_documents WHERE artifact_id=?)`, [doc.artifact_id, userId, doc.artifact_id]);
        }
        return doc;
    });
}

module.exports = { remove, restore, purge };
