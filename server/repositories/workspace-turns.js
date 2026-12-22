'use strict';

const { transaction, queryOne, query } = require('../db/client');
const { claimTurn } = require('./chat-conversation-turns');
const { insertMessage } = require('./sessions');
const { workspaceError } = require('../services/local-workspace-connector-tools');
const { estimateTokens } = require('../llm');

async function session(userId, sessionId, trx) {
    const row = await (trx || { queryOne }).queryOne('SELECT workspace_project_binding FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL' +
        (trx ? ' FOR UPDATE' : ''), [sessionId, userId]);
    if (!row?.workspace_project_binding) throw workspaceError('请选择有权使用的项目对话。', 'WORKSPACE_SESSION_NOT_FOUND', 404);
    return row.workspace_project_binding;
}

async function previous(request, db = { queryOne }) {
    const row = await db.queryOne('SELECT input_hash, user_message_id, run_id, outcome FROM chat_conversation_turns WHERE user_id = ? AND session_id = ? AND request_key = ?',
        [request.userId, request.sessionId, request.requestKey]);
    if (!row) return null;
    if (row.input_hash !== request.inputHash) throw workspaceError('同一请求标识不能用于不同消息或模式。', 'WORKSPACE_REQUEST_CONFLICT', 409);
    if (!row.run_id || !row.user_message_id) throw workspaceError('原消息或运行已不可用，请刷新对话。', 'WORKSPACE_TURN_REMOVED', 410);
    return { runId: row.run_id, messageId: row.user_message_id, ...row.outcome, replay: true };
}

async function active(trx, request, except = '') {
    return trx.queryOne("SELECT id, status, metadata, model_id, chosen_model_id FROM agent_runs WHERE user_id = ? AND session_id = ? AND deleted_at IS NULL AND id <> ? AND metadata->'workspaceTurn' IS NOT NULL AND status IN ('queued','planning','running','executing','replanning','observing','verifying','resuming','approval_required','diagnosing') ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
        [request.userId, request.sessionId, except]);
}

async function record(trx, request, runId, outcome) {
    const turn = await claimTurn({ ...request, usageRecordedSeparately: true }, trx);
    if (!turn.lease_token || turn.replay || turn.busy) throw workspaceError('消息已接收，请刷新对话。', 'WORKSPACE_TURN_BUSY', 409);
    const assistant = outcome.answer && await insertMessage({ userId: request.userId, sessionId: request.sessionId, role: 'assistant',
        content: outcome.answer, tokenCount: estimateTokens(outcome.answer), conversationTurnId: turn.id,
        usageRecordedSeparately: true, createdAt: new Date().toISOString() }, trx);
    const row = await trx.queryOne('UPDATE chat_conversation_turns SET status = ?, run_id = ?, assistant_message_id = ?, outcome = ?::jsonb, lease_token = NULL, lease_until = NULL, updated_at = NOW() WHERE id = ? AND lease_token = ? RETURNING user_message_id',
        [assistant ? 'completed' : 'handed_off', runId, assistant?.lastInsertRowid || null, JSON.stringify(outcome), turn.id, turn.lease_token]);
    if (!row?.user_message_id) throw workspaceError('未能保存项目消息，请重试。', 'WORKSPACE_MESSAGE_FAILED', 503);
    await trx.execute('UPDATE sessions SET updated_at = NOW() WHERE id = ? AND user_id = ?', [request.sessionId, request.userId]);
    return { runId, messageId: row.user_message_id, ...outcome };
}

async function recent(request, binding) {
    // 只取项目对话自己的轮次，普通对话和分支中受治理的来源不能借项目上下文外发。
    return query(`SELECT m.role, m.content FROM messages m
        WHERE m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL AND EXISTS (
            SELECT 1 FROM chat_conversation_turns t JOIN agent_runs r ON r.id = t.run_id
            WHERE t.user_id = m.user_id AND t.session_id = m.session_id AND r.user_id = t.user_id
                AND r.session_id = t.session_id AND r.deleted_at IS NULL AND r.workspace_project_binding = ?
                AND r.metadata->'workspaceTurn' IS NOT NULL AND (m.id = t.user_message_id OR m.id = t.assistant_message_id OR m.agent_run_id = r.id)
        ) ORDER BY m.id DESC LIMIT 24`, [request.sessionId, request.userId, binding]);
}

