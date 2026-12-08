const assert = require('node:assert/strict');
const test = require('node:test');
const {
    flushPendingDecisionObservability,
    getDecisionOperationalMetrics,
    listUserDecisionFeedback,
    listUserDecisionFeedbackStatuses,
    recordDecision,
    recordDecisionOutcome,
    recordUserDecisionFeedback,
    reviewUserDecisionFeedback
} = require('../server/services/decision-observability');
const { getDecisionPreference, saveDecisionPreference } = require('../server/services/decision-preferences');

test('决策与结果异步持久化，不保存请求原文', async () => {
    const decision = recordDecision({
        decisionId: 'decision_observe_test',
        context: {
            decisionId: 'decision_observe_test', scenario: 'chat.rag',
            taskState: { hash: 'h1', currentQuestion: '不应持久化的提问原文' },
            candidates: [{ id: 'retrieve', description: '检索' }, { id: 'skip', description: '跳过' }]
        },
        userId: 7,
        sessionId: 's1',
        providerOutputs: [{ providerId: 'baseline', scores: { retrieve: 0.8, skip: 0.2 } }],
        policy: { selectedActionId: 'retrieve', confidence: 0.8, mode: 'shadow' },
        selectedActionId: 'retrieve'
    });
    const outcome = recordDecisionOutcome({ decisionId: decision.decisionId, eventType: 'verification', source: 'admin', status: 'success', selectedActionId: 'retrieve', verifiedActionId: 'retrieve' });
    const calls = [];
    const flushed = await flushPendingDecisionObservability({ execute: async (sql, params) => calls.push({ sql, params }) });
    assert.deepEqual(flushed, { decisions: 1, outcomes: 1 });
    assert.equal(JSON.stringify(calls).includes('不应持久化的提问原文'), false);
    assert.equal(calls[0].params[0], 'decision_observe_test');
    assert.equal(calls[1].params[1], 'decision_observe_test');
    assert.equal(outcome.isVerified, true);
});

test('人工核验只接受当时允许的动作，才能登记核验结果', async () => {
    const { recordVerifiedDecisionOutcome } = require('../server/services/decision-observability');
    const verified = await recordVerifiedDecisionOutcome({
        decisionId: 'decision_verified',
        verifiedActionId: 'skip',
        selectedActionId: 'retrieve',
        status: 'success',
        source: 'admin'
    }, {
        persist: false,
        queryOne: async () => ({ candidate_actions: [{ id: 'retrieve', allowed: true }, { id: 'skip', allowed: true }] })
    });
    assert.equal(verified.isVerified, true);
    assert.equal(verified.verifiedActionId, 'skip');
    const rejected = await recordVerifiedDecisionOutcome({ decisionId: 'decision_verified', verifiedActionId: 'unknown' }, {
        persist: false,
        queryOne: async () => ({ candidate_actions: [{ id: 'retrieve', allowed: true }] })
    });
    assert.equal(rejected, null);
});

test('用户修正必须与其所属会话和当时允许的动作相匹配，采用数据库中的原路由，且不会直接标记为已核验', async () => {
    const feedback = await recordUserDecisionFeedback({
        decisionId: 'decision-user-feedback', userId: 8, sessionId: 'session-1', correctedActionId: 'skip', selectedActionId: 'forged-action', reason: 'intent_mismatch', status: 'partial'
    }, {
        persist: false,
        queryOne: async () => ({ user_id: 8, session_id: 'session-1', selected_action_id: 'retrieve', candidate_actions: [{ id: 'retrieve', allowed: true }, { id: 'skip', allowed: true }] })
    });
    assert.equal(feedback.eventType, 'feedback');
    assert.equal(feedback.source, 'user');
    assert.equal(feedback.isVerified, false);
    assert.equal(feedback.selectedActionId, 'retrieve');
    assert.equal(feedback.metadata.feedbackReason, 'intent_mismatch');
    const unchanged = await recordUserDecisionFeedback({ decisionId: 'decision-user-feedback', userId: 8, sessionId: 'session-1', correctedActionId: 'retrieve' }, {
        persist: false,
        queryOne: async () => ({ user_id: 8, session_id: 'session-1', selected_action_id: 'retrieve', candidate_actions: [{ id: 'retrieve', allowed: true }, { id: 'skip', allowed: true }] })
    });
    assert.equal(unchanged, null);
    const rejected = await recordUserDecisionFeedback({ decisionId: 'decision-user-feedback', userId: 9, sessionId: 'session-1', correctedActionId: 'skip' }, {
        persist: false,
        queryOne: async () => ({ user_id: 8, session_id: 'session-1', selected_action_id: 'retrieve', candidate_actions: [{ id: 'skip', allowed: true }] })
    });
    assert.equal(rejected, null);
});

