'use strict';
/* global window, document */
const { test, expect } = require('@playwright/test');

test('应用中心的各个入口逐项记录，后台刷新目录不会重复登记', async ({ page }) => {
    test.setTimeout(150000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat');
    await page.waitForFunction(() => window.Pivot?.legacy?.currentUser && window.Pivot?.moduleApi('workspaces.navigation')?.openAppsWorkbench);
    const history = [];
    page.on('request', req => {
        if (req.url().endsWith('/visits') && req.url().includes('/api/apps/')) history.push(new URL(req.url()).pathname.split('/')[3]);
    });
    const apps = (await (await page.request.get('/api/apps/catalog')).json()).apps;
    expect(apps).toHaveLength(11);
    expect(apps.some(app => app.id === 'modeling-3d')).toBe(true);
    const isDesktop = await page.evaluate(() => Boolean(document.body?.classList?.contains('pivot-desktop-runtime') || window.pivotDesktop || window.electronAPI));
    const visibleApps = isDesktop ? apps : apps.filter(app => app.id !== 'code-workspace');
    for (const app of visibleApps) {
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ home:true }));
        const visit = page.waitForResponse('**/api/apps/' + app.id + '/visits', { timeout: 20000 });
        await page.locator('[data-app-id="' + app.id + '"]').click();
        const response = await visit;
        expect(response.status()).toBe(200);
        const requestId = response.headers()['x-request-id'];
        expect(requestId).toBeTruthy();
        await expect.poll(async () => {
            const logs = await page.request.get('/api/admin/logs', { params:{ requestId, code:'app.visit' } });
            return (await logs.json()).data.map(item => [item.action,item.details,item.audit_meta.objectId]);
        }, { timeout: 10000 }).toEqual([['访问应用',app.name,app.id]]);
        await page.evaluate(() => window.Pivot.moduleApi('apps.availability').refresh());
    }
    expect(history).toEqual(visibleApps.map(item => item.id));
});

test('系统设置首开和切换逐项记录实际菜单，同页刷新和取消切换不重复上报', async ({ page }) => {
    test.setTimeout(120000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat');
    await page.waitForFunction(() => window.Pivot?.legacy?.currentUser && window.Pivot?.moduleApi('workspaces.navigation')?.openAdminPanel);
    const visits = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/admin/settings/visits')) visits.push(request.postDataJSON().tab);
    });
    const opening = page.waitForResponse('**/api/admin/settings/visits');
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel());
    expect((await opening).ok()).toBeTruthy();
    await expect(page.locator('#tab-ops')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => visits).toEqual(['ops']);
    const tabs = await page.locator('.admin-sidebar .admin-tab:visible').evaluateAll(buttons =>
        buttons.map(button => ({ tab: button.id.slice(4), label: button.textContent.trim() })));
    expect(tabs).toHaveLength(14);
    const order = [tabs.find(item => item.tab === 'ops'), ...tabs.filter(item => item.tab !== 'ops')];
    for (const { tab } of order) {
        // 上报和菜单加载并行。核对服务端时间顺序时应等上一次上报完成，同页刷新不触发上报。
        const visit = tab === 'ops' ? null : page.waitForResponse('**/api/admin/settings/visits');
        await page.locator('#tab-' + tab).click();
        if (visit) expect((await visit).ok()).toBeTruthy();
        await expect(page.locator('#tab-content-' + tab)).toBeVisible();
        await expect(page.locator('#settings-tab-state')).toBeHidden();
        if (tab === 'global-params') {
            const field = page.locator('[data-runtime-key="max_concurrent_ai_requests"]');
            const initial = await field.inputValue();
            await field.fill(initial === '1' ? '2' : '1');
            await page.locator('#tab-account').click();
            await page.locator('#modal-confirm-cancel').click();
            await expect(page.locator('#tab-global-params')).toHaveAttribute('aria-selected', 'true');
            await field.fill(initial);
        }
    }
    expect(visits).toEqual(order.map(item => item.tab));
    const expected = order.reverse().map(item => ['设置', item.label, '网页', '访问系统设置', '成功', item.label]);
    await page.getByRole('button', { name: '全部日志', exact: true }).click();
    await page.locator('#log-filter-category').selectOption('access');
    await page.locator('#log-filter-module').selectOption('settings');
    await page.locator('#log-filter-action').fill('访问系统设置');
    // 审计队列异步提交，重新查询才能取得新的分页边界。
    await expect.poll(async () => {
        await page.evaluate(() => window.Pivot.legacy.loadLogs(1));
        return page.locator('#log-list-body tr').evaluateAll((rows, count) =>
            rows.slice(0, count).map(row => [...row.cells].slice(6).map(cell => cell.textContent.trim())), expected.length);
    }, { timeout: 15000 }).toEqual(expected);
    expect(visits).toHaveLength(tabs.length);
});

