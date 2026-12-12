'use strict';

const { query } = require('../db/client');
const { presentKnowledgeMessages } = require('./chat-knowledge-history');
const { visibleMessageContent } = require('./chat-visible-messages');

async function searchChatHistory(sessionId, user, keyword, afterId) {
    // 先筛出字面命中，再校验来源与实际可见文本。扫描游标以实际处理的消息为准。
    const rows = await query(`SELECT id, role, content, route_metadata, agent_run_id FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL AND COALESCE(is_summary, 0) = 0
        AND role IN ('user','assistant') AND id > ? AND strpos(lower(content), lower(?)) > 0 ORDER BY id LIMIT 201`,
    [sessionId, user.id, afterId, keyword]);
    const page = await presentKnowledgeMessages(rows.slice(0, 200), user);
    const needle = keyword.toLowerCase();
    const matches = [];
    let cursor = null;
    for (const row of page) {
        cursor = row.id;
        if (row.knowledge_access?.current === false) continue;
        const content = visibleMessageContent(row.content);
        const index = content.toLowerCase().indexOf(needle);
        if (index === -1) continue;
        matches.push({ id: row.id, role: row.role, snippet: content.slice(Math.max(0, index - 45), index + keyword.length + 45) });
        if (matches.length === 30) break;
    }
    return { matches, nextAfterId: rows.at(-1)?.id !== cursor ? cursor : null };
}

module.exports = { searchChatHistory };
