'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(name, overrides = {}) {
    const state = {};
    const app = { state, esc: String, fmtNumber: String, activeDataset: () => state.dataset, captureRequest: () => () => true,
        guardButton: (_id, _label, action) => action(), ...overrides };
    const elements = new Map();
    const window = { Pivot: { legacy: { PivotDataAnalysis: app } } };
    const document = { hidden: false, getElementById: id => elements.get(id) };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/data-analysis', name + '.js'), 'utf8'),
        { window, document, setTimeout: callback => callback() });
    return { app, state, elements };
}

test('可视化查询按同一上限提交并字面匹配特殊字符', async () => {
    let body;
    const { app, state } = load('query', { fetchJson: async (_url, options) => {
        body = JSON.parse(options.body);
        return { rows: [], columns: [] };
    } });
    state.dataset = { id: 'd', columns: [{ key: 'c_1', name: '金额' }] };
    state.visualQuery = { filters: [{ field: 'c_1', operator: 'contains', value: '_%' }], limit: 150 };
    await app.runQueryVisual();
    assert.equal(body.limit, 150);
    assert.doesNotMatch(body.sql, /LIMIT/);
    assert.match(body.sql, /contains\(CAST\("金额" AS VARCHAR\), '_%'\)/);
    assert.match(app.buildSqlFromVisual(), /LIMIT 150$/);
});

test('图表保存参数和导出按标签及所有系列对齐，特殊图形展开坐标', () => {
    const { app, elements } = load('chart');
    for (const [id, value] of Object.entries({ x: 'c_1', y: 'c_2', sort: 'value_asc', aggregation: 'sum', limit: '1' })) {
        elements.set('data-analysis-chart-' + id, { value });
    }
    const config = app.chartConfig();
    assert.equal(config.sortBy, 'value');
    assert.equal(config.sortOrder, 'asc');
    const rows = data => JSON.parse(JSON.stringify(app.chartExportRows(data)));
    const chart = { xAxis: { label: '地区' }, yAxis: { label: '销售额' }, labels: ['甲', '乙'], series: [{ name: '一', data: [0, 300] }, { name: '二', data: [150, 180] }] };
    assert.deepEqual(rows(chart), [['地区', '一', '二'], ['甲', 0, 150], ['乙', 300, 180]]);
    assert.deepEqual(rows({ ...chart, chartType: 'scatter', series: [{ data: [[1, 2]] }] })[1], [1, 2]);
    assert.deepEqual(rows({ ...chart, chartType: 'boxplot', series: [{ data: [[1, 2, 3, 4, 5]] }] })[1], ['甲', 1, 2, 3, 4, 5]);
    assert.deepEqual(rows({ ...chart, chartType: 'heatmap', series: [{ data: [[1, 0, 50]], rowLabels: ['北'] }] })[1], ['乙', '北', 50]);
});

test('异步仪表盘待执行状态不提示为失败', async () => {
    const messages = [];
    const { app, state } = load('dashboards', { API: '/analysis', toast: message => messages.push(message),
        fetchJson: async () => ({ snapshot: { items: [{ status: 'queued' }, { status: 'running' }] } }) });
    state.activeDashboard = { id: 'one' };
    let click;
    app.bindDashboardEvents({ dataset: {}, addEventListener: (_, fn) => { click = fn; } });
    await click({ target: { closest: name => name === '#data-analysis-dashboard-refresh' } });
    assert.match(messages[0], /2 项排队或执行中/);
    assert.doesNotMatch(messages[0], /失败/);
});

test('建模节点待确认时只重读原任务，持续不可读时停止等待', async () => {
    for (const recover of [true, false]) {
        const state = { nodeJob: { id: 'job', status: 'running' }, nodeJobs: [], nodeRequests: new Map() };
        const requests = [];
        const modeling = { state, capture: () => () => true, request: async url => {
            requests.push(url);
            if (!recover || requests.length === 1) throw Object.assign(new Error('待确认'), { code: 'ANALYSIS_SECURITY_CONFIRMATION_PENDING' });
            return { job: { id: 'job', status: 'succeeded' } };
        } };
        load('modeling-preview', { modeling });
        if (recover) assert.equal((await modeling.resumeNodeJob()).status, 'succeeded');
        else await assert.rejects(modeling.resumeNodeJob(), /重新读取原任务/);
        assert.equal(requests.length, recover ? 2 : 6);
        assert.ok(requests.every(url => url === '/async-queries/job'));
    }
});
