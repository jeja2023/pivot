'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { query, queryOne, execute } = require('../server/db/client');
const { createChatFixture } = require('./security-chat/chat-route-harness');
const { createAgentRunFactory } = require('../server/services/agent-runtime/run-creation');
const { createTaskTransaction } = require('../server/services/agent-task-transactions');
const { runs } = require('../server/services/agent-runtime');
const goals = require('../server/services/agent-goals');
const { computeNextGoalRun } = require('../server/services/agent-goal-time');
const { runSourceQuery } = require('../server/services/agent-goal-sources');
const schedules = require('../server/services/agent-schedules');
const triggers = require('../server/services/agent-triggers');
const channels = require('../server/services/agent-channels');
const delivery = require('../server/services/agent-channel-adapters');
const { createAgentWorkflow, updateAgentWorkflow } = require('../server/services/agent-workflows');
const { publishWorkflowRelease } = require('../server/services/agent-releases');
const createRun = createAgentRunFactory({ createTaskTransaction });
const timer = { type: 'timer', frequency: 'daily', timeOfDay: '09:00' };

function fixture(t) {
    const f = createChatFixture({ prefix: 'automation', role: 'user' });
    const { user, modelId } = f;
    goals.configureAgentGoals({ createAgentRun: createRun, executeReadOnlyQuery: runSourceQuery });
    schedules.configureAgentSchedules({ createAgentRun: createRun });
    t.after(async () => {
        for (const table of ['agent_channel_deliveries', 'agent_channel_bindings', 'agent_goals', 'agent_notifications',
            'agent_schedules', 'agent_workflow_triggers', 'agent_workflows', 'mcp_servers']) {
            await execute('DELETE FROM ' + table + ' WHERE user_id = ?', [user.id]);
        }
        f.cleanup();
    });
    const input = { title: '测试目标', goal: '整理合成资料', triggerSpec: timer, authorizationSpec: { modelId }, maxFailures: 2 };
    const make = async overrides => (await goals.createAgentGoal(user, { ...input, ...overrides })).goal;
    const get = goal => goals.getAgentGoal(goal.id, user);
    const due = async (goal, days) => {
        await execute("UPDATE agent_goals SET next_run_at = NOW() - ?::int * INTERVAL '1 day' WHERE id = ?", [days, goal.id]);
        return goals.runDueAgentGoals(1);
    };
    return { user, modelId, make, get, due, input };
}

test('工作日跨周末、时区、周日、固定间隔与夏令时边界', () => {
    const friday = new Date('2026-12-11T18:00:00+08:00');
    for (const day of [11, 12, 13]) assert.equal(computeNextGoalRun({ ...timer, frequency: 'weekdays' },
        '2026-12-' + day + ' 18:00:00'), '2026-12-14 09:00:00');
    assert.equal(computeNextGoalRun(timer, friday, 'UTC'), '2026-12-12 17:00:00');
    assert.equal(computeNextGoalRun({ ...timer, frequency: 'weekly', dayOfWeek: 0 }, friday), '2026-12-13 09:00:00');
    assert.equal(computeNextGoalRun({ ...timer, frequency: 'interval', intervalMinutes: 15 }, friday), '2026-12-11 18:15:00');
    assert.equal(computeNextGoalRun({ ...timer, frequency: 'cron', cronExpression: '0 9 * * 1-5' }, friday, 'UTC'), '2026-12-14 17:00:00');
    assert.equal(computeNextGoalRun({ ...timer, timeOfDay: '02:30' }, '2026-03-08 08:00:00', 'America/New_York'), '2026-03-09 14:30:00');
    assert.equal(computeNextGoalRun({ ...timer, timeOfDay: '01:30' }, '2026-11-01 13:30:00', 'America/New_York'), '2026-11-02 14:30:00');
    assert.throws(() => computeNextGoalRun({ ...timer, frequency: 'cron', cronExpression: '0 8 30 2 *' }), /无法计算/);
});

test('历史工作日缺少下次时间时补到未来，暂停目标保持原状，迁移可以重复执行', async t => {
    const { make, get } = fixture(t);
    const triggerSpec = { ...timer, frequency: 'weekdays' };
    const active = await make({ triggerSpec });
    const paused = await make({ triggerSpec, status: 'paused' });
    await execute('UPDATE agent_goals SET next_run_at = NULL WHERE id = ?', [active.id]);
    const [migration] = require('../server/db/migrations/automation-dispatch');
    const pool = require('../server/db/pg-connection').getPgPool();
    await migration.upPg(pool);
    const next = (await get(active)).nextRunAt;
    assert.ok(Date.parse(next.replace(' ', 'T') + '+08:00') > Date.now());
    await migration.upPg(pool);
    assert.equal((await get(active)).nextRunAt, next);
    assert.equal((await get(paused)).nextRunAt, null);
});

