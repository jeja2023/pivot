'use strict';

const { queryOne } = require('../db/client');

// 只在当前回合租约内保存一次性决定。参数和授权凭据留在原请求内，客户端不能替换。
const liveTurn = `t.status = 'processing' AND t.lease_until > NOW() AND NOT t.stop_requested
    AND EXISTS (SELECT 1 FROM sessions s JOIN messages m ON m.session_id = s.id
        JOIN users u ON u.id = s.user_id
        WHERE s.id = t.session_id AND s.user_id = t.user_id AND s.deleted_at IS NULL
        AND m.id = t.user_message_id AND m.user_id = t.user_id AND m.role = 'user' AND m.deleted_at IS NULL
        AND u.deleted_at IS NULL AND u.status = 'active')`;

function open(turn, key, ttlMs) {
    return queryOne(`UPDATE chat_conversation_turns t SET outcome = jsonb_set(outcome, '{toolApproval}',
        jsonb_build_object('key', ?::text, 'status', 'pending', 'expiresAt', NOW() + ?::int * INTERVAL '1 millisecond'))
        WHERE t.id = ? AND t.user_id = ? AND t.lease_token = ? AND ${liveTurn}
        AND outcome->'toolApproval' IS NULL RETURNING outcome->'toolApproval' AS approval`,
    [key, ttlMs, turn.id, turn.user_id, turn.lease_token]);
}

function decide(userId, sessionId, requestId, key, approve) {
    return queryOne(`UPDATE chat_conversation_turns t SET outcome = jsonb_set(outcome,
        '{toolApproval,status}', to_jsonb(?::text)) WHERE t.user_id = ? AND t.session_id = ? AND t.request_key = ?
        AND ${liveTurn} AND outcome->'toolApproval'->>'key' = ?
        AND outcome->'toolApproval'->>'status' = 'pending'
        AND (outcome->'toolApproval'->>'expiresAt')::timestamptz > NOW() RETURNING id`,
    [approve ? 'approved' : 'rejected', userId, sessionId, requestId, key]);
}

function read(turn, key) {
    return queryOne(`SELECT t.outcome->'toolApproval'->>'status' AS status,
        (t.outcome->'toolApproval'->>'expiresAt')::timestamptz <= NOW() AS expired,
        u.role, u.unit, u.username, u.token_version FROM chat_conversation_turns t JOIN users u ON u.id = t.user_id
        WHERE t.id = ? AND t.user_id = ? AND t.lease_token = ? AND ${liveTurn} AND t.outcome->'toolApproval'->>'key' = ?`,
    [turn.id, turn.user_id, turn.lease_token, key]);
}

function close(turn, key, approved) {
    return queryOne(`UPDATE chat_conversation_turns t SET outcome = outcome - 'toolApproval'
        WHERE t.id = ? AND t.lease_token = ? AND t.outcome->'toolApproval'->>'key' = ?
        AND (NOT ?::boolean OR (${liveTurn} AND t.outcome->'toolApproval'->>'status' = 'approved'
            AND (t.outcome->'toolApproval'->>'expiresAt')::timestamptz > NOW()))
        RETURNING id`, [turn.id, turn.lease_token, key, approved]);
}

module.exports = { open, decide, read, close };
