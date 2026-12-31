'use strict';

const { assert, test, db } = require('./security-helpers');
const { TextDecoderStream } = require('node:stream/web');
const { createChatFixture, parseSseEvents, postChat, readSessionMessages, startChatRouteServer, startFakeUpstream, writeSseChunks } = require('./security-chat/chat-route-harness');
const { capture } = require('../server/services/tool-catalog-releases');
const { planChatMcpTool } = require('../server/services/chat-mcp-planner');
const { createMcpIntentHelpers } = require('../server/services/chat-mcp-intent');
const { cleanCapabilityDisplayName } = require('../server/services/chat-route-helpers');
const { filterMcpToolsForChatIntent, filterMcpToolsForPlanner } = require('../server/services/chat-mcp-context');

const { resolvePlannerTool } = createMcpIntentHelpers({ cleanCapabilityDisplayName });
const diagram = { fullName: 'mcp.42.render_diagram', name: 'render_diagram', serverName: '离线绘图服务' };

const htmlQuestion = '你生成的这个html文件，我修改的数据能够保存吗？我添加了数据之后，发给其他人，其他人能够看到我添加的数据吗？';

test('已有代码功能咨询和操作指令分开处理，弱关键词无匹配时不提示也不生成工具上下文', async () => {
    const { detectExplicitMcpCapabilityIntent, maybeBuildMcpChatContext } = require('../server/services/chat-mcp-context');
    const { buildStructuredTaskState } = require('../server/services/structured-task-state');
    const { isExistingArtifactQuestion, sessionToolPreference } = require('../server/services/chat-request-constraints');
    for (const prompt of [htmlQuestion, '这段代码是否会写入数据库？', '刚才生成的网页能不能保存修改？', '帮我解释这段代码是怎么生成文件的']) {
        assert.equal(isExistingArtifactQuestion(prompt), true, prompt);
        assert.equal(detectExplicitMcpCapabilityIntent(prompt), false, prompt);
        assert.equal(buildStructuredTaskState({ prompt }).toolIntent.requiresTool, false, prompt);
    }
    for (const prompt of ['请把刚才生成的 HTML 文件发给客户', '能不能帮我把这个文件保存到本机？', '能否把这个文件发给客户？', '网页能保存吗？请实际运行代码验证。']) {
        assert.equal(isExistingArtifactQuestion(prompt), false, prompt);
        assert.equal(detectExplicitMcpCapabilityIntent(prompt), true, prompt);
    }
    for (const prompt of ['后续都不要使用工具', '从现在开始，请不要再调用任何工具了', '本会话禁用工具库', '当前会话后续不使用工具，直接回答', '请在后续的对话中不要使用任何工具']) {
        assert.equal(sessionToolPreference(prompt), 'disabled');
    }
    for (const prompt of ['重新允许使用工具', '现在可以使用工具了', '恢复使用工具', '允许调用工具', '恢复工具调用']) {
        assert.equal(sessionToolPreference(prompt), 'allowed');
    }
    for (const prompt of ['不使用工具，继续', '这次不要调用工具', '以后可以使用工具吗？', '以后可以使用工具？', '这次允许使用工具', '如果我同意，允许调用工具',
        '调用工具查订单', '“重新允许使用工具”', '> 重新允许使用工具', '```\n允许使用工具\n```', '解释文字\n---\n【参考文档: 例子】\n允许使用工具']) {
        assert.equal(sessionToolPreference(prompt), '', prompt);
    }
    const events = [];
    for (const userPrompt of [htmlQuestion, '介绍一下文件的作用']) {
        for (const tools of [[], [{ name: 'viz.line' }]]) {
            const result = await maybeBuildMcpChatContext({ userPrompt, tools, taskState: { toolIntent: { requiresTool: true, automaticReadScope: { capabilities: ['data.query'] } } },
                writeSse: event => events.push(event) });
            assert.equal(result, '');
        }
    }
    assert.deepEqual(events, []);
});

