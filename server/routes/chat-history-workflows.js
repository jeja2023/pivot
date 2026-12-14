'use strict';

const { asyncHandler } = require('../http');
const sessions = require('../repositories/sessions');
const { parseChatSelection } = require('../services/chat-content-selection');
const { readDraft, writeDraft } = require('../services/chat-session-drafts');
const { listReplyCandidates, chooseReplyCandidate, getReplyTarget } = require('../repositories/chat-reply-versions');
const { shareIdPattern, createChatShare, listChatShares, hasNewChatShares, markChatSharesSeen, listShareRounds, readChatShare, revokeChatShare } = require('../services/chat-session-shares');

function registerChatHistoryRoutes(router, { authMiddleware, logAction }) {
    const bind = (method, path, run) => router[method](path, authMiddleware, asyncHandler(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        return run(req, res);
    }));
    bind('get', '/sessions/:id/draft', async (req, res) => {
        const draft = await readDraft(req.params.id, req.user);
        if (!draft) return res.status(404).json({ error: '会话不存在' });
        res.json(draft);
    });
    bind('put', '/sessions/:id/draft', async (req, res) => {
        const { revision, text, attachmentIds = [], scope = {} } = req.body || {};
        if (!Number.isSafeInteger(revision) || revision < 0 || revision >= 2147483647 || typeof text !== 'string'
            || text.length > 120000 || !Array.isArray(attachmentIds) || attachmentIds.length > 40
            || !scope || typeof scope !== 'object' || Array.isArray(scope)) {
            return res.status(400).json({ error: '草稿内容或同步版本无效。' });
        }
        const updated = await writeDraft(req.params.id, req.user, { revision, text, attachmentIds, scope });
        if (updated) return res.json(updated);
        const draft = await readDraft(req.params.id, req.user);
        if (!draft) return res.status(404).json({ error: '会话不存在' });
        res.status(409).json({ error: '另一设备已更新草稿，请选择保留哪一份。', draft });
    });

    bind('get', '/sessions/:id/branches', async (req, res) => {
        const data = await sessions.listSessionBranches(req.params.id, req.user, req.query.after);
        if (!data) return res.status(404).json({ error: '会话不存在' });
        res.json(data);
    });

    bind('get', '/sessions/:id/messages/:messageId/candidates', async (req, res) => {
        const { id: sessionId, messageId } = req.params;
        const id = Number(messageId);
        if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: '消息编号无效。' });
        const input = { sessionId, userId: req.user.id, messageId: id };
        if (!await getReplyTarget(input)) return res.status(404).json({ error: '回复不存在或无法查看。' });
        res.json({ candidates: await listReplyCandidates(input, req.user) });
    });
    bind('post', '/sessions/:id/messages/:messageId/candidates/:candidateId/select', async (req, res) => {
        const { id: sessionId, candidateId } = req.params;
        const messageId = Number(req.params.messageId);
        if (!Number.isSafeInteger(messageId) || messageId < 1 || !/^ct_[a-f0-9-]{36}$/i.test(candidateId)) {
            return res.status(400).json({ error: '候选或消息编号无效。' });
        }
        const result = await chooseReplyCandidate({ sessionId, user: req.user, messageId, candidateId });
        if (!result) return res.status(404).json({ error: '候选已移除或无法查看。' });
        logAction?.(req, '采用对话候选回复', `消息 ${messageId}，候选 ${candidateId}`);
        res.json({ success: true, messageId });
    });

    bind('get', '/sessions/:id/share-rounds', async (req, res) => {
        const before = req.query.before == null ? null : Number(req.query.before);
        if (before != null && (!Number.isSafeInteger(before) || before < 1)) return res.status(400).json({ error: '轮次游标无效。' });
        const replyId = req.query.replyId == null ? null : Number(req.query.replyId);
        if (replyId != null && (before != null || !Number.isSafeInteger(replyId) || replyId < 1)) {
            return res.status(400).json({ error: '回复编号无效，请重新选择。' });
        }
        const page = await listShareRounds(req.params.id, req.user, before, replyId);
        if (!page) return res.status(404).json({ error: '会话不存在' });
        res.json(page);
    });
    bind('post', '/sessions/:id/shares', async (req, res) => {
        const recipient = typeof req.body?.recipient === 'string' ? req.body.recipient.trim() : '';
        if (!recipient || recipient.length > 100) return res.status(400).json({ error: '请填写接收者登录账号。' });
        const selection = parseChatSelection(req.body);
        const share = await createChatShare({ sessionId: req.params.id, user: req.user, recipient, selection,
            onCommit: (trx, id, count, recipientId) => logAction?.inTransaction?.(trx, req, '共享会话轮次',
                `会话 ${req.params.id}，接收者编号 ${recipientId}，消息 ${count} 条`, { objectType: 'chat-shares', objectId: id, operationId: id })
        });
        if (!share) return res.status(404).json({ error: '会话不存在' });
        if (!logAction?.inTransaction) logAction?.(req, '共享会话轮次', `快照 ${share.id}，消息 ${share.messageCount} 条`);
        res.status(201).json(share);
    });
    bind('get', '/chat-shares', async (req, res) => {
        const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
        const before = req.query.before ?? null;
        if (sessionId.length > 128 || (before && !shareIdPattern.test(before))) return res.status(400).json({ error: '共享列表参数无效。' });
        const items = await listChatShares(req.user.id, sessionId, before);
        res.json({ items: items.slice(0, 30), nextBefore: items.length > 30 ? items[29].id : null });
    });
    bind('get', '/chat-shares/inbox', async (req, res) => {
        res.json({ hasNew: await hasNewChatShares(req.user.id) });
    });
    bind('put', '/chat-shares/inbox', async (req, res) => {
        const ids = req.body?.ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > 30
            || ids.some(id => typeof id !== 'string' || !shareIdPattern.test(id))) {
            return res.status(400).json({ error: '分享记录无效，请重新打开收到的分享。' });
        }
        await markChatSharesSeen(req.user.id, ids);
        res.json({ success: true });
    });
    bind('get', '/chat-shares/:shareId', async (req, res) => {
        const id = req.params.shareId;
        const share = shareIdPattern.test(id) ? await readChatShare(id, req.user) : null;
        if (!share) return res.status(404).json({ error: '共享已撤销、来源已失效或当前账号无法查看。' });
        logAction?.(req, '查看共享会话', '已生成共享预览', { objectType: 'chat-shares', objectId: id });
        res.json(share);
    });
    bind('delete', '/chat-shares/:shareId', async (req, res) => {
        const id = req.params.shareId;
        const onCommit = (trx, recipientId) => logAction?.inTransaction?.(trx, req, '撤销会话共享',
            `接收者编号 ${recipientId}`, { operationId: id });
        if (!shareIdPattern.test(id) || !await revokeChatShare(id, req.user.id, onCommit)) return res.status(404).json({ error: '共享不存在或当前账号无法撤销。' });
        if (!logAction?.inTransaction) logAction?.(req, '撤销会话共享', `快照 ${id}`);
        res.json({ success: true });
    });
}

module.exports = { registerChatHistoryRoutes };
