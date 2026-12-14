'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const XLSX = require('@e965/xlsx');
const { randomUUID } = require('node:crypto');
const { execute, queryOne } = require('../server/db/client');
let reply = 'invalid';
const modelCall = test.mock.method(require('../server/services/agent-model'), 'callModelText', async (_model, _messages, options) => {
    if (reply === 'timeout') throw Object.assign(new Error('测试简评请求超时'), { code: 'ETIMEDOUT' });
    if (reply === 'empty') return ' ';
    if (reply === 'truncated') { options.usageRef.truncated = true; return '未完成的简评'; }
    if (reply === 'ok') return JSON.stringify({ note: '已补充解读' });
    return '不符合要求的结构化简评';
});
const { exportResult } = require('../server/services/workflow-result-export');
const { preflightAgentRun } = require('../server/services/agent-preflight');
const { getRunForUser, getRunDetailForUser } = require('../server/services/agent-runs');

function templates() {
    let api;
    vm.runInNewContext(fs.readFileSync(require.resolve('../client/chat/workflow-product-templates.js'), 'utf8'),
        { window: { Pivot: { registerModule: (_, value) => { api = value; } } } });
    return api;
}

async function fixture() {
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,username,role,status", [randomUUID()]);
    const server = await queryOne("INSERT INTO mcp_servers(user_id,name,base_url,status,config,created_at,updated_at) VALUES (?,'月报汇总','pivot-data://local','active','{}',now(),now()) RETURNING *", [user.id]);
    await require('../server/services/mcp-client').refreshMcpTools(server, user);
    const tool = 'mcp.' + server.id + '.data.monthly_summary';
    const tools = await require('../server/services/agent-tool-catalog').formatToolList(user);
    assert.equal(tools.find(item => item.name === tool)?.serverType, 'data');
    const rows = [{ region: '华东', amount: '100' }, { region: '华南', amount: '180' }, { region: '华东', amount: '20' }];
    return { user, tool, dagInputs: { rows, month: '2026-11', currency: 'CNY', firstRows: 0 } };
}

async function settled(id, user) {
    const deadline = Date.now() + 90_000;
    let run;
    while (Date.now() < deadline) {
        run = await getRunForUser(id, user);
        if (['completed', 'partial', 'failed', 'error', 'needs_input', 'awaiting_commit', 'approval_required'].includes(run.status)) {
            return getRunDetailForUser(id, user);
        }
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.fail(`月报运行未能及时结束，最后状态为 ${run?.status || '未知'}`);
}

async function verifyTable(user, detail) {
    const { run, dagNodes } = detail;
    const row = dagNodes.find(n => n.node_key === 'table');
    assert.equal(row?.delivery?.allowed, true, JSON.stringify([row?.delivery, detail.transactions?.map(t => [t.status, t.effects?.length, t.verification?.hardFailures]), dagNodes.map(n => [n.node_key, n.status, n.error_message])]));
    const result = await exportResult(user, run.id, 'table', 'xlsx');
    const wb = XLSX.read(result.buffer, { type: 'buffer' });
    const data = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
    assert.deepEqual(data.map(item => [item.region, item.sum]), [['华东', 120], ['华南', 180]]);
    assert.match(run.final_answer, /300/);
    assert.equal((await exportResult(user, run.id, 'table', 'csv')).rowCount, 2);
    await assert.rejects(exportResult({ id: 99999999 }, run.id, 'table', 'xlsx'), { status: 404 });
}

test('普通账号无模型发布月报，计划校验输入、幂等触发并回读 Excel 和 CSV', async t => {
    const gates = ['PIVOT_MODEL_GATE_AUTHORING', 'PIVOT_MODEL_GATE_WORKFLOW', 'PIVOT_MODEL_GATE_PLANNING'];
    const previous = gates.map(key => process.env[key]);
    gates.forEach(key => { process.env[key] = 'true'; });
    t.after(() => gates.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index];
    }));
    const { user, tool, dagInputs } = await fixture();
    const { schedules } = require('../server/services/agent-runtime');
    const { spec } = templates().instantiate('monthly', '', { tool });
    const goal = '生成地区月度报表';
    const check = await preflightAgentRun(user, { runMode: 'dag', dagSpec: spec, goal, dagInputs });
    assert.deepEqual(check.blockers, []);
    const workflow = await require('../server/services/agent-workflows').createAgentWorkflow(user, { name: goal, dagSpec: spec });
    await require('../server/services/agent-releases').publishWorkflowRelease(workflow.id, user);
    const config = { name: goal, goal, runMode: 'dag', workflowId: workflow.id, workflowVersion: 'published', frequency: 'manual' };
    await assert.rejects(schedules.createAgentSchedule(user, config), { code: 'SCHEDULE_INPUT_INVALID' });
    await assert.rejects(schedules.createAgentSchedule(user, { ...config, dagInputs: { ...dagInputs, rows: [{ region: '华东' }] } }),
        { code: 'SCHEDULE_INPUT_INVALID' });
    const plan = await schedules.createAgentSchedule(user, { ...config, dagInputs });
    const start = () => schedules.runAgentScheduleNow(plan.id, user, { idempotencyKey: 'monthly-summary-1' });
    const run = await start();
    assert.equal((await start()).id, run.id);
    const detail = await settled(run.id, user);
    assert.equal(detail.run.status, 'completed', detail.run.error_message);
    assert.equal(Number(detail.run.total_tokens), 0);
    assert.equal(modelCall.mock.callCount(), 0);
    await verifyTable(user, detail);
});