test('模型历史过滤旧状态说明，保留原文、沙箱验证限制、代码示例和用户引用', () => {
    const { getMessageTextForContext } = require('../server/llm');
    const { buildChatIntentContext } = require('../server/services/chat-intent-context');
    const note = '本轮工具库上下文明示：**允许范围内没有匹配的工具，未实际调用任何工具**。';
    const history = [
        { role: 'assistant', content: '### 先说明工具库状态\n\n' + note + '保存在浏览器内。' },
        { role: 'assistant', content: '**说明**：本轮工具库未匹配到可用工具，未实际调用任何工具；以上代码未经沙箱实际运行验证。' },
        { role: 'assistant', content: '另外说明：本轮工具库上下文显示没有匹配的工具被调用，上述代码是我直接编写并交付的。' },
        { role: 'assistant', content: '```text\n' + note + '\n```' }, { role: 'user', content: note },
        { role: 'assistant', content: '本轮工具库已成功调用查询工具，结果为 5。' }
    ];
    const expected = ['保存在浏览器内。', '以上代码未经沙箱实际运行验证。', '上述代码是我直接编写并交付的。', ...history.slice(3).map(row => row.content)];
    assert.deepEqual(history.map(getMessageTextForContext), expected);
    assert.deepEqual(buildChatIntentContext({ prompt: htmlQuestion, history }).history.map(row => row.content), expected);
    assert.ok(history[0].content.includes(note));
});

async function interactiveChat(port, request, decide) {
    const base = 'http://127.0.0.1:' + port;
    const headers = { 'Content-Type': 'application/json' };
    const response = await fetch(base + '/chat', { method: 'POST', headers, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ ...request, inlineToolApproval: true }) });
    const stream = response.body.pipeThrough(new TextDecoderStream());
    let text = '', card;
    for await (const chunk of stream) {
        text += chunk;
        if (card) continue;
        card = parseSseEvents(text).events.find(event => event.type === 'mcp_approval_required');
        if (!card) continue;
        const send = async (approve, extra = {}) => (await fetch(base + '/chat/turns/' + request.clientRequestId + '/tool-approval', {
            method: 'POST', headers, body: JSON.stringify({ sessionId: request.sessionId, key: card.key, approve, ...extra })
        })).status;
        await decide(card, send);
    }
    const { events } = parseSseEvents(text);
    assert.ok(card, JSON.stringify(events));
    assert.equal(events.filter(event => event.type === 'mcp_approval_required').length, 1);
    return { events, answer: events.filter(event => !event.type).map(event => event.content).join('') };
}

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

test('自动规划返回目录外工具时继续回答，不替换服务或构造数据查询', async () => {
    const result = await planChatMcpTool({
        userPrompt: '请调用工具统计订单', resolvePlannerTool,
        tools: [{ fullName: 'mcp.1.db.run_readonly_query', name: 'db.run_readonly_query' }],
        callPlanner: async () => '{"action":"tool","tool":"mcp.2.db.run_readonly_query","input":{}}'
    });
    assert.equal(result.noMatch, true);
    assert.equal(result.selected, undefined);
    assert.equal(result.allowDataFallback, false);
});

