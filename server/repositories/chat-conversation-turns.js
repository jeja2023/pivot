'use strict';

const crypto = require('crypto');
const { transaction, query, queryOne, execute } = require('../db/client');
const { estimateTokens, getStoredMessageContextTokens } = require('../llm');
const { ACTIVE_STATUSES } = require('../services/agent-validators');
const { canonicalJson } = require('../services/canonical-json');

function safeJsonParse(value, fallback) {
    if (typeof value !== 'string') return value || fallback;
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    try {
        return JSON.parse(trimmed);
    } catch (_) {
        return fallback;
    }
}

const parseTurnDecision = value => safeJsonParse(value, {});

async function latestKnowledgeScope(sessionId, userId, beforeMessageId) {
    // 只观察紧邻的上一条用户消息，不能跳过无资料范围的新话题再继承旧专题。
    const row = await queryOne(`SELECT t.decision->'knowledgeScope' AS scope FROM chat_conversation_turns t
        JOIN sessions s ON s.id = t.session_id AND s.user_id = t.user_id AND s.deleted_at IS NULL
        WHERE t.session_id = ? AND t.user_id = ? AND t.user_message_id = (
            SELECT m.id FROM messages m WHERE m.session_id = ? AND m.user_id = ?
                AND m.role = 'user' AND m.deleted_at IS NULL AND m.id < ? ORDER BY m.id DESC LIMIT 1
        )
        ORDER BY t.updated_at DESC, t.id DESC LIMIT 1`, [sessionId, userId, sessionId, userId, beforeMessageId]);
    return row?.scope == null ? null : parseTurnDecision(row.scope);
}

function decisionAudit(value = {}) {
    const keys = ['version','action','intent','nextAction','reasonCode','failureCode','requiredCapabilities','evidenceRefs','confidence','continuationOf','conversationTaskId','durationMs','modelId','modelCalls','policyVersion','structuredOutput','providerAction','contractAdjustments','providerRetries','inputContext','failureStage','intentModelId','routingModelSource','timing','usage','shadow','projectId'];
    if (/^L[0-3]$/.test(value.recommendedLevel || '')) keys.push('recommendedLevel');
    if (['direct','single_read','collaboration','delivery'].includes(value.executionPath)) keys.push('executionPath');
    if (value.knowledgeScope) keys.push('knowledgeScope');
    return Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}

