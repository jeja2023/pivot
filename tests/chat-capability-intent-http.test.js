'use strict';

const http = require('node:http');
const express = require('express');
const { assert, test, createOpenAIRouter } = require('./security-helpers');
const { createChatFixture, postChat, readSessionMessages, startChatRouteServer, startFakeUpstream } = require('./security-chat/chat-route-harness');
const { buildCapabilityContext } = require('../server/capabilities');
const { SVG_GENERATION_GUIDANCE } = require('../server/services/svg-generation-guidance');

const svgAnswer = '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><rect x="85" y="70" width="30" height="45" fill="brown"/><circle cx="100" cy="45" r="40" fill="green"/></svg>\n```';

function reply(res, content, stream) {
    res.setHeader('Content-Type', stream ? 'text/event-stream' : 'application/json');
    res.end(stream ? `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`
        : JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
}

test('聊天应用通过受控任务入口进入同一会话，并限定可执行工具', async () => {
    const { execute } = require('../server/db/client');
    const fixture = createChatFixture({ prefix: 'chat_apps' });
    const runs = [];
    const server = await startChatRouteServer({ fixture, agentExecutionEnabled: true, agentRunFactory: async request => {
        runs.push(request);
        const id = `chat-app-http-${fixture.sessionId}-${runs.length}`;
        await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata) VALUES (?,?,?,?,?,'queued',?)",
            [id, fixture.userId, fixture.sessionId, request.title, request.goal, JSON.stringify(request.metadata)]);
        return { id, status: 'queued', metadata: request.metadata };
    } });
    try {
        for (const [chatMode, content, tool, format] of [
            ['mindmaps', '梳理项目计划', 'viz.mindmap', 'svg'],
            ['official-writing', '起草项目会议通知', 'official_writing.create', 'docx'],
            ['ocr', '识别这份扫描件的文字', 'chat_document.ocr', ''],
            ['pdf-tools', '把这两份 PDF 合并', 'chat_document.pdf', '']
        ]) {
            const response = await postChat(server.port, { sessionId: fixture.sessionId, modelId: fixture.modelId, chatMode, content, autoRouteEnabled: false });
            assert.ok(response.findByType('agent_handoff'), JSON.stringify(response.events));
            assert.equal(runs.at(-1).metadata.chatBridge.application, chatMode);
            assert.deepEqual(runs.at(-1).toolAllowlist, ['chat.read_source', tool]);
            assert.deepEqual(runs.at(-1).metadata.taskContract.acceptance.requiredFormats, format ? [format] : []);
        }
    } finally { await server.close(); fixture.cleanup(); }
});

test('对话制作 PPT 注册真实交付任务，遵守任务开关与只要大纲的要求', async () => {
    const { execute } = require('../server/db/client');
    const upstream = await startFakeUpstream({ replyChunks: ['以下是大纲。'], intentDecision: {
        action: 'direct_answer', requiredCapabilities: ['document.render'], routing: { knowledge: 'none', tools: 'none' }
    } });
    const fixture = createChatFixture({ prefix: 'chat_presentation', upstreamUrl: upstream.url });
    const runs = [];
    const attach = async request => {
        runs.push(request);
        const id = `test-presentation-${fixture.sessionId}-${runs.length}`;
        await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata) VALUES (?,?,?,?,?,'queued',?)",
            [id, fixture.userId, fixture.sessionId, request.title, request.goal, JSON.stringify(request.metadata)]);
        return { id, status: 'queued', metadata: request.metadata };
    };
    const enabled = await startChatRouteServer({ fixture, agentExecutionEnabled: true, agentRunFactory: attach });
    const disabled = await startChatRouteServer({ fixture, agentExecutionEnabled: false, agentRunFactory: attach });
    const request = { sessionId: fixture.sessionId, modelId: fixture.modelId, chatMode: 'presentation', autoRouteEnabled: false, ragPreference: 'disabled' };
    try {
        const result = await postChat(enabled.port, { ...request, content: '根据资料讲解项目计划\n\n---\n【参考文档: 项目材料.txt】\n预算尚未确定。' });
        assert.ok(result.events.some(event => event.type === 'agent_handoff'), JSON.stringify(result.events));
        const [task] = runs;
        assert.match(task.goal, /制作可编辑的 PPTX.*\n根据资料讲解项目计划/u);
        assert.deepEqual(task.metadata.taskContract.acceptance.requiredFormats, ['pptx']);
        assert.equal(task.metadata.taskContract.acceptance.artifactRequired, true);
        assert.equal(task.metadata.capabilityConstraints.requireSourceBeforeTools, true);
        assert.deepEqual(task.metadata.requiredSourceMessages, [task.metadata.chatBridge.userMessageId]);
        assert.deepEqual(task.toolAllowlist, ['chat.read_source', 'presentation.design_info', 'presentation.create', 'presentation.export']);
        assert.equal(task.toolPolicy, 'builtin_only');

        const outlined = await postChat(enabled.port, { ...request, content: '只给我 PPT 大纲' });
        assert.ok(outlined.events.some(event => event.type === 'route' && event.status === 'plan_only'));
        assert.equal(outlined.streamedContent, '以下是大纲。');

        const forbidden = await postChat(disabled.port, { ...request, content: '制作项目汇报' });
        assert.equal(forbidden.errorEvent?.code, 'AGENT_EXECUTION_DISABLED');
        assert.equal(runs.length, 1);

        const natural = await postChat(enabled.port, { ...request, chatMode: 'normal', autoRouteEnabled: true, content: '制作一份介绍项目目标的幻灯片' });
        assert.ok(natural.events.some(event => event.type === 'agent_handoff'), JSON.stringify(natural.events));
        assert.deepEqual(runs[1].metadata.taskContract.acceptance.requiredFormats, ['pptx']);
    } finally { await enabled.close(); await disabled.close(); await upstream.close(); fixture.cleanup(); }
});

