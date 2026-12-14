'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    ToolCatalogValidationError,
    compareCatalogReleases,
    normalizeCatalogTools
} = require('../server/services/tool-catalog-releases');
const { createToolPolicyEngine } = require('../server/services/tool-policy-engine');
const { resolveCatalogReference } = require('../server/services/tool-policy-engine');
const { publicConnectionAccount } = require('../server/services/connection-accounts');
const { newTaskId } = require('../server/services/tool-tasks');
const { rankToolsForPrompt, scoreSelection } = require('../server/services/tool-evaluations');
const { buildWorkflowToolReleaseBindings, mcpReferenceForNode } = require('../server/services/workflow-tool-releases');
const { getBuiltInToolDefinitions } = require('../server/services/agent-tools');

const echoTool = {
    name: 'echo.read',
    title: '读取回显',
    description: '读取并回显输入。',
    source: 'builtin',
    capabilities: ['knowledge.read'],
    input_schema: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 1 } },
        required: ['text'],
        additionalProperties: false
    },
    output_schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false
    },
    idempotent: true,
    side_effect: false
};

test('工具目录规范化冻结输入、输出、风险与定义摘要', () => {
    const tools = normalizeCatalogTools([{
        name: 'orders.search',
        title: '订单查询',
        description: '按条件查询订单。',
        inputSchema: { type: 'object', properties: { status: { type: 'string' } } },
        outputSchema: { type: 'object', properties: { rows: { type: 'array' } } },
        annotations: { readOnlyHint: true, idempotentHint: true },
        tags: ['订单', '查询']
    }], { serverId: 12 });
    assert.equal(tools.length, 1);
    assert.equal(tools[0].fullName, 'mcp.12.orders.search');
    assert.equal(tools[0].idempotent, true);
    assert.equal(tools[0].riskLevel, 'high'); // MCP 默认网络风险，未声明网络边界不得降级
    assert.match(tools[0].definitionDigest, /^[a-f0-9]{64}$/);
});

test('工具目录拒绝无效工具名与破损 Schema', () => {
    assert.throws(() => normalizeCatalogTools([{
        name: 'bad tool', description: 'x', inputSchema: { type: 'object' }
    }], { serverId: 1 }), ToolCatalogValidationError);
    assert.throws(() => normalizeCatalogTools([{
        name: 'safe.tool', description: 'x', inputSchema: { type: 'array' }
    }], { serverId: 1 }), ToolCatalogValidationError);
});

test('目录差异将删除、输入收窄和输出变化视为破坏性变更', () => {
    const previous = [{ toolName: 'orders.search', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, outputSchema: { type: 'object', properties: { rows: { type: 'array' } } }, definitionDigest: 'old' }, { toolName: 'orders.delete', inputSchema: {}, outputSchema: {}, definitionDigest: 'delete' }];
    const next = [{ toolName: 'orders.search', inputSchema: { type: 'object', properties: { q: { type: 'string', minLength: 3 } }, required: ['q'] }, outputSchema: { type: 'object', properties: { items: { type: 'array' } } }, definitionDigest: 'new' }];
    const comparison = compareCatalogReleases(previous, next);
    assert.equal(comparison.breaking, true);
    assert.equal(comparison.removed, 1);
    assert.equal(comparison.inputBreaking, 1);
    assert.equal(comparison.outputBreaking, 1);
});

test('统一 PEP 在执行前拒绝无效输入，并验证工具输出', async () => {
    const events = [];
    const engine = createToolPolicyEngine({
        formatToolList: async () => [echoTool],
        buildToolExecutionPlan: async ({ tool, input }) => ({
            tool: tool.name,
            input,
            policy: { decision: 'allow', reasons: [], reasonCodes: [] },
            approval: { required: false }, network: { preflight: 'not_applicable' }, retry: { retryable: true }
        }),
        recordToolInvocationEvent: async event => { events.push(event); return 'event-1'; }
    });
    await assert.rejects(
        () => engine.invoke({ actor: { id: 7 }, toolName: 'echo.read', input: {} }, async () => ({ text: 'ignored' })),
        error => error.code === 'TOOL_INPUT_INVALID' && error.details.inputValidation.executed === false
    );
    const output = await engine.invoke({ actor: { id: 7 }, toolName: 'echo.read', input: { text: 'ok' }, source: 'manual_test' }, async evaluation => ({ text: evaluation.input.text }));
    assert.deepEqual(output, { text: 'ok' });
    await assert.rejects(
        () => engine.invoke({ actor: { id: 7 }, toolName: 'echo.read', input: { text: 'ok' } }, async () => ({ wrong: true })),
        error => error.code === 'TOOL_OUTPUT_INVALID'
    );
    assert.equal(events.some(event => event.policyDecision === 'denied'), true);
    assert.equal(events.some(event => event.status === 'success'), true);
});