test('固定版和跟随发布版的月报到期后各派发一次，下个周期继续生成正确表格', async () => {
    const { user, tool, dagInputs } = await fixture();
    const { schedules } = require('../server/services/agent-runtime');
    const { createAgentWorkflow, updateAgentWorkflow } = require('../server/services/agent-workflows');
    const { publishWorkflowRelease } = require('../server/services/agent-releases');
    const { parseJsonObject } = require('../server/services/agent-validators');
    const definition = templates().instantiate('monthly', '', { tool });
    const name = '按月自动派发地区月报';
    const workflow = await createAgentWorkflow(user, { name, dagSpec: definition.spec });
    await publishWorkflowRelease(workflow.id, user);
    const config = { name, goal: name, runMode: 'dag', workflowId: workflow.id,
        frequency: 'cron', cronExpression: '0 9 1 * *', dagInputs };
    const pinned = await schedules.createAgentSchedule(user, { ...config, workflowVersion: 'pin' });
    const following = await schedules.createAgentSchedule(user, { ...config, workflowVersion: 'published' });
    const revised = await updateAgentWorkflow(workflow.id, user, {
        name, expectedVersion: workflow.current_version, dagSpec: definition.spec, description: '月报第二版'
    });
    await publishWorkflowRelease(workflow.id, user);

    const before = modelCall.mock.callCount();
    for (let cycle = 1; cycle <= 2; cycle++) {
        await execute("UPDATE agent_schedules SET next_run_at=NOW()-?::int*INTERVAL '1 minute' WHERE id IN (?,?)", [cycle, pinned.id, following.id]);
        const dispatched = (await Promise.all([schedules.runDueAgentSchedules(), schedules.runDueAgentSchedules()])).flat();
        assert.equal(dispatched.length, 2);
        for (const [plan, version] of [[pinned, workflow.current_version], [following, revised.current_version]]) {
            const run = dispatched.find(item => Number(item.schedule_id) === Number(plan.id));
            assert.ok(run, '到期计划应创建运行');
            const metadata = parseJsonObject(run.metadata);
            assert.equal(metadata.workflowVersion, version);
            assert.ok(metadata.scheduledFor);
            const detail = await settled(run.id, user);
            assert.equal(detail.run.status, 'completed', JSON.stringify(detail.dagNodes.map(node => [node.node_key, node.status, node.error_message])));
            assert.equal(Number(detail.run.total_tokens), 0);
            await verifyTable(user, detail);
            const saved = await queryOne('SELECT last_run_id, next_run_at > NOW() AS future, claim_token FROM agent_schedules WHERE id=?', [plan.id]);
            assert.deepEqual(saved, { last_run_id: run.id, future: true, claim_token: null });
            const count = await queryOne('SELECT COUNT(*)::int AS total FROM agent_runs WHERE schedule_id=? AND user_id=?', [plan.id, user.id]);
            assert.equal(count.total, cycle);
        }
        assert.deepEqual(await schedules.runDueAgentSchedules(), []);
    }
    assert.equal(modelCall.mock.callCount(), before);
});

