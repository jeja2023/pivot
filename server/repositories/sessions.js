/**
 * server/repositories/sessions.js
 * 会话与消息 PostgreSQL 数据访问层。
 *
 * 全部接口返回 Promise，调用方统一使用 async/await。
 */
const crypto = require('crypto');
const { query, queryOne, execute } = require('../db/client');

async function getSessionById(sessionId, userId) {
    const session = await queryOne(`
        SELECT *
        FROM sessions
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, [sessionId, userId]);
    if (!session) return null;
    return (await require('../services/chat-knowledge-history').presentKnowledgeSessions([session], { id: userId }))[0];
}

const knowledgeMessageCandidate = `(
    agent_run_id IS NOT NULL OR route_metadata LIKE '%"knowledgeEvidence"%'
    OR (route_metadata LIKE '%"grounding"%' AND route_metadata LIKE '%"accepted"%')
)`;

function listMessageKnowledgeMetadata(sessionId, userId) {
    return query(`
        SELECT id, role, is_summary, route_metadata, agent_run_id FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL AND ${knowledgeMessageCandidate}
        ORDER BY id
    `, [sessionId, userId]);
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

function listContextMessages(sessionId, userId, { maxMessageId = null, includeArchived = false } = {}) {
    return query(`
        SELECT id, role,
               CASE WHEN ?::boolean OR COALESCE(context_archived, 0) = 0 THEN content ELSE NULL END AS content,
               token_count, context_token_count, is_summary, context_archived, agent_run_id,
               CASE WHEN ${knowledgeMessageCandidate} THEN route_metadata ELSE NULL END AS route_metadata
        FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL
          AND (?::bigint IS NULL OR id <= ?)
          AND (?::boolean OR COALESCE(context_archived, 0) = 0 OR ${knowledgeMessageCandidate})
        ORDER BY id
    `, [includeArchived, sessionId, userId, maxMessageId, maxMessageId, includeArchived]);
}

function listMessageKnowledgeMetadataBatch(sessionIds, userId) {
    const ids = Array.isArray(sessionIds) ? [...new Set(sessionIds.map(id => String(id || '').trim()).filter(Boolean))] : [];
    if (!ids.length) return Promise.resolve([]);
    return query(
        `SELECT session_id,id,role,is_summary,route_metadata,agent_run_id FROM messages WHERE session_id = ANY(?::text[]) AND user_id = ? AND deleted_at IS NULL AND ${knowledgeMessageCandidate} ORDER BY session_id, id`,
        [ids, userId]
    );
}

async function listMessages(sessionId, userId) {
    const rows = await query(`
        SELECT m.*, COALESCE(md.name, md.model_name, '') AS model_name, md.model_name AS model_api_name
        FROM messages m
        LEFT JOIN models md ON md.id = m.model_id
        WHERE m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL
        ORDER BY m.id ASC
    `, [sessionId, userId]);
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
        SELECT m.*, COALESCE(md.name, md.model_name, '') AS model_name, md.model_name AS model_api_name
        FROM messages m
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
            SELECT m.*, COALESCE(md.name, md.model_name, '') AS model_name, md.model_name AS model_api_name
            FROM messages m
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
        SELECT file_path, access_token
        FROM attachments
        WHERE user_id = ? AND session_id = ? AND access_token IS NOT NULL AND access_token != ''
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
    return queryOne('SELECT id, system_prompt FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [sessionId, userId]);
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

async function insertMessage({ sessionId, userId, role, content, tokenCount, contextTokenCount = null, modelId, agentRunId = null, routeMetadata = null, conversationTurnId = null, createdAt, usageRecordedSeparately = false, costTime = null, tps = null }) {
    const activeSession = await getSessionIdForUser(sessionId, userId);
    if (!activeSession) return { changes: 0, lastInsertRowid: null };
    const row = await queryOne(`
        INSERT INTO messages (session_id, user_id, role, content, token_count, context_token_count, model_id, agent_run_id, route_metadata, conversation_turn_id, created_at, usage_recorded_separately, cost_time, tokens_per_sec)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (conversation_turn_id) WHERE conversation_turn_id IS NOT NULL AND role = 'assistant'
        DO UPDATE SET conversation_turn_id = EXCLUDED.conversation_turn_id
        RETURNING id
    `, [sessionId, userId, role, content, tokenCount, contextTokenCount, modelId || null, agentRunId || null, routeMetadata || '{}', conversationTurnId, createdAt, usageRecordedSeparately, costTime, tps]);
    return { changes: row ? 1 : 0, lastInsertRowid: row ? row.id : null };
}

async function cloneSessionAttachmentsForFork(trx, { sourceSessionId, targetSessionId, userId, now }) {
    const rows = await trx.query(`
        SELECT file_name, file_path, file_type, file_size, expires_at, pdf_text_coverage
        FROM attachments
        WHERE user_id = ? AND session_id = ? AND deleted_at IS NULL
    `, [userId, sourceSessionId]);
    for (const item of rows || []) {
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
    }
    return (rows || []).length;
}

async function softDeleteMessageTurn(trx, { messageId, userId, cascadeAfter = false, now }) {
    const source = await trx.queryOne(
        'SELECT id, session_id FROM messages WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE',
        [messageId, userId]
    );
    if (!source) return { deletedIds: [], changes: 0 };
    if (!cascadeAfter) {
        const changes = await trx.execute(
            'UPDATE messages SET deleted_at = ?, deleted_by_user = 1 WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
            [now, source.id, userId]
        );
        return { deletedIds: changes > 0 ? [source.id] : [], changes };
    }
    const rows = await trx.query(
        'SELECT id FROM messages WHERE session_id = ? AND user_id = ? AND id >= ? AND deleted_at IS NULL ORDER BY id ASC FOR UPDATE',
        [source.session_id, userId, source.id]
    );
    const deletedIds = (rows || []).map(row => row.id);
    if (!deletedIds.length) return { deletedIds: [], changes: 0 };
    const changes = await trx.execute(
        'UPDATE messages SET deleted_at = ?, deleted_by_user = 1 WHERE session_id = ? AND user_id = ? AND id >= ? AND deleted_at IS NULL',
        [now, source.session_id, userId, source.id]
    );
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
    countVisibleConversationMessages
};
