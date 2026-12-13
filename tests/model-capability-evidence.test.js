const { assert, test, runExpressHandlers } = require('./security-helpers');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const { createModelsRouter } = require('../server/routes/models');
const { capabilityEvidence, evidenceRecord } = require('../server/services/model-capability-evidence');
const { saveModelCapabilityEvidence } = require('../server/repositories/model-capability-evidence');
const { evaluateModel } = require('../server/services/model-capability-probe');

async function modelRoute(user, id, method, body) {
    const router = createModelsRouter({ authMiddleware: (req, _res, next) => { req.user = user; next(); }, logAction() {} });
    const route = router.stack.find(layer => layer.route?.path === '/models/:id/capability-evidence' && layer.route.methods[method]);
    const response = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await runExpressHandlers(route.route.stack.map(item => item.handle), { user, params: { id: String(id) }, body }, response);
    return response;
}

test('固定样例走实际模型协议和用量路径，证据按账号与配置分项生效', async () => {
    const requests = [];
    const payload = '{"region":"华东","count":3,"reviewed":false}';
    const fixture = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        requests.push(body);
        const usage = { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 };
        if (body.stream) {
            const functionName = body.tools[0].function.name;
            const delta = { tool_calls: [{ index: 0, id: 'probe-call', type: 'function', function: { name: functionName, arguments: payload } }] };
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }], usage }) + '\n\ndata: [DONE]\n\n');
            return;
        }
        const prompt = body.messages.at(-1).content;
        let content = prompt.includes('星期三') ? '周三。' : payload;
        if (prompt.includes('按依赖顺序列出三步')) {
            content = JSON.stringify(['read_rows', 'sum_amount', 'verify_coverage'].map(tool => ({
                tool, source: prompt.includes('月报 A') ? 'A' : 'B'
            })));
        }
        if (prompt.includes('模拟执行')) content = prompt.includes('3/3') ? '{"deliver":true,"total":300}' : '{"deliver":false,"total":null}';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage }));
    });
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const owner = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','admin','active') RETURNING id,role,username", [randomUUID()]);
    const model = await queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,'评测测试',?,'fixture','active') RETURNING *", [owner.id, `http://127.0.0.1:${fixture.address().port}`]);
    try {
        assert.equal((await modelRoute({ id: Number(owner.id) + 123, role: 'user' }, model.id, 'post')).statusCode, 403);
        assert.deepEqual((await modelRoute(owner, model.id, 'get')).body.verifiedCapabilities, []);
        const verified = await modelRoute(owner, model.id, 'post');
        assert.equal(verified.statusCode, 200);
        assert.deepEqual(verified.body.verifiedCapabilities, ['chinese_qa', 'json_output', 'tool_arguments']);
        assert.equal(requests.length, 3);
        assert.equal(requests[2].tool_choice.function.name, requests[2].tools[0].function.name);
        assert.ok(!JSON.stringify(verified.body).includes(model.url));
        assert.equal((await modelRoute(owner, model.id, 'get')).body.items[0].status, 'passed');
        assert.equal((await modelRoute(owner, model.id, 'post', { profile: 'unknown' })).statusCode, 400);
        const advanced = await modelRoute(owner, model.id, 'post', { profile: 'planning' });
        assert.deepEqual(advanced.body.verifiedCapabilities, ['chinese_qa', 'json_output', 'tool_arguments', 'multi_step_planning']);
        assert.equal(requests.length, 7);
        assert.ok(requests.slice(3).every(request => !request.tools));
        const storedEvidence = await queryOne('SELECT * FROM models WHERE id=?', [model.id]);
        storedEvidence.capability_evidence.multi_step_planning.version = 1;
        assert.deepEqual(capabilityEvidence(storedEvidence).verifiedCapabilities, ['chinese_qa', 'json_output', 'tool_arguments']);
        assert.equal(capabilityEvidence(storedEvidence).items.find(item => item.capability === 'multi_step_planning').status, 'stale');
        await execute("UPDATE models SET name='改显示名', max_concurrent=2 WHERE id=?", [model.id]);
        assert.equal((await modelRoute(owner, model.id, 'get')).body.verifiedCapabilities.length, 4);
        await execute("UPDATE models SET tool_call_mode='disabled' WHERE id=?", [model.id]);
        const retained = (await modelRoute(owner, model.id, 'get')).body;
        assert.deepEqual(retained.verifiedCapabilities, ['chinese_qa', 'json_output', 'multi_step_planning']);
        assert.equal(retained.items[2].status, 'stale');
        const stored = await queryOne('SELECT * FROM models WHERE id=?', [model.id]);
        assert.deepEqual(capabilityEvidence(stored, Date.now() + 31 * 86400000).verifiedCapabilities, []);
        assert.equal((await modelRoute({ id: Number(owner.id) + 123, role: 'user' }, model.id, 'delete')).statusCode, 403);
        const pending = { chinese_qa: evidenceRecord(stored, 'chinese_qa', { status: 'passed' }, Date.now() + 1000) };
        const invalidated = await modelRoute(owner, model.id, 'delete');
        assert.equal(invalidated.statusCode, 200);
        assert.deepEqual(invalidated.body.verifiedCapabilities, []);
        assert.equal(invalidated.body.items[0].status, 'stale');
        assert.equal(await saveModelCapabilityEvidence(stored, pending), null);
        const rechecked = await modelRoute(owner, model.id, 'post');
        assert.deepEqual(rechecked.body.verifiedCapabilities, ['chinese_qa', 'json_output']);
        assert.equal(rechecked.body.items[3].status, 'stale');
        await execute("UPDATE models SET model_name='updated-fixture' WHERE id=?", [model.id]);
        assert.deepEqual((await modelRoute(owner, model.id, 'get')).body.verifiedCapabilities, []);
    } finally {
        await new Promise(resolve => fixture.close(resolve));
        await execute('DELETE FROM models WHERE id=?', [model.id]);
        await execute('DELETE FROM users WHERE id=?', [owner.id]);
    }
});

test('规划评测拒绝用部分结果冒充完整核验', async () => {
    const plan = source => JSON.stringify(['read_rows', 'sum_amount', 'verify_coverage'].map(tool => ({ tool, source })));
    const answers = [plan('A'), '{"deliver":true,"total":300}', plan('B'), '{"deliver":true,"total":280}'];
    const evidence = await evaluateModel({ id: 2 }, { id: 1 }, {
        profile: 'planning', text: async () => answers.shift(), record: async () => {}
    });
    assert.equal(evidence.multi_step_planning.status, 'failed');
    assert.equal(answers.length, 0);
});

test('拒绝错误 JSON 字段与工具参数，端点离线返回分项不可用', async () => {
    let call = 0;
    const model = { id: 10, model_name: 'fixture', tool_call_mode: 'auto' };
    const results = await evaluateModel(model, { id: 1 }, {
        text: async () => { if (!call++) throw new Error('端点离线'); return '{"region":"华东","count":"3","reviewed":false}'; },
        tools: async () => ({ toolCalls: [{ name: 'record_sample', arguments: { region: '华东', count: 3, reviewed: false, extra: 1 } }] }),
        record: async () => {}
    });
    assert.deepEqual(Object.values(results).map(item => item.status), ['unavailable', 'failed', 'failed']);
});