test('月报计划跟随数据集更新并锁定当次版本，同源正文和表格均可复核', async () => {
    const { user } = await fixture();
    const shared = require('../server/services/data-analysis/shared');
    const datasets = require('../server/services/data-analysis/datasets');
    const { appendIncrementalDataset } = require('../server/services/data-analysis/scalability');
    const { schedules } = require('../server/services/agent-runtime');
    const { createAgentWorkflow } = require('../server/services/agent-workflows');
    const { publishWorkflowRelease } = require('../server/services/agent-releases');
    const { parseJsonObject } = require('../server/services/agent-validators');
    const rows = [{ region: '华东', amount: 100 }, { region: '华南', amount: 180 }];
    const dataset = await datasets.createDatasetFromRows({ user, name: '地区业务数据', rows });
    assert.deepEqual(await queryOne('SELECT source_row_count, source_column_count FROM analysis_datasets WHERE id=?', [dataset.id]), { source_row_count: 2, source_column_count: 2 });
    await execute('UPDATE analysis_datasets SET source_row_count=0,source_column_count=0 WHERE id=?', [dataset.id]);
    const dagInputs = { source: { version: 1, datasetRef: { id: dataset.id, version: dataset.sourceVersion, fields: { region: 'c_1', amount: 'c_2' } } },
        month: '2026-11', currency: 'CNY', firstRows: 0 };
    const { spec } = templates().instantiate('monthly', '', { reference: true });
    const name = '地区月报与更新数据集';
    const workflow = await createAgentWorkflow(user, { name, dagSpec: spec });
    await publishWorkflowRelease(workflow.id, user);
    const base = { name, goal: name, runMode: 'dag', workflowId: workflow.id, workflowVersion: 'published', frequency: 'manual', dagInputs };
    const fixed = await schedules.createAgentSchedule(user, base);
    const follow = await schedules.createAgentSchedule(user, { ...base, followDatasetInput: 'source' });
    await assert.rejects(schedules.createAgentSchedule(user, { ...base, followDatasetInput: 'currency' }), { code: 'SCHEDULE_INPUT_INVALID' });
    const initial = await schedules.runAgentScheduleNow(follow.id, user);
    const first = await settled(initial.id, user);
    assert.equal(first.run.status, 'completed', first.run.error_message);
    assert.match((await exportResult(user, initial.id, 'document', 'md')).buffer.toString(), /280 CNY/);
    const path = require('node:path').join(shared.tempRoot, `${randomUUID()}.csv`);
    const data = 'region,amount\n华东,20\n';
    await fs.promises.writeFile(path, data);
    const update = await appendIncrementalDataset({ user, datasetId: dataset.id, file: { path, originalname: 'append.csv', size: Buffer.byteLength(data) } });
    assert.equal(update.sourceVersion, dataset.sourceVersion + 1);
    assert.equal((await queryOne('SELECT source_row_count FROM analysis_datasets WHERE id=?', [dataset.id])).source_row_count, 3);
    await assert.rejects(schedules.runAgentScheduleNow(fixed.id, user), { code: 'WORKFLOW_TABULAR_SOURCE_INVALID' });
    const next = await schedules.runAgentScheduleNow(follow.id, user);
    const current = await settled(next.id, user);
    assert.equal(current.run.status, 'completed', current.run.error_message);
    assert.equal(parseJsonObject(next.metadata).dagInputs.source.datasetRef.version, update.sourceVersion);
    const document = current.dagNodes.find(node => node.node_key === 'document');
    assert.deepEqual(document.delivery, { allowed: true, issue: '', formats: ['md'] });
    assert.equal(document.output.deliveryEvidence.summaries[0].sourceVersion, update.sourceVersion);
    assert.match((await exportResult(user, next.id, 'document', 'md')).buffer.toString(), /300 CNY/);
    assert.equal(Number(current.run.total_tokens), 0);
    await assert.rejects(exportResult(user, initial.id, 'document', 'md'), { status: 409 });
});

