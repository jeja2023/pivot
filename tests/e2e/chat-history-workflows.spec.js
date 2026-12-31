'use strict';
/* global window, document, KeyboardEvent -- 浏览器执行上下文 */

const { test, expect } = require('@playwright/test');
const { seedAttachmentDraft } = require('../fixtures/chat-attachment-draft');
const ledger = require('../../server/repositories/chat-conversation-turns');

async function setup(page, title, modelName = 'e2e-real-model') {
    expect((await page.request.post('/api/auth/login', {
        data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
    })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const name = title + Date.now();
    expect((await page.request.post('/api/models', { headers,
        data: { name, url: process.env.E2E_MODEL_URL, model_name: modelName } })).ok()).toBeTruthy();
    const models = (await (await page.request.get('/api/models?limit=100')).json()).data;
    const model = models.find(row => row.name === name);
    const session = await (await page.request.post('/api/sessions', { headers, data: { title } })).json();
    return { session, model, headers };
}

async function openSession(page, session, model) {
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    await page.evaluate(async ({ id, modelId }) => {
        await window.Pivot.legacy.selectSession(id);
        document.getElementById('model-selector').value = String(modelId);
    }, { id: session.id, modelId: model.id });
}

const attachment = (name, content) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(content, 'utf8') });

test('中断提示可关闭，输入、加附件和超时都收起，轮询和刷新不重复提醒', async ({ page }) => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 360, height: 720 });
    await page.clock.install();
    const { session, model, headers } = await setup(page, '中断提示');
    const another = await (await page.request.post('/api/sessions', { headers, data: { title: '另一会话' } })).json();
    await openSession(page, session, model);
    const userId = await page.evaluate(() => window.Pivot.legacy.currentUser.id);
    const bar = page.locator('#chat-continuity-bar');
    const retry = bar.getByRole('button', { name: '重试原提问' });
    const input = page.locator('#user-input');
    const refresh = async () => {
        const checked = page.waitForResponse(response => response.url().endsWith('/chat/turns?sessionId=' + session.id));
        await page.evaluate(id => window.Pivot.moduleApi('chat.continuity').recheckTurn(id), session.id);
        await (await checked).finished();
    };
    const interrupt = async key => {
        const turn = await ledger.claimTurn({ sessionId: session.id, userId, modelId: model.id, requestKey: key,
            content: '重新回答这次提问 ' + key, inputHash: 'a'.repeat(64), resumable: true });
        await ledger.releaseTurn(turn);
        await refresh();
        await expect(retry).toBeVisible();
        return turn;
    };
    await interrupt('notice-close');
    await expect(retry).toBeInViewport({ ratio: 1 });
    await bar.getByRole('button', { name: '关闭' }).click();
    await expect(retry).toBeHidden();
    await refresh();
    await expect(retry).toBeHidden();
    await openSession(page, session, model);
    await refresh();
    await expect(retry).toBeHidden();
    await interrupt('notice-input');
    await input.fill('我的新问题');
    await expect(retry).toBeHidden();
    await expect(input).toHaveValue('我的新问题');
    await input.clear();
    await refresh();
    await expect(retry).toBeHidden();
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), another.id);
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
    await refresh();
    await expect(retry).toBeHidden();
    await interrupt('notice-file');
    await page.locator('#file-input').setInputFiles(attachment('新材料.txt', '暂存本机'));
    await expect(retry).toBeHidden();
    const file = page.locator('#attachment-preview .file-card');
    await file.hover();
    await file.getByRole('button', { name: '移除附件' }).click();
    await interrupt('notice-timeout');
    await page.clock.fastForward(31_000);
    await refresh();
    await expect(retry).toBeHidden();
    const last = await interrupt('notice-retry');
    const sent = page.waitForRequest(req => new URL(req.url()).pathname === '/api/chat' && req.method() === 'POST');
    await retry.click();
    expect((await sent).postDataJSON()).toMatchObject({ regenerate: true, regenerateMessageId: Number(last.user_message_id) });
    await expect(page.locator('.message.assistant').last()).toContainText('真实 E2E 流式回答', { timeout: 20_000 });
    await refresh();
    await expect(retry).toBeHidden();
    const history = await (await page.request.get('/api/sessions/' + session.id)).json();
    expect(history.messages.filter(row => row.role === 'user')).toHaveLength(5);
});