test('调度入队不清空连续运行失败次数，等待原任务时不熔断', async t => {
    const { make, get, due } = fixture(t);
    const goal = await make();
    for (let index = 1; index <= 2; index++) {
        const [run] = await due(goal, 100 - index);
        assert.equal((await get(goal)).lastRunId, run.id);
        await execute("UPDATE agent_runs SET status='failed', error_message='样本故障' WHERE id=?", [run.id]);
        const result = await goals.recordAgentGoalRunOutcome(run.id, 'failure');
        assert.equal(result.failureCount, index);
        assert.equal(result.paused, index === 2);
    }
    assert.equal((await get(goal)).lastError, '样本故障');
    const busy = await make({ kind: 'goal', budgetSpec: { maxRunsPerWindow: 1 } });
    const [first] = await due(busy, 100);
    assert.equal((await due(busy, 99)).length, 0);
    assert.equal((await due(busy, 98)).length, 0);
    const live = await get(busy);
    assert.equal(live.status, 'active');
    assert.equal(live.failureCount + live.dispatchFailures, 0);
    assert.equal(live.lastRunId, first.id);
});

test('领取后改期、暂停或租约过期，接纳事务不留下旧任务', async t => {
    const { user, make, get, due } = fixture(t);
    for (const action of ['edit', 'pause', 'expire']) {
        const goal = await make();
        goals.configureAgentGoals({ createAgentRun: async request => {
            if (action === 'edit') await goals.updateAgentGoal(goal.id, user, { triggerSpec: { ...timer, timeOfDay: '15:10' } });
            if (action === 'pause') await goals.setAgentGoalStatus(goal.id, user, 'paused');
            if (action === 'expire') await execute("UPDATE agent_goals SET claim_expires_at=NOW()-INTERVAL '1 hour' WHERE id=?", [goal.id]);
            return createRun(request);
        } });
        await due(goal, 100);
        const current = await get(goal);
        assert.equal(current.lastRunId, null);
        assert.equal(current.dispatchFailures, 0);
        if (action === 'edit') assert.match(current.nextRunAt, /15:10/);
        if (action === 'pause') assert.equal(current.nextRunAt, null);
        assert.equal((await query("SELECT id FROM agent_runs WHERE metadata->>'goalId'=?", [goal.id])).length, 0);
        await goals.setAgentGoalStatus(goal.id, user, 'deleted');
    }
});

test('入队已经确认后回执异常不改写下一周期', async t => {
    const { make, get, due } = fixture(t);
    const goal = await make();
    goals.configureAgentGoals({ createAgentRun: async request => {
        await createRun(request);
        throw new Error('模拟接纳后回执中断');
    } });
    await due(goal, 100);
    const current = await get(goal);
    assert.ok(current.lastRunId);
    assert.equal(current.dispatchFailures, 0);
    assert.match(current.nextRunAt, /09:00:00/);
});

test('手动运行冷却与重复请求分开处理，重跑重新登记验收', async t => {
    const { user, make, get } = fixture(t);
    const goal = await make({ kind: 'goal' });
    const options = { triggerType: 'manual', triggerKey: randomUUID() };
    const first = await goals.runAgentGoalNow(goal, user, options);
    assert.equal((await goals.runAgentGoalNow(goal, user, options)).id, first.id);
    await assert.rejects(goals.runAgentGoalNow(goal, user, { triggerType: 'manual', triggerKey: randomUUID() }), /冷却/);
    await execute("UPDATE agent_runs SET status='failed' WHERE id=?", [first.id]);
    await goals.recordAgentGoalRunOutcome(first.id, 'failure');
    const lifecycle = require('../server/services/agent-runtime/run-lifecycle').createRunLifecycle({
        ...require('../server/services/agent-validators'), getRunForUser: require('../server/services/agent-runs').getRunForUser,
        getRunMetadata: require('../server/services/agent-runtime/metadata').getRunMetadata, isChatAgentRun: () => false, createAgentRun: createRun
    });
    const retry = await lifecycle.rerunAgentRun(first.id, user);
    assert.equal((await get(goal)).lastRunId, retry.id);
    await execute("UPDATE agent_runs SET status='completed' WHERE id=?", [retry.id]);
    await execute("INSERT INTO agent_verifications(id,run_id,user_id,outcome_status) VALUES (?,?,?,'verified')", [retry.id, retry.id, user.id]);
    await goals.recordAgentGoalRunOutcome(retry.id, 'success');
    assert.equal((await get(goal)).status, 'completed');
});

