const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const express = require('express');
const { execute, queryOne } = require('../server/db/client');
const { evidenceRecord } = require('../server/services/model-capability-evidence');
const { PLANNING_CAPABILITIES, missingModelCapabilities } = require('../server/services/model-capability-gates');
const { chooseModel, pickFailoverModel, pickEscalationModel } = require('../server/services/model-router');
const { startFakeUpstream } = require('./security-chat/chat-route-harness');
const { preflightAgentRun } = require('../server/services/agent-preflight');
const { createAgentWorkflow, publishAgentWorkflowVersion, resolveAgentWorkflowVersion } = require('../server/services/agent-workflows');
const { buildAgentWorkflowDependencyManifest, getAgentWorkflowDependencyConfiguration } = require('../server/services/agent-workflow-dependencies');
const { registerAgentToolTestRoute } = require('../server/routes/agent-tool-test');
const { executeBuiltInTool } = require('../server/services/agent-tools');
const { propose } = require('../server/services/workflow-ai-authoring');
const { createAgentRunFactory } = require('../server/services/agent-runtime/run-creation');
const { schedules } = require('../server/services/agent-runtime');

function enable(t, key) {
    const before = process.env[key];
    process.env[key] = 'true';
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
}

test('按能力准入拟稿、节点、旧计划和自主规划，普通文本节点只检查所需能力', async t => {
    let calls = 0;
    const upstream = await startFakeUpstream({ handler(_req, res) {
        calls++;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: '核验完成' }, finish_reason: 'stop' }] }));
    } });
    t.after(() => upstream.close());
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','admin','active') RETURNING id,role,status", [randomUUID()]);
    const model = await queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,'门禁测试',?,'fixture','active') RETURNING *",
        [user.id, upstream.url]);
    const goal = '核对业务结果';
    const node = { id: 'node', title: '独立文本节点', tool: 'agent.llm', input: { model: String(model.id), prompt: '请检查 {{goal}}', responseFormat: 'text' } };
    const dagSpec = { nodes: [node] };
    const workflow = await createAgentWorkflow(user, { name: goal, dagSpec });
    await publishAgentWorkflowVersion(workflow.id, user);
    const plan = await schedules.createAgentSchedule(user, { name: goal, goal, runMode: 'dag', workflowId: workflow.id, workflowVersion: 'published', frequency: 'manual' });
    const parent = await createAgentWorkflow(user, { name: '复用子流程', dagSpec: { nodes: [
        { id: 'child', title: '调用核对步骤', tool: 'workflow.subworkflow', input: { workflowId: Number(workflow.id) } }
    ] } });
    await publishAgentWorkflowVersion(parent.id, user);

    for (const key of ['PIVOT_MODEL_GATE_AUTHORING', 'PIVOT_MODEL_GATE_WORKFLOW', 'PIVOT_MODEL_GATE_PLANNING']) enable(t, key);
    const blocked = { code: 'MODEL_CAPABILITY_REQUIRED' };
    const dagCheck = () => preflightAgentRun(user, { goal, runMode: 'dag', workflowId: workflow.id, workflowVersion: 'published' });
    assert.equal((await dagCheck()).status, 'blocked');
    await assert.rejects(publishAgentWorkflowVersion(workflow.id, user), blocked);
    await assert.rejects(publishAgentWorkflowVersion(parent.id, user), error => error.code === blocked.code && /调用核对步骤的子工作流.*缺少有效评测证据/.test(error.message));
    await assert.rejects(schedules.createAgentSchedule(user, { name: goal, goal, runMode: 'dag', workflowId: parent.id, workflowVersion: 'published', frequency: 'manual' }),
        /调用核对步骤的子工作流.*缺少有效评测证据/);
    await assert.rejects(schedules.runAgentScheduleNow(plan.id, user), /缺少|尚未通过/);
    await assert.rejects(executeBuiltInTool(node.tool, node.input, user), blocked);
    const app = express();
    app.use(express.json());
    registerAgentToolTestRoute({ router: app, authMiddleware(req, _res, next) { req.user = user; next(); },
        logAction() { assert.fail('阻断的单步测试不应记成功审计'); } });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    const callToolTest = body => fetch(`http://127.0.0.1:${server.address().port}/agents/tools/test`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const iteration = await callToolTest({ tool: 'workflow.iteration' });
    assert.equal(iteration.status, 400);
    assert.match((await iteration.json()).error, /完整工作流/);
    const modelTest = await callToolTest(node);
    assert.equal(modelTest.status, 409);
    assert.equal((await modelTest.json()).code, blocked.code);

    const missingChild = await createAgentWorkflow(user, { name: '子工作流缺失', dagSpec: { nodes: [
        { id: 'child', title: '调用不可用版本', tool: 'workflow.subworkflow', input: { workflowId: 2000000000 } }
    ] } });
    await assert.rejects(publishAgentWorkflowVersion(missingChild.id, user), error =>
        error.code === 'WORKFLOW_DEPENDENCY_REQUIRED' && /子工作流.*不存在或当前账号无权使用/.test(error.message));
    await assert.rejects(propose(user, { goal, prompt: goal, modelId: model.id }, { call: () => assert.fail('未达标模型不能调用') }), blocked);
    const createRun = createAgentRunFactory();
    await assert.rejects(createRun({ user, goal, modelId: model.id }), blocked);
    assert.equal(calls, 0);

    const evaluated = Object.fromEntries(['chinese_qa', 'json_output'].map(capability => [
        capability, evidenceRecord(model, capability, { status: 'passed' }, Date.now() - (capability === 'json_output' ? 31 * 86400000 : 0))
    ]));
    await execute('UPDATE models SET capability_evidence=?::jsonb WHERE id=?', [JSON.stringify(evaluated), model.id]);
    const dependency = await getAgentWorkflowDependencyConfiguration(await resolveAgentWorkflowVersion(workflow.id, user, 'published'), user);
    assert.deepEqual(dependency.manifest.models[0].requiredCapabilities, ['chinese_qa']);
    const candidate = dependency.candidates.models.find(item => Number(item.id) === Number(model.id));
    assert.deepEqual(candidate.modelEvidence.verifiedCapabilities, ['chinese_qa']);
    assert.equal(Object.hasOwn(candidate, 'url'), false);
    const mapped = buildAgentWorkflowDependencyManifest({ nodes: [node, {
        id: 'delegate', tool: 'agent.delegate', input: { model: String(model.id), outputSchema: { type: 'object' } }
    }] });
    assert.deepEqual(mapped.models[0].requiredCapabilities, ['chinese_qa', 'json_output']);
    assert.deepEqual((await dagCheck()).blockers, []);
    await publishAgentWorkflowVersion(workflow.id, user);
    await publishAgentWorkflowVersion(parent.id, user);
    assert.equal((await executeBuiltInTool(node.tool, node.input, user)).text, '核验完成');
    await assert.rejects(executeBuiltInTool(node.tool, { ...node.input, responseFormat: 'json' }, user), blocked);
    assert.equal((await preflightAgentRun(user, { goal, modelId: model.id })).status, 'blocked');
    const stranger = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role,status", [randomUUID()]);
    await assert.rejects(executeBuiltInTool(node.tool, node.input, stranger), /无权访问/);
    assert.equal(calls, 1);

    evaluated.json_output = evidenceRecord(model, 'json_output', { status: 'passed' }, Date.now());
    evaluated.multi_step_planning = evidenceRecord(model, 'multi_step_planning', { status: 'passed' }, Date.now());
    await execute('UPDATE models SET capability_evidence=?::jsonb WHERE id=?', [JSON.stringify(evaluated), model.id]);
    assert.deepEqual((await preflightAgentRun(user, { goal, modelId: model.id })).blockers, []);
    const run = await createRun({ user, goal, modelId: model.id });
    assert.equal(run.status, 'queued');
    await require('../server/services/agent-runtime').runs.cancelAgentRun(run.id, user);
});

