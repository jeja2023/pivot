'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const XLSX = require('@e965/xlsx');
const { queryOne, query, execute } = require('../server/db/client');
const { createDatasetFromRows, getDatasetDetail } = require('../server/services/data-analysis/datasets');
const { compareDatasets, exportComparison } = require('../server/services/data-analysis/compare');
const { runPivot, runUserQuery } = require('../server/services/data-analysis/query-pivot');
const { buildChart } = require('../server/services/data-analysis/chart-summary');
const { previewCleaning, applyCleaning } = require('../server/services/data-analysis/cleaning');
const governance = require('../server/services/data-analysis/governance');
const tasks = require('../server/repositories/analysis-semantic-jobs');
const semantic = require('../server/services/data-analysis/semantic-analysis');
const asyncQueries = require('../server/services/data-analysis/async-query-jobs');

function scenario(name, run) {
    test(name, { timeout: 90000 }, async () => {
        assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
        const user = await queryOne("INSERT INTO users(username,password_hash,role,status,unit) VALUES (?,'hash','user','active','QA') RETURNING id,username,status,role,unit", [`analysis_${crypto.randomUUID()}`]);
        const make = rows => createDatasetFromRows({ user, rows, name });
        try { await run(user, make); } finally { await execute('DELETE FROM users WHERE id=?', [user.id]); }
    });
}

scenario('错序表按列名对齐，差异分页、重复项和完整导出共用固定版本', async (user, make) => {
    const rows = Array.from({ length: 122 }, (_, i) => ({ 编号: String(i).padStart(3, '0'), 金额: i, 数量: 3 }));
    const a = await make([...rows, rows[0], { 编号: '单边', 金额: 50, 数量: 3 }]);
    const b = await make(rows.map((item, i) => ({ 编号: item.编号, 数量: 3, 金额: i < 120 ? i + 10 : i })));
    const input = { leftDatasetId: a.id, rightDatasetId: b.id, leftKey: 'c_1', rightKey: 'c_1', compareField: 'c_2' };
    const first = await compareDatasets(user, input);
    assert.equal(first.config.rightCompareField, 'c_3');
    assert.deepEqual(first.counts, { matchedKeys: 2, changed: 120, onlyLeft: 1, onlyRight: 0, duplicateLeft: 1, duplicateRight: 0 });
    assert.equal(first.changed.length, 100);
    assert.equal(first.truncated, true);
    const last = await compareDatasets(user, { ...first.config, page: 2 });
    assert.equal(last.changed.length, 20);
    assert.equal(new Set([...first.changed, ...last.changed].map(row => row.key)).size, 120);
    const book = XLSX.read(await exportComparison(user, first), { type: 'buffer' });
    assert.equal(XLSX.utils.sheet_to_json(book.Sheets['差异项']).length, 120);
    assert.equal(XLSX.utils.sheet_to_json(book.Sheets['相同项']).length, 2);
    const csv = await exportComparison(user, { config: first.config, format: 'csv' }, file => fs.readFile(file, 'utf8'));
    assert.equal(csv.split('\n').filter(line => line.includes('差异项')).length, 120);
    const other = await compareDatasets(user, { ...input, rightCompareField: 'c_2' });
    assert.equal(other.rightCompareField, '数量');
    await execute('UPDATE analysis_datasets SET source_version=source_version+1 WHERE id=?', [b.id]);
    await assert.rejects(exportComparison(user, first), error => error.status === 409);
});

scenario('分组图保留小额交叉值，数值分类、旧排序与双轴校验一致', async (user, make) => {
    const dataset = await make([{ 地区: '甲', 类型: 'X', 金额: 100 }, { 地区: '甲', 类型: 'Y', 金额: 1 },
        ...Array.from({ length: 20 }, (_, i) => ({ 地区: '乙' + i, 类型: 'Y', 金额: 99 - i }))]);
    const input = { xField: 'c_1', yField: 'c_3', groupField: 'c_2', aggregation: 'sum', limit: 1 };
    for (const chartType of ['bar', 'stacked_bar', 'line', 'area']) {
        const { chart } = await buildChart(user, dataset.id, { ...input, chartType, sortBy: 'value_desc' });
        assert.deepEqual(chart.labels, ['甲']);
        assert.deepEqual(chart.series.find(item => item.name === 'Y').data, [1]);
    }
    const { chart } = await buildChart(user, dataset.id, { ...input, chartType: 'heatmap' });
    assert.deepEqual(chart.series[0].data.map(point => point[2]), [100, 1]);
    const ascending = await buildChart(user, dataset.id, { ...input, sortBy: 'value_asc' });
    assert.deepEqual(ascending.chart.labels, ['乙19']);
    const typed = await applyCleaning({ user, datasetId: dataset.id, rules: [{ operation: 'cast_number', field: 'c_3' }] });
    assert.equal((await buildChart(user, typed.dataset.id, { xField: 'c_3', aggregation: 'count' })).chart.labels.length, 22);
    await assert.rejects(buildChart(user, dataset.id, { xField: 'c_1', chartType: 'dual_axis', aggregation: 'count', y2Field: 'c_3' }), error => error.status === 400);
});