test('窄屏下排队附件与新草稿隔离，接纳前失败沿原请求重试', async ({ page }) => {
    test.setTimeout(65_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    await page.setViewportSize({ width: 390, height: 844 });
    const { session, model } = await setup(page, '队列重试回归');
    await openSession(page, session, model);
    let releaseFirst;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    let releaseRetry;
    const retryGate = new Promise(resolve => { releaseRetry = resolve; });
    const requests = [];
    await page.route(url => url.pathname === '/api/chat', async route => {
        requests.push(route.request().postDataJSON());
        if (requests.length === 1) await firstGate;
        if (requests.length === 2) return route.abort();
        if (requests.length === 3) await retryGate;
        await route.continue();
    });
    const input = page.locator('#user-input');
    const files = page.locator('#file-input');
    try {
        await input.fill('解释第一个概念。');
        await page.locator('#send-btn').click();
        await expect.poll(() => requests.length).toBe(1);
        await files.setInputFiles(attachment('队列附件.txt', '队列附件正文'));
        await input.fill('解释队列中的概念。');
        await page.evaluate(() => {
            document.getElementById('user-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await expect(page.locator('#chat-send-queue-bar')).toContainText('队列附件.txt');
        await expect(input).toHaveValue('');
        await files.setInputFiles(attachment('新草稿附件.txt', '新草稿附件正文'));
        await input.fill('这一份新草稿留在输入框');
    } finally { releaseFirst(); }
    const retry = page.locator('#chat-send-queue-bar').getByRole('button', { name: '重新发送' });
    await expect(retry).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => {
        const turn = await page.request.get('/api/chat/turns/' + requests[1].clientRequestId + '?sessionId=' + session.id);
        return (await turn.json()).turn;
    }).toBeNull();
    try {
        await retry.click();
        await expect.poll(() => requests.length).toBe(3);
        await expect(page.locator('.message.user').filter({ hasText: '解释队列中的概念。' })).toHaveCount(1);
        await expect(page.locator('#chat-send-queue-bar')).toBeHidden();
    } finally { releaseRetry(); }
    await expect(page.locator('#stop-btn')).toBeHidden({ timeout: 20_000 });
    expect(requests).toHaveLength(3);
    expect(requests[2]).toEqual(requests[1]);
    expect(requests[2].content).toContain('队列附件正文');
    expect(requests[2].content).not.toContain('新草稿附件正文');
    await expect(input).toHaveValue('这一份新草稿留在输入框');
    await expect(page.locator('#attachment-preview')).toContainText('新草稿附件.txt');
    const history = await (await page.request.get('/api/sessions/' + session.id)).json();
    expect(history.messages.filter(message => message.role === 'user' && message.content.includes('解释队列中的概念。'))).toHaveLength(1);
    await expect(page.locator('.message.user').filter({ hasText: '解释队列中的概念。' })).toHaveCount(1);
});

test('服务端已接纳的请求丢失响应后自动恢复，原页签不重复提交且保留新草稿', async ({ page }) => {
    test.setTimeout(45_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model } = await setup(page, '已接纳重试回归');
    await openSession(page, session, model);
    let submitted = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(url => url.pathname === '/api/chat', async route => {
        submitted += 1;
        if (submitted > 1) return route.continue();
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        expect(await response.text()).toContain('message_saved');
        await gate;
        await route.abort();
    });
    const input = page.locator('#user-input');
    await input.fill('解释已接纳的原请求。');
    await page.locator('#send-btn').click();
    await expect.poll(() => submitted).toBe(1);
    await input.fill('另一份尚未发送的草稿');
    release();
    await expect(page.locator('.message.assistant')).toContainText('真实 E2E 流式回答', { timeout: 20_000 });
    await expect(page.locator('.message.user')).toHaveCount(1);
    await expect(page.getByRole('button', { name: '重新尝试' })).toHaveCount(0);
    await expect(input).toHaveValue('另一份尚未发送的草稿');
    expect(submitted).toBe(1);
});

test('会话禁用工具在重新加载后仍有效，恢复工具不丢失历史', async ({ page }) => {
    test.setTimeout(45_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model } = await setup(page, '工具选择持久化');
    const replies = page.locator('#message-container .message.assistant');
    const send = async (content, expected) => {
        await page.locator('#user-input').fill(content);
        await page.locator('#send-btn').click();
        await expect(replies.last()).toContainText(expected);
        await expect(page.locator('#send-btn')).toBeVisible();
    };
    await openSession(page, session, model);
    await send('后续都不要使用工具', '已关闭本会话的工具调用');
    await openSession(page, session, model);
    await send('请调用工具检查这句话的语病。', '真实 E2E 流式回答');
    await expect(replies.last()).not.toContainText('没有匹配');
    await send('重新允许使用工具', '本会话已恢复按需使用工具');
    await openSession(page, session, model);
    await expect(replies).toHaveCount(3);
    await expect(page.locator('#message-container .message.user')).toHaveCount(3);
});

test('历史先于发送回执到达时保留原位，主动再发同文仍保留两轮', async ({ page }) => {
    test.setTimeout(45_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model } = await setup(page, '历史与回执乱序');
    await openSession(page, session, model);
    let release, saved;
    const gate = new Promise(resolve => { release = resolve; });
    const persisted = new Promise(resolve => { saved = resolve; });
    await page.route(url => url.pathname === '/api/chat', async route => {
        const response = await route.fetch();
        saved(await response.text());
        await gate;
        await route.fulfill({ response });
    }, { times: 1 });
    const question = '你生成的这个html文件，我修改的数据能够保存吗？';
    const input = page.locator('#user-input');
    const messages = page.locator('#message-container .message');
    await input.fill(question);
    await page.locator('#send-btn').click();
    try {
        expect(await persisted).toContain('message_saved');
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
        await expect(messages).toHaveText([/你生成的这个html文件/, /真实 E2E 流式回答/]);
    } finally {
        release();
    }
    await expect(page.locator('#send-btn')).toBeVisible();
    await expect(messages).toHaveCount(2);
    await input.fill(question);
    await page.locator('#send-btn').click();
    await expect(messages).toHaveText([/你生成的这个html文件/, /真实 E2E 流式回答/, /你生成的这个html文件/, /真实 E2E 流式回答/]);
    await expect(page.locator('#send-btn')).toBeVisible();
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
    await expect(messages).toHaveCount(4);
});

test('接纳前失败时保留原稿和已上传附件，重发使用同一标识并只清理原附件', async ({ page }) => {
    test.setTimeout(50_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model } = await setup(page, '接纳前保留草稿');
    await openSession(page, session, model);
    const requests = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(url => url.pathname === '/api/chat', async route => {
        requests.push(route.request().postDataJSON());
        if (requests.length === 1) return route.abort();
        await gate;
        return route.continue();
    });
    const input = page.locator('#user-input');
    const files = page.locator('#file-input');
    await files.setInputFiles(attachment('第一份.txt', '这是一份材料'));
    await input.fill('请解释这份材料。');
    await page.locator('#send-btn').click();
    const retry = page.getByRole('button', { name: '重新尝试' });
    await expect(retry).toBeVisible({ timeout: 15_000 });
    await expect(input).toHaveValue('请解释这份材料。');
    await expect(page.locator('#attachment-preview')).toContainText('第一份.txt');
    expect(await page.evaluate(id => window.sessionStorage.getItem('pivot_chat_draft:' + window.Pivot.legacy.currentUser.id + ':' + id), session.id))
        .toBe('请解释这份材料。');
    try {
        await retry.click();
        await expect.poll(() => requests.length).toBe(2);
        await input.fill('准备下一条消息');
        await files.setInputFiles(attachment('第二份.txt', '这份材料不能一起发出'));
    } finally { release(); }
    await expect(page.locator('.message.assistant')).toContainText('真实 E2E 流式回答', { timeout: 20_000 });
    expect(requests[1]).toEqual(requests[0]);
    await expect(input).toHaveValue('准备下一条消息');
    await expect(page.locator('#attachment-preview')).toContainText('第二份.txt');
    await expect(page.locator('#attachment-preview')).not.toContainText('第一份.txt');
});

test('发送未接纳时刷新保留请求，重试后切换会话不会清除另一份同文草稿', async ({ page }) => {
    test.setTimeout(50_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model, headers } = await setup(page, '未接纳重试会话');
    const second = await (await page.request.post('/api/sessions', { headers, data: { title: '另一个会话' } })).json();
    await openSession(page, session, model);
    const requests = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(url => url.pathname === '/api/chat', async route => {
        requests.push(route.request().postDataJSON());
        if (requests.length === 1) return route.abort();
        await gate;
        return route.continue();
    });
    const text = '两份内容相同但属于不同会话的草稿。';
    const input = page.locator('#user-input');
    await input.fill(text);
    await page.locator('#send-btn').click();
    await expect(page.getByRole('button', { name: '重新尝试' })).toBeVisible();
    await openSession(page, session, model);
    const bar = page.locator('#chat-send-queue-bar');
    await expect(bar).toContainText(text);
    await expect(input).toHaveValue(text);
    expect(requests).toHaveLength(1);
    try {
        await bar.getByRole('button', { name: '重新发送' }).click();
        await expect.poll(() => requests.length).toBe(2);
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), second.id);
        await expect(bar).toBeHidden();
        await input.fill(text);
    } finally { release(); }
    expect(requests[1].clientRequestId).toBe(requests[0].clientRequestId);
    const original = '/api/sessions/' + session.id;
    await expect.poll(async () => (await (await page.request.get(original)).json()).messages.length).toBe(2);
    await expect.poll(async () => (await (await page.request.get(original + '/draft')).json()).text).toBe('');
    await expect(input).toHaveValue(text);
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
    await expect(input).toHaveValue('');
    await expect(bar).toBeHidden();
    await expect(page.locator('.message.user')).toHaveCount(1);
});

test('取消上传后附件复位，队列中的本机文件刷新后可确认重发', async ({ page }) => {
    test.setTimeout(50_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model } = await setup(page, '取消附件与队列恢复');
    await openSession(page, session, model);
    const input = page.locator('#user-input');
    const file = page.locator('#file-input');
    await file.setInputFiles(attachment('原始材料.txt', '刷新后保留的本机正文'));
    await input.fill('解释原始材料。');
    const upload = url => url.pathname === '/api/upload';
    // 仅挂起首个请求，由停止按钮中止实际 XHR，避免夹具再次中止同一个请求。
    let intercepted;
    const sent = new Promise(resolve => { intercepted = resolve; });
    await page.route(upload, () => intercepted(), { times: 1 });
    try {
        await page.locator('#send-btn').click();
        await sent;
        await page.locator('#stop-btn').click();
        await expect.poll(() => page.evaluate(() => window.Pivot.legacy.pendingAttachments[0]?.status)).toBe('local');
        await expect(input).toHaveValue('解释原始材料。');
    } finally { await page.unroute(upload); }
    await page.evaluate(async () => {
        const api = window.Pivot.moduleApi('chat.generations');
        void api.run(entry => new Promise(resolve => entry.controller.signal.addEventListener('abort', resolve)));
        await window.Pivot.moduleApi('chat.uxComposer').enqueuePendingMessage(document.getElementById('user-input').value);
    });
    await expect(input).toHaveValue('');
    await openSession(page, session, model);
    const bar = page.locator('#chat-send-queue-bar');
    await expect(bar).toContainText('原始材料.txt');
    const request = page.waitForRequest(req => new URL(req.url()).pathname === '/api/chat');
    await bar.getByRole('button', { name: '重新发送' }).click();
    expect((await request).postDataJSON().content).toContain('刷新后保留的本机正文');
    await expect(bar).toBeHidden({ timeout: 15_000 });
});

test('排队消息编辑后按原位发送，已受理后主动停止不会重新入队', async ({ page }) => {
    test.setTimeout(45_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model } = await setup(page, '排队编辑和停止', 'pivot-e2e-slow-response');
    await openSession(page, session, model);
    await page.evaluate(async () => {
        const generations = window.Pivot.moduleApi('chat.generations');
        void generations.run(() => new Promise(resolve => { window.releaseFirstReply = resolve; }));
        await window.Pivot.moduleApi('chat.uxComposer').enqueuePendingMessage('原始问题');
    });
    const bar = page.locator('#chat-send-queue-bar');
    await bar.getByLabel('更多排队操作').click();
    await bar.getByRole('button', { name: '编辑消息' }).click();
    await page.locator('#input-prompt-textarea').fill('解释一个新概念。');
    await page.locator('#modal-input-prompt-ok').click();
    await expect(bar).toContainText('解释一个新概念。');
    const sent = page.waitForRequest(req => new URL(req.url()).pathname === '/api/chat');
    await page.evaluate(() => window.releaseFirstReply());
    const request = (await sent).postDataJSON();
    expect(request.content).toBe('解释一个新概念。');
    await expect(page.locator('.message.assistant')).toContainText('开始生成', { timeout: 15_000 });
    await expect(bar).toBeHidden();
    await page.locator('#stop-btn').click();
    await expect(page.locator('#stop-btn')).toBeHidden();
    await expect.poll(() => page.evaluate(async () => {
        const { currentUser, currentSessionId } = window.Pivot.legacy;
        const rows = await window.Pivot.moduleApi('chat.sendRecovery').read(String(currentUser.id), String(currentSessionId));
        return rows.length;
    })).toBe(0);
    await expect(bar).toBeHidden();
    await expect(page.locator('.message.user')).toHaveCount(1);
});

test('排队等待工具授权时不冒充失败，续接失败恢复卡片，成功后只推进一条', async ({ page }) => {
    test.setTimeout(50_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model } = await setup(page, '队列与授权联动');
    await openSession(page, session, model);
    const requests = [];
    await page.route(url => url.pathname === '/api/chat', async route => {
        requests.push(route.request().postDataJSON());
        if (requests.length === 2) return route.abort();
        const frames = requests.length === 1 ? [
            { type: 'message_saved', role: 'user', messageId: 77 },
            { type: 'mcp_consent_required', userMessageId: 77, routeOverrides: { excludeRag: true } }
        ] : [{ type: 'message_saved', role: 'assistant', messageId: 80 + requests.length, content: '已处理', costTime: 1, tps: 1 }];
        await route.fulfill({ contentType: 'text/event-stream', body: frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n' });
    });
    await page.evaluate(async () => {
        const generations = window.Pivot.moduleApi('chat.generations');
        let release;
        const task = generations.run(() => new Promise(resolve => { release = resolve; }));
        for (const text of ['第一条', '第二条']) {
            document.getElementById('user-input').value = text;
            await window.Pivot.moduleApi('chat.uxComposer').enqueuePendingMessage(text);
        }
        release();
        await task;
    });
    const bar = page.locator('#chat-send-queue-bar');
    await expect(bar).toContainText('等待工具授权');
    await expect(bar.getByRole('button', { name: '重新发送' })).toHaveCount(0);
    const skip = page.locator('[data-chat-trace-action="mcp-skip"]');
    await skip.click();
    await expect.poll(() => requests.length).toBe(2);
    await expect(skip).toBeVisible();
    await expect(skip).toBeEnabled();
    await expect(page.locator('[data-chat-trace-action="mcp-consent"]')).toBeEnabled();
    await skip.click();
    await expect.poll(() => requests.length).toBe(4);
    await expect(bar).toBeHidden({ timeout: 12_000 });
    await expect(skip).toHaveCount(0);
    expect(requests).toHaveLength(4);
    expect(requests[2]).toEqual(requests[1]);
    expect(requests[2].regenerateMessageId).toBe(77);
    expect(requests[3].content).toBe('第二条');
});

test('同步附件草稿可在新页面发送，刷新后可停止服务端正在生成的回答', async ({ page }) => {
    test.setTimeout(130_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const { session, model, headers } = await setup(page, '草稿续接回归', 'pivot-e2e-slow-response');
    await seedAttachmentDraft(page, headers, session.id, '解释这份已同步的材料。', attachment('同步样本.txt', '跨页面恢复的文档正文'));
    await openSession(page, session, model);
    await expect(page.locator('#attachment-preview')).toContainText('同步样本.txt');
    await expect.poll(async () => {
        const draft = await (await page.request.get('/api/sessions/' + session.id + '/draft')).json();
        return draft.attachments?.map(row => row.name);
    }).toEqual(['同步样本.txt']);
    const other = await page.context().newPage();
    await openSession(other, session, model);
    await expect(other.locator('#user-input')).toHaveValue('解释这份已同步的材料。');
    await expect(other.locator('#attachment-preview')).toContainText('同步样本.txt');
    const requestPromise = other.waitForRequest(req => new URL(req.url()).pathname === '/api/chat' && req.method() === 'POST');
    const readText = async () => {
        const response = other.waitForResponse(res => /\/api\/attachments\/\d+\/text$/.test(new URL(res.url()).pathname));
        await other.locator('#send-btn').click();
        return response;
    };
    let response = await readText();
    // 多组附件用例共用同一测试账号。限流后先验证原稿未丢，再按服务端允许的时间重试一次。
    if (response.status() === 429) {
        await expect(other.locator('#user-input')).toHaveValue('解释这份已同步的材料。');
        await expect(other.locator('#attachment-preview')).toContainText('同步样本.txt');
        const seconds = Number(response.headers()['retry-after']);
        expect(seconds).toBeGreaterThan(0);
        expect(seconds).toBeLessThanOrEqual(60);
        await new Promise(resolve => setTimeout(resolve, seconds * 1000));
        response = await readText();
    }
    expect(response.ok()).toBeTruthy();
    const sent = (await requestPromise).postDataJSON();
    expect(sent.content).toContain('跨页面恢复的文档正文');
    await expect(other.locator('.message.assistant')).toContainText('开始生成', { timeout: 20_000 });
    await other.reload({ waitUntil: 'domcontentloaded' });
    await other.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    await other.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
    const continuity = other.locator('#chat-continuity-bar');
    await expect(continuity).toContainText(/正在.*生成/);
    await continuity.getByRole('button', { name: '停止生成' }).click();
    await expect(other.locator('.message.assistant')).toContainText('生成已中止', { timeout: 12_000 });
    await expect(other.locator('.message.assistant')).toHaveCount(1);
    const turn = await (await other.request.get('/api/chat/turns/' + sent.clientRequestId + '?sessionId=' + session.id)).json();
    expect(turn.turn.outcome_status).toBe('interrupted');
    await expect(continuity.getByRole('button', { name: '重试原提问' })).toBeHidden();
});