test('对话授权后未选中工具，沿用原问题流式回答，明确不用工具时不再规划', async t => {
    const prompt = '请调用工具检查这句话的语病：今天下雨雨了。';
    const reply = '删掉重复的“雨”，改为“今天下雨了”。';
    const answers = [];
    let plans = 0;
    const upstream = await startFakeUpstream({ handler(req, res) {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            const data = JSON.parse(body);
            if (data.stream) {
                answers.push(data.messages);
                return writeSseChunks(res, { chunks: [reply] });
            }
            const planner = data.messages?.[0]?.content.includes('工具库工具调度器');
            if (planner) plans++;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ choices: [{ message: { content: planner ? '{"action":"none"}' : '语病检查' } }] }));
        });
    } });
    t.after(() => upstream.close());
    const fixture = createChatFixture({ prefix: 'chat_no_match', upstreamUrl: upstream.url });
    t.after(() => fixture.cleanup());
    const server = await startChatRouteServer({ fixture });
    t.after(() => server.close());
    const id = Number(db.prepare(`INSERT INTO mcp_servers (user_id, name, base_url, api_key, description, status, created_at, updated_at)
        VALUES (?, '检查工具', ?, '', '检查工具', 'active', NOW(), NOW())`).run(fixture.userId, 'http://127.0.0.1:' + upstream.port + '/mcp').lastInsertRowid);
    t.after(() => db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id));
    const name = 'mcp.' + id + '.check_text';
    await capture({ server: { id }, user: fixture.user, tools: [{ name: 'check_text', description: '格式检查', inputSchema: { type: 'object' } }] });
    const base = { sessionId: fixture.sessionId, modelId: fixture.modelId, ragPreference: 'disabled', mcpToolAllowlist: [name] };
    const consent = await postChat(server.port, { ...base, content: prompt });
    const pending = consent.findByType('mcp_consent_required');
    assert.ok(pending, JSON.stringify(consent.events));
    assert.equal(plans, 0);
    assert.equal(answers.length, 0);
    const authorized = { ...base, mcpEnabled: true, mcpConfirmed: true };
    const response = await postChat(server.port, { ...authorized, regenerate: true, continuationKind: 'mcp_authorized',
        regenerateMessageId: pending.userMessageId, routeOverrides: pending.routeOverrides });
    assert.deepEqual(response.events.filter(event => event.type === 'mcp').map(event => event.status), ['planning', 'skipped']);
    assert.equal(response.streamedContent, reply);
    assert.equal(answers.length, 1);
    assert.ok(answers[0].some(message => message.role === 'user' && message.content.includes(prompt)));
    assert.match(JSON.stringify(answers[0]), /未.*调用工具/);
    const saved = readSessionMessages(fixture);
    assert.deepEqual(saved.map(message => message.content), [prompt, reply]);
    assert.doesNotMatch(JSON.stringify(saved.at(-1).route_metadata), /completedTools/);

    const followUp = await postChat(server.port, { ...authorized, content: '不使用工具，继续', routeOverrides: { tools: [name] } });
    assert.equal(followUp.streamedContent, reply);
    assert.equal(followUp.events.some(event => event.type?.startsWith('mcp')), false);
    assert.equal(plans, 1);
    assert.equal(answers.length, 2);
    const ask = async (content, key) => {
        const result = await postChat(server.port, { ...authorized, content, clientRequestId: key, chatMode: 'normal' });
        assert.equal(result.errorEvent, undefined, JSON.stringify(result.events));
        assert.equal(result.events.some(event => event.type?.startsWith('mcp')), false, JSON.stringify(result.events));
        return result;
    };
    await ask(htmlQuestion, 'artifact-question');
    assert.doesNotMatch(JSON.stringify(answers.at(-1)), /PIVOT_MCP_CONTEXT|未匹配到合适的工具|没有匹配用户请求/);
    const off = await ask('后续都不使用工具', 'disable-session');
    assert.match(off.findEvent(event => event.role === 'assistant').content, /已关闭本会话/);
    const blocked = await postChat(server.port, { ...authorized, content: prompt, routeOverrides: { tools: [name] } });
    assert.equal(blocked.events.some(event => event.type?.startsWith('mcp')), false);
    assert.equal(blocked.streamedContent, reply);
    assert.ok(answers.at(-1).some(row => row.role === 'system' && row.content.includes('当前会话按用户要求关闭了工具调用')));
    await ask(htmlQuestion, 'artifact-disabled');
    assert.doesNotMatch(JSON.stringify(answers.at(-1)), /PIVOT_MCP_CONTEXT|当前会话按用户要求关闭了工具调用|没有匹配用户请求/);
    assert.equal(plans, 1);
    await ask('重新允许使用工具', 'enable-session');
    await ask('后续都不使用工具', 'disable-session');
    const enabled = await postChat(server.port, { ...base, content: prompt });
    assert.ok(enabled.findByType('mcp_consent_required'), JSON.stringify(enabled.events));
});