test('自动规划准入按当前账号的合格候选执行，固定路由仍核对提示模型', async t => {
    enable(t, 'PIVOT_MODEL_GATE_PLANNING');
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role,status", [randomUUID()]);
    const other = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role,status", [randomUUID()]);
    const addModel = (account, name) => queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,?,'http://127.0.0.1:1',?,'active') RETURNING *",
        [account.id, name, name]);
    const hint = await addModel(user, '未验证提示');
    const eligible = await addModel(user, '已验证候选');
    const evidence = Object.fromEntries(PLANNING_CAPABILITIES.map(capability => [capability, evidenceRecord(eligible, capability, { status: 'passed' }, Date.now())]));
    await execute('UPDATE models SET capability_evidence=?::jsonb WHERE id=?', [JSON.stringify(evidence), eligible.id]);

    const goal = '核对内部报表';
    const options = { user, goal, modelId: hint.id };
    const createRun = createAgentRunFactory();
    assert.equal((await preflightAgentRun(user, { ...options, modelRouter: 'fixed' })).status, 'blocked');
    await assert.rejects(createRun({ ...options, modelRouter: 'fixed' }), { code: 'MODEL_CAPABILITY_REQUIRED' });
    assert.match((await preflightAgentRun(other, { goal, modelId: eligible.id, modelRouter: 'auto-cost' })).blockers.join(' '), /没有可供自动路由的已验证模型/);
    await assert.rejects(createRun({ user: other, goal, modelId: eligible.id, modelRouter: 'auto-cost' }), { code: 'MODEL_CAPABILITY_REQUIRED' });
    for (const modelRouter of ['auto-cost', 'auto-quality', 'auto-escalate']) {
        assert.deepEqual((await preflightAgentRun(user, { ...options, modelRouter })).blockers, []);
        const run = await createRun({ ...options, modelRouter });
        assert.equal(run.model_id, hint.id);
        assert.equal(run.model_router, modelRouter);
        assert.equal((await chooseModel({ user, strategy: modelRouter, hintModelId: hint.id, qualityProfiles: [],
            isEligible: model => missingModelCapabilities(model, PLANNING_CAPABILITIES).length === 0 })).model.id, eligible.id);
        await require('../server/services/agent-runtime').runs.cancelAgentRun(run.id, user);
    }
    const scheduleData = { name: goal, goal, modelId: hint.id, modelRouter: 'auto-cost', frequency: 'manual' };
    const plan = await schedules.createAgentSchedule(user, scheduleData);
    assert.equal(plan.model_id, hint.id);
    await schedules.updateAgentSchedule(plan.id, user, { ...scheduleData, modelRouter: 'auto-quality' });
    await assert.rejects(schedules.updateAgentSchedule(plan.id, user, { ...scheduleData, modelRouter: 'fixed' }), { code: 'MODEL_CAPABILITY_REQUIRED' });
});

test('规划初选、故障切换和总结升级均排除未验证候选', async () => {
    const user = { id: 1 };
    const base = { id: 1, status: 'active', model_name: 'fixture', url: 'https://model.example.test', context_window_tokens: 16384 };
    const qualified = { ...base, capability_evidence: Object.fromEntries(PLANNING_CAPABILITIES.map(capability => [
        capability, evidenceRecord(base, capability, { status: 'passed' }, Date.now())
    ])) };
    const unchecked = { ...base, id: 2, context_window_tokens: 32768, input_price_per_million: 0 };
    const currentModel = { ...base, id: 3, context_window_tokens: 4096 };
    const options = { user, candidateModels: [unchecked, { ...qualified, input_price_per_million: 1 }], currentModel,
        isEligible: model => missingModelCapabilities(model, PLANNING_CAPABILITIES).length === 0 };
    assert.equal((await chooseModel({ ...options, strategy: 'auto-cost' })).model.id, qualified.id);
    assert.equal((await pickFailoverModel(options)).id, qualified.id);
    assert.equal((await pickEscalationModel({ ...options, qualityProfiles: [] })).id, qualified.id);
});
