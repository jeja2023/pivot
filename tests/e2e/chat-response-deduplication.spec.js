/* global window, document -- 浏览器执行上下文 */
const { test, expect } = require('@playwright/test');

test('Responses 结束快照不重复正文，流式完成和刷新历史均只显示一次', async ({ page }) => {
    test.setTimeout(60_000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
    const headers = { 'x-csrf-token': csrf };
    const name = `回复重复回归 ${Date.now()}`;
    const createdModel = await page.request.post('/api/models', { headers, data: { name, url: process.env.E2E_MODEL_URL,
        model_name: 'gpt-5.6-e2e-stream-snapshot', supports_reasoning: 1, chat_thinking_enabled: 0 } });
    expect(createdModel.ok()).toBeTruthy();
    const alternateName = `${name} 备选模型`;
    const createdAlternate = await page.request.post('/api/models', { headers, data: {
        name: alternateName, url: process.env.E2E_MODEL_URL, model_name: 'e2e-reply-model-switch'
    } });
    expect(createdAlternate.ok()).toBeTruthy();
    const list = await (await page.request.get('/api/models?limit=100')).json();
    const model = list.data.find(item => item.name === name);
    const alternate = list.data.find(item => item.name === alternateName);
    expect(model).toBeTruthy();
    expect(alternate).toBeTruthy();
    const originalDefault = list.data.find(item => Number(item.is_default) === 1);
    try {
        expect((await page.request.put('/api/settings/default-model', { headers, data: { default_model_id: model.id } })).ok()).toBeTruthy();
        const createdSession = await page.request.post('/api/sessions', { headers, data: { title: '回复内容去重回归' } });
        expect(createdSession.ok()).toBeTruthy();
        const session = await createdSession.json();
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#app')).toBeVisible();
        await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.selectSession));
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
        await expect(page.locator('#model-selector')).toHaveValue(String(model.id));
        await page.locator('#user-input').fill('你好，请解释一次普通对话。');
        const responsePromise = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat');
        await page.locator('#send-btn').click();
        const response = await responsePromise;
        expect(response.ok()).toBeTruthy();
        await response.finished();
        const expected = 'Responses 流式回复只显示一次。';
        const streamed = (await response.text()).split(/\r?\n/).filter(line => line.startsWith('data: {'))
            .map(line => JSON.parse(line.slice(6))).filter(event => !event.type && typeof event.content === 'string')
            .map(event => event.content).join('');
        expect(streamed).toBe(expected);
        await expect(page.locator('#message-container .message.assistant .text-body')).toHaveText(expected);
        await page.evaluate(() => {
            window.Pivot.legacy._spokenReply = '';
            Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: function Utterance(text) { this.text = text; } });
            Object.defineProperty(window, 'speechSynthesis', { value: {
                getVoices: () => [{ lang: 'zh-CN', localService: true }],
                speak(utterance) { window.Pivot.legacy._spokenReply += utterance.text; utterance.onend(); },
                cancel() {}
            } });
        });
        await page.locator('#message-container').getByRole('button', { name: '朗读回复' }).click();
        await expect.poll(() => page.evaluate(() => window.Pivot.legacy._spokenReply)).toBe(expected);
        const updatedBlocks = await page.evaluate(() => {
            const render = window.Pivot.moduleApi('chat.streaming').applyAssistantMessageHtml;
            const target = document.createElement('div');
            render(target, '<p>已经完成</p><p><a href="https://example.test/first">打开资料</a></p>');
            const unchanged = target.firstElementChild;
            render(target, '<p>已经完成</p><p><a href="https://example.test/second">打开资料</a></p>');
            return { reused: unchanged === target.firstElementChild, href: target.querySelector('a')?.getAttribute('href') };
        });
        expect(updatedBlocks).toEqual({ reused: true, href: 'https://example.test/second' });
        const markdownCheck = await page.evaluate(() => {
            const { renderStreamingAssistantContent } = window.Pivot.moduleApi('chat.streaming');
            const root = document.createElement('div');
            const stats = document.createElement('div');
            const prefix = Array.from({ length: 75 }, (_, i) => `## 第 ${i + 1} 节\n\n已完成的段落包含 **强调样式**。\n\n`).join('');
            const tail = '待补充内容\n下一行';
            const parse = window.marked.parse;
            let parsedChars = 0;
            window.marked.parse = function(source, ...args) {
                parsedChars += source.length;
                return parse.call(this, source, ...args);
            };
            try {
                renderStreamingAssistantContent(root, stats, prefix + tail, 100, Date.now());
                const heading = root.firstElementChild;
                parsedChars = 0;
                renderStreamingAssistantContent(root, stats, prefix + tail + '继续增长。', 105, Date.now());
                const retainedChars = parsedChars;
                const stable = root.firstElementChild === heading;
                const withReference = prefix + tail + '\n\n[引用][later]\n\n[later]: https://example.test/defined';
                renderStreamingAssistantContent(root, stats, withReference, 120, Date.now());
                const href = root.querySelector('a')?.getAttribute('href');
                const withFence = prefix + '完成的最后一行\n\n```markdown\n## 源码标题\n```\n';
                renderStreamingAssistantContent(root, stats, withFence, 120, Date.now());
                return { retainedChars, fullLength: prefix.length, stable, href, code: root.querySelector('pre code')?.textContent.trim() };
            } finally { window.marked.parse = parse; }
        });
        expect(markdownCheck.stable).toBe(true);
        expect(markdownCheck.retainedChars).toBeLessThan(markdownCheck.fullLength / 10);
        expect(markdownCheck.href).toBe('https://example.test/defined');
        expect(markdownCheck.code).toBe('## 源码标题');
        const history = await (await page.request.get(`/api/sessions/${session.id}`)).json();
        const answers = history.messages.filter(message => message.role === 'assistant');
        expect(answers).toHaveLength(1);
        expect(answers[0].content).toBe(expected);
        // 历史消息可能先于模型列表呈现。延迟模型列表，确保重答等待选择器就绪。
        let releaseModels;
        const gate = new Promise(resolve => { releaseModels = resolve; });
        await page.route(url => url.pathname === '/api/models', async route => {
            await gate;
            await route.continue();
        }, { times: 1 });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser && window.Pivot.legacy.selectSession));
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
        await expect(page.locator('#message-container .message.assistant .text-body')).toHaveText(expected);

        await page.locator('#user-input').fill('保留未发送的后续草稿');
        const originalReply = page.locator(`.message.assistant[data-message-id="${answers[0].id}"]`);
        const resubmit = page.waitForRequest(req => new URL(req.url()).pathname === '/api/chat');
        try {
            await expect(page.locator('#model-selector')).toHaveValue('');
            await page.locator('.message.user [data-message-action="edit"]').click();
            await expect(page.locator('.message-inline-editor')).toBeVisible();
            await originalReply.locator('[data-message-action="regenerate"]').click();
            await expect(page.locator('.message-inline-editor')).toHaveCount(0);
            await expect(originalReply).toBeHidden();
            await expect(page.locator('.reply-progress')).toHaveText('正在生成回答…');
            await expect(page.locator('.reply-skeleton')).toBeVisible();
        } finally { releaseModels(); }
        expect(Number((await resubmit).postDataJSON().modelId)).toBe(Number(model.id));
        await expect(originalReply.getByRole('button', { name: '回答版本' })).toBeVisible();
        await expect(page.locator('#user-input')).toHaveValue('保留未发送的后续草稿');
        await expect(page.locator('.message.assistant')).toHaveCount(1);

        await page.goto(`/chat?session=${encodeURIComponent(session.id)}&message=${answers[0].id}`, { waitUntil: 'domcontentloaded' });
        await expect(originalReply.locator('.text-body')).toHaveText(expected);
        await originalReply.getByRole('button', { name: '回答版本' }).click();
        const historyDialog = page.getByRole('dialog', { name: '回答版本' });
        await historyDialog.getByLabel('选择对比版本').selectOption('0');
        await expect(historyDialog.locator('.chat-reply-version-panel')).toHaveCount(2);
        await historyDialog.getByRole('button', { name: '关闭' }).click();

        await originalReply.getByRole('button', { name: '更多回复操作' }).click();
        await page.getByRole('menuitem', { name: '换模型重新回答' }).click();
        const choices = page.getByRole('menu', { name: '选择模型重新回答' });
        const replacementRequest = page.waitForResponse(result => new URL(result.url()).pathname === '/api/chat');
        await choices.getByRole('menuitem', { name: alternateName }).click();
        const replacement = await replacementRequest;
        expect(replacement.ok()).toBeTruthy();
        const payload = replacement.request().postDataJSON();
        expect(Number(payload.modelId)).toBe(Number(alternate.id));
        expect(Number(payload.replaceReplyId)).toBe(Number(answers[0].id));
        await expect(originalReply.locator('.message-stats')).toHaveAttribute('data-model-name', alternateName);
        await expect(page.locator('#model-selector')).toHaveValue(String(model.id));
        const versions = await (await page.request.get(`/api/sessions/${session.id}/messages/${answers[0].id}/versions`)).json();
        expect(versions.versions.map(version => version.modelName)).toEqual([name, name, alternateName]);
        await page.setViewportSize({ width: 390, height: 844 });
        const question = page.locator('.message.user').last();
        const originalQuestion = await question.locator('.text-body').textContent();
        await question.locator('[data-message-action="edit"]').click();
        const editor = question.locator('textarea');
        await editor.fill('修改后再发送');
        let releaseEdit;
        const editGate = new Promise(resolve => { releaseEdit = resolve; });
        await page.route('**/api/chat', async route => {
            await editGate;
            await route.fulfill({ status: 503, json: { error: '模拟重发失败' } });
        });
        try {
            await page.evaluate(() => window.Pivot.moduleApi('chat.scroll').pauseAutoFollow());
            await question.getByText('保存并重发').click();
            await expect(editor).toBeHidden();
            await expect(question.locator('.text-body')).toHaveText('修改后再发送');
            await expect(originalReply).toBeHidden();
            await expect(page.locator('.reply-preview-header')).toBeInViewport();
            expect(await page.locator('.reply-preview').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
            const container = page.locator('#message-container');
            const distance = () => container.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
            const preview = page.locator('.reply-preview .text-body');
            await preview.evaluate(el => { el.style.minHeight = '2400px'; });
            await expect.poll(distance).toBeLessThanOrEqual(2);
            await container.evaluate(el => { el.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -500, bubbles: true })); el.scrollTop -= 500; });
            await page.waitForFunction(() => window.Pivot.moduleApi('chat.scroll').isAutoFollowPaused());
            await preview.evaluate(el => { el.style.minHeight = '3200px'; });
            await expect.poll(distance).toBeGreaterThan(1000);
            await page.locator('#chat-scroll-bottom-btn').click();
            await expect.poll(distance).toBeLessThanOrEqual(2);
        } finally { releaseEdit(); }
        await expect(originalReply).toBeVisible();
        await expect(page.locator('.reply-preview')).toHaveCount(0);
        await expect(editor).toHaveCount(0);
        await expect(question.locator('.text-body')).toHaveText(originalQuestion);
        await question.locator('[data-message-action="edit"]').click();
        await expect(editor).toHaveValue('修改后再发送');
        await page.unroute('**/api/chat');
        let releaseStop;
        const stopGate = new Promise(resolve => { releaseStop = resolve; });
        await page.route('**/api/chat', async route => {
            await stopGate;
            await route.abort();
        }, { times: 1 });
        try {
            const pending = page.waitForRequest('**/api/chat');
            await question.getByText('保存并重发').click();
            await pending;
            await page.locator('.reply-preview').getByRole('button', { name: '停止生成' }).click();
            await expect(originalReply).toBeVisible();
            await expect(editor).toHaveCount(0);
            await expect(question.locator('.text-body')).toHaveText(originalQuestion);
        } finally { releaseStop(); }
        await question.locator('[data-message-action="edit"]').click();
        await expect(editor).toHaveValue('修改后再发送');
        await question.getByText('保存并重发').click();
        await expect(page.locator('.reply-preview')).toHaveCount(0);
        await expect(question.locator('.text-body')).toHaveText('修改后再发送');
        await expect(originalReply).toHaveCount(0);
        await expect(page.locator('.message.assistant[data-message-id]')).toHaveCount(1);
    } finally {
        if (originalDefault?.id) {
            await page.request.put('/api/settings/default-model', { headers, data: { default_model_id: originalDefault.id } }).catch(() => {});
        }
    }
});
