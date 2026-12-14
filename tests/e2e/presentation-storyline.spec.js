'use strict';
/* global window */
const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');

test('整稿目标从创建带入结构，逐页叙事调整先预览再确认，旧方案及取消不会覆盖页面', async ({ page }) => {
    test.setTimeout(150000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } }); expect(login.ok()).toBeTruthy();
    const csrf = async () => ({ 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value });
    const modelName = '故事线模型' + Date.now();
    expect((await page.request.post('/api/models', { headers: await csrf(), data: { name: modelName, url: process.env.E2E_MODEL_URL, model_name: 'ppt-storyline-e2e-slow' } })).ok()).toBeTruthy();
    const model = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === modelName);
    await page.request.put('/api/settings/default-model', { headers: await csrf(), data: { default_model_id: model.id } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/chat', { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await expect(page.locator('#app')).toBeVisible({ timeout: 20000 });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    await page.locator('#presentation-more-create-dropdown summary').click();
    await page.locator('#presentation-create-standard-mode-btn').click();
    await page.locator('#presentation-create-topic').fill('形成可执行的安排'); await page.locator('#presentation-create-pages').fill('3');
    await page.locator('#presentation-create-audience').fill('业务决策人员'); await page.locator('#presentation-create-purpose').fill('确定后续行动');
    await page.locator('#presentation-create-duration').fill('12');
    await page.locator('#presentation-create-model').selectOption(String(model.id));
    const outlinedResponse = page.waitForResponse(response => response.url().endsWith('/api/apps/presentations/ai/outline/jobs') && response.request().method() === 'POST');
    await page.locator('#presentation-create-submit-btn').click(); expect((await outlinedResponse).ok()).toBeTruthy();
    await expect(page.locator('#presentation-outline-confirm-btn')).toBeVisible();
    const createdResponse = page.waitForResponse(response => response.url().endsWith('/api/apps/presentations/ai/slides') && response.request().method() === 'POST');
    await page.locator('#presentation-outline-confirm-btn').click(); const created = await createdResponse; expect(created.ok(), await created.text()).toBeTruthy();
    const { draftId } = await created.json(), root = '/api/apps/presentations/' + draftId;
    const document = (await (await page.request.get(root)).json()).presentation;
    expect(document.content.metadata.productionProfile).toMatchObject({ audience: '业务决策人员', purpose: '确定后续行动', consumptionMode: 'presentation', targetDurationSeconds: 720 });
    await page.locator('[data-presentation-panel="story"]').click(); await expect(page.locator('[data-presentation-panel="story"]')).toHaveText('结构');
    if (!await page.locator('#presentation-story-audience').isVisible()) {
        await page.locator('#presentation-story-panel summary').click();
    }
    await expect(page.locator('#presentation-story-audience')).toHaveValue('业务决策人员'); await expect(page.locator('#presentation-story-purpose')).toHaveValue('确定后续行动');
    await expect(page.locator('#presentation-story-consumption')).toHaveValue('presentation'); await expect(page.locator('#presentation-story-duration')).toHaveValue('12');
    await page.locator('#presentation-story-consumption').selectOption('reading');
    await page.locator('#presentation-story-save').click();
    await expect(page.locator('#presentation-story-consumption')).toHaveValue('reading');
    await page.locator('#presentation-story-page-purpose').fill('先明确本页职责'); await page.locator('#presentation-story-bridge').fill('引出下一页的材料核对');
    await page.locator('#presentation-story-instruction').fill('重排并突出后续行动');
    await expect(page.locator(`#presentation-story-model option[value="${model.id}"]`)).toBeAttached({ timeout: 20000 });
    await page.locator('#presentation-story-model').selectOption(String(model.id));
    await page.locator('#presentation-story-propose').click();
    await expect(page.locator('#presentation-story-status')).toContainText('方案已生成', { timeout: 20000 });
    const before = (await (await page.request.get(root)).json()).presentation;
    expect(before.content.slides[0].intent.bridgeToNext).toBe('引出下一页的材料核对');
    expect(before.content.slides[0].elements.find(item => item.id === 'title').content.text).toBe(document.content.slides[0].elements.find(item => item.id === 'title').content.text);
    const task = (await (await page.request.get(root + '/storyline-tasks/latest')).json()).task;
    await page.locator('#presentation-story-status').getByRole('button', { name: '预览调整方案' }).click();
    await expect(page.locator('#presentation-story-preview')).toContainText('原内容'); await expect(page.locator('#presentation-story-preview')).toContainText('先核对材料，再落实行动');
    await expect(page.locator('.presentation-story-preview-text').first()).toHaveCSS('white-space', 'pre-wrap');
    const evidence = path.resolve('artifacts/ppt-storyline-acceptance'); await fs.mkdir(evidence, { recursive: true });
    await page.locator('#presentation-story-preview .workspace-modal').screenshot({ path: path.join(evidence, 'preview-desktop.png') });
    await page.locator('#presentation-story-apply').click();
    await expect(page.locator('#presentation-story-preview')).toBeHidden({ timeout: 20000 });
    const after = (await (await page.request.get(root)).json()).presentation;
    expect(after.version).toBe(before.version + 1); expect(after.content.slides.map(slide => slide.id)).toEqual([...before.content.slides.map(slide => slide.id)].reverse());
    expect(after.content.slides.find(slide => slide.id === before.content.slides[0].id).elements.find(item => item.id === 'title').content.text).toBe('先核对材料，再落实行动');
    const replay = await page.request.post(root + '/storyline-tasks/' + task.id + '/apply', { headers: await csrf(), data: { confirm: true, planDigest: task.planDigest } }); expect(replay.ok(), await replay.text()).toBeTruthy(); expect((await replay.json()).reused).toBe(true);
    await page.locator('#presentation-story-scope').selectOption('page'); await page.locator('#presentation-story-instruction').fill('继续优化当前页');
    await page.locator('#presentation-story-propose').click(); await expect(page.locator('#presentation-story-status')).toContainText('正在生成');
    await page.locator('#presentation-story-status').getByRole('button', { name: '停止生成' }).click(); await expect(page.locator('#presentation-story-status')).toContainText('已放弃');
    expect((await (await page.request.get(root)).json()).presentation.content.slides.map(slide => slide.id)).toEqual(after.content.slides.map(slide => slide.id));
    await page.locator('#presentation-story-propose').click(); await expect(page.locator('#presentation-story-status')).toContainText('方案已生成', { timeout: 20000 });
    await page.locator('#presentation-story-takeaway').fill('用户后续修改的结论'); await page.locator('#presentation-story-save').click();
    await expect.poll(async () => (await (await page.request.get(root + '/storyline-tasks/latest')).json()).task.stale).toBe(true);
    const stale = (await (await page.request.get(root + '/storyline-tasks/latest')).json()).task;
    expect((await page.request.post(root + '/storyline-tasks/' + stale.id + '/apply', { headers: await csrf(), data: { confirm: true, planDigest: stale.planDigest } })).status()).toBe(409);
    await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await expect(page.locator('#app')).toBeVisible({ timeout: 20000 });
    await page.evaluate(id => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations', presentationId: id }), document.id);
    await page.locator('[data-presentation-panel="story"]').click(); await expect(page.locator('#presentation-story-status')).toContainText('文稿已变化');
    await page.setViewportSize({ width: 390, height: 844 }); await page.locator('#presentation-story-status').getByRole('button', { name: '预览调整方案' }).click();
    await expect(page.locator('#presentation-story-apply')).toBeDisabled();
    expect(await page.locator('#presentation-story-preview .workspace-modal').evaluate(element => element.getBoundingClientRect().width <= window.innerWidth)).toBe(true);
    await page.locator('#presentation-story-preview .workspace-modal').screenshot({ path: path.join(evidence, 'preview-mobile.png') });
    expect(errors).toEqual([]);
});

test('完整制作窗口不回填历史已完成任务目标，关闭清理未提交输入且切换模板保留输入', async ({ page }) => {
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } }); expect(login.ok()).toBeTruthy();
    const task = { id: 'goal-restoration-fixture', status: 'completed', request: { presentationId: '', title: '目标恢复', productionProfile: { audience: '经营决策者', purpose: '明确下一步安排', consumptionMode: 'reading', targetDurationSeconds: 900 } }, result: { message: '已恢复本次制作目标', files: [] } };
    await page.route('**/api/apps/presentations/master/info', route => route.fulfill({ json: { engine: { enabled: true } } }));
    await page.route('**/api/apps/presentations/master/tasks/latest?*', route => route.fulfill({ json: { task } }));
    await page.route('**/api/apps/presentations/master/tasks/' + task.id, route => route.fulfill({ json: { task } }));
    const open = async () => { await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation'))); await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' })); await page.locator('#presentation-more-create-dropdown summary').click(); await page.locator('#presentation-create-master-mode-btn').click(); };
    await page.goto('/chat', { waitUntil: 'domcontentloaded' }); await open();
    await expect(page.locator('#presentation-master-audience')).toHaveValue('');
    await expect(page.locator('#presentation-master-purpose')).toHaveValue('');
    await expect(page.locator('#presentation-master-consumption')).toHaveValue('presentation');
    await expect(page.locator('#presentation-master-duration')).toHaveValue('');

    // 关闭弹窗清空未提交输入，重新打开不再保留旧输入
    await page.locator('#presentation-master-purpose').fill('当前未提交的新目标');
    await page.getByRole('dialog', { name: '完整演示制作' }).getByRole('button', { name: '关闭', exact: true }).click();
    await page.locator('#presentation-more-create-dropdown summary').click();
    await page.locator('#presentation-create-master-mode-btn').click();
    await expect(page.locator('#presentation-master-purpose')).toHaveValue('');

    // 点击「从模板库挑选模板」触发 preserveForm，重新回到制作弹窗时保留当前输入
    await page.locator('#presentation-master-purpose').fill('切换模板保留目标');
    await page.evaluate(() => window.Pivot.exposeModule('apps.presentations.catalog', { open: async () => {} }));
    await page.getByRole('button', { name: '从模板库挑选模板', exact: true }).click();
    await page.locator('#presentation-more-create-dropdown summary').click();
    await page.locator('#presentation-create-master-mode-btn').click();
    await expect(page.locator('#presentation-master-purpose')).toHaveValue('切换模板保留目标');
});
