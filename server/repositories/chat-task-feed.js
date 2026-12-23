'use strict';

const { query, queryOne } = require('../db/client');

// 对话只读取展示所需字段，避免反复加载聊天历史、工具结果和完整诊断。
async function getTaskSnapshot(runId, userId) {
    return queryOne(`
        SELECT r.id, r.user_id, r.session_id, r.title, r.status, r.final_answer, r.error_message,
               r.max_steps,r.run_mode,r.budget_config,r.usage_stats,
               r.created_at, r.updated_at, r.started_at, r.completed_at, r.last_heartbeat_at,
               r.input_tokens, r.output_tokens, r.total_tokens, r.event_seq,
               COALESCE(cm.name, m.name, '') AS model_name,
               r.metadata->'taskContract'->'acceptance'->'requiredFormats' @> '["pptx"]'::jsonb AS presentation_task,
               r.metadata->>'conversationTaskId' AS conversation_task_id,
               r.metadata->'chatBridge'->>'application' AS chat_application,
               r.metadata->'workspaceTurn' AS workspace_turn, r.workspace_project_binding,
               r.metadata->'workspaceTarget'->>'activationId' AS workspace_activation,
               r.metadata->'blenderRecipe'->'parameters'->>'shape' AS modeling_shape,
               r.metadata->'chatBridge'->'modelingScene'->'still' IS NOT NULL AS modeling_still,
               r.metadata->'chatBridge'->>'userMessageId' AS user_message_id,
               COALESCE(r.metadata->'chatBridge'->>'messageId',
                   (SELECT id::text FROM messages WHERE agent_run_id = r.id AND user_id = r.user_id
                       AND deleted_at IS NULL AND role = 'assistant' LIMIT 1)) AS message_id,
               r.metadata->'pendingApproval' AS pending_approval,
               ${require('./agent-delivery-receipts').deliveryRecoverySql} AS recovery,
               r.metadata->'verificationPolicy'->>'semantic' AS semantic_required,
               r.metadata->>'taskTransactionStatus' AS transaction_status,
               jsonb_build_object('outcomeStatus', r.metadata->'taskVerification'->>'outcomeStatus',
                   'verifiedAt', r.metadata->'taskVerification'->>'verifiedAt',
                   'semanticVerification', r.metadata->'taskVerification'->'semanticVerification') AS legacy_verification,
               v.outcome_status AS verification_status,
               jsonb_build_object('outcomeStatus', v.outcome_status, 'verifiedAt', v.report->>'verifiedAt',
                   'semanticVerification', v.report->'semanticVerification') AS verification_report,
               EXISTS (SELECT 1 FROM agent_events e WHERE e.run_id = r.id) AS has_events,
               EXISTS (SELECT 1 FROM agent_events e WHERE e.run_id = r.id
                   AND e.event_type IN ('tool.requested', 'tool.started', 'tool.completed', 'tool.failed',
                       'tool.denied', 'tool.replayed', 'sandbox.denied', 'transaction.denied', 'transaction.effect_staged')) AS has_tool_events
        FROM agent_runs r
        LEFT JOIN models m ON m.id = r.model_id
        LEFT JOIN models cm ON cm.id = r.chosen_model_id
        LEFT JOIN agent_verifications v ON v.run_id = r.id AND v.user_id = r.user_id
           AND (r.metadata->'verificationPolicy' IS NULL OR v.contract->>'revision'=r.metadata->'taskContract'->>'revision')
        WHERE r.id = ? AND r.user_id = ? AND r.deleted_at IS NULL
          AND (r.session_id IS NULL OR EXISTS (SELECT 1 FROM sessions s
              WHERE s.id = r.session_id AND s.user_id = r.user_id AND s.deleted_at IS NULL))
    `, [runId, userId]);
}

async function listTaskEvents(runId, userId, { after, before, highWater, limit, types }) {
    const forward = after !== undefined;
    const direction = forward ? 'ASC' : 'DESC';
    const boundary = forward ? 'AND event_seq > ?' : (before ? 'AND event_seq < ?' : '');
    const parameters = [runId, userId, highWater, ...types];
    if (forward || before) parameters.push(forward ? after : before);
    parameters.push(limit + 1);
    return query(`
        SELECT id, event_seq, event_type, step_index, payload, created_at
        FROM agent_events
        WHERE run_id = ? AND user_id = ? AND event_seq <= ?
          AND event_type IN (${types.map(() => '?').join(',')}) ${boundary}
        ORDER BY event_seq ${direction} LIMIT ?
    `, parameters);
}