test('对话制作 PPT 拒绝缺页的混合 PDF 与旧扫描附件，允许全文可读 PDF', async () => {
    const { execute } = require('../server/db/client');
    const { PDFDocument } = require('pdf-lib');
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const { resolveUploadUrlPath } = require('../server/security');
    const { readChatPdfText } = require('../server/services/chat-presentation-materials');
    const fixture = createChatFixture({ prefix: 'chat_ppt_pdf' });
    let handoffs = 0;
    const route = await startChatRouteServer({ fixture, agentExecutionEnabled: true, agentRunFactory: async request => {
        handoffs += 1;
        const id = `ppt-coverage-${fixture.sessionId}`;
        await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata) VALUES (?,?,?,?,?,'queued',?)",
            [id, fixture.userId, fixture.sessionId, request.title, request.goal, JSON.stringify(request.metadata)]);
        return { id, status: 'queued', metadata: request.metadata };
    } });
    const file = `uploads/${fixture.userId}/${fixture.sessionId}/materials.pdf`;
    const target = resolveUploadUrlPath('/' + file);
    try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        const pdf = await PDFDocument.create();
        pdf.addPage().drawText('First page report data.');
        const next = pdf.addPage();
        await fs.writeFile(target, await pdf.save());
        const { coverage } = await readChatPdfText(target);
        assert.deepEqual(coverage.missingPages, [2]);
        await execute('INSERT INTO attachments (user_id,session_id,file_name,file_path,pdf_text_coverage) VALUES (?,?,?,?,?::jsonb)',
            [fixture.userId, fixture.sessionId, '汇报资料.pdf', file, JSON.stringify(coverage)]);
        const body = { sessionId: fixture.sessionId, modelId: fixture.modelId, chatMode: 'presentation', autoRouteEnabled: false, ragPreference: 'disabled',
            content: `制作汇报 PPT\n[附件: 汇报资料.pdf](/${file})\n![首页预览](/uploads/first-page.png)` };
        const rejected = await postChat(route.port, body);
        assert.equal(rejected.errorEvent?.code, 'CHAT_PPT_INCOMPLETE_MATERIAL');
        assert.match(rejected.errorEvent.error, /第 2 页.*OCR/u);
        await execute('UPDATE attachments SET pdf_text_coverage = NULL WHERE file_path = ?', [file]);
        const legacy = await postChat(route.port, body);
        assert.equal(legacy.errorEvent?.code, 'CHAT_PPT_INCOMPLETE_MATERIAL');
        assert.equal(handoffs, 0);
        next.drawText('Second page has the remaining report data.');
        await fs.writeFile(target, await pdf.save());
        const complete = await readChatPdfText(target);
        assert.deepEqual(complete.coverage.missingPages, []);
        assert.match(complete.text, /Second page/);
        await execute('UPDATE attachments SET pdf_text_coverage = ?::jsonb WHERE file_path = ?', [JSON.stringify(complete.coverage), file]);
        const attachment = `制作项目汇报\n[附件: 汇报资料.pdf](/${file})`;
        const missingText = await postChat(route.port, { ...body, content: attachment });
        assert.equal(missingText.errorEvent?.code, 'CHAT_PPT_INCOMPLETE_MATERIAL');
        assert.match(missingText.errorEvent.error, /完整正文/);
        const completeRequest = { ...body, content: `${attachment}\n\n---\n【参考文档: 汇报资料.pdf】\n${complete.text}\n---` };
        await execute("UPDATE attachments SET expires_at = NOW() - INTERVAL '1 day' WHERE file_path = ?", [file]);
        const expired = await postChat(route.port, completeRequest);
        assert.equal(expired.errorEvent?.code, 'CHAT_PPT_INCOMPLETE_MATERIAL');
        assert.match(expired.errorEvent.error, /已失效/);
        await execute('UPDATE attachments SET expires_at = NULL WHERE file_path = ?', [file]);
        const allowed = await postChat(route.port, completeRequest);
        assert.ok(allowed.events.some(event => event.type === 'agent_handoff'), JSON.stringify(allowed.events));
        assert.equal(handoffs, 1);
    } finally { await route.close(); await fs.rm(target, { force: true }); fixture.cleanup(); }
});

