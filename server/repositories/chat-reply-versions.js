'use strict';

const { query, queryOne, transaction } = require('../db/client');

function getReplyTarget({ messageId, sessionId, userId }, db = { queryOne }) {
    return db.queryOne(`
        SELECT m.id, m.reply_revision, t.decision->'knowledgeScope' AS knowledge_scope,
            COALESCE(t.user_message_id, previous.id) AS user_message_id
        FROM messages m
        JOIN sessions s ON s.id = m.session_id AND s.user_id = m.user_id AND s.deleted_at IS NULL
        LEFT JOIN chat_conversation_turns t ON t.id = m.conversation_turn_id AND t.session_id = m.session_id AND t.user_id = m.user_id
        LEFT JOIN LATERAL (
            SELECT u.id FROM messages u WHERE u.session_id = m.session_id AND u.user_id = m.user_id
            AND u.id < m.id AND u.role = 'user' AND u.deleted_at IS NULL ORDER BY u.id DESC LIMIT 1
        ) previous ON t.user_message_id IS NULL
        WHERE m.id = ? AND m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL
            AND m.role = 'assistant' AND m.agent_run_id IS NULL AND COALESCE(m.is_summary, 0) = 0
    `, [messageId, sessionId, userId]);
}

async function replaceReply({ target, turn, sessionId, userId, content, modelId, tokenCount, contextTokenCount, createdAt, routeMetadata, costTime, tps, signal }) {
    const messageId = target.id;
    return transaction(async trx => {
        const session = await trx.queryOne('SELECT id FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE', [sessionId, userId]);
        const lease = await trx.queryOne(`SELECT user_message_id FROM chat_conversation_turns
            WHERE id = ? AND session_id = ? AND user_id = ? AND lease_token = ? AND lease_until > NOW() FOR UPDATE`,
        [turn.id, sessionId, userId, turn.lease_token]);
        const source = session && lease && await trx.queryOne(`SELECT id FROM messages WHERE id = ? AND session_id = ?
            AND user_id = ? AND role = 'user' AND deleted_at IS NULL FOR SHARE`, [lease.user_message_id, sessionId, userId]);
        const original = await trx.queryOne(`SELECT reply_revision FROM messages
            WHERE id = ? AND session_id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE`, [messageId, sessionId, userId]);
        signal?.throwIfAborted();
        if (!source || String(source.id) !== String(target.user_message_id) || !original || original.reply_revision !== target.reply_revision) {
            throw Object.assign(new Error('原回复已更新或移除，请刷新会话后再试。'), { code: 'CHAT_REPLY_CHANGED' });
        }
        await trx.execute(`INSERT INTO chat_reply_versions (message_id, revision, turn_id, snapshot)
            SELECT id, reply_revision, conversation_turn_id, jsonb_build_object(
                'role', role, 'content', content, 'model_id', model_id, 'route_metadata', route_metadata,
                'model_name', (SELECT COALESCE(md.name, md.model_name) FROM models md WHERE md.id = messages.model_id),
                'created_at', created_at, 'token_count', token_count, 'cost_time', cost_time,
                'tokens_per_sec', tokens_per_sec, 'is_summary', is_summary,
                'usage_recorded_separately', usage_recorded_separately)
            FROM messages WHERE id = ?`, [messageId]);
        const memory = require('../services/long-term-memory');
        await memory.revokeMemoriesForSourceMessages(userId, [messageId], { reason: 'source_message_replaced' }, { executor: trx });
        await memory.cancelMemoryExtractionJobs(userId, { messageIds: [messageId], reason: 'SOURCE_MESSAGE_REPLACED' }, { execute: trx.execute });
        signal?.throwIfAborted();
        await trx.execute(`UPDATE messages SET content = ?, model_id = ?, token_count = ?, context_token_count = ?,
            route_metadata = ?, created_at = ?, cost_time = ?, tokens_per_sec = ?, conversation_turn_id = ?,
            usage_recorded_separately = TRUE, reply_revision = reply_revision + 1 WHERE id = ?`,
        [content, modelId, tokenCount, contextTokenCount, routeMetadata || '{}', createdAt, costTime, tps, turn.id, messageId]);
        await trx.execute('UPDATE chat_conversation_turns SET assistant_message_id = ?, updated_at = NOW() WHERE id = ?', [messageId, turn.id]);
        return { changes: 1, lastInsertRowid: messageId };
    });
}

async function listReplyVersions({ sessionId, userId, messageId, beforeRevision = null }, user) {
    const current = await queryOne(`SELECT m.id, m.reply_revision AS revision, m.role, m.content, m.route_metadata, m.created_at,
        COALESCE(md.name, md.model_name, '') AS model_name
        FROM messages m JOIN sessions s ON s.id = m.session_id AND s.user_id = m.user_id AND s.deleted_at IS NULL
        LEFT JOIN models md ON md.id = m.model_id
        WHERE m.id = ? AND m.session_id = ? AND m.user_id = ? AND m.role = 'assistant'
        AND m.agent_run_id IS NULL AND m.deleted_at IS NULL`, [messageId, sessionId, userId]);
    if (!current) return null;
    const cutoff = beforeRevision == null ? current.revision : Math.min(current.revision, beforeRevision);
    const history = await query(`SELECT v.message_id AS id, v.revision, v.snapshot,
        COALESCE(v.snapshot->>'model_name', md.name, md.model_name, '') AS model_name
        FROM chat_reply_versions v LEFT JOIN models md ON md.id = (v.snapshot->>'model_id')::bigint
        WHERE v.message_id = ? AND v.revision < ? ORDER BY v.revision DESC LIMIT 21`, [messageId, cutoff]);
    const page = history.slice(0, 20);
    const rows = page.slice().reverse().map(({ snapshot, ...row }) => ({ ...snapshot, ...row }));
    const { presentKnowledgeMessages } = require('../services/chat-knowledge-history');
    const visible = await presentKnowledgeMessages([...rows, current], user);
    return { versions: visible.map(row => ({ revision: row.revision, content: row.content, modelName: row.model_name,
        createdAt: row.created_at, available: row.knowledge_access?.current !== false })),
    nextBeforeRevision: history.length > page.length ? page.at(-1).revision : null };
}

module.exports = { getReplyTarget, listReplyVersions, replaceReply };
