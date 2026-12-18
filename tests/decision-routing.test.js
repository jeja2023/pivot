'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { getDecisionPreference, saveDecisionPreference } = require('../server/services/decision-preferences');
const { resolveRoutingDecision } = require('../server/services/decision-routing');
const { recommendPublishedWorkflow } = require('../server/services/decision-workflow-recommender');

const routingInput = {
    scenario: 'chat.rag',
    tenantId: 7,
    userId: 3,
    sessionId: 'isolated-session',
    taskState: { hash: 'routing-hash', currentQuestion: '由调用方保留的原始提问' },
    candidates: [{ id: 'retrieve' }, { id: 'skip' }],
    fallbackActionId: 'retrieve',
    actionScores: { retrieve: 0.98, skip: 0.02 },
    env: { PIVOT_DECISION_PROVIDER_MODE: 'active', PIVOT_DECISION_PREFERENCES_ENABLED: 'true' }
};

test('规则路由默认不进入旧决策器，保留账号范围内的显式偏好且不产生决策记录', async () => {
    const recorded = [];
    const result = await resolveRoutingDecision(routingInput, {
        getDecisionPreference: async scope => {
            assert.deepEqual(scope, { userId: 3, tenantId: 7, scenario: 'chat.rag' });
            return { id: 'pref-skip', actionId: 'skip' };
        },
        recordDecision: decision => recorded.push(decision)
    });
    assert.equal(result.selectedActionId, 'skip');
    assert.equal(result.policy.mode, 'rules');
    assert.equal(result.policy.preferenceId, 'pref-skip');
    assert.equal(result.policy.reasonCode, 'explicit_preference');
    assert.deepEqual(recorded, []);
    assert.doesNotMatch(JSON.stringify(result), /由调用方保留的原始提问/);
});

test('规则路由保留候选与审批边界，并在偏好不可用时继续使用当前默认动作', async () => {
    const protectedCandidates = [{ id: 'retrieve' }, { id: 'skip', allowed: false }, { id: 'clarify', requiresApproval: true }, { id: 'candidate_only' }];
    for (const actionId of ['skip', 'clarify']) {
        const result = await resolveRoutingDecision({ ...routingInput, candidates: protectedCandidates }, {
            getDecisionPreference: async () => ({ actionId })
        });
        assert.equal(result.selectedActionId, 'retrieve');
        assert.equal(result.policy.applied, false);
    }
    let extraWrites = 0;
    const result = await resolveRoutingDecision({
        ...routingInput, env: { ...routingInput.env, PIVOT_DECISION_PREFERENCE_TIMEOUT_MS: '25' }
    }, {
        getDecisionPreference: () => new Promise(() => {}),
        recordDecision: () => { extraWrites += 1; }
    });
    assert.equal(result.selectedActionId, 'retrieve');
    assert.equal(result.decisionId, undefined);
    assert.equal(extraWrites, 0);
    let preferenceReads = 0;
    const disabled = await resolveRoutingDecision({ ...routingInput, env: { PIVOT_DECISION_PROVIDER_MODE: 'disabled' } }, {
        getDecisionPreference: () => { preferenceReads += 1; return { actionId: 'skip' }; },
    });
    assert.equal(disabled.selectedActionId, 'retrieve');
    assert.equal(preferenceReads, 0);
});

test('工作流推荐只建议高匹配的可访问已发布工作流，保持用户确认', async () => {
    const user = { id: 3, tenant_id: 7 };
    const workflow = { id: 1, name: '订单日报汇总', is_published: true };
    const draft = { id: 2, name: '订单日报汇总', is_published: false };
    const deps = {
        listAgentWorkflows: async account => {
            assert.equal(account, user);
            return [workflow, draft];
        },
        resolveBusinessDecision: input => resolveRoutingDecision(input, { getDecisionPreference: async () => null })
    };
    const input = { user, prompt: '汇总订单日报', env: {} };
    const result = await recommendPublishedWorkflow(input, deps);
    assert.deepEqual(result.selectedWorkflow, { id: 1, name: workflow.name });
    assert.equal(result.executionActionId, 'direct_answer');
    assert.equal(result.requiresUserConfirmation, true);
    assert.deepEqual(result.candidates.map(item => item.workflowId), [1]);
    const ambiguous = await recommendPublishedWorkflow({ ...input, maxCandidates: 1 }, {
        ...deps, listAgentWorkflows: async () => [workflow, { ...workflow, id: 4 }]
    });
    assert.equal(ambiguous.selectedWorkflow, null);
    const preferred = await recommendPublishedWorkflow({ ...input, prompt: '请整理差旅资料' }, {
        ...deps,
        resolveBusinessDecision: request => resolveRoutingDecision(request, {
            getDecisionPreference: async () => ({ actionId: 'workflow:1' })
        })
    });
    assert.equal(preferred.recommendationActionId, 'workflow:1');
    assert.equal(preferred.executionActionId, 'direct_answer');
    assert.equal(preferred.requiresUserConfirmation, true);
});

test('用户级偏好优先于租户级偏好，且保存后可立即替换', async () => {
    const calls = [];
    const preference = await getDecisionPreference({ userId: 8, tenantId: 2, scenario: 'chat.rag' }, {
        queryOne: async (_sql, params) => {
            calls.push(params);
            return { id: 'pref-user', scope: 'user', action_id: 'skip', scenario: 'chat.rag', updated_at: '2026-01-01' };
        }
    });
    assert.equal(preference.actionId, 'skip');
    assert.deepEqual(calls[0], ['chat.rag', 'user:8', 'tenant:2']);
    const writes = [];
    const saved = await saveDecisionPreference({ scope: 'user', userId: 8, scenario: 'chat.rag', actionId: 'retrieve', actorId: 8 }, {
        execute: async (_sql, params) => writes.push(params)
    });
    assert.equal(saved.actionId, 'retrieve');
    assert.equal(writes[0][2], 'user:8');
});
