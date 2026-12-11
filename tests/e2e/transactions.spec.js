'use strict';
/* global window, FormData, File */
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
// 让关系图用例可以拦截脚本请求，避免请求被应用的服务工作线程先行处理。
const transactionGraphTest = test.extend({ serviceWorkers: 'block' });
test('资金分析真实应用完成映射、精确统计、分类修正、报告下载和导图联动', async ({ page }) => {
    test.setTimeout(120000); const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/chat'); await page.locator('#username').fill('admin'); await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123'); await page.locator('#auth-submit').click(); await expect(page.locator('#app')).toBeVisible();
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
    const modelName = `资金分析测试模型${Date.now()}`;
    expect((await page.request.post('/api/models', { headers: { 'x-csrf-token': csrf }, data: { name: modelName, url: process.env.E2E_MODEL_URL, model_name: 'finance-e2e' } })).ok()).toBeTruthy();
    const models = await (await page.request.get('/api/models?limit=100')).json(); const model = models.data.find(item => item.name === modelName);
    expect((await page.request.put('/api/settings/default-model', { headers: { 'x-csrf-token': csrf }, data: { default_model_id: model.id } })).ok()).toBeTruthy();
    const dataset = await page.evaluate(async () => {
        const form = new FormData(); form.append('name', '资金分析发布验收'); form.append('file', new File(['account,peer,time,amount,memo,direction,收支方向\n000123,000456,2026/10/1 10:00,+000.10,工资,入账,出\n000123,000456,2026年10月1日 11:00,000.20,工资,入账,出\n'], '交易.csv', { type: 'text/csv' }));
        const response = await window.Pivot.legacy.apiFetch('/api/apps/data-analysis/datasets', { method: 'POST', body: form }); if (!response.ok) throw new Error(await response.text()); return (await response.json()).dataset;
    });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'data-analysis' }));
    await page.waitForFunction(id => window.Pivot.legacy.PivotDataAnalysis?.state.datasets.some(row => row.id === id), dataset.id);
    await page.locator('[data-data-analysis-tab="transactions"]').click();
    await page.locator('#finance-dataset').selectOption(dataset.id);
    await page.locator('[data-data-analysis-tab="overview"]').click();
    await page.locator('[data-data-analysis-tab="transactions"]').click();
    await expect(page.locator('#finance-dataset')).toHaveValue(dataset.id);
    await page.getByRole('button', { name: '新建资金分析', exact: true }).first().click();
    const key = name => dataset.columns.find(column => column.name === name).key;
    const setup = page.getByRole('dialog', { name: '开始资金分析' });
    for (const [field, name] of Object.entries({ account: 'account', counterpartyAccount: 'peer', time: 'time', amount: 'amount' })) {
        await expect(setup.locator(`#finance-field-${field}`)).toHaveValue(key(name));
    }
    await expect(setup.locator('#finance-categories')).toBeHidden();
    await expect(setup.locator('#finance-field-direction')).toBeHidden();
    await expect(setup.locator('#finance-input-samples')).toContainText('000.10');
    const start = setup.getByRole('button', { name: '开始分析', exact: true });
    await expect(start).toBeInViewport();
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(start).toBeInViewport();
    await expect(setup.locator('#finance-categories')).toBeHidden();
    await page.setViewportSize(desktop);
    await start.click();
    await expect(setup.locator('#finance-dialog-status')).toContainText('请确认用金额正负还是用收支方向列');
    await setup.locator('#finance-mode').selectOption('direction');
    await expect(setup.locator('#finance-field-direction')).toBeVisible();
    await expect(setup.locator('#finance-field-direction')).toHaveValue('');
    await setup.locator('#finance-field-direction').selectOption(key('direction'));
    await setup.getByText('更多设置', { exact: true }).click();
    await expect(setup.locator('#finance-field-memo')).toHaveValue(key('memo'));
    await setup.locator('#finance-categories').fill('工资=工资收入');
    await setup.locator('#finance-thresholds').fill('CNY=0.10');
    await setup.locator('#finance-accounts').fill('000123\n000789');
    await setup.getByText('更多设置', { exact: true }).click();
    const captured = [];
    const createPath = '**/api/apps/data-analysis/transactions';
    await page.route(createPath, async route => {
        captured.push(route.request().postDataJSON());
        if (captured.length === 1) await route.fulfill({ status: 503, json: { error: '测试网络重试' } });
        else await route.continue();
    });
    await page.evaluate(() => Object.defineProperty(window.crypto, 'randomUUID', { configurable: true, value: undefined }));
    await start.click();
    await expect(setup.locator('#finance-dialog-status')).toContainText('测试网络重试');
    await start.click();
    const result = page.getByRole('dialog', { name: '资金分析结果' });
    await expect(result.getByRole('button', { name: '账户往来与流水追溯', exact: true })).toBeVisible({ timeout: 30000 });
    await page.unroute(createPath);
    await page.evaluate(() => { delete window.crypto.randomUUID; });
    expect(captured).toHaveLength(2);
    expect(captured[0].requestKey).toBe(captured[1].requestKey);
    expect(captured[1].accounts).toEqual(['000123', '000789']);
    await result.getByText('待核验线索（2 项）', { exact: true }).click();
    await result.getByLabel('线索类型').selectOption('largeAmount');
    await expect(result.locator('#finance-evidence-status')).toHaveText('共 2 项。');
    await expect(result.getByText('工资收入', { exact: true })).toBeHidden();
    await result.getByText('更多统计和说明', { exact: true }).click();
    await expect(result.getByText('工资收入', { exact: true })).toBeVisible();
    await expect(page.locator('#finance-dialog tbody').first().getByText('0.30').first()).toBeVisible();
    await page.getByRole('button', { name: '账户往来与流水追溯', exact: true }).click();
    const flows = page.getByRole('region', { name: '账户往来与流水追溯' });
    await flows.getByLabel('账号或尾号').fill('0123');
    await flows.getByRole('button', { name: '查找账户', exact: true }).click();
    await expect(flows.getByRole('status')).toContainText('共 1 个账户');
    await flows.getByRole('button', { name: '查看往来', exact: true }).click();
    await expect(flows.getByRole('table')).toContainText('流入');
    await flows.getByRole('button', { name: '查看流水', exact: true }).click();
    await expect(flows.getByRole('table')).toContainText('2026-10-01 10:00:00');
    await expect(flows.getByRole('status')).toContainText('共 2 条流水');
    await flows.getByRole('button', { name: '展开对手账户', exact: true }).click();
    await expect(flows.getByRole('table')).toContainText('流出');
    await expect(flows).toContainText('当前范围没有它自身的记账记录');
    await flows.getByRole('button', { name: '返回上一账户', exact: true }).click();
    await expect(flows.getByRole('table')).toContainText('流入');
    await expect(result.getByLabel('解读模型')).toHaveValue(String(model.id));
    await page.getByRole('button', { name: 'AI 解读', exact: true }).click(); await expect(page.locator('#finance-ai')).toContainText('请核对原始交易记录', { timeout: 20000 });
    await expect(page.locator('#finance-ai').getByRole('heading', { name: '事实依据' })).toBeVisible();
    await page.getByRole('button', { name: '生成 Word', exact: true }).click(); await expect(page.locator('#finance-outputs')).toContainText('已生成', { timeout: 20000 });
    const download = page.waitForEvent('download'); await page.locator('[data-finance="download"]').click(); const downloaded = await download; expect(downloaded.suggestedFilename()).toMatch(/\.docx$/);
    await page.getByRole('button', { name: '生成导图', exact: true }).click(); await expect(page.locator('[data-finance="open-map"]')).toBeVisible({ timeout: 15000 });
    fs.mkdirSync(path.resolve('output/mindmaps'), { recursive: true }); await page.screenshot({ path: path.resolve('output/mindmaps/transaction-report.png'), fullPage: true });
    await page.locator('[data-finance="open-map"]').click(); await expect(page.locator('#mindmap-outline')).toContainText('资金交易分析'); await expect(page.locator('#mindmap-outline')).toContainText('0.30');
    await page.getByRole('button', { name: '文档列表', exact: true }).click(); await page.locator('#mindmap-more-btn').click(); await page.locator('#mindmap-more-menu [data-mm-action="dataset-mapping"]').click();
    await page.locator('#mindmap-source-dataset').selectOption(dataset.id); await page.getByRole('button', { name: '配置层级', exact: true }).click();
    await page.locator('#mindmap-source-level-1').selectOption(key('account')); await page.locator('#mindmap-source-level-2').selectOption(key('peer')); await page.locator('#mindmap-source-aggregation').selectOption('sum'); await page.locator('#mindmap-source-metric').selectOption(key('amount'));
    await page.getByRole('button', { name: '生成预览', exact: true }).click(); await expect(page.locator('#mindmap-dialog-body')).toContainText('0.30000000'); await page.getByRole('button', { name: '保存为个人导图', exact: true }).click();
    await expect(page.locator('#mindmap-outline')).toContainText('0.30000000'); await page.getByRole('button', { name: '刷新来源数据', exact: true }).click(); await page.getByRole('button', { name: '确认', exact: true }).click(); await expect(page.locator('#mindmap-save-status')).toContainText('来源数据没有变化');
    expect(errors).toEqual([]);
    await page.evaluate(async id => { await window.Pivot.legacy.apiFetch(`/api/apps/data-analysis/datasets/${id}`, { method: 'DELETE' }); }, dataset.id);
});

