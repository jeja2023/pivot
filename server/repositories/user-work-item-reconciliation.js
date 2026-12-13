'use strict';

const { transaction } = require('../db/client');

const BATCH_SIZE = 250;

async function reconcileWorkItems() {
    return transaction(async db => {
        const state = await db.queryOne('SELECT * FROM user_work_item_reconciliation FOR UPDATE SKIP LOCKED');
        if (!state) return null;
        const ownerId = state.owner_id;
        const { last_type, last_id, scanned, changes } = await db.queryOne(`WITH keys AS MATERIALIZED (
            SELECT item_type, item_id FROM pivot_user_work_item_sources
                WHERE user_id = ? AND (item_type, item_id) > (?, ?)
            UNION SELECT item_type, item_id FROM user_work_items
                WHERE user_id = ? AND (item_type, item_id) > (?, ?)
            ORDER BY item_type, item_id LIMIT ?
        ), snapshots AS MATERIALIZED (
            SELECT k.item_type, k.item_id, s.user_id, s.parent_id, s.session_id, s.title, s.domain_status,
                s.effective_status, s.actionable, s.updated_at, s.is_deleted, w.source_revision,
                w.deleted_at, w.user_id AS projected_owner,
                (w.parent_id, w.session_id, w.title, w.domain_status, w.effective_status, w.actionable, w.updated_at)
                    IS DISTINCT FROM (s.parent_id, s.session_id, s.title, s.domain_status, s.effective_status, s.actionable, s.updated_at) AS changed
            FROM keys k
            LEFT JOIN pivot_user_work_item_sources s ON s.user_id = ? AND s.item_type = k.item_type AND s.item_id = k.item_id
            LEFT JOIN user_work_items w ON w.user_id = ? AND w.item_type = k.item_type AND w.item_id = k.item_id
        ), repaired AS (
            INSERT INTO user_work_items(user_id, item_type, item_id, parent_id, session_id, title,
                domain_status, effective_status, actionable, updated_at)
            SELECT user_id, item_type, item_id, parent_id, session_id, title, domain_status, effective_status, actionable, updated_at
            FROM snapshots s WHERE NOT is_deleted AND (changed OR deleted_at IS NOT NULL)
                AND EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id)
            ORDER BY item_type, item_id
            ON CONFLICT (user_id, item_type, item_id) DO UPDATE SET
                parent_id = EXCLUDED.parent_id, session_id = EXCLUDED.session_id, title = EXCLUDED.title,
                domain_status = EXCLUDED.domain_status, effective_status = EXCLUDED.effective_status,
                actionable = EXCLUDED.actionable, updated_at = EXCLUDED.updated_at,
                source_revision = EXCLUDED.source_revision, deleted_at = NULL
            WHERE user_work_items.source_revision = (SELECT s.source_revision FROM snapshots s
                WHERE s.item_type = EXCLUDED.item_type AND s.item_id = EXCLUDED.item_id)
            RETURNING 1
        ), retired AS (
            UPDATE user_work_items w SET title = '', actionable = FALSE, domain_status = 'deleted', effective_status = 'deleted',
                deleted_at = clock_timestamp(), source_revision = nextval('user_work_item_revision')
            FROM snapshots s WHERE w.user_id = s.projected_owner AND w.item_type = s.item_type AND w.item_id = s.item_id
                AND (s.is_deleted OR s.user_id IS NULL) AND w.deleted_at IS NULL AND w.source_revision = s.source_revision
            RETURNING 1
        )
        SELECT (SELECT item_type FROM keys ORDER BY item_type DESC, item_id DESC LIMIT 1) AS last_type,
            (SELECT item_id FROM keys ORDER BY item_type DESC, item_id DESC LIMIT 1) AS last_id,
            (SELECT count(*)::int FROM keys) AS scanned,
            (SELECT count(*)::int FROM repaired) + (SELECT count(*)::int FROM retired) AS changes`, [
            ownerId, state.item_type, state.item_id, ownerId, state.item_type, state.item_id, BATCH_SIZE, ownerId, ownerId
        ]);
        if (scanned === BATCH_SIZE) {
            await db.execute('UPDATE user_work_item_reconciliation SET item_type = ?, item_id = ?', [last_type, last_id]);
            return { scanned, changes, completed: false };
        }
        const next = await db.queryOne(`SELECT u.id FROM users u WHERE u.id > ? AND (
                EXISTS (SELECT 1 FROM document_jobs j WHERE j.user_id = u.id AND j.source_module IN ('ocr_app', 'pdf_tools'))
                OR EXISTS (SELECT 1 FROM transcription_jobs t WHERE t.user_id = u.id)
                OR EXISTS (SELECT 1 FROM user_work_items w WHERE w.user_id = u.id)) ORDER BY u.id LIMIT 1`, [ownerId]);
        await db.execute(`UPDATE user_work_item_reconciliation SET owner_id = ?, item_type = '', item_id = '',
            last_pass_at = CASE WHEN ? THEN NOW() ELSE last_pass_at END`, [next?.id || 0, !next]);
        return { scanned, changes, completed: !next, firstPass: !next && !state.last_pass_at };
    });
}

module.exports = { reconcileWorkItems };