scenario('透视按键选列，正负净额、零分母及同名空分类分开核对', async (user, make) => {
    const dataset = await make([{ c_2: '', 销售额: 100 }, { c_2: '(空值)', 销售额: -80 }]);
    const input = { rowField: 'c_1', valueField: 'c_2', aggregation: 'sum' };
    const result = await runPivot(user, dataset.id, input);
    assert.equal(result.grandTotal, 20);
    assert.equal(result.rows.length, 2);
    assert.deepEqual(result.rows.map(item => item.share), [5, -4]);
    assert.deepEqual(result.topRows.map(item => item.share), [5, -4]);
    const zero = await make([{ a: '甲', b: '12' }, { a: '乙', b: '-12' }]);
    assert.ok((await runPivot(user, zero.id, input)).rows.every(item => item.share === null));
});

scenario('透视截取保留完整总计、前五项、自然排序与空值分类', async (user, make) => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ 地区: '区' + (i % 100 + 1), 类别: '组' + Math.floor(i / 100), 数值: i }));
    const dataset = await make(rows);
    const input = { rowField: 'c_1', colField: 'c_2', valueField: 'c_3', rowLimit: 2, colLimit: 1, aggregation: 'avg', sortBy: 'label_asc' };
    const result = await runPivot(user, dataset.id, input);
    assert.deepEqual(result.rows.map(r => r.label), ['区1', '区2']);
    assert.deepEqual(result.columns, ['组0']);
    assert.equal(result.totalRowCount, 100);
    assert.equal(result.totalColumnCount, 10);
    assert.equal(result.omittedRows, 98);
    assert.equal(result.omittedColumns, 9);
    assert.equal(result.topRows.length, 5);
    assert.equal(result.topColumns.length, 5);
    assert.equal(result.grandTotal, 499.5);
    assert.equal(result.rows[1].values['组0'], 1);
    assert.equal(result.rows[1].total, 451);
    assert.equal(result.rows[1].share, null);
    const missing = await make([{ a: '', b: '', n: 5 }, { a: '无', b: '无', n: 3 }, { a: '无（缺失）', b: '无', n: 1 }]);
    const top = await runPivot(user, missing.id, { ...input, rowLimit: 1, sortBy: 'total_desc', emptyLabel: '无', aggregation: 'sum' });
    assert.equal(top.rows[0].label, '无（缺失2）');
    assert.equal(top.rows[0].values['无（缺失）'], 5);
    assert.equal(top.grandTotal, 9);
});

scenario('后台透视复用查询任务，取消、来源变更和摘要读取均保持原有边界', async (user, make) => {
    const dataset = await make([{ 地区: '西南', 金额: '25%' }, { 地区: '华东', 金额: 2 }]);
    const input = { rowField: 'c_1', valueField: 'c_2', aggregation: 'sum', rowLimit: 1 };
    const expected = await runPivot(user, dataset.id, input);
    await assert.rejects(asyncQueries.createPivotJob(user, dataset.id, { ...input, rowField: '未知' }), { status: 400 });
    const cancelled = await asyncQueries.createPivotJob(user, dataset.id, input);
    assert.equal((await asyncQueries.cancelAsyncQueryJob(user, cancelled.id)).status, 'cancelled');
    const job = await asyncQueries.createPivotJob(user, dataset.id, input);
    assert.equal(job.kind, 'pivot');
    await asyncQueries.processAsyncQueryJobs({ limit: 1 });
    const read = () => asyncQueries.getAsyncQueryJob(user, job.id);
    const done = await read();
    assert.equal(done.status, 'succeeded', done.lastError);
    assert.deepEqual(JSON.parse(JSON.stringify(done.pivot)), JSON.parse(JSON.stringify(expected)));
    assert.deepEqual(done.previewRows, []);
    const [summary] = await asyncQueries.listAsyncQueryJobs(user, { datasetId: dataset.id });
    assert.equal(summary.kind, 'pivot');
    assert.equal(summary.pivot, undefined);
    assert.deepEqual(summary.previewRows, []);
    await assert.rejects(asyncQueries.getAsyncQueryJob({ id: -1 }, job.id), { status: 404 });
    await execute('UPDATE analysis_datasets SET source_version=source_version+1 WHERE id=?', [dataset.id]);
    const expired = await read();
    assert.equal(expired.resultUnavailable, true);
    assert.equal(expired.pivot, undefined);
});

