'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { executeDataProcessingTool } = require('../server/services/builtin-mcp-data');
const { exportResult } = require('../server/services/workflow-result-export');
const { normalizeDagSpec } = require('../server/services/agent-validators');
const { inspectDagContracts } = require('../server/services/agent-dag-contracts');

const rows = [{ region: '华东', amount: 100 }, { region: '华南', amount: 180 }, { region: '华东', amount: 20 }];
const report = (input = {}) => executeDataProcessingTool({}, 'data.monthly_summary',
    { rows, month: '2026-11', currency: 'CNY', ...input });

test('月报逐行核对金额，零与缺失分开，明确限定范围时分组与总额使用同一批输入', () => {
    const all = report();
    assert.deepEqual(all.rows.map(row => [row.region, row.sum]), [['华东', 120], ['华南', 180]]);
    assert.equal(all.total, 300);
    assert.equal(all.coverage.includedRows, 3);
    assert.equal(all.coverage.sourceRows, 3);
    const sample = report({ firstRows: 2 });
    assert.equal(sample.total, 280);
    assert.equal(sample.coverage.includedRows, 2);
    assert.equal(sample.coverage.sourceRows, 3);
    assert.match(sample.summary, /前 2/);
    assert.match(sample.rows[0].scope, /前 2/);
    assert.equal(report({ rows: [{ region: '华东', amount: 0 }] }).total, 0);
    for (const amount of [null, '', ' ', undefined, '缺失', '5元', '12,34', true, 1.2]) {
        assert.throws(() => report({ rows: [rows[0], { region: '华南', amount }] }), /第 2 行.*金额/);
    }
    assert.equal(report({ rows: ['0.1', '0.2', '-1,000.00'].map(amount => ({ region: '甲', amount })) }).total, -999.7);
    assert.equal(report({ rows: [{ region: '甲', amount: '0.1' }, { region: '乙', amount: '0.2' }] }).total, 0.3);
    assert.equal(report({ rows: [{ region: '甲', amount: '9007199254740993.67' }] }).total, '9007199254740993.67');
});

test('月报拒绝跨期、无效日期、不同币种、空地区及重复业务编号', () => {
    for (const extra of [{ date: '2026-10-31' }, { date: '2026-11-31' }, { currency: 'USD' }, { region: '' }]) {
        assert.throws(() => report({ rows: [{ ...rows[0], ...extra }] }), /第 1 行/);
    }
    assert.throws(() => report({ rows: rows.map(row => ({ ...row, id: '重复' })) }), /重复/);
    assert.throws(() => report({ month: '2026-13' }), /月份/);
    assert.throws(() => report({ currency: '' }), /币种/);
    assert.throws(() => report({ rows: [{ ...rows[0], id: 'a' }, rows[1]] }), /第 2 行.*编号/);
    assert.throws(() => report({ rows: [{ ...rows[0], date: '2026-11-01' }, rows[1]] }), /第 2 行.*日期/);
    assert.throws(() => report({ rows: [{ ...rows[0], currency: 'CNY' }, rows[1]] }), /第 2 行.*币种/);
    assert.throws(() => report({ rows: [{ ...rows[0], amount: '0.0000000000001' }] }), /12 位/);
    assert.throws(() => report({ firstRows: -1 }), /范围/);
    assert.throws(() => report({ rows: [] }), /记录/);
    assert.throws(() => report({ rows: Array(5001).fill(rows[0]) }), /5000/);
    assert.equal(report({ rows: Array(5000).fill(rows[0]) }).total, 500000);
});