test('待核验的用户路由建议按决策幂等写入，并保留受限的原因和说明', async () => {
    const calls = [];
    const feedback = await recordUserDecisionFeedback({
        decisionId: 'decision-pending-feedback', userId: 8, sessionId: 'session-1', correctedActionId: 'skip',
        selectedActionId: 'forged-action', reason: 'tool_not_suitable', note: '工具会给出不稳定结果'
    }, {
        queryOne: async (sql, params) => {
            calls.push({ sql, params });
            if (sql.includes('FROM decision_records')) {
                return { user_id: 8, session_id: 'session-1', selected_action_id: 'retrieve', candidate_actions: [{ id: 'retrieve', allowed: true }, { id: 'skip', allowed: true }] };
            }
            return { id: 'feedback-1', review_status: 'pending' };
        }
    });
    assert.equal(feedback.id, 'feedback-1');
    assert.equal(feedback.reviewStatus, 'pending');
    assert.equal(calls.length, 2);
    assert.match(calls[1].sql, /ON CONFLICT \(decision_id\)/);
    assert.equal(calls[1].params[5], 'retrieve');
    assert.match(calls[1].params[9], /tool_not_suitable/);
    assert.deepEqual(JSON.parse(calls[1].params[11]), { feedbackReason: 'tool_not_suitable', note: '工具会给出不稳定结果' });
});

test('管理员采纳待核验路由建议时单独登记已核验结果', async () => {
    const writes = [];
    const review = await reviewUserDecisionFeedback({ feedbackId: 'feedback-accept', reviewerId: 3, reviewStatus: 'accepted' }, {
        transaction: async fn => await fn({
            queryOne: async sql => sql.includes('FOR UPDATE')
                ? { feedback_id: 'feedback-accept', decision_id: 'decision-accept', corrected_action_id: 'skip', selected_action_id: 'retrieve', candidate_actions: [{ id: 'retrieve', allowed: true }, { id: 'skip', allowed: true }] }
                : { id: 'feedback-accept', decision_id: 'decision-accept', review_status: 'accepted', reviewed_at: '2026-10-12T01:00:00Z' },
            execute: async (sql, params) => { writes.push({ sql, params }); return 1; }
        })
    });
    assert.equal(review.reviewStatus, 'accepted');
    assert.equal(review.verification.isVerified, true);
    assert.equal(review.verification.selectedActionId, 'retrieve');
    assert.equal(writes.length, 1);

    const rejectedWrites = [];
    const rejected = await reviewUserDecisionFeedback({ feedbackId: 'feedback-reject', reviewerId: 3, reviewStatus: 'rejected' }, {
        transaction: async fn => await fn({
            queryOne: async sql => sql.includes('FOR UPDATE')
                ? { feedback_id: 'feedback-reject', decision_id: 'decision-reject', corrected_action_id: 'skip', selected_action_id: 'retrieve', candidate_actions: [{ id: 'retrieve', allowed: true }, { id: 'skip', allowed: true }] }
                : { id: 'feedback-reject', decision_id: 'decision-reject', review_status: 'rejected', reviewed_at: '2026-10-12T01:00:00Z' },
            execute: async (sql, params) => { rejectedWrites.push({ sql, params }); return 1; }
        })
    });
    assert.equal(rejected.reviewStatus, 'rejected');
    assert.equal(rejected.verification, null);
    assert.equal(rejectedWrites.length, 0);
});

test('路由反馈核验队列默认限制为待核验且限制查询规模', async () => {
    let captured = null;
    const rows = await listUserDecisionFeedback({}, {
        query: async (sql, params) => {
            captured = { sql, params };
            return [];
        }
    });
    assert.deepEqual(rows, []);
    assert.match(captured.sql, /review_status = \?/);
    assert.deepEqual(captured.params, ['pending', 50]);
});

test('用户仅能读取自己当前会话的路由建议核验状态', async () => {
    let captured = null;
    const rows = await listUserDecisionFeedbackStatuses({ userId: 8, sessionId: 'session-1' }, {
        query: async (sql, params) => {
            captured = { sql, params };
            return [{ decision_id: 'decision-1', review_status: 'accepted' }];
        }
    });
    assert.deepEqual(rows, [{ decision_id: 'decision-1', review_status: 'accepted' }]);
    assert.match(captured.sql, /d\.user_id = \? AND d\.session_id = \?/);
    assert.deepEqual(captured.params, [8, 'session-1']);
    assert.deepEqual(await listUserDecisionFeedbackStatuses({ userId: 0, sessionId: '' }, { query: async () => { throw new Error('不应查询'); } }), []);
});

test('决策运行指标聚合提供按提供器的延迟和错误率，不读取请求原文', async () => {
    const calls = [];
    const metrics = await getDecisionOperationalMetrics({ minutes: 30 }, {
        query: async (sql, params) => {
            calls.push({ sql, params });
            return [];
        }
    });
    assert.equal(metrics.minutes, 30);
    assert.equal(calls.length, 3);
    assert.equal(calls.every(call => call.params[0] === 30), true);
    assert.equal(JSON.stringify(calls).includes('用户原文'), false);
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
