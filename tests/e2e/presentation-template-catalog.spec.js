'use strict';
/* global window */
const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const Zip = require('jszip');
const sharp = require('sharp');

test('模板库可预览实际版式和制作风格，返回保留搜索，窄屏也能查看', async ({ page }, testInfo) => {
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    await page.getByRole('button', { name: '模板库', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '演示模板库' });
    const evidence = process.env.E2E_PPT_TEMPLATE_EVIDENCE_DIR || testInfo.outputPath('evidence');
    await fs.mkdir(evidence, { recursive: true });
    const search = dialog.getByRole('searchbox', { name: '搜索模板' });
    await search.fill('青屿研习');
    const preview = dialog.getByRole('button', { name: '预览 青屿研习' });
    const operationHead = dialog.getByRole('columnheader', { name: '操作' });
    await expect(operationHead).toHaveCSS('text-align', 'center');
    const operationCell = preview.locator('xpath=ancestor::td');
    expect(await operationCell.evaluate(cell => {
        const outer = cell.getBoundingClientRect(), inner = cell.firstElementChild.getBoundingClientRect();
        return Math.abs((outer.left + outer.right) / 2 - (inner.left + inner.right) / 2);
    })).toBeLessThan(2);
    await page.route('**/template-catalog/learning-studio/preview?*', route => route.fulfill({ status: 404, json: { error: '接口不存在' } }), { times: 1 });
    await preview.click();
    await expect(dialog.getByRole('status')).toContainText('当前服务未提供模板预览接口');
    await dialog.getByRole('button', { name: '重试预览' }).click();
    const slide = dialog.locator('.presentation-catalog-preview img');
    await expect(slide).toBeVisible();
    const cover = await slide.getAttribute('src');
    const layout = dialog.getByRole('combobox', { name: '预览版式' });
    await expect(layout).toHaveCSS('height', '34px');
    await expect(layout).toHaveCSS('width', '156px');
    await layout.selectOption({ index: 2 });
    await expect(slide).toBeVisible();
    await expect(slide).not.toHaveAttribute('src', cover);
    await expect(dialog.getByRole('button', { name: '按此模板创建' })).toBeVisible();
    await page.screenshot({ path: path.join(evidence, 'template-preview-desktop.png') });
    await page.keyboard.press('Escape');
    await expect(preview).toBeFocused();
    await expect(search).toHaveValue('青屿研习');

    await page.setViewportSize({ width: 390, height: 844 });
    await search.fill('石板智库');
    await dialog.getByRole('button', { name: '预览 石板智库' }).click();
    await expect(dialog.getByRole('combobox', { name: '预览版式' })).toBeVisible();
    await expect(slide).toBeVisible();
    expect(await slide.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
    await expect(dialog.getByRole('button', { name: '按此模板创建' })).toBeVisible();
    await page.screenshot({ path: path.join(evidence, 'template-preview-mobile.png') });
    await dialog.getByRole('button', { name: '返回列表' }).click();
    await expect(search).toHaveValue('石板智库');
    await expect(dialog.getByRole('button', { name: '预览 石板智库' })).toBeFocused();
});

test('统一模板入口保留历史版本，深色封面在画布、缩略图与导出中清晰且主题切换恢复背景', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } }); expect(login.ok()).toBeTruthy();
    const csrf = async () => ({ 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value });
    const choices = (await (await page.request.get('/api/apps/presentations/templates')).json()).templates;
    const { templates: catalog } = await (await page.request.get('/api/apps/presentations/template-catalog')).json();
    expect(catalog.filter(item => item.recommended)).toHaveLength(10);
    expect(catalog.filter(item => item.ownerType === 'engine')).toHaveLength(0);
    await page.goto('/chat', { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations' }));
    await expect(page.getByRole('button', { name: '智能制作', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '模板库', exact: true }).click();
    await page.locator('#presentation-catalog-tabs [data-catalog-group="organization"]').click();
    await expect(page.locator('#presentation-catalog-filter')).toHaveValue('organization');
    await expect(page.locator('#presentation-catalog-import')).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: '导入单位模板', exact: true })).toBeVisible();
    await page.locator('#presentation-catalog-tabs [data-catalog-group="all"]').click();
    await expect(page.locator('#presentation-catalog-body')).toContainText('曜石决策');
    await expect(page.locator('#presentation-catalog-body')).not.toContainText('森林绿简报');
    // 点击模板弹窗外部遮罩层与按 Esc 键均不能关闭，必须点击关闭按钮。
    await page.locator('#presentation-catalog-modal').click({ position: { x: 8, y: 8 } });
    await expect(page.locator('#presentation-catalog-modal')).toBeVisible();
    await page.getByRole('dialog', { name: '演示模板库' }).getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.locator('#presentation-catalog-modal')).toBeHidden();
    const evidence = process.env.E2E_PPT_TEMPLATE_EVIDENCE_DIR || testInfo.outputPath('evidence'); await fs.mkdir(evidence, { recursive: true });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    let darkDocument;
    for (const template of choices.filter(item => item.ownerType === 'system')) {
        const response = await page.request.post('/api/apps/presentations', { headers: await csrf(), data: { title: '清晰度验收-' + template.id, templateId: template.id, templateVersion: template.version } }); expect(response.ok(), await response.text()).toBeTruthy();
        const document = (await response.json()).presentation;
        await page.evaluate(id => window.Pivot.moduleApi('apps.presentations').openPresentation(id), document.id);
        const background = document.content.slides[0].background.fill;
        const headingId = (document.content.slides[0].elements.find(item => item.visible !== false && item.type === 'text' && item.style.fontSize >= 24 && !String(item.id || '').startsWith('pivotTemplate_'))
            || document.content.slides[0].elements.find(item => item.visible !== false && item.type === 'text' && item.style.fontSize >= 24)).id;
        const colors = await page.locator('#presentation-stage').evaluate((stage, id) => {
            const title = [...stage.querySelectorAll('.presentation-canvas-text')].find(item => item.dataset.presentationElementId === id);
            return { background: window.getComputedStyle(stage).backgroundColor, color: window.getComputedStyle(title).color, border: [...stage.querySelectorAll('.presentation-canvas-shape')].map(shape => window.getComputedStyle(shape).borderTopWidth), hasImage: window.getComputedStyle(stage).backgroundImage };
        }, headingId);
        const rgb = value => '#' + value.match(/\d+/g).slice(0, 3).map(number => Number(number).toString(16).padStart(2, '0')).join('').toUpperCase();
        expect(rgb(colors.background)).toBe(background.toUpperCase()); expect(colors.border.every(value => value === '0px')).toBeTruthy();
        const readable = await page.evaluate(({ foreground, background }) => window.Pivot.moduleApi('apps.presentations.colors').contrast(foreground, background), { foreground: rgb(colors.color), background }); expect(readable).toBeGreaterThanOrEqual(3);
        const thumbColor = await page.locator('.presentation-slide-thumb.is-active strong').evaluate(element => window.getComputedStyle(element).color); expect(rgb(thumbColor)).toBe(rgb(colors.color));
        await page.locator('#presentation-stage').screenshot({ path: path.join(evidence, template.id + '-cover.png') });
        if (template.id === 'executive-clean') darkDocument = document;
    }
    const oldResponse = await page.request.post('/api/apps/presentations', { headers: await csrf(), data: { title: '历史模板升级验收', templateId: 'learning-studio', templateVersion: 2 } }); expect(oldResponse.ok()).toBeTruthy();
    const oldDocument = (await oldResponse.json()).presentation;
    await page.evaluate(id => window.Pivot.moduleApi('apps.presentations').openPresentation(id), oldDocument.id);
    await page.evaluate(() => window.Pivot.moduleApi('apps.presentations.catalog').open('starter'));
    await page.locator('#presentation-catalog-body tr').filter({ hasText: '青屿研习' }).getByRole('button', { name: '应用到当前文稿', exact: true }).click();
    await expect(page.locator('#confirm-title')).toHaveText('应用主题模板'); await page.locator('#confirm-ok-btn').click();
    await expect(page.locator('#confirm-title')).toHaveText('重新套用布局');
    const upgradeResponse = page.waitForResponse(response => response.url().endsWith('/' + oldDocument.id + '/content') && response.request().method() === 'PUT');
    await page.locator('#modal-confirm-cancel').click(); const upgrade = await upgradeResponse; expect(upgrade.ok()).toBeTruthy();
    expect((await upgrade.json()).presentation.content.template.version).toBe(choices.find(item => item.id === 'learning-studio').version);
    await page.evaluate(id => window.Pivot.moduleApi('apps.presentations').openPresentation(id), darkDocument.id);
    const exported = await page.request.post(`/api/apps/presentations/${darkDocument.id}/export`, { headers: await csrf(), data: { format: 'pptx' } });
    expect(exported.ok()).toBeTruthy(); const exportResult = await exported.json();
    const rendition = exportResult.rendition;
    const tokenResponse = await page.request.post('/api/agents/renditions/' + rendition.id + '/download-token', { headers: await csrf() }); expect(tokenResponse.ok()).toBeTruthy();
    const token = (await tokenResponse.json()).token, download = await page.request.get('/api/agents/renditions/' + rendition.id + '/download?token=' + encodeURIComponent(token)); expect(download.ok()).toBeTruthy();
    const pptx = await download.body(); await fs.writeFile(path.join(evidence, 'readable-cover.pptx'), pptx);
    const zip = await Zip.loadAsync(pptx), source = await zip.file('ppt/slides/slide1.xml').async('string');
    const expectedFill = darkDocument.content.slides[0].background.fill.replace('#', '').toUpperCase();
    // 带纹样的背景会预合成为不透明 PNG（blipFill），此时按背景图平均色核对深色底色。
    const backgroundBlock = source.match(/<p:bgPr\b[^>]*>[\s\S]*?<\/p:bgPr>/)?.[0] || '';
    const backgroundEmbed = backgroundBlock.match(/<a:blip[^>]*r:embed="([^"]+)"/)?.[1];
    if (backgroundEmbed) {
        const relations = await zip.file('ppt/slides/_rels/slide1.xml.rels').async('string');
        const relation = relations.match(/<Relationship\b[^>]*>/g)?.find(tag => tag.includes(`Id="${backgroundEmbed}"`));
        const target = relation?.match(/\bTarget="([^"]+)"/)?.[1];
        expect(target).toBeTruthy();
        const mediaPath = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join('ppt/slides', target));
        const stats = await sharp(await zip.file(mediaPath).async('nodebuffer')).stats();
        const expected = [0, 2, 4].map(offset => Number.parseInt(expectedFill.slice(offset, offset + 2), 16));
        stats.channels.slice(0, 3).forEach((channel, index) => expect(Math.abs(channel.mean - expected[index])).toBeLessThan(6));
    } else {
        expect(source.toUpperCase()).toContain(expectedFill);
    }
    await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')));
    await page.evaluate(id => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations', presentationId: id }), darkDocument.id);
    const restored = (await (await page.request.get('/api/apps/presentations/' + darkDocument.id)).json()).presentation;
    expect(restored.content.template.version).toBe(darkDocument.content.template.version); expect(restored.content.slides[0].background.fill).toBe(darkDocument.content.slides[0].background.fill);
    await expect(page.locator('#presentation-stage')).toBeVisible({ timeout: 15000 });
    await page.locator('#presentation-stage').screenshot({ path: path.join(evidence, 'restored-cover.png') });
    const image = await sharp(path.join(evidence, 'restored-cover.png')).stats(); expect(image.channels[0].mean).toBeLessThan(180);
    expect(errors).toEqual([]);
});