function fixture() {
    const spec = { nodes: [
        { id: 'source', tool: 'mcp.1.data.group_summary', input: {}, dependsOn: [] },
        { id: 'note', tool: 'agent.llm', input: { model: '1', prompt: '解释汇总' }, optionalCommentary: true,
            dependsOn: ['source'], onError: 'fallback', fallbackOutput: { text: '简评未生成' } },
        { id: 'out', tool: 'workflow.output', input: { value: '{{nodes.source.output.structuredContent.rows}}' }, dependsOn: ['source'] }
    ] };
    const run = { id: 'r', run_mode: 'dag', status: 'partial', metadata: { dagSpec: spec, taskTransactionId: 'tx' } };
    const nodes = spec.nodes.map(n => ({ node_key: n.id, tool_name: n.tool, depends_on: n.dependsOn,
        status: 'completed', contract_status: 'valid', output: { structuredContent: { rows } } }));
    Object.assign(nodes[1], { status: 'continued_error', contract_status: 'invalid', error_info: { fallbackApplied: true } });
    nodes[2].output = { name: 'table', format: 'json', presentation: 'table', value: rows, table: { truncated: true } };
    const tx = { id: 'tx', runId: 'r', status: 'partial', effects: [], verification: { outcomeStatus: 'partial', hardFailures: [] } };
    const deps = { runs: { getRunForUser: async () => run, listDagNodes: async () => nodes,
        getDagNodeCompleteOutputForUser: async () => ({ complete: true, status: 'completed', output: nodes[2].output }) },
        getTransaction: async () => tx, assertAccess: async () => {} };
    return { run, nodes, spec, tx, deps, download: () => exportResult({ id: 7 }, 'r', 'out', 'xlsx', deps) };
}

test('通用流程上游限量即使投影只剩行数组，仍不能交付为完整结果', async () => {
    for (const flags of [{ limitApplied: true }, { hasMore: true }, { complete: false }, { truncated: true }]) {
        const f = fixture();
        f.run.status = 'completed';
        f.nodes[1].status = 'completed';
        Object.assign(f.nodes[0].output.structuredContent, flags);
        await assert.rejects(f.download, { code: 'WORKFLOW_EXPORT_INCOMPLETE' });
    }
});

test('仅显式可选且独立的简评失败可以保留表格，下载后仍复核来源', async () => {
    const f = fixture();
    assert.equal((await f.download()).rowCount, 3);
    f.deps.assertAccess = async () => { throw new Error('来源已撤销'); };
    await assert.rejects(f.download, /来源已撤销/);
    for (const change of [
        x => { delete x.spec.nodes[1].optionalCommentary; },
        x => { x.nodes[1].error_info = {}; },
        x => { x.spec.nodes[2].dependsOn.push('note'); },
        x => { x.spec.nodes[2].input = { x: [{ y: '{{?nodes.note.output.text}}' }] }; },
        x => { x.spec.nodes[2].input = { x: '{{node.note.output.text ?? "无"}}' }; },
        x => { x.spec.edges = [{ from: 'note', to: 'out', route: 'true' }]; },
        x => { x.spec.nodes[0].dependsOn.push('note'); },
        x => { x.spec.nodes[0].tool = x.nodes[0].tool_name = 'workflow.approval'; },
        x => { x.spec.nodes[0].tool = x.nodes[0].tool_name = 'workflow.subworkflow'; },
        x => { x.nodes[0].output = { __partial: true }; },
        x => { x.nodes[0].contract_status = 'unchecked'; },
        x => { x.run.status = 'cancelled'; },
        x => { x.run.metadata.pendingApproval = { key: 'waiting' }; },
        x => { x.spec.nodes[2].when = { source: 'nodes.note.output.text' }; },
        x => { x.tx.status = 'awaiting_commit'; },
        x => { x.tx.effects.push({ status: 'executing' }); },
        x => { x.tx.verification.hardFailures.push('required_artifact'); },
        x => { x.run.metadata = {}; },
        x => { x.nodes[0].reused_from_run_id = 'old'; },
        x => { x.nodes[0].status = 'waiting_approval'; },
        x => { x.nodes[0].output.structuredContent.limitApplied = true; }
    ]) {
        const changed = fixture(); change(changed);
        await assert.rejects(changed.download, e => e.status === 409);
    }
});

