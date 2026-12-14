'use strict';

const { randomUUID } = require('node:crypto');
const { query, queryOne, execute, transaction } = require('../db/client');
const { presentKnowledgeMessages } = require('./chat-knowledge-history');
const { visibleConversationMessages } = require('./chat-visible-messages');
const { getPrimaryTenantId, isEnterpriseAccessEnabled } = require('./enterprise-access');
const { publishUserEvent } = require('./realtime-events');
const { describeChatSelection, readChatSelection } = require('./chat-content-selection');
const shareIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function sameTenant(left, right) {
    if (!isEnterpriseAccessEnabled()) return true;
    const [owner, recipient] = await Promise.all([getPrimaryTenantId(left), getPrimaryTenantId(right)]);
    return owner != null && owner === recipient;
}

async function createChatShare({ sessionId, user, recipient, selection, onCommit }) {
    const target = await queryOne(`SELECT id FROM users WHERE username = ? AND id <> ? AND deleted_at IS NULL
        AND COALESCE(status, 'active') = 'active'`, [recipient, user.id]);
    if (!target || !await sameTenant(user.id, target.id)) {
        throw Object.assign(new Error('无法向此账号共享，请检查接收者账号。'), { status: 404 });
    }
    const share = await transaction(async trx => {
        const session = await trx.queryOne('SELECT id FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE',
            [sessionId, user.id]);
        if (!session) return null;
        const messages = await readChatSelection(sessionId, user, selection, trx);
        if (messages.reduce((length, row) => length + row.content.length, 0) > 500000) {
            throw Object.assign(new Error('所选轮次正文过长，请分批共享。'), { status: 413 });
        }
        const id = randomUUID();
        // 原会话标题可能由未勾选的第一轮生成，共享标题只取选中正文。
        const title = messages.find(row => row.role === 'user')?.content.replace(/\s+/gu, ' ').slice(0, 80) || '单条回复';
        await trx.execute(`INSERT INTO chat_session_shares (id, session_id, owner_id, recipient_id, title, messages)
            VALUES (?::uuid, ?, ?, ?, ?, ?::jsonb)`, [id, sessionId, user.id, target.id, title, JSON.stringify(messages)]);
        await onCommit?.(trx, id, messages.length, target.id);
        return { id, messageCount: messages.length };
    });
    if (share) publishUserEvent(target.id, 'chat.inbox_changed');
    return share;
}

function listChatShares(userId, sessionId = '', before = null) {
    return query(`SELECT c.id, c.created_at, c.revoked_at, u.username AS other_user,
        jsonb_array_length(c.messages) AS message_count,
        (c.recipient_id = ? AND c.seen_at IS NULL) AS unseen,
        (c.owner_id = ?) AS owned
        FROM chat_session_shares c
        JOIN users u ON u.id = CASE WHEN c.owner_id = ? THEN c.recipient_id ELSE c.owner_id END
        JOIN sessions s ON s.id = c.session_id AND s.user_id = c.owner_id AND s.deleted_at IS NULL
        WHERE ((? = '' AND c.recipient_id = ? AND c.revoked_at IS NULL) OR (c.owner_id = ? AND c.session_id = ?))
            AND (?::uuid IS NULL OR (c.created_at, c.id) < (
                SELECT p.created_at, p.id FROM chat_session_shares p WHERE p.id = ?::uuid AND (p.owner_id = ? OR p.recipient_id = ?)))
        ORDER BY c.created_at DESC, c.id DESC LIMIT 31`,
    [userId, userId, userId, sessionId, userId, userId, sessionId, before, before, userId, userId]);
}

async function hasNewChatShares(userId) {
    const row = await queryOne(`SELECT 1 FROM chat_session_shares c
        JOIN sessions s ON s.id = c.session_id AND s.user_id = c.owner_id AND s.deleted_at IS NULL
        WHERE c.recipient_id = ? AND c.revoked_at IS NULL AND c.seen_at IS NULL LIMIT 1`, [userId]);
    return Boolean(row);
}

async function markChatSharesSeen(userId, ids) {
    // 仅标记本页实际展示的分享，保留并发到达和未翻到的分享提醒。
    const updated = await execute(`UPDATE chat_session_shares SET seen_at = NOW()
        WHERE recipient_id = ? AND id = ANY(?::uuid[]) AND revoked_at IS NULL AND seen_at IS NULL`, [userId, ids]);
    if (updated) publishUserEvent(userId, 'chat.inbox_changed');
}

