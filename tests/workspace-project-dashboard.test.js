'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { presentRun } = require('../server/services/workspace-project-dashboard');

test('项目总览只返回任务状态、测试退出码和独立审查摘要', () => {
    const result = presentRun({
        id: 'run-1', title: '修复订单', status: 'completed', session_id: 'session-1', session_title: '订单项目',
        created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:01:00Z', completed_at: '2026-12-20T00:01:00Z',
        verification_status: 'verified', verification_report: JSON.stringify({ workspaceChecks: [{
            worktreeName: 'repair', passed: true, gaps: [], checks: [{ request: { command: 'node_test', args: ['test.js'] }, passed: true, exitCode: 0, durationMs: 10, sourceDigest: 'a'.repeat(64) }],
            review: { passed: true, summary: '通过独立审查', gaps: [] }
        }] })
    });
    assert.equal(result.tests[0].command, 'node_test');
    assert.equal(result.tests[0].exitCode, 0);
    assert.equal(result.reviews[0].passed, true);
    assert.doesNotMatch(JSON.stringify(result), /repair.*path|sourceCode/);
});

test('项目总览不展示其他设备或项目的回执，预算扣除已消耗及预留', () => {
    const tree = { device: 'desktop', projectId: 'one', worktreeName: 'fix', passed: true,
        review: { passed: true, summary: '仅原设备可用' }, checks: [{ request: { command: 'node_test' }, exitCode: 0 }] };
    const row = { id: 'r', tokens_consumed: 100, total_tokens: 80, tokens_reserved: 10, token_budget: 1000,
        verification_report: { workspaceChecks: [tree] } };
    for (const target of [{ deviceId: 'else', projectId: 'one' }, { deviceId: 'desktop', projectId: 'two' }]) {
        const view = presentRun(row, target);
        assert.equal(view.worktrees.length + view.tests.length + view.reviews.length, 0);
        assert.equal(view.tokenBudget - view.tokensUsed - view.reserved, 890);
    }
});

test('失联、操作回执未知和应用停用时等待核对，已取消任务不重排', async () => {
    const { createAgentRunErrorHandler } = require('../server/services/agent-runtime/run-error-handler');
    const updates = [], steps = [];
    let status = 'executing';
    const { handle } = createAgentRunErrorHandler({
        logger: { error() {} }, getRunStatus: async () => status, getRunMetadata: () => ({ workspaceTarget: { projectId: 'id' } }),
        getBeijingTimestamp: () => 'now', updateRun: async (_id, patch) => updates.push(patch), listSteps: async () => [],
        insertStep: async (_id, _index, value) => steps.push(value), TERMINAL_STATUSES: new Set(['cancelled'])
    });
    for (const code of ['LOCAL_CONNECTOR_DEVICE_OFFLINE', 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN', 'APP_DISABLED']) {
        await handle({ code, message: '请核对工作树' }, { runId: 'x', runForSummary: {} });
        assert.equal(updates.at(-1).status, 'needs_input');
        assert.equal(steps.at(-1).output.reasonCode, code);
    }
    status = 'cancelled';
    await handle({ code: 'APP_DISABLED' }, { runId: 'x', runForSummary: {} });
    assert.equal(updates.length, 3);
});
