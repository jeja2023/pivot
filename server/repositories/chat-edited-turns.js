'use strict';

const { transaction } = require('../db/client');
const { estimateTokens, getStoredMessageContextTokens } = require('../llm');
const { softDeleteMessageTurn } = require('./sessions');

function changedEdit() {
    return Object.assign(new Error('会话历史已变化，请刷新后重新编辑。'), { code: 'CHAT_EDIT_CHANGED' });
}

async function captureEditBase(trx, sessionId, userId, editMessageId) {
    const target = await trx.queryOne(`SELECT id FROM messages WHERE id = ? AND session_id = ? AND user_id = ?
        AND deleted_at IS NULL AND role = 'user'`, [editMessageId, sessionId, userId]);
    if (!target) throw changedEdit();
    const { version } = await trx.queryOne(`SELECT md5(COALESCE(string_agg(id::text || ':' || reply_revision::text, ',' ORDER BY id), '')) AS version
        FROM messages WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL AND COALESCE(is_summary, 0) = 0`,
    [sessionId, userId]);
    return version;
}

function commitEditedTurn({ turn, sessionId, userId, prompt, content, stats, modelId, createdAt, routeMetadata, signal }) {
    return transaction(async trx => {
        const session = await trx.queryOne('SELECT id FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE', [sessionId, userId]);
        const lease = session && await trx.queryOne(`SELECT user_message_id FROM chat_conversation_turns
            WHERE id = ? AND user_id = ? AND session_id = ? AND lease_token = ? AND lease_until > NOW() FOR UPDATE`,
        [turn.id, userId, sessionId, turn.lease_token]);
        if (!lease || String(lease.user_message_id) !== String(turn.user_message_id)) throw changedEdit();
        if (await captureEditBase(trx, sessionId, userId, lease.user_message_id) !== turn.editBase) throw changedEdit();
        signal?.throwIfAborted();
        const deleted = await softDeleteMessageTurn(trx, { messageId: lease.user_message_id, userId, cascadeAfter: true, now: createdAt });
        if (!deleted.deletedIds.length) throw changedEdit();
        const userTokens = estimateTokens(prompt);
        const userRow = await trx.queryOne(`INSERT INTO messages
            (session_id,user_id,role,content,token_count,context_token_count,model_id,usage_recorded_separately,created_at)
            VALUES (?,?,'user',?,?,?,?,TRUE,?) RETURNING id`,
        [sessionId, userId, prompt, userTokens, getStoredMessageContextTokens({ role: 'user', content: prompt, token_count: userTokens }), modelId, createdAt]);
        const reply = await trx.queryOne(`INSERT INTO messages (session_id,user_id,role,content,token_count,context_token_count,
            model_id,usage_recorded_separately,created_at,route_metadata,conversation_turn_id,cost_time,tokens_per_sec)
            VALUES (?,?,'assistant',?,?,?,?,TRUE,?,?,?,?,?) RETURNING id`,
        [sessionId, userId, content, stats.tokenCount, stats.contextTokenCount, modelId, createdAt, routeMetadata || '{}', turn.id, stats.costTime, stats.tps]);
        await trx.execute(`UPDATE chat_conversation_turns SET user_message_id = ?, assistant_message_id = ?, status = 'completed',
            pending_edit = NULL, updated_at = NOW() WHERE id = ?`, [userRow.id, reply.id, turn.id]);
        signal?.throwIfAborted();
        return { changes: 1, lastInsertRowid: reply.id, userMessageId: userRow.id };
    });
}

module.exports = { captureEditBase, commitEditedTurn };
