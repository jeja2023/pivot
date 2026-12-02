'use strict';
/* global window */

const { test, expect } = require('@playwright/test');
const Zip = require('jszip');

test('智能制作从确认大纲到真实八页 PPTX，重复提交复用任务', async ({ page }) => {
    const endpoint = process.env.PIVOT_E2E_PPT_MASTER_SERVICE_URL;
    test.skip(!endpoint || process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离的实际制作服务');
    test.setTimeout(240000);
    const api = '/api/apps/presentations/master';
    expect((await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } })).ok()).toBeTruthy();
    const csrf = async () => ({ 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value });
    const { config } = await (await page.request.get('/api/settings/ppt-master')).json();
    const service = await page.request.put('/api/settings/ppt-master', { headers: await csrf(), data: {
        revision: config.revision, endpoint, token: process.env.PIVOT_E2E_PPT_MASTER_SERVICE_TOKEN, enabled: true
    } });
    expect(service.ok(), await service.text()).toBeTruthy();
    const modelName = '大纲协同验收-' + Date.now();
    const created = await page.request.post('/api/models', { headers: await csrf(), data: {
        name: modelName, url: process.env.E2E_MODEL_URL, model_name: 'ppt-storyline-e2e-slow', context_window_tokens: 256000, max_tokens: 12000
    } });
    expect(created.ok(), await created.text()).toBeTruthy();
    const model = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === modelName);
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    await page.getByRole('button', { name: '智能制作 PPT', exact: true }).click();
    await page.locator('#presentation-create-topic').fill('八页逐页制作验收');
    await page.locator('#presentation-create-pages').fill('8');
    await page.locator('#presentation-create-model').selectOption(String(model.id));
    await page.locator('#presentation-create-submit-btn').click();
    await expect(page.locator('#presentation-outline-evidence')).toBeVisible();
    await page.getByRole('textbox', { name: '第 5 页标题', exact: true }).fill('核对本页资料');
    const pending = page.waitForResponse(response => response.url().endsWith('/produce') && response.request().method() === 'POST');
    await page.locator('#presentation-outline-confirm-btn').click();
    const response = await pending;
    expect(response.status(), await response.text()).toBe(202);
    const { task } = await response.json();
    const repeated = await page.request.post(response.url(), { headers: await csrf(), data: response.request().postDataJSON() });
    expect(repeated.status(), await repeated.text()).toBe(202);
    expect((await repeated.json()).task.id).toBe(task.id);
    const getTask = async () => (await (await page.request.get(api + '/tasks/' + task.id)).json()).task;
    await expect.poll(async () => (await getTask())?.status, { timeout: 175000 }).toMatch(/^(completed|failed)$/u);
    const result = await getTask();
    expect(result.status, JSON.stringify(result.error || result.outlinePages)).toBe('completed');
    expect(result.outlinePages).toHaveLength(8);
    expect(result.outlinePages.every(item => item.status === 'passed')).toBeTruthy();
    expect(result.outlinePages[4].title).toBe('核对本页资料');
    expect(result.usedTokens).toBe(0);
    const file = result.result.files.find(item => item.format === 'pptx');
    const authorization = await page.request.post('/api/agents/renditions/' + file.renditionId + '/download-token', { headers: await csrf() });
    expect(authorization.ok(), await authorization.text()).toBeTruthy();
    const resultFile = await page.request.get('/api/agents/renditions/' + file.renditionId + '/download?token=' + encodeURIComponent((await authorization.json()).token));
    expect(resultFile.ok(), await resultFile.text()).toBeTruthy();
    const archive = await Zip.loadAsync(await resultFile.body());
    expect(Object.keys(archive.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/u.test(name))).toHaveLength(8);
    expect(await archive.file('ppt/slides/slide5.xml').async('string')).toContain('核对本页资料');
});
