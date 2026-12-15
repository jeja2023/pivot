'use strict';
/* global window */
const { test, expect } = require('@playwright/test');

test('独立PPT服务停机时标准AI创建、编辑与PPTX导出继续工作', async ({ page, browser }) => {
    test.setTimeout(120000);
    await page.addInitScript(() => { Reflect.deleteProperty(window.AbortSignal.prototype, 'throwIfAborted'); });
    expect((await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } })).ok()).toBeTruthy();
    const csrf = async () => ({ 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value });
    const { config } = await (await page.request.get('/api/settings/ppt-master')).json();
    if (config.enabled) {
        const response = await page.request.put('/api/settings/ppt-master', { headers: await csrf(), data: { revision: config.revision, enabled: false } });
        expect(response.ok(), await response.text()).toBeTruthy();
    }
    const name = '标准PPT独立性-' + Date.now();
    expect((await page.request.post('/api/models', { headers: await csrf(), data: { name, url: process.env.E2E_MODEL_URL, model_name: 'ppt-storyline-e2e-slow' } })).ok()).toBeTruthy();
    const model = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === name);
    await page.request.put('/api/settings/default-model', { headers: await csrf(), data: { default_model_id: model.id } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/chat', { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    const info = await (await page.request.get('/api/apps/presentations/master/info')).json(); expect(info.engine.enabled).toBe(false); if (info.engine.transport) expect(info.engine.transport).toBe('service');
    await page.waitForFunction(() => typeof window.Pivot?.moduleApi('apps.presentations.master')?.open === 'function');
    await page.evaluate(() => window.Pivot.moduleApi('apps.presentations.master').open());
    await page.locator('#presentation-master-audience').fill('标准制作的受众');
    await page.getByRole('button', { name: '使用标准演示制作', exact: true }).click();
    await expect(page.locator('#presentation-create-audience')).toHaveValue('标准制作的受众');
    await page.locator('#presentation-create-modal').getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '智能制作 PPT', exact: true }).click();
    await expect(page.locator('#presentation-create-modal')).toBeVisible();
    await page.locator('#presentation-create-topic').fill('无独立引擎时继续制作'); await page.locator('#presentation-create-pages').fill('3');
    await page.locator('#presentation-create-model').selectOption(String(model.id));
    const outlined = page.waitForResponse(response => response.url().endsWith('/api/apps/presentations/ai/outline/jobs') && response.request().method() === 'POST');
    await page.locator('#presentation-create-submit-btn').click();
    const background = await outlined;
    expect(background.ok(), await background.text()).toBeTruthy();
    const { task } = await background.json();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    await page.getByRole('button', { name: '智能制作 PPT', exact: true }).click();
    await page.getByRole('button', { name: /查看最近.*大纲/ }).click();
    await expect(page.locator('#presentation-outline-evidence')).toBeVisible();
    await page.locator('#presentation-delivery-mode').selectOption('master');
    const chartSources = page.locator('[data-outline-chart="sourceId"]');
    await expect(chartSources).toHaveCount(0);
    const supplement = async text => {
        await page.locator('#presentation-outline-supplement').fill(text);
        const refreshed = page.waitForResponse(response => response.url().endsWith('/master/outlines/preview'));
        await page.getByRole('button', { name: '重新核对', exact: true }).click();
        expect((await refreshed).ok()).toBeTruthy();
        await expect(page.locator('#presentation-outline-supplement')).toHaveValue('');
    };
    await supplement('项目资料');
    await expect(chartSources).toHaveCount(3);
    const editor = page.locator('details').filter({ has: chartSources }).first();
    await editor.locator('summary').first().click();
    await editor.getByLabel('图表类型').selectOption('column');
    await editor.getByLabel('指标名称').fill('设备数');
    await supplement('第一周设备数80台\n第二周设备数96台');
    await expect(page.locator('[data-outline-chart="sourceId"] option[value="supplement_1"]')).toHaveCount(3);
    await expect(chartSources.first()).toHaveValue('supplement_0');
    await expect(editor.getByLabel('指标名称')).toHaveValue('设备数');
    await chartSources.first().selectOption('supplement_1');
    await editor.getByLabel('图表类型').selectOption('');
    await supplement('补充说明');
    await expect(chartSources.first()).toHaveValue('supplement_1');
    const createDeferred = () => {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    };
    const intercepted = createDeferred(), allowConfirmation = createDeferred();
    const confirmUrl = '**/api/apps/presentations/master/outlines';
    await page.route(confirmUrl, async route => {
        if (route.request().method() !== 'POST') return route.continue();
        intercepted.resolve();
        await allowConfirmation.promise;
        return route.continue();
    });
    const confirming = page.waitForResponse(response => response.url().endsWith('/api/apps/presentations/master/outlines') && response.request().method() === 'POST');
    await page.locator('#presentation-outline-confirm-btn').click();
    try {
        await intercepted.promise;
        await expect(page.locator('#presentation-outline-review')).toHaveJSProperty('inert', true);
    } finally { allowConfirmation.resolve(); }
    const confirmation = await confirming;
    await page.unroute(confirmUrl);
    expect(confirmation.status(), await confirmation.text()).toBe(201);
    const { plan } = await confirmation.json();
    const stored = '/api/apps/presentations/master/outlines/' + plan.id;
    const saved = (await (await page.request.get(stored)).json()).plan;
    const repeat = await page.request.post('/api/apps/presentations/master/outlines', {
        headers: await csrf(), data: confirmation.request().postDataJSON()
    });
    expect(repeat.status(), await repeat.text()).toBe(201);
    expect((await repeat.json()).plan.id).toBe(plan.id);
    const username = 'outline_review_' + Date.now().toString(36), password = 'OutlineReview-test123!';
    const added = await page.request.post('/api/admin/users', { headers: await csrf(), data: { username, password, nickname: '大纲权限回归', role: 'user' } });
    expect(added.ok(), await added.text()).toBeTruthy();
    const member = await browser.newContext();
    try {
        expect((await member.request.post('/api/auth/login', { data: { username, password } })).ok()).toBeTruthy();
        expect((await member.request.get(stored)).status()).toBe(404);
        expect((await member.request.get('/api/apps/presentations/ai/outline/jobs/' + task.id)).status()).toBe(404);
    } finally { await member.close(); }
    expect(saved.digest).toBe(plan.digest);
    await expect(page.locator('#presentation-outline-fallback-btn')).toBeVisible();
    await page.locator('#presentation-create-modal').getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '智能制作 PPT', exact: true }).click();
    await page.locator('#presentation-create-recent-plan').selectOption(plan.id);
    await expect(page.locator('#presentation-outline-fallback-btn')).toBeVisible();
    await expect(page.locator('#presentation-delivery-mode')).toHaveValue('master');
    const creating = page.waitForResponse(response => response.url().endsWith('/api/apps/presentations/master/outlines/' + encodeURIComponent(plan.id) + '/editable-draft') && response.request().method() === 'POST');
    await page.locator('#presentation-outline-fallback-btn').click(); const created = await creating; expect(created.ok(), await created.text()).toBeTruthy();
    const { draftId } = await created.json();
    const document = (await (await page.request.get('/api/apps/presentations/' + draftId)).json()).presentation; expect(document.content.slides.length).toBe(3);
    expect(document.title).toContain('初稿');
    expect(document.content.metadata.planApproval).toMatchObject({ status: 'approved', approvalMethod: 'interactive_outline_review' });
    await page.locator('[data-presentation-panel="story"]').click(); await page.locator('#presentation-story-takeaway').fill('服务离线后的标准编辑'); await page.locator('#presentation-story-save').click();
    await expect.poll(async () => (await (await page.request.get('/api/apps/presentations/' + document.id)).json()).presentation.content.slides[0]?.intent?.takeaway).toBe('服务离线后的标准编辑');
    const response = await page.request.post('/api/apps/presentations/' + document.id + '/export', { headers: await csrf(), data: { format: 'pptx' } });
    expect(response.ok(), await response.text()).toBeTruthy();
    const rendition = (await response.json()).rendition;
    const token = await page.request.post('/api/agents/renditions/' + rendition.id + '/download-token', { headers: await csrf() }); expect(token.ok()).toBeTruthy();
    const download = await page.request.get('/api/agents/renditions/' + rendition.id + '/download?token=' + encodeURIComponent((await token.json()).token)); expect(download.ok()).toBeTruthy();
    expect((await download.body()).subarray(0, 2).toString()).toBe('PK');
    const pdf = await page.request.post('/api/apps/presentations/' + document.id + '/export', { headers: await csrf(), data: { format: 'pdf' } }); expect(pdf.ok(), await pdf.text()).toBeTruthy();
    const pdfRendition = (await pdf.json()).rendition;
    const pdfToken = await page.request.post('/api/agents/renditions/' + pdfRendition.id + '/download-token', { headers: await csrf() }); expect(pdfToken.ok()).toBeTruthy();
    const pdfDownload = await page.request.get('/api/agents/renditions/' + pdfRendition.id + '/download?token=' + encodeURIComponent((await pdfToken.json()).token)); expect(pdfDownload.ok()).toBeTruthy();
    expect((await pdfDownload.body()).subarray(0, 4).toString()).toBe('%PDF');
    const previous = (await (await page.request.get('/api/apps/presentations/' + draftId)).json()).presentation;
    await page.locator('[data-presentation-panel="ai"]').click();
    await page.locator('#presentation-ai-instruction').fill('修改整份演示文稿，强调下一步行动。');
    const revisedResponse = page.waitForResponse(result => result.url().endsWith('/api/apps/presentations/ai/slides') && result.request().method() === 'POST');
    await page.getByRole('button', { name: '按要求生成整份新稿' }).click();
    await page.getByRole('button', { name: '确认大纲并生成页面', exact: true }).click();
    const revised = await revisedResponse;
    expect(revised.ok(), await revised.text()).toBeTruthy();
    const newId = (await revised.json()).draftId;
    expect(newId).not.toBe(draftId);
    expect(revised.request().postDataJSON().instruction).toContain('强调下一步行动');
    expect((await (await page.request.get('/api/apps/presentations/' + draftId)).json()).presentation.version).toBe(previous.version);
    expect(errors).toEqual([]);
});
