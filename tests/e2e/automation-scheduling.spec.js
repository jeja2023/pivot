/* global window, document */
const { test, expect } = require('@playwright/test');
const { prepareGoalTestModel } = require('../helpers/agent-goal-e2e-model');

async function start(page, tab) {
    const response = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(response.ok()).toBeTruthy();
    await prepareGoalTestModel(page);
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app')).toBeVisible({ timeout: 15000 });
    await page.evaluate(tab => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench({ tab }), tab);
    return { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
}

async function submit(page, path, button, method = 'POST') {
    const posted = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method);
    await page.locator(button).click();
    const response = await posted;
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
}

test('窄屏周报保持周五周期，签名草案保留类型，手动目标能正式运行', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 390, height: 844 });
    const headers = await start(page, 'schedules');
    await page.locator('#automation-schedule-more summary').click();
    await page.locator('[data-automation-jump="goals"]').click();
    const header = await page.locator('.agent-modal-header').boundingBox();
    const back = await page.locator('#agent-modal-close').boundingBox();
    expect(back.y + back.height).toBeLessThanOrEqual(header.y + header.height);
    expect(await page.locator('#agent-goal-create').evaluate(button => button.scrollHeight <= button.clientHeight)).toBeTruthy();
    await page.locator('[data-agent-quick-goal="weekly-report"]').click();
    await expect(page.locator('#agent-goal-model')).not.toHaveValue('');
    const goals = '/api/agents/goals';
    const weekly = (await submit(page, goals, '#agent-goal-submit')).goal;
    expect(weekly.triggerSpec).toMatchObject({ frequency: 'weekly', dayOfWeek: 5, timeOfDay: '17:30' });
    const action = (goal, key) => '[data-agent-goal-action="' + key + '"][data-agent-goal-id="' + goal.id + '"]';
    await page.locator(action(weekly, 'edit')).click();
    await expect(page.locator('#agent-goal-model')).toBeEnabled();
    await page.locator('#agent-goal-title').fill('测试周报更名');
    const updated = await submit(page, goals + '/' + weekly.id, '#agent-goal-submit', 'PATCH');
    expect(updated.goal.triggerSpec).toEqual(weekly.triggerSpec);
    await page.locator('#agent-goal-create').click();
    await page.locator('#agent-goal-natural-input').fill('每个工作日 09:00 汇总项目风险');
    await page.locator('#agent-goal-draft-parse').click();
    await expect(page.locator('#agent-goal-frequency')).toHaveValue('weekdays');
    await page.locator('#agent-goal-kind').selectOption('goal');
    const draft = (await submit(page, goals, '#agent-goal-submit')).goal;
    expect(draft.kind).toBe('goal');
    expect(draft.nextRunAt).toBeTruthy();
    await page.locator('#agent-goal-create').click();
    await page.locator('#agent-goal-trigger').selectOption('manual');
    await page.locator('#agent-goal-title').fill('手动触发测试');
    await page.locator('#agent-goal-goal').fill('请回答目标已执行。');
    const manual = (await submit(page, goals, '#agent-goal-submit')).goal;
    const button = page.locator(action(manual, 'run'));
    await expect(button).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const result = await submit(page, goals + '/' + manual.id + '/run', action(manual, 'run'));
    expect(result.run.metadata.goalId).toBe(manual.id);
    await page.request.post('/api/agents/runs/' + result.run.id + '/cancel', { headers, data: {} });
    for (const goal of [weekly, draft, manual]) await page.request.delete(goals + '/' + goal.id, { headers });
});

