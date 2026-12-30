'use strict';
/* global window -- 浏览器执行上下文 */
const { test, expect } = require('@playwright/test');
const { queryOne, execute } = require('../../server/db/client');
// A1 解耦后 client.js 不再反向 require security-journal；隔离测试直写 users 前需显式注册提交后落盘钩子。
require('../../server/services/data-analysis/bi/security-journal');
const { seedAttachmentDraft } = require('../fixtures/chat-attachment-draft');

async function expectWorkspaceClose(dialog) {
    const close = dialog.getByRole('button', { name: '关闭', exact: true });
    await expect(close).toHaveText('关闭');
    await expect(close).toHaveClass(/workspace-modal-close/);
    await expect(close).toHaveClass(/btn-danger-outline/);
    expect(await close.evaluate(element => {
        const style = window.getComputedStyle(element);
        return style.borderTopStyle === 'solid' && style.color === style.borderTopColor;
    })).toBe(true);
}

async function openSessionMenu(page, id) {
    const sidebar = page.locator('.sidebar');
    if (await sidebar.evaluate(element => element.classList.contains('collapsed'))) await page.locator('#sidebar-toggle-btn').click();
    const item = page.locator('#session-list [data-session-id="' + id + '"]');
    await item.hover();
    await item.getByRole('button', { name: '会话操作' }).click();
    const menu = page.locator('.session-dropdown');
    await expect(menu).toBeVisible();
    expect(await menu.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight;
    })).toBe(true);
    return menu;
}