test('Webhook 预览不需要正式接入信息，改标题保留原配置', async t => {
    const { user, input } = fixture(t);
    const data = { ...input, triggerSpec: { type: 'webhook' } };
    const preview = await goals.previewAgentGoal(user, data);
    assert.equal(preview.metadata.source, 'goal_preview');
    const { goal } = await goals.createAgentGoal(user, data);
    const changed = await goals.updateAgentGoal(goal.id, user, { title: '新目标名称', triggerSpec: { type: 'webhook' } });
    assert.deepEqual(changed.triggerSpec, goal.triggerSpec);
    const timerGoal = (await goals.createAgentGoal(user, input)).goal;
    let issued;
    const switched = await goals.updateAgentGoal(timerGoal.id, user, { triggerSpec: { type: 'webhook' } }, { onWebhookCreated: token => { issued = token; } });
    assert.ok(issued);
    assert.equal(switched.triggerSpec.tokenHash, goals.hashGoalToken(issued));
});

test('站内目标不广播到其他渠道，暂停停止投递，恢复后仅投递一次', async t => {
    const { user, make } = fixture(t);
    const binding = await channels.createAgentChannel(user, { channelType: 'web', channelKey: 'local' });
    const goal = await make();
    await goals.runAgentGoalNow(goal, user, { triggerType: 'manual' });
    assert.equal((await delivery.listChannelDeliveriesForUser(user)).length, 0);
    const other = await channels.createAgentChannel(user, { channelType: 'web', channelKey: 'another' });
    const selected = await make({ kind: 'monitor', authorizationSpec: { modelId: goal.authorizationSpec.modelId, deliveryBindingIds: [other.id] } });
    for (let index = 0; index < 2; index++) {
        const item = await goals.runAgentGoalNow(selected, user, { triggerType: 'timer', triggerKey: randomUUID() });
        await execute("UPDATE agent_runs SET status='completed',final_answer='同一结果' WHERE id=?", [item.id]);
        const sent = await goals.deliverGoalRunResult(item.id);
        assert.equal(sent.length, index === 0 ? 1 : 0);
        if (sent.length) assert.equal(sent[0].binding_id, other.id);
    }
    const rec = await delivery.enqueueChannelDelivery(user, { bindingId: binding.id, eventType: 'goal.result', sourceId: 'a', body: '测试' });
    await channels.updateAgentChannel(binding.id, user, { status: 'paused' });
    assert.equal(await delivery.deliverChannelDelivery(rec.id), null);
    await assert.rejects(delivery.retryChannelDeliveryForUser(rec.id, user), /渠道已停用/);
    await channels.updateAgentChannel(binding.id, user, { status: 'active' });
    assert.equal((await delivery.deliverChannelDelivery(rec.id)).status, 'delivered');
    assert.equal(await delivery.deliverChannelDelivery(rec.id), null);
    const another = await delivery.enqueueChannelDelivery(user, { bindingId: binding.id, sourceId: 'b', body: '测试' });
    await channels.deleteAgentChannel(binding.id, user);
    assert.equal((await queryOne('SELECT status FROM agent_channel_deliveries WHERE id=?', [another.id])).status, 'dead_letter');
});

