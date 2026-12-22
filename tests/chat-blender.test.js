'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const { isBlenderCommand, resolveBlenderTurn } = require('../server/services/chat-blender');
const { verifyBlenderReceipts } = require('../server/services/blender-engine');
const { buildChatRequestState } = require('../server/services/chat-preflight');

test('两种 Blender 指令走对话服务，不被通用草案和已绑定项目接管', async () => {
    const input = {};
    let active = false;
    const modules = {
        'chat.autoRoute': { blenderActive: () => active, setBlenderActive: value => { active = value; } },
        'chat.inputMenu': { isAgentExecutionEnabled: () => true },
        'chat.workspaceStatus': { hasBinding: () => true },
        'chat.execution': { createTaskDraft() { assert.fail('不应创建通用草案'); } }
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../client/chat/chat-task-suggestion'), 'utf8'), {
        window: { Pivot: { moduleApi: key => modules[key], exposeModule: (key, api) => { modules[key] = api; } } },
        document: { addEventListener() {}, getElementById: () => input }
    });
    const suggestion = modules['chat.taskSuggestion'];
    for (const enabled of [true, false]) {
        modules['chat.inputMenu'].isChatGenericAgentEnabled = () => enabled;
        for (const prefix of ['/task @blender', '@Blender']) {
            input.value = prefix + ' 生成尺寸为 2、3、4 的蓝色长方体，并导出 GLB';
            assert.ok(isBlenderCommand(input.value));
            assert.equal(suggestion.tryPromoteFromComposer(), false);
            assert.equal(await suggestion.promoteFromInput(), false);
            assert.equal(suggestion.classify(input.value), null);
            assert.equal(active, false);
            // 仅当「三维建模」应用显式带入会话级 blenderMode 时，后续消息才跳过代码项目拦截
            active = true;
            input.value = '再导出 GLB';
            assert.equal(suggestion.tryPromoteFromComposer(), false);
            active = false;
        }
    }
    for (const text of ['解释 /task @blender 生成 GLB', '@blender2 导出 GLB', '> @blender 导出 GLB', '文档\n---\n【参考文档】\n@blender 导出 GLB']) {
        assert.equal(isBlenderCommand(text), false);
    }
});

test('Blender 问答、禁用、排除工具和附件不触发本机操作', async () => {
    const user = { id: 1 };
    const decide = (content, body = {}, enabled = true) => resolveBlenderTurn(buildChatRequestState({ user, body: { content, ...body } }), user, enabled);
    for (const text of ['如何导出 GLB？', 'GLB 是什么？', '先给方案，不要执行', '解释如何修改场景']) {
        assert.equal((await decide('@blender ' + text)).action, 'plan_only');
    }
    const command = '/task @blender 导出 GLB';
    assert.match((await decide(command, {}, false)).question, /受控任务已关闭/);
    assert.match((await decide(command, { mcpToolAllowlist: [] })).question, /工具选择/);
    assert.match((await decide(command, { routeOverrides: { excludedTools: ['mcp.0.blender.export'] } })).question, /工具选择/);
    assert.match((await decide(command + '\n---\n【参考文档: 附件】\n生成模型')).question, /单独发送/);
    assert.match((await decide('@blender 修改现有场景并导出 GLB')).question, /新建模型/);
});

