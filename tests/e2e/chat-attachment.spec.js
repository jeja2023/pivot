'use strict';
/* global window, document, File, DataTransfer, ClipboardEvent, DragEvent -- 浏览器执行上下文 */
const { test, expect } = require('@playwright/test');
const { Client } = require('pg');
const JSZip = require('jszip');

test('一次发送文字和附件时保留运行中的沙箱，刷新后仍可打开附件', async ({ page }) => {
    test.setTimeout(60_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const name = `附件模型${Date.now()}`;
    expect((await page.request.post('/api/models', { headers, data: { name, url: process.env.E2E_MODEL_URL, model_name: 'e2e-real-model' } })).ok()).toBeTruthy();
    const model = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === name);
    expect((await page.request.put('/api/settings/default-model', { headers, data: { default_model_id: model.id } })).ok()).toBeTruthy();
    const session = await (await page.request.post('/api/sessions', { headers, data: { title: '附件回归' } })).json();
    const schema = String(process.env.PG_TEST_SCHEMA || '');
    expect(schema).toMatch(/^pivot_e2e_[a-z0-9_]+$/);
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    const preview = '```html\n<h2>运行状态验证</h2><button id="counter">0</button>'
        + '<script>const button = document.querySelector("#counter");'
        + 'button.addEventListener("click", () => { button.textContent = Number(button.textContent) + 1; });</script>\n```';
    let previewId;
    await client.connect();
    try {
        await client.query(`SET search_path TO "${schema}", public`);
        const { rows } = await client.query(`INSERT INTO messages (session_id, user_id, role, content, created_at)
            SELECT id, user_id, 'assistant', $2, NOW() FROM sessions WHERE id = $1 RETURNING id`, [session.id, preview]);
        previewId = rows[0].id;
        await client.query(`INSERT INTO messages (session_id, user_id, role, content, created_at)
            SELECT id, user_id, 'user', '历史消息 ' || n, NOW()
            FROM sessions CROSS JOIN generate_series(1, 60) n WHERE id = $1`, [session.id]);
    } finally { await client.end(); }
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    await page.evaluate(({ sessionId, messageId }) => window.Pivot.legacy.selectSession(sessionId, undefined, { targetMessageId: messageId }),
        { sessionId: session.id, messageId: previewId });

    await page.locator('[data-code-preview-open]').first().click();
    await expect(page.locator('.code-preview-drawer')).toBeVisible();
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const frameSelector = '.code-preview-frame-interactive';
    const frame = await page.locator(frameSelector).elementHandle();
    const counter = page.frameLocator(frameSelector).locator('#counter');
    await counter.click();
    await expect(counter).toHaveText('1');
    // 滚动左侧消息列表时，右侧抽屉中的离线沙箱持续保持可见与运行状态
    await page.locator('#message-container').evaluate(container => { container.scrollTop = container.scrollHeight; });
    await expect(page.locator(frameSelector)).toBeVisible();
    expect(await frame.evaluate(element => element.isConnected)).toBe(true);

    let releaseChat;
    const chatGate = new Promise(resolve => { releaseChat = resolve; });
    const requests = [];
    await page.route(url => url.pathname === '/api/chat', async route => {
        requests.push(route.request().postDataJSON());
        await chatGate;
        await route.continue();
    });
    await page.locator('#file-input').setInputFiles({ name: '独立样本.txt', mimeType: 'text/plain', buffer: Buffer.from('E2E_ATTACHMENT_独立样本文本', 'utf8') });
    await expect(page.locator('#attachment-preview')).toContainText('独立样本.txt');
    const input = page.locator('#user-input');
    await input.fill('请根据附件回答。');
    try {
        await page.locator('#send-btn').click();
        await expect.poll(() => requests.length).toBe(1);
        expect(requests[0].displayContent).toContain('请根据附件回答。');
        expect(requests[0].displayContent).toContain('独立样本.txt');
        expect(requests[0].content).toContain('E2E_ATTACHMENT_独立样本文本');
        await expect(input).toHaveValue('请根据附件回答。');
        await expect(page.locator('#chat-composer-send-status')).toHaveText('正在发送');
        expect(await frame.evaluate(element => element.isConnected)).toBe(true);
        await expect(counter).toHaveText('1');
        // 延迟回合认领，验证服务端仅返回 SSE 响应头时没有提前显示正在生成。
        const gate = new Client({ connectionString: process.env.DATABASE_URL });
        await gate.connect();
        try {
            await gate.query('BEGIN');
            await gate.query(`SELECT id FROM "${schema}".sessions WHERE id = $1 FOR NO KEY UPDATE`, [session.id]);
            const headersReceived = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat', { timeout: 8000 });
            releaseChat();
            expect((await headersReceived).ok()).toBeTruthy();
            await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
            await expect(page.locator('#chat-composer-send-status')).toHaveText('正在发送');
            await expect(input).toHaveValue('请根据附件回答。');
            await expect(page.locator('#stop-btn')).toHaveAttribute('title', '取消发送');
        } finally {
            await gate.query('ROLLBACK');
            await gate.end();
        }
    } finally { releaseChat(); }
    await expect(page.locator('#message-container')).toContainText('已收到附件中的独立样本文本。', { timeout: 30_000 });
    await expect(input).toHaveValue('');
    await expect(page.locator('#attachment-preview')).not.toContainText('独立样本.txt');
    await expect(page.locator('#send-btn')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.Pivot.moduleApi('chat.messageVirtualizer').isActive())).toBe(true);
    const sentMessage = page.locator('#message-container .message.user').filter({ hasText: '请根据附件回答。' });
    await expect(sentMessage.locator('[data-attachment-preview]')).toContainText('独立样本.txt');
    expect(requests).toHaveLength(1);
    expect(await frame.evaluate(element => element.isConnected)).toBe(true);
    await page.evaluate(async id => {
        const virtualizer = window.Pivot.moduleApi('chat.messageVirtualizer');
        await virtualizer.loadOlderMessages();
        virtualizer.scrollToMessage(id);
    }, previewId);
    await counter.click();
    await expect(counter).toHaveText('2');

    const otherSession = await (await page.request.post('/api/sessions', { headers, data: { title: '沙箱切换回归' } })).json();
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), otherSession.id);
    expect(await frame.evaluate(element => element.isConnected)).toBe(false);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
    const link = page.locator('#message-container [data-attachment-preview]').filter({ hasText: '独立样本.txt' }).first();
    await expect(link).toBeVisible();
    await link.click();
    await expect(page.locator('.chat-attachment-drawer.chat-result-preview')).toBeVisible();
    await expect(page.locator('.chat-attachment-drawer [data-attachment-preview-content]')).toContainText('E2E_ATTACHMENT_独立样本文本');
});

