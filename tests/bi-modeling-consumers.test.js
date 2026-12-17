'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');

const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(fetchJson) {
    const elements = {}, listeners = {}, notices = [];
    const app = { API: '', state: {}, esc: value => String(value ?? ''), fetchJson,
        activateTab() {}, renderDashboards() {}, toast: message => notices.push(message) };
    const legacy = { currentUser: { id: 33 }, PivotDataAnalysis: app };
    const env = { window: { Pivot: { legacy }, crypto, addEventListener() {} }, document: {
        getElementById(id) { return elements[id] ||= { classList: { contains: () => false } }; },
        addEventListener(name, callback) { listeners[name] = callback; }
    }, PivotSafeHtml: { setHtml(el, value) { el.markup = value; } }, setTimeout, clearTimeout };
    for (const name of ['modeling-state', 'modeling-view', 'modeling', 'modeling-lifecycle', 'modeling-consumers']) {
        vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/data-analysis', name + '.js'), 'utf8'), env);
    }
    const m = app.modeling, dialog = {};
    Object.assign(m, {
        mount() {}, render() {}, loadNodeJobs: async () => {}, loadModel: async id => { m.state.selected = { id }; },
        dialog(title, markup, submit) { Object.assign(dialog, { title, markup, submit }); },
        input: name => name, select: (name, label, options) => JSON.stringify(options),
        checkbox: (_, text) => text, checked: () => true, value: (form, key) => form[key] || ''
    });
    const definition = { dimensions: [{ id: 'r', name: '行' }, { id: 'c', name: '列' }], metrics: [{ id: 'a', name: '金额' }, { id: 'n', name: '数量' }] };
    const result = { coverage: 'partial', groupCount: '1', columns: { dimensions: [], metrics: ['a','n'] },
        rows: [{ members: {}, values: { n: { value: '1' }, a: { value: '77.00' } } }] };
    const run = { id: 'run', modelId: 'm', publishedVersion: 1, status: 'succeeded', executionKind: 'model_query', result };
    Object.assign(m.state, { selected: { id: 'm', name: '测试', version: 2, isOwner: true }, draft: definition, analysisDefinition: definition, run });
    return { app, m, dialog, run, definition, elements, notices, listeners, legacy };
}

test('透视读取全部交互分页，跨页有值的单元格不能标成无记录，列超限明确提示', async () => {
    for (const [x, y] of [[10, 10], [10, 11], [1, 51]]) {
        const member = i => ({ key: [i], label: String(i), unmatched: false });
        const row = members => ({ members, values: { n: { value: '1' } } });
        const cells = Array.from({ length: x*y }, (_, i) => row({ r: member(Math.floor(i/y)), c: member(i%y) }));
        const groups = { cell: cells, rows: Array.from({ length: x }, (_, i) => row({ r: member(i) })), cols: Array.from({ length: y }, (_, i) => row({ c: member(i) })) };
        const { m, elements, notices } = harness(async url => {
            if (url.endsWith('/pivot')) return { cell: { id: 'cell' }, rowTotals: { id: 'rows' }, columnTotals: { id: 'cols' } };
            const id = url.split('/')[2], data = groups[id];
            if (url.includes('/results?')) {
                const start = url.includes('cursor=next') ? 100 : 0;
                return { runId: id, rows: data.slice(start, start+100), nextCursor: start ? null : 'next' };
            }
            return { job: { id, status: 'succeeded', result: { rows: data.slice(0, 100), total: row({}), truncated: false, coverage: 'partial',
                columns: { dimensions: ['r','c'], metrics: ['n'] }, displayedRows: data.length, groupCount: String(data.length) } } };
        });
        m.state.run.result.columns.dimensions = ['r', 'c'];
        await m.consumerAction('pivot-result');
        await settle();
        assert.deepEqual(notices, []);
        const html = elements['modeling-consumer-result'].markup;
        assert.doesNotMatch(html, /无记录/);
        assert.match(html, /仅汇总当前可用数据/);
        assert.equal(html.includes('存在未展示分组'), y > 50);
    }
});

test('图表保存及重开还原所选指标和图形，结果表与仪表盘区分来源覆盖', async () => {
    let saved;
    const { m, run, definition, dialog, elements } = harness(async (url, options) => {
        if (url === '/views') return { views: [] };
        if (url === '/dashboards') return { dashboards: [] };
        if (url === '/models/m/views') { saved = JSON.parse(options.body); return { view: { id: 'v' } }; }
        if (url.endsWith('/versions')) return { versions: [{ version: 1, definition }] };
        return { job: run };
    });
    m.renderRun();
    assert.match(elements['modeling-run-result'].markup, /来源覆盖部分/);
    assert.match(m.semanticResultTable({ ...run.result, coverage: 'unknown' }), /来源覆盖未知/);
    await m.consumerAction('chart-result');
    await dialog.submit({ chartType: 'line', metricId: 'n' });
    await m.consumerAction('save-view');
    await dialog.submit({ viewName: '数量趋势', viewType: 'chart', binding: 'latest_checked' });
    assert.deepEqual(saved.display, { chartType: 'line', metricId: 'n' });
    elements['modeling-consumer-result'].markup = '';
    await m.openSavedModelRun({ view: { modelId: 'm', publishedVersion: 1, viewType: 'chart', config: saved }, job: run });
    assert.match(elements['modeling-consumer-result'].markup, /"chartType":"line"/);
    assert.match(elements['modeling-consumer-result'].markup, /数量/);
});

