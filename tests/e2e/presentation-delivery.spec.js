'use strict';
/* global window, document */
const { test, expect } = require('@playwright/test');

async function openPresentations(page) {
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.api.waitForInitialAuth());
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ home: true }));
    await page.locator('button[data-app-id="presentations"]').click();
    await expect(page.locator('#presentation-create-ai-btn')).toBeVisible({ timeout: 30000 });
}

test('智能制作原生交付、离线交互与单页换版', async ({ page, browser }) => {
    test.setTimeout(120000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
    const name = '汇报交付验证-' + Date.now();
    const response = await page.request.post('/api/models', { headers: { 'x-csrf-token': csrf },
        data: { name, url: process.env.E2E_MODEL_URL, model_name: 'ppt-storyline-e2e-slow' } });
    expect(response.ok()).toBeTruthy();
    const model = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === name);
    await openPresentations(page);
    const button = label => page.getByRole('button', { name: label, exact: true });
    const capture = async (locator, name) => {
        if (process.env.E2E_PPT_TEMPLATE_EVIDENCE_DIR) await locator.screenshot({
            path: require('node:path').join(process.env.E2E_PPT_TEMPLATE_EVIDENCE_DIR, name + '.png')
        });
    };
    async function theme(dark) {
        await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
        await page.evaluate(value => {
            document.body.classList.toggle('dark-mode', value);
            document.body.classList.toggle('light-mode', !value);
        }, dark);
    }
    const fit = async locator => {
        await expect(locator).toBeVisible();
        expect(await locator.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2);
    };
    const requests = [], opened = [];
    page.on('request', request => {
        if (/\/master\/outlines\/(?:templates|[^/]+\/produce)$|\/delivery\/jobs\/latest$/u.test(request.url())) requests.push(request.url());
        if (/\/api\/apps\/presentations\/pptgen_[a-f0-9]+(?:[/?]|$)/u.test(request.url())) opened.push(request.url());
    });
    await button('智能制作 PPT').click();
    await page.locator('#presentation-create-topic').fill('离线经营汇报');
    await page.locator('#presentation-create-pages').fill('3');
    await page.locator('#presentation-create-material').fill('春季净利润-25万元。\n夏季净利润80万元。');
    await page.locator('#presentation-create-model').selectOption(String(model.id));
    await page.locator('#presentation-create-submit-btn').click();
    await expect(page.locator('#presentation-outline-evidence')).toBeVisible({ timeout: 30000 });
    const mode = page.locator('#presentation-delivery-mode');
    await expect(mode).toHaveValue('native');
    await expect(page.locator('#presentation-delivery-formats input[value=pptx]')).toBeChecked();
    await expect(page.locator('#presentation-outline-master-model')).toBeHidden();
    await expect(page.locator('#presentation-create-master-template')).toBeHidden();
    expect(requests).toEqual([]);
    await page.locator('#presentation-delivery-formats input[value=pptx]').uncheck();
    await expect(page.locator('#presentation-delivery-hint')).toContainText('仅保存可编辑初稿');
    await page.locator('#presentation-delivery-formats input[value=pptx]').check();
    await page.locator('#presentation-delivery-formats input[value=html]').check();
    await page.locator('#presentation-delivery-formats input[value=pdf]').check();
    await page.locator('[data-outline-page-tab="1"]').click();
    const chart = page.locator('details').filter({ has: page.locator('[data-outline-chart="rows"]') }).nth(1);
    await chart.locator('summary').first().click();
    await chart.getByLabel('图表类型').selectOption('column');
    await chart.getByLabel('指标名称').fill('净利润');
    await chart.getByLabel('数值单位').fill('万元');
    await chart.locator('[data-outline-chart="rows"]').fill('春季｜-25｜春季净利润-25万元。\n夏季｜80｜夏季净利润80万元。');
    await page.getByRole('button', { name: '重新核对', exact: true }).click();
    for (const width of [360, 390, 1366]) {
        await page.setViewportSize({ width, height: 860 });
        await theme(width < 500);
        await fit(page.locator('#presentation-create-master-template-field'));
        await fit(page.locator('#presentation-delivery-formats'));
        await fit(page.locator('.presentation-ai-create-actions'));
        await fit(page.locator('#presentation-delivery-template-field'));
        if (width < 540) {
            expect(await mode.evaluate(select => select.clientWidth >= select.closest('label').clientWidth - 4)).toBe(true);
        }
        await capture(page.locator('#presentation-create-master-template-field'), '交付设置-' + width);
    }
    await button('预览模板').click();
    await expect(page.locator('dialog[open] img')).toBeVisible({ timeout: 30000 });
    await page.keyboard.press('Escape');
    await page.locator('#presentation-outline-confirm-btn').click();
    const records = page.getByRole('dialog', { name: '交付记录' });
    const pdf = page.getByRole('dialog', { name: 'PDF 预览' });
    const pdfRow = records.getByRole('row').filter({ hasText: 'PDF' });
    const openPdf = async () => {
        await pdfRow.getByRole('button', { name: '预览 PDF' }).click();
        await expect(pdf.getByRole('img', { name: 'PDF 第 1 页' })).toBeVisible();
        await expect(pdf.getByText('第 1 / 3 页')).toBeVisible();
        await expect(pdf.getByRole('button', { name: '上一页' })).toBeDisabled();
    };
    await expect(records).toBeVisible({ timeout: 30000 });
    expect(requests).toEqual([]);
    await expect(page.locator('#presentation-create-modal')).toBeHidden();
    await expect(page.locator('#presentation-library')).toBeVisible();
    await expect(page.locator('#presentation-editor')).toBeHidden();
    await expect(records.getByText('创建目标验收', { exact: true })).toBeVisible();
    await expect(page.locator('#presentation-library-table-body')).toContainText('创建目标验收');
    expect(opened).toEqual([]);
    await capture(page.locator('body'), '制作完成与文稿库');
    await expect(records.locator('.workspace-modal-close')).toBeVisible();
    await expect(records.getByRole('table', { name: '交付文件' })).toBeVisible();
    await expect(records.getByText('核验通过')).toHaveCount(3);
    expect(await records.evaluate(box => box.clientHeight - [...box.children].reduce((height, child) => height + child.offsetHeight, 0))).toBeLessThan(8);
    await capture(records, '交付记录-桌面');
    await page.setViewportSize({ width: 390, height: 844 });
    const header = records.locator('.workspace-modal-header');
    const lightBackground = await header.evaluate(element => window.getComputedStyle(element).backgroundColor);
    await theme(true);
    await expect.poll(() => header.evaluate(element => window.getComputedStyle(element).backgroundColor)).not.toBe(lightBackground);
    await fit(records.locator('.table-container'));
    await fit(records.getByRole('row').filter({ hasText: 'HTML' }).locator('td').last());
    await fit(pdfRow.locator('td').last());
    await capture(records, '交付记录-窄屏');
    await openPdf();
    await fit(pdf);
    await capture(pdf, '交付PDF预览-窄屏');
    // 封面「说明当前情况」中间三个复合字形曾能回读文字却没有可见笔画。
    const visibleGlyphs = await pdf.locator('canvas').evaluate(canvas => {
        const context = canvas.getContext('2d');
        const { width, height } = canvas;
        return Array.from('说明当前情况', (letter, index) => {
            const x = width * (0.067 + index * 0.049);
            const pixels = context.getImageData(x, height * 0.27, width * 0.044, height * 0.09).data;
            return pixels.some((value, i) => i % 4 === 0 && value > 150) ? letter : '';
        }).join('');
    });
    expect(visibleGlyphs).toBe('说明当前情况');
    await pdf.getByRole('button', { name: '下一页' }).click();
    await expect(pdf.getByRole('img', { name: 'PDF 第 2 页' })).toBeVisible();
    await capture(pdf, '交付PDF预览-图表');
    await page.keyboard.press('ArrowRight');
    await expect(pdf.getByRole('img', { name: 'PDF 第 3 页' })).toBeVisible();
    await expect(pdf.getByRole('button', { name: '下一页' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(pdf).toBeHidden();
    await expect(records).toBeVisible();
    await page.setViewportSize({ width: 1366, height: 860 });
    await theme(false);
    const download = page.waitForEvent('download');
    await records.getByRole('row').filter({ hasText: 'HTML' }).getByRole('button', { name: '下载' }).click();
    const file = await download;
    const context = await browser.newContext({ offline: true });
    try {
        const offline = await context.newPage();
        const path = test.info().outputPath('离线汇报.html');
        await file.saveAs(path);
        await offline.goto(require('node:url').pathToFileURL(path).href);
        await expect(offline.locator('nav output')).toHaveText('1 / 3');
        await expect(offline.getByRole('button', { name: '下一页' })).toHaveClass(/btn-primary/u);
        await offline.getByRole('button', { name: '下一页' }).click();
        await expect(offline.locator('nav output')).toHaveText('2 / 3');
        await offline.locator('summary').click();
        await offline.getByRole('searchbox').fill('春');
        await expect(offline.locator('tbody tr:visible')).toHaveCount(1);
        await expect(offline.locator('tbody tr:visible')).toContainText('-25');
    } finally { await context.close(); }
    await records.getByRole('button', { name: '预览网页' }).click();
    const frame = page.frameLocator('iframe.presentation-web-preview');
    await frame.getByRole('button', { name: '逐步展开' }).click();
    await expect(frame.locator('nav output')).toContainText('已展开 0 项');
    const web = page.getByRole('dialog', { name: '网页演示' });
    await capture(web, '网页演示');
    await page.setViewportSize({ width: 390, height: 844 });
    await fit(web);
    await web.getByRole('button', { name: '关闭' }).click();
    await expect(records).toBeVisible();
    await page.setViewportSize({ width: 1366, height: 860 });
    await expect(page.locator('#presentation-editor')).toBeHidden();
    expect(opened).toEqual([]);
    await records.getByRole('button', { name: '打开文稿' }).click();
    await expect(page.locator('#presentation-editor')).toBeVisible();
    await expect(page.locator('#presentation-title-input')).toHaveValue('创建目标验收');
    expect(opened.length).toBeGreaterThan(0);
    await page.locator('#presentation-export-dropdown summary').click();
    await expect(page.locator('#presentation-delivery-history')).toBeVisible();
    await capture(page.locator('#presentation-export-dropdown .presentation-dropdown-menu'), '导出菜单');
    await page.locator('#presentation-delivery-history').click();
    await expect(records.getByText('核验通过')).toHaveCount(3);
    await openPdf();
    await pdf.getByRole('button', { name: '关闭' }).click();
    const pdfDownload = page.waitForEvent('download');
    await pdfRow.getByRole('button', { name: '下载' }).click();
    expect((await pdfDownload).suggestedFilename()).toMatch(/\.pdf$/u);
    await records.getByRole('button', { name: '关闭' }).click();
    await page.locator('[data-presentation-panel="ai"]').click();
    await fit(page.locator('#presentation-native-candidate'));
    await capture(page.locator('#presentation-native-candidate'), '单页换版');
    await page.locator('#presentation-page-variant').selectOption('title-content');
    await button('单页换版').click();
    await capture(page.getByRole('dialog', { name: '单页版式对比' }), '版式对比');
    await button('采纳候选').click();
    await expect(button('撤销本页换版')).toBeVisible();
    await button('撤销本页换版').click();
    await expect(button('撤销本页换版')).toBeHidden();
    const endpoint = process.env.PIVOT_E2E_PPT_MASTER_SERVICE_URL;
    if (endpoint && process.env.PIVOT_E2E_ISOLATED === 'true') {
        test.setTimeout(300000);
        const headers = { 'x-csrf-token': csrf };
        const { config } = await (await page.request.get('/api/settings/ppt-master')).json();
        const enabled = await page.request.put('/api/settings/ppt-master', { headers, data: {
            revision: config.revision, enabled: true, endpoint, token: process.env.PIVOT_E2E_PPT_MASTER_SERVICE_TOKEN
        } });
        expect(enabled.ok(), await enabled.text()).toBeTruthy();
        const submitted = page.waitForResponse(item => item.url().endsWith('/page-candidate') && item.request().postDataJSON().action === 'start');
        await button('美化此页').click();
        const start = await submitted;
        expect(start.ok(), await start.text()).toBeTruthy();
        const { task } = await start.json();
        let current;
        await expect.poll(async () => {
            current = (await (await page.request.get('/api/apps/presentations/master/tasks/' + task.id)).json()).task;
            return current.status;
        }, { timeout: 200000, intervals: [1800, 2500] }).not.toBe('working');
        expect(current.status, JSON.stringify(current.error)).toBe('completed');
        expect(current.request.pageCount).toBe(1);
        expect(current.result.slideCount).toBe(1);
        await expect(button('保留原页').or(button('单独查看候选'))).toBeVisible({ timeout: 20000 });
        const saved = (await (await page.request.get('/api/apps/presentations/' + current.request.presentationId)).json()).presentation;
        expect(saved.content.slides).toHaveLength(3);
        expect(saved.version).toBe(3);
        await page.keyboard.press('Escape');
    }
    await page.locator('#presentation-back-to-library-btn').click();
    await button('智能制作 PPT').click();
    const recent = page.locator('#presentation-create-recent-plan');
    await expect(recent).toBeVisible();
    await recent.selectOption({ index: 1 });
    await expect(page.locator('#presentation-outline-evidence')).toBeVisible();
    await expect(mode).toHaveValue('native');
    await expect(page.locator('#presentation-outline-fallback-btn')).toBeHidden();
    await mode.selectOption('master');
    await expect(page.locator('#presentation-create-master-template')).toBeVisible();
    await expect(page.locator('#presentation-outline-master-model')).toBeVisible();
    await expect(page.locator('#presentation-delivery-formats')).toBeHidden();
    await expect(page.locator('#presentation-delivery-template')).toBeHidden();
    await capture(page.locator('#presentation-create-master-template-field'), '专用风格设置');
    await mode.selectOption('native');
    await expect(page.locator('#presentation-delivery-formats')).toBeVisible();
    await expect(page.locator('#presentation-outline-fallback-btn')).toBeHidden();
    await page.locator('#presentation-create-cancel-btn').click();
    await button('智能制作 PPT').click();
    await page.locator('#presentation-create-recover-outline-btn').click();
    await expect(mode).toBeVisible();
    await expect(mode).toHaveValue('native');
    await expect(page.locator('#presentation-delivery-formats input[value=pptx]')).toBeChecked();
    await expect(page.locator('#presentation-delivery-formats input[value=html]')).not.toBeChecked();
    await page.locator('#presentation-create-cancel-btn').click();
    await button('智能制作 PPT').click();
    const topic = page.locator('#presentation-create-topic');
    const material = page.locator('#presentation-create-material');
    const attachment = page.locator('#presentation-create-material-file');
    await topic.fill('暂存的新主题');
    await material.fill('尚未提交的材料');
    await attachment.setInputFiles({ name: '待核对.txt', mimeType: 'text/plain', buffer: Buffer.from('保留附件') });
    opened.length = 0;
    await button('查看最近交付').click();
    await expect(records.getByText('核验通过')).toHaveCount(3);
    await expect(records.getByText('创建目标验收', { exact: true })).toBeVisible();
    expect(await records.evaluate(box => window.getComputedStyle(box, '::backdrop').backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    await expect(page.locator('#presentation-editor')).toBeHidden();
    await expect(page.locator('#presentation-create-modal')).toBeVisible();
    await capture(records, '查看最近交付');
    await capture(page.locator('body'), '最近交付与新建窗口');
    await page.route('**/api/agents/renditions/*/download-token', route => route.fulfill({
        status: 404, json: { error: '渲染产物不存在或无权访问。' }
    }), { times: 1 });
    await pdfRow.getByRole('button', { name: '预览 PDF' }).click();
    await expect(pdf.getByRole('status')).toContainText('无权访问');
    await expect(pdf.locator('canvas')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(records).toBeVisible();
    await openPdf();
    await capture(pdf, '最近交付PDF预览');
    await pdf.getByRole('button', { name: '关闭' }).click();
    await expect(records).toBeVisible();
    const pptx = page.waitForEvent('download');
    await records.getByRole('row').filter({ hasText: 'PPTX' }).getByRole('button', { name: '下载' }).click();
    expect((await pptx).suggestedFilename()).toBe('创建目标验收.pptx');
    await records.getByRole('button', { name: '预览网页' }).click();
    await expect(frame.locator('nav output')).toHaveText('1 / 3');
    await page.getByRole('dialog', { name: '网页演示' }).getByRole('button', { name: '关闭' }).click();
    await expect(records).toBeVisible();
    await records.getByRole('button', { name: '关闭' }).click();
    await expect(topic).toHaveValue('暂存的新主题');
    await expect(material).toHaveValue('尚未提交的材料');
    await expect(attachment).toHaveValue(/待核对\.txt$/u);
    await button('查看最近交付').click();
    await records.getByRole('button', { name: '打开文稿' }).click();
    await expect(page.locator('#confirm-message')).toContainText('未提交的内容和附件');
    await page.locator('#modal-confirm-cancel').click();
    await expect(topic).toHaveValue('暂存的新主题');
    await expect(attachment).toHaveValue(/待核对\.txt$/u);
    await expect(page.locator('#presentation-editor')).toBeHidden();
    expect(opened).toEqual([]);
    await page.locator('#presentation-create-cancel-btn').click();
    await button('智能制作 PPT').click();
    await button('查看最近交付').click();
    await records.getByRole('button', { name: '打开文稿' }).click();
    await expect(page.locator('#presentation-editor')).toBeVisible();
    await expect(page.locator('#presentation-create-modal')).toBeHidden();
    await expect(page.locator('#presentation-title-input')).toHaveValue('创建目标验收');
});

test('普通账号默认直接制作可编辑汇报，不依赖专用风格目录', async ({ page, browser }) => {
    test.setTimeout(90000);
    expect((await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const username = 'delivery_' + Date.now(), password = 'Delivery-Check123!';
    expect((await page.request.post('/api/admin/users', { headers, data: { username, password, nickname: '汇报制作', role: 'user' } })).ok()).toBeTruthy();
    const name = '普通汇报-' + Date.now();
    expect((await page.request.post('/api/models', { headers, data: { name, scope: 'global', url: process.env.E2E_MODEL_URL, model_name: 'ppt-storyline-e2e-slow' } })).ok()).toBeTruthy();
    const model = (await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === name);
    const context = await browser.newContext();
    try {
        const user = await context.newPage();
        expect((await user.request.post('/api/auth/login', { data: { username, password } })).ok()).toBeTruthy();
        await user.route('**/presentations/master/outlines/templates', route => route.abort());
        await openPresentations(user);
        await user.locator('#presentation-create-ai-btn').click();
        await user.locator('#presentation-delivery-recent').click();
        const empty = user.getByRole('dialog', { name: '交付记录' });
        await expect(empty).toContainText('暂无交付记录');
        await user.keyboard.press('Escape');
        await expect(empty).toBeHidden();
        await expect(user.locator('#presentation-create-modal')).toBeVisible();
        await user.locator('#presentation-create-topic').fill('工作计划');
        await user.locator('#presentation-create-pages').fill('3');
        await user.locator('#presentation-create-model').selectOption(String(model.id));
        await user.locator('#presentation-create-submit-btn').click();
        await expect(user.locator('#presentation-outline-evidence')).toBeVisible({ timeout: 30000 });
        await expect(user.locator('#presentation-delivery-mode')).toHaveValue('native');
        await user.locator('#presentation-outline-confirm-btn').click();
        const records = user.getByRole('dialog', { name: '交付记录' });
        await expect(records.getByText('核验通过')).toBeVisible({ timeout: 30000 });
        await expect(records.locator('tbody tr')).toHaveCount(1);
        await expect(records.locator('tbody')).toContainText('PPTX');
        await expect(user.locator('#presentation-editor')).toBeHidden();
        await expect(records.getByRole('button', { name: '打开文稿' })).toBeVisible();
        await records.getByRole('button', { name: '关闭' }).click();
        await expect(user.locator('#presentation-editor')).toBeHidden();
        await expect(user.locator('#presentation-library')).toBeVisible();
        await expect(user.locator('#presentation-library-table-body')).toContainText('创建目标验收');
        await user.locator('#presentation-create-ai-btn').click();
        const jobs = '/api/apps/presentations/delivery/jobs';
        const { task } = await (await user.request.get(jobs + '/latest')).json();
        const { draftId, baseVersion, baseDigest } = task.result;
        task.result.files.push({ format: 'pdf', status: 'failed', stage: 'export' });
        await user.route('**' + jobs + '/latest', route => route.fulfill({ json: { task } }), { times: 1 });
        await user.locator('#presentation-delivery-recent').click();
        const retry = user.waitForRequest(request => request.method() === 'POST' && request.url().endsWith(jobs));
        await records.getByRole('button', { name: '仅重试 PDF' }).click();
        expect((await retry).postDataJSON()).toEqual({ draftId, baseVersion, baseDigest, formats: ['pdf'] });
        await expect(records.getByText('核验通过')).toHaveCount(2, { timeout: 30000 });
        await expect(user.locator('#presentation-editor')).toBeHidden();
        await expect(user.locator('#presentation-create-modal')).toBeVisible();
    } finally { await context.close(); }
});