async function claimTurn({ userId, sessionId, requestKey, inputHash, content, modelId, existingUserMessageId = null, editMessageId = null,
    usageRecordedSeparately = false, resumable = false, toolPreference = '' }, executor = null) {
    const within = executor ? operation => operation(executor) : transaction;
    return within(async trx => {
        // 会话锁使消息落库与幂等认领原子化；服务进程重启后仍只保留一条用户消息。
        const session = await trx.queryOne('SELECT id, chat_tools_disabled FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE', [sessionId, userId]);
        if (!session) throw Object.assign(new Error('会话不存在或无权访问。'), { code: 'FORBIDDEN' });
        const id = `ct_${crypto.randomUUID()}`;
        const token = `ctl_${crypto.randomUUID()}`;
        await trx.execute(`INSERT INTO chat_conversation_turns (id,user_id,session_id,request_key,input_hash) VALUES (?,?,?,?,?) ON CONFLICT(user_id,session_id,request_key) DO NOTHING`, [id, userId, sessionId, requestKey, inputHash]);
        const row = await trx.queryOne(`SELECT t.*, (SELECT m.id FROM messages m WHERE m.conversation_turn_id = t.id AND m.role = 'assistant' AND m.user_id = t.user_id AND m.deleted_at IS NULL LIMIT 1) AS persisted_assistant_id
            FROM chat_conversation_turns t WHERE user_id = ? AND session_id = ? AND request_key = ? FOR UPDATE`, [userId, sessionId, requestKey]);
        if (row.input_hash !== inputHash) throw Object.assign(new Error('同一请求标识不能用于不同内容，请重新发送。'), { code: 'CHAT_REQUEST_CONFLICT' });
        if (row.run_id || row.assistant_message_id || row.persisted_assistant_id || row.outcome?.candidateId) return { ...row, assistant_message_id: row.assistant_message_id || row.persisted_assistant_id, replay: true };
        if (row.lease_until && Date.parse(row.lease_until) > Date.now()) return { ...row, busy: true };
        const editBase = editMessageId ? await require('./chat-edited-turns').captureEditBase(trx, sessionId, userId, editMessageId) : null;
        if (row.pending_edit && row.pending_edit.base !== editBase) throw Object.assign(new Error('编辑后的会话历史已变化，请重新打开原提问。'), { code: 'CHAT_EDIT_CHANGED' });
        let messageId = row.user_message_id || editMessageId || (Number.isSafeInteger(Number(existingUserMessageId)) && Number(existingUserMessageId) > 0 ? Number(existingUserMessageId) : null);
        if (!messageId) {
            const tokenCount = estimateTokens(content);
            const contextTokenCount = getStoredMessageContextTokens({ role: 'user', content, token_count: tokenCount });
            const message = await trx.queryOne(`INSERT INTO messages (session_id,user_id,role,content,token_count,context_token_count,model_id,usage_recorded_separately,conversation_turn_id,created_at) VALUES (?,?,'user',?,?,?,?,?,?,NOW()) RETURNING id`, [sessionId, userId, content, tokenCount, contextTokenCount, modelId, usageRecordedSeparately, row.id]);
            messageId = message.id;
            // 只在首次写入新提问时修改。断线重试、重新生成和编辑旧提问都不能覆盖后来的选择。
            if (toolPreference === 'disabled' || toolPreference === 'allowed') {
                session.chat_tools_disabled = toolPreference === 'disabled';
                await trx.execute('UPDATE sessions SET chat_tools_disabled = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
                    [session.chat_tools_disabled, sessionId, userId]);
            }
        }
        await trx.execute(`UPDATE chat_conversation_turns SET user_message_id = ?, status = 'processing', lease_token = ?,
            lease_until = NOW() + INTERVAL '2 minutes', updated_at = NOW(), resumable = ?, stop_requested = FALSE,
            outcome = '{}'::jsonb, pending_edit = ?::jsonb WHERE id = ?`,
        [messageId, token, resumable, editBase ? JSON.stringify({ base: editBase, content }) : null, row.id]);
        return { ...row, sessionToolsDisabled: session.chat_tools_disabled === true, user_message_id: messageId, lease_token: token, resumable, editBase, status: 'processing',
            stop_requested: false, outcome: {}, decision: parseTurnDecision(row.decision) };
    });
}

async function updateTurn(turn, patch = {}) {
    if (!turn?.id || !turn.lease_token) return;
    const allowed = ['assistant_message_id', 'run_id', 'conversation_task_id', 'decision', 'outcome', 'status'];
    const entries = Object.entries(patch).filter(([key]) => allowed.includes(key)).map(([key, value]) => [key, key === 'decision' ? decisionAudit(value) : value]);
    if (!entries.length) return;
    const sets = entries.map(([key]) => `${key} = ?${['decision', 'outcome'].includes(key) ? '::jsonb' : ''}`);
    const changed = await execute(`UPDATE chat_conversation_turns SET ${sets.join(',')}, updated_at = NOW() WHERE id = ? AND user_id = ? AND lease_token = ?`, [...entries.map(([key, value]) => ['decision', 'outcome'].includes(key) ? JSON.stringify(value) : value), turn.id, turn.user_id, turn.lease_token]);
    if (changed) Object.assign(turn, patch);
    return changed;
}

function updateTurnDecision(turn, decision) {
    if (!turn?.lease_token) return Promise.resolve(0);
    const next = decisionAudit(decision);
    const previous = decisionAudit(turn.decision || {});
    if (canonicalJson(next) === canonicalJson(previous)) return Promise.resolve(0);
    return updateTurn(turn, { decision });
}

async function releaseTurn(turn) {
    if (!turn?.lease_token) return;
    return execute(`UPDATE chat_conversation_turns SET lease_until = NOW(), lease_token = NULL, status = CASE WHEN status = 'processing' THEN 'interrupted' ELSE status END WHERE id = ? AND user_id = ? AND lease_token = ?`, [turn.id, turn.user_id, turn.lease_token]);
}

