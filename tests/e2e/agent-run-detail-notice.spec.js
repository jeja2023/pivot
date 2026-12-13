/* global window */
'use strict';
const { test, expect } = require('@playwright/test');

test('任务详情默认加载完整记录与诊断，仅部分诊断降级时展示紧凑重试条且切换不串数据', async ({ page }) => {
    test.setTimeout(90000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const runs = ['detail-a', 'detail-b', 'detail-c', 'detail-d'].map(id => ({ id, title: `任务 ${id}`, goal: `目标 ${id}`, status: 'cancelled', run_mode: 'standard', tool_policy: 'builtin_only', metadata: {}, created_at: '2026-11-17 10:00:00' }));
    let retryRequests = 0, aStage = 'partial', failC = true, bStage = 'clean';
    let releaseFull;
    const fullGate = new Promise(resolve => { releaseFull = resolve; });
    await page.route(/\/api\/agents\/runs\?.*$/, route => route.fulfill({ json: { data: runs, total: runs.length, page: 1, limit: 20 } }));
    await page.route(/\/api\/agents\/runs\/detail-[abcd](?:\?.*)?$/, async route => {
        const url = new URL(route.request().url()), id = url.pathname.split('/').at(-1), run = runs.find(item => item.id === id);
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
