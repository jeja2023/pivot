'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { consumeConnectorExecutionGrant, requiresConnectorExecutionGrant } = require('../server/services/agent-local-connector');

test('受控本机交互写操作在创建连接器任务前必须消费绑定授权，只读操作不需要授权', async () => {
    assert.equal(requiresConnectorExecutionGrant('browser.click'), true);
    assert.equal(requiresConnectorExecutionGrant('browser.fill'), true);
    assert.equal(requiresConnectorExecutionGrant('browser.tabs'), false);
    assert.equal(requiresConnectorExecutionGrant('browser.wait'), false);
    const input = { deviceId: 'dev-1', browserId: 'edge', url: 'https://oa.example.internal', sessionId: 'a'.repeat(32), tabId: 'b'.repeat(32), target: { selector: '#save' } };
    const consumed = [];
    const summary = await consumeConnectorExecutionGrant('browser.click', input, { id: 7 }, {
        workspaceRunId: 'run-1',
        executionGrant: 'signed-token',
        executionGrantExpected: { runId: 'run-1', tool: 'mcp.0.browser.click', workspaceScopeId: 'run:run-1' }
    }, {
        verifyExecutionGrant(token, expected) {
            assert.equal(token, 'signed-token');
            assert.equal(expected.userId, 7);
            assert.equal(expected.runId, 'run-1');
            assert.equal(expected.tool, 'mcp.0.browser.click');
            assert.deepEqual(expected.input, input);
            return { payload: { grantId: 'g-1' }, summary: { grantId: 'g-1', tool: 'mcp.0.browser.click' } };
        },
        async consumeExecutionGrant(value) { consumed.push(value); }
    });
    assert.deepEqual(summary, { grantId: 'g-1', tool: 'mcp.0.browser.click' });
    assert.equal(consumed.length, 1);
    await assert.rejects(
        () => consumeConnectorExecutionGrant('browser.click', input, { id: 7 }, { workspaceRunId: 'run-1' }),
        error => error.code === 'AGENT_EXECUTION_GRANT_REQUIRED'
    );
    assert.equal(await consumeConnectorExecutionGrant('browser.tabs', {}, { id: 7 }), null);
});

test('本机浏览器执行计划绑定实际工具、会话输入和运行 ID', async () => {
    const { buildToolExecutionPlan } = require('../server/services/agent-tool-execution-plan');
    const { issueToolExecutionGrant, verifyExecutionGrant } = require('../server/services/agent-execution-grant');
    const secret = require('node:crypto').randomBytes(32).toString('hex');
    const run = { id: 'browser-test', tool_policy: 'all' };
    const user = { id: 7 };
    const context = { approvalGranted: true, allowApproval: true };
    const tool = { name: 'mcp.0.browser.click', source: 'mcp', localBrowserConnector: true };
    const input = { deviceId: 'dev-1', browserId: 'edge', url: 'https://oa.example.internal', sessionId: 'a'.repeat(32), tabId: 'b'.repeat(32), target: { selector: '#save' } };
    const executionPlan = await buildToolExecutionPlan({ run, user, tool, input, context });
    const issued = issueToolExecutionGrant({ run, user, tool, input, context, executionPlan }, { secret });
    assert.ok(issued);
    const options = { workspaceRunId: run.id, executionGrant: issued.token, executionGrantExpected: { runId: run.id, workspaceScopeId: 'run:browser-test' } };
    const deps = { verifyExecutionGrant: (token, expected) => verifyExecutionGrant(token, expected, { secret }), consumeExecutionGrant: async () => {} };
    const summary = await consumeConnectorExecutionGrant('browser.click', input, user, options, deps);
    assert.equal(summary.tool, tool.name);
    await assert.rejects(() => consumeConnectorExecutionGrant('browser.click', { ...input, target: { selector: '#delete' } }, user, options, deps),
        { code: 'AGENT_EXECUTION_GRANT_BINDING_MISMATCH' });
    await assert.rejects(() => consumeConnectorExecutionGrant('browser.fill', input, user, options, deps),
        { code: 'AGENT_EXECUTION_GRANT_BINDING_MISMATCH' });
    const readTool = { name: 'mcp.0.browser.tabs', source: 'mcp', localBrowserConnector: true };
    const readPlan = await buildToolExecutionPlan({ run, user, tool: readTool, input: { deviceId: 'dev-1' }, context });
    assert.equal(Boolean(issueToolExecutionGrant({ run, user, tool: readTool, input: { deviceId: 'dev-1' }, context, executionPlan: readPlan }, { secret })), false);
});
