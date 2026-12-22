'use strict';

const { asyncHandler } = require('../http');
const {
    acknowledgeAgentControlMessage,
    listAgentControlMessages,
    sendAgentControlMessage
} = require('../services/agent-control');

function registerAgentRunControlMessageRoutes(router, { authMiddleware, logAction }) {
    router.get('/agents/runs/:id/control-messages', authMiddleware, asyncHandler(async (req, res) => {
        const messages = await listAgentControlMessages(req.params.id, req.user, {
            after: req.query.after || 0,
            limit: req.query.limit,
            status: req.query.status
        });
        if (!messages) return res.status(404).json({ error: '智能体任务不存在。' });
        res.json({ data: messages });
    }));

    router.post('/agents/runs/:id/control-messages', authMiddleware, asyncHandler(async (req, res) => {
        const payload = req.body?.payload ?? req.body?.message ?? {};
        if (payload && typeof payload === 'object' && ['verificationPolicy', 'recovery', 'taskContractPatch', 'knowledgeScope'].some(key => Object.hasOwn(payload, key))) {
            return res.status(400).json({ error: '请通过任务补充入口调整要求，不能直接改写系统核验记录。' });
        }
        const message = await sendAgentControlMessage({
            user: req.user,
            fromRunId: req.body?.fromRunId || req.body?.from_run_id || '',
            toRunId: req.params.id,
            type: req.body?.type || req.body?.messageType || req.body?.message_type,
            payload,
            expiresAt: req.body?.expiresAt || req.body?.expires_at || null,
            idempotencyKey: req.get('Idempotency-Key') || req.body?.idempotencyKey || req.body?.idempotency_key || ''
        });
        logAction(req, '发送 AgentControl 消息', `目标任务ID: ${req.params.id}，消息类型: ${message.message_type}`);
        res.status(202).json({ success: true, data: message });
    }));

    router.post('/agents/runs/:id/control-messages/:messageId/ack', authMiddleware, asyncHandler(async (req, res) => {
        const message = await acknowledgeAgentControlMessage(req.params.messageId, req.user, req.params.id);
        if (!message) return res.status(404).json({ error: '消息不存在、已确认或无权访问。' });
        res.json({ success: true, data: message });
    }));
}

module.exports = { registerAgentRunControlMessageRoutes };