async function renewTurn(turn) {
    return execute(`UPDATE chat_conversation_turns SET lease_until = NOW() + INTERVAL '2 minutes' WHERE id = ? AND user_id = ? AND lease_token = ?`, [turn.id, turn.user_id, turn.lease_token]);
}

async function replayTurn(turn, user = { id: turn.user_id }) {
    if (!turn.assistant_message_id) return null;
    const row = await queryOne(`
        SELECT m.id, m.role, m.content, m.is_summary, m.route_metadata, m.agent_run_id, v.snapshot
        FROM messages m LEFT JOIN chat_reply_versions v ON v.message_id = m.id AND v.turn_id = ?
        WHERE m.id = ? AND m.user_id = ? AND m.session_id = ? AND m.deleted_at IS NULL
    `, [turn.id, turn.assistant_message_id, turn.user_id, turn.session_id]);
    if (!row) return null;
    if (row.snapshot) Object.assign(row, row.snapshot);
    return (await require('../services/chat-knowledge-history').presentKnowledgeMessages([row], user))[0];
}

function getTurnStatus(sessionId, userId, requestKey, { includeTaskControl = false } = {}) {
    return queryOne(`SELECT t.request_key, u.id AS user_message_id, a.id AS assistant_message_id, t.run_id,
        ${includeTaskControl ? "u.id IS NOT NULL AND u.model_id IS NULL AS task_control, t.decision->>'continuationOf' AS continuation_of," : ''}
        CASE WHEN t.status = 'processing' AND (t.lease_until IS NULL OR t.lease_until <= NOW()) AND a.id IS NULL THEN 'interrupted'
            WHEN t.status = 'processing' AND a.id IS NOT NULL THEN 'completed' ELSE t.status END AS status,
        CASE WHEN a.conversation_turn_id <> t.id THEN 'superseded' ELSE t.outcome->>'status' END AS outcome_status
        FROM chat_conversation_turns t
        JOIN sessions s ON s.id = t.session_id AND s.user_id = t.user_id AND s.deleted_at IS NULL
        LEFT JOIN messages u ON u.id = t.user_message_id AND u.user_id = t.user_id AND u.session_id = t.session_id AND u.deleted_at IS NULL
        LEFT JOIN messages a ON (a.id = t.assistant_message_id OR a.conversation_turn_id = t.id)
            AND a.user_id = t.user_id AND a.session_id = t.session_id AND a.role = 'assistant' AND a.deleted_at IS NULL
        WHERE t.session_id = ? AND t.user_id = ? AND t.request_key = ? ORDER BY a.id DESC LIMIT 1`,
    [sessionId, userId, requestKey]);
}