async function listShareRounds(sessionId, user, beforeId, replyId = null) {
    const session = await require('../repositories/sessions').getSessionIdForUser(sessionId, user.id);
    if (!session) return null;
    if (replyId) {
        const [reply] = await readChatSelection(sessionId, user, { scope: 'reply', ids: [replyId] });
        return { reply: { id: reply.id, revision: Number(reply.reply_revision), preview: reply.content.slice(0, 320) } };
    }
    const summary = beforeId ? undefined : await describeChatSelection(sessionId, user);
    const prompts = await query(`SELECT id, content, round_no, next_id FROM (
        SELECT m.id, m.content, row_number() OVER (ORDER BY m.id) AS round_no, lead(m.id) OVER (ORDER BY m.id) AS next_id
        FROM messages m WHERE m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL AND m.role = 'user' AND COALESCE(m.is_summary, 0) = 0
        ) p WHERE (?::bigint IS NULL OR id < ?) ORDER BY id DESC LIMIT 21`, [sessionId, user.id, beforeId, beforeId]);
    const page = prompts.slice(0, 20);
    if (!page.length) return { rounds: [], nextBefore: null, summary };
    const firstId = page.at(-1).id;
    const lastBound = page[0].next_id;
    // 多页签生成时回答可能乱序落库。优先使用回合归属，只有旧记录才按相邻提问划分。
    const replies = await query(`SELECT m.id, m.reply_revision, m.role, m.route_metadata, m.agent_run_id, t.user_message_id
        FROM messages m LEFT JOIN chat_conversation_turns t ON t.id = m.conversation_turn_id
          AND t.session_id = m.session_id AND t.user_id = m.user_id
        WHERE m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL AND m.role = 'assistant'
          AND COALESCE(m.is_summary, 0) = 0 AND m.id > ?
          AND (t.user_message_id = ANY(?::bigint[]) OR (t.user_message_id IS NULL AND (?::bigint IS NULL OR m.id < ?)))
        ORDER BY m.id`, [sessionId, user.id, firstId, page.map(prompt => prompt.id), lastBound, lastBound]);
    const checked = await presentKnowledgeMessages(replies, user);
    const rounds = page.map(prompt => {
        const following = checked.filter(reply => reply.user_message_id != null
            ? String(reply.user_message_id) === String(prompt.id)
            : Number(reply.id) > Number(prompt.id) && (!prompt.next_id || Number(reply.id) < Number(prompt.next_id)));
        const [{ content }] = visibleConversationMessages([{ role: 'user', content: prompt.content }]);
        return { number: Number(prompt.round_no), preview: content.replace(/\s+/g, ' ').slice(0, 140),
            messageIds: [prompt.id, ...following.map(row => row.id)],
            revisions: { [prompt.id]: 0, ...Object.fromEntries(following.map(row => [row.id, Number(row.reply_revision)])) },
            available: following.every(row => row.knowledge_access?.current !== false) };
    });
    return { rounds, nextBefore: prompts.length > 20 ? firstId : null, summary };
}

async function readChatShare(id, user) {
    const share = await queryOne(`SELECT c.* FROM chat_session_shares c JOIN sessions s ON s.id = c.session_id AND s.user_id = c.owner_id
        JOIN users owner ON owner.id = c.owner_id AND owner.deleted_at IS NULL AND COALESCE(owner.status, 'active') = 'active'
        WHERE c.id = ?::uuid AND (c.owner_id = ? OR c.recipient_id = ?) AND c.revoked_at IS NULL AND s.deleted_at IS NULL`, [id, user.id, user.id]);
    if (!share || !await sameTenant(share.owner_id, share.recipient_id)) return null;
    const source = await query(`SELECT m.id, m.reply_revision FROM messages m
        WHERE m.session_id = ? AND m.user_id = ? AND m.id = ANY(?::bigint[]) AND m.deleted_at IS NULL`,
    [share.session_id, share.owner_id, share.messages.map(row => row.id)]);
    if (source.length !== share.messages.length) return null;
    const versions = new Map(source.map(row => [String(row.id), Number(row.reply_revision)]));
    if (share.messages.some(row => Number(row.reply_revision) > versions.get(String(row.id)))) return null;
    const owner = Number(user.id) === Number(share.owner_id) ? user : await require('../auth').getUserById(share.owner_id);
    if (!owner) return null;
    const checked = await presentKnowledgeMessages(share.messages, user);
    const ownerChecked = owner === user ? checked : await presentKnowledgeMessages(share.messages, owner);
    if ([...checked, ...ownerChecked].some(row => row.knowledge_access?.current === false)) return null;
    return {
        id: share.id, title: share.title, createdAt: share.created_at, owned: owner === user,
        messages: checked.map(row => ({
            id: row.id, revision: row.reply_revision, role: row.role, content: row.content, createdAt: row.created_at,
            citationKeys: [...new Set((row.knowledge_evidence?.sources || []).map(item => item.citationKey).filter(Boolean))]
        }))
    };
}

async function revokeChatShare(id, userId, onCommit) {
    const row = await transaction(async trx => {
        const revoked = await trx.queryOne(`UPDATE chat_session_shares SET revoked_at = NOW()
            WHERE id = ?::uuid AND owner_id = ? AND revoked_at IS NULL RETURNING recipient_id`, [id, userId]);
        if (revoked) await onCommit?.(trx, revoked.recipient_id);
        return revoked;
    });
    if (row) publishUserEvent(row.recipient_id, 'chat.inbox_changed');
    return Boolean(row);
}

module.exports = { shareIdPattern, createChatShare, listChatShares, hasNewChatShares, markChatSharesSeen, listShareRounds, readChatShare, revokeChatShare };
