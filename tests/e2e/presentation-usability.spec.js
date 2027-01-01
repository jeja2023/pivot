'use strict';
/* global window, document */
const { test, expect } = require('@playwright/test');
const sharp = require('sharp');
const Zip = require('jszip');
const fs = require('node:fs/promises');
const api = '/api/apps/presentations';

async function start(page, model = false) {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离环境');
    test.setTimeout(90000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD } });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(c => c.name === 'pivot_csrf_token').value };
    let modelId;
    if (model) {
        const name = '大纲交互回归' + Date.now();
        const created = await page.request.post('/api/models', { headers, data: { name, url: process.env.E2E_MODEL_URL,
            model_name: 'ppt-storyline-e2e-slow', context_window_tokens: 256000, max_tokens: 12000 } });
        expect(created.ok()).toBeTruthy();
        modelId = String((await (await page.request.get('/api/models?limit=100')).json()).data.find(item => item.name === name).id);
    }
    const create = async (title, aspectRatio) => {
        const response = await page.request.post(api, { headers, data: { title, aspectRatio, templateId: 'executive-clean' } });
        expect(response.ok()).toBeTruthy();
        return (await response.json()).presentation;
    };
    const docs = model ? [] : [await create('示例甲·区域经营分析汇报和后续工作计划', '16:9'), await create('示例乙·阶段评审', '4:3')];
    const one = id => page.locator('#presentation-' + id);
    const row = doc => one('library-table-body').locator('tr').filter({ has: page.locator('[data-presentation-id="' + doc.id + '"]') });
    const open = async doc => {
        await row(doc).getByRole('button', { name: '打开', exact: true }).click();
        await expect(one('title-input')).toHaveValue(doc.title);
    };
    const back = async () => {
        await one('back-to-library-btn').click();
        await expect(one('library')).toBeVisible();
    };
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.Pivot?.moduleApi('workspaces.navigation'));
    await expect(page.locator('#app')).toBeVisible({ timeout: 20000 });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    await expect(one('library')).toBeVisible();
    return { docs, one, row, open, back, errors, modelId };
}