test('可选简评无效或超时保留独立下载，旧流程无明确声明时保持阻断', async () => {
    const { user, tool, dagInputs } = await fixture();
    const { runs } = require('../server/services/agent-runtime');
    const model = await queryOne("INSERT INTO models(user_id,name,url,model_name,status,created_at) VALUES (?,'测试简评','http://localhost:65429/v1/chat/completions','mock-report','active',now()) RETURNING id", [user.id]);
    for (const scenario of ['invalid', 'timeout', 'empty', 'truncated', 'legacy']) {
        reply = scenario;
        const { spec } = templates().instantiate('monthly', model.id, { tool: scenario === 'invalid' ? 'analysis.monthlySummary' : tool, commentary: true });
        const comment = spec.nodes.find(n => n.id === 'comment');
        if (['invalid', 'legacy'].includes(scenario)) comment.input.responseFormat = 'json';
        if (scenario === 'legacy') delete comment.optionalCommentary;
        if (scenario === 'invalid') {
            const preflight = await preflightAgentRun(user, { goal: '生成含简评月报', runMode: 'dag', dagSpec: spec, dagInputs });
            assert.deepEqual(preflight.blockers, []);
            assert.match(preflight.warnings.join(' '), /缺少有效评测证据.*中文问答、JSON/);
        }
        const before = modelCall.mock.callCount();
        const run = await runs.createAgentRun({ user, goal: '生成含简评月报', runMode: 'dag', dagSpec: spec, dagInputs, retryLimit: 0 });
        const detail = await settled(run.id, user);
        assert.equal(detail.run.status, 'partial', detail.run.error_message);
        assert.match(detail.run.final_answer, /简评未生成/);
        assert.equal(modelCall.mock.callCount() - before, comment.input.responseFormat === 'json' ? 2 : 1);
        if (scenario === 'legacy') {
            assert.equal(detail.dagNodes.find(n => n.node_key === 'table').delivery.allowed, false);
            await assert.rejects(exportResult(user, run.id, 'table', 'xlsx'), { status: 409 });
        } else await verifyTable(user, detail);
        if (scenario === 'invalid') {
            reply = 'ok';
            const retry = await runs.rerunAgentDagFromNode(run.id, user, 'comment');
            const retried = await settled(retry.id, user);
            assert.equal(retried.run.status, 'completed', retried.run.error_message);
            assert.match(retried.run.final_answer, /已补充解读/);
            for (const key of ['table', 'summary']) {
                assert.equal(retried.dagNodes.find(n => n.node_key === key).reused_from_run_id, run.id);
            }
            await verifyTable(user, retried);
            const full = await runs.rerunAgentRun(retry.id, user);
            const complete = await settled(full.id, user);
            assert.equal(complete.run.status, 'completed', complete.run.error_message);
            assert.ok(complete.dagNodes.every(node => !node.reused_from_run_id));
            assert.ok(complete.steps.some(step => step.tool_name === 'analysis.monthlySummary'));
            assert.equal(complete.run.metadata.fullRerunFromRunId, retry.id);
            assert.equal(complete.steps.some(step => step.title.startsWith('[快取复用]')), false);
            await verifyTable(user, complete);
        }
    }
});

test('未验证的可选模型进入备用分支，保留地区月报独立表格', async t => {
    const previous = process.env.PIVOT_MODEL_GATE_WORKFLOW;
    process.env.PIVOT_MODEL_GATE_WORKFLOW = 'true';
    t.after(() => { if (previous === undefined) delete process.env.PIVOT_MODEL_GATE_WORKFLOW; else process.env.PIVOT_MODEL_GATE_WORKFLOW = previous; });
    const { user, tool, dagInputs } = await fixture();
    const model = await queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,'未验证简评','http://127.0.0.1:1','unverified','active') RETURNING id", [user.id]);
    const { spec } = templates().instantiate('monthly', model.id, { tool, commentary: true });
    const payload = { goal: '生成含备用解读的地区月报', runMode: 'dag', dagSpec: spec, dagInputs, retryLimit: 0 };
    const preflight = await preflightAgentRun(user, payload);
    assert.deepEqual(preflight.blockers, []);
    assert.match(preflight.warnings.join(' '), /缺少有效评测证据/);
    const before = modelCall.mock.callCount();
    const run = await require('../server/services/agent-runtime').runs.createAgentRun({ ...payload, user });
    const detail = await settled(run.id, user);
    assert.equal(detail.run.status, 'partial', detail.run.error_message);
    assert.equal(modelCall.mock.callCount(), before);
    await verifyTable(user, detail);
});

