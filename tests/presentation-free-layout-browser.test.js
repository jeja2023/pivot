/* global window, document */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chromium, expect } = require('@playwright/test');

test('自由排版逐页预览与应用，失败、取消和迟到的候选保留当前页', async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.setContent(await fs.readFile('client/chat/partials/workspaces/apps.html', 'utf8'));
    await page.evaluate(() => {
        document.body.replaceChildren(...['open', 'results', 'dialog'].map(id => document.getElementById('presentation-free-layout-' + id)));
    });
    await page.addStyleTag({ content: '.hidden { display: none !important; }' });
    await page.addStyleTag({ path: 'client/chat/styles/workspaces/shared.css' });
    await page.addStyleTag({ path: 'client/chat/styles/workspaces/apps/presentations.css' });
    await page.evaluate(() => { window.Pivot = { exposeModule: (_name, api) => { window.freeLayoutModule = api; } }; });
    await page.addScriptTag({ path: 'client/chat/apps-workbench-presentation-free-layout.js' });
    await page.evaluate(() => {
        const slides = ['good', 'timeout', 'stale', 'approved'].map(id => ({ id, review: { status: id === 'approved' ? 'approved' : 'draft' },
            elements: [{ id: 'title', type: 'text', x: 60 }] }));
        const state = { openSequence: 1, active: { id: 'deck', version: 1, content: { aspectRatio: '16:9', slides } }, selectedSlideId: 'good' };
        const image = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4TBYAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
        const calls = []; let applied = 0, pending;
        const api = window.freeLayoutModule.create(state, {
            requestJson: async (_url, options) => {
                const { slide, model } = options.body;
                calls.push([slide.id, model]);
                if (slide.id === 'timeout') throw new Error('模型超时');
                const candidate = { ...slide, elements: [{ ...slide.elements[0], x: 100 }] };
                const result = { variants: [{ slide: candidate }], previews: { original: image, candidate: image } };
                if (slide.id !== 'stale') return result;
                return new Promise((resolve, reject) => {
                    pending = () => resolve(result);
                    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
                });
            },
            jsonOptions: body => ({ body }), switchPanel() {}, canEdit: () => true, flush: async () => true,
            recordHistory: () => { applied++; }, renderEditor: () => api.render(), toast() {}
        });
        api.bind(); api.render();
        window.fixture = { api, state, calls, applied: () => applied, complete: () => pending(), select: id => { state.selectedSlideId = id; api.render(); } };
    });
    const control = id => page.locator('#presentation-free-layout-' + id);
    await expect(control('open')).toBeHidden();
    await page.evaluate(() => { void window.fixture.api.start({ model: 'qwen-test', instruction: '突出核心图表' }); });
    await expect(control('preview')).toBeVisible();
    await control('preview').click();
    await expect(control('dialog')).toBeVisible();
    await expect(control('original')).toHaveAttribute('src', /data:image\/webp/);
    await expect(control('candidate')).toHaveAttribute('src', /data:image\/webp/);
    await page.setViewportSize({ width: 412, height: 780 });
    const previewBox = await control('dialog').boundingBox();
    assert.ok(previewBox.width <= 412);
    await control('apply').click();
    await expect(control('dialog')).toBeHidden();
    assert.equal(await page.evaluate(() => window.fixture.applied()), 1);
    await page.evaluate(() => window.fixture.select('timeout'));
    await expect(control('page-status')).toContainText('沿用原版式');
    await page.evaluate(() => {
        window.fixture.select('stale');
        window.fixture.state.active.content.slides[2].elements[0].x = 75;
        window.fixture.complete();
    });
    await expect(control('page-status')).toContainText('页面已有修改');
    await control('retry').click();
    await expect(control('stop')).toBeVisible();
    await control('stop').click();
    await expect(control('page-status')).toContainText('自由排版已停止');
    assert.deepEqual(await page.evaluate(() => window.fixture.state.active.content.slides.map(slide => slide.elements[0].x)), [100, 60, 75, 60]);
    assert.deepEqual(await page.evaluate(() => window.fixture.calls), [['good', 'qwen-test'], ['timeout', 'qwen-test'], ['stale', 'qwen-test'], ['stale', 'qwen-test']]);
});
