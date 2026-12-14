/* global window */
'use strict';
const { test, expect } = require('@playwright/test');
const { prepareGoalTestModel } = require('../helpers/agent-goal-e2e-model');

test('模板恢复原模型、路由和零次重试，失效绑定不会沿用当前模型', async ({ page }) => {
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    await prepareGoalTestModel(page);
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench({ tab: 'tasks', create: true }));
    const composer = page.locator('#agent-task-editor-modal');
    const select = composer.locator('#agent-model-select');
    await expect(select).not.toHaveValue('');
    const model = await select.inputValue();
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
    const response = await page.request.post('/api/agents/templates', {
        headers: { 'x-csrf-token': csrf },
        data: { name: '模型还原模板', goalTemplate: '生成检查摘要', modelId: model, modelRouter: 'auto-load', retryLimit: 0 }
    });
    expect(response.status(), await response.text()).toBe(201);
    const { template } = await response.json();
    await select.evaluate(input => { input.value = ''; input.dispatchEvent(new window.Event('change')); });
    await composer.locator('#agent-footer-templates-btn').click();
    await page.locator(`[data-agent-template-id="${template.id}"]`).click();
    await expect(select).toHaveValue(model);
    await expect(composer.locator('#agent-selected-model-name')).not.toHaveText('请选择模型');
    await expect(composer.locator('#agent-model-router')).toHaveValue('auto-load');
    await expect(composer.locator('#agent-retry-limit')).toHaveValue('0');
    await page.route('**/api/agents/templates', route => route.fulfill({ json: { data: [
        { ...template, id: 'unavailable', model_id: null, model_unavailable: true }
    ] } }));
    await composer.locator('#agent-footer-templates-btn').click();
    await page.locator('[data-agent-template-id="unavailable"]').click();
    await expect(select).toHaveValue('');
    await expect(composer.locator('#agent-selected-model-name')).toHaveText('请选择模型');
});

