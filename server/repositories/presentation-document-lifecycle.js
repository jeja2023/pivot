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

module.exports = { remove };