async function creationReceipt(userId, sessionId, binding, target, name, executor = { queryOne }) {
    return executor.queryOne(`SELECT r.id, r.metadata, r.status, t.input_json->>'workspaceOwner' AS owner
        FROM agent_runs r JOIN agent_local_connector_tasks t ON r.id = t.input_json->>'runId' AND r.user_id = t.user_id
        WHERE r.user_id = ? AND r.session_id = ? AND r.workspace_project_binding = ? AND r.deleted_at IS NULL
          AND r.metadata->'workspaceTurn'->>'version' = '1' AND t.device_id = ? AND t.grant_type = 'local_workspace'
          AND t.tool_name = 'workspace.git_worktree' AND t.state = 'completed'
          AND t.input_json->>'workspaceProjectId' = ? AND t.input_json->>'workspaceActivationId' = ?
          AND t.result_json->>'worktreeName' = ? AND t.result_json->>'action' = 'workspace.git_worktree'
        ORDER BY t.created_at DESC LIMIT 1`, [userId, sessionId, binding, target.deviceId, target.projectId, target.activationId, name]);
}

async function priorDevelopment(userId, sessionId, binding, target, name, originId) {
    const rows = await query(`SELECT tree->'checks' AS checks, r.id, r.goal, v.contract->'constraints' AS constraints,
            tree->'files' AS files, tree->'diff'->>'digest' AS digest,
            (r.status = 'completed' AND v.outcome_status = 'verified' AND tree->>'passed' = 'true'
                AND tree->'review'->>'passed' = 'true' AND tree->'review'->>'verifier' = 'workspace-review-v1'
                AND tree->'review'->>'diffDigest' = tree->'diff'->>'digest'
                AND tree->'review'->>'sourceDigest' = tree->'diff'->>'sourceDigest') AS reviewed
        FROM agent_runs r
        JOIN agent_verifications v ON v.run_id = r.id AND v.user_id = r.user_id
        CROSS JOIN LATERAL jsonb_array_elements(v.report->'workspaceChecks') tree
        WHERE r.user_id = ? AND r.session_id = ? AND r.workspace_project_binding = ? AND r.deleted_at IS NULL
            AND r.metadata->'workspaceTarget'->>'activationId' = ? AND r.metadata->'workspaceTurn'->>'check' = 'true'
            AND tree->>'worktreeName' = ? AND tree->>'device' = ? AND tree->>'projectId' = ?
            AND (r.id = ? OR r.metadata->'workspaceTurn'->>'originId' = ?)
            AND jsonb_array_length(tree->'checks') > 0 ORDER BY v.updated_at DESC LIMIT 9`,
    [userId, sessionId, binding, target.activationId, name, target.deviceId, target.projectId, originId, originId]);
    return { previousChecks: (rows[0]?.checks || []).map(check => check.request),
        priorChanges: rows.slice(0, 8).filter(row => row.reviewed).reverse().map(row => ({
            goal: row.goal.slice(0, 1200), constraints: (row.constraints || []).slice(-4).map(text => text.slice(0, 300)),
            files: row.files.slice(0, 64), diffDigest: row.digest,
            partial: row.goal.length > 1200 || row.files.length > 64 || row.constraints?.length > 4 || row.constraints?.some(text => text.length > 300)
        })), olderOmitted: rows.length > 8 };

}

// 在 previousStage 锁住本轮后计数。队列重领和同一回执重放不增加复测次数。
async function commandAttempt(trx, runId, userId, commandKey, receiptId) {
    const row = await trx.queryOne(`SELECT COUNT(DISTINCT payload::jsonb->>'receiptId') AS attempts FROM agent_events
        WHERE run_id=? AND user_id=? AND event_type='workspace.progress'
        AND payload::jsonb->>'commandKey'=? AND payload::jsonb->>'receiptId'<>?`, [runId, userId, commandKey, receiptId]);
    return Number(row.attempts) + 1;
}

async function previousStage(trx, runId, userId) {
    await trx.queryOne('SELECT id FROM agent_runs WHERE id=? AND user_id=? FOR UPDATE', [runId, userId]);
    return trx.queryOne(`SELECT event_type,payload FROM agent_events WHERE run_id=? AND user_id=?
        AND event_type IN ('workspace.progress','control.message_sent','control.message_acknowledged','approval.requested',
            'approval.granted','approval.rejected','tool.failed','tool.denied','tool.replayed','workspace.next')
        ORDER BY event_seq DESC LIMIT 1`, [runId, userId]);
}

async function queueMaterials(trx, userId, id, value) {
    await trx.execute("UPDATE agent_runs SET metadata=jsonb_set(metadata,'{workspaceMaterials}',?::jsonb) WHERE id=? AND user_id=?",
        [JSON.stringify(value), id, userId]);
}

