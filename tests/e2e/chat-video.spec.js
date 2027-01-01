'use strict';
/* global window -- 浏览器执行上下文 */
const { test, expect } = require('@playwright/test');
const { Client } = require('pg');
const { buildVideoProbePart } = require('../../server/services/chat-video-media');

test('通过验证的模型可接收聊天 MP4，视频可在历史消息中播放', async ({ page }) => {
    test.setTimeout(90_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const login = await page.request.post('/api/auth/login', {
        data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
    });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const config = { name: `视频测试${Date.now()}`, url: process.env.E2E_MODEL_URL, model_name: 'chat-video-e2e' };
    expect((await page.request.post('/api/models', { headers, data: config })).ok()).toBeTruthy();
    const available = async () => (await (await page.request.get('/api/models/available')).json()).find(item => item.name === config.name);
    const model = await available();
    expect(model.supports_video).toBe(0);
    const video = await buildVideoProbePart();
    const buffer = Buffer.from(video.video_url.url.split(',')[1], 'base64');
    const session = await (await page.request.post('/api/sessions', { headers, data: { title: '视频问答' } })).json();
    const secondSession = await (await page.request.post('/api/sessions', { headers, data: { title: '其他会话' } })).json();

    // 模拟服务更新静态脚本后仍在使用启动时加载的旧模板。
    await page.route('**/chat', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: (await response.text()).replaceAll(',.mp4,video/mp4', '') });
    }, { times: 1 });
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app')).toBeVisible();
    await page.waitForFunction(id => window.Pivot?.legacy?._cachedModels?.some(item => String(item.id) === String(id)), model.id);
    await page.evaluate(async ({ modelId, sessionId }) => {
        await window.Pivot.legacy.selectSession(sessionId);
        window.Pivot.legacy.selectDropdownModel(modelId);
    }, { modelId: model.id, sessionId: session.id });
    await expect(page.locator('#folder-input')).toHaveAttribute('accept', /\.mp4/);
    await page.locator('#chat-tools-menu-btn').click();
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.getByRole('menuitem', { name: '选择文件', exact: true }).click()
    ]);
    expect(await chooser.element().getAttribute('accept')).toContain('.mp4');
    await chooser.setFiles([
        { name: '录屏[样本].mp4', mimeType: 'video/mp4', buffer },
        { name: '重复.mp4', mimeType: 'video/mp4', buffer }
    ]);
    await expect(page.locator('#attachment-preview')).toContainText('仅分析画面');
    await expect(page.locator('#attachment-preview')).not.toContainText(/待上传|已上传/);
    await expect(page.locator('#attachment-preview')).not.toContainText('重复.mp4');
    await page.locator('#user-input').fill('这段录屏先后显示了什么？');
    const uploadRequests = [];
    page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/upload' && request.method() === 'POST') uploadRequests.push(request);
    });
    await page.locator('#send-btn').click();
    await expect(page.locator('#toast-container')).toContainText('当前模型未启用视频输入，请切换到支持视频的模型或移除附件。');
    await expect(page.locator('#attachment-preview')).toContainText('录屏[样本].mp4');
    expect(uploadRequests).toHaveLength(0);

    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel({ restore: false }));
    await page.locator('#tab-models').click();
    await page.locator(`#model-row-${model.id} [data-model-action="edit"]`).click();
    const verification = page.waitForResponse(response => response.url().endsWith('/video-input') && response.request().method() === 'PATCH');
    await page.getByRole('button', { name: '验证并启用' }).click();
    expect(await (await verification).json()).toMatchObject({ success: true, supports_video: 1, usage: { inputTokens: 5 } });
    await expect(page.locator('#modal-model-video-status')).toContainText('端点已通过视频验证');
    expect((await available()).supports_video).toBe(1);
    await page.waitForFunction(id => window.Pivot?.legacy?._cachedModels?.some(item => String(item.id) === String(id) && item.supports_video === 1), model.id);
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat'));
    await expect(page.locator('#attachment-preview')).toContainText('录屏[样本].mp4');
    const upload = page.waitForResponse(response => response.url().includes('/api/upload?') && response.request().method() === 'POST');
    await page.locator('#send-btn').click();
    const uploaded = await (await upload).json();
    expect(uploaded.type).toBe('video/mp4');
    expect(uploaded.url).not.toContain('token=');
    await expect(page.locator('#message-container')).toContainText('收到视频画面。', { timeout: 30_000 });

    const forged = await page.request.post('/api/chat', { headers, data: {
        sessionId: secondSession.id, modelId: model.id, content: `[附件: 录屏.mp4](${uploaded.url})`
    } });
    expect(await forged.text()).toContain('CHAT_VIDEO_UNAVAILABLE');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.selectSession));
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
    await page.locator('#message-container [data-attachment-preview]').filter({ hasText: '录屏[样本].mp4' }).click();
    // 对话内上传附件自 v0.10.38 起在右侧非模态抽屉中预览。
    const playback = page.locator('.chat-attachment-drawer [data-attachment-preview-content] video');
    await expect(playback).toBeVisible();
    await expect.poll(() => playback.evaluate(player => player.readyState)).toBeGreaterThanOrEqual(1);

    const update = await page.request.put(`/api/models/${model.id}`, { headers, data: { ...config, model_name: 'changed-video-e2e' } });
    expect(update.ok()).toBeTruthy();
    expect((await available()).supports_video).toBe(0);

    const schema = String(process.env.PG_TEST_SCHEMA || '');
    expect(schema).toMatch(/^pivot_e2e_[a-z0-9_]+$/);
    const db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
        await expect.poll(async () => {
            const { rows } = await db.query(`
                SELECT source, input_tokens, output_tokens, token_count FROM "${schema}".model_usage_events
                WHERE model_id = $1 AND source IN ('chat_provider', 'chat_estimated', 'chat_mixed', 'chat_video_input') ORDER BY id
            `, [model.id]);
            return rows.map(row => [row.source, Number(row.input_tokens), Number(row.output_tokens), Number(row.token_count)]);
        }).toEqual([['chat_provider', 5, 5, 10]]);
    } finally {
        await db.end();
    }
});