test('上游范围检查能追到间接引用、条件和缓存，不把展示预览行数当成数据缺失', () => {
    const { assertCompleteInputs, incompleteData } = require('../server/services/workflow-delivery');
    const spec = { nodes: [
        { id: 'source', tool: 'data.group_summary' },
        { id: 'format', tool: 'workflow.template', input: { template: '{{nodes.source.output.rows}}' } },
        { id: 'out', tool: 'workflow.output', dependsOn: ['format'] }
    ] };
    const states = new Map([
        ['source', { status: 'completed', cached: true, output: { structuredContent: { limitApplied: true, rows } } }],
        ['format', { status: 'completed', output: '已格式化' }]
    ]);
    assert.throws(() => assertCompleteInputs(spec.nodes[2], spec, states), { code: 'WORKFLOW_EXPORT_INCOMPLETE' });
    assert.throws(() => assertCompleteInputs({ tool: 'workflow.output', when: { source: 'nodes.source.output.status' } }, spec, states), /截断/);
    assert.doesNotThrow(() => assertCompleteInputs({ tool: 'workflow.output', input: { value: rows } }, spec, states));
    assert.equal(incompleteData({ presentation: 'table', table: { truncated: true }, value: rows }), false);
    const monthly = report();
    assert.equal(incompleteData(monthly), false);
    monthly.rows.pop();
    assert.equal(incompleteData(monthly), true);
});

test('普通工作流不能配置对话专属工具，只有文字简评允许显式声明为可选', () => {
    for (const name of ['chat_document.ocr', 'chat_document.pdf', 'official_writing.create']) {
        const spec = { nodes: [{ id: 'a', title: '测试步骤', tool: name, input: {} }] };
        assert.match(inspectDagContracts(spec, [{ name }]).blockers.join(' '), /测试步骤.*对话/);
    }
    for (const tool of ['workflow.approval', 'agent.http', 'workflow.output']) {
        assert.throws(() => normalizeDagSpec({ nodes: [{ id: 'x', tool, optionalCommentary: true }] }), /可选/);
    }
    assert.equal(normalizeDagSpec(fixture().spec).nodes[1].optionalCommentary, true);
    const compiled = require('../server/services/agent-trace-compiler').compileTraceToWorkflow([
        { tool_name: 'chat_document.pdf', input_payload: { operation: 'merge' } },
        { tool_name: 'workflow.template', input_payload: { template: '文本' } }
    ]);
    assert.deepEqual(compiled.excludedTools, ['chat_document.pdf']);
    assert.deepEqual(compiled.nodes.map(node => node.tool), ['workflow.template']);
});

test('工具目录与运行范围拒绝缺失的原始消息及无人值守的本机交互', async () => {
    const { assertWorkflowTools, runToolIssue } = require('../server/services/workflow-tool-scope');
    const { normalizeToolContract } = require('../server/services/agent-contracts');
    const { executeToolByName } = require('../server/services/agent-tool-runtime');
    const source = { name: 'chat.read_source' };
    const run = { metadata: { chatBridge: {} } };
    assert.match(runToolIssue(source, run, run.metadata), /原始消息/);
    await assert.rejects(executeToolByName(source.name, {}, { id: 7 }, [source], { run }), { code: 'WORKFLOW_CHAT_CONTEXT_REQUIRED' });
    run.metadata.chatBridge.userMessageId = 2;
    assert.equal(runToolIssue(source, run, run.metadata), '');
    const local = { name: 'mcp.0.workspace.read', source: 'mcp', localDevice: { online: false } };
    assert.deepEqual(normalizeToolContract(local).executionScope.requiredContexts, ['online_local_device', 'human_interaction']);
    assert.match(runToolIssue(local, run, run.metadata), /在线/);
    assert.throws(() => assertWorkflowTools({ nodes: [{ tool: local.name }] }, 'unattended_schedule'), { code: 'WORKFLOW_LOCAL_CONTEXT_REQUIRED' });
    assert.doesNotThrow(() => assertWorkflowTools({ nodes: [{ tool: 'mcp.0.db.query' }] }, 'unattended_schedule'));
    assert.match(runToolIssue(local, { run_mode: 'dag' }, { source: 'trigger' }), /需要本机用户交互/);
    await assert.rejects(executeToolByName(local.name, {}, { id: 7 }, [local], { run: { schedule_id: 2 } }), { code: 'WORKFLOW_LOCAL_CONTEXT_REQUIRED' });
});

