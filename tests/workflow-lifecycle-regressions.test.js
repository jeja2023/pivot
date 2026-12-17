'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { query, queryOne, execute } = require('../server/db/client');
const { runs, workflows, triggers } = require('../server/services/agent-runtime');
const { publishWorkflowRelease: publish, rollbackWorkflowRelease: rollback } = require('../server/services/agent-releases');
const { resolveAgentWorkflowVersion, normalizeDagRunInputs } = require('../server/services/agent-workflows');
const { preflightAgentRun } = require('../server/services/agent-preflight');
const { decideWorkflowApprovalRequest, runApprovalTimeouts } = require('../server/services/agent-approval-requests');
const { listRuns } = require('../server/services/agent-runs');

const user = () => queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,username,role,status", [randomUUID()]);
const output = (value, dependsOn = [], id = 'out') => ({ id, tool: 'workflow.output', input: { name: id, value }, dependsOn });
const spec = value => ({ nodes: [output(value)] });
const start = (owner, dagSpec, extra = {}) => runs.createAgentRun({ user: owner, goal: '核对工作流', runMode: 'dag', dagSpec, ...extra });
const requests = run => query('SELECT * FROM agent_approval_requests WHERE run_id = ?', [run.id]);
async function wait(run, expected = 'completed') {
    for (let n = 0; n < 200; n++) {
        const state = await queryOne('SELECT status, final_answer, error_message FROM agent_runs WHERE id = ?', [run.id]);
        if (state.status === expected) return state;
        if (['partial', 'error', 'failed', 'completed', 'needs_input', 'cancelled'].includes(state.status)) assert.fail(JSON.stringify(state));
        await sleep(100);
    }
    assert.fail('等待运行状态超时：' + expected);
}

test('人工审批从真实节点创建，获批后恢复一次，拒绝时不执行下游', async () => {
    const owner = await user(), reviewer = await user();
    const dagSpec = { nodes: [{ id: 'review', tool: 'workflow.approval', input: { title: '核对', approverUserIds: [reviewer.id] } }, output('已交付', ['review'])] };
    const initial = await start(owner, dagSpec);
    await wait(initial, 'awaiting_approval');
    const rows = await requests(initial);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending');
    await decideWorkflowApprovalRequest(rows[0].id, reviewer, { approve: true });
    assert.equal((await wait(initial)).final_answer, '已交付');
    assert.equal((await requests(initial))[0].status, 'approved');
    const retry = await runs.rerunAgentRun(initial.id, owner);
    await wait(retry, 'awaiting_approval');
    const [second] = await requests(retry);
    assert.notEqual(second.id, rows[0].id);
    await decideWorkflowApprovalRequest(second.id, reviewer, { approve: false });
    await wait(retry, 'cancelled');
    assert.equal((await queryOne("SELECT status FROM agent_dag_nodes WHERE run_id=? AND node_key='review'", [retry.id])).status, 'error');
    assert.notEqual((await queryOne("SELECT status FROM agent_dag_nodes WHERE run_id=? AND node_key='out'", [retry.id])).status, 'completed');
});

test('延时唤醒一次，重复扫描和已取消任务不能再次启动下游', async () => {
    const owner = await user();
    const initial = await start(owner, { nodes: [{ id: 'pause', tool: 'workflow.delay', input: { durationMs: 60000 } }, output('到期', ['pause'])] });
    await wait(initial, 'awaiting_approval');
    const expire = run => execute("UPDATE agent_approval_requests SET expires_at=NOW()-INTERVAL '5 seconds' WHERE run_id=?", [run.id]);
    await expire(initial);
    await runApprovalTimeouts();
    await runApprovalTimeouts();
    assert.equal((await wait(initial)).final_answer, '到期');
    assert.deepEqual((await requests(initial)).map(row => row.status), ['completed']);
    const another = await runs.rerunAgentRun(initial.id, owner);
    await wait(another, 'awaiting_approval');
    await runs.cancelAgentRun(another.id, owner);
    await expire(another);
    await runApprovalTimeouts();
    await wait(another, 'cancelled');
});

