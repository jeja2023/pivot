/**
 * server/repositories/sessions.js
 * 会话与消息 PostgreSQL 数据访问层。
 *
 * 全部接口返回 Promise，调用方统一使用 async/await。
 */
const crypto = require('crypto');
const { query, queryOne, execute } = require('../db/client');
const {
    knowledgeMessageCandidate,
    listMessageKnowledgeMetadata,
    listMessageKnowledgeMetadataBatch
} = require('./session-knowledge-metadata');

async function getSessionById(sessionId, userId) {
    const session = await queryOne(`
        SELECT *
        FROM sessions
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, [sessionId, userId]);
    if (!session) return null;
    return (await require('../services/chat-knowledge-history').presentKnowledgeSessions([session], { id: userId }))[0];
}

function getRegenerationSource(sessionId, userId, messageId = null, { beforeMessageId = null } = {}) {
    return queryOne(`
        SELECT id, content FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL AND role = 'user'
          AND (?::bigint IS NULL OR id = ?)
          AND (?::bigint IS NULL OR id < ?)
        ORDER BY id DESC LIMIT 1
    `, [sessionId, userId, messageId || null, messageId || null, beforeMessageId, beforeMessageId]);
}

async function listContextMessages(sessionId, userId, { maxMessageId = null, includeArchived = false, checkNewSummaries = false } = {}) {
    const rows = await query(`
        SELECT id, role,
               CASE WHEN ?::boolean OR COALESCE(context_archived, 0) = 0 THEN content ELSE NULL END AS content,
               token_count, context_token_count, is_summary, context_archived, agent_run_id,
               CASE WHEN is_summary = 1 OR ${knowledgeMessageCandidate} OR route_metadata LIKE '%"action":"retrieve"%'
                    THEN route_metadata ELSE NULL END AS route_metadata
        FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL
          AND (?::bigint IS NULL OR id <= ? OR (?::boolean AND is_summary = 1 AND COALESCE(context_archived, 0) = 0))
          AND (?::boolean OR COALESCE(context_archived, 0) = 0 OR ${knowledgeMessageCandidate})
        ORDER BY id
    `, [includeArchived, sessionId, userId, maxMessageId, maxMessageId, checkNewSummaries, includeArchived]);
    if (!checkNewSummaries || !maxMessageId) return rows;
    // 压缩可能在本轮落库之后提交。只有来源全部早于本轮的摘要才能纳入，否则恢复截点前的原文。
    for (const row of rows) {
        if (Number(row.id) <= maxMessageId) continue;
        const sources = require('../services/agent-validators').parseJsonObject(row.route_metadata)?.contextCompaction?.sources;
        const ids = Object.keys(sources || {});
        if (!ids.length || !ids.every(id => Number(id) > 0 && Number(id) < maxMessageId)) {
            const originals = await listContextMessages(sessionId, userId, { maxMessageId, includeArchived: true });
            return originals.filter(message => !Number(message.is_summary)).map(message => ({ ...message, context_archived: 0 }));
        }
    }
    return rows;
}

async function listMessages(sessionId, userId, { maxMessageId = null } = {}) {
    const rows = await query(`
        SELECT m.*, COALESCE(md.name, md.model_name, '') AS model_name, md.model_name AS model_api_name
        FROM messages m
        LEFT JOIN models md ON md.id = m.model_id
        WHERE m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL
          AND (?::bigint IS NULL OR m.id <= ?)
        ORDER BY m.id ASC
    `, [sessionId, userId, maxMessageId, maxMessageId]);
    return require('../services/chat-knowledge-history').presentKnowledgeMessages(rows, { id: userId });
}

async function getMessageContextTokenState(sessionId, userId) {
    const totals = await queryOne(`
        SELECT
            SUM(CASE WHEN COALESCE(context_archived, 0) <> 0 AND COALESCE(is_summary, 0) = 0 THEN 1 ELSE 0 END) AS archived_count,
            SUM(CASE WHEN COALESCE(context_archived, 0) = 0 AND COALESCE(is_summary, 0) <> 0 THEN 1 ELSE 0 END) AS summary_count,
            SUM(CASE WHEN COALESCE(context_archived, 0) = 0 AND COALESCE(is_summary, 0) = 0 THEN 1 ELSE 0 END) AS active_count,
            SUM(CASE WHEN COALESCE(context_archived, 0) = 0 AND COALESCE(is_summary, 0) = 0
                THEN COALESCE(context_token_count, 0) ELSE 0 END) AS active_tokens,
            SUM(CASE WHEN COALESCE(context_archived, 0) = 0 AND COALESCE(is_summary, 0) <> 0
                THEN COALESCE(context_token_count, 0) ELSE 0 END) AS summary_tokens
        FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL
    `, [sessionId, userId]);
    const pending = await query(`
        SELECT id, role, content, token_count, is_summary, context_archived
        FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL
          AND context_token_count IS NULL
        ORDER BY id ASC
    `, [sessionId, userId]);
    return { totals: totals || {}, pending };
}

async function updateMessageContextTokenCounts(rows = []) {
    const pending = rows
        .filter(row => Number.isSafeInteger(Number(row?.id)) && Number.isFinite(Number(row?.contextTokenCount)))
        .map(row => ({
            id: Number(row.id),
            contextTokenCount: Math.max(0, Math.round(Number(row.contextTokenCount)))
        }));
    for (let offset = 0; offset < pending.length; offset += 200) {
        const batch = pending.slice(offset, offset + 200);
        const cases = batch.map(() => 'WHEN ? THEN ?').join(' ');
        const ids = batch.map(() => '?').join(', ');
        await execute(
            `UPDATE messages
             SET context_token_count = CASE id ${cases} ELSE context_token_count END
             WHERE id IN (${ids}) AND context_token_count IS NULL`,
            [...batch.flatMap(row => [row.id, row.contextTokenCount]), ...batch.map(row => row.id)]
        );
    }
}

async function listMessagePage(sessionId, userId, { beforeId = null, aroundMessageId = null, limit = 60 } = {}) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 60, 1), 100);
    const normalizedBeforeId = Number.parseInt(beforeId, 10);
    const hasBeforeId = Number.isSafeInteger(normalizedBeforeId) && normalizedBeforeId > 0;
    const normalizedAroundId = Number.parseInt(aroundMessageId, 10);
    const hasAroundId = !hasBeforeId && Number.isSafeInteger(normalizedAroundId) && normalizedAroundId > 0;

    let rows = await query(`
        SELECT m.*, t.request_key AS chat_request_id, t.user_message_id AS source_user_message_id,
            COALESCE(md.name, md.model_name, '') AS model_name, md.model_name AS model_api_name
        FROM messages m
        LEFT JOIN chat_conversation_turns t ON t.id = m.conversation_turn_id AND t.user_id = m.user_id AND t.session_id = m.session_id
        LEFT JOIN models md ON md.id = m.model_id
        WHERE m.session_id = ?
          AND m.user_id = ?
          AND m.deleted_at IS NULL
          AND m.role IN ('user', 'assistant')
          ${hasBeforeId ? 'AND m.id < ?' : ''}
        ORDER BY m.id DESC
        LIMIT ?
    `, [sessionId, userId, ...(hasBeforeId ? [normalizedBeforeId] : []), safeLimit + 1]);
    let hasMore = rows.length > safeLimit;
    let messages = rows.slice(0, safeLimit).reverse();

    // 短距离跳转保留与最新页之间的记录，较早的目标使用有界窗口。
    if (hasAroundId && messages.length && Number(messages[0].id) > normalizedAroundId) {
        const aroundRows = await query(`
            SELECT m.*, t.request_key AS chat_request_id, t.user_message_id AS source_user_message_id,
                COALESCE(md.name, md.model_name, '') AS model_name, md.model_name AS model_api_name
            FROM messages m
            LEFT JOIN chat_conversation_turns t ON t.id = m.conversation_turn_id AND t.user_id = m.user_id AND t.session_id = m.session_id
            LEFT JOIN models md ON md.id = m.model_id
            WHERE m.session_id = ?
              AND m.user_id = ?
              AND m.deleted_at IS NULL
              AND m.role IN ('user', 'assistant')
              AND m.id >= ?
            ORDER BY m.id DESC
            LIMIT 400
        `, [sessionId, userId, Math.max(1, normalizedAroundId - 5)]);
        if (aroundRows.length) {
            messages = aroundRows.reverse();
            if (Number(messages[0].id) > normalizedAroundId) {
                const target = await queryOne(`SELECT id FROM messages WHERE id = ? AND session_id = ? AND user_id = ?
                    AND deleted_at IS NULL AND role IN ('user', 'assistant')`, [normalizedAroundId, sessionId, userId]);
                if (target) {
                    const window = await listMessagePage(sessionId, userId, { beforeId: normalizedAroundId + 1, limit: safeLimit });
                    return { messages: window.messages, page: { ...window.page, hasNewer: true } };
                }
            }
            const olderCheck = await queryOne(`
                SELECT 1 AS has_older
                FROM messages
                WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL AND role IN ('user', 'assistant') AND id < ?
                LIMIT 1
            `, [sessionId, userId, Number(messages[0].id)]);
            hasMore = Boolean(olderCheck);
        }
    }
    return {
        messages: await require('../services/chat-knowledge-history').presentKnowledgeMessages(messages, { id: userId }),
        page: {
            hasMore,
            beforeId: messages.length ? Number(messages[0].id) : null,
            limit: safeLimit
        }
    };
}

function listAttachmentTokens(userId, sessionId, now) {
    return query(`
        SELECT user_id, session_id, file_path, access_token
        FROM attachments
        WHERE user_id = ? AND session_id = ? AND file_path <> ''
          AND deleted_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
    `, [userId, sessionId, now]);
}

function createSession({ id, userId, title, createdAt }) {
    return execute(
        'INSERT INTO sessions (id, user_id, title, created_at) VALUES (?, ?, ?, ?)',
        [id, userId, title, createdAt]
    );
}

function getSessionIdForUser(sessionId, userId) {
    return queryOne(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
        [sessionId, userId]
    );
}

function getChatSessionContext(sessionId, userId) {
    return queryOne('SELECT id, system_prompt, chat_tools_disabled FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [sessionId, userId]);
}

function listSessionTagValues(userId) {
    return query(
        "SELECT tags FROM sessions WHERE user_id = ? AND deleted_at IS NULL AND tags IS NOT NULL AND tags != ''",
        [userId]
    );
}

function getSessionTitle(sessionId, userId) {
    return queryOne(
        'SELECT title FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
        [sessionId, userId]
    );
}

function updateSessionTitle(sessionId, userId, title) {
    return execute(
        'UPDATE sessions SET title = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
        [title, sessionId, userId]
    );
}

async function insertMessage({ sessionId, userId, role, content, tokenCount, contextTokenCount = null, modelId, agentRunId = null, routeMetadata = null, conversationTurnId = null, createdAt, usageRecordedSeparately = false, costTime = null, tps = null }, trx = null) {
    if (!trx && !await getSessionIdForUser(sessionId, userId)) return { changes: 0, lastInsertRowid: null };
    const row = await (trx?.queryOne || queryOne)(`
        INSERT INTO messages (session_id, user_id, role, content, token_count, context_token_count, model_id, agent_run_id, route_metadata, conversation_turn_id, created_at, usage_recorded_separately, cost_time, tokens_per_sec)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (conversation_turn_id) WHERE conversation_turn_id IS NOT NULL AND role = 'assistant'
        DO UPDATE SET conversation_turn_id = EXCLUDED.conversation_turn_id
        RETURNING id
    `, [sessionId, userId, role, content, tokenCount, contextTokenCount, modelId || null, agentRunId || null, routeMetadata || '{}', conversationTurnId, createdAt, usageRecordedSeparately, costTime, tps]);
    return { changes: row ? 1 : 0, lastInsertRowid: row ? row.id : null };
}

async function cloneSessionAttachmentsForFork(trx, { sourceSessionId, targetSessionId, userId, now, paths }) {
    const { attachmentAccessPath } = require('./attachments');
    const rows = await trx.query(`
        SELECT user_id, session_id, file_name, file_path, file_type, file_size, expires_at, pdf_text_coverage
        FROM attachments
        WHERE user_id = ? AND session_id = ? AND deleted_at IS NULL
            AND (expires_at IS NULL OR expires_at > ?)
        FOR SHARE
    `, [userId, sourceSessionId, now]);
    const copied = [];
    for (const item of rows) {
        const originalAccessPath = attachmentAccessPath(item);
        if (!paths.has(item.file_path) && !paths.has(originalAccessPath)) continue;
        const accessToken = item.file_type === 'video/mp4' ? null : crypto.randomBytes(24).toString('hex');
        await trx.execute(`
            INSERT INTO attachments (user_id, session_id, file_name, file_path, file_type, file_size, access_token, expires_at, created_at, pdf_text_coverage)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
        `, [
            userId,
            targetSessionId,
            item.file_name,
            item.file_path,
            item.file_type,
            item.file_size || 0,
            accessToken,
            item.expires_at || null,
            now,
            item.pdf_text_coverage == null
                ? null
                : (typeof item.pdf_text_coverage === 'string' ? item.pdf_text_coverage : JSON.stringify(item.pdf_text_coverage))
        ]);
        copied.push({ ...item, session_id: targetSessionId, original_access_path: originalAccessPath });
    }
    return copied;
}

async function softDeleteMessageTurn(trx, { messageId, userId, cascadeAfter = false, now }) {
    const source = await trx.queryOne(
        `SELECT m.id, m.session_id FROM messages m JOIN sessions s ON s.id = m.session_id AND s.user_id = m.user_id
        WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL AND s.deleted_at IS NULL FOR UPDATE OF s`,
        [messageId, userId]
    );
    if (!source) return { deletedIds: [], changes: 0 };
    const rows = await trx.query(`SELECT id, is_summary, context_archived FROM messages WHERE session_id = ? AND user_id = ?
        AND id >= ? AND (?::boolean OR id = ?) AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
    [source.session_id, userId, source.id, cascadeAfter, source.id]);
    const deletedIds = (rows || []).map(row => row.id);
    if (!deletedIds.length) return { deletedIds: [], changes: 0 };
    const changes = await trx.execute(
        'UPDATE messages SET deleted_at = ?, deleted_by_user = 1 WHERE session_id = ? AND user_id = ? AND id = ANY(?::bigint[]) AND deleted_at IS NULL',
        [now, source.session_id, userId, deletedIds]
    );
    await require('./chat-context-compaction').invalidateCompaction(trx, source.session_id, userId, rows, now);
    const memory = require('../services/long-term-memory');
    await memory.revokeMemoriesForSourceMessages(userId, deletedIds, { reason: 'source_message_deleted' }, { executor: trx });
    await memory.cancelMemoryExtractionJobs(userId, { messageIds: deletedIds, reason: 'SOURCE_MESSAGE_DELETED' }, { execute: trx.execute });
    return { deletedIds, changes };
}