test('真实只读连接按水位轮询并保留进度，受控目录支持相对路径', async t => {
    const { user, make, get, due } = fixture(t);
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pivot-test-goals-'));
    const previous = { MCP_SQLITE_ROOTS: process.env.MCP_SQLITE_ROOTS, AGENT_GOAL_FILE_ROOTS: process.env.AGENT_GOAL_FILE_ROOTS };
    process.env.MCP_SQLITE_ROOTS = dir;
    process.env.AGENT_GOAL_FILE_ROOTS = dir;
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value == null) delete process.env[key];
            else process.env[key] = value;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    fs.mkdirSync(path.join(dir, '来源'));
    const source = path.join(dir, '来源', '记录.txt');
    fs.writeFileSync(source, '样本');
    fs.utimesSync(source, new Date(0), new Date(0));
    const file = await make({ triggerSpec: { type: 'file', directory: '来源' } });
    const [run] = await due(file, 100);
    assert.equal(run.metadata.triggerInputs.fileName, '记录.txt');
    await assert.rejects(make({ triggerSpec: { type: 'file', directory: '不存在' } }), /不存在/);
    await goals.setAgentGoalStatus(file.id, user, 'paused');
    const dbPath = path.join(dir, 'sample.db');
    const db = new (require('better-sqlite3'))(dbPath);
    try { db.exec('CREATE TABLE orders (id INTEGER);INSERT INTO orders(id) VALUES (5),(9)'); } finally { db.close(); }
    const { capture, activate } = require('../server/services/tool-catalog-releases');
    const server = await queryOne("INSERT INTO mcp_servers(user_id,name,base_url,status) VALUES (?,'测试库','pivot-db://connection/1','active') RETURNING id,name", [user.id]);
    await execute("INSERT INTO mcp_database_connections(mcp_server_id,user_id,database_type,database_name,options,status,created_at,updated_at) VALUES (?,?,'sqlite',?,'{}','active',now(),now())", [server.id, user.id, dbPath]);
    const tools = require('../server/services/database-mcp').listDatabaseConnectionMcpTools({ database_type: 'sqlite', database_name: dbPath, max_rows: 100 });
    const release = await capture({ server, tools, user });
    await activate(server.id, release.release.id, user);
    const triggerSpec = { type: 'database', connectionId: String(server.id), query: 'SELECT id FROM orders WHERE id > {{watermark}} ORDER BY id', watermark: '0', watermarkField: 'id' };
    await assert.rejects(make({ triggerSpec: { ...triggerSpec, connectionId: '' } }), /连接/);
    const goal = await make({ triggerSpec });
    const [batch] = await due(goal, 100);
    const state = await get(goal);
    assert.equal(state.lastError, '');
    assert.equal(state.triggerSpec.watermark, '9');
    assert.equal(batch.metadata.triggerInputs.rows.length, 2);
    const updated = await goals.updateAgentGoal(goal.id, user, { title: '新名称', triggerSpec: { type: 'database', query: triggerSpec.query } });
    assert.equal(updated.triggerSpec.watermark, '9');
    assert.equal((await due(updated, 99)).length, 0);
});

test('计划保存、预检和跟随发布版的调度都校验实际输入，重试次数保留零', async t => {
    const { user, modelId } = fixture(t);
    const spec = name => ({ nodes: [{ id: 'input', tool: 'workflow.input', input: { name, type: 'number', required: true } },
        { id: 'output', tool: 'workflow.output', input: { name: 'result', value: '{{inputs.' + name + '}}' }, dependsOn: ['input'] }] });
    const free = { name: '零重试', goal: '整理测试资料', modelId, retryLimit: 0 };
    const plan = await schedules.createAgentSchedule(user, free);
    const saved = await schedules.updateAgentSchedule(plan.id, user, { ...free, status: 'active' });
    assert.equal(JSON.parse(saved.run_config).retryLimit, 0);
    const workflow = await createAgentWorkflow(user, { name: '输入版本', dagSpec: spec('old') });
    await publishWorkflowRelease(workflow.id, user);
    const data = { name: '测试计划', goal: '执行测试工作流', runMode: 'dag', workflowId: workflow.id, workflowVersion: 'published', schedule: true };
    await assert.rejects(schedules.createAgentSchedule(user, data), { code: 'SCHEDULE_INPUT_INVALID' });
    const result = await require('../server/services/agent-preflight').preflightAgentRun(user, { ...data, dagInputs: { old: '不可用' } });
    assert.equal(result.status, 'blocked');
    const valid = await schedules.createAgentSchedule(user, { ...data, dagInputs: { old: 0 } });
    await updateAgentWorkflow(workflow.id, user, { name: workflow.name, dagSpec: spec('new'), expectedVersion: workflow.current_version });
    await publishWorkflowRelease(workflow.id, user);
    schedules.configureAgentSchedules({ createAgentNotification: async () => null });
    await execute("UPDATE agent_schedules SET next_run_at=NOW()-INTERVAL '1 year' WHERE id=?", [valid.id]);
    await schedules.runDueAgentSchedules(1);
    const rejected = await queryOne('SELECT status,last_error FROM agent_schedules WHERE id=?', [valid.id]);
    assert.equal(rejected.status, 'paused');
    assert.match(rejected.last_error, /new/);
});

