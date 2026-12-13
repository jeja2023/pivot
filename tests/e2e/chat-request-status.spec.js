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

test('仅思考无正文回复点击重新回答与调低思考档位重答时立即显示生成提示并逐级降档', async ({ page }) => {
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const name = `降档重答模型${Date.now()}`;
    const created = await page.request.post('/api/models', {
        headers,
        data: {
            name,
            url: process.env.E2E_MODEL_URL,
            model_name: 'thought-retry-test',
            supports_reasoning: 1,
            chat_thinking_enabled: 1,
            thinking_effort: 'xhigh'
        }
    });
    expect(created.ok()).toBeTruthy();
    const models = await (await page.request.get('/api/models?limit=100')).json();
    const model = models.data.find(item => item.name === name);
    expect((await page.request.put('/api/settings/default-model', { headers, data: { default_model_id: model.id } })).ok()).toBeTruthy();
    const session = await (await page.request.post('/api/sessions', { headers, data: { title: '降档重答测试' } })).json();

    const chatPayloads = [];
    let releaseRetry = null;
    await page.route(`**/api/sessions/${session.id}*`, async route => {
        if (route.request().method() !== 'GET') return route.continue();
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                session: { id: session.id, title: '降档重答测试' },
                messages: [
                    { id: 1001, role: 'user', content: '绘出真实的无锡景', created_at: '2026-12-13T13:57:00.000Z' },
                    { id: 1002, role: 'assistant', content: '<thought>先深度思考一下</thought>', model_name: name, created_at: '2026-12-13T13:59:00.000Z' }
                ],
                page: { hasMore: false, beforeId: null, hasNewer: false }
            })
        });
    });
    await page.route('**/api/chat', async route => {
        const body = route.request().postDataJSON();
        chatPayloads.push(body);
        await new Promise(resolve => { releaseRetry = resolve; });
        await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            body:
                `data: {"content":"已按档位 ${body.thinkingEffort || 'default'} 回答。"}\n\n` +
                `data: {"type":"message_saved","role":"assistant","messageId":1002,"content":"已按档位 ${body.thinkingEffort || 'default'} 回答。"}\n\n` +
                'data: [DONE]\n\n'
        });
    });

    try {
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.selectSession));
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
        await expect(page.locator('#model-selector')).toHaveValue(String(model.id));
        await expect(page.locator('#thinking-effort-label')).toHaveText('极高');

        const notice = page.locator('.chat-thought-only-notice');
        await expect(notice).toBeVisible();

        // 1. 点击“重新回答”：在虚拟列表激活状态下，回复区域也应立刻显示重新生成提示且不被重排移除
        await notice.getByRole('button', { name: '重新回答' }).click();
        const preview = page.locator('.message.assistant.reply-preview');
        await expect(preview).toBeVisible();
        await expect(preview.locator('.reply-progress')).toContainText('正在重新生成回答…');
        await page.evaluate(() => {
            window.Pivot.moduleApi('chat.messageVirtualizer')?.updateRecord?.(1001, {});
        });
        await expect(preview).toBeVisible();
        expect(chatPayloads[0]?.thinkingEffort).toBe('xhigh');
        await preview.getByRole('button', { name: '停止生成' }).click();
        releaseRetry?.();
        releaseRetry = null;
        await expect(notice).toBeVisible();

        // 2. 点击“调低思考档位重答”：底部档位同步降为“高”，回复区立刻显示降档提示，请求携带 high
        await notice.getByRole('button', { name: '调低思考档位重答' }).click();
        await expect(page.locator('#thinking-effort-label')).toHaveText('高');
        await expect(preview).toBeVisible();
        await expect(preview.locator('.reply-progress')).toContainText('已将思考档位调低至「高」，正在重新生成回答…');
        await expect(preview.locator('.text-body [role="status"]')).toContainText('已将思考档位调低至「高」，正在重新生成回答…');
        expect(chatPayloads[1]?.thinkingEffort).toBe('high');

        // 虚拟列表重排期间预览行保持可见
        await page.evaluate(() => {
            window.Pivot.moduleApi('chat.messageVirtualizer')?.updateRecord?.(1001, {});
        });
        await expect(preview).toBeVisible();

        releaseRetry?.();
    } finally {
        releaseRetry?.();
    }
});