test('复核页显示关联键、公式、条件和规则，重新发布提交本次批准证据', async () => {
    let published;
    const definition = { nodes: [{ id: 'f', name: '订单', grainKeys: ['id'] }], relations: [{ id: 'join', keyPairs: [{ leftFieldKey: 'regionId', rightFieldKey: 'code' }] }],
        metrics: [{ id: 'a', name: '实付', type: 'sum', filters: [{ field: { nodeId: 'f', fieldKey: 'region' }, operator: 'eq', value: '北区' }] },
            { id: 'd', type: 'derived', expression: { op: 'multiply', args: [{ metricId: 'a' }, { constant: '88' }] } }] };
    const check = { id: 'c', status: 'passed', draftRevision: 2, complete: true, approvedReviews: [{ id: 'review2', reviewer_id: 33 }] };
    const { m, dialog } = harness(async (url, options) => {
        if (url === '/models/m') return { model: { id: 'm', definition, publishedVersion: 2 } };
        if (url.endsWith('/publish')) { published = JSON.parse(options.body); return { version: { version: 2 } }; }
        if (url.endsWith('/checks/c')) return { check };
        return { review: { definition, reviewerId: 33, status: 'requested', manifest: { members: [] }, report: {}, proposal: {} } };
    });
    await m.consumerAction('open-review', 'review2');
    for (const pattern of [/regionId/, /code/, /北区/, /实付 × 88/]) assert.match(dialog.markup, pattern);
    m.state.selected.scope = 'shared'; m.state.check = check;
    await m.action('publish');
    assert.match(dialog.markup, /review2/);
    await dialog.submit({ reviewId: 'review2' });
    assert.equal(published.reviewId, 'review2');
});

test('共享看板按当前用户记录任务编号，读取本人结果且用户变更后不再复用', async () => {
    const { app, m, run, listeners, dialog, legacy } = harness(async () => ({ job: run }));
    const dashboard = { id: 'd', items: [{ id: 'i', sourceType: 'model', version: 1, modelId: 'm', publishedVersion: 1 }], isOwner: false,
        lastSnapshot: { items: [{ itemId: 'i', status: 'requires_run' }] } };
    app.state.activeDashboard = dashboard;
    const click = (action, dataset) => listeners.click({ preventDefault() {}, target: { closest: selector => selector === '[data-analysis-model-item-' + action + ']' ? { dataset } : null } });
    click('run', { analysisModelItemRun: 'i' }); await settle();
    const item = dashboard.lastSnapshot.items[0];
    assert.equal(m.personalSnapshot(dashboard, item).runId, 'run');
    click('result', { analysisModelItemResult: 'i' }); await settle();
    assert.match(dialog.markup, /77.00/);
    legacy.currentUser.id = 34;
    assert.equal(m.personalSnapshot(dashboard, item).runId, undefined);
    assert.equal(item.status, 'requires_run');
});

test('CSV 与 Excel 回读区分动态币种、未匹配、空值和总计', async t => {
    const os = require('node:os');
    const XLSX = require('@e965/xlsx');
    const { exportModelResult } = require('../server/services/data-analysis/bi/export-result');
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pivot-bi-export-'));
    t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
    const inputResult = path.join(root, 'input.ndjson');
    const records = [true, false, null].map(unmatched => ({
        isTotal: unmatched === null,
        members: { region: { unmatched, label: null, key: [null] } },
        values: { sales: { value: '129.00', unit: '元', currency: 'USD' } }
    }));
    await fs.promises.writeFile(inputResult, records.map(row => JSON.stringify(row)).join('\n'));
    for (const format of ['csv', 'xlsx']) {
        await exportModelResult({ definition: { dimensions: [{ id: 'region', name: '地区', nullLabel: '待填' }], metrics: [{ id: 'sales', name: '销售额' }] },
            query: { dimensions: ['region'], metrics: ['sales'] }, inputResult, outputRoot: root, format, metadata: { coverage: 'partial', dataTimes: [] } });
        const book = XLSX.read(await fs.promises.readFile(path.join(root, 'result.' + format)), { type: 'buffer', raw: true });
        const [head, ...rows] = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true, defval: '' });
        const lines = rows.filter(row => row[0] !== 'metadata');
        assert.deepEqual(lines.map(row => row[head.indexOf('region：是否匹配')]), ['否', '是', '']);
        assert.deepEqual(lines.map(row => row[3]), ['未匹配', '待填', '']);
        assert.equal(lines[0][head.indexOf('sales：币种')], 'USD');
        assert.equal(lines[0][head.indexOf('sales：单位')], '元');
    }
});