test('正式报告交付复用同一核验结果，拒绝未完成审批和替换后的文件', async () => {
    const { inspectDeliveries, attachWorkflowDeliveryEvidence } = require('../server/services/workflow-delivery');
    const spec = { nodes: [
        { id: 'review', tool: 'workflow.approval' },
        { id: 'report', tool: 'analysis.modelReport', dependsOn: ['review'] },
        { id: 'out', tool: 'workflow.output', input: { deliveryFormat: 'docx', value: '{{nodes.report.output}}' } }
    ] };
    const run = { id: 'report-run', run_mode: 'dag', status: 'completed', metadata: { dagSpec: spec, taskTransactionId: 'tx' } };
    const report = { renditionId: 'docx', artifactId: 8, format: 'docx', reportCoverage: 'full', contentDigest: 'a'.repeat(64), irDigest: 'b'.repeat(64),
        reportSource: { kind: 'model', id: 'analysis', version: 3, manifestId: 'source' } };
    const nodes = spec.nodes.map(node => ({ node_key: node.id, tool_name: node.tool, status: 'completed' }));
    nodes[0].output = { approved: true };
    nodes[1].output = report;
    nodes[2].output = attachWorkflowDeliveryEvidence(run, spec.nodes[2], spec, new Map([['report', nodes[1]]]), { value: report });
    const rendition = { id: 'docx', artifact_id: 8, run_id: run.id, format: 'docx', status: 'ready',
        content_digest: report.contentDigest, ir_digest: report.irDigest, mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', byte_size: 4 };
    const transaction = { id: 'tx', runId: run.id, status: 'committed', effects: [] };
    const user = { id: 7 };
    const deps = { getTransaction: async () => transaction, getRendition: async () => rendition, assertAccess: async () => {},
        inspectObject: async () => ({ content_digest: report.contentDigest, byte_size: 4 }),
        openRendition: async () => ({ stream: require('node:stream').Readable.from([Buffer.from('docx')]) }),
        runs: { getRunForUser: async () => run, listDagNodes: async () => nodes,
            getDagNodeCompleteOutputForUser: async () => ({ complete: true, status: 'completed', output: nodes[2].output }) } };
    const check = () => inspectDeliveries(run, nodes, user, deps);
    const download = () => exportResult(user, run.id, 'out', 'docx', deps);
    assert.equal((await check()).get('out'), '');
    assert.equal((await download()).contentDigest, report.contentDigest);
    const originalInspect = deps.inspectObject;
    deps.inspectObject = async () => { throw new Error('文件已清理'); };
    assert.ok((await check()).get('out'));
    await assert.rejects(download, { code: 'WORKFLOW_EXPORT_INCOMPLETE' });
    deps.inspectObject = originalInspect;
    const originalRead = deps.runs.getDagNodeCompleteOutputForUser;
    deps.runs.getDagNodeCompleteOutputForUser = async () => ({ complete: true, status: 'completed', output: {
        ...nodes[2].output, deliveryEvidence: { ...nodes[2].output.deliveryEvidence, nodeId: 'different-output' }
    } });
    await assert.rejects(download, { code: 'WORKFLOW_EXPORT_INCOMPLETE' });
    deps.runs.getDagNodeCompleteOutputForUser = originalRead;
    report.reportCoverage = 'partial';
    assert.ok((await check()).get('out'));
    report.reportCoverage = 'full';
    transaction.effects.push({ status: 'executing' });
    assert.ok((await check()).get('out'));
    await assert.rejects(download, { code: 'WORKFLOW_EXPORT_INCOMPLETE' });
    transaction.effects.pop();
    nodes[0].status = 'waiting_approval';
    assert.ok((await check()).get('out'));
    nodes[0].status = 'completed';
    rendition.content_digest = 'c'.repeat(64);
    assert.ok((await check()).get('out'));
    await assert.rejects(download, { code: 'WORKFLOW_EXPORT_INCOMPLETE' });
    rendition.content_digest = report.contentDigest;
    nodes[1].reused_from_run_id = 'old';
    assert.ok((await check()).get('out'));
});
