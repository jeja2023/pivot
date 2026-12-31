const assert = require('node:assert/strict');
const test = require('node:test');
const {
    buildRouteMetadata,
    buildRouteSseEvent,
    createSemanticRouter,
    isConversationOnlyPrompt,
    requiresKnowledgeRetrieval,
    normalizeRouteOverrides
} = require('../server/services/semantic-router');
const { detectExplicitMcpCapabilityIntent } = require('../server/services/chat-mcp-context');
const { getChatAutoRouteConfig } = require('../server/services/chat-route-config');
const { requiresMcpConsentForRoute } = require('../server/services/chat-context-assembler');
const { buildChatPromptCache, isPromptCacheUnsupported } = require('../server/services/model-stream-service');
const { flushPendingChatRouteMetrics, recordChatRouteMetric } = require('../server/services/chat-route-observability');

function routerForTests({ collections = [], vectors = null, config = {} } = {}) {
    const metrics = [];
    return {
        metrics,
        router: createSemanticRouter({
            getChatAutoRouteConfig: () => ({
                enabled: true,
                autoRagEnabled: true,
                autoToolDiscoveryEnabled: true,
                shadowMode: false,
                maxToolCandidates: 2,
                maxCollections: 2,
                ragThreshold: 0.34,
                ragGrayThreshold: 0.16,
                toolThreshold: 0.2,
                embeddingTimeoutMs: 100,
                ...config
            }),
            getEmbeddingConfig: () => ({ http: { url: vectors ? 'http://embedding.local' : '', model: 'test' } }),
            generateEmbedding: async () => vectors || [],
            knowledgeCatalogIndex: {
                getVisibleEntries: async () => collections,
                scheduleRefresh() {}
            },
            mcpToolCatalogIndex: {
                getEntries: values => values.map(tool => ({ tool, semanticSignature: tool.description || tool.name, vector: tool.vector || [] })),
                scheduleRefresh() {}
            },
            recordChatRouteMetric: metric => metrics.push(metric)
        })
    };
}

test('从知识库查的明确请求直接执行检索，跳过路由向量、目录评分和决策服务', async () => {
    const calls = [];
    const track = name => () => { calls.push(name); throw new Error(name); };
    const router = createSemanticRouter({
        getChatAutoRouteConfig: () => ({ enabled: true, autoRagEnabled: true, autoToolDiscoveryEnabled: true }),
        getEmbeddingConfig: track('向量配置'),
        knowledgeCatalogIndex: { getVisibleEntries: track('目录评分') },
        resolveBusinessDecision: track('决策服务'),
        recordChatRouteMetric() {}
    });
    const prompt = '请从知识库查一下报销流程';
    const scope = { collectionIds: [12], tagNames: ['财务'] };
    for (const state of [{}, { routeOverrides: { collections: [12], tagNames: ['财务'] } }]) {
        const plan = await router.resolveRoutePlan({ prompt, user: { id: 7 }, state: { ...state, ragEnabled: true, ragPreference: 'auto', mcpEnabled: false } });
        assert.equal(plan.execution.rag.shouldRetrieve, true);
        assert.equal(plan.execution.tools.shouldPlan, false);
        assert.equal(plan.timing.embeddingDurationMs, 0);
        assert.deepEqual(plan.execution.rag.scope.collectionIds, state.routeOverrides ? scope.collectionIds : []);
        assert.deepEqual(plan.execution.rag.scope.tagNames, state.routeOverrides ? scope.tagNames : []);
        assert.equal('decisions' in plan, false);
    }
    const excluded = await router.resolveRoutePlan({ prompt, user: { id: 7 },
        state: { ragEnabled: true, ragPreference: 'auto', routeOverrides: { excludeRag: true } } });
    assert.equal(excluded.execution.rag.shouldRetrieve, false);
    assert.deepEqual(calls, []);

    const scenarios = [];
    const auditedRouter = createSemanticRouter({
        getChatAutoRouteConfig: () => ({ enabled: true, autoRagEnabled: true, autoToolDiscoveryEnabled: true }),
        getEmbeddingConfig: async () => null,
        knowledgeCatalogIndex: { getVisibleEntries: async () => [] },
        resolveBusinessDecision: async req => {
            scenarios.push(req.scenario);
            return { decisionId: `dec-${req.scenario}`, selectedActionId: req.fallbackActionId, context: { scenario: req.scenario, candidates: req.candidates } };
        },
        recordChatRouteMetric() {}
    });
    const intentPlan = await auditedRouter.resolveRoutePlan({
        prompt: '请查询公司内部审核制度。',
        user: { id: 7, tenant_id: 9 },
        state: {
            ragEnabled: true,
            ragPreference: 'auto',
            mcpEnabled: false,
            capabilityDecision: { knowledge: 'required', tools: 'none', requestedCapabilities: ['knowledge.search'] }
        }
    });
    assert.equal(intentPlan.execution.rag.shouldRetrieve, true);
    assert.equal(scenarios.includes('chat.next_step'), true);
});

test('自适应路由清理显式覆盖，禁止把非 MCP 名称传入工具覆盖', () => {
    assert.deepEqual(normalizeRouteOverrides({
        collections: ['12', 'x', -1, 12],
        tagNames: ['财务', '报销', '财务'],
        tools: ['mcp.3.db.query', 'db.query', 'mcp.bad.query'],
        excludedTools: ['mcp.4.viz.chart', 'mcp.4.viz.chart']
    }), {
        collections: [12],
        wikiSpaces: [],
        tagNames: ['财务', '报销'],
        tools: ['mcp.3.db.query'],
        excludedTools: ['mcp.4.viz.chart'],
        forceRag: false,
        excludeRag: false,
        excludeTools: false
    });
});