function listResumableTurns(sessionId, userId) {
    // 保留旧回合用于核对结果，但只有最新提问的意外中断才需要在输入区提醒。
    return query(`SELECT t.request_key, t.user_message_id, t.assistant_message_id,
        CASE WHEN t.status = 'processing' AND (t.lease_until IS NULL OR t.lease_until <= NOW()) THEN 'interrupted' ELSE t.status END AS status,
        t.outcome->>'status' AS outcome_status,
        (NOT t.stop_requested AND COALESCE(t.outcome->>'status', '') NOT IN ('awaiting_consent','cancelled') AND
        CASE WHEN t.status = 'processing' THEN t.lease_until IS NULL OR t.lease_until <= NOW()
             ELSE t.status = 'interrupted' OR COALESCE(t.outcome->>'status', '') IN ('error', 'interrupted')
        END AND NOT EXISTS (
            SELECT 1 FROM messages newer
            LEFT JOIN chat_conversation_turns source ON source.id = newer.conversation_turn_id
                AND source.session_id = t.session_id AND source.user_id = t.user_id
            WHERE newer.session_id = t.session_id AND newer.user_id = t.user_id AND newer.deleted_at IS NULL
                AND newer.id > u.id AND COALESCE(newer.is_summary, 0) = 0
                AND (newer.role = 'user' OR (t.assistant_message_id IS NULL AND newer.role = 'assistant'
                    AND (source.user_message_id IS NULL OR source.user_message_id = u.id)))
        )) AS retry_eligible
        FROM chat_conversation_turns t
        JOIN sessions s ON s.id = t.session_id AND s.user_id = t.user_id AND s.deleted_at IS NULL
        JOIN messages u ON u.id = t.user_message_id AND u.user_id = t.user_id AND u.session_id = t.session_id AND u.deleted_at IS NULL
        LEFT JOIN messages a ON a.id = t.assistant_message_id AND a.user_id = t.user_id AND a.session_id = t.session_id AND a.deleted_at IS NULL
        WHERE t.session_id = ? AND t.user_id = ? AND t.resumable AND t.run_id IS NULL
            AND (t.assistant_message_id IS NULL OR (a.id IS NOT NULL AND (a.conversation_turn_id IS NULL OR a.conversation_turn_id = t.id)))
            AND (t.updated_at > NOW() - INTERVAL '15 minutes'
                OR (t.status = 'processing' AND t.lease_until > NOW() - INTERVAL '15 minutes'))
        ORDER BY t.updated_at DESC LIMIT 30`, [sessionId, userId]);
}

function requestTurnStop(sessionId, userId, requestKey) {
    return execute(`UPDATE chat_conversation_turns t SET stop_requested = TRUE
        FROM sessions s WHERE t.session_id = ? AND t.user_id = ? AND t.request_key = ?
            AND s.id = t.session_id AND s.user_id = t.user_id AND s.deleted_at IS NULL
            AND t.status = 'processing' AND t.resumable AND t.lease_until > NOW()`, [sessionId, userId, requestKey]);
}

function readTurnStopRequest(turn) {
    return queryOne(`SELECT t.status, t.stop_requested, s.deleted_at IS NOT NULL AS session_deleted FROM chat_conversation_turns t
        JOIN sessions s ON s.id = t.session_id AND s.user_id = t.user_id
        JOIN users u ON u.id = t.user_id AND u.deleted_at IS NULL AND COALESCE(u.status, 'active') = 'active'
        WHERE t.id = ? AND t.user_id = ? AND t.lease_token = ?`, [turn.id, turn.user_id, turn.lease_token]);
}

// 删除和回复提交共用会话行锁。只有确认当前账号的会话已删除，才能把保存冲突记为取消。
async function lockReplySession(trx, sessionId, userId) {
    const session = await trx.queryOne('SELECT id, deleted_at FROM sessions WHERE id = ? AND user_id = ? FOR UPDATE', [sessionId, userId]);
    if (session?.deleted_at != null) {
        throw Object.assign(new Error('会话已删除，停止生成并放弃保存。'), { code: 'CHAT_SESSION_DELETED', status: 409 });
    }
    return session;
}

function saveClaimedReply(turn, message, { interrupted = false, interruptionCode, signal } = {}) {
    return transaction(async trx => {
        const session = await lockReplySession(trx, turn.session_id, turn.user_id);
        const lease = session && await trx.queryOne(`SELECT t.id, t.stop_requested FROM chat_conversation_turns t
            JOIN messages m ON m.id = t.user_message_id AND m.session_id = t.session_id AND m.user_id = t.user_id AND m.deleted_at IS NULL
            WHERE t.id = ? AND t.lease_token = ? AND t.status = 'processing' AND t.lease_until > NOW() FOR UPDATE OF t`, [turn.id, turn.lease_token]);
        if (!lease) throw Object.assign(new Error('原提问已变化，请刷新会话。'), { code: 'CHAT_REQUEST_CHANGED' });
        if (!interrupted) {
            signal?.throwIfAborted();
            if (lease.stop_requested) throw Object.assign(new Error('生成已中止'), { code: 'CHAT_CANCELLED' });
        }
        const result = await require('./sessions').insertMessage({ ...message, role: 'assistant' }, trx);
        if (!result.lastInsertRowid) throw new Error('无法保存回复');
        await trx.execute(`UPDATE chat_conversation_turns SET status = 'completed', assistant_message_id = ?, updated_at = NOW(),
            outcome = ?::jsonb WHERE id = ?`,
        [result.lastInsertRowid, JSON.stringify(interrupted ? { status: 'interrupted', partial: true, code: interruptionCode } : {}), turn.id]);
        return result;
    });
}

