'use strict';

const { createHash } = require('node:crypto');
const database = require('../db/client');
const { presentKnowledgeMessages } = require('./chat-knowledge-history');
const { visibleConversationMessages } = require('./chat-visible-messages');

const selectionLimit = 10000;

function fail(status, message) {
    throw Object.assign(new Error(message), { status });
}

function parseChatSelection(body, { legacyDraft = false } = {}) {
    const { scope, messageIds, revisions, snapshot } = body || {};
    if (scope === 'all') {
        if (messageIds != null || revisions != null || typeof snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot)) {
            fail(400, '请重新核对全部会话后再提交。');
        }
        return { scope, snapshot };
    }
    if (scope != null && scope !== 'rounds' && scope !== 'reply') fail(400, '请选择有效的内容范围。');
    // 旧客户端未提供范围时仍按原有约定保存最近 12 条，不能扩大到全部会话。
    if (legacyDraft && scope == null && (messageIds == null || (Array.isArray(messageIds) && !messageIds.length))) {
        return { scope: 'recent' };
    }
    const input = legacyDraft && scope == null && typeof messageIds === 'string'
        ? messageIds.trim().split(/[,，\s]+/) : messageIds;
    const limit = scope === 'reply' ? 1 : scope === 'rounds' ? selectionLimit : 50;
    if (!Array.isArray(input) || !input.length || input.length > limit || input.some(id =>
        !['number', 'string'].includes(typeof id) || !/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id)))) {
        fail(400, `请在 1 至 ${limit} 条消息内选择内容。`);
    }
    const ids = [...new Set(input.map(Number))];
    if ((scope != null || revisions != null) && (!revisions || typeof revisions !== 'object' || Array.isArray(revisions)
        || ids.some(id => !Number.isSafeInteger(revisions[id]) || revisions[id] < 0))) {
        fail(400, '所选消息的版本信息不完整，请重新选择。');
    }
    return { scope, ids, revisions };
}

function selectionSnapshot(rows) {
    const hash = createHash('sha256');
    for (const row of rows) hash.update(`${row.id}:${row.role}:${row.reply_revision}\n`);
    return hash.digest('hex');
}

async function describeChatSelection(sessionId, user) {
    // 全选只传回数量和版本摘要，既不依赖客户端已翻到的页数，也不提前加载所有正文。
    const rows = await database.query(`SELECT id, role, reply_revision FROM messages
        WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL
          AND COALESCE(is_summary, 0) = 0 AND role IN ('user', 'assistant')
        ORDER BY id LIMIT ?`, [sessionId, user.id, selectionLimit + 1]);
    if (rows.length > selectionLimit) return { limit: selectionLimit, tooLarge: true };
    return {
        limit: selectionLimit, messages: rows.length, rounds: rows.filter(row => row.role === 'user').length,
        snapshot: selectionSnapshot(rows)
    };
}

async function readChatSelection(sessionId, user, selection, db = database) {
    const { scope, snapshot, ids, revisions } = selection;
    const recent = scope === 'recent';
    const rows = await db.query(`SELECT id, reply_revision, role, content, route_metadata, agent_run_id, created_at
        FROM messages WHERE session_id = ? AND user_id = ? AND deleted_at IS NULL
          AND COALESCE(is_summary, 0) = 0 AND role IN ('user','assistant')
          AND (?::bigint[] IS NULL OR id = ANY(?::bigint[]))
        ORDER BY id ${recent ? 'DESC' : 'ASC'} LIMIT ? FOR SHARE`,
    [sessionId, user.id, ids || null, ids || null, recent ? 12 : selectionLimit + 1]);
    if (recent) rows.reverse();
    if (rows.length > selectionLimit) fail(413, '会话过长，请指定轮次分批操作。');
    if (scope === 'all' && selectionSnapshot(rows) !== snapshot) fail(409, '会话内容已变化，请重新打开并核对范围。');
    if (ids && rows.length !== ids.length) fail(409, '部分选中消息已移除，请重新选择。');
    if (scope === 'reply' && rows[0]?.role !== 'assistant') fail(400, '请选择一条助手回复。');
    if (revisions && rows.some(row => Number(row.reply_revision) !== revisions[row.id])) {
        fail(409, '所选回复版本已更新，请重新打开并核对内容。');
    }
    if (!rows.length) fail(400, '当前会话暂无可选内容。');
    const presented = await presentKnowledgeMessages(rows, user);
    if (presented.some(row => row.knowledge_access?.current === false)) {
        fail(403, '所选内容的资料权限已失效，请重新选择。');
    }
    return visibleConversationMessages(presented);
}

module.exports = { parseChatSelection, describeChatSelection, readChatSelection };
