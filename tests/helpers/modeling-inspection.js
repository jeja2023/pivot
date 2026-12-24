/* global window */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const sharp = require('sharp');
const { suggestion } = require('../../server/services/modeling-3d-assistant');

async function start(page, create) {
    page.setDefaultTimeout(14000);
    const errors = [], inspections = [], commits = [], submits = [];
    page.on('pageerror', error => errors.push(error.message));
    const base = '**/api/apps/modeling-3d/';
    await page.evaluate(() => {
        window.Pivot.legacy.loadSelectableModels = async () => ({ models: [{ id: 11, name: '测试视觉模型', supports_vision: 1 }] });
    });
    page.on('request', req => {
        if (req.url().endsWith('/patches')) commits.push(req.postDataJSON());
    });
    await page.route(base + 'capabilities', route => route.fulfill({ json: { renderQueue: true } }));
    await page.route(base + 'renders?*', route => route.fulfill({ json: { movie: true, exr: true, workers: 1, rows: submits.map(v =>
        ({ ...v.settings.still, ...v, frame: v.settings.frame, attempts: 0, status: 'queued' })) } }));
    await page.route(base + 'renders', route => {
        submits.push(route.request().postDataJSON());
        return route.fulfill({ json: { status: 'queued' } });
    });
    await page.route(base + 'review', async route => {
        const input = route.request().postDataJSON();
        inspections.push(input);
        const url = new URL('/api/apps/modeling-3d/projects/' + input.projectId, page.url());
        const row = await (await page.request.get(url.href)).json();
        const reply = { revision: row.revision, round: input.round,
            findings: [{ category: 'exposure', frame: 'first', severity: 'notice', detail: '留意亮部。' }],
            answer: input.round === 1 ? '建议减小曝光。' : '已对比原版，建议保留。' };
        const value = input.round === 1 ? suggestion(row.versions.at(-1).parameters, input,
            { operations: [{ op: 'setLight', exposure: 0.52 }] }, reply) : reply;
        await route.fulfill({ json: value });
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await create(page, '底板画质复核', 'cube');
    const f = id => frame.locator('#' + id);
    const click = id => f(id).click();
    await f('status').filter({ hasText: '已打开项目' }).waitFor();
    await click('toggle-inspector');
    const confirm = text => page.locator('#confirm-message').filter({ hasText: text }).waitFor({ timeout: 24000 });
    const accept = () => page.locator('#confirm-ok-btn').click();
    return { f, click, accept, confirm, errors, inspections, commits, submits };
}

async function reviewFlow(page, create) {
    const { f, click, accept, confirm, inspections, commits, errors } = await start(page, create);
    await click('inspection-panel > summary');
    await click('film-local');
    await f('inspection-stats').filter({ hasText: '亮度' }).waitFor();
    assert.ok(await f('inspection-view').isVisible());
    await click('inspection-back');
    assert.ok(await f('inspection-view').isHidden());
    await click('inspection-view-again');
    assert.equal(inspections.length, 0);
    assert.equal(await f('inspection-stills img').count(), 3);
    await f('inspection-rounds').selectOption('3');
    await f('inspection-goal').selectOption('product');
    await click('film-compare');
    await confirm('试拍帧');
    assert.match(await page.locator('#confirm-title').textContent(), /第 1 轮/);
    assert.equal(inspections.length, 0);
    await accept();
    await confirm('优化前画面');
    assert.equal(inspections.length, 1);
    assert.deepEqual(inspections[0].references, []);
    assert.equal(inspections[0].goal, 'product');
    await accept();
    await f('film-feedback').filter({ hasText: '已对比原版' }).waitFor();
    assert.equal(inspections.length, 2);
    assert.deepEqual(inspections[1].originalFrames, inspections[0].frames);
    assert.notDeepEqual(inspections[1].frames, inspections[0].frames);
    assert.equal(inspections[1].pendingPatch.operations[0].exposure, 0.52);
    assert.match(await f('inspection-findings').textContent(), /首帧.*曝光/);
    assert.equal(await f('inspection-stills img').count(), 6);
    await click('inspection-before');
    assert.match(await f('inspection-caption').textContent(), /原版/);
    await click('inspection-before');
    assert.match(await f('inspection-caption').textContent(), /方案 1/);
    await f('inspection-stills button').first().click();
    assert.equal(await f('tour-display img').count(), 2);
    await f('tour-display img').first().press('Enter');
    assert.equal(await f('tour-display img').last().getAttribute('aria-pressed'), 'true');
    await f('tour-display img').first().press('Enter');
    await page.keyboard.press('ArrowRight');
    assert.match(await f('tour-progress').textContent(), /中帧/);
    await page.keyboard.press('Escape');
    assert.equal(await f('tour-player').isHidden(), true);
    assert.ok(await f('inspection-report').evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    await f('inspection-result').selectOption('0');
    assert.equal(await f('inspection-use').isHidden(), true);
    await f('inspection-result').selectOption('1');
    await click('inspection-use');
    await f('apply-patch:enabled').waitFor();
    assert.match(await f('patch-diff').textContent(), /曝光.*0.52/);
    assert.equal(commits.length, 0);
    assert.ok(await f('delivery-start').isDisabled());
    await click('discard-patch');
    await f('inspection-report').waitFor();
    assert.equal(await f('inspection-stills img').count(), 6);
    await click('inspection-use');
    await f('apply-patch:enabled').waitFor();
    await click('apply-patch');
    await f('status').filter({ hasText: '已保存为第 2 版' }).waitFor();
    assert.equal(commits.length, 1);
    assert.ok(await f('inspection-report').isHidden());
    assert.deepEqual(errors, []);
}

async function deliveryFlow(page, create) {
    const { f, click, accept, confirm, errors, submits, inspections } = await start(page, create);
    await click('inspection-panel > summary');
    await click('film-compare');
    await confirm('试拍帧');
    await page.locator('#modal-confirm-cancel').click();
    await f('status').filter({ hasText: '取消画面比对' }).waitFor();
    assert.equal(inspections.length, 0);
    await f('inspection-positions button').nth(1).click();
    await click('inspection-back');
    await click('inspection-deliver');
    assert.equal(await f('delivery-position').inputValue(), 'middle');
    await f('delivery-size').selectOption('2160');
    await click('delivery-start');
    await confirm('3840 × 2160');
    const [download] = await Promise.all([page.waitForEvent('download'), accept()]);
    assert.equal(download.suggestedFilename(), 'Pivot-v1-frame-73.png');
    const png = sharp(await fs.readFile(await download.path()));
    const meta = await png.metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['png', 3840, 2160]);
    assert.ok((await png.stats()).channels.some(c => c.stdev > 5));
    await f('delivery-format').selectOption('exr');
    assert.equal(await f('delivery-start').isDisabled(), true);
    await click('tour-panel > summary');
    await click('tour-record');
    await f('viewport canvas').focus();
    await page.keyboard.press('ArrowRight');
    await click('tour-record');
    await f('tour-seconds').fill('2');
    await click('tour-keep');
    await f('status').filter({ hasText: '漫游路线已应用' }).waitFor();
    await click('save-project');
    await f('status').filter({ hasText: '已保存第 2 版' }).waitFor();
    await f('delivery-tier').selectOption('final');
    await click('delivery-start');
    await confirm('第 25 帧');
    assert.equal(submits.length, 0);
    await accept();
    await f('status').filter({ hasText: '已提交服务器渲染' }).waitFor();
    assert.equal(submits[0].settings.frame, 24);
    assert.equal(submits[0].settings.still.format, 'exr');
    assert.equal(submits[0].settings.still.samples, 128);
    assert.equal(submits[0].revision, 2);
    await f('job-detail').filter({ hasText: '第 25 帧' }).waitFor();
    assert.deepEqual(errors, []);
}

module.exports = { reviewFlow, deliveryFlow };
