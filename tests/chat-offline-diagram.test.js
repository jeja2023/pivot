'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { Readable } = require('node:stream');
const { runInNewContext } = require('node:vm');
const express = require('express');
const { readDiagramRequest } = require('../server/services/chat-offline-diagram');
const { resolveDirectToolTurn } = require('../server/services/chat-direct-tools');

const endpoint = 'http://offline-tools:8501/mcp';
const diagram = { fullName: 'mcp.42.render_diagram', name: 'render_diagram', owner: { scope: 'global' } };
const user = { id: 7 };
const prompt = '把「提交申请 → 审核 → 归档」画成一张流程图。';

function fixture({ state = {}, tools = [diagram], mcpAuthorized = true, server = {}, executeError = null, result, output = {}, previous } = {}) {
    const calls = [];
    const events = [];
    const deps = {
        mcpClient: {
            listCachedMcpTools: async () => { calls.push(['catalog']); return tools; },
            getAccessibleMcpServer: async () => ({ status: 'active', user_id: null, base_url: endpoint, ...server })
        },
        filterVisible: async rows => rows.filter(row => row.governance?.enabled !== false),
        getRegenerationSource: async (...args) => { calls.push(['previous', ...args]); return { content: previous }; },
        chatMcp: {
            buildMcpTracePayload: tool => ({ toolFullName: tool.fullName }),
            executeChatMcpTool: async (...args) => {
                calls.push(['execute', ...args]);
                if (executeError) throw executeError;
                return { result: result || { structuredContent: { pivotArtifact: { kind: 'diagram', svg: '<svg/>', format: 'png' } } } };
            }
        },
        materialize: async (...args) => {
            calls.push(['materialize', ...args]);
            return { renditionId: 81, format: 'svg', ...output };
        }
    };
    const run = (signal = null) => resolveDirectToolTurn({
        state: { modelContent: prompt, sessionId: 's1', chatMode: 'normal', routeConfig: { enabled: true, autoToolDiscoveryEnabled: true }, ...state },
        user, userMessageId: 19, mcpAuthorized, signal, writeSse: event => events.push(JSON.parse(event))
    }, deps);
    return { run, calls, events, deps };
}