test('附件处理和本机工具检查区分发送状态，取消后复用已上传的附件', async ({ page }) => {
    test.setTimeout(60_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    await page.setViewportSize({ width: 390, height: 844 });
    expect((await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const name = `附件取消模型${Date.now()}`;
    expect((await page.request.post('/api/models', { headers, data: { name, url: process.env.E2E_MODEL_URL, model_name: 'e2e-real-model' } })).ok()).toBeTruthy();
    const models = (await (await page.request.get('/api/models?limit=100')).json()).data;
    expect((await page.request.put('/api/settings/default-model', { headers, data: { default_model_id: models.find(model => model.name === name).id } })).ok()).toBeTruthy();
    const session = await (await page.request.post('/api/sessions', { headers, data: { title: '准备发送时取消' } })).json();
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
    await page.evaluate(() => {
        window.sessionStorage.setItem(`pivot_chat_mcp_consent_session:${window.Pivot.legacy.currentUser.id}`, 'true');
        window.localStorage.setItem('pivot_chat_mcp_enabled', 'true');
        let syncAttempts = 0;
        window.pivotDesktop = {
            getLocalAuthorizationStatus: async () => ({ available: true }),
            syncLocalMcpConnector: () => {
                syncAttempts += 1;
                if (syncAttempts > 1) return Promise.resolve({ status: 'synced' });
                return new Promise(resolve => { window.completeDelayedConnectorSync = resolve; });
            },
            getLocalMcpConnectorStatus: async () => ({ running: true })
        };
    });

    let allowUploadResponse, allowChatRequest;
    const uploadGate = new Promise(resolve => { allowUploadResponse = resolve; });
    const chatGate = new Promise(resolve => { allowChatRequest = resolve; });
    const chatRequests = [];
    let uploads = 0;
    await page.route(url => url.pathname === '/api/upload', async route => {
        uploads += 1;
        const response = await route.fetch();
        await uploadGate;
        await route.fulfill({ response });
    });
    await page.route(url => url.pathname === '/api/chat', async route => {
        chatRequests.push(route.request().postDataJSON());
        await chatGate;
        await route.continue();
    });
    const input = page.locator('#user-input');
    const status = page.locator('#chat-composer-send-status');
    const stop = page.locator('#stop-btn');
    const prompt = '请根据附件回答。';
    try {
        const pending = page.locator('#attachment-preview');
        await page.evaluate(() => {
            const pasted = new DataTransfer();
            pasted.items.add(new File(['粘贴内容'], '粘贴.txt', { type: 'text/plain' }));
            document.getElementById('user-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: pasted, bubbles: true, cancelable: true }));
            const dropped = new DataTransfer();
            dropped.items.add(new File(['拖入内容'], '拖入.md', { type: 'text/markdown' }));
            document.querySelector('.input-wrapper').dispatchEvent(new DragEvent('drop', { dataTransfer: dropped, bubbles: true, cancelable: true }));
        });
        await expect(pending).toContainText('粘贴.txt');
        await expect(pending).toContainText('拖入.md');
        await expect(pending).not.toContainText(/待上传|已上传/);
        const pasted = pending.locator('.file-card').filter({ hasText: '粘贴.txt' });
        const dropped = pending.locator('.file-card').filter({ hasText: '拖入.md' });
        const removePasted = pasted.getByRole('button', { name: '移除附件' });
        const removeDropped = dropped.getByRole('button', { name: '移除附件' });
        await page.mouse.move(0, 0);
        await expect(removePasted).toHaveCSS('opacity', '0');
        await expect(removePasted).toHaveCSS('pointer-events', 'none');
        await pasted.hover();
        await expect(removePasted).toHaveCSS('opacity', '1');
        await expect(removeDropped).toHaveCSS('opacity', '0');
        await dropped.hover();
        await expect(removePasted).toHaveCSS('opacity', '0');
        await expect(removeDropped).toHaveCSS('opacity', '1');
        await removeDropped.click();
        await expect(dropped).toHaveCount(0);
        await page.mouse.move(0, 0);
        await input.focus();
        await page.keyboard.press('Shift+Tab');
        await expect(removePasted).toBeFocused();
        await expect(removePasted).toHaveCSS('opacity', '1');
        await page.keyboard.press('Enter');
        await expect(pending).toBeHidden();
        await page.locator('#file-input').setInputFiles({ name: '可重试.txt', mimeType: 'text/plain', buffer: Buffer.from('E2E_ATTACHMENT_独立样本文本', 'utf8') });
        await expect(pending).toContainText('可重试.txt');
        await expect(pending).not.toContainText(/待上传|已上传/);
        await expect(page.getByRole('button', { name: '上传并同步草稿' })).toHaveCount(0);
        await input.fill(prompt);
        await expect.poll(async () => (await (await page.request.get('/api/sessions/' + session.id + '/draft')).json()).text).toBe(prompt);
        expect((await (await page.request.get('/api/sessions/' + session.id + '/draft')).json()).attachments).toEqual([]);
        expect(await page.evaluate(() => window.Pivot.legacy.pendingAttachments[0].status)).toBe('local');
        expect(uploads).toBe(0);
        expect(chatRequests).toHaveLength(0);
        const uploaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/upload');
        await page.locator('#send-btn').click();
        await expect(status).toBeVisible();
        await expect(status).toHaveText('正在处理附件');
        await expect(stop).toHaveAttribute('title', '取消发送');
        await input.press('Enter');
        await expect(input).toHaveValue(prompt);
        await expect(page.locator('#chat-send-queue-bar')).toBeHidden();
        expect(chatRequests).toHaveLength(0);
        allowUploadResponse();
        expect((await uploaded).ok()).toBeTruthy();
        await page.waitForFunction(() => typeof window.completeDelayedConnectorSync === 'function');
        await expect(status).toHaveText('正在检查本机工具');
        await expect(pending).not.toContainText(/待上传|已上传/);
        await expect(input).toHaveValue(prompt);
        expect(chatRequests).toHaveLength(0);

        await stop.click();
        await expect(page.locator('#send-btn')).toBeVisible({ timeout: 2000 });
        await expect(input).toHaveValue(prompt);
        await expect(page.locator('#attachment-preview')).toContainText('可重试.txt');
        await page.locator('#send-btn').click();
        await expect(status).toHaveText('正在发送');
        await expect(input).toHaveValue(prompt);
        await page.evaluate(() => window.completeDelayedConnectorSync({ status: 'synced' }));
        allowChatRequest();
        await expect(page.locator('#message-container')).toContainText('已收到附件中的独立样本文本。');
        await expect(input).toHaveValue('');
        await expect(page.locator('#attachment-preview')).not.toContainText('可重试.txt');
        expect(uploads).toBe(1);
        expect(chatRequests).toHaveLength(1);
        expect(chatRequests[0].displayContent).toContain(prompt);
        expect(chatRequests[0].displayContent).toContain('可重试.txt');
        expect(chatRequests[0].content).toContain('E2E_ATTACHMENT_独立样本文本');
        expect(chatRequests[0].content).not.toMatch(/粘贴内容|拖入内容/);
        expect(chatRequests[0]).toMatchObject({ mcpEnabled: true, mcpConfirmed: true, localMcpBridgeDebug: { status: 'persistent_connector_synced' } });
    } finally {
        allowUploadResponse();
        allowChatRequest();
    }
});

test('损坏的文档被拒绝，保留输入并可替换后继续发送', async ({ page }) => {
    test.setTimeout(60_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    expect((await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const name = `附件恢复模型${Date.now()}`;
    expect((await page.request.post('/api/models', { headers, data: { name, url: process.env.E2E_MODEL_URL, model_name: 'e2e-real-model' } })).ok()).toBeTruthy();
    const model = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === name);
    expect((await page.request.put('/api/settings/default-model', { headers, data: { default_model_id: model.id } })).ok()).toBeTruthy();
    const session = await (await page.request.post('/api/sessions', { headers, data: { title: '附件失败恢复' } })).json();
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
    await page.locator('#file-input').setInputFiles({ name: '不支持.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('invalid') });
    await expect(page.locator('#toast-container')).toContainText('所选文件类型不受支持');
    await expect(page.locator('#attachment-preview')).not.toContainText('不支持.exe');
    await page.locator('#file-input').setInputFiles({ name: '损坏.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]) });
    await page.locator('#user-input').fill('请根据附件回答。');
    const upload = page.waitForResponse(response => response.url().includes('/api/upload?') && response.request().method() === 'POST');
    await page.locator('#send-btn').click();
    expect((await upload).status()).toBe(422);
    await expect(page.locator('#toast-container')).toContainText('无法读取文档内容');
    await expect(page.locator('#user-input')).toHaveValue('请根据附件回答。');
    await expect(page.locator('#attachment-preview')).toContainText('损坏.docx');
    await expect(page.locator('#message-container')).not.toContainText('请根据附件回答。');
    await page.locator('#attachment-preview .file-card').hover();
    await page.getByRole('button', { name: '移除附件' }).click();
    await page.locator('#file-input').setInputFiles({ name: '替换.txt', mimeType: 'text/plain', buffer: Buffer.from('E2E_ATTACHMENT_独立样本文本', 'utf8') });
    await page.locator('#send-btn').click();
    await expect(page.locator('#message-container')).toContainText('已收到附件中的独立样本文本。', { timeout: 30_000 });
});

test('损坏的表格和 PDF 不被记为成功附件', async ({ page }) => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    expect((await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const session = await (await page.request.post('/api/sessions', { headers, data: { title: '损坏附件验证' } })).json();
    const archive = new JSZip();
    archive.file('unrelated.txt', 'not an Office document');
    const fakeOffice = await archive.generateAsync({ type: 'nodebuffer' });
    for (const file of [
        { name: '损坏.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]) },
        { name: '伪装.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: fakeOffice },
        { name: '伪装.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: fakeOffice },
        { name: '损坏.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\nnot a pdf') }
    ]) {
        const response = await page.request.post(`/api/upload?sessionId=${encodeURIComponent(session.id)}`, { headers, multipart: { file } });
        expect(response.status()).toBe(422);
        expect(await response.json()).toMatchObject({ code: 'DOCUMENT_EXTRACTION_FAILED' });
    }
    const schema = String(process.env.PG_TEST_SCHEMA || '');
    expect(schema).toMatch(/^pivot_e2e_[a-z0-9_]+$/);
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        await client.query(`SET search_path TO "${schema}", public`);
        const result = await client.query('SELECT COUNT(*)::int AS count FROM attachments WHERE session_id = $1', [session.id]);
        expect(result.rows[0].count).toBe(0);
    } finally { await client.end(); }
});
