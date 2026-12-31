/* global window, document */
'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const XLSX = require('@e965/xlsx');

test('地区月报上传 CSV 后生成固定引用，并能交付当前文件的汇总', async ({ page }) => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '使用独立测试服务和数据库');
    test.setTimeout(90000);
    await page.setViewportSize({ width: 390, height: 880 });
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat');
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')?.openAgentDagWorkbench));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench());
    await page.locator('#automation-new-workflow-btn').click();
    const dialog = page.locator('#workflow-product-start');
    await dialog.locator('[data-monthly-source]').selectOption('reference');
    await dialog.locator('[data-template="monthly"]').click();
    await page.locator('#modal-input-prompt-ok').click();
    const inputs = page.locator('#agent-dag-inputs-list');
    await inputs.getByLabel('选择月报 Excel 或 CSV').setInputFiles({
        name: '地区月报.csv', mimeType: 'text/csv', buffer: Buffer.from('地区,金额\n华东,100\n华南,180\n华东,20\n')
    });
    await expect(inputs.getByRole('textbox', { name: 'fileRef，第 1 条' })).toHaveValue(/"sha256":"[a-f0-9]{64}"/);
    await inputs.locator('[data-dag-input-key="month"]').fill('2026-11');
    await inputs.locator('[data-dag-input-key="currency"]').fill('CNY');
    await page.locator('#workflow-product-run').click();
    const result = page.locator('#workflow-product-results');
    await expect(result).toContainText('300 CNY', { timeout: 30000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const downloading = page.waitForEvent('download');
    await result.getByRole('button', { name: '下载 CSV' }).click();
    expect(await fs.readFile(await (await downloading).path(), 'utf8')).toContain('华东');
});

