const test = require('node:test');
const assert = require('node:assert/strict');
const { formatMcpTools } = require('../server/services/mcp-client');
const { normalizeCatalogTools } = require('../server/services/tool-catalog-releases');
const { createToolPolicyEngine } = require('../server/services/tool-policy-engine');
const { OFFLINE_ENDPOINT } = require('../server/services/mcp-tool-risk');

test('同一目录构建只读取一次每个服务的发布版本和治理快照', async () => {
    const rows = [
        { server_id: 1, server_name: 'A', server_base_url: 'https://a.example', name: 'one', input_schema: '{}' },
        { server_id: 1, server_name: 'A', server_base_url: 'https://a.example', name: 'two', input_schema: '{}' },
        { server_id: 2, server_name: 'B', server_base_url: 'https://b.example', name: 'three', input_schema: '{}' }
    ];
    const calls = { governance: 0, releases: [], items: [] };
    const deps = {
        getGovernance: async entries => { calls.governance += 1; assert.equal(entries.length, 3); return entries.map(() => ({ enabled: true, riskLevel: 'medium' })); },
        activeRelease: async serverId => { calls.releases.push(serverId); return { id: serverId * 10, release_version: 'v1' }; },
        releaseItems: async releaseId => { calls.items.push(releaseId); return releaseId === 10
            ? [{ id: 11, toolName: 'one', description: '发布契约', inputSchema: { type: 'object' }, definitionDigest: 'digest-one' }]
            : []; }
    };
    const tools = await formatMcpTools(rows, { id: 7 }, deps);
    assert.equal(calls.governance, 1);
    assert.deepEqual(calls.releases.sort(), [1, 2]);
    assert.deepEqual(calls.items.sort(), [10, 20]);
    assert.equal(tools[0].description, '发布契约');
    assert.equal(tools[0].definitionDigest, 'digest-one');
    assert.equal(tools[1].name, 'two');
    await formatMcpTools(rows, { id: 7 }, deps);
    assert.equal(calls.governance, 2);
    assert.equal(calls.releases.length, 4);
});

test('全局离线绘图按实际执行风险展示，普通用户可用，强制审批、同名服务和契约变化均保留限制', async () => {
    const diagram = { name: 'render_diagram', description: '将 Mermaid、PlantUML 或 Graphviz 文本转换成受控矢量图产物。',
        inputSchema: { type: 'object', properties: { source: { type: 'string' }, diagram_type: { type: 'string', default: 'mermaid' } }, required: ['source'] },
        outputSchema: { type: 'object', additionalProperties: true } };
    for (const [row, config, policy, expected, requiresApproval] of [
        [{}, {}, {}, 'medium', false],
        [{}, {}, { approvalRequired: true }, 'medium', true],
        [{}, {}, { riskLevel: 'high' }, 'high', true],
        [{ user_id: 7 }, {}, {}, 'high', true],
        [{ server_base_url: OFFLINE_ENDPOINT + '/other' }, {}, {}, 'high', true],
        [{}, { risk: 'high' }, {}, 'high', true],
        [{}, { risk: 'critical' }, {}, 'critical', true],
        [{}, { approvalRequired: true }, {}, 'high', true],
        [{}, { sideEffect: true }, {}, 'high', true],
        [{}, { inputSchema: { ...diagram.inputSchema, additionalProperties: true } }, {}, 'high', true],
        [{}, { name: 'run_ast_audit' }, {}, 'high', true]
    ]) {
        const user = { id: 7, role: 'user' };
        const [item] = normalizeCatalogTools([{ ...diagram, ...config }], { serverId: 12 });
        const governance = { enabled: true, riskLevel: 'medium', ...policy };
        const snapshot = { getGovernance: async () => [governance], activeRelease: async () => ({ id: 123, status: 'active' }),
            releaseItems: async () => [item] };
        const tools = await formatMcpTools([{ user_id: null, server_id: 12, server_name: '绘图', server_base_url: OFFLINE_ENDPOINT,
            name: item.toolName, ...row }], user, snapshot);
        const [tool] = tools;
        assert.equal(tool.riskLevel, expected);
        assert.equal(tool.approvalRequired, requiresApproval);
        assert.equal(Boolean(tool.approvalReason), requiresApproval);
        assert.equal(item.riskLevel, config.risk || 'high');
        const engine = createToolPolicyEngine({ ...snapshot, getCapabilityToolGovernance: async () => governance,
            listCachedMcpTools: async () => tools, formatToolList: async () => [], recordToolInvocationEvent: async () => null });
        const request = { actor: user, toolName: tool.fullName, input: { source: 'mindmap\n  root((项目))' },
            run: { approval_policy: 'safe_mcp_auto' }, source: 'chat' };
        if (requiresApproval) await assert.rejects(engine.evaluateToolInvocation(request), { code: 'AGENT_APPROVAL_REQUIRED' });
        else {
            assert.equal((await engine.evaluateToolInvocation(request)).decision, 'allow');
            await assert.rejects(engine.evaluateToolInvocation({ ...request, run: { approval_policy: 'approve_all_mcp' } }),
                { code: 'AGENT_APPROVAL_REQUIRED' });
            await assert.rejects(engine.evaluateToolInvocation({ ...request, input: { source: 'a', url: 'x' } }), { code: 'TOOL_INPUT_INVALID' });
        }
    }
});
