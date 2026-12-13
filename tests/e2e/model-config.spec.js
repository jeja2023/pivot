'use strict';
/* global window */
const { expect, test } = require('@playwright/test');
const http = require('node:http');
const os = require('node:os');

test('模型连接测试访问隔离服务并区分可连接与认证失败', async ({ page }) => {
    const address = Object.values(os.networkInterfaces()).flat().find(item => item && item.family === 'IPv4' && !item.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(item.address))?.address;
    test.skip(!address, '需要可绑定的私网地址，避免放宽回环安全策略。');
    const agents = [];
    const server = http.createServer((req, res) => {
        agents.push(req.headers['user-agent']);
        res.setHeader('Content-Type', 'application/json');
        if (req.headers.authorization === 'Bearer invalid-test-key') {
            res.writeHead(401); res.end(JSON.stringify({ error: { message: '测试密钥无效' } }));
        } else {
            res.end(JSON.stringify({ data: [{ id: 'e2e-real-model' }] }));
        }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, address, resolve); });
    try {
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const input = { source: 'manual', url: `http://${address}:${server.address().port}/v1`, model_name: 'e2e-real-model' };
    const success = await page.request.post('/api/models/test', { headers, data: input });
    expect(success.ok()).toBeTruthy();
    expect((await success.json()).success).toBe(true);
    const custom = { ...input, user_agent: 'Example/2.0 (Test)' };
    const probe = await page.request.post('/api/models/test', { headers, data: custom });
    expect((await probe.json()).success).toBe(true);
    const remote = await page.request.post('/api/models/fetch-remote', { headers, data: custom });
    expect((await remote.json()).models).toEqual(['e2e-real-model']);
    expect(agents).toEqual(['Pivot-AI-Client/1.0', custom.user_agent, custom.user_agent]);
    const denied = await page.request.post('/api/models/test', { headers, data: { ...input, api_key: 'invalid-test-key' } });
    expect(denied.ok()).toBeTruthy();
    const body = await denied.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('测试密钥无效');
    expect(JSON.stringify(body)).not.toContain('invalid-test-key');
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test('模型连接测试不保存或关闭弹窗，保存一次并可编辑可用范围', async ({ page }) => {
    test.setTimeout(90000);
    let tests = 0;
    let creates = 0;
    let testResult = true;
    const userAgent = 'Client/1.0 (Windows)';
    let testedAgent;
    await page.route('**/api/models/test', async route => {
        const body = route.request().postDataJSON();
        if (body.source === 'manual' && !body.id) {
            tests++;
            testedAgent = body.user_agent;
        }
        await route.fulfill({ status: 200, json: testResult ? { success: true, message: '连接成功' } : { success: false, error: '测试服务不可用' } });
    });
    page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/models' && request.method() === 'POST') creates++;
    });
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#app')).toBeVisible({ timeout: 15000 });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
    await page.locator('#tab-models').click();
    const desktop = page.viewportSize();
    const mobile = { width: 375, height: 740 };
    const services = page.locator('#retrieval-model-services-body');
    await expect(services.locator('article')).toHaveCount(3);
    for (const size of [mobile, desktop]) {
        await page.setViewportSize(size);
        await expect.poll(() => services.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    await expect(page.locator('#model-add-btn')).toHaveText('添加模型');
    await page.locator('#model-add-btn').click();
    const modal = page.locator('#model-modal-container');
    await expect(modal).toBeVisible();
    const modelName = `范围测试${Date.now()}`;
    await page.locator('#m-name').fill(modelName);
    await page.locator('#m-url').fill('https://models.example.com/v1');
    const video = page.locator('#modal-model-video');
    await expect(video).toBeDisabled();
    const remote = page.locator('#m-model-select');
    const fetchModels = page.locator('[data-static-action="fetch-remote-models"]');
    let models = ['provider/model-1'];
    await page.route('**/api/models/fetch-remote', route => route.fulfill({ json: { success: true, models } }));
    await fetchModels.click();
    await expect(page.locator('#m-model')).toHaveValue(models[0]);
    await expect(remote).toHaveValue(models[0]);
    models = ['provider/model-1', 'provider/model-2:latest', 'scope-test'];
    await fetchModels.click();
    await remote.selectOption(models[1]);
    await expect(page.locator('#m-model')).toHaveValue(models[1]);
    await expect(page.locator('#m-name')).toHaveValue(modelName);
    await remote.selectOption('scope-test');
    await expect(page.locator('#m-model')).toHaveValue('scope-test');
    const agentInput = page.getByLabel('客户端标识（User-Agent，可选）');
    await expect(agentInput).toHaveValue('');
    const fields = modal.locator('.model-form-scroll');
    for (const size of [desktop, mobile]) {
        await page.setViewportSize(size);
        await agentInput.fill('A'.repeat(512));
        await expect(agentInput).toBeInViewport({ ratio: 0.99 });
        expect(await fields.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        if (size === desktop) expect(await fields.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
        const buttonTops = await modal.locator('.model-modal-actions button').evaluateAll(buttons => buttons.map(button => button.offsetTop));
        expect(new Set(buttonTops).size).toBe(1);
        await expect(page.locator('#m-submit-btn')).toBeInViewport({ ratio: 0.99 });
    }
    await page.setViewportSize(desktop);
    await agentInput.fill(userAgent);
    await page.locator('#modal-model-test').click();
    await expect.poll(() => tests).toBe(1);
    expect(testedAgent).toBe(userAgent);
    await expect(modal).toBeVisible();
    await expect(page.locator('#m-name')).toHaveValue(modelName);
    expect(creates).toBe(0);
    testResult = false;
    await expect(page.locator('#modal-model-test')).toBeEnabled();
    await page.locator('#modal-model-test').click();
    await expect.poll(() => tests).toBe(2);
    await expect(modal).toBeVisible();
    expect(creates).toBe(0);
    await page.locator('#m-submit-btn').click();
    await expect(modal).toBeHidden();
    await expect.poll(() => creates).toBe(1);
    const list = await page.request.get('/api/models?limit=100');
    const matches = (await list.json()).data.filter(item => item.name === modelName);
    expect(matches).toHaveLength(1);
    expect(matches[0].user_agent).toBe(userAgent);
    expect(matches[0].model_name).toBe('scope-test');
    const row = page.locator(`#model-row-${matches[0].id}`);
    await expect(row).toBeVisible();
    const table = page.locator('.models-table-wrap');
    await expect.poll(() => table.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expect(row.locator('[data-model-action="delete"]')).toBeInViewport({ ratio: 0.99 });
    await expect(row).toContainText('仅本人');
    await page.route('**/api/models/*/capability-evidence', route => {
        if (route.request().method() !== 'POST') return route.continue();
        if (route.request().postDataJSON().profile === 'planning') return route.fulfill({ json: {
            verifiedCapabilities: ['multi_step_planning'], items: [{ label: '多步业务规划', status: 'passed' }]
        } });
        return route.fulfill({ json: {
            verifiedCapabilities: ['chinese_qa'], items: [
                { label: '中文问答', status: 'passed' }, { label: 'JSON 结构化输出', status: 'failed' },
                { label: '原生工具参数', status: 'unavailable' }
            ]
        } });
    });
    const capability = row.getByRole('button', { name: '能力验证' });
    await expect(capability).toBeVisible();
    await expect(row.getByRole('button', { name: '规划验证' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: '作废评测' })).toHaveCount(0);
    await capability.click();
    const capabilityModal = page.locator('#model-capability-modal');
    await expect(capabilityModal).toBeVisible();
    await expect(capabilityModal.locator('.model-capability-row', { hasText: '中文问答' })).toContainText('尚未验证');
    await capabilityModal.locator('[data-capability-run="basic"]').click();
    await expect(capabilityModal.locator('.model-capability-row', { hasText: '中文问答' })).toContainText('通过');
    await expect(capabilityModal.locator('.model-capability-row', { hasText: 'JSON 结构化输出' })).toContainText('未通过');
    await expect(capabilityModal.locator('.model-capability-row', { hasText: '原生工具参数' })).toContainText('请求未完成');
    await expect(capabilityModal).toContainText('最多请求模型 4 次');
    await capabilityModal.locator('[data-capability-run="planning"]').click();
    await expect(capabilityModal.locator('.model-capability-row', { hasText: '多步业务规划' })).toContainText('通过');
    await capabilityModal.locator('[data-capability-invalidate]').click();
    await expect(page.locator('#confirm-message')).toContainText('可能需要重新验证');
    const invalidation = page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().endsWith('/capability-evidence'));
    await page.locator('#confirm-ok-btn').click();
    expect((await invalidation).ok()).toBeTruthy();
    await expect(capabilityModal.locator('#model-capability-feedback')).toHaveText('原评测已作废');
    await capabilityModal.locator('[data-capability-close]').click();
    await expect(capabilityModal).toBeHidden();
    await expect(capability).toBeEnabled();
    await row.locator('[data-model-action="edit"]').click();
    await expect(remote).toBeHidden();
    await expect(video).toBeEnabled();
    let releaseProbe;
    const waitForProbe = new Promise(resolve => { releaseProbe = resolve; });
    await page.route('**/api/models/*/video-input', async route => {
        await waitForProbe;
        await route.fulfill({ status: 422, json: { error: '视频验证失败，请重试。' } });
    });
    await video.click();
    await expect(video).toBeDisabled();
    await expect(video).toHaveText('验证中…');
    releaseProbe();
    await expect(video).toHaveText('验证并启用');
    await expect(video).toBeEnabled();
    await expect(page.locator('#modal-model-video-status')).toContainText('视频验证失败');
    await expect(agentInput).toHaveValue(userAgent);
    await agentInput.fill('');
    await expect(page.locator('#m-scope')).toBeEnabled();
    await expect(page.locator('label[for="m-scope"]')).toHaveText('可用范围');
    await page.locator('#m-scope').selectOption('global');
    await expect(page.locator('#m-units')).toBeEnabled();
    await page.locator('#m-units').fill('研发部');
    await page.locator('#m-submit-btn').click();
    await expect(modal).toBeHidden();
    await expect.poll(async () => (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.id === matches[0].id)?.allowed_units).toBe('研发部');
    const updated = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.id === matches[0].id);
    expect(updated.user_id).toBeNull();
    expect(updated.user_agent).toBe('');
    await expect(row).toContainText('研发部');
    await row.locator('[data-model-action="edit"]').click();
    await expect(page.locator('#m-scope')).toHaveValue('global');
    await page.locator('#m-scope').selectOption('personal');
    await expect(page.locator('#m-units')).toBeDisabled();
    await page.locator('#m-submit-btn').click();
    await expect(modal).toBeHidden();
    await expect.poll(async () => (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.id === matches[0].id)?.user_id).not.toBeNull();
    const personal = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.id === matches[0].id);
    expect(personal.allowed_units || '').toBe('');
});