test('普通账号从地区月报模板直接运行并下载，部分完成只开放服务端认可的表格', async ({ page, request }) => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '使用独立测试服务和数据库');
    test.setTimeout(90000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const login = await request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    const admin = (await request.storageState()).cookies.find(item => item.name === 'pivot_csrf_token');
    const username = 'monthly_' + Date.now(), password = 'MonthlyUser123';
    const user = await request.post('/api/admin/users', { headers: { 'x-csrf-token': admin.value },
        data: { username, password, nickname: '月报操作员', unit: 'QA', role: 'user' } });
    expect(user.ok(), await user.text()).toBeTruthy();
    const signed = await page.request.post('/api/auth/login', { data: { username, password } });
    expect(signed.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(item => item.name === 'pivot_csrf_token').value };
    await page.goto('/chat');
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')?.openAgentDagWorkbench));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench());
    await page.locator('#automation-new-workflow-btn').click();
    const dialog = page.locator('#workflow-product-start');
    const monthly = dialog.locator('[data-template="monthly"]');
    for (const width of [390, 1366]) {
        await page.setViewportSize({ width, height: 880 });
        await expect(monthly).toBeEnabled();
        await expect(dialog.locator('[data-monthly-commentary]')).not.toBeChecked();
        await expect(dialog.locator('[data-monthly-message]')).toContainText('不调用模型');
        expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await monthly.click();
    await page.locator('#modal-input-prompt-ok').click();
    await expect(page.locator('#workflow-product-save')).toHaveText('草稿已保存', { timeout: 15000 });
    const inputs = page.locator('#agent-dag-inputs-list');
    await inputs.locator('[data-dag-input-key="month"]').fill('2026-11');
    await inputs.locator('[data-dag-input-key="currency"]').fill('CNY');
    for (const [i, region, amount] of [[1, '华东', '100'], [2, '华南', '180'], [3, '华东', '20']]) {
        if (i > 1) await inputs.getByRole('button', { name: '添加记录' }).click();
        await inputs.getByRole('textbox', { name: `地区，第 ${i} 条` }).fill(region);
        await inputs.getByRole('textbox', { name: `金额，第 ${i} 条` }).fill(amount);
    }
    await page.locator('#workflow-product-run').click();
    const result = page.locator('#workflow-product-results');
    await expect(result).toContainText('300 CNY', { timeout: 20000 });
    const download = page.waitForEvent('download');
    await result.getByRole('button', { name: '下载 Excel' }).click();
    const book = XLSX.read(await fs.readFile(await (await download).path()), { type: 'buffer' });
    expect(XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]).map(item => item.sum)).toEqual([120, 180]);
    await result.locator('.workflow-product-results-close').click();
    await page.locator('#workflow-product-publish').click();
    await page.locator('[data-confirm-publish]').click();
    await expect(page.locator('[data-publish-result]')).toContainText('已发布 V1');
    await page.locator('[data-close-publish]').click();
    const workflowId = await page.evaluate(() => window.Pivot.moduleApi('agent.workflowBridge').current().id);
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench({ tab: 'workflows' }));
    const action = page.locator(`[data-automation-workflow-schedule="${workflowId}"]`);
    await action.locator('xpath=ancestor::details/summary').click();
    await page.evaluate(() => window.Pivot.moduleApi('agent.automation').renderAssetCenter());
    await expect(action).toBeVisible();
    await action.click();
    const plan = page.locator('#agent-workflow-schedule-inputs');
    await plan.locator('[data-product-input="month"]').fill('2026-11');
    await plan.locator('[data-product-input="currency"]').fill('CNY');
    await plan.getByRole('textbox', { name: '地区，第 1 条' }).fill('华东');
    await plan.getByRole('textbox', { name: '金额，第 1 条' }).fill('120');
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === '/api/agents/schedules' && r.request().method() === 'POST');
    await page.locator('#agent-workflow-schedule-create').click();
    const response = await saved;
    expect(response.ok(), await response.text()).toBeTruthy();
    const { schedule } = await response.json();
    const config = typeof schedule.run_config === 'string' ? JSON.parse(schedule.run_config) : schedule.run_config;
    expect(config.dagInputs.rows).toEqual([{ region: '华东', amount: '120' }]);
    await page.locator('#agent-workflow-schedule-close').click();
    await page.request.delete('/api/agents/schedules/' + schedule.id, { headers });
    await page.setViewportSize({ width: 390, height: 880 });
    await page.route('**/api/agents/runs/monthly-partial', route => route.fulfill({ json: {
        run: { id: 'monthly-partial', status: 'partial', error_message: '简评未生成' },
        dagNodes: [true, false].map((allowed, index) => ({ node_key: 'table' + index, title: '输出' + index,
            tool_name: 'workflow.output', status: 'completed', output: { name: 'table', value: [{ count: 3 }], format: 'json' },
            delivery: { allowed, issue: allowed ? '' : '依赖的简评未完成' } }))
    } }));
    await page.evaluate(() => window.Pivot.moduleApi('agent.workflowResults').watch({ id: 'monthly-partial' }));
    await expect(result).toContainText('依赖的简评未完成');
    await expect(result.getByRole('button', { name: '下载 CSV' })).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await result.locator('.workflow-product-results-close').click();
    await page.evaluate(() => { window.Pivot.legacy._cachedAgentModels = [{ id: 7, name: '简评测试模型' }]; });
    await page.locator('#automation-new-workflow-btn').click();
    await dialog.locator('[data-monthly-commentary]').check();
    await expect(dialog.locator('[data-monthly-message]')).toContainText('汇总摘要');
    await monthly.click();
    await page.locator('#modal-input-prompt-ok').click();
    await expect(page.locator('#workflow-product-save')).toHaveText('草稿已保存', { timeout: 15000 });
    await page.evaluate(() => window.Pivot.moduleApi('agent.workflowBridge').editor().selectNode('comment'));
    const drawer = page.locator('#agent-dag-node-drawer');
    await expect(drawer.locator('[data-pivot-dag-field="onError"]')).toHaveValue('comment');
    await expect(drawer.locator('[data-pivot-dag-field="tool"] option[value="chat_document.pdf"]')).toHaveCount(0);
    const current = () => page.evaluate(() => window.Pivot.moduleApi('agent.workflowBridge').spec().nodes.find(n => n.id === 'comment'));
    expect((await current()).optionalCommentary).toBe(true);
    await drawer.locator('.pivot-dag-runtime-settings > summary').click();
    await drawer.locator('[data-pivot-dag-field="onError"]').selectOption('fallback');
    expect((await current()).optionalCommentary).toBeUndefined();
    expect(errors).toEqual([]);
});

