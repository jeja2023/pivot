'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeDecisionContext } = require('../server/services/decision-provider');
const crypto = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const { recordAgentRunOutcome } = require('../server/services/agent-feedback');

test('路由上下文重复归一化后保留必要字段与脱敏约束', async () => {
    const context = { scenario: 'knowledge', taskState: { hash: 'same-task', evidenceNeeds: ['knowledge_base'],
        toolIntent: { requestedCapabilities: ['knowledge.search'] }, constraints: ['只读'], entities: ['制度'], secret: '禁止保存' },
    candidates: [{ id: 'retrieve', allowed: true }, { id: 'skip', allowed: true }] };
    const safe = sanitizeDecisionContext(context);
    assert.deepEqual(sanitizeDecisionContext(safe), safe);
    assert.equal(safe.requestState.taskHash, 'same-task');
    assert.equal(safe.requestState.constraintCount, 1);
    assert.deepEqual(safe.requestState.requestedCapabilities, ['knowledge.search']);
    assert.equal(JSON.stringify(safe).includes('禁止保存'), false);
});

test('旧任务重复上报运行结果时保留原核验报告，无需历史决策表', async () => {
    const user = await queryOne('SELECT id FROM users ORDER BY id LIMIT 1');
    const id = `audit-outcome-${crypto.randomUUID()}`;
    await execute("INSERT INTO agent_runs(id,user_id,title,goal,status,metadata) VALUES (?,?,'学习路由','生成报告','error',?::jsonb)",
        [id, user.id, JSON.stringify({ automaticExecution: { decisionId: id, intentDecisionId: `${id}-intent` }, taskVerification: { outcomeStatus: 'needs_input' } })]);
    try {
        await recordAgentRunOutcome(id, 'error'); await recordAgentRunOutcome(id, 'error');
        const row = await queryOne('SELECT metadata FROM agent_runs WHERE id=?', [id]);
        assert.equal(row.metadata.taskVerification.outcomeStatus, 'needs_input');
    } finally {
        await execute('DELETE FROM agent_runs WHERE id=?', [id]);
    }
});