test('我的目标分列单行展示，窄屏可横向滚动，末页连续编号并可查看失败原因', async ({ page }) => {
    const reason = '请核对执行模型。' + '详细提示'.repeat(20);
    const title = '例行任务 100 ' + '跨部门每周检查'.repeat(12);
    await start(page, 'schedules');
    await page.route('**/api/agents/goals?*', route => {
        const limit = Number(new URL(route.request().url()).searchParams.get('limit') || 100);
        const rows = Array.from({ length: 100 }, (_, index) => ({
            id: 'example-' + index, title: index === 99 ? title : '例行任务 ' + (index + 1), status: index === 99 ? 'paused' : 'active',
            kind: 'monitor', authorizationSpec: { timezone: 'America/Argentina/Buenos_Aires' },
            triggerSpec: { type: 'timer', frequency: 'weekdays', timeOfDay: '09:00' },
            lastError: index === 99 ? reason : ''
        }));
        return route.fulfill({ json: { data: rows.slice(0, limit) } });
    });
    await page.locator('#automation-schedule-more summary').click();
    await page.locator('[data-automation-jump="goals"]').click();
    const footer = page.locator('#agent-goals-pagination');
    await expect(footer).toContainText('共 100 条');
    const table = page.locator('.agent-goal-table');
    await expect(table.getByRole('columnheader')).toHaveText(['序号', '目标名称', '目标类型', '状态', '触发方式', '执行时区', '下次执行（北京时间）', '失败原因', '操作']);
    await expect(table.locator('tbody tr:first-child td:first-child')).toHaveText('1');
    await footer.getByRole('button', { name: '末页' }).click();
    const row = page.locator('.agent-goal-table tr').filter({ hasText: '例行任务 100' });
    await expect(table.locator('tbody tr td:first-child')).toHaveText(['97', '98', '99', '100']);
    await expect(row.locator('td')).toHaveCount(9);
    await expect(row.locator('td').nth(1)).toHaveText(title);
    await expect(row.locator('td').nth(2)).toHaveText('变化监控');
    await expect(row.locator('td').nth(5)).toHaveText('America/Argentina/Buenos_Aires');
    for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(table.locator('thead')).toBeVisible();
        expect(await table.locator('th, td').evaluateAll(cells => cells.every(cell =>
            window.getComputedStyle(cell).whiteSpace === 'nowrap' && window.getComputedStyle(cell).display === 'table-cell'))).toBe(true);
        const heights = await table.locator('tbody tr').evaluateAll(rows => rows.map(row => row.offsetHeight));
        expect(new Set(heights).size).toBe(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    const region = page.locator('.agent-goal-table-wrap');
    expect(await region.evaluate(node => node.scrollWidth > node.clientWidth)).toBeTruthy();
    const details = row.getByRole('button', { name: '查看原因' });
    await details.click();
    await expect(page.locator('#alert-message')).toHaveText(reason);
    await page.locator('#modal-alert-ok').click();
    await expect(details).toBeFocused();
    expect(await region.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
    await expect(row.getByRole('button', { name: '恢复' })).toBeVisible();
});

test('列表建计划和计划编辑共用发布版输入，并保留固定版本', async ({ page }) => {
    const headers = await start(page, 'workflows');
    const spec = name => ({ nodes: [
        { id: 'i', tool: 'workflow.input', input: { name, required: true, type: 'text' } },
        { id: 'out', tool: 'workflow.output', input: { name: 'result', value: '{{inputs.' + name + '}}' }, dependsOn: ['i'] }
    ] });
    const name = '计划发布参数回归';
    const api = '/api/agents/workflows';
    const created = await page.request.post(api, { headers, data: { name, dagSpec: spec('oldParameter') } });
    const workflow = (await created.json()).workflow;
    const path = api + '/' + workflow.id;
    expect((await page.request.post(path + '/publish', { headers, data: { version: 'current' } })).ok()).toBeTruthy();
    expect((await page.request.put(path, { headers, data: { name, expectedVersion: workflow.current_version, dagSpec: spec('newParameter') } })).ok()).toBeTruthy();
    await page.evaluate(() => window.Pivot.moduleApi('agent.workflowBridge').reload());
    const action = page.locator('[data-automation-workflow-schedule="' + workflow.id + '"]');
    await action.locator('xpath=ancestor::details/summary').click();
    await action.click();
    await page.locator('#agent-workflow-schedule-version').selectOption('pin');
    const fields = page.locator('#agent-workflow-schedule-inputs');
    await fields.locator('[data-product-input="oldParameter"]').fill('固定参数');
    await expect(fields.locator('[data-product-input="newParameter"]')).toHaveCount(0);
    const { schedule } = await submit(page, '/api/agents/schedules', '#agent-workflow-schedule-create');
    const config = typeof schedule.run_config === 'string' ? JSON.parse(schedule.run_config) : schedule.run_config;
    expect(config.dagInputs).toEqual({ oldParameter: '固定参数' });
    expect(config.workflowVersion).toBe('1');
    await page.locator('#agent-workflow-schedule-close').click();
    expect((await page.request.post(path + '/publish', { headers, data: { version: 'current' } })).ok()).toBeTruthy();
    await page.evaluate(scheduleId => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench({ tab: 'schedules', scheduleId }), schedule.id);
    await expect(page.locator('#agent-schedule-editor-inputs [data-product-input="oldParameter"]')).toHaveValue('固定参数');
    await page.locator('#agent-schedule-editor-version').selectOption('published');
    await expect(page.locator('#agent-schedule-editor-inputs [data-product-input="newParameter"]')).toBeVisible();
    await page.request.delete('/api/agents/schedules/' + schedule.id, { headers });
    await page.request.delete(path, { headers });
});
