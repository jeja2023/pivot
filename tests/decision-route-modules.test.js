const assert = require('node:assert/strict');
const test = require('node:test');
const { registerDecisionObservabilityRoutes } = require('../server/routes/decision-observability-routes');
const { registerAgentRoutingRoutes } = require('../server/routes/agent-routing-routes');
const { persistFinalChatResponse } = require('../server/services/chat-response-persistence');

function createRouterRecorder() {
    const routes = [];
    return {
        routes,
        get(path, ...handlers) { routes.push({ method: 'get', path, handlers }); },
        post(path, ...handlers) { routes.push({ method: 'post', path, handlers }); },
        put(path, ...handlers) { routes.push({ method: 'put', path, handlers }); }
    };
}

test('历史决策和学习接口鉴权后返回 410，偏好接口保留', () => {
    const router = createRouterRecorder();
    const noop = async () => ({});
    registerDecisionObservabilityRoutes(router, {
        authMiddleware: (_req, _res, next) => next(), adminMiddleware: (_req, _res, next) => next(), logAction() {},
        listDecisionPreferences: noop, saveDecisionPreference: noop
    });
    const endpoints = new Set(router.routes.map(route => route.method + ' ' + route.path));
    assert.equal(endpoints.has('post /observability/decision-evaluation-sets/import'), true);
    assert.equal(endpoints.has('post /observability/decision-evaluation-sets/:version/cases/:caseId/review'), true);
    assert.equal(endpoints.has('get /observability/decision-maintenance'), true);
    assert.equal(endpoints.has('get /observability/decision-failures'), true);
    const diagnosticRoute = router.routes.find(route => route.path === '/observability/decision-failures');
    assert.equal(diagnosticRoute.handlers.length, 3);
    assert.equal(endpoints.has('get /observability/decision-feedback'), true);
    assert.equal(endpoints.has('post /observability/decision-feedback/:id/review'), true);
    assert.equal(endpoints.has('post /observability/decision-models/:id/activate'), true);
    assert.equal(endpoints.has('post /observability/decision-models/:id/rollback'), true);
    assert.ok(endpoints.has('get /observability/decision-preferences'));
    assert.ok(endpoints.has('put /observability/decision-preferences'));
    assert.ok(endpoints.has('get /observability/decision-metrics'));
    assert.ok(endpoints.has('post /observability/decision-outcomes'));
    for (const route of router.routes.filter(route => !route.path.endsWith('decision-preferences'))) {
        assert.equal(route.handlers.length, 3);
        const response = { statusCode: 0, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
        route.handlers[2]({}, response);
        assert.equal(response.statusCode, 410, route.path);
        assert.equal(response.body.code, /decision-(?:feedback|failures|metrics|outcomes)/.test(route.path) ? 'DECISION_HISTORY_RETIRED' : 'DECISION_LEARNING_RETIRED');
    }
});

test('Agent 路由模块保留受控工具目录与工作流推荐端点', () => {
    const router = createRouterRecorder();
    registerAgentRoutingRoutes(router, {
        authMiddleware: (_req, _res, next) => next(), automationGuard: (_req, _res, next) => next(), logAction() {}
    });
    assert.deepEqual(router.routes.map(route => route.method + ' ' + route.path), [
        'get /agents/tools',
        'post /agents/workflow-recommendations'
    ]);
});

test('最终回复持久化保留模型用量与路由摘要并跳过旧决策标识', async () => {
    let persistedOptions = null;
    const routePlan = {
        mode: 'auto', shadow: false, rag: { action: 'retrieve' }, tools: { action: 'skip' },
        nextStep: { action: 'direct_answer' }, decisions: {}, timing: { routeDurationMs: 3, embeddingDurationMs: 1 }
    };
    const result = await persistFinalChatResponse({
        persistAssistantResponse: async options => { persistedOptions = options; return { assistantMessageId: 55, assistantMessageResult: { lastInsertRowid: 55 } }; },
        sessionId: 'session-1', userId: 7, userMessageId: 8, user: { id: 7 }, modelCfg: { id: 3 },
        visibleContent: 'answer', assistantContent: 'answer', assistantTokens: 9, costTime: 12, tokensPerSec: 1.5,
        routePlan, providerUsage: { prompt_tokens: 7 }
    });
    assert.equal(result.assistantMessageId, 55);
    assert.equal('decisions' in persistedOptions.routeMetadata, false);
    assert.equal(routePlan.providerUsage.prompt_tokens, 7);
    assert.equal(persistedOptions.routeMetadata.rag.action, 'retrieve');
});