test('参数边界保留第 51 项、零和布尔假值，超限预检及接纳明确阻断', async () => {
    const owner = await user();
    const values = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['f' + i, i]));
    values.f99 = false;
    const dagSpec = { nodes: [output(['{{inputs.f0}}', '{{inputs.f50}}', '{{inputs.f99}}'])] };
    const run = await start(owner, dagSpec, { dagInputs: values });
    await wait(run);
    const node = await queryOne("SELECT output::jsonb AS result FROM agent_dag_nodes WHERE run_id=? AND node_key='out'", [run.id]);
    assert.deepEqual(node.result.value, [0, 50, false]);
    const dagInputs = { ...values, more: 1 };
    const check = await preflightAgentRun(owner, { runMode: 'dag', goal: '输入边界', dagSpec, dagInputs });
    assert.ok(check.blockers.some(message => message.includes('100')));
    await assert.rejects(start(owner, dagSpec, { dagInputs }), { code: 'WORKFLOW_INPUT_INVALID' });
    assert.throws(() => normalizeDagRunInputs({ a: 1, ' a': 2 }), { status: 422 });
});

test('增量查询未完整返回不推进，换源重设起点，重命名保留水位，旧领取失效', async t => {
    const owner = await user();
    const workflow = await workflows.createAgentWorkflow(owner, { name: '增量查询', dagSpec: spec('完成') });
    await publish(workflow.id, owner);
    const config = (connectionId, initialWatermark) => ({ workflowId: workflow.id, name: '数据源', triggerType: 'database',
        config: { connectionId, query: 'SELECT * FROM orders WHERE id > {{watermark}}', watermarkField: 'id', initialWatermark } });
    const { trigger } = await triggers.createWorkflowTrigger(owner, config('A', '0'));
    t.after(async () => { await triggers.deleteWorkflowTrigger(trigger.id, owner); });
    const read = () => queryOne('SELECT * FROM agent_workflow_triggers WHERE id=?', [trigger.id]);
    async function poll(tool) {
        const token = randomUUID();
        await execute("UPDATE agent_workflow_triggers SET claim_token=?,claim_expires_at=NOW()+INTERVAL '5 minutes' WHERE id=?", [token, trigger.id]);
        return require('../server/services/agent-triggers').pollDatabaseTrigger(await read(), tool);
    }
    assert.deepEqual(await poll(async () => ({ structuredContent: { rows: [{ id: 8 }, { id: 10 }], truncated: true } })), []);
    assert.equal((await read()).watermark, '0');
    assert.deepEqual(await poll(async () => ({ rows: [{}] })), []);
    const [first] = await poll(async () => ({ rows: [{ id: 80 }] }));
    await wait(first);
    await triggers.updateWorkflowTrigger(trigger.id, owner, { ...config('A', '0'), name: '重命名' });
    assert.equal((await read()).watermark, '80');
    assert.deepEqual(await poll(async () => {
        await triggers.updateWorkflowTrigger(trigger.id, owner, config('B', '5'));
        return { rows: [{ id: 99 }] };
    }), []);
    assert.equal((await read()).watermark, '5');
    const [next] = await poll(async (_, input) => {
        assert.match(input.sql, /id > 5$/);
        return { rows: [{ id: 80 }] };
    });
    assert.notEqual(first.id, next.id);
    await wait(next);
});

test('重复发布独立留痕，同秒解析与主记录一致，回退不影响其他当前版本', async () => {
    const owner = await user();
    const { id } = await workflows.createAgentWorkflow(owner, { name: '发布测试', dagSpec: spec('一') });
    const first = await publish(id, owner);
    await workflows.updateAgentWorkflow(id, owner, { name: '发布测试', expectedVersion: 1, dagSpec: spec('二') });
    const second = await publish(id, owner);
    await rollback(first.id, owner);
    assert.equal((await workflows.getAgentWorkflowForUser(id, owner)).published_version, 2);
    const third = await publish(id, owner, { version: 1 });
    assert.notEqual(third.id, first.id);
    assert.equal(Number(third.previous_release_id), Number(second.id));
    await execute('UPDATE agent_workflow_releases SET published_at=NOW() WHERE workflow_id=?', [id]);
    assert.equal((await resolveAgentWorkflowVersion(id, owner, 'published')).version, 1);
    await rollback(third.id, owner);
    assert.equal((await resolveAgentWorkflowVersion(id, owner, 'published')).version, 2);
});