async function listActiveTaskOperations(runId, userId, highWater) {
    return query(`
        SELECT candidate.id, candidate.event_seq, candidate.event_type, candidate.step_index, candidate.payload, candidate.created_at
        FROM agent_events candidate
        WHERE candidate.run_id = ? AND candidate.user_id = ? AND candidate.event_seq <= ?
          AND candidate.payload->>'operationKey' <> ''
          AND candidate.event_type IN ('tool.requested', 'tool.started')
          AND NOT EXISTS (
              SELECT 1 FROM agent_events later
              WHERE later.run_id = candidate.run_id AND later.user_id = candidate.user_id
                AND later.payload->>'operationKey' = candidate.payload->>'operationKey'
                AND later.payload->>'operationKey' <> ''
                AND (candidate.event_type = 'tool.requested'
                    OR COALESCE(later.payload->>'attempt', '1') = COALESCE(candidate.payload->>'attempt', '1'))
                AND later.event_seq > candidate.event_seq AND later.event_seq <= ?
                AND later.event_type IN ('tool.requested', 'tool.started', 'tool.completed', 'tool.failed', 'tool.denied',
                    'tool.replayed', 'sandbox.denied', 'transaction.denied', 'transaction.effect_staged')
          )
        ORDER BY candidate.event_seq DESC LIMIT 3
    `, [runId, userId, highWater, highWater]);
}

async function listLegacySteps(runId, { beforeStep = 0, limit = 40 } = {}) {
    return query(`
        SELECT id, step_index, type, title, tool_name, status, duration_ms, completed_at, created_at,
               substring(COALESCE(output::text, '') FROM '"code"\\s*:\\s*"([^"]{1,80})"') AS output_code
        FROM agent_steps WHERE run_id = ? AND (? = 0 OR id < ?)
        ORDER BY id DESC LIMIT ?
    `, [runId, beforeStep, beforeStep, limit + 1]);
}

async function listTaskArtifacts(runId, userId, tenantId, client = { query }) {
    // 任务产物类型绑定源稿，工作台可更新最新导出记录，历史文件仍可定位原稿。
    return client.query(`
        SELECT a.id, a.title, a.type, COALESCE(av.version, a.version, 1) AS version, a.updated_at,
               ar.id AS rendition_id, ar.format, ar.mime_type, ar.byte_size, ar.status AS rendition_status,
               ar.expires_at, ppt.presentation_client_id, ow.client_id AS official_client_id, d.state AS delivery_state, d.updated_at AS delivery_updated_at
        FROM agent_artifacts a
        LEFT JOIN agent_artifact_versions av ON av.id::text = to_jsonb(a)->>'current_version_id' AND av.artifact_id = a.id
        LEFT JOIN LATERAL (SELECT id, format, mime_type, byte_size, status, expires_at, tenant_id, created_by
            FROM agent_artifact_renditions WHERE artifact_id::text = a.id::text AND created_by = ? AND tenant_id = ?
            ORDER BY created_at DESC, id DESC LIMIT 8) ar ON TRUE
        LEFT JOIN LATERAL (
            SELECT p.client_id AS presentation_client_id FROM presentation_documents p
            WHERE ar.format = 'pptx' AND p.tenant_id = ar.tenant_id AND p.owner_user_id = ar.created_by AND p.deleted_at IS NULL
              AND a.type = 'presentation_' || left(encode(sha256(convert_to(p.client_id, 'UTF8')), 'hex'), 16)
            LIMIT 1
        ) ppt ON a.type ~ '^presentation_[0-9a-f]{16}$'
        LEFT JOIN official_writing_documents ow ON a.type ~ '^official_[0-9a-f]{27}$'
            AND ow.user_id::text = a.user_id::text AND ow.deleted_at IS NULL AND ow.client_id = 'chatdoc_' || substring(a.type FROM 10)
        LEFT JOIN LATERAL (SELECT state, updated_at FROM agent_artifact_delivery_intents
            WHERE rendition_id = ar.id AND requested_by = ? AND tenant_id = ? AND channel = 'local_device'
            ORDER BY updated_at DESC, id DESC LIMIT 1) d ON TRUE
        WHERE a.run_id = ? AND a.user_id::text = ?::text AND COALESCE(a.status, 'active') = 'active'
        ORDER BY a.updated_at DESC, a.id DESC, ar.id DESC LIMIT 40
    `, [userId, tenantId, userId, tenantId, runId, userId]);
}

module.exports = { getTaskSnapshot, listTaskEvents, listActiveTaskOperations, listLegacySteps, listTaskArtifacts };
