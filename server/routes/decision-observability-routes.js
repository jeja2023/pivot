'use strict';

const { asyncHandler } = require('../http');

function decisionHistoryRetired(_req, res) {
    return res.status(410).json({ code: 'DECISION_HISTORY_RETIRED', error: '历史决策记录与复核已停用，请刷新页面。' });
}

function registerDecisionObservabilityRoutes(router, dependencies = {}) {
    const {
        authMiddleware, adminMiddleware, logAction,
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

    for (const path of ['decision-metrics', 'decision-failures', 'decision-feedback']) {
        router.get('/observability/' + path, authMiddleware, adminMiddleware, decisionHistoryRetired);
    }
    for (const path of ['decision-feedback/:id/review', 'decision-outcomes']) {
        router.post('/observability/' + path, authMiddleware, adminMiddleware, decisionHistoryRetired);
    }
}

module.exports = { registerDecisionObservabilityRoutes, decisionHistoryRetired };