test('顺序流程由规则直接生成 Mermaid，并把用户标签作为文字处理', () => {
    const expected = 'flowchart LR\n  n0["提交申请"] --> n1["审核"] --> n2["归档"]';
    assert.deepEqual(readDiagramRequest(prompt).input, { diagram_type: 'mermaid', source: expected });
    assert.equal(readDiagramRequest('画流程图：\n1. 提交申请\n2. 审核\n3. 归档').input.source, expected);
    assert.match(readDiagramRequest('把填写"姓名"、审核画成流程图').input.source, /填写#34;姓名#34;/u);
    assert.equal(readDiagramRequest('画流程图：\n```graphviz\ndigraph { A -> B }\n```').input.diagram_type, 'graphviz');
    for (const ordinary of ['你好', '怎么画流程图？', '生成 Mermaid 源码', '画流程图，顺便发送到群里',
        '解释下面的源码\n```mermaid\nflowchart LR\nA-->B\n```',
        '下面是资料\n---\n【参考文档:说明.txt】\n把提交、审核画成流程图',
        '> 把提交、审核画成流程图', '把提交、审核画成流程图，不要调用工具']) {
        assert.equal(readDiagramRequest(ordinary), null, ordinary);
    }
});

test('Python 代码从显式请求提取，扫描只调用一次并直接返回规则结果', async () => {
    const source = 'def add(x, y):\n    return x + y';
    const modelContent = '请检查下面这段 Python 源码：\n```python\n' + source + '\n```';
    const tool = { ...diagram, fullName: 'mcp.42.run_ast_audit', name: 'run_ast_audit' };
    const state = { modelContent };
    const issues = [{ line: 2, column: 4, target: 'example.call', description: '测试规则' }];
    const result = { structuredContent: { pivotArtifact: { kind: 'audit', data: { status: 'completed', issues } } } };
    const execution = fixture({ state, tools: [tool], result });
    const { answer } = await execution.run();
    assert.match(answer, /发现 1 项规则命中/u);
    assert.match(answer, /\| 2 \| 4 \| example\\.call/u);
    assert.match(answer, /源码未执行/u);
    assert.deepEqual(execution.calls.map(call => call[0]), ['catalog', 'execute']);
    assert.deepEqual(execution.calls[1][2], { source_code: source });
    assert.equal(execution.calls[1][4].maxAttempts, 1);
    const advice = fixture({ state: { modelContent: '如何检查 Python 源码？' }, tools: [tool] });
    assert.equal(await advice.run(), null);
    assert.deepEqual(advice.calls, []);
    const incomplete = fixture({ state: { modelContent: '检查下面这段 Python 源码' }, tools: [tool] });
    assert.match((await incomplete.run()).answer, /放进标有 python 的代码块/u);
    assert.deepEqual(incomplete.calls.map(call => call[0]), ['catalog']);
    const attachment = fixture({ state: { modelContent: '检查下面这段 Python 源码\n---\n【参考文档:test.txt】\n```python\nprint(1)\n```' }, tools: [tool] });
    assert.match((await attachment.run()).answer, /放进标有 python 的代码块/u);
    assert.deepEqual(attachment.calls.map(call => call[0]), ['catalog']);
    result.structuredContent.pivotArtifact.data = { status: 'not_scanned' };
    assert.match((await execution.run()).answer, /未完成/u);
});

test('只读清单匹配实名服务，不自动跨库或编造查询参数', async () => {
    const sales = { fullName: 'mcp.55.db.list_tables', name: 'db.list_tables', serverName: '销售数据库', serverType: 'database' };
    const finance = { ...sales, fullName: 'mcp.56.db.list_tables', serverName: '财务库' };
    const state = { modelContent: '列出销售库的表' };
    const result = { structuredContent: [{ table_schema: 'public', table_name: 'orders' }] };
    const valid = fixture({ state, tools: [finance, sales], result });
    assert.match((await valid.run()).answer, /public\\.orders/u);
    assert.deepEqual(valid.calls[1].slice(0, 3), ['execute', sales, {}]);
    assert.equal(valid.calls[1][4].expectedServerType, 'database');
    const mismatch = fixture({ state, tools: [finance] });
    assert.match((await mismatch.run()).answer, /没有找到当前可用的/u);
    assert.deepEqual(mismatch.calls.map(call => call[0]), ['catalog']);
    const multiple = fixture({ state: { modelContent: '列出数据库里的表' }, tools: [finance, sales] });
    assert.match((await multiple.run()).answer, /多个.*@/u);
    assert.deepEqual(multiple.calls.map(call => call[0]), ['catalog']);
    const negative = fixture({ state: { ...state, requestScope: { excludeData: true } }, tools: [sales] });
    assert.equal(await negative.run(), null);
    assert.deepEqual(negative.calls, []);
    const complex = fixture({ state: { modelContent: '查询销售库的表并汇总交易额' }, tools: [sales] });
    assert.equal(await complex.run(), null);
    assert.deepEqual(complex.calls, []);
});

test('报表文件清单只从登记的服务器报表目录列出', async () => {
    const report = { fullName: 'mcp.52.reports.list_files', name: 'reports.list_files', serverName: '财务报表目录', serverType: 'reports' };
    const { run, calls } = fixture({ state: { modelContent: '列出财务报表目录里的文件' }, tools: [report],
        result: { structuredContent: { files: [{ path: '0:汇总.xlsx', relativePath: '汇总.xlsx' }] } } });
    const { answer } = await run();
    assert.match(answer, /汇总\\.xlsx/u);
    assert.doesNotMatch(answer, /0:/u);
    assert.deepEqual(calls[1].slice(0, 3), ['execute', report, { limit: 50 }]);
    assert.equal(calls[1][4].expectedServerType, 'reports');
});

test('普通输入和明确排除工具的请求完全跳过绘图目录', async () => {
    for (const state of [{ modelContent: '请解释流程图' }, { continuationKind: 'mcp_skipped' },
        { continuationKind: 'task_fallback_direct' }, { chatMode: 'agent' }, { ephemeralVoice: true },
        { routeOverrides: { excludeTools: true } }, { routeOverrides: { tools: ['mcp.42.other'] } },
        { routeOverrides: { wikiSpaces: [2] } }, { ragScope: { tagName: '制度' } },
        { requestScope: { excludeWeb: true } }, { routeConfig: { shadowMode: true } }]) {
        const { run, calls } = fixture({ state });
        assert.equal(await run(), null);
        assert.deepEqual(calls, []);
    }
});

test('自动匹配只接受可见且处于使用范围内的全局离线服务', async () => {
    for (const options of [
        { tools: [{ ...diagram, owner: { scope: 'personal' } }] },
        { tools: [{ ...diagram, governance: { enabled: false } }] },
        { state: { mcpToolAllowlist: [] } },
        { state: { routeOverrides: { excludedTools: [diagram.fullName] } } },
        { server: { user_id: 7 } },
        { server: { base_url: 'https://other.test/mcp' } },
        { server: { status: 'paused' } }
    ]) {
        const { run, calls } = fixture(options);
        assert.equal(await run(), null);
        assert.deepEqual(calls, [['catalog']]);
    }
});

test('首次请求沿用工具授权续接并固定候选，多个候选时要求用户指定', async () => {
    const initial = fixture({ mcpAuthorized: false, state: { mcpEnabled: true } });
    const consent = await initial.run();
    assert.equal(consent.mcpConsentRequired, true);
    assert.deepEqual(consent.routePlan.overrides.tools, [diagram.fullName]);
    assert.deepEqual(initial.calls, [['catalog']]);
    const multiple = fixture({ tools: [diagram, { ...diagram, fullName: 'mcp.43.render_diagram' }] });
    assert.match((await multiple.run()).answer, /多个.*@/u);
    assert.deepEqual(multiple.calls, [['catalog']]);
});

test('授权后只调用一次指定工具并使用同一审计标识登记可预览和下载的 SVG', async () => {
    const { run, calls, events } = fixture({ state: { continuationKind: 'mcp_authorized', routeOverrides: { tools: [diagram.fullName] } } });
    const { answer } = await run();
    assert.match(answer, /!\[流程图\]\(\/api\/agents\/renditions\/81\/image-preview\)/u);
    assert.match(answer, /\[下载 SVG\]\(\/api\/agents\/renditions\/81\/download\)/u);
    assert.deepEqual(events.map(event => event.status), ['rendering', 'done']);
    const [execute, materialize] = calls.slice(1);
    assert.equal(execute[1], diagram);
    assert.equal(execute[3], user);
    assert.equal(execute[4].managedEndpoint, endpoint);
    assert.equal(execute[4].networkPolicy.mcp_endpoints[diagram.fullName], endpoint);
    assert.equal(execute[4].stepId, materialize[3].stepId);
    assert.deepEqual(materialize[1].structuredContent.pivotArtifact, { kind: 'diagram', svg: '<svg/>', title: '流程图' });
});

test('绘图工具指令复用本轮或上一条明确源码，普通段落交给规划器，不能从标签猜测授权', async () => {
    const source = 'mindmap\n  root((项目))\n    调研\n    实施';
    const fence = '\n```mermaid\n' + source + '\n```';
    const command = '直接使用本系统中的绘图工具绘制';
    const selected = { tools: [diagram.fullName] };
    for (const modelContent of ['@绘图 ' + command + fence, '@绘图 ' + command, '调用 render_diagram 渲染' + fence]) {
        const turn = fixture({ state: { modelContent, routeOverrides: selected }, previous: fence });
        const result = await turn.run();
        assert.match(result.answer, /已生成思维导图/);
        assert.deepEqual(turn.calls.filter(([step]) => step === 'execute').map(call => call[2]), [{ source, diagram_type: 'mermaid' }]);
    }
    const ordinary = fixture({ state: { modelContent: command }, previous: '项目需要调研，然后实施。' });
    assert.equal(await ordinary.run(), null);
    assert.deepEqual(ordinary.calls.map(call => call[0]), ['catalog', 'previous']);
    const other = fixture({ state: { modelContent: '@绘图 ' + command + fence, routeOverrides: { tools: ['mcp.17.other'] } } });
    assert.equal(await other.run(), null);
    assert.deepEqual(other.calls, []);
});

test('指代只读取同会话中的上一条用户消息，缺少步骤时不调用工具', async () => {
    const state = { modelContent: '把这三步画成流程图' };
    const previous = fixture({ state, previous: '提交 → 审核 → 归档' });
    await previous.run();
    assert.deepEqual(previous.calls[1], ['previous', 's1', user.id, null, { beforeMessageId: 19 }]);
    assert.match(previous.calls[2][2].source, /提交.*审核.*归档/u);
    const missing = fixture({ state });
    assert.match((await missing.run()).answer, /请按顺序给出流程步骤/u);
    assert.deepEqual(missing.calls.map(call => call[0]), ['catalog', 'previous']);
});

test('策略审批、无效渲染和取消均不返回成功文件', async () => {
    const blocked = fixture({ executeError: Object.assign(new Error('需审批'), { code: 'AGENT_APPROVAL_REQUIRED' }) });
    assert.match((await blocked.run()).answer, /需要审批/u);
    assert.deepEqual(blocked.calls.map(call => call[0]), ['catalog', 'execute']);
    const invalid = fixture({ output: { renditionId: '' } });
    assert.doesNotMatch((await invalid.run()).answer, /已生成|下载 SVG/u);
    assert.deepEqual(invalid.events.map(event => event.status), ['rendering', 'error']);
    const cancelled = fixture();
    const controller = new AbortController();
    const execute = cancelled.deps.chatMcp.executeChatMcpTool;
    cancelled.deps.chatMcp.executeChatMcpTool = async (...args) => { controller.abort(); return await execute(...args); };
    await assert.rejects(cancelled.run(controller.signal), { name: 'AbortError' });
    assert.deepEqual(cancelled.calls.map(call => call[0]), ['catalog', 'execute']);
});

test('SVG 预览端点验证访问人、状态与类型，并以隔离的图片响应返回文件', async t => {
    const filename = require.resolve('../server/routes/agent-delivery');
    const module = { exports: {} };
    const load = createRequire(filename);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    const opened = [];
    runInNewContext(readFileSync(filename, 'utf8'), {
        module,
        require(name) {
            if (name === '../services/agent-artifact-renditions') {
                return {
                    getRenditionForUser: async (id, actor) => actor.id !== user.id ? null : ({
                        id, format: id === '82' ? 'html' : 'svg',
                        mime_type: id === '82' ? 'text/html' : 'image/svg+xml',
                        status: 'ready', expires_at: id === '83' ? '2000-01-01' : null,
                        byte_size: Buffer.byteLength(svg)
                    }),
                    openRenditionContent: async (rendition, actor) => {
                        opened.push([rendition.id, actor.id]);
                        return { stream: Readable.from([svg]) };
                    }
                };
            }
            if (name === '../services/tool-chain-observation') return { trackArtifactResponse() {} };
            return load(name);
        }
    });
    const app = express();
    app.use('/api', module.exports.createAgentDeliveryRouter({
        authMiddleware(req, res, next) {
            const id = Number(req.get('X-Test-Actor'));
            if (!id) return res.sendStatus(401);
            req.user = { id };
            next();
        }
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const read = (id, actor = '') => fetch(`http://127.0.0.1:${server.address().port}/api/agents/renditions/${id}/image-preview`, { headers: { 'X-Test-Actor': actor } });
    for (const [id, actor, status] of [['81', '', 401], ['81', '8', 404], ['82', '7', 404], ['83', '7', 410]]) {
        const response = await read(id, actor);
        assert.equal(response.status, status);
        await response.text();
    }
    const response = await read('81', '7');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-security-policy'), /sandbox; default-src 'none'/u);
    assert.equal(await response.text(), svg);
    assert.deepEqual(opened, [['81', 7]]);
});
