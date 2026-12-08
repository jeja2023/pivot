'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { createAgentsRouter } = require('../server/routes/agents');
const { queryOne, execute } = require('../server/db/client');
const { createChatFixture } = require('./security-chat/chat-route-harness');

test('浏览器在入队响应丢失后沿用提交标识，确认后允许重新发起相同目标', async () => {
    const nodes = {
        'agent-run-btn': { disabled: false },
        'agent-goal-input': { value: '校验自主任务提交' },
        'agent-model-select': { value: '7' }
    };
    const requests = [];
    let preflights = 0;
    const legacy = { currentUser: { id: 1 }, openAgentRun: async () => {} };
    const context = {
        crypto: { randomUUID },
        document: { getElementById: id => nodes[id], querySelectorAll: () => [] },
        window: { Pivot: { legacy } },
        showToast() {},
        API_BASE: '/api',
        preflightAgentPayload: async () => { preflights++; return { status: 'ready' }; },
        loadAgentRuns: async () => {},
        loadAgentNotifications: async () => {},
        apiFetch: async (_url, request) => {
            requests.push(request);
            if (requests.length === 1) throw new Error('测试响应中断');
            return { ok: true, json: async () => ({ run: { id: requests.length } }) };
        }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/agent-run-actions.js'), 'utf8'), context);
    await legacy.createAgentRun();
    await legacy.createAgentRun();
    nodes['agent-goal-input'].value = '校验自主任务提交';
    await legacy.createAgentRun();
    assert.equal(preflights, 2);
    assert.equal(requests[0].body, requests[1].body);
    assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
    assert.notEqual(requests[1].headers['Idempotency-Key'], requests[2].headers['Idempotency-Key']);
});

test('运行接口对并发重放返回同一运行，拒绝不同请求或已删除的记录', async t => {
    const fixture = createChatFixture({ prefix: 'agent_idempotency' });
    const user = { id: fixture.userId, role: 'user' };
    const app = express();
    app.use(express.json());
    app.use('/api', createAgentsRouter({
        authMiddleware: (req, _res, next) => { req.user = user; next(); },
        logAction() {}
    }));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ code: error.code, error: error.message }));
    const server = await new Promise(resolve => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        fixture.cleanup();
    });
    const key = randomUUID();
    const body = { goal: '检查自主任务提交幂等', modelId: fixture.modelId };
    const send = async payload => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agents/runs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
            body: JSON.stringify(payload)
        });
        return { status: response.status, body: await response.json() };
    };
    const [first, second] = await Promise.all([send(body), send({ modelId: body.modelId, goal: body.goal })]);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(second.status, 202, JSON.stringify(second.body));
    assert.equal(first.body.run.id, second.body.run.id);
    const different = await send({ ...body, goal: '检查另一份任务配置' });
    assert.equal(different.status, 409);
    assert.equal(different.body.code, 'AGENT_RUN_IDEMPOTENCY_CONFLICT');
    await execute('UPDATE agent_runs SET deleted_at = NOW() WHERE id = ?', [first.body.run.id]);
    const deleted = await send(body);
    assert.equal(deleted.status, 410);
    assert.equal(deleted.body.code, 'AGENT_RUN_IDEMPOTENCY_DELETED');
    assert.equal((await queryOne('SELECT COUNT(*) AS total FROM agent_runs WHERE user_id = ?', [user.id])).total, 1);
});
