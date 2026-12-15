'use strict';
/* global window */
const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const JSZip = require('jszip');

test('演示文稿可创建、编辑、刷新恢复并导出 PPTX', async ({ page }) => {
    test.setTimeout(90_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat');
    await expect(page.locator('#app')).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    const created = page.waitForResponse(response => response.url().endsWith('/api/apps/presentations') && response.request().method() === 'POST');
    await page.locator('#presentation-more-create-dropdown summary').click();
    await page.locator('#presentation-create-blank-btn').click();
    await page.locator('#presentation-blank-create-template-btn').click();
    const result = await created;
    expect(result.ok()).toBeTruthy();
    const presentation = (await result.json()).presentation;
    const id = presentation.id;
    await expect(page.locator('#presentation-title-input')).toHaveValue(presentation.title);
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
    const documentPath = `/api/apps/presentations/${id}`;
    const otherTabSave = await page.request.put(documentPath + '/content', { headers: { 'x-csrf-token': csrf }, data: {
        baseVersion: presentation.version, baseDigest: presentation.contentDigest, autoSave: true,
        title: '另一编辑会话保存了草稿', content: presentation.content
    } });
    expect(otherTabSave.ok(), await otherTabSave.text()).toBeTruthy();
    expect((await otherTabSave.json()).presentation.version).toBe(presentation.version);
    expect(presentation.template.id).toBe('executive-clean');
    const templates = (await (await page.request.get('/api/apps/presentations/templates')).json()).templates;
    expect(templates.some(template => template.id === 'learning-studio' && template.definition.layouts.length === 18)).toBeTruthy();
    await expect(page.locator('#presentation-visual-review-btn')).toBeAttached();
    await expect(page.locator('#presentation-title-input')).toHaveValue('另一编辑会话保存了草稿', { timeout: 15_000 });
    await page.locator('#presentation-title-input').fill('隔离演示保存测试');
    await page.locator('#presentation-add-slide-btn').click();
    await expect.poll(async () => {
        const response = await page.request.get(`/api/apps/presentations/${id}`);
        if (!response.ok()) return false;
        const data = (await response.json()).presentation;
        return data.content.title === '隔离演示保存测试' && data.content.slides.length >= 2;
    }, { timeout: 20_000 }).toBe(true);
    await page.reload();
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    await page.locator(`[data-presentation-action="open"][data-presentation-id="${id}"]`).first().click();
    await expect(page.locator('#presentation-title-input')).toHaveValue('隔离演示保存测试');
    await expect(page.locator('#presentation-slide-list [data-presentation-slide-id]')).toHaveCount(2);
    await page.locator('#presentation-export-dropdown summary').click();
    const download = page.waitForEvent('download');
    await page.locator('#presentation-export-pptx-btn').click();
    const zip = await JSZip.loadAsync(await fs.readFile(await (await download).path()));
    expect(Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))).toHaveLength(2);
});
test('实时事件丢失时，轮询可识别访问撤销；临时服务错误保留编辑界面', async ({ page }) => {
    test.setTimeout(60_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#app')).toBeVisible();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    const created = page.waitForResponse(response => response.url().endsWith('/api/apps/presentations') && response.request().method() === 'POST');
    await page.locator('#presentation-more-create-dropdown summary').click();
    await page.locator('#presentation-create-blank-btn').click();
    await page.locator('#presentation-blank-create-template-btn').click();
    const id = (await (await created).json()).presentation.id;
    await expect(page.locator('#presentation-editor')).toBeVisible();
    await page.route(`**/api/apps/presentations/${id}/comments`, async route => {
        if (route.request().method() !== 'GET') return await route.continue();
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ comments: [{ id: 1, status: 'open', content: '模拟异节点评论' }] }) });
    });
    await expect(page.locator('#presentation-comments-badge')).toHaveText('1', { timeout: 22000 });
    let status = 500;
    let hits = 0;
    await page.route(`**/api/apps/presentations/${id}/sync-state`, async route => {
        if (route.request().method() !== 'GET') return await route.continue();
        hits += 1;
        await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: '模拟错误' }) });
    });
    await expect.poll(() => hits, { timeout: 12000 }).toBeGreaterThan(0);
    await expect(page.locator('#presentation-editor')).toBeVisible();
    status = 404;
    await expect(page.locator('#presentation-editor')).toBeHidden({ timeout: 12000 });
    await expect(page.locator('#presentation-library')).toBeVisible();
    await expect(page.locator('#toast-container')).toContainText('访问已撤销');
});

test('文稿库末页可打开第 101 条，待执行筛选不会覆盖翻页', async ({ page }) => {
    test.setTimeout(90000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const logged = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(logged.ok()).toBeTruthy();
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
    const headers = { 'x-csrf-token': csrf };
    const prefix = '文稿分页复验';
    async function create(index) {
        const response = await page.request.post('/api/apps/presentations', { headers, data: { title: prefix + index, templateId: 'executive-clean' } });
        expect(response.ok(), await response.text()).toBeTruthy();
        return (await response.json()).presentation;
    }
    const oldest = await create(1);
    for (let start = 2; start <= 101; start += 8) {
        await Promise.all(Array.from({ length: Math.min(8, 102 - start) }, (_, offset) => create(start + offset)));
    }
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    const filter = page.locator('#presentation-library-search');
    await filter.fill(prefix);
    const pagination = page.locator('#presentation-library-pagination');
    await expect(pagination).toContainText('共 101 条');
    await filter.evaluate(input => {
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        const pager = input.ownerDocument.getElementById('presentation-library-pagination');
        pager.lastElementChild.click();
    });
    await expect(pagination).toContainText('第 7 / 7 页');
    const row = page.locator('[data-presentation-doc-id="' + oldest.id + '"]');
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '打开', exact: true }).click();
    await expect(page.locator('#presentation-title-input')).toHaveValue(oldest.title);
});

test('批准页面先保存当前编辑，窄屏属性栏可收起，4:3 演示保持比例', async ({ page }) => {
    test.setTimeout(90000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
    const request = await page.request.post('/api/apps/presentations', { headers: { 'x-csrf-token': csrf },
        data: { title: '审批与放映验收', templateId: 'executive-clean', aspectRatio: '4:3' } });
    expect(request.ok(), await request.text()).toBeTruthy();
    const { presentation } = await request.json();
    await page.setViewportSize({ width: 1000, height: 760 });
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    await page.locator(`[data-presentation-action="open"][data-presentation-id="${presentation.id}"]`).first().click();
    const title = page.locator('#presentation-title-input');
    await title.fill('批准前编辑的名称');
    await page.locator('#presentation-toggle-slide-review-btn').click();
    await expect(page.locator('#presentation-toggle-slide-review-btn')).toHaveText('解除批准');
    const saved = (await (await page.request.get('/api/apps/presentations/' + presentation.id)).json()).presentation;
    expect(saved.content.title).toBe('批准前编辑的名称');
    expect(saved.content.slides[0].review.status).toBe('approved');
    await page.getByRole('button', { name: '收起属性栏' }).click();
    await expect(page.locator('#presentation-inspector')).toBeHidden();
    await page.locator('#presentation-present-dropdown summary').click();
    await page.locator('#presentation-presenter-btn').click();
    await expect(page.locator('#presentation-presenter-preview .presentation-presenter-canvas')).toHaveCSS('aspect-ratio', '960 / 720');
});