test('旧 MCP 工具未声明输出契约时保留数组和文本结果', async () => {
    const engine = createToolPolicyEngine({
        formatToolList: async () => [],
        listCachedMcpTools: async () => [{
            name: 'legacy.query',
            fullName: 'mcp.18.legacy.query',
            input_schema: { type: 'object' }
        }],
        activeRelease: async () => null,
        getCapabilityToolGovernance: async () => ({ enabled: true }),
        buildToolExecutionPlan: async ({ tool, input }) => ({
            tool: tool.name,
            input,
            policy: { decision: 'allow', reasons: [], reasonCodes: [] },
            approval: { required: false }, network: { preflight: 'not_applicable' }, retry: { retryable: true }
        }),
        recordToolInvocationEvent: async () => 'event-1'
    });
    const result = await engine.invoke({
        actor: { id: 7 },
        toolName: 'mcp.18.legacy.query',
        input: {}
    }, async () => ({
        content: [{ type: 'text', text: '[{"id":1}]' }],
        structuredContent: [{ id: 1 }]
    }));
    assert.deepEqual(result.structuredContent, [{ id: 1 }]);
    const textResult = await engine.invoke({
        actor: { id: 7 },
        toolName: 'mcp.18.legacy.query',
        input: {}
    }, async () => 'legacy plain-text result');
    assert.equal(textResult, 'legacy plain-text result');
});

test('统一 PEP 在严格查询契约前剥离可视化 SQL 编辑器元数据', async () => {
    let executedInput = null;
    const engine = createToolPolicyEngine({
        formatToolList: async () => [],
        listCachedMcpTools: async () => [{
            name: 'db.run_readonly_query',
            fullName: 'mcp.7.db.run_readonly_query',
            serverType: 'database',
            input_schema: {
                type: 'object',
                required: ['sql'],
                properties: {
                    sql: { type: 'string' },
                    limit: { type: 'integer', minimum: 1, maximum: 1000 }
                }
            }
        }],
        activeRelease: async () => null,
        getCapabilityToolGovernance: async () => ({ enabled: true }),
        buildToolExecutionPlan: async ({ tool, input }) => ({
            tool: tool.name,
            input,
            policy: { decision: 'allow', reasons: [], reasonCodes: [] },
            approval: { required: false }, network: { preflight: 'not_applicable' }, retry: { retryable: true }
        }),
        recordToolInvocationEvent: async () => 'event-1'
    });
    const output = await engine.invoke({
        actor: { id: 7 },
        toolName: 'mcp.7.db.run_readonly_query',
        input: {
            sql: 'SELECT id FROM accounts',
            limit: 100,
            queryBuilder: { mode: 'visual', table: 'accounts', columns: ['id'] }
        }
    }, async evaluation => {
        executedInput = evaluation.input;
        return { rows: [{ id: 1 }] };
    });
    assert.deepEqual(executedInput, { sql: 'SELECT id FROM accounts', limit: 100 });
    assert.deepEqual(output, { rows: [{ id: 1 }] });
});

test('连接账户公开投影永不返回秘密，工具任务 ID 不可预测且带前缀', () => {
    const account = publicConnectionAccount({ id: 1, encrypted_secret_ref: 'mcp_servers:1:api_key', scopes: '["orders.read"]', metadata: '{"provider":"erp"}' });
    assert.equal(account.encrypted_secret_ref, 'configured');
    assert.deepEqual(account.scopes, ['orders.read']);
    assert.deepEqual(account.metadata, { provider: 'erp' });
    const first = newTaskId();
    const second = newTaskId();
    assert.match(first, /^tooltask_[A-Za-z0-9_-]{32}$/);
    assert.notEqual(first, second);
});

test('渐进式发现按语义词排序，并为模型保留固定的 meta 工具', async () => {
    const ranked = rankToolsForPrompt('查询订单并统计', [
        { name: 'mcp.9.orders.search', title: '订单查询', description: '按条件查询订单和统计数量。', capabilities: ['data.sql.query'] },
        { name: 'viz.build_chart', title: '生成图表', description: '从表格生成图表。', capabilities: ['viz.render'] }
    ]);
    assert.equal(ranked[0].tool.name, 'mcp.9.orders.search');
    assert.deepEqual(scoreSelection(['mcp.9.orders.search'], ['mcp.9.orders.search']), { score: 1, top1: true, top3: true });
    const names = getBuiltInToolDefinitions({ id: 1, role: 'user' }).map(tool => tool.name);
    assert.equal(names.includes('tools.search'), true);
    assert.equal(names.includes('tools.describe'), true);
    assert.equal(names.includes('tools.execute'), true);
});