test('能力上下文复用执行器可用性判定，配置地址和密钥不进入提示词', () => {
    assert.match(buildCapabilityContext({}), /未配置的 Pivot 内置执行接口：网页检索、图片生成、语音合成/);
    const configured = buildCapabilityContext({ AGENT_WEB_SEARCH_ENDPOINT: 'https://secret.example/search',
        AGENT_IMAGE_GENERATION_ENDPOINT: 'https://secret.example/image', PIVOT_TTS_ENDPOINT: 'https://secret.example/speech', AGENT_TTS_API_KEY: 'secret-key' });
    assert.doesNotMatch(configured, /未配置的 Pivot 内置执行接口|secret/);
});

test('文字、引用、代码和附件能力词仍进入正常回答，保留提示词及资料', async () => {
    const requests = [
        '请解释“生成一张图片”的含义，不要实际绘图。',
        '请翻译：text to video。',
        '比较 AI 绘画和传统插画的优缺点。',
        '请分析这段代码\n```text\ngenerate an image\ntext to speech\n```',
        '请概括下文的主题：最新新闻与实时价格如何影响市场。',
        '请分析附件\n\n[附件: 文生图与生成视频.docx](/uploads/example.docx)\n\n---\n【参考文档: 文生图与生成视频.docx】\n第一章：生成图片、制作视频、合成语音和联网搜索今天新闻的技术演进。\n---'
    ];
    const received = [];
    const answer = '已按本轮要求完成文字分析。';
    const upstream = await startFakeUpstream({ handler: (req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            const input = JSON.parse(body);
            if (input.messages.some(message => String(message.content).includes('你是对话下一步决策器'))) {
                const context = JSON.parse(input.messages.find(message => message.role === 'user').content);
                reply(res, JSON.stringify({ action: 'direct_answer', objective: context.prompt, requiredCapabilities: [], routing: { knowledge: 'none', tools: 'none' } }), false);
            } else {
                if (input.stream === true) received.push(input);
                reply(res, answer, input.stream);
            }
        });
    } });
    try {
        for (const content of requests) {
            const fixture = createChatFixture({ prefix: 'capability_text', upstreamUrl: upstream.url });
            const route = await startChatRouteServer({ fixture, agentExecutionEnabled: true, isRagEnabled: () => false });
            try {
                const before = received.length;
                const result = await postChat(route.port, { sessionId: fixture.sessionId, modelId: fixture.modelId, content, mcpEnabled: false, ragPreference: 'disabled' });
                assert.equal(result.errorEvent, undefined, JSON.stringify(result.events));
                assert.equal(result.events.some(event => event.unsupportedCapability), false, content);
                assert.equal(result.streamedContent, answer, content);
                assert.equal(received.length, before + 1, content);
                const messages = received.at(-1).messages;
                const requestText = content.includes('【参考文档:') ? content.split('\n')[0] : content;
                const userText = messages.filter(message => message.role === 'user').map(message => Array.isArray(message.content)
                    ? message.content.map(part => part.text || '').join('') : message.content).join('\n');
                assert.ok(userText.includes(requestText), content);
                if (content.includes('【参考文档:')) assert.ok(userText.includes('第一章：生成图片、制作视频、合成语音和联网搜索今天新闻的技术演进。'));
                assert.ok(messages.some(message => message.role === 'system' && String(message.content).includes('不因提及某种能力而整轮拒答')));
                assert.equal(readSessionMessages(fixture).find(message => message.role === 'assistant')?.content, answer);
            } finally { await route.close(); fixture.cleanup(); }
        }
    } finally { await upstream.close(); }
});

