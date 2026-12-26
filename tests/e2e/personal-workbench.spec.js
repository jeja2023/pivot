/* global window -- 浏览器回调在页面上下文运行。 */
'use strict';

const { test, expect } = require('@playwright/test');

const pendingRun = { id: 'run:home-hold', sourceType: 'run', runId: 'home-hold', status: 'awaiting_commit', title: '请核对周报结果', unread: true };

async function openHome(page, inbox = () => [pendingRun]) {
    await page.route('**/api/user/workbench-summary', route => route.fulfill({ json: {
        dashboard: {
            shortcuts: ['presentations', 'official-writing', 'data-analysis', 'ocr', 'pdf-tools', 'workflows'],
            shortcutOptions: [
                ['presentations', 'PPT 制作'], ['official-writing', '公文写作'], ['data-analysis', '数据分析'],
                ['ocr', '文字识别'], ['pdf-tools', 'PDF 工具'], ['workflows', '工作流'], ['regulations', '法规查询']
            ].map(([id, name]) => ({ id, name })),
            shortcutCapacity: 6,
            inbox: inbox(),
            automation: {
                plans: [{ id: 501, name: '每周经营周报', nextRunAt: new Date(Date.now() + 3600000).toISOString(), lastRunId: 'home-last-run', lastRunStatus: '已完成' }],
                workflows: [{ id: 502, name: '经营周报工作流', version: 2 }],
                recentRuns: [{ id: 'home-recent-run', title: '预算核对运行', status: 'completed', statusText: '已完成', kind: '工作流', updatedAt: new Date().toISOString() }]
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

async function mockWorkbenchRunDetails(page) {
    await page.route(/\/api\/agents\/runs\/home-(?:hold|notice|last-run|recent-run)(?:\?.*)?$/, route => {
        const id = new URL(route.request().url()).pathname.split('/').at(-1);
        return route.fulfill({ json: {
            run: { id, title: '工作台任务详情', goal: `核对目标 ${id}`, status: id === pendingRun.runId ? 'awaiting_commit' : 'completed', run_mode: 'standard', metadata: {} },
            steps: [], dagNodes: [], progress: { stepCount: 0, roundCount: 0, maxSteps: 30 }
        } });
    });
}

async function expectWorkbenchRunDetail(page, runId) {
    const modal = page.locator('#agent-run-detail-modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('#agent-run-detail')).toHaveAttribute('data-detail-run-id', runId);
    await expect(modal).toContainText(`核对目标 ${runId}`);
    await modal.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(modal).toBeHidden();
    await expect(page.locator('#personal-workbench-modal')).toBeVisible();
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
        await expect(workbench.getByRole('button', { name: '全部应用' })).toHaveCount(0);
        await expect(workbench.getByRole('button', { name: '搜索历史' })).toHaveCount(0);
        await expect(workbench.locator('.personal-top-search[data-personal-action="open-search"]')).toBeVisible();
        await expect(workbench.getByRole('button', { name: /请核对周报结果/ })).toContainText('待提交');
        await expect(workbench.getByRole('button', { name: /查看每周经营周报上次运行/ })).toHaveText('上次：已完成');
        await expect(workbench.locator('.personal-card-assistant')).toHaveCount(0);
        await expect(workbench.locator('.personal-automation-footer')).toHaveCount(0);
        await expect(workbench.getByRole('button', { name: '查看工作流', exact: true })).toHaveCount(1);
        await expect(workbench.getByRole('button', { name: '运行记录', exact: true })).toHaveCount(1);
        const hasOverflow = await workbench.locator('.personal-workbench-scroll').evaluate(node => node.scrollWidth > node.clientWidth + 1);
        expect(hasOverflow).toBe(false);

        await workbench.getByRole('tab', { name: '任务', exact: true }).click();
        await expect(workbench.locator('#personal-recent-list')).toContainText('经营周报运行');
        await workbench.getByRole('button', { name: '搜索任务', exact: true }).click();
        const search = page.locator('#session-search-modal');
        await expect(search.getByRole('tab', { name: '任务', exact: true })).toHaveAttribute('aria-selected', 'true');
        await page.keyboard.press('Escape');
        await expect(search).toBeHidden();
        await expect(workbench.getByRole('button', { name: '搜索任务', exact: true })).toBeFocused();
    });
}

test('任务搜索分页继续追加已复核工作项，加载失败时可在同一页重试', async ({ page }) => {
    let attempts = 0;
    const task = title => ({ kind: 'run', id: title, title, meta: '工作流任务 · 已完成', target: { type: 'run', id: title } });
    await page.route(/\/api\/user\/work-items\?/, route => {
        const params = new URL(route.request().url()).searchParams;
        if (params.get('query') !== '验收') return route.fulfill({ json: { data: [], nextCursor: null } });
        if (!params.has('cursor')) return route.fulfill({ json: { data: [task('验收第一页')], nextCursor: 'fixture-page-two' } });
        expect(params.get('cursor')).toBe('fixture-page-two');
        if (++attempts === 1) return route.fulfill({ status: 503, json: { error: '稍后重试' } });
        const duplicate = { ...task('验收第一页'), target: { type: 'job', app: 'ocr', id: '12' } };
        return route.fulfill({ json: { data: [duplicate, task('验收第二页')], nextCursor: null } });
    });
    await openHome(page);
    await page.locator('#personal-workbench-modal .personal-top-search[data-personal-action="open-search"]').click();
    const dialog = page.locator('#session-search-modal');
    await dialog.getByRole('tab', { name: '任务' }).click();
    await dialog.getByRole('searchbox').fill('验收');
    const more = dialog.getByRole('button', { name: '加载更多任务' });
    await more.click();
    await expect(dialog.getByRole('status')).toHaveText('加载更多任务失败，请重试');
    await expect(dialog.getByRole('button', { name: /验收第一页/ })).toBeVisible();
    await more.click();
    await expect(dialog.getByRole('button', { name: /验收第二页/ })).toBeFocused();
    await expect(dialog.getByRole('status')).toHaveText('已显示 2 个任务');
    await expect(more).toHaveCount(0);
});

for (const width of [1366, 390]) {
    test(`常用入口弹窗在 ${width}px 提示数量限制并允许调整后保存`, async ({ page }) => {
        await page.setViewportSize({ width, height: 700 });
        if (width === 390) await page.emulateMedia({ colorScheme: 'dark' });
        let saved = null;
        let failSave = true;
        await page.route('**/api/agents/workbench/shortcuts', async route => {
            if (failSave) {
                failSave = false;
                return route.fulfill({ status: 503, json: { error: '保存失败，请重试。' } });
            }
            saved = route.request().postDataJSON().shortcuts;
            await route.fulfill({ json: { shortcuts: saved } });
        });
        await openHome(page);
        const workbench = page.locator('#personal-workbench-modal');
        await workbench.getByRole('button', { name: '自定义' }).click();
        const modal = page.locator('#personal-shortcuts-modal');
        await expect(modal).toBeVisible();
        await expect(modal.locator('#personal-shortcuts-count')).toHaveText('已选择 6 / 6');
        await modal.getByLabel('法规查询').check();
        await expect(modal.locator('#personal-shortcuts-error')).toContainText('最多可保留 6 个常用入口');
        await modal.getByRole('button', { name: '保存' }).click();
        expect(saved).toBeNull();
        await expect(modal).toBeVisible();
        await modal.getByLabel('PPT 制作').uncheck();
        await expect(modal.locator('#personal-shortcuts-error')).toBeEmpty();
        await expect(modal.locator('#personal-shortcuts-count')).toHaveText('已选择 6 / 6');
        await expect.poll(() => modal.locator('.personal-shortcuts-dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await modal.getByRole('button', { name: '保存' }).click();
        await expect(modal.locator('#personal-shortcuts-error')).toHaveText('保存失败，请重试。');
        await modal.getByRole('button', { name: '保存' }).click();
        await expect(modal).toBeHidden();
        expect(saved).toEqual(['official-writing', 'data-analysis', 'ocr', 'pdf-tools', 'workflows', 'regulations']);
        await expect(workbench.getByRole('button', { name: '自定义' })).toBeFocused();
    });
}

test('首页快捷入口直达 PDF 应用，工作流和计划打开对应记录', async ({ page }) => {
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
    await page.locator('#agent-schedule-editor-cancel').click();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').returnFromWorkspace());
    await workbench.getByRole('button', { name: /^经营周报工作流/ }).click();
    await expect(page.locator('#automation-editor-view')).toBeVisible();
    await expect(page.locator('#automation-workspace-title')).toHaveText('工作流详情');
});

test('首次进入个人工作台即可从自动化和继续工作打开对应运行详情', async ({ page }) => {
    await mockWorkbenchRunDetails(page);
    await openHome(page);
    const workbench = page.locator('#personal-workbench-modal');
    await workbench.getByRole('button', { name: /查看每周经营周报上次运行/ }).click();
    await expectWorkbenchRunDetail(page, 'home-last-run');
    await workbench.getByRole('button', { name: /预算核对运行/ }).click();
    await expectWorkbenchRunDetail(page, 'home-recent-run');
    await workbench.getByRole('button', { name: /经营周报运行/ }).click();
    await expectWorkbenchRunDetail(page, 'home-last-run');
    await expect(page.locator('#agent-workbench-modal')).toBeHidden();
    await workbench.getByRole('button', { name: '运行记录', exact: true }).click();
    await expect(page.locator('#agent-tasks-view')).toBeVisible();
});

test('首页运行详情脚本首次加载失败时提示重试，再次点击可打开', async ({ page }) => {
    await page.route(/\/chat\/agent-run-detail-loader\.js(?:\?.*)?$/, route => route.abort(), { times: 1 });
    await mockWorkbenchRunDetails(page);
    await openHome(page);
    const lastRun = page.locator('#personal-workbench-modal').getByRole('button', { name: /查看每周经营周报上次运行/ });
    await lastRun.click();
    await expect(page.getByText('任务详情加载失败，请再次点击重试。', { exact: true })).toBeVisible();
    await lastRun.click();
    await expectWorkbenchRunDetail(page, 'home-last-run');
});

test('首页待办查看后保留，显式标为已读才移除提醒', async ({ page }) => {
    const notice = { id: 'notification:41', sourceType: 'notification', sourceId: 41, relatedSourceIds: ['41', '42'], runId: 'home-notice', title: '周报已生成', unread: true };
    const event = { id: 'event:43', sourceType: 'event', sourceId: 43, title: '自动化设置有更新', body: '请查看新的通知规则', unread: true };
    const inbox = [pendingRun, notice, event];
    const readRequests = [];
    await page.route(/\/api\/agents\/inbox\/(?:notification|event)\/\d+\/read$/, route => {
        const [, type, id] = new URL(route.request().url()).pathname.match(/\/inbox\/(\w+)\/(\d+)\/read$/);
        readRequests.push(`${type}:${id}`);
        return route.fulfill({ json: { success: true } });
    });
    await page.route('**/api/agents/inbox?limit=100', route => route.fulfill({ json: { data: inbox } }));
    await mockWorkbenchRunDetails(page);
    await openHome(page, () => inbox.filter(item => !readRequests.includes(item.id)));
    const workbench = page.locator('#personal-workbench-modal');
    const noticeRow = workbench.locator('.personal-attention-row').filter({ hasText: notice.title });
    const eventRow = workbench.locator('.personal-attention-row').filter({ hasText: event.title });
    const pendingRow = workbench.getByRole('button', { name: /请核对周报结果/ });

    await noticeRow.click();
    await expectWorkbenchRunDetail(page, notice.runId);
    expect(readRequests).toEqual([]);
    await expect(noticeRow).toBeVisible();
    await pendingRow.click();
    await expectWorkbenchRunDetail(page, pendingRun.runId);
    await expect(pendingRow).toContainText('待提交');

    await eventRow.click();
    const agent = page.locator('#agent-workbench-modal');
    await expect(agent.locator('[data-agent-inbox-filter="all"]')).toHaveClass(/\bactive\b/);
    await expect(agent.getByRole('row').filter({ hasText: event.title })).toContainText(event.body);
    await agent.locator('#agent-modal-close').click();
    await expect(eventRow).toBeVisible();
    expect(readRequests).toEqual([]);

    await workbench.getByRole('button', { name: '将「周报已生成」标为已读' }).click();
    await expect(noticeRow).toHaveCount(0);
    expect([...readRequests].sort()).toEqual(['notification:41', 'notification:42']);
    await workbench.getByRole('button', { name: '全部已读' }).click();
    await expect(eventRow).toHaveCount(0);
    await expect(pendingRow).toBeVisible();
    expect(readRequests.at(-1)).toBe('event:43');
});

test('工作台的待办独立加载，自动化入口提供四个主标签', async ({ page }) => {
    await page.route('**/api/agents/inbox?limit=100', route => route.fulfill({ json: { data: [] } }));
    await openHome(page);
    const requests = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    const workbench = page.locator('#personal-workbench-modal');
    await expect(workbench.locator('.personal-hero-kpis')).toHaveCount(0);
    await workbench.locator('.personal-card-link[data-personal-action="open-inbox"]').click();
    const agent = page.locator('#agent-workbench-modal');
    await expect(agent.locator('#agent-workspace-title')).toHaveText('待办中心');
    await expect(agent.locator('[data-agent-inbox-filter="all"]')).toBeVisible();
    await expect(agent.locator('.automation-primary-tabs')).toBeVisible();
    await expect(agent.getByRole('tab')).toHaveText(['工作流', '计划任务', '运行记录', '待办中心']);
    await expect(agent.getByRole('tab', { name: '待办中心', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(agent.getByRole('button', { name: '技能管理', exact: true })).toBeVisible();
    expect(requests).toContain('/api/agents/inbox');
    for (const path of ['/api/agents/goals', '/api/agents/quality', '/api/agents/channels', '/api/agents/tools/reliability']) {
        expect(requests).not.toContain(path);
    }
    await agent.locator('#agent-modal-close').click();
    await expect(workbench).toBeVisible();
    await workbench.locator('.personal-rail-nav [data-personal-action="open-automation"]').click();
    const automation = page.locator('#agent-dag-workbench-modal');
    await expect(automation.getByRole('tab')).toHaveText(['工作流', '计划任务', '运行记录', '待办中心']);
});

test('窄屏工作台直达工具库和知识库，所选专题可带入下一条对话', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.route('**/api/rag/collections', route => route.fulfill({ json: {
        data: [{ id: 78, name: '验收专题', can_edit: true }]
    } }));
    await openHome(page);
    const workbench = page.locator('#personal-workbench-modal');
    await workbench.getByRole('button', { name: '工具库', exact: true }).click();
    await expect(page.locator('#mcp-workbench-modal')).toBeVisible();
    await page.locator('#mcp-modal-close').click();
    await expect(workbench).toBeVisible();
    await workbench.getByRole('button', { name: '知识库', exact: true }).click();
    const knowledge = page.locator('#knowledge-workbench-modal');
    await expect(knowledge).toBeVisible();
    const handoff = knowledge.getByRole('button', { name: '带着资料去聊天', exact: true });
    await expect(handoff).toBeDisabled();
    await knowledge.getByRole('combobox', { name: '按专题库筛选' }).selectOption({ label: '验收专题' });
    await expect(handoff).toBeEnabled();
    await handoff.click();
    await expect(knowledge).toBeHidden();
    await expect(page.locator('#user-input')).toBeFocused();
    const overrides = await page.evaluate(() => window.Pivot.moduleApi('chat.inputMenu').getRouteOverrides('查询验收专题'));
    expect(overrides).toMatchObject({ forceRag: true, collections: [78], tagNames: [] });
});