async function listSessionTasks(sessionId, userId, { activeOnly = false } = {}) {
    const activeStates = [...ACTIVE_STATUSES];
    return query(`SELECT r.* FROM agent_runs r WHERE r.session_id = ? AND r.user_id = ? AND r.deleted_at IS NULL AND r.metadata->'chatBridge' IS NOT NULL
        AND (NOT ?::boolean OR r.status = ANY(?::text[]))
        AND NOT EXISTS (SELECT 1 FROM agent_runs c WHERE c.parent_run_id = r.id AND c.user_id = r.user_id AND c.deleted_at IS NULL AND c.metadata->>'resumedFromRunId' = r.id)
        ORDER BY (r.status = ANY(?::text[])) DESC, r.created_at DESC, r.id DESC LIMIT ?`,
    [sessionId, userId, activeOnly, activeStates, activeStates, activeOnly ? null : 12]);
}

async function findTaskContinuation(runId, userId) {
    return queryOne(`SELECT * FROM agent_runs WHERE parent_run_id = ? AND user_id = ? AND deleted_at IS NULL
        AND metadata->>'resumedFromRunId' = ? ORDER BY created_at DESC, id DESC LIMIT 1`, [runId, userId, runId]);
}

async function requeueWaitingTask(runId, userId, resumeFromStep = 0) {
    // 只续接等待输入的同一运行；终态和审批边界不能被改写成新执行。
    return execute(`UPDATE agent_runs SET status = 'queued', error_message = '', resume_from_step = GREATEST(COALESCE(resume_from_step,0),?), updated_at = NOW() WHERE id = ? AND user_id = ? AND status = 'needs_input' AND deleted_at IS NULL
            AND (metadata->>'recovery' IS NULL OR metadata->'recovery'->>'phase' = 'repair')`, [resumeFromStep, runId, userId]);
}

async function recordRunOutcome(runId, outcome) {
    return execute(`UPDATE chat_conversation_turns t SET outcome = outcome || ?::jsonb, status = 'completed',
        assistant_message_id = COALESCE(t.assistant_message_id,(SELECT m.id FROM messages m WHERE m.agent_run_id = t.run_id AND m.user_id = t.user_id AND m.deleted_at IS NULL ORDER BY m.id LIMIT 1)),
        updated_at = NOW() WHERE run_id = ? AND decision->>'action' = 'agent_run'`, [JSON.stringify(outcome), runId]);
}

async function readyRunArtifacts(runId, userId) {
    return query(`SELECT a.title, d.id, d.format, d.tenant_id, d.content_digest, d.storage_ref FROM agent_artifact_renditions d
        JOIN agent_artifacts a ON a.id = d.artifact_id WHERE d.run_id = ? AND a.user_id = ? AND d.created_by = a.user_id AND d.status = 'ready'
          AND (d.expires_at IS NULL OR d.expires_at > NOW())`, [runId, userId]);
}