async function dismissPending(trx, id, userId) {
    // 已持有运行行锁。补充要求使旧请求失效，只排队重新规划，不携带批准参数。
    const changed = await trx.execute(`UPDATE agent_runs SET status = 'queued', error_message = '', updated_at = NOW(),
        metadata = metadata - 'pendingApproval' - 'approvalGrants' - 'resumeContext'
        WHERE id = ? AND user_id = ? AND status = 'approval_required'`, [id, userId]);
    if (!changed) throw workspaceError('审批状态已变化，请刷新项目对话。', 'WORKSPACE_APPROVAL_CHANGED', 409);
}

async function unresolved(userId, sessionId, binding, db = { queryOne }) {
    return db.queryOne(`SELECT r.id FROM agent_runs r
        WHERE r.user_id = ? AND r.session_id = ? AND r.workspace_project_binding = ? AND
        (r.metadata->'recovery'->>'action' = 'review_receipt' OR EXISTS (
            SELECT 1 FROM agent_run_checkpoints c WHERE c.run_id = r.id AND c.checkpoint_type = 'tool'
            AND (c.status = 'uncertain' OR c.status = 'pending' AND c.idempotent IS NOT TRUE)
        )) LIMIT 1`, [userId, sessionId, binding]);
}

async function receipts(userId, sessionId, binding, activationId, runId = '', db = { query }, tool = '') {
    return db.query(`SELECT t.id, t.updated_at, t.tool_name, t.state, t.failure_code,
        t.tool_name = 'workspace.git_diff' AND t.result_json->>'truncated' = 'true' AS partial_diff,
        t.input_json->'args' AS args, t.input_json->'postgres' AS postgres, t.input_json->>'path' AS path,
        t.input_json->>'command' AS command, COALESCE(t.result_json->>'worktreeName', t.input_json->>'worktreeName') AS tree,
        t.result_json->'changed' AS changed, t.result_json->'result'->'exitCode' AS exit_code,
        t.result_json->'result'->'diagnostic'->>'hint' AS hint,
        t.result_json->'project'->'changes' AS changes, COALESCE(t.result_json->>'sourceDigest', t.result_json->'result'->>'sourceDigest') AS digest
        FROM agent_runs r JOIN agent_local_connector_tasks t ON r.id = t.input_json->>'runId' AND r.user_id = t.user_id
        WHERE r.user_id = ? AND r.session_id = ? AND r.workspace_project_binding = ? AND r.deleted_at IS NULL
            AND t.grant_type = 'local_workspace' AND t.input_json->>'workspaceActivationId' = ? AND (? = '' OR r.id = ?)
            AND (? = '' OR t.tool_name = ?)
        ORDER BY t.created_at DESC, t.id DESC LIMIT 24`, [userId, sessionId, binding, activationId, runId, runId, tool, tool]);
}

// 完成状态按整轮回执计算，不受时间线分页和最近 24 条摘要限制。重试时忽略逐次生成的标识，保留工作树、路径、行范围和命令参数。
async function hasIncompleteOperations(userId, runId) {
    const row = await queryOne(`SELECT EXISTS (
        SELECT 1 FROM (
            -- 连接器记录时间精度为秒，同秒相互矛盾的回执不能按随机编号推断已恢复。
            SELECT RANK() OVER (PARTITION BY t.tool_name,
                t.input_json - ARRAY['workspaceOperation','workspaceCheckpoint','automaticId','maxBytes']::text[]
                ORDER BY t.created_at DESC, t.updated_at DESC) AS attempt,
                t.state <> 'completed' OR t.result_json->>'action' IS DISTINCT FROM t.tool_name
                OR (t.tool_name = 'workspace.git_diff' AND t.result_json->>'truncated' = 'true')
                OR (t.tool_name IN ('workspace.test','workspace.install') AND (
                    t.result_json->'result'->>'passed' IS DISTINCT FROM 'true'
                    OR t.result_json->'result'->>'exitCode' IS DISTINCT FROM '0'
                    OR t.result_json->'result'->>'timedOut' = 'true')) AS incomplete
            FROM agent_runs r JOIN agent_local_connector_tasks t ON t.user_id=r.user_id AND t.input_json->>'runId'=r.id
            WHERE r.user_id=? AND r.id=? AND r.deleted_at IS NULL AND r.status='completed'
                AND t.grant_type='local_workspace' AND t.device_id=r.metadata->'workspaceTarget'->>'deviceId'
                AND t.input_json->>'workspaceProjectId'=r.metadata->'workspaceTarget'->>'projectId'
                AND t.input_json->>'workspaceActivationId'=r.metadata->'workspaceTarget'->>'activationId'
        ) operations WHERE attempt=1 AND incomplete
    ) AS incomplete`, [userId, runId]);
    return row.incomplete;
}

