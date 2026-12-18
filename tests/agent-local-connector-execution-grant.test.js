'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { consumeConnectorExecutionGrant, requiresConnectorExecutionGrant } = require('../server/services/agent-local-connector');

test('可变本机工作区任务在创建连接器任务前必须消费绑定授权，只读任务不需要授权', async () => {
    assert.equal(requiresConnectorExecutionGrant('workspace.patch'), true);
    assert.equal(requiresConnectorExecutionGrant('workspace.test'), true);
    assert.equal(requiresConnectorExecutionGrant('workspace.read'), false);
    const consumed = [];
    const summary = await consumeConnectorExecutionGrant('workspace.patch', { changes: [{ path: 'a.js', content: 'x' }] }, { id: 7 }, {
        executionGrant: 'signed-token', executionGrantExpected: { runId: 'run-1', tool: 'mcp.0.workspace.patch', workspaceScopeId: 'run:run-1' }
    }, {
        verifyExecutionGrant(token, expected) {
            assert.equal(token, 'signed-token');
            assert.equal(expected.userId, 7);
            assert.equal(expected.tool, 'mcp.0.workspace.patch');
            assert.deepEqual(expected.input, { changes: [{ path: 'a.js', content: 'x' }] });
            return { payload: { grantId: 'g-1' }, summary: { grantId: 'g-1', tool: 'mcp.0.workspace.patch' } };
        },
        async consumeExecutionGrant(value) { consumed.push(value); }
    });
    assert.deepEqual(summary, { grantId: 'g-1', tool: 'mcp.0.workspace.patch' });
    assert.equal(consumed.length, 1);
    await assert.rejects(
        () => consumeConnectorExecutionGrant('workspace.patch', {}, { id: 7 }),
        error => error.code === 'AGENT_EXECUTION_GRANT_REQUIRED'
    );
    assert.equal(await consumeConnectorExecutionGrant('workspace.read', {}, { id: 7 }), null);
});

test('工作区执行计划仅为已登记的本机写操作签发授权，并绑定实际工具和输入', async () => {
    const { buildToolExecutionPlan } = require('../server/services/agent-tool-execution-plan');
    const { issueToolExecutionGrant, verifyExecutionGrant } = require('../server/services/agent-execution-grant');
    const { localWorkspaceToolDefinitions } = require('../server/services/local-workspace-connector-tools');
    const secret = require('node:crypto').randomBytes(32).toString('hex');
    const run = { id: 'workspace-test', tool_policy: 'all' };
    const user = { id: 7 };
    const context = { approvalGranted: true, allowApproval: true };
    for (const { name } of localWorkspaceToolDefinitions()) {
        const tool = { name: 'mcp.0.' + name, source: 'mcp', localWorkspaceConnector: true };
        const input = { worktreeName: 'fixture' };
        const executionPlan = await buildToolExecutionPlan({ run, user, tool, input, context });
        const issued = issueToolExecutionGrant({ run, user, tool, input, context, executionPlan }, { secret });
        const needsGrant = !/^workspace\.(inspect|read|search|symbols|definition|references|analyze|git_conflicts|git_status|git_diff)$/.test(name);
        assert.equal(Boolean(issued), needsGrant, name);
        if (!issued) continue;
        const options = { executionGrant: issued.token, executionGrantExpected: { runId: run.id, workspaceScopeId: 'run:workspace-test' } };
        const deps = { verifyExecutionGrant: (token, expected) => verifyExecutionGrant(token, expected, { secret }), consumeExecutionGrant: async () => {} };
        const summary = await consumeConnectorExecutionGrant(name, input, user, options, deps);
        assert.equal(summary.tool, tool.name);
        await assert.rejects(() => consumeConnectorExecutionGrant(name, {}, user, options, deps), { code: 'AGENT_EXECUTION_GRANT_BINDING_MISMATCH' });
        if (name === 'workspace.patch') await assert.rejects(() => consumeConnectorExecutionGrant('workspace.git_commit', input, user, options, deps),
            { code: 'AGENT_EXECUTION_GRANT_BINDING_MISMATCH' });
    }
    const remote = await buildToolExecutionPlan({ run, user, tool: { name: 'mcp.42.workspace.patch' }, context });
    assert.equal(remote.sandbox.required, false);
});