test('审计日志默认隐藏例行查阅，全部视图逐条显示同次访问的多条记录', async ({ page }) => {
    test.setTimeout(90000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat');
    await page.waitForFunction(() => window.Pivot?.legacy?.currentUser && window.Pivot?.moduleApi('workspaces.navigation')?.openAdminPanel);
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel({ tab: 'logs', restore: false }));
    const panel = page.locator('#tab-content-logs');
    const rows = panel.locator('#log-list-body');
    const category = panel.locator('#log-filter-category');
    const visibleOptions = () => category.locator('option:not([disabled])').allTextContents();
    await expect(panel.getByRole('button', { name: '重点日志' })).toHaveAttribute('aria-pressed', 'true');
    expect(await visibleOptions()).toEqual(['全部类别', '业务操作', '安全事件', '任务状态']);
    await expect(panel.locator('#audit-view-hint')).toContainText('任务异常');
    for (let i = 0; i < 2; i++) await page.evaluate(() => window.Pivot.legacy.loadLogs(1));
    await expect(rows).not.toContainText('查阅审计日志');
    await expect(rows).not.toContainText('访问系统设置');
    await panel.locator('#log-filter-action').fill('访问系统设置');
    await panel.getByRole('button', { name: '查询', exact: true }).click();
    await expect(rows).toContainText('可切换到「全部日志」');
    await expect(panel.getByRole('button', { name: '重点日志' })).toHaveAttribute('aria-pressed', 'true');
    await panel.getByRole('button', { name: '全部日志' }).click();
    await expect(rows).toContainText('访问系统设置');
    expect(await visibleOptions()).toContain('日常访问');
    await panel.locator('#log-filter-action').fill('');
    await category.selectOption('access');
    await panel.getByRole('button', { name: '查询', exact: true }).click();
    const reads = rows.locator('tr').filter({ hasText: '查阅审计日志' });
    await expect(reads.nth(1)).toBeVisible();
    await expect(panel.getByLabel('合并同类记录')).toHaveCount(0);
    await expect(rows.locator('button[aria-expanded]')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(reads.nth(1)).toBeVisible();
    await panel.getByRole('button', { name: '后台与系统日志' }).click();
    await expect(category).toHaveValue('');
    expect(await visibleOptions()).toEqual(['全部类别', '任务状态', '后台轮询', '系统运行']);
    await expect(panel.locator('#audit-view-hint')).toContainText('健康检查');
    await expect(panel.locator('#audit-summary')).toContainText('已提交记录');
    await expect(rows).not.toContainText('查阅审计日志');
    await panel.getByRole('button', { name: '重置', exact: true }).click();
    await expect(panel.getByRole('button', { name: '重点日志' })).toHaveAttribute('aria-pressed', 'true');
});

test('设置访问和加载异常分别审计并关联到同次访问，弹窗展示配置变更', async ({ page }) => {
    test.setTimeout(90000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat');
    await page.waitForFunction(() => window.Pivot?.legacy?.currentUser && window.Pivot?.moduleApi('workspaces.navigation')?.openAdminPanel);
    await page.route('**/api/admin/users?*', route => route.fulfill({ status: 503, json: { error: '模拟加载失败' } }), { times: 1 });
    const failure = page.waitForResponse('**/api/admin/settings/load-failures');
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel({ tab: 'users' }));
    const visitId = (await failure).request().headers()['x-pivot-settings-visit'];
    expect(visitId).toMatch(/^[a-f0-9]{32}$/);
    await page.evaluate(() => window.Pivot.legacy.switchTab('users'));
    const toggle = page.locator('#public-registration-toggle');
    const original = await toggle.isChecked();
    try {
        const saved = page.waitForResponse('**/api/admin/users/registration');
        await page.locator('#public-registration-setting .switch-slider').click();
        expect((await saved).ok()).toBeTruthy();
        await expect(toggle).toBeEnabled();
        await page.evaluate(() => window.Pivot.legacy.switchTab('logs'));
        await page.getByRole('button', { name: '全部日志', exact: true }).click();
        await page.locator('.audit-more summary').click();
        await page.locator('#log-filter-visitId').fill(visitId);
        await expect.poll(async () => {
            await page.evaluate(() => window.Pivot.legacy.loadLogs(1));
            return page.locator('#log-list-body .audit-col-action').allTextContents();
        }).toEqual(expect.arrayContaining(['访问系统设置','设置数据加载失败','修改开放注册设置']));
        const row = page.locator('#log-list-body tr').filter({ hasText: '修改开放注册设置' });
        await row.locator('.audit-detail-trigger').click();
        const table = page.getByRole('table', { name: '配置变更对比' });
        await expect(table.locator('th')).toHaveText(['配置项','修改前','修改后']);
        await expect(table.locator('td')).toHaveText(['开放注册', original ? '是' : '否', original ? '否' : '是']);
        await page.setViewportSize({ width: 390, height: 840 });
        await expect(table).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBeTruthy();
        await page.getByRole('button', { name:'追踪访问' }).click();
        await expect(page.locator('#log-filter-visitId')).toHaveValue(visitId);
    } finally {
        await page.evaluate(value => window.Pivot.legacy.apiFetch('/api/admin/users/registration', {
            method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ allowPublicRegistration:value })
        }), original);
    }
});