test('未配置生图服务且历史曾拒绝时，SVG 图片请求仍按矢量源码进入路由和回答', async () => {
    const { saveAssistantMessage } = require('../server/services/chat-messages');
    const originalEndpoint = process.env.AGENT_IMAGE_GENERATION_ENDPOINT;
    delete process.env.AGENT_IMAGE_GENERATION_ENDPOINT;
    const received = { intent: [], answer: [] };
    const upstream = await startFakeUpstream({ handler: (req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            const input = JSON.parse(body);
            if (input.messages.some(message => String(message.content).includes('你是对话下一步决策器'))) {
                received.intent.push(input);
                const context = JSON.parse(input.messages.find(message => message.role === 'user').content);
                reply(res, JSON.stringify({ action: 'direct_answer', objective: context.prompt, requiredCapabilities: [], routing: { knowledge: 'none', tools: 'none' } }), false);
            } else {
                if (input.stream) received.answer.push(input);
                reply(res, svgAnswer, input.stream);
            }
        });
    } });
    const fixture = createChatFixture({ prefix: 'svg_text', upstreamUrl: upstream.url });
    let handoffs = 0;
    const route = await startChatRouteServer({ fixture, agentExecutionEnabled: true, isRagEnabled: () => false,
        agentRunFactory: async () => { handoffs++; throw new Error('展示 SVG 源码不应建立媒体任务'); } });
    try {
        await saveAssistantMessage({ sessionId: fixture.sessionId, userId: fixture.userId, modelId: fixture.modelId, content: '我无法生成图片，系统没有生图能力。' });
        for (const content of ['请生成svg格式的图片，画一棵树。', '还是要 SVG 格式图片，只需在聊天里展示完整代码，不要调用生图服务。']) {
            const response = await postChat(route.port, { sessionId: fixture.sessionId, modelId: fixture.modelId, content, mcpEnabled: false, ragPreference: 'disabled' });
            assert.equal(response.errorEvent, undefined, JSON.stringify(response.events));
            assert.equal(response.streamedContent, svgAnswer);
            assert.ok(received.intent.at(-1).messages.some(message => message.role === 'system' && message.content.includes(SVG_GENERATION_GUIDANCE)));
            assert.match(received.intent.at(-1).messages[0].content, /仅展示或编写 SVG 源码使用 direct_answer/);
            const messages = received.answer.at(-1).messages;
            assert.ok(messages.some(message => message.role === 'system' && message.content.includes(SVG_GENERATION_GUIDANCE)));
            assert.ok(messages.some(message => message.role === 'user' && message.content.includes(content)));
            assert.ok(messages.some(message => message.role === 'system' && message.content.includes('用户明确要求 SVG 矢量图或绘图源码')));
        }
        assert.ok(received.answer[0].messages.some(message => message.role === 'assistant' && message.content.includes('没有生图能力')));
        assert.equal(handoffs, 0);
        assert.equal(readSessionMessages(fixture).filter(message => message.role === 'assistant').at(-1).content, svgAnswer);
    } finally {
        await route.close(); await upstream.close(); fixture.cleanup();
        if (originalEndpoint === undefined) delete process.env.AGENT_IMAGE_GENERATION_ENDPOINT;
        else process.env.AGENT_IMAGE_GENERATION_ENDPOINT = originalEndpoint;
    }
});