test('会话编辑弹窗在桌面和窄屏支持重命名、修改标签和取消', async ({ page }) => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    expect((await page.request.post('/api/auth/login', {
        data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
    })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const { id } = await (await page.request.post('/api/sessions', { headers, data: { title: '批量附件处理请求' } })).json();
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    await page.evaluate(target => window.Pivot.legacy.selectSession(target), id);
    const title = page.locator('#current-title');
    await title.click();
    const rename = page.getByRole('dialog', { name: '修改对话名称' });
    const name = rename.getByRole('textbox');
    await expect(name).toBeFocused();
    await expect(name).toHaveValue('批量附件处理请求');
    await name.fill('  ');
    await expect(rename.getByRole('button', { name: '保存' })).toBeDisabled();
    await name.fill('  附件处理  ');
    await name.press('Enter');
    await expect(title).toHaveText('附件处理');
    await expect(rename).toBeHidden();
    await page.setViewportSize({ width: 360, height: 640 });
    await (await openSessionMenu(page, id)).getByText('重命名').click();
    await expect(name).toHaveValue('附件处理');
    await name.fill('放弃本次修改');
    await name.press('Escape');
    await expect(rename).toBeHidden();
    await expect(title).toHaveText('附件处理');
    await (await openSessionMenu(page, id)).getByText('编辑标签').click();
    const tags = page.getByRole('dialog', { name: '编辑会话标签' });
    const input = tags.getByRole('textbox');
    await expect(input).toBeFocused();
    await input.fill('一,二,三,四,五,六,七,八,九');
    await expect(tags.getByRole('button', { name: '保存' })).toBeDisabled();
    await input.fill('工作, 灵感, 重要');
    await expect(tags).toContainText('3 / 8 个标签');
    expect(await tags.evaluate(element => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
    await tags.getByRole('button', { name: '保存' }).click();
    await expect(tags).toBeHidden();
    const row = page.locator('#session-list [data-session-id="' + id + '"]');
    await expect(row).toContainText('灵感');
    await (await openSessionMenu(page, id)).getByText('编辑标签').click();
    await input.fill('');
    await tags.getByRole('button', { name: '取消' }).click();
    await expect(tags).toBeHidden();
    await (await openSessionMenu(page, id)).getByText('编辑标签').click();
    await expect(input).toHaveValue('工作,灵感,重要');
    await input.fill('');
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions' && response.request().method() === 'GET');
    await input.press('Enter');
    await expect(tags).toBeHidden();
    const response = await refreshed;
    expect(response.ok(), await response.text()).toBeTruthy();
    expect((await response.json()).data.find(session => session.id === id)?.tags).toBe('');
    await expect(row).not.toContainText('灵感');
});

test('切回相同草稿时补回附件，另一页的更新与本页草稿冲突时由用户选择', async ({ page }) => {
    test.setTimeout(90_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    expect((await page.request.post('/api/auth/login', {
        data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
    })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const create = async title => (await (await page.request.post('/api/sessions', { headers, data: { title } })).json()).id;
    const original = await create('原草稿');
    const another = await create('第二会话');
    const draftUrl = '/api/sessions/' + original + '/draft';
    const getDraft = async () => (await page.request.get(draftUrl)).json();
    await seedAttachmentDraft(page, headers, original, '同一份未发送内容',
        { name: '草稿.txt', mimeType: 'text/plain', buffer: Buffer.from('草稿正文') });
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    const select = id => page.evaluate(target => window.Pivot.legacy.selectSession(target), id);
    await select(original);
    const input = page.locator('#user-input');
    await expect(input).toHaveValue('同一份未发送内容');
    await expect(page.locator('#attachment-preview')).toContainText('草稿.txt');
    await expect(page.locator('#attachment-preview')).not.toContainText(/待上传|已上传/);
    await expect.poll(async () => (await getDraft()).attachments.length).toBe(1);
    await select(another);
    await expect(input).toHaveValue('');
    await select(original);
    await expect(page.locator('#attachment-preview')).toContainText('草稿.txt');
    await expect(input).toHaveValue('同一份未发送内容');
    const conflict = page.getByRole('button', { name: '保留此设备草稿' });
    await expect(conflict).toHaveCount(0);
    const remote = await getDraft();
    expect((await page.request.put(draftUrl, { headers, data: { revision: remote.revision, text: '另一页的改动' } })).ok()).toBeTruthy();
    await input.fill('本地修改');
    await expect(conflict).toBeVisible();
    await input.fill('同一份未发送内容');
    await conflict.click();
    await expect.poll(async () => (await getDraft()).text).toBe('同一份未发送内容');
    expect((await getDraft()).attachments).toHaveLength(1);
});

test('完整会话查找、分支定位、双模型采用与指定账号分享', async ({ page }) => {
    test.setTimeout(90_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const login = await page.request.post('/api/auth/login', {
        data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
    });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const { id } = await (await page.request.post('/api/sessions', { headers, data: { title: '历史导航验证' } })).json();
    const { user_id: owner } = await queryOne('SELECT user_id FROM sessions WHERE id = ?', [id]);
    const recipient = 'share_receiver_' + Date.now();
    await execute("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active')", [recipient]);
    const models = [];
    for (const label of ['甲', '乙']) {
        const model = await queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,?,?,?,'active') RETURNING id",
            [owner, '候选模型' + label, process.env.E2E_MODEL_URL, 'chat-history-' + models.length]);
        models.push(String(model.id));
    }
    const first = await queryOne("INSERT INTO messages(session_id,user_id,role,content) VALUES (?,?,'user','首轮唯一线索') RETURNING id", [id, owner]);
    const answer = await queryOne("INSERT INTO messages(session_id,user_id,role,content) VALUES (?,?,'assistant','保留的原始回答') RETURNING id", [id, owner]);
    await execute("INSERT INTO messages(session_id,user_id,role,content) SELECT ?,?,'user','不在首轮内的消息' || n FROM generate_series(1,72) n", [id, owner]);
    const branch = await page.request.post('/api/sessions/' + id + '/fork', { headers, data: { messageId: answer.id, title: '测试分支' } });
    expect(branch.ok()).toBeTruthy();
    const branchId = (await branch.json()).session.id;
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
    await page.evaluate(sessionId => window.Pivot.legacy.selectSession(sessionId), id);
    const prompt = page.locator('.message.user[data-message-id="' + first.id + '"]');
    await expect(prompt).toHaveCount(0);
    await page.locator('#chat-in-session-search-btn').click();
    await page.locator('#chat-in-session-search-input').fill('首轮唯一线索');
    await expect(prompt).toBeVisible();
    await expect(page.locator('#chat-in-session-search-count')).toHaveText('1 / 1');
    await expect(page.locator('#chat-in-session-search-input')).toBeVisible();
    await page.locator('#chat-in-session-search-close').click();
    await (await openSessionMenu(page, id)).getByRole('button', { name: '沉淀至知识库' }).click();
    const picker = page.getByRole('dialog', { name: '沉淀至知识库' });
    await expectWorkspaceClose(picker);
    await expect(picker).toContainText('共 73 轮、74 条消息');
    await picker.getByLabel('指定轮次').check();
    await picker.getByRole('checkbox', { name: /第 73 轮/ }).check();
    await picker.getByText('加载更早轮次').click();
    await picker.getByRole('checkbox', { name: /第 53 轮/ }).check();
    await expect(picker).toContainText('已选 2 轮，共 2 条消息');
    await picker.getByRole('button', { name: '关闭' }).click();
    await (await openSessionMenu(page, id)).getByRole('button', { name: '查看分支' }).click();
    const branches = page.getByRole('dialog', { name: '会话分支' });
    await expect(branches).toBeVisible();
    await expect(branches).toContainText('源会话第 1 轮');
    await expect(branches.getByText('加载更多分支')).toBeHidden();
    await branches.getByRole('button', { name: /测试分支/ }).click();
    await page.waitForFunction(target => window.Pivot.legacy.currentSessionId === target, branchId);
    await expect(page.locator('.message.assistant')).toContainText('保留的原始回答');
    await page.getByRole('button', { name: '更多回复操作' }).click();
    await page.getByText('双模型候选', { exact: true }).click();
    const versions = page.getByRole('dialog', { name: '回答版本' });
    for (const [index, model] of models.entries()) await versions.getByLabel('模型 ' + (index + 1)).selectOption(model);
    await versions.getByRole('button', { name: '生成两份候选' }).click();
    const select = versions.getByRole('button', { name: '采用这份回答' });
    await expect(select).toHaveCount(2, { timeout: 25_000 });
    await expect(page.locator('.message.assistant')).toContainText('保留的原始回答');
    await expect(versions).toContainText('候选模型甲');
    await expect(versions).toContainText('候选模型乙');
    await select.last().click();
    await expect(versions).toHaveCount(0);
    await expect(page.locator('.message.assistant')).toContainText('真实 E2E 流式回答');
    await page.getByRole('button', { name: '回答版本' }).click();
    await versions.getByLabel('选择对比版本').selectOption('0');
    await expect(versions).toContainText('保留的原始回答');
    await versions.getByRole('button', { name: '关闭' }).click();

    await page.setViewportSize({ width: 390, height: 844 });
    await (await openSessionMenu(page, branchId)).getByRole('button', { name: '分享对话' }).click();
    const share = page.getByRole('dialog', { name: '对话分享' });
    await expectWorkspaceClose(share);
    await expect(share).toBeVisible();
    await share.getByLabel('接收者登录账号').fill(recipient);
    await share.getByRole('checkbox', { name: /首轮唯一线索/ }).check();
    await expect(share).toContainText('已选 1 轮，共 2 条消息');
    await expect(share.getByText('加载更早轮次')).toBeHidden();
    expect(await share.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expect(share).toContainText('测试分支');
    await share.getByRole('button', { name: '创建只读分享' }).click();
    await share.getByRole('button', { name: new RegExp(recipient) }).click();
    await expect(share).toContainText('助手 · 版本 2');
    await expect(share).toContainText('真实 E2E 流式回答');
    await expect(share).not.toContainText('不在首轮内的消息');
    await share.getByRole('button', { name: '建立知识库草稿' }).click();
    await expect(share).toContainText('已保存到知识库草稿');
    await share.getByRole('button', { name: '返回列表' }).click();
    await share.getByRole('button', { name: '撤销分享' }).click();
    await expect(share).toContainText('已撤销');
});

test('会话菜单定位未打开的会话，收件箱独立显示并清除新分享提示', async ({ page, browser, baseURL }) => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    test.setTimeout(60_000);
    const login = async (client, username, password) => {
        expect((await client.request.post('/api/auth/login', { data: { username, password } })).ok()).toBeTruthy();
        return { 'x-csrf-token': (await client.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    };
    const headers = await login(page, 'admin', process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    const create = async title => (await (await page.request.post('/api/sessions', { headers, data: { title } })).json()).id;
    const target = await create('要分享和保存的对话');
    const current = await create('正在阅读');
    const { user_id: owner } = await queryOne('SELECT user_id FROM sessions WHERE id = ?', [target]);
    const recipient = 'inbox_' + Date.now();
    const password = require('node:crypto').randomUUID() + 'Aa1';
    await execute("INSERT INTO users(username,password_hash,role,status) VALUES (?,?,'user','active')",
        [recipient, await require('bcryptjs').hash(password, 10)]);
    for (const id of [current, target]) {
        await execute("INSERT INTO messages(session_id,user_id,role,content) VALUES (?,?,'user',?),(?,?,'assistant',?)",
            [id, owner, id === target ? '选中的问题' : '另一条提问', id, owner, id === target ? '选中的答案' : '另一条回复']);
    }
    const receiver = await browser.newPage({ baseURL });
    try {
        await login(receiver, recipient, password);
        await receiver.goto('/chat', { waitUntil: 'domcontentloaded' });
        await receiver.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id));
        await receiver.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat'));
        const inbox = receiver.locator('#chat-inbox-btn');
        if (!await inbox.isVisible() || await receiver.locator('.sidebar').evaluate(el => el.classList.contains('collapsed'))) {
            await receiver.locator('#sidebar-toggle-btn').click();
        }
        await expect(inbox).toBeVisible();
        const dot = inbox.locator('.sidebar-inbox-dot');
        await expect(dot).toBeHidden();
        await inbox.click();
        const received = receiver.getByRole('dialog', { name: '收到的分享' });
        await expectWorkspaceClose(received);
        await expect(received).toContainText('还没有收到分享');
        await expect(received.getByText('加载更多分享')).toHaveCount(0);
        expect(await received.evaluate(el => el.clientHeight < 300)).toBe(true);
        await received.getByRole('button', { name: '关闭' }).click();
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.currentUser?.id && window.Pivot.legacy.selectSession));
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), current);
        const fork = page.locator('.message.assistant').getByRole('button', { name: '从这里创建分支' });
        await expect(fork.locator('circle[cy="5"]')).toHaveCount(1);
        await expect(fork.locator('circle[cy="19"]')).toHaveCount(2);
        await page.getByRole('button', { name: '更多回复操作' }).click();
        await page.getByText('沉淀至知识库草稿', { exact: true }).click();
        const knowledge = page.getByRole('dialog', { name: '沉淀至知识库' });
        await expect(knowledge).toContainText('单条回复');
        await expect(knowledge).toContainText('另一条回复');
        await expect(knowledge.getByRole('radio')).toHaveCount(0);
        await knowledge.getByRole('button', { name: '关闭' }).click();
        const menu = await openSessionMenu(page, target);
        await expect(menu.getByText('查看分支')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
        await (await openSessionMenu(page, target)).getByText('沉淀至知识库').click();
        await expect(knowledge.getByLabel('草稿标题')).toHaveValue('要分享和保存的对话');
        await expect(knowledge.getByLabel('全部会话')).toBeChecked();
        await expect(knowledge).toContainText('共 1 轮、2 条消息');
        await knowledge.getByLabel('指定轮次').check();
        await knowledge.getByRole('checkbox', { name: /选中的问题/ }).check();
        await expect(knowledge).toContainText('已选 1 轮，共 2 条消息');
        await knowledge.getByLabel('全部会话').check();
        const saved = page.waitForResponse(response => response.url().endsWith('/knowledge/drafts/from-chat'));
        await knowledge.getByRole('button', { name: '保存草稿' }).click();
        const response = await saved;
        expect(response.status()).toBe(201);
        expect(response.request().postDataJSON()).toMatchObject({ sessionId: target, scope: 'all' });
        await page.locator('#session-search-open').click();
        const search = page.locator('#session-search-modal');
        await search.locator('[data-session-menu-id="' + target + '"]').focus();
        await page.keyboard.press('Enter');
        await page.locator('.session-dropdown').getByText('分享对话').click();
        const dialog = page.getByRole('dialog', { name: '对话分享' });
        await expect(dialog).not.toContainText('另一条提问');
        await dialog.getByRole('checkbox', { name: /选中的问题/ }).check();
        await dialog.getByLabel('全部会话').check();
        await expect(dialog).toContainText('共 1 轮、2 条消息');
        await dialog.getByLabel('指定轮次').check();
        await expect(dialog.getByRole('checkbox', { name: /选中的问题/ })).toBeChecked();
        await dialog.getByLabel('接收者登录账号').fill(recipient);
        await dialog.getByText('创建只读分享').click();
        await expect(dialog).toContainText(recipient);
        expect(await page.evaluate(() => window.Pivot.legacy.currentSessionId)).toBe(current);
        await expect(dot).toBeVisible();
        await inbox.click();
        await received.getByRole('button', { name: /来自 admin/ }).click();
        await expect(received).toContainText('选中的答案');
        await expect(received).not.toContainText('另一条回复');
        await expect(dot).toBeHidden();
        await received.getByRole('button', { name: '关闭' }).click();
        await expect(inbox).toBeFocused();
        await dialog.getByRole('button', { name: '关闭' }).click();
        await page.getByRole('button', { name: '更多回复操作' }).click();
        await page.getByRole('menuitem', { name: '分享这条回复' }).click();
        await expect(dialog).toContainText('另一条回复');
        await expect(dialog).not.toContainText('另一条提问');
        await expect(dialog.getByRole('radio')).toHaveCount(0);
        await dialog.getByLabel('接收者登录账号').fill(recipient);
        const sent = page.waitForResponse(response => response.url().endsWith('/sessions/' + current + '/shares'));
        await dialog.getByRole('button', { name: '创建只读分享' }).click();
        const single = await sent;
        expect(single.status()).toBe(201);
        expect(single.request().postDataJSON().scope).toBe('reply');
        expect((await single.json()).messageCount).toBe(1);
    } finally {
        await receiver.close();
    }
});
