'use strict';

/**
 * server/repositories/session-knowledge-metadata.js
 * 会话消息知识来源元数据纯数据访问层（零 services/ 依赖，避免与 chat-knowledge-history 形成双向环）。
 */
const { query } = require('../db/client');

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

function listMessageKnowledgeMetadataBatch(sessionIds, userId) {
    const ids = Array.isArray(sessionIds) ? [...new Set(sessionIds.map(id => String(id || '').trim()).filter(Boolean))] : [];
    if (!ids.length) return Promise.resolve([]);
    return query(
        `SELECT session_id,id,role,is_summary,route_metadata,agent_run_id FROM messages WHERE session_id = ANY(?::text[]) AND user_id = ? AND deleted_at IS NULL AND ${knowledgeMessageCandidate} ORDER BY session_id, id`,
        [ids, userId]
    );
}

module.exports = {
    knowledgeMessageCandidate,
    listMessageKnowledgeMetadata,
    listMessageKnowledgeMetadataBatch
};
