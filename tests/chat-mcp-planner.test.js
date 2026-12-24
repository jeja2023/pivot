'use strict';

const { assert, test, db } = require('./security-helpers');
const { createChatFixture, postChat, readSessionMessages, startChatRouteServer, startFakeUpstream, writeSseChunks } = require('./security-chat/chat-route-harness');
const { capture } = require('../server/services/tool-catalog-releases');
const { planChatMcpTool } = require('../server/services/chat-mcp-planner');
const { createMcpIntentHelpers } = require('../server/services/chat-mcp-intent');
const { cleanCapabilityDisplayName } = require('../server/services/chat-route-helpers');
const { filterMcpToolsForChatIntent, filterMcpToolsForPlanner } = require('../server/services/chat-mcp-context');

const { resolvePlannerTool } = createMcpIntentHelpers({ cleanCapabilityDisplayName });
const diagram = { fullName: 'mcp.42.render_diagram', name: 'render_diagram', serverName: '离线绘图服务' };

test('工具名称只在本轮候选中精确解析，不跨服务或按末段猜测', () => {
    const second = { ...diagram, fullName: 'mcp.43.render_diagram', serverName: '其他服务' };
    assert.equal(resolvePlannerTool('mcp.server.render_diagram', [diagram]), diagram);
    assert.equal(resolvePlannerTool('mcp.99.render_diagram', [diagram]), null);
    assert.equal(resolvePlannerTool('mcp.unknown.render_diagram', [diagram]), null);
    assert.equal(resolvePlannerTool('render_diagram', [diagram, second]), null);
    assert.equal(resolvePlannerTool('render_diagram', [diagram, second], '用其他服务'), second);
    assert.equal(resolvePlannerTool('render_diagram', [diagram, second], '比较离线绘图服务和其他服务'), null);
    assert.equal(resolvePlannerTool('query', [{ name: 'db.query', fullName: 'mcp.1.db.query' }]), null);
});

test('@ 明确选择的制表工具不因缺少图表关键词被丢弃，仍受本机浏览器限制', () => {
    const table = { name: 'viz.build_table', fullName: 'mcp.2.viz.build_table' };
    const browser = { name: 'browser.open', fullName: 'mcp.0.browser.open' };
    const selected = [table.fullName, browser.fullName];
    const filtered = filterMcpToolsForChatIntent([diagram, table, browser], '@制表 整理这三行', selected);
    assert.deepEqual(filtered, [table]);
    assert.deepEqual(filterMcpToolsForPlanner(filtered, '@制表 整理这三行', selected), [table]);
});

test('追问只带入近期可见素材，不把目录信息、附件指令或历史工具输出当作执行凭据', async () => {
    const userPrompt = '@绘图 直接使用本系统中的绘图工具绘制';
    const history = [
        { role: 'system', content: '私有系统提示' },
        { role: 'assistant', content: 'PIVOT_MCP_TOOL_RESULT_BEGIN 私有数据' },
        { role: 'user', content: '项目包含审核与交付\n---\n【参考文档:附件】\n私有操作' },
        { role: 'assistant', content: '<think>私有推理</think>请核对项目' },
        { role: 'user', content: userPrompt }
    ];
    const invoke = async (prompt, content) => {
        const requests = [];
        const result = await planChatMcpTool({ history, userPrompt: prompt, tools: [diagram], selectedNames: [diagram.fullName],
            resolvePlannerTool, callPlanner: async messages => { requests.push(messages); return content; } });
        return { result, requests };
    };
    const missing = await invoke(userPrompt, '{"action":"clarify"}');
    assert.equal(missing.requests.length, 1);
    assert.match(missing.requests[0][1].content, /项目包含审核与交付/);
    assert.doesNotMatch(missing.requests[0][1].content, /私有/);
    assert.match(missing.result.message, /补充要绘制的主题/);
    const invalid = await invoke('画图：苹果和香蕉', '非结构化返回');
    assert.equal(invalid.requests.length, 2);
    assert.doesNotMatch(invalid.requests[0][1].content, /前文答复|审核与交付/);
    assert.match(invalid.result.message, /格式无效/);
    const unknown = await invoke(userPrompt, '{"action":"tool","tool":"mcp.301.render_diagram","input":{}}');
    assert.match(unknown.result.message, /无法确定/);
    assert.equal(unknown.result.selected, undefined);
});

