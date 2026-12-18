/* global window -- 设置分页与已退役接口隔离回归。 */
const { test, expect } = require('@playwright/test');

async function openSettings(page) {
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#app')).toBeVisible({ timeout: 15000 });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')?.openAdminPanel));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel({ tab: 'logs', restore: false }));
}

for (const width of [1280, 390]) {
    test(`设置页分页独立请求且不读取历史决策（${width}px）`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        const pages = { logs: [], users: [], memories: [] };
        let failureCalls = 0;
        await page.route('**/api/stats/observability/decision-failures?*', route => {
            failureCalls++;
            return route.fulfill({ json: { items: [], total: 0 } });
        });
        for (const [tab, endpoint] of [['logs', 'admin/logs'], ['users', 'admin/users'], ['memories', 'memories']]) {
            await page.route(`**/api/${endpoint}?*`, route => {
                const params = new URL(route.request().url()).searchParams;
                const current = tab === 'memories'
                    ? Number(params.get('offset')) / Number(params.get('limit')) + 1
                    : Number(params.get('page'));
                pages[tab].push(current);
                const item = { id: current, username: '分页回归用户', role: 'user', action: '分页回归', details: `第${current}页`, content: `第${current}页`, type: 'fact', status: 'active' };
                return route.fulfill({ json: { data: [item], memories: [item], total: 60 } });
            });
        }
        await openSettings(page);
        const modal = page.locator('#monitor-failure-modal');
        await expect(modal).toHaveCount(0);
        for (const tab of ['logs', 'users', 'memories']) {
            await page.locator(`#tab-${tab}`).click();
            const pager = page.locator(`#pagination-${tab}`);
            const lastPage = tab === 'memories' ? 3 : 4;
            await expect(pager).toContainText(`第 1 / ${lastPage} 页`);
            for (const [label, target] of [['下一页', 2], ['末页', lastPage], ['上一页', lastPage - 1], ['首页', 1]]) {
                const calls = pages[tab].length;
                await pager.getByRole('button', { name: label, exact: true }).click();
                await expect(pager).toContainText(`第 ${target} / ${lastPage} 页`);
                expect(pages[tab].slice(calls)).toEqual([target]);
                await expect(modal).toHaveCount(0);
                expect(failureCalls).toBe(0);
            }
        }
    });
}