transactionGraphTest('资金关系图可逐层展开并按连线核对记账侧和来源行', async ({ page }) => {
    test.setTimeout(90000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#app')).toBeVisible();
    const csv = [
        'account,peer,time,amount,currency',
        '00001001,00001002,2026-10-01 09:00:00,-100.12345678,CNY',
        '00001002,00001001,2026-10-01 09:00:01,100.12345678,CNY',
        '00001001,00001002,2026-10-02 10:00:00,-9.22,USD',
        '00001002,00001003,2026-10-03 11:00:00,-40.00,CNY',
        '00001003,00001004,2026-10-03 12:00:00,-15.00,CNY',
        '00001001,00001001,2026-10-04 12:00:00,-5.00,CNY',
        '00001001,,2026-10-04 13:00:00,1.00,CNY'
    ].join('\n');
    const { dataset, job } = await page.evaluate(async content => {
        const api = '/api/apps/data-analysis';
        const request = async (url, payload) => {
            const response = await window.Pivot.legacy.apiFetch(api + url, payload);
            if (!response.ok) throw new Error(await response.text());
            return response.json();
        };
        const form = new FormData();
        form.append('name', '资金关系图浏览器验证');
        form.append('file', new File([content], '往来.csv', { type: 'text/csv' }));
        const { dataset } = await request('/datasets', { method: 'POST', body: form });
        const key = name => dataset.columns.find(column => column.name === name).key;
        const mapping = { account: key('account'), counterpartyAccount: key('peer'), time: key('time'), amount: key('amount'), currency: key('currency') };
        const { job } = await request('/transactions', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ datasetId: dataset.id, mapping, amountMode: 'signed', requestKey: `finance-graph-e2e:${dataset.id}` })
        });
        return { dataset, job };
    }, csv);
    await expect.poll(async () => (await (await page.request.get(`/api/apps/data-analysis/transactions/${job.id}`)).json()).job.status).toBe('succeeded');
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'data-analysis' }));
    await page.waitForFunction(id => window.Pivot.legacy.PivotDataAnalysis?.state.datasets.some(row => row.id === id), dataset.id);
    await page.locator('[data-data-analysis-tab="transactions"]').click();
    await page.locator('#finance-dataset').selectOption(dataset.id);
    await page.locator('#finance-runs').getByRole('button', { name: '查看结果', exact: true }).click();
    const result = page.getByRole('dialog', { name: '资金分析结果' });
    const openGraph = result.getByRole('button', { name: '打开资金关系图', exact: true });
    const graph = page.getByRole('dialog', { name: '资金关系图', exact: true });
    const canvas = graph.locator('.finance-graph-canvas');
    const toolbar = graph.locator('.finance-graph-toolbar');
    const picker = graph.getByLabel('查看账户或连线');
    const evidence = graph.getByRole('table');
    const resultBody = result.locator('.workspace-modal-body');
    const resultHeight = await resultBody.evaluate(element => element.scrollHeight);
    const viewportZoom = () => canvas.evaluate(element => window.echarts?.getInstanceByDom(element)?.getOption()?.series?.[0]?.zoom ?? 0);
    let releaseChartScript;
    const chartScriptReleased = new Promise(resolve => { releaseChartScript = resolve; });
    await page.route(/\/common\/vendor\/echarts\.min\.js(?:\?|$)/, async route => {
        await chartScriptReleased;
        await route.continue();
    }, { times: 1 });
    try {
        await openGraph.click();
        await expect(graph).toContainText('全局概览');
        await expect(graph).toContainText('已显示 4 个账户、7 组往来');
        // 模拟账户数据先返回，关系图脚本仍在加载的情况。
        expect(await viewportZoom()).toBe(0);
    } finally {
        releaseChartScript();
    }
    await expect.poll(viewportZoom, { timeout: 15000 }).toBeGreaterThan(1.15);
    await expect(graph.getByText('图例与口径', { exact: true })).toBeVisible();
    const toolbarBounds = () => toolbar.locator('select, input, button:visible').evaluateAll(controls => controls.map(control => {
        const { top, height } = control.getBoundingClientRect();
        return { top, height };
    }));
    const assertAlignedToolbar = async () => {
        const bounds = await toolbarBounds();
        expect(bounds.every(control => Math.abs(control.top - bounds[0].top) < 1)).toBeTruthy();
        expect(bounds.every(control => control.height === bounds[0].height)).toBeTruthy();
    };
    await assertAlignedToolbar();
    const nodeColors = () => canvas.evaluate(element => {
        const data = window.echarts.getInstanceByDom(element).getOption().series[0].data;
        const dialog = element.closest('dialog');
        return ['root', 'own', 'peer'].map(kind => {
            const legendColor = window.getComputedStyle(dialog.querySelector(`.finance-graph-${kind}`)).color;
            return [legendColor, data.some(node => node.itemStyle.color === legendColor)];
        });
    });
    const [rootColor, ownColor, peerColor] = await nodeColors();
    expect(new Set([rootColor[0], ownColor[0], peerColor[0]]).size).toBe(3);
    expect([rootColor[1], ownColor[1], peerColor[1]]).toEqual([false, true, true]);
    const chooseAccount = async tail => picker.selectOption({ label: await picker.locator('optgroup[label="账户"] option').filter({ hasText: tail }).textContent() });
    await picker.selectOption('edge:5');
    await expect(evidence.getByRole('row').nth(1).getByRole('cell').first()).toHaveText('5');
    const viewport = page.viewportSize();
    const webBounds = await graph.boundingBox();
    expect(webBounds.width).toBeGreaterThan(viewport.width * 0.9);
    expect(webBounds.y).toBeGreaterThanOrEqual(24);
    expect(Math.abs(webBounds.y * 2 + webBounds.height - viewport.height)).toBeLessThan(2);
    expect((await canvas.boundingBox()).height).toBeGreaterThan(webBounds.height * 0.68);
    await page.locator('body').evaluate(body => body.classList.add('pivot-desktop-runtime'));
    const desktopBounds = await graph.boundingBox();
    expect(desktopBounds.y).toBeGreaterThanOrEqual(54);
    expect(Math.abs((desktopBounds.y - 30) - (viewport.height - desktopBounds.y - desktopBounds.height))).toBeLessThan(2);
    expect(await graph.evaluate(element => window.getComputedStyle(element, '::backdrop').top)).toBe('30px');
    await page.locator('body').evaluate(body => body.classList.remove('pivot-desktop-runtime'));
    await chooseAccount('1001');
    await graph.getByRole('button', { name: '聚焦账户', exact: true }).click();
    await expect(graph).toContainText('已显示 2 个账户、5 组往来');
    await assertAlignedToolbar();
    expect((await nodeColors())[0]).toEqual([rootColor[0], true]);
    await graph.getByRole('button', { name: '返回全局概览' }).click();
    await expect(graph).toContainText('已显示 4 个账户、7 组往来');
    await page.keyboard.press('Escape');
    await expect(graph).toBeHidden();
    await expect(openGraph).toBeFocused();
    expect(await resultBody.evaluate(element => element.scrollHeight)).toBe(resultHeight);

    await result.getByRole('button', { name: '账户往来与流水追溯', exact: true }).click();
    const flows = result.getByRole('region', { name: '账户往来与流水追溯' });
    await flows.getByLabel('账号或尾号').fill('1001');
    await flows.getByRole('button', { name: '查找账户', exact: true }).click();
    await expect(flows.getByRole('status')).toHaveText('共 1 个账户。');
    await flows.getByRole('button', { name: '查看往来', exact: true }).click();
    await expect(flows.getByRole('table')).toContainText('USD');
    await flows.getByRole('button', { name: '查看该账户关系图', exact: true }).click();
    await expect(graph).toContainText('已显示 2 个账户、5 组往来');
    await expect(canvas.locator('canvas').first()).toBeVisible();
    const initialLinks = await canvas.evaluate(element => window.echarts.getInstanceByDom(element).getOption().series[0].links);
    expect(initialLinks.filter(link => ['edge:1', 'edge:2', 'edge:3'].includes(link.id)).map(link => link.lineStyle.curveness).sort()).toEqual([-0.22, 0, 0.22]);
    expect(initialLinks.find(link => link.id === 'edge:1').symbol[1]).toBe('arrow');
    expect(initialLinks.find(link => link.id === 'edge:6').symbol[1]).toBe('none');

    await expect.poll(() => canvas.evaluate(element => {
        const chart = window.echarts.getInstanceByDom(element);
        return chart.getViewOfSeriesModel(chart.getModel().getSeriesByIndex(0))._layouting;
    }), { timeout: 15000 }).toBe(false);
    const position = await canvas.evaluate(element => {
        const chart = window.echarts.getInstanceByDom(element);
        const series = chart.getModel().getSeriesByIndex(0);
        const edges = series.getEdgeData();
        const index = chart.getOption().series[0].links.findIndex(link => link.id === 'edge:1');
        const line = edges.getItemGraphicEl(index);
        const [start, end, control] = edges.getItemLayout(index).map(point => series.coordinateSystem.dataToPoint(point));
        const handler = chart.getZr().handler;
        for (const fraction of [0.5, 0.4, 0.6, 0.3, 0.7, 0.25, 0.75]) {
            const point = axis => Math.round(start[axis] * (1 - fraction) ** 2 + control[axis] * 2 * fraction * (1 - fraction) + end[axis] * fraction ** 2);
            const x = point(0), y = point(1);
            if (x < 0 || y < 0 || x >= element.clientWidth || y >= element.clientHeight) continue;
            for (let target = handler.findHover(x, y).target; target; target = target.parent) {
                if (target === line) return { x, y };
            }
        }
        throw new Error('资金连线没有可点击的位置');
    });
    await canvas.click({ position });
    await expect(picker).toHaveValue('edge:1');
    await expect(evidence).toContainText('100.12345678');
    await expect(evidence.getByRole('row').nth(1).getByRole('cell').first()).toHaveText('1');
    await picker.selectOption('edge:2');
    await expect(evidence.getByRole('row').nth(1).getByRole('cell').first()).toHaveText('2');
    await expect(graph.locator('.finance-graph-evidence .finance-flow-trail')).toContainText(/1002（账户 \d+）记账$/);

    await canvas.scrollIntoViewIfNeeded();
    const nodePosition = () => canvas.evaluate(element => {
        const chart = window.echarts.getInstanceByDom(element);
        const node = chart.getModel().getSeriesByIndex(0).getData().getItemGraphicEl(0);
        return node.getSymbolPath().transformCoordToGlobal(0, 0);
    });
    const [nodeX, nodeY] = await nodePosition();
    const box = await canvas.boundingBox();
    await page.mouse.move(box.x + nodeX, box.y + nodeY);
    await page.mouse.down();
    await page.mouse.move(box.x + nodeX + 38, box.y + nodeY + 18, { steps: 6 });
    const [movedX, movedY] = await nodePosition();
    await page.mouse.up();
    expect(Math.hypot(movedX - nodeX, movedY - nodeY)).toBeGreaterThan(18);

    await chooseAccount('1002');
    await graph.getByRole('button', { name: '展开账户', exact: true }).click();
    await expect(graph).toContainText('已显示 3 个账户、6 组往来');
    await chooseAccount('1003');
    await graph.getByRole('button', { name: '展开账户', exact: true }).click();
    await expect(graph).toContainText('已显示 4 个账户、7 组往来');
    await picker.selectOption('edge:5');
    await expect(evidence).toContainText('15.00');
    await expect(evidence.getByRole('row').nth(1).getByRole('cell').first()).toHaveText('5');
    await expect(graph.getByRole('button', { name: '展开账户', exact: true })).toBeHidden();
    await expect(graph.getByRole('button', { name: '重试', exact: true })).toBeHidden();

    const beforeZoom = await viewportZoom();
    await graph.getByRole('button', { name: '缩小关系图' }).click();
    expect(await viewportZoom()).toBeLessThan(beforeZoom);
    await graph.getByRole('button', { name: '适应画布' }).click();
    await expect.poll(viewportZoom).toBeGreaterThan(1.1);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(canvas).toBeVisible();
    const mobileBounds = await graph.boundingBox();
    expect(mobileBounds.x).toBeGreaterThanOrEqual(12);
    expect(mobileBounds.y).toBeGreaterThanOrEqual(12);
    await expect.poll(() => graph.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await expect.poll(() => canvas.evaluate(element => window.echarts.getInstanceByDom(element).getWidth() - element.clientWidth)).toBeLessThanOrEqual(1);

    await graph.getByLabel('币种', { exact: true }).selectOption('USD');
    await graph.getByRole('button', { name: '筛选', exact: true }).click();
    await expect(graph).toContainText('已显示 2 个账户、1 组往来');
    await picker.selectOption('edge:3');
    await expect(evidence).toContainText('9.22');
    await expect(evidence).toContainText('USD');
    await graph.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(flows.getByRole('table')).toContainText('USD');
    expect(errors).toEqual([]);
    await page.evaluate(async id => { await window.Pivot.legacy.apiFetch(`/api/apps/data-analysis/datasets/${id}`, { method: 'DELETE' }); }, dataset.id);
});
