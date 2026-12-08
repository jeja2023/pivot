'use strict';

const { asyncHandler } = require('../http');

function registerDecisionObservabilityRoutes(router, dependencies = {}) {
    const {
        authMiddleware, adminMiddleware, logAction,
        getDecisionOperationalMetrics, recordVerifiedDecisionOutcome, listUserDecisionFeedback, reviewUserDecisionFeedback,
        listDecisionPreferences, saveDecisionPreference
    } = dependencies;

    const retired = (_req, res) => res.status(410).json({
        code: 'DECISION_LEARNING_RETIRED',
        error: '决策学习管理已退役。历史冻结评测和制品信息由管理员从归档查询。'
    });
    for (const path of ['decision-readiness', 'decision-maintenance', 'decision-learning', 'decision-models', 'decision-evaluation-sets/:version/cases']) {
        router.get('/observability/' + path, authMiddleware, adminMiddleware, retired);
    }
    for (const path of ['decision-evaluation-sets/import', 'decision-evaluation-sets/:version/cases/:caseId/review',
        'decision-policy-artifacts', 'decision-models/:id/activate', 'decision-models/:id/rollback']) {
        router.post('/observability/' + path, authMiddleware, adminMiddleware, retired);
    }

    router.get('/observability/decision-preferences', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const scope = String(req.query?.scope || 'tenant').toLowerCase() === 'user' ? 'user' : 'tenant';
        res.json({ data: await listDecisionPreferences({ scope, userId: req.query?.userId, tenantId: req.query?.tenantId }) });
    }));

    router.put('/observability/decision-preferences', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const scope = String(req.body?.scope || 'tenant').toLowerCase() === 'user' ? 'user' : 'tenant';
        const preference = await saveDecisionPreference({
            scope, userId: req.body?.userId, tenantId: req.body?.tenantId, scenario: req.body?.scenario,
            actionId: req.body?.actionId, enabled: req.body?.enabled !== false, actorId: req.user.id
        });
        logAction(req, '更新组织路由偏好', '范围: ' + preference.scope + '，场景: ' + preference.scenario + '，动作: ' + preference.actionId);
        res.json({ success: true, preference });
    }));

    router.get('/observability/decision-metrics', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        res.json(await getDecisionOperationalMetrics({ minutes: req.query?.minutes }));
    }));
    router.get('/observability/decision-failures', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        res.json(await require('../services/decision-failure-details').getDecisionFailureDetails({ kind: req.query?.kind, limit: req.query?.limit, offset: req.query?.offset }));
    }));

    router.get('/observability/decision-feedback', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listUserDecisionFeedback({
            reviewStatus: req.query?.reviewStatus,
            limit: req.query?.limit
        }) });
    }));

    router.post('/observability/decision-feedback/:id/review', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const review = await reviewUserDecisionFeedback({
            feedbackId: req.params.id,
            reviewStatus: req.body?.reviewStatus,
            reviewNote: req.body?.reviewNote,
            reviewerId: req.user.id
        });
        if (!review) return res.status(409).json({ error: '反馈不存在、已核验，或建议动作已不再可用。' });
        logAction(req, '核验用户路由反馈', `反馈ID: ${review.feedbackId}，结论: ${review.reviewStatus}`);
        res.json({ success: true, review });
    }));

    router.post('/observability/decision-outcomes', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const outcome = await recordVerifiedDecisionOutcome({ decisionId: req.body?.decisionId, verifiedActionId: req.body?.verifiedActionId, selectedActionId: req.body?.selectedActionId, status: req.body?.status, source: 'admin' });
        if (!outcome) return res.status(400).json({ error: '决策不存在，或核验动作不在该决策当时允许的候选中。' });
        logAction(req, '核验业务决策结果', '决策ID: ' + outcome.decisionId + '，核验动作: ' + outcome.verifiedActionId);
        res.status(202).json({ success: true, outcome });
    }));

}

module.exports = { registerDecisionObservabilityRoutes };
