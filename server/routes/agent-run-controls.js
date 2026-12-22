'use strict';

const { asyncHandler } = require('../http');

function registerAgentRunControlRoutes(router, { authMiddleware, automationGuard, logAction,
    cancelAgentRun, approveAgentTool, revokeApprovedAgentTool, resumeAgentRun, listSteps }) {
    router.post('/agents/runs/:id/cancel', authMiddleware, asyncHandler(async (req, res) => {
        const run = await cancelAgentRun(req.params.id, req.user);
        if (!run) return res.status(404).json({ error: '智能体任务不存在或不可取消。' });
        logAction(req, '取消智能体任务', `任务ID: ${run.id}`);
        res.json({ success: true, run });
    }));

    router.post('/agents/runs/:id/approval', authMiddleware, asyncHandler(async (req, res) => {
        if (typeof req.body?.approve !== 'boolean') return res.status(400).json({ error: '请明确选择同意或拒绝。', code: 'AGENT_APPROVAL_DECISION_REQUIRED' });
        const binding = {
            inputHash: req.body.inputHash,
            key: req.body.key,
            requestedAt: req.body.requestedAt,
            ...(req.body?.allowProjectReads === true ? { allowProjectReads: true } : {}),
            rememberForRun: req.body?.rememberForRun === true || req.body?.remember_for_run === true
        };
        const run = await approveAgentTool(req.params.id, req.user, req.body.approve, binding);
        if (!run) return res.status(404).json({ error: '智能体任务不存在。' });
        logAction(req, req.body?.approve === false ? '拒绝智能体工具审批' : '批准智能体工具审批', `任务ID: ${run.id}${binding?.rememberForRun ? ' (本次运行免密放行)' : ''}`);
        res.json({ success: true, run, steps: await listSteps(run.id) });
    }));

    router.post('/agents/runs/:id/approval/revoke', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const run = await revokeApprovedAgentTool(req.params.id, req.user, req.body?.approvalKey || req.body?.approval_key);
        if (!run) return res.status(404).json({ error: '智能体任务不存在。' });
        logAction(req, '撤销尚未执行的智能体工具审批', `任务ID: ${run.id}`);
        res.json({ success: true, run, steps: await listSteps(run.id) });
    }));

    router.post('/agents/runs/:id/review-receipt', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const result = await require('../services/agent-verification-recovery').reviewOperation(req.params.id, req.user, req.body);
        logAction(req, '核对外部操作回执', `任务ID: ${req.params.id}，结论: ${result.conclusion}`);
        res.json({ success: true, ...result });
    }));

    router.post('/agents/runs/:id/reverify', authMiddleware, asyncHandler(async (req, res) => {
        if (typeof req.body?.token !== 'string' || !/^[a-f0-9-]{36}$/.test(req.body.token)) return res.status(400).json({ error: '核验请求无效，请刷新任务。' });
        if (req.body.verifierModelId !== undefined && (!Number.isSafeInteger(req.body.verifierModelId) || req.body.verifierModelId <= 0)) {
            return res.status(400).json({ error: '核验模型标识无效，请重新选择。' });
        }
        const run = await resumeAgentRun(req.params.id, req.user, undefined, req.body.token, req.body.verifierModelId);
        if (!run) return res.status(404).json({ error: '智能体任务不存在。' });
        logAction(req, '重新核验任务结果', `任务ID: ${run.id}`);
        res.status(202).json({ success: true, run: { id: run.id, status: run.status } });
    }));

    router.post('/agents/runs/:id/resume', authMiddleware, asyncHandler(async (req, res) => {
        const run = await resumeAgentRun(req.params.id, req.user, req.body?.workspaceInstruction);
        if (!run) return res.status(404).json({ error: '智能体任务不存在。' });
        logAction(req, '断点续跑智能体任务', `任务ID: ${run.id}，来源任务ID: ${req.params.id}`);
        res.status(202).json({ success: true, run });
    }));
}

module.exports = { registerAgentRunControlRoutes };