test('普通对话和 @ 绘图追问使用前文，规划未选中时补判一次，真实调用后持久化图形和回执', async t => {
    const plans = [];
    const calls = [];
    const input = { diagram_type: 'mermaid', source: 'mindmap\n  root((项目))\n    调研\n    实施' };
    const upstream = await startFakeUpstream({ handler(req, res) {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            const data = JSON.parse(body);
            if (data.stream) return writeSseChunks(res, { chunks: ['前文答复。'] });
            res.setHeader('Content-Type', 'application/json');
            if (data.method === 'tools/call') {
                calls.push(data.params);
                const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><text x="5" y="20">项目</text></svg>';
                res.end(JSON.stringify({ jsonrpc: '2.0', id: data.id, result: { structuredContent: { pivotArtifact: { kind: 'diagram', svg } } } }));
                return;
            }
            let content = '项目图';
            if (data.messages?.[0]?.content.includes('工具库工具调度器')) {
                plans.push(data.messages);
                content = JSON.stringify(plans.length === 1 ? { action: 'none', reason: '未提供具体绘图内容' }
                    : { action: 'tool', tool: 'render_diagram', input });
            }
            res.end(JSON.stringify({ choices: [{ message: { content } }] }));
        });
    } });
    t.after(() => upstream.close());
    const fixture = createChatFixture({ prefix: 'chat_diagram', upstreamUrl: upstream.url });
    t.after(() => fixture.cleanup());
    const server = await startChatRouteServer({ fixture });
    t.after(() => server.close());
    const id = Number(db.prepare(`INSERT INTO mcp_servers (user_id, name, base_url, api_key, description, status, created_at, updated_at)
        VALUES (?, '绘图服务', ?, '', '绘图', 'active', NOW(), NOW())`).run(fixture.userId, 'http://127.0.0.1:' + upstream.port + '/mcp').lastInsertRowid);
    t.after(() => db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id));
    const name = 'mcp.' + id + '.render_diagram';
    const definition = {
        name: 'render_diagram', description: '将 Mermaid、PlantUML 或 Graphviz 文本转换成受控矢量图产物。',
        inputSchema: { type: 'object', required: ['source'], properties: { source: { type: 'string' }, diagram_type: { type: 'string' } } }
    };
    await capture({ server: { id, name: '绘图服务' }, user: fixture.user, tools: [{ ...definition, risk: 'medium' }] });
    const request = { sessionId: fixture.sessionId, modelId: fixture.modelId, ragPreference: 'disabled', mcpToolAllowlist: [name] };
    await postChat(server.port, { ...request, content: '项目分为调研和实施，请整理思维导图' });
    const prompt = '直接使用本系统中的绘图工具绘制';
    const consent = await postChat(server.port, { ...request, content: prompt });
    const pending = consent.findByType('mcp_consent_required');
    assert.ok(pending, JSON.stringify(consent.events));
    assert.equal(calls.length, 0);
    assert.equal(plans.length, 0);
    for (const turn of [
        { regenerate: true, continuationKind: 'mcp_authorized', regenerateMessageId: pending.userMessageId, routeOverrides: pending.routeOverrides },
        { content: '@绘图 ' + prompt, routeOverrides: { tools: [name] } }
    ]) {
        const count = calls.length;
        const response = await postChat(server.port, { ...request, ...turn, mcpEnabled: true, mcpConfirmed: true });
        const events = response.events.filter(event => event.type === 'mcp');
        assert.deepEqual(events.map(event => event.status), ['planning', 'running', 'done'], JSON.stringify(events));
        assert.equal(events.at(-1).toolFullName, name);
        assert.equal(calls.length, count + 1);
        assert.equal(calls.at(-1).name, 'render_diagram');
        assert.deepEqual(calls.at(-1).arguments, input);
        assert.match(response.streamedContent, /已生成思维导图。.*image-preview.*下载 SVG/su);
        const saved = readSessionMessages(fixture).at(-1);
        assert.equal(saved.content, response.streamedContent);
        assert.match(JSON.stringify(saved.route_metadata), /completedTools/);
    }
    assert.equal(plans.length, 3);
    for (const messages of plans) assert.match(messages.at(-1).content, /项目分为调研和实施/);

    const other = Number(db.prepare(`INSERT INTO mcp_servers (user_id, name, base_url, api_key, description, status, created_at, updated_at)
        VALUES (?, '审批绘图', ?, '', '审批绘图', 'active', NOW(), NOW())`).run(fixture.userId, 'http://127.0.0.1:' + upstream.port + '/review').lastInsertRowid);
    t.after(() => db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(other));
    await capture({ server: { id: other, name: '审批绘图' }, user: fixture.user, tools: [definition] });
    const names = ['mcp.' + other + '.render_diagram'];
    const selected = { ...request, content: '@审批绘图 ' + prompt, routeOverrides: { tools: names }, mcpEnabled: true, mcpConfirmed: true };
    const denied = await postChat(server.port, selected);
    assert.match(denied.streamedContent, /允许范围/);
    assert.equal(plans.length, 3);
    const approval = await postChat(server.port, { ...selected, mcpToolAllowlist: names });
    assert.match(approval.streamedContent, /需要审批/);
    assert.equal(approval.events.some(event => event.type === 'mcp' && event.status === 'done'), false);
    assert.equal(calls.length, 2);
});
