'use strict';

const { queryOne, transaction } = require('../db/client');

async function lockRun(trx, id, userId) {
    return trx.queryOne(`SELECT status, metadata, locked_by, realtime_lease_epoch, deleted_at, last_heartbeat_at,
        lock_expires_at > clock_timestamp() AS lease_current
        FROM agent_runs WHERE id = ? AND user_id = ? FOR UPDATE`, [id, userId]);
}

async function verificationInputs(runId, userId, executor = null) {
    const db = executor || { queryOne };
    return db.queryOne(`SELECT
        (r.session_id IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.id=r.session_id AND s.user_id=r.user_id
          AND s.deleted_at IS NULL)) AS session_active,
        (r.metadata->'chatBridge'->>'userMessageId' IS NULL OR EXISTS (
          SELECT 1 FROM messages m WHERE m.id::text=r.metadata->'chatBridge'->>'userMessageId'
          AND m.user_id=r.user_id AND m.session_id=r.session_id AND m.deleted_at IS NULL)) AS source_active,
        (SELECT jsonb_agg(jsonb_build_array(d.id, d.format, d.content_digest, a.title, a.version, a.current_version_id, a.status) ORDER BY d.id)
           FROM agent_artifact_renditions d JOIN agent_artifacts a ON a.id = d.artifact_id
          WHERE d.run_id = r.id AND a.user_id = r.user_id AND d.status = 'ready' AND d.created_by = r.user_id
            AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp())) AS files,
        (SELECT jsonb_agg(jsonb_build_array(m.id, encode(sha256(convert_to(m.content,'UTF8')),'hex')) ORDER BY m.id)
           FROM messages m JOIN sessions s ON s.id = m.session_id
          WHERE m.user_id = r.user_id AND s.id = r.session_id AND m.deleted_at IS NULL AND s.deleted_at IS NULL
            AND (m.id::text = r.metadata->'chatBridge'->>'userMessageId'
                OR (r.metadata->'conversationMessageIds') @> jsonb_build_array(m.id))) AS sources,
        EXISTS (SELECT 1 FROM agent_control_messages c WHERE c.to_run_id = r.id AND c.user_id = r.user_id
            AND c.status IN ('pending','claimed','delivered') AND (c.expires_at IS NULL OR c.expires_at > clock_timestamp())) AS changed,
        (SELECT operation_key FROM agent_run_checkpoints WHERE run_id = r.id AND checkpoint_type = 'tool'
            AND (status = 'uncertain' OR (status = 'pending' AND idempotent IS NOT TRUE)) ORDER BY id LIMIT 1) AS unresolved
        FROM agent_runs r JOIN users u ON u.id=r.user_id AND u.deleted_at IS NULL AND COALESCE(u.status,'active')='active'
        WHERE r.id = ? AND r.user_id = ? AND r.deleted_at IS NULL`, [runId, userId]);
}

async function saveCandidate(trx, run, recovery, payload) {
    await trx.execute(`INSERT INTO agent_verification_candidates (run_id,user_id,candidate_id,revision,payload)
        VALUES (?,?,?,?,?) ON CONFLICT (run_id) DO UPDATE SET candidate_id = EXCLUDED.candidate_id,
        revision = EXCLUDED.revision, payload = EXCLUDED.payload, created_at = NOW()`,
    [run.id, run.user_id, recovery.candidateId, recovery.revision, JSON.stringify(payload)]);
    await writeRecovery(trx, run.id, recovery);
}

async function readCandidate(run, recovery, executor = null) {
    const row = await (executor || { queryOne }).queryOne(`SELECT payload FROM agent_verification_candidates
        WHERE run_id = ? AND user_id = ? AND candidate_id = ? AND revision = ?`,
    [run.id, run.user_id, recovery.candidateId, recovery.revision]);
    return row ? JSON.parse(row.payload) : null;
}

async function discardCandidate(trx, runId) {
    await trx.execute('DELETE FROM agent_verification_candidates WHERE run_id = ?', [runId]);
}

async function writeRecovery(trx, id, recovery, transactionStatus) {
    await trx.execute(`UPDATE agent_runs SET metadata = metadata || ?::jsonb WHERE id = ?`, [JSON.stringify({ recovery, ...(transactionStatus ? { taskTransactionStatus: transactionStatus } : {}) }), id]);
}

