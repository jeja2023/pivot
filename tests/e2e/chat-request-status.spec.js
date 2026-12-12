'use strict';
/* global window */
const { test, expect } = require('@playwright/test');

test('请求等待和检索状态清晰显示，回复开始后替换状态', async ({ page }) => {
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const name = `请求状态模型${Date.now()}`;
    const created = await page.request.post('/api/models', { headers, data: { name, url: process.env.E2E_MODEL_URL, model_name: 'status-test' } });
    expect(created.ok()).toBeTruthy();
    const models = await (await page.request.get('/api/models?limit=100')).json();
    const model = models.data.find(item => item.name === name);
    expect((await page.request.put('/api/settings/default-model', { headers, data: { default_model_id: model.id } })).ok()).toBeTruthy();
    const session = await (await page.request.post('/api/sessions', { headers, data: { title: '请求状态测试' } })).json();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/chat', async route => {
        await gate;
        await route.fulfill({ status: 200, contentType: 'text/event-stream', body:
            'data: {"type":"rag","status":"searching","message":"正在检索知识库资料。"}\n\n' +
            'data: {"content":"这是实际回复。"}\n\n' + 'data: [DONE]\n\n' });
    });
    try {
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.selectSession));
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
        await expect(page.locator('#model-selector')).toHaveValue(String(model.id));
        await page.locator('#user-input').fill('请处理这个请求');
        await page.locator('#send-btn').click();
        const answer = page.locator('.message.assistant').last();
        await expect(answer.locator('[role="status"]')).toHaveText('正在处理请求，请稍候…');
        release();
        await expect(answer.locator('.text-body')).toContainText('这是实际回复。');
        await expect(answer.locator('[role="status"]')).toHaveCount(0);
    } finally { release(); }
});
