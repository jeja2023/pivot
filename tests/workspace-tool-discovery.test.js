'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareProgressiveToolDiscovery } = require('../server/services/agent-runtime/progressive-tool-discovery');
const { assertDescribed } = require('../server/services/agent-tool-progressive-discovery');
const { toolRef } = require('../server/services/tool-discovery');
const { failureStage } = require('../server/services/tool-chain-status');
const { executeReadOnlyDiscoveredBatch } = require('../server/services/agent-tools-discovery');

function metaTools() {
    return ['tools.search', 'tools.describe', 'tools.execute', 'tools.batch_read'].map(name => ({
        name,
        source: 'builtin',
        title: name,
        description: name,
        input_schema: { type: 'object', properties: {} }
    }));
}

function sampleWorkspaceCatalog() {
    return [
        ...metaTools(),
        {
            name: 'mcp.0.workspace.inspect',
            source: 'mcp',
            localWorkspaceConnector: true,
            title: '查看代码工作区',
            description: '查看状态',
            input_schema: { type: 'object', properties: {} }
        },
        {
            name: 'mcp.0.workspace.read',
            source: 'mcp',
            localWorkspaceConnector: true,
            title: '读取代码文件',
            description: '读取文件',
            input_schema: { type: 'object', properties: {} }
        },
        {
            name: 'mcp.0.workspace.git_push',
            source: 'mcp',
            localWorkspaceConnector: true,
            title: '推送 Git 分支',
            description: '推送',
            input_schema: { type: 'object', properties: {} }
        },
        {
            name: 'mcp.1.custom.other',
            source: 'mcp',
            localWorkspaceConnector: false,
            title: '其他外部工具',
            description: '外部',
            input_schema: { type: 'object', properties: {} }
        }
    ];
}

test('默认任务仍仅暴露渐进式发现元工具', () => {
    const result = prepareProgressiveToolDiscovery(sampleWorkspaceCatalog());
    assert.deepEqual(
        result.plannerToolList.map(tool => tool.name).sort(),
        ['tools.batch_read', 'tools.describe', 'tools.execute', 'tools.search']
    );
});

test('显式绑定代码项目时直连核心工作区工具并保留高风险工具隔离，且预填发现状态', () => {
    const user = { id: 1, role: 'user' };
    const catalog = sampleWorkspaceCatalog();
    const result = prepareProgressiveToolDiscovery(catalog, {
        directWorkspaceTools: true,
        user,
        toolPolicy: 'all',
        toolAllowlist: null
    });
    const names = result.plannerToolList.map(tool => tool.name);
    assert.ok(names.includes('mcp.0.workspace.inspect'));
    assert.ok(names.includes('mcp.0.workspace.read'));
    assert.ok(result.plannerToolNames.has('mcp.0.workspace.inspect'));
    assert.ok(!names.includes('mcp.0.workspace.git_push'), '高风险推送工具仍须经发现与审批确认');
    assert.ok(!names.includes('mcp.1.custom.other'), '非工作区 MCP 工具不应直接暴露');
    assert.doesNotThrow(() => assertDescribed(result.toolDiscoveryState, toolRef(catalog[4])));
});

test('批量读取拒绝需审批工具时返回明确中文引导及可读失败阶段说明', async () => {
    const stage = failureStage({ code: 'TOOL_BATCH_READ_FORBIDDEN' });
    assert.equal(stage.stage, 'authorization');
    assert.match(stage.message, /单独确认授权/);

    const ref = { toolName: 'mcp.0.workspace.inspect' };
    const state = {
        searched: new Set(['mcp.0.workspace.inspect||']),
        described: new Set(['mcp.0.workspace.inspect||']),
        searchExpiry: new Map(),
        descriptionExpiry: new Map(),
        candidatesByName: new Map(),
        now: () => Date.now()
    };
    await assert.rejects(
        () => executeReadOnlyDiscoveredBatch(
            { id: 1 },
            [{ toolRef: ref, input: {} }],
            { toolDiscoveryState: state, run: { tool_policy: 'all' } },
            {
                toolDiscovery: {
                    formatToolList: async () => [],
                    describeToolForUser: async () => ({
                        name: 'mcp.0.workspace.inspect',
                        idempotent: true,
                        sideEffect: false,
                        concurrency: 'read',
                        requiresApproval: true
                    })
                }
            }
        ),
        error => error.code === 'TOOL_BATCH_READ_FORBIDDEN' && /tools\.execute/.test(error.message)
    );
});