function touchSession(sessionId, timestamp) {
    return execute('UPDATE sessions SET updated_at = ? WHERE id = ? AND deleted_at IS NULL', [timestamp, sessionId]);
}

function getLastAssistantMessage(sessionId, userId) {
    return queryOne(`
        SELECT id FROM messages
        WHERE session_id = ? AND user_id = ? AND role = 'assistant' AND deleted_at IS NULL
        ORDER BY id DESC LIMIT 1
    `, [sessionId, userId]);
}

function updateMessageStats(messageId, costTime, tokensPerSec) {
    return execute(
        'UPDATE messages SET cost_time = ?, tokens_per_sec = ? WHERE id = ?',
        [costTime, tokensPerSec, messageId]
    );
}

async function updateOwnedMessageStats(messageId, userId, costTime, tokensPerSec) {
    const result = await execute(
        'UPDATE messages SET cost_time = ?, tokens_per_sec = ? WHERE id = ? AND user_id = ? AND role = \'assistant\' AND deleted_at IS NULL',
        [costTime, tokensPerSec, messageId, userId]
    );
    return Number(result?.changes || 0) > 0;
}

async function countVisibleConversationMessages(sessionId, userId) {
    const row = await queryOne(`
        SELECT COUNT(*) AS count
        FROM messages
        WHERE session_id = ? AND user_id = ? AND role IN ('user', 'assistant') AND deleted_at IS NULL
    `, [sessionId, userId]);
    return Number(row?.count || 0);
}

