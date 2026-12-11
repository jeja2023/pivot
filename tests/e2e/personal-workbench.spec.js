/* global document, window -- 浏览器回调在页面上下文运行。 */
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
    const login = await page.request.post('/api/auth/login', {
        data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
    });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#personal-workbench-modal')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('经营周报工作流', { exact: true })).toBeVisible();
}

for (const width of [1366, 390]) {
    test(`个人工作台在 ${width}px 保留普通对话及常用应用入口，显示真实字段对应的待办与自动化`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        if (width === 390) await page.emulateMedia({ colorScheme: 'dark' });
        await openHome(page);

        const workbench = page.locator('#personal-workbench-modal');
        await expect(workbench.getByRole('button', { name: '知识库', exact: true })).toBeVisible();
        await expect(workbench.getByRole('button', { name: '工具库', exact: true })).toBeVisible();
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
    await expect(page.locator('#agent-run-detail-modal')).toBeVisible();
    await page.locator('#agent-run-detail-close').click();
    await expect(page.locator('#agent-run-detail-modal')).toBeHidden();
    await expect(page.locator('#agent-workbench-modal')).toBeHidden();
    await expect(workbench).toBeVisible();
    await expect(workbench.getByRole('button', { name: /请核对周报结果/ })).toBeAttached();
});

test('工作台的待办独立加载，自动化入口收为三个标签', async ({ page }) => {
    await page.route('**/api/agents/inbox?limit=100', route => route.fulfill({ json: { data: [] } }));
    await openHome(page);
    const requests = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    const workbench = page.locator('#personal-workbench-modal');
    await workbench.locator('[data-personal-action="open-inbox"]').click();
    const agent = page.locator('#agent-workbench-modal');
    await expect(agent.locator('#agent-workspace-title')).toHaveText('待办中心');
    await expect(agent.locator('[data-agent-inbox-filter="all"]')).toBeVisible();
    await expect(agent.locator('.automation-primary-tabs')).toBeHidden();
    expect(requests).toContain('/api/agents/inbox');
    for (const path of ['/api/agents/goals', '/api/agents/quality', '/api/agents/channels', '/api/agents/tools/reliability']) {
        expect(requests).not.toContain(path);
    }
    await agent.locator('#agent-modal-close').click();
    await expect(workbench).toBeVisible();
    await workbench.locator('.personal-rail-nav [data-personal-action="open-automation"]').click();
    const automation = page.locator('#agent-dag-workbench-modal');
    await expect(automation.getByRole('tab')).toHaveText(['工作流', '计划任务', '运行记录']);
});

test('窄屏工作台直达工具库和知识库，所选专题可带入下一条对话', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await openHome(page);
    const workbench = page.locator('#personal-workbench-modal');
    await workbench.getByRole('button', { name: '工具库', exact: true }).click();
    await expect(page.locator('#mcp-workbench-modal')).toBeVisible();
    await page.locator('#mcp-modal-close').click();
    await expect(workbench).toBeVisible();
    await workbench.getByRole('button', { name: '知识库', exact: true }).click();
    await expect(page.locator('#knowledge-workbench-modal')).toBeVisible();
    await page.evaluate(() => {
        const scope = document.getElementById('rag-collection-filter');
        const selected = document.createElement('option');
        selected.value = '78';
        selected.textContent = '验收专题';
        scope.append(selected);
        scope.value = '78';
    });
    const handoff = await page.evaluate(() => {
        const chat = window.Pivot.moduleApi('chat.autoRoute');
        const queue = chat.queueRagRetrievalForNextMessage;
        let scope;
        chat.queueRagRetrievalForNextMessage = value => { scope = value; queue(value); };
        document.getElementById('rag-docs-chat-btn').click();
        chat.queueRagRetrievalForNextMessage = queue;
        return scope;
    });
    expect(handoff).toEqual({ collectionId: 78 });
    await expect(page.locator('#user-input')).toBeFocused();
});