scenario('统计填充只改空值，去重完整输出可用于月报', async (user, make) => {
    const input = await make(['100', '未核实', '200', '1,2', ''].map((金额, i) => ({ 地区: String(i), 金额 })));
    for (const strategy of ['mean', 'median']) {
        const preview = await previewCleaning(user, input.id, [{ operation: 'fill_missing', strategy, field: 'c_2' }]);
        assert.equal(preview.rows[1].c_2, '未核实');
        assert.equal(preview.rows[3].c_2, '1,2');
        assert.equal(Number(preview.rows[4].c_2), 150);
        assert.equal(preview.summary.changedRows, 1);
    }
    const source = await make([{ 地区: '北', 金额: 12 }, { 地区: '南', 金额: 8 }, { 地区: '北', 金额: 12 }]);
    const { dataset, run } = await applyCleaning({ user, datasetId: source.id, rules: [{ operation: 'deduplicate', fields: ['c_1', 'c_2'] }] });
    assert.equal(run.summary.inputRows, 3);
    assert.equal(dataset.sourceRowCount, 2);
    const ref = { kind: 'dataset', id: dataset.id, version: dataset.sourceVersion, mapping: { region: 'c_1', amount: 'c_2' } };
    const { assertTabularReferenceAccess } = require('../server/services/data-analysis/tabular-reference');
    await assertTabularReferenceAccess(user, ref);
    await execute('UPDATE analysis_datasets SET source_row_count=3 WHERE id=?', [dataset.id]);
    await assertTabularReferenceAccess(user, ref);
    await execute('UPDATE analysis_datasets SET truncated=1 WHERE id=?', [dataset.id]);
    await assert.rejects(assertTabularReferenceAccess(user, ref), error => error.status === 409);
    assert.equal((await getDatasetDetail(user, source.id)).rowCount, 3);
});

scenario('后台 SQL 预览与完整 CSV 分离，文件失效、版本变化及跨账号请求停止交付', async (user, make) => {
    const dataset = await make(Array.from({ length: 150 }, (_, i) => ({ 名称: '货品' + i, 金额: i })));
    const sql = 'SELECT * FROM data';
    assert.equal((await runUserQuery(user, dataset.id, { sql, limit: 150 })).rows.length, 150);
    assert.equal((await runUserQuery(user, dataset.id, { sql, limit: 100 })).truncated, true);
    const job = await asyncQueries.createAsyncQueryJob({ user, datasetId: dataset.id, sql, limit: 200 });
    await asyncQueries.processAsyncQueryJobs({ limit: 1 });
    const done = await asyncQueries.getAsyncQueryJob(user, job.id);
    assert.equal(done.status, 'succeeded', done.lastError);
    assert.equal(done.previewRows.length, 100);
    let filePath;
    const csv = await asyncQueries.downloadQueryCsv(user, job.id, file => { filePath = file; return fs.readFile(file, 'utf8'); });
    assert.equal(csv.trim().split('\n').length, 151);
    await assert.rejects(fs.stat(filePath), error => error.code === 'ENOENT');
    await assert.rejects(asyncQueries.downloadQueryCsv({ id: -1 }, job.id, assert.fail), error => error.status === 404);
    const { fromProjectRelative } = require('../server/services/data-analysis/shared');
    const stored = await require('../server/repositories/analysis-query-jobs').get(user.id, job.id);
    await fs.unlink(fromProjectRelative(stored.result_file_path));
    await assert.rejects(asyncQueries.downloadQueryCsv(user, job.id, assert.fail), error => error.status === 410);
    await execute('UPDATE analysis_datasets SET source_version=source_version+1 WHERE id=?', [dataset.id]);
    await assert.rejects(asyncQueries.downloadQueryCsv(user, job.id, assert.fail), error => error.status === 409);
    await execute('UPDATE analysis_datasets SET row_count=1048576 WHERE id=?', [dataset.id]);
    await assert.rejects(require('../server/services/data-analysis/export').exportDataset(user, dataset.id, 'xlsx'), error => error.status === 422);
});