test('共享接收者两种重跑使用原版，显式重算节点不读缓存，换版后拒绝错用', async () => {
    const owner = await user(), receiver = await user();
    const dagSpec = { nodes: [{ id: 'a', tool: 'workflow.template', input: { template: '甲' } }, output('{{nodes.a.output.text}}', ['a'])] };
    const { id } = await workflows.createAgentWorkflow(owner, { name: '共享重跑', scope: 'shared', allowedUserIds: [receiver.id], dagSpec });
    await publish(id, owner);
    const first = await start(receiver, null, { workflowId: id, workflowVersion: 'published' });
    await wait(first);
    const local = await runs.rerunAgentDagFromNode(first.id, receiver, 'a');
    await wait(local);
    const steps = await query('SELECT title FROM agent_steps WHERE run_id=?', [local.id]);
    assert.ok(steps.some(step => step.title.includes('完成 DAG 节点')));
    assert.ok(!steps.some(step => step.title.includes('快取复用')));
    await wait(await runs.rerunAgentRun(first.id, receiver));
    await workflows.updateAgentWorkflow(id, owner, { name: '共享重跑', expectedVersion: 1, dagSpec: spec('新') });
    await publish(id, owner);
    await assert.rejects(runs.rerunAgentRun(first.id, receiver), { status: 409 });
    await workflows.updateAgentWorkflowSharing(id, owner, { scope: 'personal' });
    await assert.rejects(runs.rerunAgentDagFromNode(first.id, receiver, 'a'));
});

test('预期未命中分支不冒充失败，无输出的失败不报告成功', async () => {
    const owner = await user();
    const branch = await start(owner, {
        nodes: [{ id: 'check', tool: 'workflow.condition', input: { value: true, operator: 'is_true' } },
            output('命中', ['check'], 'yes'), output('未命中', ['check'], 'no')],
        edges: [{ from: 'check', to: 'yes', route: 'true' }, { from: 'check', to: 'no', route: 'false' }]
    });
    assert.equal((await wait(branch)).final_answer, '命中');
    const failed = await start(owner, { nodes: [{ id: 'missing', tool: 'workflow.input', input: { name: 'missing', type: 'text', required: true } }] });
    assert.match((await wait(failed, 'partial')).final_answer, /交付未完成/);
});

test('逐项调用的继续、丢弃和空数组均通过真实输出契约', async () => {
    const owner = await user();
    const child = await workflows.createAgentWorkflow(owner, { name: '子流程', dagSpec: spec('{{inputs.item.name}}') });
    await publish(child.id, owner);
    for (const [mode, items, count] of [['continue', [{ name: '甲' }, {}, { name: '乙' }], 3], ['drop', [{ name: '甲' }, {}], 1], ['stop', [], 0]]) {
        const run = await start(owner, { nodes: [{ id: 'each', tool: 'workflow.iteration', input: { workflowId: child.id, items, onItemError: mode } }] });
        await wait(run, items.length ? 'partial' : 'completed');
        const node = await queryOne("SELECT status, output::jsonb AS result FROM agent_dag_nodes WHERE run_id=? AND node_key='each'", [run.id]);
        assert.equal(node.status, 'completed');
        assert.equal(node.result.count, count);
        assert.equal(node.result.errors.length, items.length ? 1 : 0);
        assert.equal(node.result.version, 1);
    }
});

test('列表按授权范围分页，按工作流标识读取历史，不会混入名称相近的运行', async () => {
    const owner = await user(), another = await user();
    const first = await workflows.createAgentWorkflow(owner, { name: '月报', dagSpec: spec('一') });
    const second = await workflows.createAgentWorkflow(owner, { name: '运营月报', dagSpec: spec('二') });
    for (const flow of [first, second]) {
        await publish(flow.id, owner);
        await wait(await start(owner, null, { title: flow.name, workflowId: flow.id, workflowVersion: 'published' }));
    }
    await execute(`INSERT INTO agent_workflows(user_id,name,scope,allowed_user_ids,updated_at,created_at)
        SELECT ?, '其他共享' || n, 'shared', ?, NOW()+INTERVAL '1 hour', NOW() FROM generate_series(1,105) n`, [another.id, String(another.id)]);
    const list = options => workflows.listAgentWorkflows(owner, { ...options, paginated: true });
    assert.equal((await list({})).data.length, 2);
    await execute(`INSERT INTO agent_workflows(user_id,name,scope,updated_at,created_at)
        SELECT ?, '记录' || n, 'personal', NOW()+INTERVAL '1 minute', NOW() FROM generate_series(1,100) n`, [owner.id]);
    const last = await list({ page: 2 });
    assert.equal(last.total, 102);
    assert.equal(last.publishedCount, 2);
    assert.equal(last.data.length, 2);
    assert.equal((await list({ query: '月报' })).total, 2);
    const history = await listRuns(owner, { runType: 'workflow', workflowId: first.id, includePreview: true });
    assert.equal(history.total, 1);
    assert.equal(history.data[0].title, '月报');
});
