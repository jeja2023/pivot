'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeDecisionContext } = require('../server/services/decision-provider');
const { recordDecision } = require('../server/services/decision-observability');
const crypto = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const { flushPendingDecisionObservability } = require('../server/services/decision-observability');
const { recordAgentRunOutcome } = require('../server/services/agent-feedback');

test('路由审计重复归一化后保留必要字段与脱敏约束', async () => {
    const context = { scenario: 'knowledge', taskState: { hash: 'same-task', evidenceNeeds: ['knowledge_base'],
        toolIntent: { requestedCapabilities: ['knowledge.search'] }, constraints: ['只读'], entities: ['制度'], secret: '禁止保存' },
    candidates: [{ id: 'retrieve', allowed: true }, { id: 'skip', allowed: true }] };
    const safe = sanitizeDecisionContext(context);
    assert.deepEqual(sanitizeDecisionContext(safe), safe);
    const saved = recordDecision({ decisionId: 'feature-roundtrip', context: safe }, { persist: false });
    assert.equal(saved.requestState.taskHash, 'same-task');
    assert.equal(saved.requestState.constraintCount, 1);
    assert.deepEqual(saved.requestState.requestedCapabilities, ['knowledge.search']);
    assert.equal(JSON.stringify(saved).includes('禁止保存'), false);
});

test('旧任务关联的决策可写回失败结果，且重试投递不重复', async () => {
    const user = await queryOne('SELECT id FROM users ORDER BY id LIMIT 1');
    const id = `audit-outcome-${crypto.randomUUID()}`;
    const artifactId = `artifact-${id}`;
    recordDecision({ decisionId: id, userId: user.id, context: { scenario: 'chat.execution', candidates: [{ id: 'agent_run', allowed: true }] },
        policy: { policyArtifactId: artifactId, applied: true }, selectedActionId: 'agent_run' });
    recordDecision({ decisionId: `${id}-shadow`, userId: user.id, context: { scenario: 'chat.execution' },
        policy: { policyArtifactId: artifactId, applied: false } });
    recordDecision({ decisionId: `${id}-intent`, userId: user.id, context: { scenario: 'chat.execution' }, selectedActionId: 'agent_run' });
    await execute("INSERT INTO agent_runs(id,user_id,title,goal,status,metadata) VALUES (?,?,'学习路由','生成报告','error',?::jsonb)",
        [id, user.id, JSON.stringify({ automaticExecution: { decisionId: id, intentDecisionId: `${id}-intent` }, taskVerification: { outcomeStatus: 'needs_input' } })]);
    try {
        await recordAgentRunOutcome(id, 'error'); await recordAgentRunOutcome(id, 'error');
        await flushPendingDecisionObservability();
        assert.equal((await queryOne('SELECT status FROM decision_outcomes WHERE decision_id=?', [id])).status, 'failure');
        assert.equal(Number((await queryOne('SELECT COUNT(*) AS count FROM decision_outcomes WHERE decision_id=?', [`${id}-shadow`])).count), 0);
        assert.equal(Number((await queryOne('SELECT COUNT(*) AS count FROM decision_outcomes WHERE decision_id=?', [id])).count), 1);
        assert.equal(Number((await queryOne('SELECT COUNT(*) AS count FROM decision_outcomes WHERE decision_id=?', [`${id}-intent`])).count), 1);
    } finally {
        await execute('DELETE FROM decision_outcomes WHERE decision_id IN (?,?)', [id, `${id}-intent`]);
        await execute('DELETE FROM decision_records WHERE decision_id IN (?,?,?)', [id, `${id}-shadow`, `${id}-intent`]);
        await execute('DELETE FROM agent_runs WHERE id=?', [id]);
    }
});