test('工作流发布冻结具体 MCP 工具的 release 与摘要', async () => {
    assert.deepEqual(mcpReferenceForNode({ tool: 'mcp.7.orders.search' }), { serverId: 7, toolName: 'orders.search', fullName: 'mcp.7.orders.search' });
    assert.deepEqual(mcpReferenceForNode({ tool: 'db.run_readonly_query', input: { connectionId: 8 } }), { serverId: 8, toolName: 'db.run_readonly_query', fullName: 'mcp.8.db.run_readonly_query' });
    const bindings = await buildWorkflowToolReleaseBindings({
        nodes: [{ id: 'search', tool: 'mcp.7.orders.search' }, { id: 'db', tool: 'db.run_readonly_query', input: { connectionId: 8 } }]
    }, {
        activeRelease: async serverId => ({ id: serverId + 100 }),
        releaseItems: async releaseId => [{ tool_name: releaseId === 107 ? 'orders.search' : 'db.run_readonly_query', definition_digest: `digest-${releaseId}` }]
    });
    assert.deepEqual(bindings.map(item => [item.nodeId, item.releaseId, item.definitionDigest]), [['search', 107, 'digest-107'], ['db', 108, 'digest-108']]);
});

test('显式 toolRef release 必须属于对应工具服务，不能静默回退到最新版本', async () => {
    await assert.rejects(
        () => resolveCatalogReference('mcp.7.orders.search', {}, { releaseId: 33 }, {
            getCatalogRelease: async () => null,
            activeRelease: async () => ({ id: 99 })
        }),
        error => error.code === 'TOOL_RELEASE_NOT_FOUND'
    );
    const resolved = await resolveCatalogReference('mcp.7.orders.search', {}, {}, {
        activeRelease: async () => ({ id: 99, status: 'active' }),
        releaseItems: async () => [{ tool_name: 'orders.search', definition_digest: 'abc' }]
    });
    assert.equal(resolved.release.id, 99);
    assert.equal(resolved.item.definition_digest, 'abc');
});

test('tool-library 路由安全初始化且不出现 path-to-regexp 异常', () => {
    const { createManualToolStepId, createToolLibraryRouter } = require('../server/routes/tool-library');
    const router = createToolLibraryRouter({
        authMiddleware: (req, res, next) => next(),
        logAction: () => {}
    });
    assert.ok(router);
    const first = createManualToolStepId(7);
    const second = createManualToolStepId(7);
    assert.match(first, /^manual-tool:7:[0-9a-f-]{36}$/);
    assert.notEqual(first, second);
    assert.throws(() => createManualToolStepId(0), /有效用户标识/);
});

test('工具库手动执行将服务端生成的步骤标识传给内置文档渲染工具', () => {
    const source = require('node:fs').readFileSync(require('node:path').resolve(__dirname, '../server/routes/tool-library.js'), 'utf8');
    assert.match(source, /const manualStepId = createManualToolStepId\(req\.user\?\.id\)/);
    assert.match(source, /stepId: manualStepId/);
    assert.doesNotMatch(source, /stepId:\s*req\.body\?\.toolCallId/);
});

