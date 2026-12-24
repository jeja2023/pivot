'use strict';

const { query, queryOne, transaction } = require('../db/client');
const { lockReplySession } = require('./chat-conversation-turns');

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

async function lockReplyTarget(trx, { target, turn, sessionId, userId, signal }) {
    const session = await lockReplySession(trx, sessionId, userId);
    const source = session && await trx.queryOne(`SELECT id FROM messages WHERE id = ? AND session_id = ?
        AND user_id = ? AND role = 'user' AND deleted_at IS NULL`, [target.user_message_id, sessionId, userId]);
    const original = source && await trx.queryOne(`SELECT id, reply_revision, context_archived FROM messages
        WHERE id = ? AND session_id = ? AND user_id = ? AND role = 'assistant' AND agent_run_id IS NULL
        AND deleted_at IS NULL FOR UPDATE`, [target.id, sessionId, userId]);
    const lease = !turn || await trx.queryOne(`SELECT id FROM chat_conversation_turns WHERE id = ? AND session_id = ?
        AND user_id = ? AND user_message_id = ? AND lease_token = ? AND lease_until > NOW() FOR UPDATE`,
    [turn.id, sessionId, userId, target.user_message_id, turn.lease_token]);
    signal?.throwIfAborted();
    if (!original || !lease || original.reply_revision !== target.reply_revision) {
        throw Object.assign(new Error('原回复已更新或移除，请刷新会话后再试。'), { code: 'CHAT_REPLY_CHANGED', status: 409 });
    }
    return original;
}

async function applyReplyVersion(trx, original, { turnId, sessionId, userId, content, modelId, tokenCount, contextTokenCount, createdAt, routeMetadata, costTime, tps, signal }) {
        const messageId = original.id;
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
        await require('./chat-context-compaction').invalidateCompaction(trx, sessionId, userId, [original], createdAt);
        signal?.throwIfAborted();
        await trx.execute(`UPDATE messages SET content = ?, model_id = ?, token_count = ?, context_token_count = ?,
            route_metadata = ?, created_at = ?, cost_time = ?, tokens_per_sec = ?, conversation_turn_id = ?,
            usage_recorded_separately = TRUE, reply_revision = reply_revision + 1 WHERE id = ?`,
        [content, modelId, tokenCount, contextTokenCount, routeMetadata || '{}', createdAt, costTime, tps, turnId, messageId]);
        await trx.execute('UPDATE chat_conversation_turns SET assistant_message_id = ?, updated_at = NOW() WHERE id = ?', [messageId, turnId]);
        return { changes: 1, lastInsertRowid: messageId };
}

function replaceReply(input) {
    return transaction(async trx => {
        const original = await lockReplyTarget(trx, input);
        return applyReplyVersion(trx, original, { ...input, turnId: input.turn.id });
    });
}

function saveReplyCandidate(input) {
    return transaction(async trx => {
        const { turn, target, content, modelId, tokenCount, contextTokenCount, routeMetadata, costTime, tps } = input;
        await lockReplyTarget(trx, input);
        await trx.execute(`INSERT INTO chat_reply_candidates (id, message_id, base_revision, snapshot) VALUES (?, ?, ?, ?::jsonb)`,
            [turn.id, target.id, target.reply_revision, JSON.stringify({ content, modelId, tokenCount, contextTokenCount, routeMetadata,
                costTime, tps, sourceMessageId: target.user_message_id })]);
        await trx.execute(`UPDATE chat_conversation_turns SET status = 'completed', outcome = outcome || ?::jsonb, updated_at = NOW() WHERE id = ?`,
            [JSON.stringify({ candidateId: turn.id }), turn.id]);
        return turn.id;
    });
}

async function listReplyCandidates({ sessionId, userId, messageId }, user) {
    const rows = await query(`SELECT c.id, c.created_at, c.snapshot, COALESCE(md.name, md.model_name, '') AS model_name
        FROM chat_reply_candidates c JOIN messages m ON m.id = c.message_id AND m.reply_revision = c.base_revision AND m.deleted_at IS NULL
        JOIN sessions s ON s.id = m.session_id AND s.user_id = m.user_id AND s.deleted_at IS NULL
        LEFT JOIN models md ON md.id = (c.snapshot->>'modelId')::bigint
        WHERE m.session_id = ? AND m.user_id = ? AND m.id = ? ORDER BY c.created_at DESC LIMIT 20`, [sessionId, userId, messageId]);
    const presented = await require('../services/chat-knowledge-history').presentKnowledgeMessages(rows.map(row => ({
        id: row.id, role: 'assistant', content: row.snapshot.content, route_metadata: row.snapshot.routeMetadata,
        modelName: row.model_name, createdAt: row.created_at
    })), user);
    return presented.map(row => ({ id: row.id, content: row.content, modelName: row.modelName, createdAt: row.createdAt,
        available: row.knowledge_access?.current !== false }));
}

async function chooseReplyCandidate({ sessionId, user, messageId, candidateId }) {
    const userId = user.id;
    const target = await getReplyTarget({ messageId, sessionId, userId });
    if (!target) return null;
    return transaction(async trx => {
        const candidate = await trx.queryOne('SELECT id, base_revision, snapshot FROM chat_reply_candidates WHERE id = ? AND message_id = ?',
            [candidateId, messageId]);
        if (!candidate) return null;
        const { snapshot } = candidate;
        const source = { ...target, reply_revision: candidate.base_revision, user_message_id: snapshot.sourceMessageId };
        const original = await lockReplyTarget(trx, { target: source, sessionId, userId });
        const [visible] = await require('../services/chat-knowledge-history').presentKnowledgeMessages([{
            role: 'assistant', content: snapshot.content, route_metadata: snapshot.routeMetadata
        }], user);
        if (visible.knowledge_access?.current === false) {
            throw Object.assign(new Error('候选回复的资料来源已失效，请重新生成。'), { code: 'CHAT_CANDIDATE_SOURCE_UNAVAILABLE', status: 409 });
        }
        const result = await applyReplyVersion(trx, original, {
            ...snapshot, turnId: candidate.id, sessionId, userId, createdAt: require('../time').getBeijingTimestamp()
        });
        await trx.execute('DELETE FROM chat_reply_candidates WHERE message_id = ? AND base_revision = ?', [messageId, candidate.base_revision]);
        return result;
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

async function findReplyDocumentForUpdate(trx, { target, sessionId, userId, note, title, content }) {
    await lockReplyTarget(trx, { target, sessionId, userId });
    return trx.queryOne(`SELECT id FROM agent_artifacts WHERE user_id = ? AND run_id IS NULL
        AND type = 'document' AND note = ? AND title = ? AND content = ? AND COALESCE(status, 'active') <> 'deleted'
        ORDER BY id DESC LIMIT 1`, [userId, note, title, content]);
}

module.exports = { getReplyTarget, findReplyDocumentForUpdate, listReplyVersions, replaceReply, saveReplyCandidate, listReplyCandidates, chooseReplyCandidate };
