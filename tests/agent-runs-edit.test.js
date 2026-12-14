const test = require('node:test');
const assert = require('node:assert/strict');
const { sql } = require('../server/db/statements');
const {
    updateAgentRunTitleAndGoal,
    getRunForUser
} = require('../server/repositories/agent-runs');
const {
    updateAgentRunTitleAndGoalForUser
} = require('../server/services/agent-runs');

test('已完成任务保留原目标和验收结果，标题独立修改，新目标只用于下次整项重跑', async () => {
    const runId = 'test-run-edit-001';
    const userId = 9991;
    sql('DELETE FROM agent_runs WHERE id = ?').run(runId);
    sql('DELETE FROM users WHERE id = ?').run(userId);
    sql(`
        INSERT INTO users (id, username, password_hash, role)
        VALUES (?, 'test_edit_user', 'hash', 'user')
    `).run(userId);
    sql(`
        INSERT INTO agent_runs (id, user_id, title, goal, status, final_answer, metadata, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'completed', '原目标的答案', '{"taskVerification":{"outcomeStatus":"verified"}}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(runId, userId, '初始标题', '初始目标描述');

    const updated = await updateAgentRunTitleAndGoal(runId, userId, {
        title: '新标题名称',
        goal: '详细更新后的任务目标与分析需求'
    });

    assert.ok(updated);
    assert.equal(updated.id, runId);
    assert.equal(updated.title, '新标题名称');
    assert.equal(updated.goal, '初始目标描述');
    assert.equal(updated.next_run_goal, '详细更新后的任务目标与分析需求');

    const saved = await getRunForUser(runId, userId);
    assert.equal(saved.title, '新标题名称');
    assert.equal(saved.goal, '初始目标描述');
    assert.equal(saved.next_run_goal, updated.next_run_goal);
    assert.equal(saved.final_answer, '原目标的答案');
    assert.equal(saved.metadata.taskVerification.outcomeStatus, 'verified');

    const wrongUserResult = await updateAgentRunTitleAndGoal(runId, 8888, { title: '非法黑客修改' });
    assert.equal(wrongUserResult, null);

    const userObj = { id: userId };
    const serviceUpdated = await updateAgentRunTitleAndGoalForUser(runId, userObj, {
        title: '二次修改标题'
    });
    assert.equal(serviceUpdated.title, '二次修改标题');
    assert.equal(serviceUpdated.next_run_goal, updated.next_run_goal);
    await assert.rejects(updateAgentRunTitleAndGoal(runId, userId, { goal: '过时编辑', expectedNextRunGoal: null }),
        { code: 'AGENT_RUN_EDIT_CONFLICT' });
    await assert.rejects(updateAgentRunTitleAndGoal(runId, userId, { goal: '长'.repeat(2001) }), { code: 'AGENT_GOAL_TOO_LONG' });
    const reset = await updateAgentRunTitleAndGoal(runId, userId, { goal: saved.goal, expectedNextRunGoal: saved.next_run_goal });
    assert.equal(reset.next_run_goal, null);
    for (const status of ['planning', 'verifying', 'needs_input', 'awaiting_commit']) {
        sql('UPDATE agent_runs SET status = ? WHERE id = ?').run(status, runId);
        await assert.rejects(updateAgentRunTitleAndGoal(runId, userId, { goal: '改为计算九乘七' }),
            { status: 409, code: 'AGENT_RUN_GOAL_LOCKED' });
        const renamed = await updateAgentRunTitleAndGoal(runId, userId, { title: '修改名称' });
        assert.equal(renamed.goal, saved.goal);
        assert.equal(renamed.next_run_goal, null);
        assert.deepEqual(renamed.metadata, saved.metadata);
    }

    sql('DELETE FROM agent_runs WHERE id = ?').run(runId);
    sql('DELETE FROM users WHERE id = ?').run(userId);
});