async function source(userId, sessionId, binding, activationId, runId = '', db = { queryOne }, originId = '') {
    return db.queryOne(`SELECT r.id, r.user_id, r.session_id, r.status, r.goal, r.final_answer, r.metadata->'workspaceTurn' AS scope,
            r.metadata->'taskContract' AS contract, r.metadata->'recovery' AS recovery, r.metadata->'budgetStop' AS stop,
            r.metadata->'continuationStop' AS stopped, r.usage_stats->'tripped' AS exhausted,
            r.metadata->'workspaceTarget' AS target, r.created_at,
            (SELECT SUM(s.duration_ms) FROM agent_steps s WHERE s.run_id=r.id AND s.type='plan') AS planning_ms,
            (SELECT SUM(EXTRACT(EPOCH FROM (o.updated_at-o.created_at))*1000) FROM agent_local_connector_tasks o
                WHERE o.user_id=r.user_id AND o.device_id=r.metadata->'workspaceTarget'->>'deviceId'
                AND o.input_json->>'runId'=r.id AND o.grant_type='local_workspace' AND o.state='completed') AS local_ms,
            (SELECT SUM(EXTRACT(EPOCH FROM (a.at_end-a.created_at))*1000) FROM (
                SELECT e.event_type,e.created_at,LEAD(e.created_at) OVER (ORDER BY e.event_seq) AS at_end
                FROM agent_events e WHERE e.run_id=r.id AND e.user_id=r.user_id
                    AND e.event_type IN ('approval.requested','approval.granted','approval.rejected','control.message_sent','run.completed')
            ) a WHERE a.event_type='approval.requested') AS approval_ms,
            (SELECT t.result_json->>'worktreeName' FROM agent_local_connector_tasks t
                WHERE t.user_id=r.user_id AND t.input_json->>'runId'=r.id AND t.tool_name='workspace.git_worktree'
                AND t.state='completed' AND t.input_json->>'workspaceActivationId'=? ORDER BY t.created_at DESC LIMIT 1) AS tree,
            (SELECT t.result_json->'turnChanges' || jsonb_build_object('sourceVersion',t.result_json->>'sourceDigest') FROM agent_local_connector_tasks t
                WHERE t.user_id=r.user_id AND t.input_json->>'runId'=r.id AND t.tool_name='workspace.patch'
                AND t.state='completed' AND t.input_json->>'workspaceActivationId'=? ORDER BY t.created_at DESC,
                (t.result_json->'turnChanges'->>'sequence')::bigint DESC NULLS LAST LIMIT 1) AS changes,
            EXISTS(SELECT 1 FROM agent_runs n WHERE n.user_id=r.user_id AND n.session_id=r.session_id
                AND n.metadata->'workspaceTurn' IS NOT NULL
                AND (n.metadata->'chatBridge'->>'userMessageId')::bigint > (r.metadata->'chatBridge'->>'userMessageId')::bigint) AS superseded,
            EXISTS(SELECT 1 FROM messages m WHERE m.user_id=r.user_id AND m.session_id=r.session_id
                AND m.id::text=r.metadata->'chatBridge'->>'userMessageId' AND m.deleted_at IS NULL) AS available
        FROM agent_runs r WHERE r.user_id=? AND r.session_id=? AND r.workspace_project_binding=? AND r.deleted_at IS NULL
            AND r.metadata->'workspaceTarget'->>'activationId'=? AND r.metadata->'workspaceTurn' IS NOT NULL
            AND (?='' OR r.id=? OR (r.metadata->'workspaceTurn'->>'originId'=? AND r.metadata->'workspaceTurn'->>'check'='true'))
            AND (?='' OR r.id=?) ORDER BY (r.metadata->'chatBridge'->>'userMessageId')::bigint DESC NULLS LAST LIMIT 1`,
    [activationId, activationId, userId, sessionId, binding, activationId, originId, originId, originId, runId, runId]);
}

module.exports = { source, transaction, session, active, record, previous, recent, creationReceipt, receipts, hasIncompleteOperations, unresolved, previousStage, commandAttempt, queueMaterials, dismissPending, priorDevelopment };