scenario('共享查询导出只读取原任务可见列，规则变化后旧任务拒绝下载', async (user, make) => {
    const dataset = await make([{ 地区: '华东', 备注: '隐藏资料' }]);
    const viewer = await queryOne("INSERT INTO users(username,password_hash,role,status,unit) VALUES (?,'hash','user','active','QA') RETURNING id,username,status,role,unit", ['viewer_' + crypto.randomUUID()]);
    try {
        await require('../server/services/data-analysis/datasets').updateDataset(user, dataset.id, { scope: 'shared', allowedUserIds: String(viewer.id) });
        const restrict = fieldKey => governance.updateFieldGovernance({ user, datasetId: dataset.id, fields: [{ fieldKey, sensitivity: 'restricted' }] });
        await restrict('c_2');
        const job = await asyncQueries.createAsyncQueryJob({ user: viewer, datasetId: dataset.id, sql: 'SELECT * FROM data', limit: 100 });
        await asyncQueries.processAsyncQueryJobs({ limit: 1 });
        const csv = await asyncQueries.downloadQueryCsv(viewer, job.id, file => fs.readFile(file, 'utf8'));
        assert.match(csv, /华东/);
        assert.doesNotMatch(csv, /备注|隐藏资料/);
        await assert.rejects(asyncQueries.createPivotJob(viewer, dataset.id, { rowField: 'c_2', aggregation: 'count' }), { status: 403 });
        const pivot = await asyncQueries.createPivotJob(viewer, dataset.id, { rowField: 'c_1', aggregation: 'count' });
        await asyncQueries.processAsyncQueryJobs({ limit: 1 });
        assert.equal((await asyncQueries.getAsyncQueryJob(viewer, pivot.id)).pivot.rows[0].label, '华东');
        await restrict('c_1');
        const denied = await asyncQueries.getAsyncQueryJob(viewer, pivot.id);
        assert.equal(denied.resultUnavailable, true);
        assert.equal(denied.pivot, undefined);
        await assert.rejects(asyncQueries.downloadQueryCsv(viewer, job.id, assert.fail), error => error.status === 409 || error.status === 403);
    } finally { await execute('DELETE FROM users WHERE id=?', [viewer.id]); }
});

scenario('到期的仪表盘计划只评估本看板规则，并遵守冷却期', async (user, make) => {
    const dataset = await make([{ 金额: 100 }]);
    const dashboard = await governance.saveDashboard({ user, body: { name: '销售' } });
    const other = await governance.saveDashboard({ user, body: { name: '其它' } });
    const rule = dashboardId => governance.saveAlertRule({ user, body: { name: '金额', dashboardId, datasetId: dataset.id,
        metricConfig: { aggregation: 'sum', fieldKey: 'c_1' }, threshold: 10, operator: 'gt' } });
    const alert = await rule(dashboard.id), unrelated = await rule(other.id);
    const schedule = await governance.saveRefreshSchedule({ user, body: { dashboardId: dashboard.id, name: '到期测试', frequency: 'interval', intervalMinutes: 5 } });
    await execute("UPDATE analysis_refresh_schedules SET next_run_at='2001-01-01' WHERE id=?", [schedule.id]);
    let tick;
    const runner = governance.startAnalysisRefreshRunner({ setTimeoutFn(fn) { tick = fn; return null; } });
    try { await tick(); } finally { await runner.stop(); }
    const current = await governance.getAlertRule(user, alert.id);
    assert.equal(current.lastValue, 100);
    assert.ok(current.lastTriggeredAt);
    assert.equal((await governance.getAlertRule(user, unrelated.id)).lastValue, null);
    assert.equal((await governance.refreshDashboard({ user, dashboardId: dashboard.id })).alerts.length, 0);
});