test('可下载 SVG 文件按矢量渲染能力交接任务，不申请媒体生图能力', async () => {
    const { execute } = require('../server/db/client');
    const upstream = await startFakeUpstream({ intentDecision: { action: 'agent_run', objective: '编写树形矢量图并交付 SVG 文件',
        requiredCapabilities: ['viz.render'], routing: { knowledge: 'none', tools: 'task' }, acceptance: { artifactRequired: true } } });
    const fixture = createChatFixture({ prefix: 'svg_task', upstreamUrl: upstream.url });
    const runId = `svg-task-${fixture.sessionId}`;
    let captured;
    const route = await startChatRouteServer({ fixture, agentExecutionEnabled: true, isRagEnabled: () => false,
        agentRunFactory: async options => {
            captured = options;
            await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata,created_at,updated_at) VALUES (?,?,?,?,?,'queued',?,NOW(),NOW())",
                [runId, fixture.userId, fixture.sessionId, options.title, options.goal, JSON.stringify(options.metadata)]);
            return { id: runId, status: 'queued' };
        } });
    try {
        const response = await postChat(route.port, { sessionId: fixture.sessionId, modelId: fixture.modelId,
            content: '请生成 SVG 格式的树形图片，并提供可下载的 SVG 文件。', mcpEnabled: false, ragPreference: 'disabled' });
        assert.equal(response.errorEvent, undefined, JSON.stringify(response.events));
        assert.equal(response.findByType('agent_handoff')?.runId, runId);
        assert.ok(captured.metadata.capabilityConstraints.capabilities.includes('viz.render'));
        assert.equal(captured.metadata.capabilityConstraints.capabilities.includes('media.image_generate'), false);
        assert.equal(captured.metadata.taskContract.acceptance.artifactRequired, true);
    } finally { await route.close(); await upstream.close(); fixture.cleanup(); }
});

test('真实图片生成委托保留语义能力并进入任务，不由未配置的关键词检查抢先终止', async () => {
    const { execute } = require('../server/db/client');
    const upstream = await startFakeUpstream({ intentDecision: { action: 'agent_run', objective: '生成山谷插画并撰写配文',
        requiredCapabilities: ['media.image_generate'], routing: { knowledge: 'none', tools: 'task' } } });
    const fixture = createChatFixture({ prefix: 'capability_task', upstreamUrl: upstream.url });
    const runId = `image-task-${fixture.sessionId}`;
    let captured;
    const route = await startChatRouteServer({ fixture, agentExecutionEnabled: true, isRagEnabled: () => false,
        agentRunFactory: async options => {
            captured = options;
            await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata,created_at,updated_at) VALUES (?,?,?,?,?,'queued',?,NOW(),NOW())",
                [runId, fixture.userId, fixture.sessionId, options.title, options.goal, JSON.stringify(options.metadata)]);
            return { id: runId, status: 'queued' };
        } });
    try {
        const response = await postChat(route.port, { sessionId: fixture.sessionId, modelId: fixture.modelId,
            content: '请生成一张“绿色山谷插画”，并为它写一段配文。', mcpEnabled: false, ragPreference: 'disabled' });
        assert.equal(response.errorEvent, undefined, JSON.stringify(response.events));
        assert.equal(response.findByType('agent_handoff')?.runId, runId);
        assert.ok(captured.metadata.capabilityConstraints.capabilities.includes('media.image_generate'));
    } finally { await route.close(); await upstream.close(); fixture.cleanup(); }
});

for (const stream of [false, true]) for (const [label, content, answer] of [
    ['媒体术语', '请翻译并概括“生成视频、生成图片、最新新闻”这段文字。', '已完成翻译和概括。'],
    ['SVG 图片', '请生成 SVG 格式的图片，画一棵树，直接展示源码。', svgAnswer]
]) test(`OpenAI 兼容接口按提示词处理${label}，保持${stream ? '流式' : '非流式'}响应`, async () => {
    let captured;
    const upstream = await startFakeUpstream({ handler: (req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => { captured = JSON.parse(body); reply(res, answer, captured.stream); });
    } });
    const fixture = createChatFixture({ prefix: 'capability_openai', upstreamUrl: upstream.url });
    const app = express();
    app.use(express.json());
    app.use(createOpenAIRouter({ authMiddleware: (req, _res, next) => { req.user = fixture.user; next(); }, logAction() {} }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const result = await fetch(`http://127.0.0.1:${server.address().port}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: String(fixture.modelId), messages: [{ role: 'user', content }], stream }) });
        const body = await result.text();
        assert.equal(result.status, 200, body);
        assert.ok(captured, body);
        assert.equal(captured.messages.at(-1).content, content);
        assert.ok(captured.messages.some(message => message.role === 'system' && String(message.content).includes('实际目标和交付要求')));
        assert.ok(captured.messages.some(message => message.role === 'system' && String(message.content).includes(SVG_GENERATION_GUIDANCE)));
        if (stream) { assert.match(result.headers.get('content-type'), /text\/event-stream/); assert.match(body, /\[DONE\]/); }
        else assert.equal(JSON.parse(body).choices[0].message.content, answer);
        if (stream) assert.ok(body.split('\n').filter(line => line.startsWith('data: {')).some(line => JSON.parse(line.slice(6)).choices?.[0]?.delta?.content === answer));
    } finally { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); await upstream.close(); fixture.cleanup(); }
});
