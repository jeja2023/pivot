'use strict';

const { query, queryOne } = require('../db/client');

// 任务卡、列表、详情和事件以同一主事务的实际状态为准，不能仅凭核验通过宣称已送达。
const deliveryRecoverySql = `CASE WHEN r.status = 'awaiting_commit' AND EXISTS (
                   SELECT 1 FROM agent_task_effects effect WHERE effect.run_id = r.id
                     AND effect.transaction_id::text = r.metadata->>'taskTransactionId'
                     AND (effect.status = 'executing' OR (effect.status = 'failed' AND effect.error_info->>'outcomeUncertain' = 'true'))
               ) THEN jsonb_build_object('version',1,'action','review_receipt','reason','receipt_unknown','waiting','receipt')
                 ELSE r.metadata->'recovery' END`;

async function channelVersion(bindingId, userId, db = { queryOne }) {
    return db.queryOne(`SELECT id, updated_at::text AS version FROM agent_channel_bindings
        WHERE id = ? AND user_id = ? AND status = 'active'`, [bindingId, userId]);
}

// 只以本次操作和所属账号的持久回执推进状态。排队和正在发送都不证明交付成功。
async function pendingReceipts(limit = 50) {
    return query(`SELECT r.id, r.user_id, t.id AS transaction_id, e.id AS effect_id,
            d.id AS delivery_id, d.status, d.delivered_at
        FROM agent_runs r JOIN agent_task_transactions t ON t.run_id = r.id AND t.user_id = r.user_id
        JOIN agent_task_effects e ON e.transaction_id = t.id AND e.run_id = r.id
        LEFT JOIN agent_channel_deliveries d ON e.effect_type = 'workflow.notify' AND d.user_id = r.user_id AND d.idempotency_key = 'effect:' || e.id::text
            AND d.binding_id = e.request->>'bindingId' AND d.interaction->>'taskEffectId' = e.id::text
        WHERE r.status = 'awaiting_commit' AND r.deleted_at IS NULL AND t.status = 'awaiting_commit'
          AND t.id::text = r.metadata->>'taskTransactionId' AND r.metadata->'verificationPolicy'->>'version' = '1'
          AND e.status = 'executing' AND e.commit_mode <> 'preview'
          AND (d.status = 'dead_letter' OR (d.status = 'delivered' AND d.delivered_at IS NOT NULL)
              OR (d.id IS NULL AND e.updated_at < NOW() - INTERVAL '30 minutes'
                  AND NOT EXISTS (SELECT 1 FROM agent_task_resource_leases l WHERE l.effect_id = e.id
                    AND l.released_at IS NULL AND l.lease_expires_at > clock_timestamp())))
        ORDER BY COALESCE(d.updated_at,e.updated_at), e.id LIMIT ?`, [limit]);
}

async function deliveryRun(effectId, userId, executor = null) {
    const db = executor || { queryOne };
    return db.queryOne(`SELECT r.*, e.request AS notification_request FROM agent_runs r JOIN agent_task_effects e ON e.run_id = r.id
        WHERE e.id = ? AND r.user_id = ? AND r.deleted_at IS NULL AND r.status = 'awaiting_commit'
          AND e.status = 'executing' AND e.effect_type = 'workflow.notify'
          AND e.transaction_id::text = r.metadata->>'taskTransactionId'` + (executor ? ' FOR UPDATE OF r, e' : ''), [effectId, userId]);
}

module.exports = { deliveryRecoverySql, channelVersion, pendingReceipts, deliveryRun };