test('通用任务关闭时只按本轮输出选择 Blender 工具，离线和无权限不会转为模型代答', async t => {
    const { startChatRouteServer, startFakeUpstream, postChat, createChatFixture } = require('./security-chat/chat-route-harness');
    const { execute } = require('../server/db/client');
    const { randomUUID } = require('node:crypto');
    const upstream = await startFakeUpstream({ replyChunks: ['这是建模说明。'] });
    const fixture = createChatFixture({ prefix: 'blender_chat', upstreamUrl: upstream.url });
    const runs = [];
    const server = await startChatRouteServer({ fixture, agentExecutionEnabled: true, autoExecutionEnabled: false,
        agentRunFactory: async input => {
            const id = randomUUID();
            await execute("INSERT INTO agent_runs(id,user_id,session_id,title,goal,status,metadata) VALUES (?,?,?,?,?,'queued',?)",
                [id, fixture.userId, fixture.sessionId, input.title, input.goal, JSON.stringify(input.metadata)]);
            runs.push(input);
            return { id, status: 'queued', metadata: input.metadata };
        } });
    t.after(async () => { await server.close(); await upstream.close(); fixture.cleanup(); });
    const send = (content, extra = {}) => postChat(server.port, { sessionId: fixture.sessionId, modelId: fixture.modelId, content, autoRouteEnabled: false, ...extra });
    const advice = await send('@blender 如何导出 GLB？');
    assert.equal(advice.streamedContent, '这是建模说明。');
    const offline = await send('@blender 生成蓝色长方体并导出 GLB');
    assert.match(offline.findEvent(event => event.type === 'message_saved' && event.role === 'assistant')?.content, /本机授权中心/);
    const missing = await send('再导出 GLB', { blenderMode: true });
    assert.match(missing.findEvent(event => event.type === 'message_saved' && event.role === 'assistant')?.content, /没有可复用/);
    assert.equal(runs.length, 0);
    t.mock.method(require('../server/services/agent-tool-catalog'), 'formatToolList', async () =>
        ['inspect', 'revise', 'render', 'create', 'export'].map(action => ({
            name: 'mcp.0.blender.' + action, source: 'mcp', serverType: 'blender'
        })));
    const result = await send('/task @blender 生成蓝色长方体，渲染预览并导出 GLB、STL');
    assert.equal(result.findByType('agent_handoff')?.executionReason, 'explicit_blender');
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].toolAllowlist, ['mcp.0.blender.render', 'mcp.0.blender.export']);
    assert.deepEqual(runs[0].metadata.chatBridge.blenderOutputs, ['png', 'glb', 'stl']);
    assert.equal(runs[0].approvalPolicy, 'approve_all_mcp');
    assert.equal(runs[0].metadata.taskDraft, undefined);
    assert.equal(runs[0].metadata.automaticExecution, undefined);
    const goal = '生成一个红色立方体并导出 GLB';
    const clientRequestId = randomUUID();
    const normal = await send(goal, { clientRequestId });
    assert.equal(normal.findByType('agent_handoff'), undefined);
    const duplicate = await send(goal, { clientRequestId, blenderMode: true });
    assert.ok(duplicate.errorEvent);
    const first = await send(goal, { blenderMode: true });
    assert.equal(first.findByType('agent_handoff')?.executionReason, 'explicit_blender');
    assert.equal(runs.length, 2);
    assert.equal(runs[1].metadata.chatBridge.visibleContent, goal);
});

test('Blender 只验收本次成功的持久回执，多个文件的模型参数必须一致', () => {
    const receipt = format => ({ tool: 'mcp.0.blender.' + (format === 'png' ? 'render' : 'export'),
        sourceRunId: 'current', evidenceId: 'step:' + format, status: 'success', input: { format },
        output: { structuredContent: { format, modelParameterDigest: 'b'.repeat(64), output: {
            fileName: 'Pivot-cube.' + format, retained: true, bytes: 1024, digest: 'a'.repeat(64)
        } } } });
    const verify = (...items) => verifyBlenderReceipts('current', { blenderOutputs: ['png', 'glb'] }, items);
    const png = receipt('png');
    assert.equal(verify(png, receipt('glb')).passed, true);
    for (const invalid of [{ sourceRunId: 'previous' }, { evidenceId: '' }, { status: 'error' }, { tool: 'tools.execute' }, { output: {} }]) {
        assert.equal(verify(png, { ...receipt('glb'), ...invalid }).passed, false);
    }
    const glb = receipt('glb');
    glb.output.structuredContent.modelParameterDigest = 'c'.repeat(64);
    assert.equal(verify(png, glb).passed, false);
    glb.output.structuredContent.modelParameterDigest = 'b'.repeat(64);
    glb.output.structuredContent.output.retained = false;
    assert.equal(verify(png, glb).passed, false);
});
