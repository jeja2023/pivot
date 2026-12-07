/* global window -- 浏览器回调在页面上下文运行。 */
'use strict';

const { test, expect } = require('@playwright/test');

async function openHome(page) {
    await page.route('**/api/user/workbench-summary', route => route.fulfill({ json: {
        dashboard: {
            shortcuts: ['presentations', 'official-writing', 'data-analysis', 'ocr', 'pdf-tools', 'workflows'],
            inbox: [{ id: 'run:home-hold', sourceType: 'run', runId: 'home-hold', status: 'awaiting_commit', title: '请核对周报结果', unread: true }],
            automation: {
                plans: [{ id: 501, name: '每周经营周报', nextRunAt: new Date(Date.now() + 3600000).toISOString(), lastRunId: 'home-last-run', lastRunStatus: '已完成' }],
                workflows: [{ id: 502, name: '经营周报工作流', version: 2 }]
            },
            recentWork: [{ id: 'home-last-run', kind: 'run', title: '经营周报运行', meta: '计划任务 · 已完成', updatedAt: new Date().toISOString() }]
        }
    } }));
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#personal-workbench-modal')).toBeVisible();
    await expect(page.getByText('经营周报工作流', { exact: true })).toBeVisible();
}

for (const width of [1366, 390]) {
    test(`个人工作台在 ${width}px 保留普通对话及常用应用入口，显示真实字段对应的待办与自动化`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        if (width === 390) await page.emulateMedia({ colorScheme: 'dark' });
        await openHome(page);

        const workbench = page.locator('#personal-workbench-modal');
        await expect(workbench.locator('[data-personal-shortcut]')).toHaveCount(6);
        await expect(workbench.getByRole('button', { name: '全部应用' })).toBeVisible();
        await expect(workbench.getByRole('button', { name: /请核对周报结果/ })).toContainText('待提交');
        await expect(workbench.getByRole('button', { name: /查看每周经营周报上次运行/ })).toHaveText('上次：已完成');
        await expect(workbench.locator('.personal-card-assistant')).toHaveCount(0);
        await expect(workbench.locator('.personal-automation-footer')).toHaveCount(0);
        await expect(workbench.getByRole('button', { name: '查看工作流', exact: true })).toHaveCount(1);
        await expect(workbench.getByRole('button', { name: '运行记录', exact: true })).toHaveCount(1);
        const hasOverflow = await workbench.locator('.personal-workbench-scroll').evaluate(node => node.scrollWidth > node.clientWidth + 1);
        expect(hasOverflow).toBe(false);

        const prompt = '请根据资料起草周报提纲';
        await workbench.locator('#personal-quick-task').fill(prompt);
        await workbench.getByRole('button', { name: '开始对话' }).click();
        await expect(page.locator('#user-input')).toHaveValue(prompt);
        await expect(page.locator('#user-input')).toBeFocused();
        await expect(page.locator('#message-container .message')).toHaveCount(0);
    });
}

test('首页快捷入口直达 PDF 应用，工作流、计划和待办打开对应记录', async ({ page }) => {
    await page.route('**/api/agents/schedules', route => route.fulfill({ json: {
        data: [{ id: 501, name: '每周经营周报', goal: '汇总经营指标', status: 'active', frequency: 'daily', time_of_day: '09:00', run_config: {} }]
    } }));
    await page.route('**/api/agents/workflows', route => route.fulfill({ json: {
        data: [{ id: 502, name: '经营周报工作流', is_owner: true, can_edit: true, published_version: 2, dag_spec: { nodes: [] } }]
    } }));
    await openHome(page);
    const workbench = page.locator('#personal-workbench-modal');
    await workbench.locator('[data-personal-shortcut="pdf-tools"]').click();
    await expect(page.locator('#pdf-tools-view')).toBeVisible();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').returnFromWorkspace());
    await workbench.getByRole('button', { name: /^每周经营周报/ }).click();
    await expect(page.locator('#automation-schedules-panel')).toBeVisible();
    await expect(page.locator('#agent-schedule-editor-name')).toHaveValue('每周经营周报');
    await page.locator('#agent-schedule-editor-close').click();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').returnFromWorkspace());
    await workbench.getByRole('button', { name: /^经营周报工作流/ }).click();
    await expect(page.locator('#automation-editor-view')).toBeVisible();
    await expect(page.locator('#automation-workspace-title')).toHaveText('工作流详情');
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').returnFromWorkspace());

    const detailRequest = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/agents/runs/home-hold'));
    await workbench.getByRole('button', { name: /请核对周报结果/ }).click();
    await detailRequest;
    await expect(workbench.getByRole('button', { name: /请核对周报结果/ })).toBeAttached();
});
