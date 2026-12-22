'use strict';

const { query } = require('../db/client');

// 以顶层委托为分母，核验重试只更新原运行。规划协议未知的历史记录单列，避免按当前配置倒推。
async function verificationGroups({ userId, tenantId, isAdmin, cutoff }) {
    const rows = await query(`WITH roots AS (
        SELECT r.id, r.status, COALESCE(r.chosen_model_id, r.model_id) AS model_id,
            COALESCE(r.metadata->'verificationPolicy'->>'version','legacy') AS policy,
            CASE WHEN r.metadata->'verificationPolicy'->>'routing' = 'active' THEN 'active'
                 WHEN r.metadata->'verificationPolicy'->>'version' = '1' THEN 'observe' ELSE 'legacy' END AS routing,
            COALESCE(r.metadata->'verificationPolicy'->>'scene',
                CASE WHEN r.metadata->'workspaceTarget' IS NOT NULL THEN 'workspace'
                     WHEN r.metadata->'chatBridge' IS NOT NULL THEN 'chat' ELSE 'agent' END) AS scene,
            COALESCE(r.metadata->'recovery'->>'protocol','unknown') AS protocol,
            COALESCE(r.metadata->'verificationPolicy'->>'recommendedLevel','unknown') AS complexity,
            COALESCE(r.metadata->>'hadBusinessInput','false') = 'true' AS supplemented,
            r.metadata->'recovery' AS recovery,
            EXISTS(SELECT 1 FROM agent_task_effects e WHERE e.run_id = r.id AND e.transaction_id::text = r.metadata->>'taskTransactionId'
                AND (e.error_info->>'outcomeUncertain' = 'true' OR e.error_info->'manualReview' IS NOT NULL)) AS receipt_review, r.total_tokens, EXTRACT(EPOCH FROM r.completed_at - r.created_at) AS seconds,
            EXISTS(SELECT 1 FROM agent_approval_requests a WHERE a.run_id = r.id) AS approval
        FROM agent_runs r
        WHERE r.created_at >= ? AND r.deleted_at IS NULL AND r.status <> 'deleted'
          AND COALESCE(r.parent_run_id, '') = '' AND r.run_mode IS DISTINCT FROM 'dag'
          AND (r.tenant_id IS NULL OR r.tenant_id = ?) AND (? = true OR r.user_id = ?)
    )
    SELECT policy, routing, scene, model_id, protocol, complexity, COUNT(*)::int AS tasks,
        COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
        COUNT(*) FILTER (WHERE approval)::int AS approvals,
        COUNT(*) FILTER (WHERE supplemented OR recovery->>'waiting' = 'business')::int AS business_input,
        COUNT(*) FILTER (WHERE recovery->>'serviceFailure' = 'true')::int AS service_failures,
        COUNT(*) FILTER (WHERE recovery->>'autoRecovered' = 'true')::int AS automatic_recoveries,
        COUNT(*) FILTER (WHERE supplemented OR approval OR receipt_review OR (recovery->>'manualAttempts' IS NOT NULL AND recovery->>'manualAttempts' <> '0')
            OR recovery->>'waiting' IN ('authorization','business','receipt','service','environment'))::int AS manual_handling,
        percentile_cont(ARRAY[0.5,0.95]) WITHIN GROUP (ORDER BY total_tokens) AS tokens_p50_p95,
        percentile_cont(ARRAY[0.5,0.95]) WITHIN GROUP (ORDER BY seconds) AS seconds_p50_p95
    FROM roots GROUP BY policy, routing, scene, model_id, protocol, complexity
    ORDER BY tasks DESC, policy, routing, scene, model_id, protocol, complexity`, [cutoff, tenantId, isAdmin, userId]);
    return rows.map(row => ({ ...row, completionRate: row.completed / row.tasks, manualHandlingRate: row.manual_handling / row.tasks,
        autoRecoveryRate: row.service_failures ? row.automatic_recoveries / row.service_failures : null }));
}

module.exports = { verificationGroups };