scenario('语义批次按完整行统计，重试保留成功结果，旧执行代次不能回写', async (user, make) => {
    const dataset = await make([{ 文本: '一' }, { 文本: '二' }, { 文本: '三' }]);
    const id = crypto.randomUUID();
    await execute(`INSERT INTO analysis_semantic_jobs(id,user_id,dataset_id,text_field,instruction,status,total_rows,options_json,created_at,updated_at)
        VALUES (?,?,?,'c_1','逐行','queued',3,?,NOW(),NOW())`, [id, user.id, dataset.id, JSON.stringify({ sourceVersion: 1 })]);
    const first = await tasks.claimJob(30);
    assert.equal(first?.id, id);
    const plan = [[1, 2], [2, 2], [3, 3]].map(([rowStart, rowEnd], i) => ({
        rowStart, rowEnd, rowCount: rowEnd - rowStart + 1, segmentStart: i === 0 ? 0 : i + 1, segmentEnd: i + 1, segments: Array(rowEnd - rowStart + 1).fill({})
    }));
    await semantic.ensureSemanticBatches(first, plan);
    const read = () => semantic.getSemanticJobDetail(user.id, id, { includeBatches: true });
    assert.equal((await read()).analyzedRows, 0);
    const a = await tasks.claimBatch(first, []);
    const b = await tasks.claimBatch(first, []);
    const c = await tasks.claimBatch(first, []);
    await tasks.finishBatch(first, a, 'succeeded', { resultText: '记录一、二的前半段' });
    await tasks.finishBatch(first, b, 'failed', { error: '未完成' });
    assert.equal((await read()).analyzedRows, 1);
    await semantic.cancelSemanticAnalysisJob(user.id, id);
    await tasks.retryJob(user.id, id);
    const retried = await read();
    assert.equal(retried.failedBatches, 0);
    assert.equal(retried.analyzedRows, 1);
    assert.deepEqual(retried.batches.map(item => item.status), ['succeeded', 'queued', 'queued']);
    assert.ok(retried.batches[0].completedAt);
    const current = await tasks.claimJob(30);
    const second = await tasks.claimBatch(current, []), third = await tasks.claimBatch(current, []);
    assert.equal(await tasks.finishBatch(first, c, 'succeeded'), false);
    await tasks.finishBatch(current, third, 'succeeded');
    assert.equal((await read()).analyzedRows, 2);
    await tasks.finishBatch(current, second, 'succeeded');
    assert.equal((await read()).analyzedRows, 3);
    assert.equal((await read()).progress, 99);
    await tasks.cancelJob(user.id, id);
    await execute('UPDATE analysis_datasets SET source_version=source_version+1 WHERE id=?', [dataset.id]);
    await assert.rejects(semantic.retrySemanticAnalysisJob(user.id, id), error => error.code === 'ANALYSIS_SOURCE_CHANGED');
    assert.equal((await query('SELECT * FROM analysis_semantic_batches WHERE job_id=?', [id])).length, 3);
});

test('语义结果拒绝空结论、错行、重复、额外项和分块冲突，乱序结果按来源排序', () => {
    const expected = [1, 2].map(i => ({ rowId: '编号#' + i, rowNo: i, chunkIndex: 0, chunkCount: 1 }));
    const good = expected.map(item => ({ row_id: item.rowId, chunk: '1/1', result: '已确认' }));
    const check = (items, segments = expected) => semantic.normalizeBatchResult(JSON.stringify({ items }), segments);
    for (const items of [[{}, {}], [good[0], good[0]], [...good, good[1]], [{ ...good[0], result: ' ' }, good[1]],
        [{ ...good[0], chunk: '1/2' }, good[1]], [{ ...good[0], row_no: 2 }, good[1]], good.map(item => ({ ...item, row_id: '未知' }))]) {
        assert.throws(() => check(items), error => error.code === 'SEMANTIC_BATCH_INCOMPLETE');
    }
    assert.throws(() => check([], expected.slice(0, 1)), error => error.code === 'SEMANTIC_BATCH_INCOMPLETE');
    assert.equal(check(good.reverse()).parsed.items[0].row_no, 1);
});

test('问数证据记录可见行数，字符预算内输出可解析 JSON', () => {
    const { queryObservation } = require('../server/services/data-analysis/query-observation');
    const make = text => queryObservation({ columns: ['内容'], rows: Array.from({ length: 35 }, () => ({ 内容: text })), rowCount: 35, truncated: false }, []);
    const short = make('甲');
    assert.equal(short.scope.visibleRows, 30);
    assert.equal(short.scope.truncated, true);
    assert.equal(short.scope.queryTruncated, false);
    const long = make('甲'.repeat(900));
    assert.ok(long.observation.length <= 4000 && long.scope.characterLimited);
    assert.equal(JSON.parse(long.observation).rows.length, long.scope.visibleRows);
});

test('资金分析缺失编号保留未去重交易，并报告实际影响行数', () => {
    const rows = ['X', 'X', '', ''].map((transactionId, i) => ({ transactionId, source_row: i + 1, account: '01', amount: '100', time: '2026-12-01' }));
    const result = require('../server/services/data-analysis/transaction-engine').analyze(rows, {
        mapping: { account: 'c_1', amount: 'c_2', time: 'c_3', transactionId: 'c_4' }
    });
    assert.equal(result.counts.missingTransactionId, 2);
    assert.equal(result.counts.duplicates, 1);
    assert.equal(result.currencies[0].income, '300.00');
});