test('轮询超过五十个来源仍能覆盖尾部，重复推送只计一次且重放保留大批数据', async t => {
    const { user } = fixture(t);
    const workflow = await createAgentWorkflow(user, { name: '轮询工作流',
        dagSpec: { nodes: [{ id: 'out', tool: 'workflow.output', input: { name: 'result', value: 'ok' } }] } });
    await publishWorkflowRelease(workflow.id, user);
    const other = fixture(t).user;
    const older = await createAgentWorkflow(other, { name: '先创建的来源',
        dagSpec: { nodes: [{ id: 'out', tool: 'workflow.output', input: { name: 'result', value: 'ok' } }] } });
    await publishWorkflowRelease(older.id, other);
    await execute(`INSERT INTO agent_workflow_triggers(user_id,workflow_id,name,trigger_type,status,config_json)
        SELECT ?,?, '测试'||i,'database','active',json_build_object('connectionId', i::text)::text FROM generate_series(1,50) i`, [other.id, older.id]);
    await triggers.createWorkflowTrigger(user, { name: '最后一个来源', workflowId: workflow.id, triggerType: 'database',
        config: { connectionId: '51', query: 'SELECT id FROM orders WHERE id > {{watermark}}', initialWatermark: '0' } });
    const seen = new Set();
    for (let i = 0; i < 2; i++) await triggers.runDuePollingTriggers({ executeTool: async (_name, input) => {
        seen.add(input.connectionId);
        return { rows: [] };
    } });
    assert.ok(seen.has('51'));
    const { token, trigger } = await triggers.createWorkflowTrigger(user, { name: '回调测试', workflowId: workflow.id, triggerType: 'webhook' });
    let notices = 0;
    triggers.configureAgentTriggers({ createAgentRun: createRun, createAgentNotification: async () => { notices++; } });
    const payload = { rows: Array.from({ length: 55 }, (_, id) => ({ id, text: '记录'.repeat(60) })) };
    const push = () => triggers.dispatchWebhookTrigger(token, payload, { idempotencyKey: 'orders' });
    const [one, two] = await Promise.all([push(), push()]);
    assert.equal(one.runId, two.runId);
    assert.equal(notices, 1);
    assert.equal(Number((await queryOne('SELECT trigger_count FROM agent_workflow_triggers WHERE id=?', [trigger.id])).trigger_count), 1);
    const events = await triggers.listWorkflowTriggerEvents(trigger.id, user);
    assert.deepEqual(events.map(row => row.status).sort(), ['deduplicated', 'dispatched']);
    const replay = await triggers.replayWorkflowTriggerEvent(events[0].id, user);
    assert.deepEqual(replay.run.metadata.dagInputs.payload, payload);
    await execute("UPDATE agent_runs SET metadata=jsonb_set(metadata, '{dagInputs}', '{}'::jsonb) WHERE id=?", [one.runId]);
    await assert.rejects(triggers.replayWorkflowTriggerEvent(events[0].id, user), /完整输入不可用/);
});

test('终态率包含取消和失败，目标保留期只移除到期记录', async t => {
    const { user, modelId, make } = fixture(t);
    const goal = await make({ triggerSpec: { type: 'manual' }, authorizationSpec: { modelId, resultRetentionDays: 1 } });
    const list = [];
    for (const status of ['completed', 'failed', 'cancelled']) {
        const run = await goals.runAgentGoalNow(goal, user, { triggerType: 'manual', triggerKey: randomUUID() });
        list.push(run.id);
        await execute('UPDATE agent_runs SET status=?,completed_at=NOW() WHERE id=?', [status, run.id]);
    }
    const quality = await require('../server/services/agent-quality').getAgentQualityDashboard(user);
    assert.equal(quality.runs.executionCompletionRate, 1);
    await execute("UPDATE agent_runs SET completed_at=NOW()-INTERVAL '2 days' WHERE id=?", [list[0]]);
    await require('../server/services/agent-goal-retention').expireGoalResults(runs.softDeleteAgentRun);
    const remaining = await query('SELECT id FROM agent_runs WHERE user_id=? AND deleted_at IS NULL', [user.id]);
    assert.deepEqual(remaining.map(row => row.id).sort(), list.slice(1).sort());
});