test('易用性 · 取消清空材料，返回保留，大纲回车不提交，新建窗口支持焦点循环和退出确认', async ({ page }) => {
    const { one, modelId, errors } = await start(page, true);
    const modal = one('create-modal');
    const open = () => one('create-ai-btn').click();
    await open();
    await expect(one('create-topic')).toBeFocused();
    await one('create-submit-btn').focus();
    await page.keyboard.press('Tab');
    expect(await modal.evaluate(el => el.contains(document.activeElement))).toBeTruthy();
    await page.keyboard.press('Shift+Tab');
    await expect(one('create-submit-btn')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await expect(one('create-ai-btn')).toBeFocused();
    await open();
    await one('create-topic').fill('项目甲');
    await one('create-material').fill('这是甲项目的材料');
    await one('create-material-file').setInputFiles({ name: '甲.txt', mimeType: 'text/plain', buffer: Buffer.from('甲项目的原文') });
    await one('create-cancel-btn').click();
    await open();
    await expect(one('create-material')).toHaveValue('');
    await expect(one('create-topic')).toHaveValue('');
    expect(await one('create-material-file').evaluate(input => input.files.length)).toBe(0);
    await one('create-topic').fill('项目乙');
    await one('create-model').selectOption(modelId);
    await one('create-pages').fill('3');
    const jobs = [], uploads = [];
    page.on('request', request => {
        if (request.method() !== 'POST') return;
        if (request.url().endsWith('/ai/outline/jobs')) jobs.push(request.postDataJSON());
        if (request.url().endsWith('/materials/extract')) uploads.push(request.url());
    });
    await one('create-submit-btn').click();
    await expect(one('outline-evidence')).toBeVisible({ timeout: 30000 });
    const field = page.getByRole('textbox', { name: '第 1 页标题', exact: true });
    await field.fill('已核对的第一页');
    await field.press('Enter');
    await modal.locator('form').evaluate(form => form.requestSubmit());
    await expect(field).toHaveValue('已核对的第一页');
    await expect(one('create-submit-btn')).toBeHidden();
    expect(jobs).toHaveLength(1);
    expect(JSON.stringify(jobs)).not.toContain('项目甲');
    expect(uploads).toHaveLength(0);
    await one('create-back-to-form-btn').click();
    await one('create-submit-btn').click();
    await expect(page.locator('#confirm-title')).toHaveText('重新生成大纲');
    await page.locator('#modal-confirm-cancel').click();
    await one('create-return-review-btn').click();
    await expect(field).toHaveValue('已核对的第一页');
    expect(jobs).toHaveLength(1);
    await one('create-back-to-form-btn').click();
    await expect(one('create-topic')).toHaveValue('项目乙');
    await one('create-topic').press('Escape');
    await page.locator('#modal-confirm-cancel').click();
    await expect(one('create-topic')).toHaveValue('项目乙');
    await one('create-topic').press('Escape');
    await page.locator('#confirm-ok-btn').click();
    await expect(modal).toBeHidden();
    expect(errors).toEqual([]);
});

test('易用性 · 手机文稿库的操作、归档恢复及文稿之间的导出设置隔离', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { docs: [first, second], one, row, open, back, errors } = await start(page);
    const menu = one('export-dropdown').locator('summary');
    await expect(row(first).getByRole('button', { name: first.title })).toBeInViewport();
    await expect(row(first).getByRole('button', { name: '更多' })).toBeVisible();
    expect(await row(first).locator('.presentation-table-title-btn').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    await open(first);
    for (const width of [360, 390, 430]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(menu).toBeInViewport();
        await expect(one('create-version-btn')).toBeInViewport();
        expect(await one('editor').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    }
    await one('toggle-pages-btn').click();
    await expect(one('slide-list')).toBeVisible();
    await one('toggle-pages-btn').click();
    await expect(one('slide-list')).toBeHidden();
    const options = async () => {
        await menu.click();
        await one('export-options-btn').click();
    };
    async function checkPptx(aspectRatio, includeNotes) {
        const exporting = page.waitForRequest(request => request.url().endsWith('/export') && request.method() === 'POST');
        const downloading = page.waitForEvent('download', { timeout: 15000 });
        await menu.click();
        await one('export-pptx-btn').click();
        expect((await exporting).postDataJSON()).toMatchObject({ aspectRatio, includeNotes });
        const archive = await Zip.loadAsync(await fs.readFile(await (await downloading).path()));
        const xml = await archive.file('ppt/presentation.xml').async('string');
        const [, width, height] = /<p:sldSz[^>]*cx="(\d+)"[^>]*cy="(\d+)"/u.exec(xml);
        expect(Number(width) / Number(height)).toBeCloseTo(aspectRatio === '4:3' ? 4 / 3 : 16 / 9, 3);
        expect(await archive.file('ppt/slides/slide1.xml').async('string')).toContain('1 / 1');
        expect(xml).not.toContain('embeddedFontLst');
        expect(Object.keys(archive.files).some(key => key.startsWith('ppt/fonts/') && !archive.files[key].dir)).toBeFalsy();
        const noteXml = await archive.file('ppt/notesSlides/notesSlide1.xml')?.async('string') || '';
        expect(noteXml.includes('随稿演讲备注')).toBe(includeNotes);
    }
    async function addNotes() {
        await page.locator('[data-presentation-panel="notes"]').click();
        await one('speaker-notes').fill('随稿演讲备注');
        await one('speaker-notes').blur();
    }
    await addNotes();
    await options();
    await one('export-aspect-ratio').selectOption('16:9');
    await one('export-include-notes').uncheck();
    await one('export-options-save-btn').click();
    await checkPptx('16:9', false);
    await back();
    await open(second);
    await addNotes();
    await options();
    await expect(one('export-aspect-ratio')).toHaveValue('');
    await expect(one('export-aspect-ratio').locator('option:checked')).toContainText('4:3');
    await expect(one('export-include-notes')).toBeChecked();
    await one('export-options-cancel-btn').click();
    await checkPptx('4:3', true);
    await back();
    await row(first).getByRole('button', { name: '更多' }).click();
    await row(first).getByRole('button', { name: '归档' }).click();
    await page.locator('#confirm-ok-btn').click();
    await expect(row(first)).toHaveCount(0);
    await one('library-status').selectOption('archived');
    await row(first).getByRole('button', { name: '恢复' }).click();
    await expect(row(first)).toHaveCount(0);
    await one('library-status').selectOption('');
    await open(first);
    expect(errors).toEqual([]);
});

test('易用性 · 画布双击、快捷键、对象选择及表格图表的候选数据校验', async ({ page }) => {
    const { docs: [doc], one, open, errors } = await start(page);
    await open(doc);
    await expect(one('undo-btn')).toBeDisabled();
    await expect(one('redo-btn')).toBeDisabled();
    await one('stage').locator('[data-presentation-element-id="title"]').dblclick();
    const inlineEditor = one('stage').locator('.presentation-inline-text-editor');
    await expect(inlineEditor).toBeFocused();
    await inlineEditor.press('Escape');
    await expect(inlineEditor).toHaveCount(0);
    await one('add-slide-btn').click();
    const slides = one('slide-list').locator('[data-presentation-slide-id]');
    await expect(slides).toHaveCount(2);
    await page.keyboard.press('Control+z');
    await expect(slides).toHaveCount(1);
    await expect(slides.first()).toHaveClass(/is-active/u);
    await page.keyboard.press('Control+Shift+z');
    await expect(slides).toHaveCount(2);
    await slides.first().click();
    await one('object-select').selectOption('title');
    await expect(one('element-text')).toHaveValue(doc.title);
    // 再次单击已选中的文字会进入画布内编辑，这里改为单击未选中的副标题以验证选中并聚焦画布。
    await one('stage').locator('[data-presentation-element-id="subtitle"]').click();
    await expect(one('stage')).toBeFocused();
    await one('add-table-btn').click();
    const dialog = one('data-editor');
    const apply = () => dialog.getByRole('button', { name: '应用数据' }).click();
    await one('element-edit-data').click();
    const cell = dialog.getByRole('textbox', { name: '第 1 行第 2 列', exact: true });
    await cell.fill('保留的候选内容');
    await dialog.getByRole('button', { name: '高级 JSON' }).click();
    const json = one('element-data');
    const original = await json.inputValue();
    await json.fill('{"columns":["甲","乙"],"rows":[["错误数据"]]}');
    await apply();
    await expect(dialog.getByRole('alert')).toContainText('第 1 行需要 2 列');
    await expect(json).toHaveValue(/错误数据/u);
    await json.fill(original);
    await dialog.getByRole('button', { name: '返回表格' }).click();
    await expect(cell).toHaveValue('保留的候选内容');
    await apply();
    await expect(dialog).toBeHidden();
    await one('add-chart-btn').click();
    await one('element-edit-data').click();
    await cell.fill('非数字');
    await apply();
    await expect(dialog.getByRole('alert')).toContainText('第 1 行第 2 列');
    await cell.fill('42.5');
    await apply();
    await expect(dialog).toBeHidden();
    await expect(one('save-state')).toHaveText('已保存', { timeout: 15000 });
    const stored = (await (await page.request.get(api + '/' + doc.id)).json()).presentation.content.slides[0].elements;
    expect(stored.find(item => item.type === 'table').rows[0][1]).toBe('保留的候选内容');
    expect(stored.find(item => item.type === 'chart').data.rows[0][1]).toBe(42.5);
    expect(errors).toEqual([]);
});

test('易用性 · 上传中切页不会插错图片，批准页禁用写入，素材选择器按类型过滤', async ({ page }) => {
    const { docs: [doc], one, open, back, errors } = await start(page);
    await open(doc);
    await one('add-slide-btn').click();
    await expect(one('save-state')).toHaveText('已保存', { timeout: 15000 });
    const slides = one('slide-list').locator('[data-presentation-slide-id]');
    await slides.first().click();
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/api/apps/presentations/assets', async route => {
        if (route.request().method() === 'POST') await hold;
        await route.continue();
    });
    const img = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#1295be' } }).png().toBuffer();
    const started = page.waitForRequest(r => r.url().endsWith('/assets') && r.method() === 'POST');
    const response = page.waitForResponse(r => r.url().endsWith('/assets') && r.request().method() === 'POST');
    try {
        await one('image-input').setInputFiles({ name: '配图.png', mimeType: 'image/png', buffer: img });
        await started;
        await slides.nth(1).click();
    } finally { release(); }
    expect((await response).ok()).toBeTruthy();
    await expect(page.getByText('目标页面或图片已变化，未插入图片。可从素材库重新选择。')).toBeVisible();
    await expect(one('save-state')).toHaveText('已保存');
    await page.locator('[data-presentation-panel="assets"]').click();
    for (const [id, extension] of [['upload-font-btn', '.ttf'], ['insert-media-btn', '.mp4'], ['insert-attachment-btn', '.pdf']]) {
        const chooser = page.waitForEvent('filechooser');
        await one(id).click();
        const file = await chooser;
        expect(await file.element().getAttribute('accept')).toContain(extension);
        await file.setFiles([]);
    }
    await one('toggle-slide-review-btn').click();
    await expect(one('toggle-slide-review-btn')).toHaveText('解除批准');
    for (const id of ['layout-select', 'assets-upload-image-btn', 'upload-font-btn', 'insert-attachment-btn', 'insert-media-btn', 'undo-btn']) {
        await expect(one(id)).toBeDisabled();
    }
    await back();
    const stored = (await (await page.request.get(api + '/' + doc.id)).json()).presentation.content.slides;
    expect(stored.flatMap(slide => slide.elements.filter(e => e.type === 'image'))).toHaveLength(0);
    expect(stored[1].review.status).toBe('approved');
    expect(errors).toEqual([]);
});

