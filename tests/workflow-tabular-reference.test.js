'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const XLSX = require('@e965/xlsx');
const { execute, queryOne } = require('../server/db/client');
const { resolveUploadUrlPath } = require('../server/security');
const runs = require('../server/services/agent-runs');
const { runs: { createAgentRun } } = require('../server/services/agent-runtime');
const { createDatasetFromRows } = require('../server/services/data-analysis/datasets');
const { inspectDeliveries, incompleteData } = require('../server/services/workflow-delivery');
const { exportResult } = require('../server/services/workflow-result-export');

function account() {
    return queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,username,role,status", [randomUUID()]);
}

const spec = { nodes: [
    { id: 'summary', title: '业务汇总', tool: 'analysis.monthlySummary', input: {
        source: '{{inputs.source}}', month: '2026-11', currency: 'CNY', firstRows: '{{inputs.firstRows}}'
    } },
    { id: 'table', title: '交付表格', tool: 'workflow.output', dependsOn: ['summary'], input: {
        name: 'table', value: '{{nodes.summary.output}}', presentation: 'table', tableColumns: ['region', 'sum', 'count', 'month', 'currency', 'scope']
    } }
] };

async function runReport(user, source, firstRows = 0) {
    const entry = await createAgentRun({ user, goal: '核对地区月报全量范围', runMode: 'dag', dagSpec: spec, dagInputs: { source, firstRows }, retryLimit: 0 });
    for (let attempt = 0; attempt < 120; attempt++) {
        const run = await runs.getRunForUser(entry.id, user);
        if (['completed', 'error', 'failed', 'partial', 'awaiting_commit', 'approval_required'].includes(run.status)) {
            const detail = await runs.getRunDetailForUser(entry.id, user);
            assert.equal(run.status, 'completed', JSON.stringify([run.error_message, detail.dagNodes?.map(node => [node.status, node.error_message])]));
            return detail;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('月报运行未在测试时限内完成');
}

function workbookRows(result) {
    const workbook = XLSX.read(result.buffer, { type: 'buffer' });
    return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
}

test('固定版数据集以完整范围统计超过 5000 行，并在版本变化后撤销交付', async () => {
    const user = await account();
    const rows = Array.from({ length: 5201 }, (_, i) => ({ 地区: i % 2 ? '华东' : '华南', 金额: '0.01', 编号: `a${i}` }));
    const dataset = await createDatasetFromRows({ user, name: '完整地区记录', rows });
    const source = { version: 1, datasetRef: { id: dataset.id, version: dataset.sourceVersion,
        fields: { region: '地区', amount: '金额', id: '编号' } } };
    const detail = await runReport(user, source);
    const output = detail.dagNodes.find(node => node.node_key === 'table').output;
    const coverage = output.value.coverage;
    assert.equal(coverage.scopeMode, 'full');
    assert.equal(coverage.includedRows, 5201);
    assert.equal(coverage.excludedRows, 0);
    assert.equal(output.deliveryEvidence.runId, detail.run.id);
    assert.equal(output.deliveryEvidence.summaries[0].sourceVersion, dataset.sourceVersion);
    const file = await exportResult(user, detail.run.id, 'table', 'xlsx');
    assert.deepEqual(workbookRows(file).map(row => [row.region, row.sum, row.count]), [['华南', 26.01, 2601], ['华东', 26, 2600]]);
    await execute('UPDATE analysis_datasets SET source_version=source_version+1 WHERE id=?', [dataset.id]);
    await assert.rejects(exportResult(user, detail.run.id, 'table', 'csv'), { status: 409 });
    await assert.rejects(runReport(user, source), { code: 'WORKFLOW_TABULAR_SOURCE_INVALID' });
});

test('Excel 和 CSV 引用固定附件摘要，复用快照并在过期或撤权后重新核对', async context => {
    const user = await account();
    for (const ext of ['csv', 'xlsx']) {
        const headers = ['地区', '金额'];
        const rows = [['华东', '100.01'], ['华南', '180'], ['华东', '20']];
        let bytes;
        if (ext === 'xlsx') {
            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), '地区');
            bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
        } else bytes = Buffer.from([headers, ...rows].map(row => row.join(',')).join('\n'));
        const session = randomUUID(), name = '月报.' + ext;
        const storage = `uploads/${user.id}/${session}/monthly.${ext}`;
        const file = resolveUploadUrlPath('/' + storage);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, bytes);
        await execute("INSERT INTO sessions(id,user_id,title) VALUES (?,?,'月报附件')", [session, user.id]);
        const attachment = await queryOne('INSERT INTO attachments(user_id,session_id,file_name,file_path,file_type,file_size) VALUES (?,?,?,?,?,?) RETURNING id',
            [user.id, session, name, storage, ext === 'csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes.length]);
        const source = { version: 1, fileRef: { attachmentId: Number(attachment.id), sha256: createHash('sha256').update(bytes).digest('hex'),
            fields: { region: '地区', amount: '金额' } } };
        const { issueAttachmentVersionForUrl, savePersonalDatasetFromAttachment } = require('../server/services/data-analysis/tabular-reference');
        assert.equal((await issueAttachmentVersionForUrl(user, '/' + storage)).sha256, source.fileRef.sha256);
        await assert.rejects(issueAttachmentVersionForUrl({ id: Number(user.id) + 10000 }, '/' + storage), { status: 404 });
        await assert.rejects(savePersonalDatasetFromAttachment(user, Number(attachment.id), '0'.repeat(64)), { status: 409 });
        const dataset = await savePersonalDatasetFromAttachment(user, Number(attachment.id), source.fileRef.sha256);
        assert.equal(Number(dataset.userId), Number(user.id));
        assert.equal(Number(dataset.rowCount), 3);
        assert.equal(dataset.scope, 'personal');
        const detail = await runReport(user, source, 2);
        const entry = detail.dagNodes.find(node => node.node_key === 'table');
        const coverage = entry.output.value.coverage;
        assert.deepEqual([coverage.scopeMode, coverage.sourceRows, coverage.includedRows, coverage.excludedRows], ['explicit_sample', 3, 2, 1]);
        assert.equal(coverage.sourceVersion, source.fileRef.sha256);
        assert.match((await exportResult(user, detail.run.id, 'table', 'csv')).buffer.toString(), /前 2 条/);
        const { tempRoot } = require('../server/services/data-analysis/shared');
        const snapshots = () => fs.readdir(tempRoot).then(items => items.filter(item => /^workflow-snapshot-[a-f0-9]{64}$/.test(item)).sort());
        const stored = await snapshots();
        assert.ok(stored.length >= 1);
        const datasets = require('../server/services/data-analysis/datasets');
        const repeatedImport = context.mock.method(datasets, 'ingestUpload');
        const second = await runReport(user, source, 0);
        assert.equal(second.dagNodes.find(node => node.node_key === 'table').output.value.coverage.includedRows, 3);
        assert.equal(repeatedImport.mock.callCount(), 0);
        assert.deepEqual(await snapshots(), stored);
        for (const folder of stored) {
            assert.deepEqual((await fs.readdir(path.join(tempRoot, folder))).sort(), ['data.parquet', 'table.json']);
            const beforeExpiry = new Date(Date.now() - 10_000);
            await fs.utimes(path.join(tempRoot, folder), beforeExpiry, beforeExpiry);
        }
        await datasets.cleanupAnalysisWorkspace({ tmpRetentionMs: 1000 });
        assert.deepEqual(await snapshots(), []);
        const rebuilt = await runReport(user, source, 2);
        assert.equal(rebuilt.dagNodes.find(node => node.node_key === 'table').output.value.coverage.includedRows, 2);
        assert.equal(repeatedImport.mock.callCount(), 1);
        repeatedImport.mock.restore();
        const restored = await snapshots();
        assert.equal(restored.length, 1);
        assert.ok(stored.includes(restored[0]));
        await execute('UPDATE sessions SET deleted_at=NOW() WHERE id=?', [session]);
        await assert.rejects(savePersonalDatasetFromAttachment(user, Number(attachment.id), source.fileRef.sha256), { status: 409 });
        await assert.rejects(exportResult(user, detail.run.id, 'table', 'xlsx'), { status: 409 });
        await assert.rejects(runReport(user, source), { code: 'WORKFLOW_TABULAR_SOURCE_INVALID' });
    }
});

test('工具适用条件来自内置契约，外部声明不能放宽会话来源规则', () => {
    const { normalizeToolContract } = require('../server/services/agent-contracts');
    const { workflowToolIssue } = require('../server/services/workflow-tool-scope');
    const tool = 'chat_document.pdf';
    const scope = normalizeToolContract({ source: 'builtin', name: tool, executionScope: { executionContexts: ['workflow'] } }).executionScope;
    assert.deepEqual(scope, { version: 1, application: 'pdf-tools', executionContexts: ['chat_session'], requiredContexts: ['chat_source', 'chat_attachment'] });
    assert.ok(workflowToolIssue({ tool }));
    assert.ok(workflowToolIssue({ tool }, 'single_step_test'));
    assert.equal(workflowToolIssue({ tool }, 'chat_session'), '');
    assert.equal(normalizeToolContract({ source: 'mcp', name: 'mcp.1.any', executionScope: scope }).executionScope, undefined);
    assert.ok(workflowToolIssue({ tool: 'chat.read_source' }, 'workflow'));
    assert.ok(workflowToolIssue({ tool: 'chat.read_source' }, 'unattended_schedule'));
    assert.equal(workflowToolIssue({ tool: 'chat.read_source' }, 'chat_session'), '');
});

test('版本化覆盖和未决副作用阻断正式表格，保留旧运行读取规则', async () => {
    const { execute: executeSummary } = require('../server/services/data-analysis/monthly-tabular-tool');
    const value = await executeSummary({ month: '2026-11', currency: 'CNY', rows: [{ region: '华东', amount: '10.02' }] }, {}, {});
    assert.equal(incompleteData(value), false);
    assert.equal(incompleteData({ ...value, coverage: { ...value.coverage, validation: { status: 'unknown' } } }), true);
    assert.equal(incompleteData({ ...value, coverage: { ...value.coverage, truncated: true } }), true);
    const id = 'report-run';
    const run = { id, status: 'completed', metadata: { taskTransactionId: 'txn', dagSpec: spec } };
    const nodes = [
        { node_key: 'summary', tool_name: 'analysis.monthlySummary', status: 'completed', output: value },
        { node_key: 'table', tool_name: 'workflow.output', status: 'completed', output: { format: 'json', name: 'table', presentation: 'table', value } }
    ];
    const inspectWith = status => inspectDeliveries(run, nodes, { id: 7 }, {
        getTransaction: async () => ({ id: 'txn', runId: id, status: 'committed', effects: [{ status }], compensations: [] })
    });
    assert.notEqual((await inspectWith('executing')).get('table'), '');
    assert.notEqual((await inspectWith('committed')).get('table'), '');
    nodes[1].output = require('../server/services/workflow-delivery').attachWorkflowDeliveryEvidence(run, spec.nodes[1], spec,
        new Map([['summary', nodes[0]]]), nodes[1].output);
    assert.equal((await inspectWith('committed')).get('table'), '');
    nodes[1].output.value = { ...value, summary: '已变化的输出' };
    assert.notEqual((await inspectWith('committed')).get('table'), '');
    const legacy = require('../server/services/monthly-summary').monthlySummary({ rows: [{ region: '华东', amount: '10' }], month: '2026-11', currency: 'CNY' });
    assert.equal(incompleteData(legacy), false);
});