test('路由覆盖清理 Wiki Space 标识，@Wiki 会同时固定原始专题库范围', () => {
    assert.deepEqual(normalizeRouteOverrides({
        collections: [12], wikiSpaces: ['8', 'bad', 8, -1], tools: []
    }), {
        collections: [12], wikiSpaces: [8], tagNames: [], tools: [], excludedTools: [], forceRag: false, excludeRag: false, excludeTools: false
    });
});

test('手动开启知识库会固定本轮检索，避免创作类问法被智能路由跳过', async () => {
    const { router } = routerForTests();
    const plan = await router.resolveRoutePlan({
        prompt: '请总结这份材料',
        user: { id: 7 },
        state: { ragEnabled: true, ragPreference: 'enabled', mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(plan.mode, 'explicit');
    assert.equal(plan.rag.action, 'retrieve');
    assert.equal(plan.rag.reasonCode, 'explicit_rag_request');
    assert.equal(plan.execution.rag.shouldRetrieve, true);
});

test('从召回测试带入聊天的一次性知识库请求会固定当前轮检索', async () => {
    const { router } = routerForTests();
    const plan = await router.resolveRoutePlan({
        prompt: '请总结这份材料',
        user: { id: 7 },
        state: {
            ragEnabled: true,
            ragPreference: 'auto',
            mcpEnabled: false,
            autoRouteEnabled: true,
            routeOverrides: { forceRag: true }
        }
    });
    assert.equal(plan.mode, 'explicit');
    assert.equal(plan.rag.action, 'retrieve');
    assert.equal(plan.rag.reasonCode, 'explicit_rag_request');
    assert.equal(plan.execution.rag.shouldRetrieve, true);
});

test('一次性召回覆盖会完整保留 Collection 与标签范围', async () => {
    const { router } = routerForTests();
    const plan = await router.resolveRoutePlan({
        prompt: '请总结当前资料',
        user: { id: 7 },
        state: {
            ragEnabled: true,
            ragPreference: 'auto',
            mcpEnabled: false,
            autoRouteEnabled: true,
            routeOverrides: { forceRag: true, collections: [12], tagNames: ['财务', '报销'] }
        }
    });
    assert.equal(plan.rag.action, 'retrieve');
    assert.deepEqual(plan.execution.rag.scope.collectionIds, [12]);
    assert.deepEqual(plan.execution.rag.scope.tagNames, ['财务', '报销']);
});

test('关闭或影子运行自动路由时，auto 许可不会使普通聊天全量检索', async () => {
    for (const config of [
        { enabled: false, shadowMode: false },
        { enabled: true, shadowMode: true }
    ]) {
        const { router } = routerForTests({ config });
        const plan = await router.resolveRoutePlan({
            prompt: '你好',
            user: { id: 7 },
            state: { ragEnabled: true, ragPreference: 'auto', mcpEnabled: false, autoRouteEnabled: true }
        });
        assert.equal(plan.execution.rag.shouldRetrieve, false);
        assert.equal(plan.rag.action, 'skip');
    }
});

test('纯闲聊不触发知识库或工具发现', async () => {
    const { router } = routerForTests({
        collections: [{ collectionId: 12, name: '财务制度', description: '报销制度', domainTags: [], vector: [] }]
    });
    const plan = await router.resolveRoutePlan({
        prompt: '你好！',
        user: { id: 7 },
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(isConversationOnlyPrompt('你好！'), true);
    assert.equal(plan.mode, 'direct');
    assert.equal(plan.rag.action, 'skip');
    assert.equal(plan.rag.reasonCode, 'conversation_only');
    assert.equal(plan.tools.action, 'skip');
});

test('直答快路径可由配置关闭以安全回退到旧路由链', async () => {
    const decisions = [];
    const router = createSemanticRouter({
        getChatAutoRouteConfig: () => ({
            enabled: true, autoRagEnabled: true, autoToolDiscoveryEnabled: true, directPathEnabled: false,
            shadowMode: false, maxToolCandidates: 2, maxCollections: 2, ragThreshold: 0.34,
            ragGrayThreshold: 0.16, toolThreshold: 0.2, embeddingTimeoutMs: 100
        }),
        getPrimaryTenantId: async () => 4,
        getEmbeddingConfig: () => ({ http: { url: '' } }),
        knowledgeCatalogIndex: { getVisibleEntries: async () => [], scheduleRefresh() {} },
        mcpToolCatalogIndex: { getEntries: () => [], scheduleRefresh() {} },
        recordChatRouteMetric() {},
        resolveBusinessDecision: async input => {
            decisions.push(input.scenario);
            return { decisionId: input.scenario, context: { scenario: input.scenario, candidates: input.candidates }, selectedActionId: input.fallbackActionId, policy: { applied: false } };
        }
    });
    const plan = await router.resolveRoutePlan({
        prompt: '请帮我润色下面这段文字', user: { id: 7, tenant_id: 4 },
        state: { ragEnabled: true, ragPreference: 'auto', mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(plan.mode, 'auto');
    assert.deepEqual(decisions, ['chat.next_step']);
});

test('知识库自动路由只使用可访问目录并把整数 Collection ID 放入范围', async () => {
    const { router } = routerForTests({
        collections: [
            { collectionId: 12, name: '财务报销制度', description: '差旅、发票与费用报销审批流程', domainTags: ['财务', '报销'], vector: [] },
            { collectionId: 88, name: '研发规范', description: '代码评审与发布流程', domainTags: ['研发'], vector: [] }
        ]
    });
    const plan = await router.resolveRoutePlan({
        prompt: '差旅发票怎样报销，需要谁审批？',
        user: { id: 7 },
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(plan.rag.action, 'retrieve');
    assert.deepEqual(plan.execution.rag.scope.collectionIds, [12]);
    assert.equal(Number.isInteger(plan.rag.collections[0].id), true);
    assert.equal(plan.execution.rag.queryVector, null);
});

test('显式知识库范围优先于自动路由且即使向量不可用仍可检索', async () => {
    const { router } = routerForTests({ collections: [] });
    const plan = await router.resolveRoutePlan({
        prompt: '请依据当前资料回答',
        user: { id: 7 },
        state: {
            ragEnabled: true,
            mcpEnabled: false,
            autoRouteEnabled: true,
            ragScope: { collectionId: 19 },
            routeOverrides: { collections: [20] }
        }
    });
    assert.equal(plan.rag.action, 'retrieve');
    assert.deepEqual(plan.execution.rag.scope.collectionIds, [20]);
    assert.equal(plan.rag.reasonCode, 'explicit_rag_scope');
});

test('显式知识库选择不会被异常决策器改为先澄清', async () => {
    const router = createSemanticRouter({
        getChatAutoRouteConfig: () => ({ enabled: true, autoRagEnabled: true, autoToolDiscoveryEnabled: true, shadowMode: false, maxToolCandidates: 2, maxCollections: 2, ragThreshold: 0.34, ragGrayThreshold: 0.16, toolThreshold: 0.2, embeddingTimeoutMs: 100 }),
        getEmbeddingConfig: () => ({ http: { url: '' } }),
        knowledgeCatalogIndex: { getVisibleEntries: async () => [], scheduleRefresh() {} },
        mcpToolCatalogIndex: { getEntries: () => [], scheduleRefresh() {} },
        recordChatRouteMetric() {},
        resolveBusinessDecision: async input => ({
            decisionId: input.scenario,
            context: { scenario: input.scenario, candidates: input.candidates },
            selectedActionId: input.scenario === 'chat.next_step' ? 'clarify' : input.fallbackActionId,
            policy: { applied: input.scenario === 'chat.next_step', confidence: 0.99, reasonCode: 'stale_model' }
        })
    });
    const plan = await router.resolveRoutePlan({
        prompt: '请总结当前资料',
        user: { id: 7 },
        state: { ragEnabled: true, ragPreference: 'auto', mcpEnabled: false, autoRouteEnabled: true, routeOverrides: { forceRag: true, collections: [12] } }
    });
    assert.equal(plan.rag.action, 'retrieve');
    assert.equal(plan.nextStep.action, 'direct_answer');
    assert.equal(plan.execution.rag.shouldRetrieve, true);
});

test('@ 工具选择固定受治理候选，主动决策不能改判为跳过', async () => {
    const tool = {
        fullName: 'mcp.3.db.run_readonly_query', name: 'db.run_readonly_query',
        serverName: '业务数据库', serverType: 'database', description: '执行只读 SQL 数据查询'
    };
    const decisionCandidates = [];
    const router = createSemanticRouter({
        getChatAutoRouteConfig: () => ({ enabled: true, autoRagEnabled: true, autoToolDiscoveryEnabled: true, shadowMode: false, maxToolCandidates: 2, maxCollections: 2, ragThreshold: 0.34, ragGrayThreshold: 0.16, toolThreshold: 0.2, embeddingTimeoutMs: 100 }),
        getEmbeddingConfig: () => ({ http: { url: '' } }),
        knowledgeCatalogIndex: { getVisibleEntries: async () => [], scheduleRefresh() {} },
        mcpToolCatalogIndex: { getEntries: values => values.map(value => ({ tool: value, semanticSignature: value.description, vector: [] })), scheduleRefresh() {} },
        recordChatRouteMetric() {},
        resolveBusinessDecision: async input => {
            if (input.scenario === 'chat.tools') {
                decisionCandidates.push(input.candidates.map(candidate => [candidate.id, candidate.allowed]));
                // 模拟不可信或过时的策略输出；用户的 @ 显式选择必须仍优先。
                return { decisionId: 'tools-decision', context: { scenario: 'chat.tools', candidates: input.candidates }, selectedActionId: 'skip', policy: { applied: true, confidence: 0.99, reasonCode: 'stale_model' } };
            }
            if (input.scenario === 'chat.next_step') {
                return { decisionId: 'next-step-decision', context: { scenario: input.scenario, candidates: input.candidates }, selectedActionId: 'clarify', policy: { applied: true, confidence: 0.99, reasonCode: 'stale_model' } };
            }
            return { decisionId: input.scenario, context: { scenario: input.scenario, candidates: input.candidates }, selectedActionId: input.fallbackActionId, policy: { applied: false } };
        }
    });
    const plan = await router.resolveRoutePlan({
        prompt: '说明这张表的查询方式', user: { id: 7 }, availableMcpTools: [tool],
        state: {
            ragEnabled: false, mcpEnabled: true, autoRouteEnabled: true,
            routeOverrides: { tools: [tool.fullName] }
        }
    });
    assert.deepEqual(decisionCandidates, [[['propose', true], ['candidate_only', false], ['skip', false]]]);
    assert.equal(plan.tools.action, 'propose');
    assert.deepEqual(plan.execution.tools.candidates, [tool]);
    assert.equal(plan.nextStep.action, 'direct_answer');
    assert.equal(plan.execution.tools.shouldPlan, true);
});

test('知识库目录加载失败会回退原有全范围检索，不会把已启用 RAG 误路由为跳过', async () => {
    const router = createSemanticRouter({
        getChatAutoRouteConfig: () => ({ enabled: true, autoRagEnabled: true, autoToolDiscoveryEnabled: false, shadowMode: false, maxToolCandidates: 2, maxCollections: 2, ragThreshold: 0.58, ragGrayThreshold: 0.38, toolThreshold: 0.34, embeddingTimeoutMs: 100 }),
        getEmbeddingConfig: () => ({ http: { url: '' } }),
        knowledgeCatalogIndex: { getVisibleEntries: async () => { throw new Error('catalog_unavailable'); }, scheduleRefresh() {} },
        mcpToolCatalogIndex: { getEntries: () => [], scheduleRefresh() {} },
        recordChatRouteMetric() {},
        resolveBusinessDecision: async ({ scenario, fallbackActionId }) => ({ decisionId: scenario, context: { scenario }, selectedActionId: fallbackActionId, policy: { applied: false } })
    });
    const plan = await router.resolveRoutePlan({
        prompt: '请依据公司报销制度回答', user: { id: 7 },
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(plan.rag.action, 'retrieve');
    assert.equal(plan.rag.reasonCode, 'rag_router_fallback_legacy');
    assert.equal(plan.execution.rag.shouldRetrieve, true);
    assert.equal(plan.rag.routeError, true);
});

test('工具路由仅缩小已传入的治理后工具集，并保留强数据规则', async () => {
    const permitted = {
        fullName: 'mcp.3.db.run_readonly_query',
        name: 'db.run_readonly_query',
        serverName: '业务数据库',
        serverType: 'database',
        description: '执行只读 SQL 数据查询'
    };
    const { router } = routerForTests({ tools: [permitted] });
    const plan = await router.resolveRoutePlan({
        prompt: '查询 orders 表的数量并按状态统计',
        user: { id: 7 },
        availableMcpTools: [permitted],
        state: { ragEnabled: false, mcpEnabled: true, autoRouteEnabled: true }
    });
    assert.equal(plan.tools.action, 'propose');
    assert.deepEqual(plan.execution.tools.candidates, [permitted]);
    assert.equal(plan.tools.candidates[0].fullName, permitted.fullName);
});

test('用户点名已存在的工具时保留工具候选，不依赖泛化能力词', async () => {
    const tool = {
        fullName: 'mcp.42.render_diagram',
        name: 'render_diagram',
        serverName: '离线绘图服务',
        serverType: 'external',
        description: '使用 Mermaid、Graphviz 或 PlantUML 绘制图形'
    };
    const { router } = routerForTests();
    const prompt = '调用 render_diagram，使用 Mermaid mindmap 语法绘制项目框架';
    assert.equal(detectExplicitMcpCapabilityIntent(prompt), true);
    assert.equal(detectExplicitMcpCapabilityIntent('调用 `render_diagram` 绘制'), true);
    const plan = await router.resolveRoutePlan({
        prompt,
        user: { id: 7 },
        availableMcpTools: [tool],
        state: { ragEnabled: false, mcpEnabled: true, autoRouteEnabled: true }
    });
    assert.equal(plan.tools.action, 'propose');
    assert.equal(plan.execution.tools.shouldPlan, true);
    assert.deepEqual(plan.execution.tools.candidates, [tool]);
});

test('解释如何调用具体工具时不触发工具执行候选', async () => {
    const tool = { fullName: 'mcp.42.render_diagram', name: 'render_diagram', description: '绘图工具' };
    const { router } = routerForTests();
    for (const prompt of ['如何调用 render_diagram 工具', '不要调用 render_diagram', '使用 Node.js 开发',
        '> 调用 render_diagram', '解释这段内容\n```text\n调用 render_diagram\n```',
        '请总结\n---\n【参考文档:例子.txt】\n调用 render_diagram']) {
        assert.equal(detectExplicitMcpCapabilityIntent(prompt), false, prompt);
    }
    const plan = await router.resolveRoutePlan({
        prompt: '如何调用 render_diagram',
        user: { id: 7 },
        availableMcpTools: [tool],
        state: { ragEnabled: false, mcpEnabled: true, autoRouteEnabled: true }
    });
    assert.equal(plan.tools.action, 'skip');
    assert.equal(plan.execution.tools.shouldPlan, false);
});

test('英文报错中的 read 和 from 不构成查表指令，明确的查询仍可识别表名', async () => {
    const { detectStrongDataQueryIntent, buildFallbackDataQueryInput } = require('../server/services/chat-mcp-context');
    const tool = { fullName: 'mcp.3.db.run_readonly_query', name: 'db.run_readonly_query', description: '查询数据库' };
    const { router } = routerForTests();
    const prompt = "沙箱运行异常：Failed to read the 'localStorage' property from 'Window': The document is sandboxed and lacks the 'allow-same-origin' flag.";
    assert.equal(detectStrongDataQueryIntent(prompt), false);
    assert.equal(buildFallbackDataQueryInput(prompt, tool), null);
    for (const content of [prompt, '不使用工具，继续', '这次不调用工具，直接回答']) {
        assert.equal(detectExplicitMcpCapabilityIntent(content), false, content);
        for (const mcpEnabled of [false, true]) {
            const plan = await router.resolveRoutePlan({ prompt: content, user: { id: 7 }, availableMcpTools: [tool],
                state: { ragEnabled: false, mcpEnabled, autoRouteEnabled: true } });
            assert.equal(plan.tools.action, 'skip', content);
            assert.equal(plan.execution.tools.shouldPlan, false);
        }
    }
    for (const query of ['请查询 SELECT * FROM sales_items', 'read from sales_items']) {
        assert.equal(detectStrongDataQueryIntent(query), true, query);
        assert.equal(buildFallbackDataQueryInput(query, tool).sql, 'SELECT * FROM sales_items');
    }
});

test('未确认 MCP 时只表达待授权状态，不产生工具执行候选', async () => {
    const tool = { fullName: 'mcp.3.db.run_readonly_query', name: 'db.run_readonly_query', description: '查询数据库' };
    const { router } = routerForTests();
    const plan = await router.resolveRoutePlan({
        prompt: '查询 orders 表的数量',
        user: { id: 7 },
        availableMcpTools: [tool],
        state: { ragEnabled: false, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(plan.tools.action, 'candidate_only');
    assert.equal(plan.execution.tools.shouldPlan, false);
    assert.deepEqual(plan.execution.tools.candidates, []);
    assert.equal(plan.tools.candidates[0].fullName, tool.fullName);
    assert.equal(requiresMcpConsentForRoute(plan, false), true);
    assert.equal(requiresMcpConsentForRoute(plan, true), false);
    assert.equal(requiresMcpConsentForRoute({ ...plan, shadow: true }, false), false);
});

test('影子模式保持原始 RAG 与 MCP 执行集合，并透出安全摘要', async () => {
    const tool = { fullName: 'mcp.3.db.run_readonly_query', name: 'db.run_readonly_query', description: '查询数据库' };
    const { router } = routerForTests({ config: { shadowMode: true } });
    const plan = await router.resolveRoutePlan({
        prompt: '查询数据库 orders 表',
        user: { id: 7 },
        availableMcpTools: [tool],
        state: { ragEnabled: true, mcpEnabled: true, autoRouteEnabled: true, ragScope: { collectionId: 10 } },
        env: {}
    });
    assert.equal(plan.shadow, true);
    assert.deepEqual(plan.execution.rag.scope.collectionIds, [10]);
    assert.deepEqual(plan.execution.tools.candidates, [tool]);
    const metadata = buildRouteMetadata(plan);
    assert.equal(JSON.stringify(metadata).includes('queryVector'), false);
    assert.equal(buildRouteSseEvent(plan).type, 'route');
});

test('类型化路由配置收敛布尔、数字与边界值', () => {
    const config = getChatAutoRouteConfig({
        PIVOT_CHAT_AUTO_ROUTE_ENABLED: 'off',
        PIVOT_CHAT_DIRECT_PATH_ENABLED: 'off',
        PIVOT_CHAT_ROUTE_MAX_TOOL_CANDIDATES: '999',
        PIVOT_CHAT_ROUTE_RAG_THRESHOLD: '1.8',
        PIVOT_CHAT_ROUTE_RAG_GRAY_THRESHOLD: '-1'
    });
    assert.equal(config.enabled, false);
    assert.equal(config.directPathEnabled, false);
    assert.equal(config.maxToolCandidates, 12);
    assert.equal(config.ragThreshold, 1);
    assert.equal(config.ragGrayThreshold, 0);
});

test('Responses Prompt Cache 使用会话隔离 key，并仅对明确缓存参数错误降级', () => {
    const cache = buildChatPromptCache({ id: 42 }, {
        sessionId: 'session-abc',
        userId: 8,
        env: { PIVOT_CHAT_PROMPT_CACHE_ENABLED: 'true', PIVOT_CHAT_PROMPT_CACHE_TTL: '30m' }
    });
    assert.deepEqual(cache, {
        prompt_cache_key: 'pivot:chat:42:user:8:session:session-abc',
        prompt_cache_options: { mode: 'implicit', ttl: '30m' }
    });
    assert.equal(isPromptCacheUnsupported({ response: { status: 400, data: { error: { message: 'unknown prompt_cache_key' } } } }), true);
    assert.equal(isPromptCacheUnsupported({ response: { status: 400, data: { error: { message: 'invalid model' } } } }), false);
    const circularObj = {};
    circularObj.self = circularObj;
    assert.equal(isPromptCacheUnsupported({ response: { status: 500, data: circularObj } }), false);
    assert.equal(isPromptCacheUnsupported({ response: { status: 400, data: circularObj } }), false);
    assert.equal(isPromptCacheUnsupported({ response: { status: 400, data: circularObj } }, 'unsupported cache parameter'), true);
});

test('聊天路由指标按桶聚合后批量持久化，且不携带提问原文', async () => {
    recordChatRouteMetric({
        routeMode: 'auto', ragAction: 'retrieve', toolAction: 'propose',
        routeDurationMs: 10, embeddingDurationMs: 6, ragCandidates: 2, toolCandidates: 3,
        now: Date.parse('2026-09-18T12:00:30Z')
    });
    recordChatRouteMetric({
        routeMode: 'auto', ragAction: 'retrieve', toolAction: 'propose',
        routeDurationMs: 20, embeddingDurationMs: 8, ragCandidates: 1, toolCandidates: 1,
        now: Date.parse('2026-09-18T12:00:45Z')
    });
    const calls = [];
    const flushed = await flushPendingChatRouteMetrics({ execute: async (sql, params) => calls.push({ sql, params }) });
    assert.equal(flushed, 1);
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /ON CONFLICT/);
    assert.equal(calls[0].params[4], 2);
    assert.equal(calls[0].params[6], 30);
    assert.equal(calls[0].params[8], 3);
    assert.equal(calls[0].params.includes('不应保存的用户提问'), false);
});

test('影子期保留所有受许可候选以比较替代动作，但不改变执行路径', async () => {
    const calls = [];
    const router = createSemanticRouter({
        getChatAutoRouteConfig: () => ({ enabled: true, autoRagEnabled: true, autoToolDiscoveryEnabled: true, shadowMode: true, maxToolCandidates: 2, maxCollections: 2, ragThreshold: 0.34, ragGrayThreshold: 0.16, toolThreshold: 0.2, embeddingTimeoutMs: 100 }),
        getEmbeddingConfig: () => ({ http: { url: '' } }),
        generateEmbedding: async () => [],
        getPrimaryTenantId: async () => 4,
        knowledgeCatalogIndex: { getVisibleEntries: async () => [], scheduleRefresh() {} },
        mcpToolCatalogIndex: { getEntries: values => values.map(tool => ({ tool, semanticSignature: tool.description, vector: [] })), scheduleRefresh() {} },
        recordChatRouteMetric() {},
        resolveBusinessDecision: async input => {
            calls.push({ scenario: input.scenario, candidates: input.candidates.map(candidate => [candidate.id, candidate.allowed]) });
            return { decisionId: 'shadow-' + input.scenario, context: { scenario: input.scenario }, selectedActionId: input.fallbackActionId, policy: { mode: 'shadow', suggestedActionId: 'skip', confidence: 0.9, threshold: 0.58, reasonCode: 'shadow_mode', applied: false } };
        }
    });
    const tool = { fullName: 'mcp.3.db.query', name: 'db.query', description: '查询数据库' };
    const plan = await router.resolveRoutePlan({
        prompt: '查询订单数量',
        taskState: { hash: 'shadow-candidates', currentQuestion: '查询订单数量', toolIntent: { requestedCapabilities: ['data.query'] } },
        user: { id: 7 }, availableMcpTools: [tool],
        state: { ragEnabled: true, mcpEnabled: true, autoRouteEnabled: true }
    });
    assert.equal(plan.execution.rag.shouldRetrieve, true);
    assert.equal(plan.execution.tools.shouldPlan, true);
    // 非知识型的数据请求在影子模式也不应额外触发知识库决策；执行层仍保留
    // 旧范围，以便影子模式不改变历史行为。
    assert.equal(calls.some(call => call.scenario === 'chat.rag'), false);
    assert.deepEqual(calls.find(call => call.scenario === 'chat.tools').candidates, [['propose', true], ['candidate_only', false], ['skip', true]]);
    assert.deepEqual(calls.find(call => call.scenario === 'chat.next_step').candidates, [['direct_answer', true], ['clarify', true]]);
});

test('常规公文写作、总结提纲、Markdown 表格对比与代码编写不误判为工具调用候选', async () => {
    const dbTool = {
        fullName: 'mcp.0.db.list_tables',
        name: 'db.list_tables',
        serverName: '数据库服务',
        serverType: 'database',
        description: '列出当前数据库中可查询的数据表和视图'
    };
    const reportTool = {
        fullName: 'mcp.0.reports.list_files',
        name: 'reports.list_files',
        serverName: '报表服务',
        serverType: 'reports',
        description: '扫描本地报表目录下的文件列表'
    };
    const { router } = routerForTests({ tools: [dbTool, reportTool] });

    const nonToolPrompts = [
        '帮我写一篇述职报告',
        '写一份本周工作周报',
        '请列出两者的优缺点，用表格对比',
        '生成一份市场调研报告框架',
        '帮我看看这个表格怎么填写',
        '请列出一个对比表格',
        '统计一下有哪些问题，请列出建议',
        '查询并列出几个代表性的例子',
        '请写一个查询用户表的SQL'
    ];

    for (const prompt of nonToolPrompts) {
        const plan = await router.resolveRoutePlan({
            prompt,
            user: { id: 7 },
            availableMcpTools: [dbTool, reportTool],
            state: { ragEnabled: false, mcpEnabled: false, autoRouteEnabled: true }
        });
        assert.equal(plan.tools.action, 'skip', `Prompt "${prompt}" should not trigger tool candidate (was ${plan.tools.action})`);
        assert.equal(requiresMcpConsentForRoute(plan, false), false);
    }
});

test('仅解释数据库或工具库概念不会触发 MCP 授权；明确查询仍会进入受控授权路径', async () => {
    const dbTool = {
        fullName: 'mcp.0.db.describe_table', name: 'db.describe_table', serverName: '数据库服务',
        serverType: 'database', description: '查看数据库表结构和字段说明'
    };
    const { router } = routerForTests({ tools: [dbTool] });
    const conceptual = await router.resolveRoutePlan({
        prompt: '请解释数据库表是什么，以及工具库有什么作用', user: { id: 7 }, availableMcpTools: [dbTool],
        state: { ragEnabled: false, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(conceptual.tools.action, 'skip');
    assert.equal(requiresMcpConsentForRoute(conceptual, false), false);
    const operational = await router.resolveRoutePlan({
        prompt: '请查询 orders 表的字段结构', user: { id: 7 }, availableMcpTools: [dbTool],
        state: { ragEnabled: false, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(operational.tools.action, 'candidate_only');
    assert.equal(requiresMcpConsentForRoute(operational, false), true);
});

test('普通回答不加载知识库或工具目录，只有受控资料和真实数据请求才按需唤醒路由', async () => {
    const calls = { embedding: 0, collections: 0, tools: 0, decisions: [] };
    const dbTool = {
        fullName: 'mcp.0.db.run_readonly_query', name: 'db.run_readonly_query',
        serverName: '业务数据库', serverType: 'database', description: '查询订单、客户和销售数据'
    };
    const router = createSemanticRouter({
        getChatAutoRouteConfig: () => ({ enabled: true, autoRagEnabled: true, autoToolDiscoveryEnabled: true, shadowMode: false, maxToolCandidates: 2, maxCollections: 2, ragThreshold: 0.34, ragGrayThreshold: 0.16, toolThreshold: 0.2, embeddingTimeoutMs: 100 }),
        getEmbeddingConfig: () => ({ http: { url: 'http://embedding.local' } }),
        generateEmbedding: async () => { calls.embedding += 1; return []; },
        knowledgeCatalogIndex: {
            getVisibleEntries: async () => { calls.collections += 1; return [{ collectionId: 12, name: '差旅报销制度', description: '发票与审批流程', domainTags: [], vector: [] }]; },
            scheduleRefresh() {}
        },
        mcpToolCatalogIndex: {
            getEntries: values => { calls.tools += 1; return values.map(tool => ({ tool, semanticSignature: tool.description || tool.name, vector: [] })); },
            scheduleRefresh() {}
        },
        recordChatRouteMetric() {},
        resolveBusinessDecision: async input => {
            calls.decisions.push(input.scenario);
            return { decisionId: input.scenario, context: { scenario: input.scenario }, selectedActionId: input.fallbackActionId, policy: { applied: false } };
        }
    });

    const ordinary = await router.resolveRoutePlan({
        prompt: '帮我写一份季度经营分析报告', user: { id: 7 }, availableMcpTools: [dbTool],
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(ordinary.mode, 'direct');
    assert.equal(ordinary.rag.reasonCode, 'no_capability_signal');
    assert.equal(ordinary.tools.reasonCode, 'no_capability_signal');
    assert.equal(requiresMcpConsentForRoute(ordinary, false), false);
    assert.deepEqual(calls, { embedding: 0, collections: 0, tools: 0, decisions: [] });

    const knowledge = await router.resolveRoutePlan({
        prompt: '请依据公司差旅报销制度说明发票审批流程', user: { id: 7 }, availableMcpTools: [dbTool],
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(knowledge.rag.action, 'retrieve');
    assert.equal(calls.collections, 1);

    const data = await router.resolveRoutePlan({
        prompt: '查询本月订单数量并按状态汇总', user: { id: 7 }, availableMcpTools: [dbTool],
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(data.tools.action, 'candidate_only');
    assert.equal(requiresMcpConsentForRoute(data, false), true);
    assert.equal(calls.tools, 1);
});

test('真实外部操作会唤醒工具路由，普通通知文案保持直接回答', async () => {
    const notifyTool = {
        fullName: 'mcp.0.im.send_message', name: 'im.send_message', serverName: '消息服务',
        serverType: 'im', description: '向指定人员发送即时通知'
    };
    const { router } = routerForTests({ tools: [notifyTool] });
    const draft = await router.resolveRoutePlan({
        prompt: '帮我写一封项目延期通知邮件', user: { id: 7 }, availableMcpTools: [notifyTool],
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(draft.tools.action, 'skip');
    const send = await router.resolveRoutePlan({
        prompt: '请发送项目延期通知给相关人员', user: { id: 7 }, availableMcpTools: [notifyTool],
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(send.tools.action, 'candidate_only');
    assert.equal(requiresMcpConsentForRoute(send, false), true);
});

test('报告、图表、API 与 MCP 教学或代码示例保持直接回答，不请求工具授权', async () => {
    const tools = [
        { fullName: 'mcp.0.report.compose', name: 'report.compose', serverName: '报告服务', description: '生成固定模板报告文档' },
        { fullName: 'mcp.0.viz.build_chart', name: 'viz.build_chart', serverName: '图表服务', description: '生成交互式图表' },
        { fullName: 'mcp.0.api.orders', name: 'api.orders', serverName: '订单接口', description: '调用订单 API 查询实时状态' },
        { fullName: 'mcp.0.db.run_readonly_query', name: 'db.run_readonly_query', serverName: '数据库服务', description: '执行只读 SQL 查询' }
    ];
    const { router } = routerForTests({ tools });
    const prompts = [
        '帮我生成一份季度经营分析报告',
        '请把下面三个数字画成柱状图：10、20、30',
        '给我一个调用订单 API 的 JavaScript 示例',
        '解释如何调用 MCP 工具查询数据',
        '请用 SQL 统计用户表，给一个示例'
    ];
    for (const prompt of prompts) {
        const plan = await router.resolveRoutePlan({
            prompt, user: { id: 7 }, availableMcpTools: tools,
            state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
        });
        assert.equal(plan.tools.action, 'skip', `Prompt "${prompt}" should remain a direct answer`);
        assert.equal(requiresMcpConsentForRoute(plan, false), false);
    }
});

test('英文受控资料与实时数据请求同样按需唤醒对应路由', async () => {
    const dbTool = {
        fullName: 'mcp.0.db.run_readonly_query', name: 'db.run_readonly_query', serverName: 'Sales database',
        serverType: 'database', description: 'Query orders and sales data'
    };
    const { router } = routerForTests({
        collections: [{ collectionId: 12, name: 'Internal travel policy', description: 'Travel expense approvals and invoice rules', domainTags: [], vector: [] }],
        tools: [dbTool]
    });
    assert.equal(requiresKnowledgeRetrieval('Search the internal knowledge base for our travel expense policy.'), true);
    const knowledge = await router.resolveRoutePlan({
        prompt: 'Search the internal knowledge base for our travel expense policy.', user: { id: 7 }, availableMcpTools: [dbTool],
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(knowledge.rag.action, 'retrieve');
    const data = await router.resolveRoutePlan({
        prompt: 'Query the sales database and summarize orders by status.', user: { id: 7 }, availableMcpTools: [dbTool],
        state: { ragEnabled: true, mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(data.tools.action, 'candidate_only');
});

test('工具授权与显式排除在影子、关闭和目录故障分支继续约束执行候选', async () => {
    const selected = { name: '数据汇总', fullName: 'mcp.10.db.summary', capabilities: ['data.query'] };
    const excluded = { ...selected, fullName: 'mcp.20.db.summary' };
    const overrides = { tools: [selected.fullName], excludedTools: [excluded.fullName] };
    const configs = [{}, { shadowMode: true }, { enabled: false }, { autoToolDiscoveryEnabled: false }, { catalogFailure: true }];
    for (const settings of configs) {
        const router = createSemanticRouter({
            getChatAutoRouteConfig: () => ({ ...getChatAutoRouteConfig({}), ...settings }), getEmbeddingConfig: async () => ({}),
            mcpToolCatalogIndex: { async getEntries(tools) {
                if (settings.catalogFailure) throw new Error('合成目录故障');
                return tools.map(tool => ({ tool, name: tool.name, vector: [] }));
            }, scheduleRefresh() {} },
            resolveBusinessDecision: async () => null, recordChatRouteMetric() {}
        });
        const state = { mcpEnabled: true, ragEnabled: false, routeOverrides: overrides };
        const route = await router.resolveRoutePlan({ prompt: '请查询合成数据', user: { id: 1, tenant_id: 1 }, state, availableMcpTools: [selected, excluded] });
        assert.deepEqual(route.execution.tools.candidates.map(tool => tool.fullName), [selected.fullName]);
        const pending = await router.resolveRoutePlan({ prompt: '处理这些内容', user: { id: 1, tenant_id: 1 },
            state: { ...state, mcpEnabled: false }, availableMcpTools: [selected, excluded] });
        assert.equal(pending.execution.tools.shouldPlan, false);
        assert.equal(requiresMcpConsentForRoute(pending, false), !settings.shadowMode);
        assert.deepEqual(pending.tools.candidates.map(tool => tool.fullName), [selected.fullName]);
        const unavailable = await router.resolveRoutePlan({ prompt: '请查询合成数据', user: { id: 1, tenant_id: 1 }, state, availableMcpTools: [excluded] });
        assert.equal(unavailable.execution.tools.shouldPlan, false);
        assert.equal(unavailable.tools.reasonCode, 'explicit_tool_unavailable');
    }
});

test('知识库自动路由在专题元数据未命中或目录向量未就绪时回退全范围检索，不误判跳过', async () => {
    const { router } = routerForTests({
        collections: [
            { collectionId: 12, name: '法律', description: '', domainTags: [], vector: [] }
        ],
        vectors: [1, 0, 0],
        config: { ragThreshold: 0.58, ragGrayThreshold: 0.38 }
    });
    const plan = await router.resolveRoutePlan({
        prompt: '出差住宿报销标准是什么？',
        user: { id: 7 },
        state: { ragEnabled: true, ragPreference: 'auto', mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(plan.rag.action, 'retrieve');
    assert.equal(plan.execution.rag.shouldRetrieve, true);
    assert.deepEqual(plan.execution.rag.scope.collectionIds, []);
    assert.equal(plan.rag.reasonCode, 'catalog_unmatched_fallback');
});

test('查询目前的知识库等带修饰词的显式请求直接执行检索', async () => {
    const { router } = routerForTests({
        collections: [{ collectionId: 12, name: '法律', description: '', domainTags: [], vector: [0, 1, 0] }],
        vectors: [1, 0, 0]
    });
    const plan = await router.resolveRoutePlan({
        prompt: '查询目前的知识库中关于出差住宿标准的规定',
        user: { id: 7 },
        state: { ragEnabled: true, ragPreference: 'auto', mcpEnabled: false, autoRouteEnabled: true }
    });
    assert.equal(plan.mode, 'explicit');
    assert.equal(plan.rag.action, 'retrieve');
    assert.equal(plan.execution.rag.shouldRetrieve, true);
});

test('路由影子和工具发现开关能阻止语义建议开启自动只读，同时保留人工授权', () => {
    const { applyAutomaticExecutionDecision } = require('../server/services/chat-route-correction');
    const proposal = { action: 'direct_answer', routing: { source: 'semantic_intent', knowledge: 'required', tools: 'read_only', allowAutomaticRead: true, requestedCapabilities: ['data.query'] } };
    for (const flags of [{ shadowMode: true }, { enabled: false }, { autoToolDiscoveryEnabled: false, autoRagEnabled: false }]) {
        const config = { ...getChatAutoRouteConfig({}), ...flags };
        const base = { modelContent: '核对日报数据', ragEnabled: true, routeOverrides: {}, mcpEnabled: false };
        assert.equal(applyAutomaticExecutionDecision(base, proposal, config).mcpEnabled, false);
        assert.equal(base.routeOverrides.forceRag, undefined);
        const explicit = { ...base, routeOverrides: { forceRag: true }, mcpEnabled: true };
        assert.equal(applyAutomaticExecutionDecision(explicit, proposal, config).mcpEnabled, true);
        assert.equal(explicit.routeOverrides.forceRag, true);
    }
});
