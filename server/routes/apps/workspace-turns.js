'use strict';

const { asyncHandler } = require('../../http');
const { submitWorkspaceTurn } = require('../../services/workspace-turns');

function registerWorkspaceTurns(router, { authMiddleware, automationGuard, logAction, createAgentRun }) {
    const grants = require('../../repositories/workspace-authorizations');
    const { isSuperAdmin } = require('../../permissions');
    const base = '/apps/code-workspace/authorizations';
    router.get(base, authMiddleware, asyncHandler(async (req, res) => {
        const page = String(req.query.page || '1');
        if (!/^[1-9]\d{0,3}$/.test(page)) return res.status(400).json({ error: '页码无效。' });
        const policy = await grants.policy();
        const trial = policy.enabled && require('../../services/workspace-auto-authorization').eligible(req.user.id);
        const rows = await grants.history(req.user, (Number(page) - 1) * 20);
        res.set('Cache-Control', 'private, no-store').json({ canManage: isSuperAdmin(req.user), enabled: policy.enabled, trial,
            items: rows.slice(0, 20), hasMore: rows.length > 20 });
    }));
    router.put(base, authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '仅系统管理员可调整站点授权。' });
        if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: '请明确选择启用或停用。' });
        const policy = await grants.setEnabled(req.user, req.body.enabled);
        logAction(req, policy.enabled ? '恢复代码开发授权试用' : '紧急停用代码开发限时授权', '授权批次 ' + policy.epoch);
        res.json({ success: true, ...policy });
    }));
    router.delete(base + '/:id', authMiddleware, asyncHandler(async (req, res) => {
        if (!/^[a-f0-9]{32}$/.test(req.params.id) || !await grants.revoke(req.user, req.params.id)) {
            return res.status(404).json({ error: '授权不可用或已失效，请刷新列表。' });
        }
        logAction(req, '撤销代码开发限时授权', '授权编号 ' + req.params.id);
        res.json({ success: true });
    }));
    router.post('/apps/code-workspace/turns/:runId/receipt', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const result = await require('../../services/workspace-receipts').restoreReceipt(req.user, req.params.runId, req.body);
        logAction(req, '找回本机代码操作回执', '原运行 ' + req.params.runId);
        res.json(result);
    }));
    router.get('/apps/code-workspace/turns/:runId/images/:id', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const image = await require('../../services/workspace-attachments').preview(req.user, req.params.runId, req.params.id);
        res.set('Cache-Control', 'private, no-store').type('png').send(image);
    }));
    router.post('/apps/code-workspace/turns', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const data = await submitWorkspaceTurn(req.user, req.body, { createAgentRun });
        logAction(req, '代码开发对话', '处理方式 ' + data.kind + '，运行 ' + data.runId, {
            code: 'workspace.turn', module: 'development', feature: '代码开发', objectType: 'agent_runs', objectId: data.runId
        });
        res.status(data.replay ? 200 : 201).json({ success: true, data });
    }));
}

module.exports = { registerWorkspaceTurns };