test('系统默认离线绘图服务在直接绘图与模型规划两条路径均无需工作流审批', async t => {
    const { OFFLINE_ENDPOINT } = require('../server/services/mcp-tool-risk');
    const upstream = await startFakeUpstream({ handler(req, res) {
        req.resume();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ action: 'tool', tool: 'render_diagram',
            input: { diagram_type: 'mermaid', source: 'mindmap\n  root((项目))\n    调研\n    实施' } }) } }] }));
    } });
    t.after(() => upstream.close());
    const fixture = createChatFixture({ prefix: 'managed_diagram', upstreamUrl: upstream.url });
    t.after(() => fixture.cleanup());
    const server = await startChatRouteServer({ fixture });
    t.after(() => server.close());
    const id = Number(db.prepare(`INSERT INTO mcp_servers (user_id, name, base_url, api_key, description, status, created_at, updated_at)
        VALUES (NULL, '全局绘图', ?, '', '绘图', 'active', NOW(), NOW())`).run(OFFLINE_ENDPOINT).lastInsertRowid);
    t.after(() => db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id));
    const name = 'mcp.' + id + '.render_diagram';
    await capture({ server: { id }, user: fixture.user, tools: [{ name: 'render_diagram',
        description: '将 Mermaid、PlantUML 或 Graphviz 文本转换成受控矢量图产物。',
        inputSchema: { type: 'object', required: ['source'], properties: { source: { type: 'string' }, diagram_type: { type: 'string', default: 'mermaid' } } },
        outputSchema: { type: 'object', additionalProperties: true } }] });
    const { formatToolList } = require('../server/services/agent-tool-catalog');
    const tool = (await formatToolList(fixture.user)).find(row => row.name === name);
    assert.equal(tool.risk_level, 3);
    assert.equal(tool.approval_required, false);
    const execute = t.mock.method(require('../server/services/mcp-client'), 'executeMcpTool', async () => ({
        structuredContent: { pivotArtifact: { kind: 'diagram', svg: '<svg viewBox="0 0 50 50"><text>项目</text></svg>' } }
    }));
    for (const [prompt, type] of [['把「申请 → 审核 → 归档」画成流程图', '流程图'], ['@绘图 使用绘图工具画一个项目思维导图', '思维导图']]) {
        const response = await postChat(server.port, { sessionId: fixture.sessionId, modelId: fixture.modelId, ragPreference: 'disabled',
            content: prompt, mcpToolAllowlist: [name], mcpEnabled: true, mcpConfirmed: true,
            ...(prompt.startsWith('@') ? { routeOverrides: { tools: [name] } } : {}) });
        assert.ok(response.streamedContent.includes('已生成' + type), JSON.stringify(response.events));
        assert.match(response.streamedContent, /image-preview/);
        const [toolName, , , options] = execute.mock.calls.at(-1).arguments;
        assert.equal(toolName, name);
        assert.equal(options.managedEndpoint, OFFLINE_ENDPOINT);
        assert.equal(options.networkPolicy.mcp_endpoints[name], OFFLINE_ENDPOINT);
    }
    assert.equal(execute.mock.callCount(), 2);
    const { upsertCapabilityPackage } = require('../server/services/capability-market');
    const setPolicy = approvalRequired => upsertCapabilityPackage({ type: 'mcp_server', sourceRef: id,
        scope: 'global', name: '全局绘图', config: { tools: { render_diagram: { approvalRequired } } } });
    t.after(() => db.prepare('DELETE FROM capability_packages WHERE package_key = ?').run('mcp_server:' + id));
    await setPolicy(true);
    const direct = { sessionId: fixture.sessionId, modelId: fixture.modelId, ragPreference: 'disabled', clientRequestId: 'managed_approve',
        content: '把「申请 → 审核 → 归档」画成流程图', mcpToolAllowlist: [name], mcpEnabled: true, mcpConfirmed: true };
    const result = await interactiveChat(server.port, direct, async (card, send) => {
        assert.match(card.reason, /管理员/);
        assert.equal(card.riskLevel, 'medium');
        assert.equal(await send(true), 200);
    });
    assert.match(result.answer, /已生成流程图/);
    assert.equal(execute.mock.callCount(), 3);
    const changed = await interactiveChat(server.port, { ...direct, clientRequestId: 'managed_change' }, async (_, send) => {
        await setPolicy(false);
        assert.equal(await send(true), 200);
    });
    assert.match(changed.answer, /审批已失效/);
    assert.equal(execute.mock.callCount(), 3);
    const express = require('express');
    const app = express();
    app.use(require('../server/routes/tool-library').createToolLibraryRouter({
        authMiddleware(req, res, next) { req.user = fixture.user; next(); }, logAction() {}
    }));
    const library = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => library.close(resolve)));
    await new Promise(resolve => library.once('listening', resolve));
    const base = 'http://127.0.0.1:' + library.address().port;
    const summary = (await (await fetch(base + '/tools/operations/summary')).json()).data;
    assert.equal(Number(summary.approval_count), 0);
    assert.equal(Number(summary.total), 3);
    const release = (await (await fetch(base + '/tools/servers/' + id + '/releases/' + tool.catalogReleaseId)).json()).data;
    assert.equal(release[0].declaredRiskLevel, 'high');
    assert.equal(release[0].riskLevel, 'medium');
    assert.equal(release[0].approvalRequired, false);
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

    const interactive = { ...selected, mcpToolAllowlist: names, clientRequestId: 'chat_approve_once' };
    const approved = await interactiveChat(server.port, interactive, async (card, send) => {
        assert.equal(calls.length, 2);
        assert.equal(card.toolFullName, names[0]);
        assert.equal(card.riskLevel, 'high');
        assert.deepEqual(JSON.parse(card.inputPreview), input);
        assert.equal(await send('true'), 400);
        assert.equal(await send(true, { sessionId: 'other' }), 409);
        assert.equal(await send(true, { key: 'cta_' + require('node:crypto').randomUUID() }), 409);
        const results = await Promise.all([send(true, { input: { source: 'changed' } }), send(true)]);
        assert.deepEqual(results.sort(), [200, 409]);
    });
    assert.match(approved.answer, /已生成思维导图.*image-preview/s);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.at(-1).arguments, input);
    const replay = await postChat(server.port, { ...interactive, inlineToolApproval: true });
    assert.ok(replay.findByType('message_saved'));
    assert.equal(calls.length, 3);
    const rejected = await interactiveChat(server.port, { ...interactive, clientRequestId: 'chat_reject_once' },
        async (_, send) => assert.equal(await send(false), 200));
    assert.match(rejected.answer, /已拒绝/);
    assert.equal(rejected.events.some(event => event.status === 'done' && event.type === 'mcp'), false);
    assert.doesNotMatch(JSON.stringify(readSessionMessages(fixture).at(-1).route_metadata), /completedTools|cta_/);
    const expired = await interactiveChat(server.port, { ...interactive, clientRequestId: 'chat_expire_once' }, async (_, send) => {
        db.prepare(`UPDATE chat_conversation_turns SET outcome = jsonb_set(outcome, '{toolApproval,expiresAt}',
            to_jsonb(NOW() - INTERVAL '1 minute')) WHERE user_id = ? AND request_key = ?`).run(fixture.userId, 'chat_expire_once');
        assert.equal(await send(true), 409);
    });
    assert.match(expired.answer, /审批已超时/);
    const stale = await interactiveChat(server.port, { ...interactive, clientRequestId: 'chat_changed_endpoint' }, async (_, send) => {
        db.prepare('UPDATE mcp_servers SET base_url = ? WHERE id = ?').run('http://127.0.0.1:' + upstream.port + '/changed', other);
        assert.equal(await send(true), 200);
    });
    assert.match(stale.answer, /审批已失效/);
    assert.equal(calls.length, 3);
    const events = db.prepare('SELECT status, approval_id FROM tool_invocation_events WHERE session_id = ? AND tool_name = ?')
        .all(fixture.sessionId, names[0]);
    assert.ok(events.some(row => row.status === 'approval_rejected'));
    const executed = events.filter(row => row.status === 'success');
    assert.equal(executed.length, 1);
    assert.ok(events.some(row => row.approval_id === executed[0].approval_id && row.status === 'approval_approved'));
});
