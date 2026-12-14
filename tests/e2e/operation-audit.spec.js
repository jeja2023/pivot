'use strict';
/* global window, document */
const { test, expect } = require('@playwright/test');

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