test('易用性 · 取消的数据图表请求即使在重新打开后完成也不得插入', async ({ page }) => {
    const { docs: [doc], one, open, errors } = await start(page);
    await open(doc);
    const dataset = { id: 'test', name: '销售', columns: [{ key: 'region', name: '地区' }, { key: 'value', name: '收入', type: 'number' }] };
    await page.route('**/api/apps/data-analysis/datasets', route => route.fulfill({ json: { datasets: [dataset] } }));
    await page.route('**/api/apps/data-analysis/datasets/test', route => route.fulfill({ json: { dataset } }));
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/api/apps/presentations/data-chart', async route => {
        await hold;
        await route.fulfill({ json: { chart: { title: '旧图表', type: 'chart', chartType: 'bar', data: { columns: ['地区', '收入'], rows: [['东区', 20]] }, options: {} } } });
    });
    await one('import-data-chart-btn').click();
    const started = page.waitForRequest(r => r.url().endsWith('/data-chart'));
    const response = page.waitForResponse(r => r.url().endsWith('/data-chart'));
    try {
        await one('data-chart-submit-btn').click();
        await started;
        await one('data-chart-cancel-btn').click();
        await one('import-data-chart-btn').click();
        await expect(one('data-chart-submit-btn')).toBeEnabled();
    } finally { release(); }
    await (await response).finished();
    await expect(one('data-chart-modal')).toBeVisible();
    await one('data-chart-cancel-btn').click();
    await expect(one('stage').locator('.presentation-canvas-chart')).toHaveCount(0);
    await expect(one('undo-btn')).toBeDisabled();
    expect(errors).toEqual([]);
});