test('简评模型撤权后普通账号和已绑定的共享计划继续交付，必要模型仍阻断', async () => {
    const { user, dagInputs } = await fixture();
    const { user: receiver } = await fixture();
    receiver.unit = '月报测试部门';
    await execute('UPDATE users SET unit=? WHERE id=?', [receiver.unit, receiver.id]);
    const { createAgentWorkflow, resolveAgentWorkflowVersion } = require('../server/services/agent-workflows');
    const { saveAgentWorkflowDependencyConfiguration } = require('../server/services/agent-workflow-dependencies');
    const { publishWorkflowRelease } = require('../server/services/agent-releases');
    const { schedules } = require('../server/services/agent-runtime');
    const addModel = (ownerId, units = '') => queryOne(`INSERT INTO models(user_id,name,url,model_name,status,allowed_units)
        VALUES (?,'月报简评','http://127.0.0.1:1','monthly-comment','active',?) RETURNING id`, [ownerId, units]);
    const ownerModel = await addModel(user.id);
    const receiverModel = await addModel(null, receiver.unit);
    const { spec } = templates().instantiate('monthly', ownerModel.id, { commentary: true });
    const goal = '简评模型撤权后的地区月报';
    const workflow = await createAgentWorkflow(user, { name: goal, dagSpec: spec, scope: 'shared', allowedUserIds: [receiver.id] });
    await publishWorkflowRelease(workflow.id, user);
    const published = await resolveAgentWorkflowVersion(workflow.id, receiver, 'published');
    const binding = await saveAgentWorkflowDependencyConfiguration(published, receiver, { bindings: { models: { [ownerModel.id]: String(receiverModel.id) } } });
    assert.equal(binding.status, 'ready');
    const options = { name: goal, goal, runMode: 'dag', workflowId: workflow.id, workflowVersion: 'published', frequency: 'manual', dagInputs };
    const plans = await Promise.all([user, receiver].map(account => schedules.createAgentSchedule(account, options)));
    await execute("UPDATE models SET status='disabled' WHERE id=?", [ownerModel.id]);
    await execute('UPDATE models SET allowed_units=? WHERE id=?', ['其他测试部门', receiverModel.id]);
    const before = modelCall.mock.callCount();
    for (const [index, account] of [user, receiver].entries()) {
        const preflight = await preflightAgentRun(account, { ...options, schedule: true });
        assert.deepEqual(preflight.blockers, []);
        assert.match(preflight.warnings.join(' '), /对当前账号不可用.*使用备用说明/);
        const run = await schedules.runAgentScheduleNow(plans[index].id, account);
        const detail = await settled(run.id, account);
        assert.equal(detail.run.status, 'partial', detail.run.error_message);
        const comment = detail.dagNodes.find(node => node.node_key === 'comment');
        assert.equal(comment.status, 'continued_error');
        assert.equal(comment.error_info.fallbackApplied, true);
        assert.match(detail.run.final_answer, /简评未生成/);
        await verifyTable(account, detail);
    }
    const requiredSpec = JSON.parse(JSON.stringify(spec));
    delete requiredSpec.nodes.find(node => node.id === 'comment').optionalCommentary;
    const blocked = await preflightAgentRun(user, { goal, runMode: 'dag', dagSpec: requiredSpec, dagInputs });
    assert.match(blocked.blockers.join(' '), /模型.*对当前账号不可用/);
    assert.equal(modelCall.mock.callCount(), before);
});

test('限定范围的月份和币种随 CSV 交付，撤销账号访问后原下载不可复用', async () => {
    const { user, tool, dagInputs } = await fixture();
    const { spec } = templates().instantiate('monthly', '', { tool });
    const { runs } = require('../server/services/agent-runtime');
    const run = await runs.createAgentRun({ user, goal: '汇总月报前两条', runMode: 'dag', dagSpec: spec,
        dagInputs: { ...dagInputs, firstRows: 2 } });
    const detail = await settled(run.id, user);
    assert.equal(detail.run.status, 'completed');
    assert.match(detail.run.final_answer, /280 CNY/);
    const csv = (await exportResult(user, run.id, 'table', 'csv')).buffer.toString();
    assert.match(csv, /前 2 条/);
    assert.match(csv, /2026-11/);
    assert.match(csv, /CNY/);
    await require('../server/db/client').execute("UPDATE users SET status='disabled' WHERE id=?", [user.id]);
    await assert.rejects(exportResult(user, run.id, 'table', 'xlsx'), e => [403, 409].includes(e.status));
});