async function listSessionBranches(sessionId, user, after = null) {
    const current = await queryOne(`SELECT id, COALESCE(fork_root_session_id, parent_session_id, id) AS root_id
        FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, [sessionId, user.id]);
    if (!current) return null;
    const cursor = typeof after === 'string' && /^[\w-]{1,128}$/.test(after) ? after : null;
    const rows = await query(`SELECT s.id, s.title, s.parent_session_id, s.forked_from_message_id,
        COALESCE(s.fork_source_round, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.parent_session_id
            AND m.user_id = s.user_id AND m.role = 'user' AND m.deleted_at IS NULL AND m.id <= s.forked_from_message_id)) AS source_round,
        EXISTS (SELECT 1 FROM sessions p JOIN messages origin ON origin.session_id = p.id AND origin.user_id = p.user_id
            WHERE p.id = s.parent_session_id AND p.user_id = s.user_id AND p.deleted_at IS NULL
            AND origin.id = s.forked_from_message_id AND origin.deleted_at IS NULL) AS source_active
        FROM sessions s WHERE s.user_id = ? AND s.deleted_at IS NULL
        AND COALESCE(s.fork_root_session_id, s.parent_session_id, s.id) = ?
        AND (?::text IS NULL OR s.id > ?) ORDER BY s.id LIMIT 101`, [user.id, current.root_id, cursor, cursor]);
    return {
        branches: await require('../services/chat-knowledge-history').presentKnowledgeSessions(rows.slice(0, 100), user),
        nextAfter: rows.length > 100 ? rows[99].id : null
    };
}

async function countMessagesBySessionIds(sessionIds = []) {
    const ids = [...new Set((sessionIds || []).map(id => String(id || '').trim()).filter(Boolean))];
    if (!ids.length) return new Map();
    const rows = await query(`
        SELECT session_id, COUNT(*) AS msg_count
        FROM messages
        WHERE session_id = ANY(?::text[]) AND deleted_at IS NULL
        GROUP BY session_id
    `, [ids]);
    return new Map((rows || []).map(row => [String(row.session_id), Number(row.msg_count || 0)]));
}

module.exports = {
    getRegenerationSource,
    listContextMessages,
    listMessageKnowledgeMetadata,
    listMessageKnowledgeMetadataBatch,
    getSessionById,
    listMessages,
    getMessageContextTokenState,
    listMessagePage,
    listAttachmentTokens,
    createSession,
    getSessionIdForUser,
    getChatSessionContext,
    listSessionTagValues,
    getSessionTitle,
    updateSessionTitle,
    insertMessage,
    cloneSessionAttachmentsForFork,
    softDeleteMessageTurn,
    touchSession,
    updateMessageContextTokenCounts,
    getLastAssistantMessage,
    updateMessageStats,
    updateOwnedMessageStats,
    countVisibleConversationMessages,
    countMessagesBySessionIds,
    listSessionBranches
};
