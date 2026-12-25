'use strict';

const { asyncHandler } = require('../../http');
const { getAgentVoiceSession, listAgentVoiceSessions, recordAgentVoiceEvent, startAgentVoiceSession } = require('../../services/agent-voice-sessions');
const { controlVoiceSessionAgentRun } = require('./voice-task-control');
const { getTurnStatus, listResumableTurns, requestTurnStop } = require('../../repositories/chat-conversation-turns');
const { decisionHistoryRetired } = require('../decision-observability-routes');
const { updateLastAssistantStats } = require('../../services/chat-messages');
const { getChatAutoRouteConfig, getChatExecutionPolicy } = require('../../services/chat-route-config');

function registerChatAuxiliaryRoutes(router, {
    authMiddleware,
    logAction,
    readChatExecutionPolicy = () => getChatExecutionPolicy()
}) {
    require('./voice-recognition').registerVoiceRecognitionRoutes(router, { authMiddleware });

    router.post('/chat/turns/:requestId/tool-approval', authMiddleware, asyncHandler(async (req, res) => {
        const { sessionId, key, approve } = req.body || {};
        if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 || typeof approve !== 'boolean'
            || typeof key !== 'string' || !/^cta_[a-f0-9-]{36}$/.test(key) || !/^[A-Za-z0-9_-]{8,128}$/.test(req.params.requestId)) {
            return res.status(400).json({ error: '审批参数无效，请核对当前对话。' });
        }
        const row = await require('../../repositories/chat-tool-approvals').decide(req.user.id, sessionId, req.params.requestId, key, approve);
        if (!row) return res.status(409).json({ error: '该审批已处理或已失效，请查看当前回复。' });
        logAction(req, approve ? '允许本次工具调用' : '拒绝本次工具调用', `对话回合 ${row.id}，审批 ${key}`,
            { objectType: 'sessions', objectId: sessionId });
        res.json({ success: true });
    }));

    router.get('/chat/turns', authMiddleware, asyncHandler(async (req, res) => {
        const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
        if (!sessionId || sessionId.length > 128) return res.status(400).json({ error: '会话标识无效。' });
        res.setHeader('Cache-Control', 'private, no-store');
        res.json({ turns: await listResumableTurns(sessionId, req.user.id) });
    }));

    router.post('/chat/turns/:requestId/stop', authMiddleware, asyncHandler(async (req, res) => {
        const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
        if (!sessionId || sessionId.length > 128 || !/^[A-Za-z0-9_-]{8,128}$/.test(req.params.requestId)) {
            return res.status(400).json({ error: '请求标识无效。' });
        }
        res.json({ success: Boolean(await requestTurnStop(sessionId, req.user.id, req.params.requestId)) });
    }));

    router.get('/chat/turns/:requestId', authMiddleware, asyncHandler(async (req, res) => {
        const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
        if (!sessionId || sessionId.length > 128 || !/^[A-Za-z0-9_-]{8,128}$/.test(req.params.requestId)) {
            return res.status(400).json({ error: '请求标识无效。' });
        }
        res.setHeader('Cache-Control', 'private, no-store');
        const turn = await getTurnStatus(sessionId, req.user.id, req.params.requestId);
        res.json({ turn: turn || null });
    }));

    router.get('/chat/capabilities', authMiddleware, asyncHandler(async (_req, res) => {
        const autoRoute = getChatAutoRouteConfig();
        const { agentExecutionEnabled, autoExecutionEnabled, chatGenericAgentEnabled } = readChatExecutionPolicy(autoRoute);
        let applications = { presentations: true, mindmaps: true, 'official-writing': true, ocr: true, 'pdf-tools': true, 'code-workspace': true };
        try {
            const apps = await require('../../services/app-availability').getAppAvailability();
            const map = Object.fromEntries(apps.map(app => [app.id, app.enabled !== false]));
            applications = {
                presentations: map.presentations !== false,
                mindmaps: map.mindmaps !== false,
                'official-writing': map['official-writing'] !== false,
                ocr: map.ocr !== false,
                'pdf-tools': map['pdf-tools'] !== false,
                'code-workspace': map['code-workspace'] !== false
            };
        } catch (_) { /* 数据库尚未就绪时保持默认可见，由执行时强校验兜底 */ }
        res.json({
            success: true,
            defaultMode: 'normal',
            modes: chatGenericAgentEnabled ? ['normal', 'agent'] : ['normal'],
            agentExecutionEnabled,
            chatGenericAgentEnabled,
            applications,
            autoRoute: {
                enabled: autoRoute.enabled,
                rag: autoRoute.autoRagEnabled,
                toolDiscovery: autoRoute.autoToolDiscoveryEnabled,
                execution: autoExecutionEnabled,
                shadow: autoRoute.shadowMode
            }
        });
    }));

    router.post('/chat/stats', authMiddleware, asyncHandler(async (req, res) => {
        const { sessionId, messageId, costTime, tps } = req.body || {};
        const safeCostTime = Number(costTime);
        const safeTps = Number(tps);
        if (!sessionId || !Number.isFinite(safeCostTime) || safeCostTime < 0 || safeCostTime > 86400
            || !Number.isFinite(safeTps) || safeTps < 0 || safeTps > 100000) {
            return res.status(400).json({ error: '统计参数无效' });
        }
        const numericMessageId = Number(messageId || 0);
        if (Number.isSafeInteger(numericMessageId) && numericMessageId > 0) {
            const owned = await require('../../repositories/sessions').updateOwnedMessageStats?.(numericMessageId, req.user?.id, safeCostTime, safeTps);
            if (owned) return res.json({ success: true });
        }
        await updateLastAssistantStats({ sessionId, userId: req.user?.id, costTime: safeCostTime, tps: safeTps });
        res.json({ success: true });
    }));
    router.get('/chat/execution-metrics', authMiddleware, decisionHistoryRetired);
    router.get('/chat/voice-sessions', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ success: true, sessions: await listAgentVoiceSessions(req.user, { limit: req.query.limit }) });
    }));
    router.post('/chat/voice-sessions', authMiddleware, asyncHandler(async (req, res) => {
        const voiceSession = await startAgentVoiceSession(req.user, req.body || {});
        logAction(req, '启动实时语音会话', `语音会话: ${voiceSession.id}，传输: ${voiceSession.transport}`);
        res.status(201).json({ success: true, voiceSession });
    }));
    router.get('/chat/voice-sessions/:id', authMiddleware, asyncHandler(async (req, res) => {
        const voiceSession = await getAgentVoiceSession(req.user, req.params.id);
        if (!voiceSession) return res.status(404).json({ error: '语音会话不存在或无权访问。' });
        res.json({ success: true, voiceSession });
    }));
    router.post('/chat/voice-sessions/:id/events', authMiddleware, asyncHandler(async (req, res) => {
        const voiceSession = await recordAgentVoiceEvent(req.user, req.params.id, req.body || {});
        res.json({ success: true, voiceSession });
    }));
    router.post('/chat/voice-sessions/:id/task-control', authMiddleware, asyncHandler(async (req, res) => {
        const result = await controlVoiceSessionAgentRun(req.user, req.params.id, req.body?.action);
        logAction(req, '语音控制智能体任务', `语音会话: ${req.params.id}，动作: ${result.action}，来源任务: ${result.sourceRunId}`);
        res.status(result.action === 'resume' ? 202 : 200).json({ success: true, ...result });
    }));
}

module.exports = { registerChatAuxiliaryRoutes };