test('部分完成月报的真实知识来源撤权后，详情、下载和历史重跑都拒绝交付', async t => {
    const { user, tool, dagInputs } = await fixture();
    const { runs } = require('../server/services/agent-runtime');
    const collection = await queryOne('INSERT INTO knowledge_collections(user_id,name) VALUES (?,?) RETURNING id', [user.id, '月报来源验收']);
    const doc = await queryOne(`INSERT INTO knowledge_docs(user_id,collection_id,name,status,is_enabled,chunk_count,indexed_chunks)
        VALUES (?,?,?,'ready',1,1,1) RETURNING id`, [user.id, collection.id, '核验.txt']);
    const sourceRows = JSON.stringify(dagInputs.rows);
    const chunk = await queryOne('INSERT INTO knowledge_chunks(doc_id,content,chunk_index,char_start,char_end) VALUES (?,?,0,0,?) RETURNING id',
        [doc.id, sourceRows, sourceRows.length]);
    await require('../server/services/knowledge-content').publishLegacyDocumentProjection({ legacyDocId: doc.id, userId: user.id });
    // 固定命中的段落，保留真实资料查询、证据持久化与撤权后的权限复核。
    t.mock.method(require('../server/services/rag-index'), 'debugRetrieveContext', async () => ({
        matches: [{ chunkId: chunk.id, selected: true, score: 1 }]
    }));
    const model = await queryOne(`INSERT INTO models(user_id,name,url,model_name,status)
        VALUES (?,'测评简评','http://localhost:65429/v1/chat/completions','mock-report','active') RETURNING id`, [user.id]);
    const { spec } = templates().instantiate('monthly', model.id, { tool, commentary: true });
    spec.nodes.unshift({ id: 'source', tool: 'rag.search', input: { query: '本月地区业务记录', collectionIds: [Number(collection.id)] } });
    const rows = spec.nodes.find(node => node.id === 'rows');
    rows.dependsOn = ['source'];
    rows.input.defaultValue = '{{nodes.source.output.matches.0.content}}';
    const { rows: _rows, ...inputs } = dagInputs;
    reply = 'timeout';
    const run = await runs.createAgentRun({ user, goal: '带来源依据的地区月报', runMode: 'dag', dagSpec: spec, dagInputs: inputs, retryLimit: 0 });
    const detail = await settled(run.id, user);
    assert.equal(detail.run.status, 'partial', JSON.stringify(detail.dagNodes.map(node => [node.node_key, node.status, node.error_message])));
    const { inspectRunKnowledgeAccess } = require('../server/services/knowledge-run-access');
    const access = await inspectRunKnowledgeAccess(run.id, user);
    assert.equal(access.current, true);
    assert.ok(access.knowledgeEvidence.sources.some(source => Number(source.chunkId) === Number(chunk.id)));
    await verifyTable(user, detail);

    await execute('UPDATE knowledge_docs SET is_enabled=0 WHERE id=? AND user_id=?', [doc.id, user.id]);
    const revoked = await getRunDetailForUser(run.id, user);
    assert.equal(revoked.knowledgeAccess.current, false);
    assert.deepEqual(revoked.dagNodes, []);
    for (const format of ['xlsx', 'csv']) {
        await assert.rejects(exportResult(user, run.id, 'table', format), { code: 'WORKFLOW_EXPORT_INCOMPLETE' });
    }
    const before = modelCall.mock.callCount();
    const rejectRecovery = { code: 'KNOWLEDGE_SOURCE_UNAVAILABLE', status: 403 };
    await assert.rejects(runs.rerunAgentDagFromNode(run.id, user, 'comment'), rejectRecovery);
    await assert.rejects(runs.rerunAgentRun(run.id, user), rejectRecovery);
    await assert.rejects(runs.resumeAgentRun(run.id, user), rejectRecovery);
    assert.equal(modelCall.mock.callCount(), before);
    const descendants = await queryOne('SELECT COUNT(*)::int AS total FROM agent_runs WHERE parent_run_id=?', [run.id]);
    assert.equal(descendants.total, 0);
});

test('普通工作流对话专属工具在预检和接纳时均被阻断', async () => {
    const { user } = await fixture();
    const { runs } = require('../server/services/agent-runtime');
    for (const tool of ['chat_document.ocr', 'chat_document.pdf', 'official_writing.create']) {
        const input = { user, goal: '检查对话应用范围', runMode: 'dag', dagSpec: { nodes: [{ id: 'step', title: '附件步骤', tool, input: {} }] } };
        const check = await preflightAgentRun(user, input);
        assert.equal(check.status, 'blocked');
        assert.match(check.blockers.join(' '), /附件步骤.*对话/);
        await assert.rejects(runs.createAgentRun(input), /附件步骤.*对话/);
    }
});