async function currentExecutionScope(runId, userId) {
    const row = await queryOne(`SELECT r.status,r.metadata,r.tool_policy,r.tool_allowlist,r.network_policy,
        r.locked_by,r.realtime_lease_epoch,r.lock_expires_at > clock_timestamp() AS lease_current,
        EXISTS(SELECT 1 FROM agent_control_messages c WHERE c.to_run_id=r.id AND c.user_id=r.user_id
            AND c.status IN ('pending','claimed','delivered') AND (c.expires_at IS NULL OR c.expires_at > NOW())) AS pending_control,
        CASE WHEN r.metadata->'chatBridge' IS NULL THEN TRUE
        WHEN r.metadata->'taskDraft'->>'source' = 'chat_task_draft' AND r.metadata->'chatBridge'->>'userMessageId' IS NULL
        THEN EXISTS (SELECT 1 FROM agent_task_drafts d JOIN sessions s ON s.id=d.session_id AND s.user_id=d.user_id
            WHERE d.id=r.metadata->'taskDraft'->>'id' AND d.user_id=r.user_id AND d.session_id=r.session_id AND s.deleted_at IS NULL
              AND d.revision::text=r.metadata->'taskDraft'->>'revision' AND d.plan_digest=r.metadata->'taskDraft'->>'planDigest'
              AND d.policy_digest=r.metadata->'taskDraft'->>'policyDigest' AND d.approved_at IS NOT NULL
              AND ((d.status='run_created' AND (d.run_id=r.id OR d.run_id=r.parent_run_id))
                  OR (d.status='starting' AND d.run_id IS NULL AND d.goal=r.goal)))
        ELSE EXISTS (
        SELECT 1 FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.id::text = r.metadata->'chatBridge'->>'userMessageId'
            AND m.user_id = r.user_id AND m.session_id = r.session_id AND m.deleted_at IS NULL AND s.deleted_at IS NULL
    ) END AS source_active FROM agent_runs r WHERE r.id = ? AND r.user_id = ? AND r.deleted_at IS NULL`, [runId, userId]);
    if (row) {
        const list = safeJsonParse(row.tool_allowlist, []);
        row.tool_allowlist = Array.isArray(list) ? list : [];
        const policy = safeJsonParse(row.network_policy, {});
        row.network_policy = (policy && typeof policy === 'object' && !Array.isArray(policy)) ? policy : {};
    }
    return row;
}

async function readTaskSource(runId, userId, messageId = null) {
    const run = await queryOne(`SELECT r.session_id,r.metadata FROM agent_runs r
        JOIN sessions s ON s.id = r.session_id AND s.deleted_at IS NULL
        WHERE r.id = ? AND r.user_id = ? AND r.deleted_at IS NULL`, [runId, userId]);
    if (!run) return null;

    let metadata = run.metadata || {};
    if (typeof metadata === 'string') {
        try { metadata = JSON.parse(metadata); } catch (_) { metadata = {}; }
    }
    const originalMessageId = String(metadata.chatBridge?.userMessageId || '');
    if (!/^\d+$/.test(originalMessageId)) return null;
    const requestedMessageId = messageId === null || messageId === undefined ? '' : String(messageId);
    const allowedMessageIds = new Set([
        originalMessageId,
        ...(Array.isArray(metadata.conversationMessageIds) ? metadata.conversationMessageIds.map(String) : [])
    ]);
    const requestedIsAllowed = /^\d+$/.test(requestedMessageId) && allowedMessageIds.has(requestedMessageId);
    const resolvedMessageId = requestedIsAllowed ? requestedMessageId : originalMessageId;
    const source = await queryOne(`SELECT m.id,m.content FROM agent_runs r
        JOIN messages m ON m.id::text = ?::text
        JOIN sessions s ON s.id = r.session_id
        WHERE r.id = ? AND r.user_id = ? AND m.user_id = r.user_id
          AND m.session_id = r.session_id AND r.deleted_at IS NULL AND m.deleted_at IS NULL AND s.deleted_at IS NULL
          AND (m.id::text = r.metadata->'chatBridge'->>'userMessageId' OR COALESCE(r.metadata->'conversationMessageIds','[]'::jsonb) @> to_jsonb(ARRAY[m.id]))`, [resolvedMessageId, runId, userId]);
    return source ? { ...source, requestedMessageId: requestedMessageId || null, requestedMessageFallback: Boolean(requestedMessageId && !requestedIsAllowed) } : null;
}

module.exports = { latestKnowledgeScope, claimTurn, updateTurn, updateTurnDecision, releaseTurn, renewTurn, replayTurn, getTurnStatus,
    listResumableTurns, requestTurnStop, readTurnStopRequest, lockReplySession, saveClaimedReply, listSessionTasks, findTaskContinuation, requeueWaitingTask, recordRunOutcome,
    readyRunArtifacts, currentExecutionScope, readTaskSource };