test('任务详情默认加载完整记录与诊断，仅部分诊断降级时展示紧凑重试条且切换不串数据', async ({ page }) => {
    test.setTimeout(90000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const runs = ['detail-a', 'detail-b', 'detail-c', 'detail-d'].map(id => ({ id, title: `任务 ${id}`, goal: `目标 ${id}`, status: 'cancelled', run_mode: 'standard', tool_policy: 'builtin_only', metadata: {}, created_at: '2026-11-17 10:00:00' }));
    let retryRequests = 0, aStage = 'partial', failC = true, bStage = 'clean', partialRequests = 0;
    let releaseFull;
    const fullGate = new Promise(resolve => { releaseFull = resolve; });
    await page.route(/\/api\/agents\/runs\?.*$/, route => route.fulfill({ json: { data: runs, total: runs.length, page: 1, limit: 20 } }));
    await page.route(/\/api\/agents\/runs\/detail-[abcd](?:\?.*)?$/, async route => {
        const url = new URL(route.request().url()), id = url.pathname.split('/').at(-1), run = runs.find(item => item.id === id);
        if (url.searchParams.get('view') === 'progress') return route.fulfill({ json: { run } });
        expect(url.searchParams.get('view')).toBeNull();
        if (id === 'detail-c' && failC) { failC = false; return route.fulfill({ status: 503, json: { error: '详情暂不可用' } }); }
        if (id === 'detail-d') await new Promise(resolve => setTimeout(resolve, 1200));
        if (id === 'detail-a') {
            if (aStage === 'fail_once') {
                retryRequests++;
                aStage = 'gated_full';
                return route.fulfill({ status: 503, json: { error: '完整记录暂不可用' } });
            }
            if (aStage === 'gated_full') {
                retryRequests++;
                await fullGate;
                aStage = 'full';
            }
            const partial = aStage === 'partial';
            if (partial) partialRequests++;
            return route.fulfill({ json: { run, steps: [{ id: 1, step_index: 1, type: 'plan', title: partial ? '部分记录' : '完整记录', status: 'success' }],
                dagNodes: [], progress: { stepCount: 1, roundCount: 1, maxSteps: 30 }, trace: null, checkpoints: { total: 0 },
                diagnosticsDeferred: false, warnings: partial ? [{ code: 'DETAIL_SECTION_UNAVAILABLE' }] : [] } });
        }
        const partialB = id === 'detail-b' && bStage === 'partial';
        if (partialB) bStage = 'clean';
        return route.fulfill({ json: { run, steps: [{ id: 1, step_index: 1, type: 'plan', title: partialB ? '部分记录' : '完整记录', status: 'success' }],
            dagNodes: [], progress: { stepCount: 1, roundCount: 1, maxSteps: 30 }, trace: null, checkpoints: { total: 0 },
            diagnosticsDeferred: false, warnings: partialB ? [{ code: 'DETAIL_SECTION_UNAVAILABLE' }] : [] } });
    });
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench({ tab: 'tasks' }));
    await page.waitForFunction(() => typeof window.Pivot.legacy.openAgentRun === 'function');
    await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-b'));
    const detail = page.locator('#agent-tasks-detail-container'), notice = detail.locator('[data-agent-detail-notice]');
    await expect(detail).toBeVisible();
    await expect(notice).toHaveCount(0);
    await detail.getByRole('tab', { name: /执行步骤/ }).click();
    await expect(detail.locator('#agent-pane-steps')).toContainText('完整记录');
    await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-a'));
    await expect(notice).toHaveCount(1);
    await expect(notice.getByRole('button', { name: '重试加载完整记录' })).toBeEnabled();
    for (const width of [1366, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await expect.poll(() => notice.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        await expect(notice.getByRole('button', { name: '重试加载完整记录' })).toBeVisible();
    }
    await page.setViewportSize({ width: 1366, height: 844 });
    await notice.getByRole('button', { name: '重试加载完整记录' }).focus();
    await page.evaluate(async () => { for (let i = 0; i < 3; i++) await window.Pivot.legacy.openAgentRun('detail-a', { silent: true }); });
    await expect(notice).toHaveCount(1);
    await expect(notice.getByRole('button', { name: '重试加载完整记录' })).toBeFocused();
    const previous = partialRequests;
    await notice.getByRole('button', { name: '重试加载完整记录' }).click();
    await expect.poll(() => partialRequests).toBe(previous + 1);
    await expect(notice).toContainText('部分诊断暂时无法加载');
    await expect(notice.getByRole('button', { name: '重试加载完整记录' })).toBeEnabled();
    aStage = 'fail_once';
    await notice.getByRole('button', { name: '重试加载完整记录' }).click();
    await expect(notice).toContainText('完整记录暂不可用');
    await expect(detail.locator('#agent-pane-overview')).toContainText('目标 detail-a');
    await expect(detail.locator('#agent-detail-breadcrumb')).toBeVisible();
    await expect(notice.getByRole('button', { name: '重试加载完整记录' })).toBeEnabled();
    await notice.getByRole('button', { name: '重试加载完整记录' }).click();
    try {
        await expect.poll(() => retryRequests).toBe(2);
        await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-a', { silent: true }));
        expect(retryRequests).toBe(2);
    } finally { releaseFull(); }
    await expect(notice).toHaveCount(0);
    await detail.getByRole('tab', { name: /执行步骤/ }).click();
    await expect(detail.locator('#agent-pane-steps')).toContainText('完整记录');
    await page.evaluate(() => { window.detailReruns = 0; window.Pivot.legacy.rerunAgentRun = () => { window.detailReruns++; }; });
    await detail.locator('#agent-detail-header-actions [data-agent-rerun]').click();
    expect(await page.evaluate(() => window.detailReruns)).toBe(1);
    const actions = detail.locator('#agent-detail-header-actions');
    const showing = runs[1];
    for (const status of ['verifying', 'needs_input']) {
        showing.status = status;
        await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-b'));
        await expect(actions.locator('[data-agent-cancel]')).toHaveCount(1);
        await expect(actions.locator('[data-agent-rerun]')).toHaveCount(0);
        await expect(actions.locator('[data-agent-resume]')).toHaveCount(status === 'needs_input' ? 1 : 0);
        await detail.locator('#agent-pane-overview [data-agent-edit-run]').click();
        await expect(page.locator('#agent-task-edit-goal-input')).not.toBeEditable();
        await page.locator('#agent-task-edit-cancel-btn').click();
    }
    showing.status = 'completed';
    showing.next_run_goal = '下次仅汇总已确认事项';
    await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-b'));
    await expect(detail.locator('#agent-pane-overview')).toContainText(showing.next_run_goal);
    await expect(actions.locator('[data-agent-rerun]')).toHaveText('按新目标运行');
    await expect(actions.locator('[data-agent-resume]')).toHaveCount(0);
    delete showing.next_run_goal;
    showing.status = 'cancelled';
    await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-b'));
    await expect(notice).toHaveCount(0);
    await expect(detail.locator('#agent-pane-overview')).toContainText('目标 detail-b');
    await expect(detail.locator('#agent-pane-overview')).not.toContainText('目标 detail-a');
    await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-c'));
    await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-c', { silent: true }));
    await expect(detail.locator('#agent-pane-overview')).toContainText('详情暂不可用');
    await expect(detail.locator('#agent-detail-breadcrumb')).toBeVisible();
    await expect(detail.locator('#agent-pane-overview')).not.toContainText('目标 detail-b');
    await detail.getByRole('button', { name: '重试加载', exact: true }).click();
    await expect(detail.locator('#agent-pane-overview')).toContainText('目标 detail-c');
    await detail.locator('#agent-breadcrumb-back-btn').click();
    await expect(detail).toBeHidden();
    await expect(notice).toHaveCount(0);
    const delayed = page.waitForRequest(request => request.url().includes('/api/agents/runs/detail-d'));
    await page.evaluate(() => { void window.Pivot.legacy.openAgentRun('detail-d'); });
    await delayed;
    await detail.locator('#agent-breadcrumb-back-btn').click();
    await page.waitForTimeout(1500);
    await expect(detail).toBeHidden();
    await expect(notice).toHaveCount(0);
    bStage = 'partial';
    await page.evaluate(() => window.Pivot.legacy.openAgentRun('detail-b', { workflowPreview: true }));
    const modal = page.locator('#agent-run-detail-modal');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '重试加载完整记录' }).click();
    await expect(modal).toBeVisible();
    await expect(modal.locator('[data-agent-detail-notice]')).toHaveCount(0);
    await expect(modal.locator('#agent-run-detail')).toContainText('完整记录');
});
