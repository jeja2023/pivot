'use strict';
/* global window */
const { test, expect } = require('@playwright/test');
const { PDFDocument } = require('pdf-lib');
const fs = require('node:fs/promises');

test('PDF 工具从页面合并文件，刷新后仍可下载完整结果', async ({ page }) => {
    test.setTimeout(90_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#app')).toBeVisible();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'pdf-tools' }));
    await expect(page.locator('#pdf-tools-form')).toBeVisible();
    const inputs = [];
    for (const name of ['phase2-first.pdf', 'phase2-second.pdf']) {
        const pdf = await PDFDocument.create(); pdf.addPage([300, 200]);
        inputs.push({ name, mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
    }
    await page.locator('#pdf-operation-select').selectOption('merge');
    await page.locator('#pdf-files-input').setInputFiles(inputs);
    const creation = page.waitForResponse(response => response.url().endsWith('/api/apps/pdf-tools/jobs') && response.request().method() === 'POST');
    await page.locator('#pdf-submit-btn').click();
    const response = await creation;
    expect(response.ok()).toBeTruthy();
    const jobId = (await response.json()).job.id;
    await expect.poll(async () => {
        const detail = await page.request.get(`/api/apps/pdf-tools/jobs/${jobId}`);
        return detail.ok() ? (await detail.json()).job.status : '';
    }, { timeout: 45_000 }).toBe('succeeded');
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openPersonalWorkbench());
    const home = page.locator('#personal-workbench-modal');
    const recent = home.locator(`[data-personal-job-app="pdf-tools"][data-personal-job-id="${jobId}"]`);
    await expect(recent).toContainText('已完成');
    await recent.click();
    await expect(page.locator('#pdf-detail-panel')).toBeVisible();
    // 首开直接进入编排，不能依赖用户先打开输出预览。
    await page.locator('[data-pdf-open-page-plan]').click();
    await expect(page.locator('#pdf-page-plan-list canvas')).toHaveCount(1);
    await page.locator('[data-pdf-close-page-plan]').click();
    await page.locator('[data-pdf-close-detail]').click();

    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openPersonalWorkbench());
    await page.setViewportSize({ width: 390, height: 844 });
    await home.locator('.personal-top-search[data-personal-action="open-search"]').click();
    const search = page.locator('#session-search-modal');
    await search.getByRole('tab', { name: '任务' }).click();
    await search.getByRole('searchbox').fill('phase2-first.pdf');
    const result = search.locator(`[data-global-search-job-app="pdf-tools"][data-global-search-task-id="${jobId}"]`);
    await expect(result).toContainText('PDF 工具 · 已完成');
    await result.click();
    await expect(page.locator('#pdf-detail-panel')).toBeVisible();
    await expect(search).toBeHidden();
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.reload();
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'pdf-tools' }));
    const button = page.locator(`[data-pdf-job-download="${jobId}"]`).first();
    await expect(button).toBeVisible();
    const download = page.waitForEvent('download');
    await button.click();
    const file = await download;
    expect((await PDFDocument.load(await fs.readFile(await file.path()))).getPageCount()).toBe(2);
});

test('PDF 处理可调整文件顺序，手机可翻页和返回，指定原件可编排为新版本', async ({ page }) => {
    test.setTimeout(120000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#app')).toBeVisible();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'pdf-tools' }));
    const inputs = [];
    for (const width of [240, 320]) {
        const pdf = await PDFDocument.create();
        pdf.addPage([width, 200]).drawText('first');
        if (width === 240) pdf.addPage([260, 200]).drawText('second');
        inputs.push({ name: 'sample-' + width + '.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
    }
    await page.locator('#pdf-operation-select').selectOption('merge');
    await page.locator('#pdf-files-input').setInputFiles(inputs);
    const files = page.locator('#pdf-input-order li');
    await files.nth(1).getByRole('button', { name: /前移/ }).press('Enter');
    await expect(files.first()).toContainText('320.pdf');
    await files.first().dragTo(files.last());
    await expect(files.first()).toContainText('240.pdf');
    await files.first().getByRole('button', { name: /后移/ }).click();
    const created = page.waitForResponse(r => r.url().endsWith('/api/apps/pdf-tools/jobs') && r.request().method() === 'POST');
    await page.locator('#pdf-submit-btn').click();
    const id = (await (await created).json()).job.id;
    const download = async jobId => {
        const endpoint = '/api/apps/pdf-tools/jobs/' + jobId;
        await expect.poll(async () => (await (await page.request.get(endpoint)).json()).job.status, { timeout: 45000 }).toBe('succeeded');
        const detail = await (await page.request.get(endpoint)).json();
        const response = await page.request.get('/api/apps/pdf-tools/outputs/' + detail.outputs[0].id + '/download');
        return PDFDocument.load(await response.body());
    };
    const merged = await download(id);
    expect(merged.getPages().map(p => p.getWidth())).toEqual([320, 240, 260]);
    await page.locator('[data-pdf-job-open="' + id + '"]').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-pdf-output-preview]').click();
    const canvas = page.locator('#pdf-output-preview-stage canvas');
    await expect(canvas).toHaveAttribute('aria-label', /第 1 页/);
    await page.locator('#pdf-output-preview-next').click();
    await expect(canvas).toHaveAttribute('aria-label', /第 2 页/);
    await page.locator('[data-pdf-close-output-preview]').click();
    await expect(page.locator('#pdf-output-preview-panel')).toBeHidden();
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.locator('#pdf-plan-source').selectOption({ index: 1 });
    await page.locator('[data-pdf-open-page-plan]').click();
    const cards = page.locator('article[data-pdf-plan-index]');
    await expect(cards.locator('canvas')).toHaveCount(2);
    await cards.first().dragTo(cards.last());
    await expect(cards.first()).toContainText('源页 2');
    await cards.first().locator('[data-pdf-plan-rotate]').click();
    await page.locator('[data-pdf-plan-blank]').click();
    const version = page.waitForResponse(r => r.url().endsWith('/jobs/' + id + '/reprocess'));
    await page.locator('[data-pdf-plan-apply]').click();
    await page.locator('#confirm-ok-btn').click();
    const next = (await (await version).json()).job;
    expect(next.parentJobId).toBe(id);
    const planned = await download(next.id);
    expect(planned.getPages().map(p => p.getWidth())).toEqual([260, 240, 240]);
    expect(planned.getPage(0).getRotation().angle).toBe(90);
});