test('普通账号从对话附件和数据分析复用已发布月报并带入受控版本', async ({ page, request }) => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '使用独立测试服务和数据库');
    test.setTimeout(120000);
    const login = await request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    const admin = (await request.storageState()).cookies.find(item => item.name === 'pivot_csrf_token');
    const username = 'reuse_' + Date.now(), password = 'WorkflowUser123';
    const created = await request.post('/api/admin/users', { headers: { 'x-csrf-token': admin.value },
        data: { username, password, nickname: '流程复用操作员', unit: 'QA', role: 'user' } });
    expect(created.ok(), await created.text()).toBeTruthy();
    expect((await page.request.post('/api/auth/login', { data: { username, password } })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(item => item.name === 'pivot_csrf_token').value };
    await page.goto('/chat');
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')?.openAgentDagWorkbench));
    await page.evaluate(() => window.Pivot.legacy.ensureWorkspaceScripts('agent-dag'));
    const spec = await page.evaluate(() => window.Pivot.moduleApi('agent.workflowTemplates').instantiate('monthly', '', { reference: true }).spec);
    const name = '发布版地区月报 · 复用验证 ' + 'W'.repeat(52);
    const response = await page.request.post('/api/agents/workflows', { headers, data: { name, dagSpec: spec } });
    expect(response.ok(), await response.text()).toBeTruthy();
    const { workflow } = await response.json();
    const unlisted = await page.request.get('/api/agents/workflows?view=published');
    expect((await unlisted.json()).data.some(item => item.id === workflow.id)).toBe(false);
    const published = await page.request.post(`/api/agents/workflows/${workflow.id}/publish`, { headers, data: { version: 'current' } });
    expect(published.ok(), await published.text()).toBeTruthy();
    const sessionRes = await page.request.post('/api/sessions', { headers, data: { title: '复用月报附件' } });
    expect(sessionRes.ok(), await sessionRes.text()).toBeTruthy();
    const session = await sessionRes.json();
    const file = { name: '地区月报.csv', mimeType: 'text/csv', buffer: Buffer.from('地区,金额\n华东,100\n华南,180\n华东,20\n') };
    const upload = await page.request.post(`/api/upload?sessionId=${encodeURIComponent(session.id)}`, { headers, multipart: { file } });
    expect(upload.ok(), await upload.text()).toBeTruthy();
    const attachment = await upload.json();
    await page.evaluate(({ session, attachment }) => {
        window.Pivot.legacy.currentSessionId = session.id;
        window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat');
        void window.Pivot.moduleApi('attachmentPreview').openAttachmentPreview(attachment.url, attachment.name, attachment.type);
    }, { session, attachment });
    const picker = page.locator('#published-workflow-picker');
    await page.setViewportSize({ width: 390, height: 880 });
    await page.locator('.chat-attachment-drawer [data-attachment-drawer-action="workflow"]').click();
    await expect(picker).toContainText('待带入的来源');
    expect(await picker.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await picker.getByRole('button', { name }).click();
    const form = page.locator('#workflow-product-run-form');
    await expect(form).toContainText('已带入 地区月报.csv');
    await expect(form.getByRole('textbox', { name: 'fileRef，第 1 条' })).toHaveValue(/"sha256":"[a-f0-9]{64}"/);
    await form.locator('[data-product-input="month"]').fill('2026-11');
    await form.locator('[data-product-input="currency"]').fill('CNY');
    await form.getByRole('button', { name: '运行发布版' }).click();
    const result = page.locator('#workflow-product-results');
    await expect(result).toContainText('300 CNY', { timeout: 30000 });
    const downloading = page.waitForEvent('download');
    await result.getByRole('button', { name: '下载 Markdown' }).click();
    expect(await fs.readFile(await (await downloading).path(), 'utf8')).toContain('300 CNY');
    await result.getByRole('button', { name: '关闭结果面板' }).click();
    await form.getByRole('button', { name: '另存为个人数据集' }).click();
    await page.locator('#confirm-ok-btn').click();
    await expect(form.getByRole('textbox', { name: 'datasetRef，第 1 条' })).toHaveValue(/"id":"ds_/);
    await form.getByRole('button', { name: '返回来源' }).click();
    await expect(page.locator('#chat-tools-menu-btn')).toBeVisible();
    await page.locator('#chat-tools-menu-btn').click();
    await page.locator('#open-published-workflows-choice').click();
    await expect(picker.getByRole('button', { name })).toBeVisible();
    await picker.getByRole('button', { name: '关闭' }).click();

    await page.setViewportSize({ width: 1366, height: 880 });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'data-analysis' }));
    const appLauncher = page.locator('#apps-workflows-more');
    const datasetLauncher = page.getByRole('row', { name: /地区月报\.csv/ }).getByRole('button', { name: '用于工作流' });
    await expect(datasetLauncher).toBeVisible();
    await expect(appLauncher).toBeHidden();
    await datasetLauncher.click();
    await picker.getByRole('button', { name }).click();
    await expect(form).toContainText('已带入');
    await expect(form.getByRole('textbox', { name: 'datasetRef，第 1 条' })).toHaveValue(/"version":1/);
    await form.locator('[data-product-input="month"]').fill('2026-11');
    await form.locator('[data-product-input="currency"]').fill('CNY');
    await form.getByRole('button', { name: '运行发布版' }).click();
    await expect(result).toContainText('300 CNY', { timeout: 30000 });
    await result.getByRole('button', { name: '关闭结果面板' }).click();
    await form.getByRole('button', { name: '返回来源' }).click();
    await expect(datasetLauncher).toBeVisible();
    await expect(appLauncher).toBeHidden();
    await page.locator('#apps-back-btn').click();
    await expect(appLauncher).toBeVisible();
    await appLauncher.click();
    await expect(picker.getByRole('button', { name })).toBeVisible();
    await expect(picker).not.toContainText('待带入的来源');
});