test('审计中心按对象关联真实操作，切换窄屏，合规包异步生成后可下载', async ({ page }) => {
    test.setTimeout(120000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat');
    await page.waitForFunction(() => window.Pivot?.legacy?.currentUser && window.Pivot?.moduleApi('workspaces.navigation')?.openAdminPanel);
    const id = await page.evaluate(async () => {
        const res = await window.Pivot.legacy.apiFetch('/api/sessions', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '审计浏览器回归' })
        });
        return (await res.json()).id;
    });
    expect(id).toBeTruthy();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel({ tab: 'logs', restore: false }));
    const panel = page.locator('#tab-content-logs');
    await expect(panel.locator('#audit-health-status')).toContainText('待写');
    await panel.locator('.audit-more summary').click();
    await panel.locator('#log-filter-objectId').fill(id);
    await panel.getByRole('button', { name: '查询', exact: true }).click();
    await expect(panel.locator('#log-list-body')).toContainText('创建对话');
    await panel.locator('.audit-detail-trigger').first().click();
    await expect(panel.locator('#audit-detail-modal')).toBeVisible();
    await panel.locator('#audit-detail-modal').getByRole('button', { name: '追踪请求' }).click();
    await expect(panel.locator('#audit-detail-modal')).toBeHidden();
    await expect(panel.locator('#log-filter-dataset')).toHaveValue('all');
    await expect(panel.locator('#log-filter-requestId')).not.toHaveValue('');
    await expect(panel.locator('#audit-summary')).toContainText('已提交记录');
    for (const width of [1366, 390]) {
        await page.setViewportSize({ width, height: 840 });
        await expect(panel.locator('#logs-export-btn')).toBeEnabled();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBeTruthy();
    }
    await panel.getByRole('button', { name: '生成合规包' }).click();
    await expect(panel.locator('#audit-download')).toBeVisible({ timeout: 45000 });
    await page.evaluate(() => { window.showSaveFilePicker = undefined; });
    const download = page.waitForEvent('download');
    await panel.locator('#audit-download').click();
    expect((await download).suggestedFilename()).toBe('pivot_compliance_audit.zip');
    expect(errors).toEqual([]);
});