test('工具库目录卡片全面中文化且能力中文检索生效', () => {
    const { rankTools } = require('../server/services/tool-discovery');
    const tools = [
        { name: 'agent.code', title: '代码执行', description: '执行受控脚本', capabilities: ['code.sandbox_eval'] },
        { name: 'agent.browser', title: '浏览器自动化', description: '访问受控页面', capabilities: ['network.browser_visit'] }
    ];
    const ranked = rankTools('沙箱', tools);
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].tool.name, 'agent.code');

    const fs = require('fs');
    const vm = require('vm');
    const path = require('path');
    const operationsCode = fs.readFileSync(path.join(__dirname, '../client/chat/mcp-workbench-operations.js'), 'utf8');
    const code = fs.readFileSync(path.join(__dirname, '../client/chat/mcp-workbench-product.js'), 'utf8');
    const exposed = {};
    const sandbox = {
        escapeHtml: str => String(str || ''),
        window: {
            Pivot: {
                exposeModule: (name, mod) => { exposed[name] = mod; },
                moduleApi: name => exposed[name] || {}
            }
        },
        document: {
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => []
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(operationsCode, sandbox);
    vm.runInContext(code, sandbox);

    const mcpProduct = exposed['mcp.product'];
    assert.ok(mcpProduct);
    assert.equal(mcpProduct.capabilityBadgeLabel('code.sandbox_eval'), '沙箱执行');
    assert.equal(mcpProduct.capabilityBadgeLabel('network.browser_visit'), '浏览器访问');
    assert.equal(mcpProduct.capabilityBadgeLabel('workflow.control'), '工作流控制');
    assert.equal(mcpProduct.capabilityBadgeLabel('model.invoke'), '模型调用');
    assert.equal(mcpProduct.capabilityBadgeLabel('agent.execute'), '工具执行');
    assert.equal(mcpProduct.capabilityBadgeLabel('system.observe'), '系统观察');

    assert.equal(mcpProduct.toolDisplayName('Viz MCP Chart', 'viz.render'), '图表生成 Chart');
    assert.equal(mcpProduct.serverDisplayName('visualization'), '图表服务');
    assert.equal(mcpProduct.sourceBadgeLabel('builtin'), '系统工具');
    assert.equal(mcpProduct.sourceBadgeLabel('mcp'), '工具服务');

    const summaryHtml = mcpProduct.renderOperationSummary({
        total: 12,
        successRate: 0.9166,
        p50_ms: 45,
        p95_ms: 1250,
        approval_count: 1
    });
    assert.match(summaryHtml, /总调用 <b>12<\/b> 次/);
    assert.match(summaryHtml, /成功率 <b>91\.7%<\/b>/);
    assert.match(summaryHtml, /中位耗时 <b>45 毫秒<\/b>/);
    assert.match(summaryHtml, /95%分位耗时 <b>1\.25 秒<\/b>/);
    assert.match(summaryHtml, /等待审批 <b>1<\/b> 次/);
    assert.doesNotMatch(summaryHtml, /P50|P95|\bms\b/);

    const tableHtml = mcpProduct.renderOperations([
        {
            tool_name: 'mcp.3.db.query',
            source: 'mcp_manual',
            policy_decision: 'allow',
            status: 'success',
            total_ms: 82,
            created_at: '2026-12-14 14:10:00'
        },
        {
            tool_name: 'knowledge.search',
            source: 'agent',
            policy_decision: 'require_approval',
            status: 'denied',
            total_ms: 1500,
            error_code: 'AGENT_APPROVAL_REQUIRED',
            error_class: 'approval',
            created_at: '2026-12-14 14:12:30'
        }
    ]);
    assert.match(tableHtml, /<table class="data-table mcp-operations-table"/);
    assert.match(tableHtml, /<th class="text-center">序号<\/th>/);
    assert.match(tableHtml, /<th>工具名称<\/th>/);
    assert.match(tableHtml, /<th class="text-center">调用来源<\/th>/);
    assert.match(tableHtml, /<th class="text-center">策略决定<\/th>/);
    assert.match(tableHtml, /<th class="text-center">执行状态<\/th>/);
    assert.match(tableHtml, /<th class="text-center">耗时<\/th>/);
    assert.match(tableHtml, /<th>异常说明<\/th>/);
    assert.match(tableHtml, /<th class="text-center">调用时间<\/th>/);
    assert.match(tableHtml, /<td class="text-center mcp-op-col-index">1<\/td>/);
    assert.match(tableHtml, /<td class="text-center mcp-op-col-index">2<\/td>/);
    assert.match(tableHtml, /数据库查询/);
    assert.match(tableHtml, /工具库手动执行/);
    assert.match(tableHtml, /允许执行/);
    assert.match(tableHtml, /执行成功/);
    assert.match(tableHtml, /82 毫秒/);
    assert.match(tableHtml, /知识库检索/);
    assert.match(tableHtml, /智能体任务/);
    assert.match(tableHtml, /需人工审批/);
    assert.match(tableHtml, /已被拒绝/);
    assert.match(tableHtml, /1\.5 秒/);
    assert.match(tableHtml, /需经人工审批后方可执行/);
    assert.doesNotMatch(tableHtml, /<article class="mcp-operation-row">/);

    const emptyHtml = mcpProduct.renderOperations([]);
    assert.match(emptyHtml, /<table class="data-table mcp-operations-table"/);
    assert.match(emptyHtml, /暂无工具运行记录/);
});

