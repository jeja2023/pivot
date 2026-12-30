'use strict';
/* global window */
const { test, expect } = require('@playwright/test');

test.skip('标准初稿仅在主动开启后生成自由排版候选，应用、撤销和导出沿用工作台', async ({ page }) => {
    // v0.10.8 (8b56ff10) 已统一收敛到「智能制作」并下线标准初稿入口（受 presentation-workbench-contract.test.js 约束），
    // #presentation-outline-free-layout 在当前界面不可达；保留用例待后续决定是否将自由排版接入「智能制作」。
    test.setTimeout(120000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const name = '自由排版验收-' + Date.now();
    const added = await page.request.post('/api/models', { headers, data: { name, url: process.env.E2E_MODEL_URL, model_name: 'ppt-storyline-e2e-slow' } });
    expect(added.ok(), await added.text()).toBeTruthy();
    const model = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === name);
    const failures = [], layoutRequests = [];
    page.on('pageerror', error => failures.push(error.message));
    page.on('request', request => { if (request.url().endsWith('/layout-variants')) layoutRequests.push(request.postDataJSON()); });
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));

    async function create(free) {
        await page.locator('#presentation-more-create-dropdown summary').click();
        await page.getByRole('button', { name: /生成可编辑初稿/ }).click();
        await page.locator('#presentation-create-topic').fill('自由排版工作台验收');
        await page.locator('#presentation-create-pages').fill('3');
        await page.locator('#presentation-create-model').selectOption(String(model.id));
        await page.getByRole('button', { name: '生成大纲', exact: true }).click();
        const checkbox = page.getByRole('checkbox', { name: '生成后尝试自由排版' });
        await expect(checkbox).toBeVisible();
        await expect(checkbox).not.toBeChecked();
        if (free) {
            await checkbox.check();
            await page.getByLabel('排版要求（可选）').fill('微调标题位置，保留业务内容');
        }
        const generated = page.waitForResponse(response => response.url().endsWith('/ai/slides') && response.request().method() === 'POST');
        await page.getByRole('button', { name: '确认大纲并生成页面' }).click();
        const result = await generated;
        expect(result.ok(), await result.text()).toBeTruthy();
        await expect(page.locator('#presentation-editor')).toBeVisible();
        return (await result.json()).draftId;
    }

    await create(false);
    await expect(page.getByRole('button', { name: '查看自由排版' })).toBeHidden();
    expect(layoutRequests).toHaveLength(0);
    await page.locator('#presentation-back-to-library-btn').click();
    const layout = page.waitForResponse(response => response.url().endsWith('/layout-variants'));
    const id = await create(true);
    const layoutResponse = await layout;
    expect(layoutResponse.ok(), await layoutResponse.text()).toBeTruthy();
    const { variants, reason } = await layoutResponse.json();
    expect(variants, reason).toHaveLength(1);
    expect(layoutRequests[0]).toMatchObject({ model: String(model.id), freeLayout: true, instruction: '微调标题位置，保留业务内容' });
    const fetchDocument = async () => (await (await page.request.get('/api/apps/presentations/' + id)).json()).presentation;
    const before = (await fetchDocument()).content.slides[0];
    const expected = variants[0].slide;
    expect(before.elements).not.toEqual(expected.elements);
    await page.getByRole('button', { name: '对比本页版式' }).click();
    await expect(page.getByRole('dialog', { name: '对比本页版式' })).toBeVisible();
    await page.getByRole('button', { name: '应用到本页' }).click();
    await expect.poll(async () => (await fetchDocument()).content.slides[0].elements).toEqual(expected.elements);
    await page.locator('#presentation-undo-btn').click();
    await expect.poll(async () => (await fetchDocument()).content.slides[0].elements).toEqual(before.elements);
    const exported = await page.request.post('/api/apps/presentations/' + id + '/export', { headers, data: { format: 'pptx' } });
    expect(exported.ok(), await exported.text()).toBeTruthy();
    expect(failures).toEqual([]);
});
