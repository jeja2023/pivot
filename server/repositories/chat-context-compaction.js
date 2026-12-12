'use strict';

const { query, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { parseJsonObject } = require('../services/agent-validators');

// 统计、显示 Token 补录和耗时更新不影响同一条消息的压缩资格。
const revision = `md5(jsonb_build_array(m.role, m.content, m.route_metadata, m.agent_run_id,
    m.conversation_turn_id, m.is_summary)::text)`;

function listCompactionMessages(sessionId, userId) {
    return query(`SELECT m.id, m.role, m.content, m.token_count, m.context_token_count, m.is_summary,
        m.route_metadata, m.agent_run_id, m.created_at, t.user_message_id, r.status AS run_status, ${revision} AS revision
        FROM messages m JOIN sessions s ON s.id = m.session_id AND s.user_id = m.user_id AND s.deleted_at IS NULL
        LEFT JOIN chat_conversation_turns t ON t.id = m.conversation_turn_id AND t.user_id = m.user_id AND t.session_id = m.session_id
        LEFT JOIN agent_runs r ON r.id = m.agent_run_id AND r.user_id = m.user_id
        WHERE m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL AND COALESCE(m.context_archived, 0) = 0
        ORDER BY m.id`, [sessionId, userId]);
}

function saveCompaction({ sessionId, userId, modelId, originals, summaries, summary, signal }) {
    const expected = new Map([...originals, ...summaries].map(message => [String(message.id), message.revision]));
    const ids = [...expected.keys()];
    return transaction(async trx => {
        signal.throwIfAborted();
        const session = await trx.queryOne('SELECT id FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE', [sessionId, userId]);
        if (!session) return false;
        const rows = await trx.query(`SELECT m.id, m.is_summary, ${revision} AS revision FROM messages m
            WHERE m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL AND COALESCE(m.context_archived, 0) = 0
            AND (m.id = ANY(?::bigint[]) OR COALESCE(m.is_summary, 0) <> 0) ORDER BY m.id FOR UPDATE`, [sessionId, userId, ids]);
        if (rows.length !== ids.length || rows.some(row => expected.get(String(row.id)) !== row.revision)) return false;
        signal.throwIfAborted();
        const now = getBeijingTimestamp();
        const dependencies = Object.fromEntries(originals.map(row => [String(row.id), row.revision]));
        let completeDependencies = true;
        for (const row of summaries) {
            const inherited = parseJsonObject(row.route_metadata)?.contextCompaction?.sources;
            if (!inherited || typeof inherited !== 'object') completeDependencies = false;
            else Object.assign(dependencies, inherited);
        }
        const metadata = { ...summary.metadata, contextCompaction: { sources: completeDependencies ? dependencies : null } };
        await trx.execute(`INSERT INTO messages (session_id,user_id,role,content,token_count,context_token_count,is_summary,
            context_archived,model_id,created_at,route_metadata,usage_recorded_separately)
            VALUES (?,?,'system',?,?,?,1,0,?,?,?,TRUE)`,
        [sessionId, userId, summary.content, summary.tokens, summary.tokens, modelId, now, JSON.stringify(metadata)]);
        const archived = await trx.execute(`UPDATE messages SET context_archived = 1, compressed_at = ?
            WHERE session_id = ? AND user_id = ? AND id = ANY(?::bigint[]) AND deleted_at IS NULL
            AND COALESCE(context_archived, 0) = 0`, [now, sessionId, userId, ids]);
        if (archived !== ids.length) throw new Error('压缩范围已变化，请重新预览。');
        signal.throwIfAborted();
        return true;
    });
}

// 调用方持有会话锁。旧摘要缺少依赖数据，变更归档消息时回退到有效原文。
async function invalidateCompaction(trx, sessionId, userId, messages, now) {
    if (!messages.length) return;
    const summaries = await trx.query(`SELECT id, route_metadata FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL AND is_summary = 1 AND COALESCE(context_archived, 0) = 0`,
    [sessionId, userId]);
    const invalid = summaries.filter(row => {
        const sources = parseJsonObject(row.route_metadata)?.contextCompaction?.sources;
        return sources ? messages.some(message => sources[String(message.id)])
            : messages.some(message => Number(message.context_archived));
    });
    if (!invalid.length && !messages.some(message => Number(message.is_summary) && !Number(message.context_archived))) return;
    // 当前压缩把上一份摘要和新增原文合并，归档范围需要整体恢复。
    await trx.execute(`UPDATE messages SET deleted_at = ? WHERE session_id = ? AND user_id = ?
        AND deleted_at IS NULL AND is_summary = 1`, [now, sessionId, userId]);
    await trx.execute(`UPDATE messages SET context_archived = 0, compressed_at = NULL WHERE session_id = ? AND user_id = ?
        AND deleted_at IS NULL AND context_archived <> 0`, [sessionId, userId]);
}

module.exports = { listCompactionMessages, saveCompaction, invalidateCompaction };