// 旧工作线程只认领到期任务。仅新版认领器识别保留的核验队列位置。
async function queueVerification(trx, run, recovery) {
    return trx.execute(`UPDATE agent_runs SET status = 'queued', retry_after = 'infinity', error_message = '',
        metadata = metadata || ?::jsonb, updated_at = NOW() WHERE id = ? AND user_id = ? AND status = 'needs_input'
        AND deleted_at IS NULL AND metadata->'recovery'->>'token' = ?`,
    [JSON.stringify({ recovery: { ...recovery, phase: 'queued', action: 'none', token: null }, taskTransactionStatus: 'executing' }),
        run.id, run.user_id, recovery.token]);
}

async function updateDeliveryModel(trx, runId, modelId, usage) {
    await trx.execute(`UPDATE agent_runs SET chosen_model_id = COALESCE(?, chosen_model_id),
        retry_after = NULL, usage_stats = COALESCE(?::jsonb, usage_stats) WHERE id = ?`,
    [modelId, usage ? JSON.stringify(usage) : null, runId]);
}

async function suspend(trx, id, recovery, releaseLock, transactionStatus) {
    return trx.execute(`UPDATE agent_runs SET status = 'needs_input', final_answer = '', error_message = ?,
        locked_by = CASE WHEN ? THEN NULL ELSE locked_by END,
        lock_expires_at = CASE WHEN ? THEN NULL ELSE lock_expires_at END,
        retry_after = NULL, metadata = metadata || ?::jsonb, updated_at = NOW(), last_heartbeat_at = NOW()
        WHERE id = ?`, [recovery.message, releaseLock, releaseLock,
        JSON.stringify({ recovery, ...(transactionStatus ? { taskTransactionStatus: transactionStatus } : {}) }), id]);
}

async function unresolvedOperation(runId, executor = null) {
    return (executor || { queryOne }).queryOne(`SELECT checkpoint_id, operation_key, tool_name, status,
        created_at < clock_timestamp() - INTERVAL '30 minutes' AS overdue FROM agent_run_checkpoints
        WHERE run_id = ? AND checkpoint_type = 'tool' AND (status = 'uncertain' OR (status = 'pending' AND idempotent IS NOT TRUE))
        ORDER BY id LIMIT 1`, [runId]);
}

async function resumeExecution(trx, runId, userId, patch, step) {
    return trx.execute(`UPDATE agent_runs SET status = 'queued', error_message = '', retry_after = NULL,
        metadata = (metadata - 'recovery' - 'taskVerification') || ?::jsonb,
        resume_from_step = GREATEST(COALESCE(resume_from_step,0),?), updated_at = NOW()
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND status = 'needs_input'`,
    [JSON.stringify(patch), step, runId, userId]);
}

async function recordReceiptReview(trx, runId, checkpoint, review) {
    const current = await trx.queryOne(`SELECT state FROM agent_run_checkpoints WHERE run_id = ? AND checkpoint_id = ?
        AND operation_key = ? AND status IN ('pending','uncertain') FOR UPDATE`, [runId, checkpoint.checkpoint_id, checkpoint.operation_key]);
    if (!current) return false;
    const state = typeof current.state === 'string' ? JSON.parse(current.state) : current.state;
    return trx.execute(`UPDATE agent_run_checkpoints SET status = 'reviewed', state = ?
        WHERE run_id = ? AND checkpoint_id = ? AND status IN ('pending','uncertain')`,
    [JSON.stringify({ ...state, manualReview: review, outcomeUncertain: false, committed: review.conclusion === 'committed' }),
        runId, checkpoint.checkpoint_id]);
}

async function holdUnsupported(trx, id, message) {
    return trx.execute(`UPDATE agent_runs SET status = 'needs_input', error_message = ?, retry_after = NULL,
        locked_by = NULL, lock_expires_at = NULL, updated_at = NOW() WHERE id = ?`, [message, id]);
}

module.exports = { holdUnsupported, resumeExecution, recordReceiptReview, suspend, unresolvedOperation, updateDeliveryModel, transaction, lockRun, verificationInputs, saveCandidate, readCandidate, discardCandidate, writeRecovery, queueVerification };