test('共享月报绑定接收者自己的数据处理服务，不能用其他操作替代，重新发布后需再确认', async () => {
    const owner = await fixture(), receiver = await fixture();
    const { createAgentWorkflow, updateAgentWorkflow, resolveAgentWorkflowVersion } = require('../server/services/agent-workflows');
    const { publishWorkflowRelease } = require('../server/services/agent-releases');
    const { saveAgentWorkflowDependencyConfiguration, resolveAgentWorkflowDependencyBindings } = require('../server/services/agent-workflow-dependencies');
    const { spec } = templates().instantiate('monthly', '', { tool: owner.tool });
    const definition = { name: '共享月报', scope: 'shared', allowedUserIds: [receiver.user.id], dagSpec: spec };
    const workflow = await createAgentWorkflow(owner.user, definition);
    await publishWorkflowRelease(workflow.id, owner.user);
    const published = () => resolveAgentWorkflowVersion(workflow.id, receiver.user, 'published');
    const initial = await published();
    const bind = target => saveAgentWorkflowDependencyConfiguration(initial, receiver.user, { tools: { [owner.tool]: target } });
    await assert.rejects(bind('workflow.template'), /地区月报/);
    await bind(receiver.tool);
    const bound = await resolveAgentWorkflowDependencyBindings(initial, receiver.user);
    assert.equal(bound.dagSpec.nodes.find(n => n.id === 'summary').tool, receiver.tool);
    await updateAgentWorkflow(workflow.id, owner.user, { ...definition, expectedVersion: workflow.current_version, description: '新版' });
    await publishWorkflowRelease(workflow.id, owner.user);
    await assert.rejects(resolveAgentWorkflowDependencyBindings(await published(), receiver.user), /重新确认/);
});

test('分组限量不能通过行数组引用丢掉范围提示后生成完整表格', async () => {
    const { user, tool, dagInputs } = await fixture();
    const { runs } = require('../server/services/agent-runtime');
    for (const limit of [{ outputLimit: 1 }, { limit: 2 }]) {
        const dagSpec = { nodes: [
            { id: 'group', tool: tool.replace('monthly_summary', 'group_summary'), input: { rows: '{{inputs.rows}}', groupBy: ['region'], ...limit } },
            { id: 'table', tool: 'workflow.output', dependsOn: ['group'], input: { name: '地区', value: '{{nodes.group.output.structuredContent.rows}}', presentation: 'table' } }
        ] };
        const run = await runs.createAgentRun({ user, goal: '月度分组统计', runMode: 'dag', dagInputs, dagSpec });
        const detail = await settled(run.id, user);
        assert.equal(detail.run.status, 'partial');
        const group = detail.dagNodes.find(n => n.node_key === 'group').output.structuredContent;
        assert.equal(group.coverage.sourceRows, 3);
        assert.deepEqual(group.coverage.limits, [limit.limit ? 'input' : 'output']);
        assert.match(detail.dagNodes.find(n => n.node_key === 'table').error_message,
            limit.limit ? /截断.*3 条中的 2 条/ : /截断.*2 组中的 1 组/);
        await assert.rejects(exportResult(user, run.id, 'table', 'csv'), e => [404, 409].includes(e.status));
    }
});

test('预览最多五百行但成功导出的原始表格仍有第 501 行', async () => {
    const { user } = await fixture();
    const { runs } = require('../server/services/agent-runtime');
    const rows = Array.from({ length: 501 }, (_, i) => ({ region: '地区' + (i + 1), sum: i + 1 }));
    const dagSpec = { nodes: [
        { id: 'rows', tool: 'workflow.input', input: { name: 'rows', type: 'array', required: true } },
        { id: 'table', tool: 'workflow.output', dependsOn: ['rows'], input: { name: '表格', value: '{{inputs.rows}}', presentation: 'table' } }
    ] };
    const run = await runs.createAgentRun({ user, goal: '核对大表下载', runMode: 'dag', dagSpec, dagInputs: { rows } });
    const detail = await settled(run.id, user);
    const table = detail.dagNodes.find(node => node.node_key === 'table');
    assert.equal(table.output.table.truncated, true);
    assert.equal(table.output.table.rows.length, 500);
    assert.equal(table.delivery.allowed, true);
    const file = await exportResult(user, run.id, 'table', 'xlsx');
    const wb = XLSX.read(file.buffer, { type: 'buffer' });
    assert.deepEqual(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]), rows);
});
