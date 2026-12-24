/* global window */
'use strict';

const assert = require('node:assert/strict');
const { suggestion } = require('../../server/services/modeling-3d-assistant');

async function workbench(page, createModelProject) {
    page.setDefaultTimeout(8000);
    const turns = [], commits = [];
    const base = '**/api/apps/modeling-3d/';
    await page.evaluate(() => {
        window.Pivot.legacy.loadSelectableModels = async () => ({ models: [{ id: 101, name: '建模测试模型', supports_reasoning: 1 }] });
    });
    page.on('request', request => {
        if (request.url().endsWith('/patches')) commits.push(request.postDataJSON());
    });
    await page.route(base + 'assistant', async route => {
        const input = route.request().postDataJSON();
        turns.push(input);
        if (input.instruction === '调整颜色' && !turns.slice(0, -1).some(t => t.instruction === input.instruction)) {
            return route.fulfill({ status: 503, json: { error: '服务繁忙，请重试。' } });
        }
        if (input.instruction === '哪些对象被选中') return route.fulfill({ json: { answer: '收到选择。' } });
        const row = await (await page.request.get(new URL('/api/apps/modeling-3d/projects/' + input.projectId, page.url()).href)).json();
        const source = row.versions.at(-1).parameters;
        const changes = input.instruction === '缩小孔径' ? { cutters: [{ operation: 'subtract', diameter: 16 }] }
            : { color: [0.5, 0.5, 0.5], metallic: 0.85 };
        const operations = (input.selectedIds || [input.selectedId]).map(id => ({ op: 'update', id, changes }));
        const json = suggestion(source, input, { operations }, { answer: '请核对预览效果。' });
        await route.fulfill({ json });
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await createModelProject(page, '助手预览');
    const field = id => frame.locator('#' + id);
    const click = id => field(id).click();
    const ask = async text => { await field('instruction').fill(text); await click('submit-ai'); };
    const ready = () => field('apply-patch:enabled').waitFor();
    await field('save:enabled').waitFor({ timeout: 15000 });
    return { turns, commits, frame, field, click, ask, ready };
}

async function previewFlow(page, createModelProject) {
    const { turns, commits, field, click, ask, ready } = await workbench(page, createModelProject);
    await click('toggle-ai');
    await field('quick-prompts').getByText('金属材质').click();
    assert.match(await field('instruction').inputValue(), /金属/);
    assert.equal(turns.length, 0);
    await ask('缩小孔径');
    await ready();
    assert.equal(await field('diameter').inputValue(), '16');
    assert.equal(await field('save').isDisabled(), true);
    assert.equal(await field('save-project').isDisabled(), true);
    assert.equal(await field('undo').isDisabled(), true);
    assert.match(await field('patch-diff').textContent(), /⌀24.*⌀16/);
    await click('compare-patch');
    await field('compare-patch').filter({ hasText: '返回建议预览' }).waitFor();
    assert.equal(await field('diameter').inputValue(), '24');
    await click('refine-patch');
    await ready();
    assert.equal(await field('diameter').inputValue(), '16');
    await ask('调整颜色');
    await field('retry-ai').waitFor();
    assert.equal(await field('instruction').inputValue(), '调整颜色');
    assert.equal(await field('diameter').inputValue(), '16');
    await click('retry-ai');
    await field('apply-patch:enabled').filter({ hasText: '2 步' }).waitFor();
    assert.equal(turns.length, 3);
    assert.equal(turns[2].pendingPatch.operationCount, 1);
    assert.equal(turns[2].history.length, 2);
    assert.equal(await field('metallic').inputValue(), '0.85');
    assert.match(await field('patch-diff').textContent(), /金属度/);
    assert.equal(commits.length, 0);
    await click('apply-patch');
    await field('status').filter({ hasText: '已保存为第 2 版' }).waitFor();
    assert.equal(commits.length, 1);
    assert.equal(commits[0].operationCount, 2);
    assert.equal(await field('save').isEnabled(), true);
    await click('undo');
    await field('redo:enabled').waitFor();
    assert.equal(await field('diameter').inputValue(), '24');
    assert.equal(await field('metallic').inputValue(), '0');
    await click('redo');
    await field('undo:enabled').waitFor();
    assert.equal(await field('diameter').inputValue(), '16');
    await field('instruction').fill('哪些对象被选中');
    await click('save-and-ask');
    await field('conversation').filter({ hasText: '收到选择' }).waitFor();
    assert.equal(turns.at(-1).baseRevision, 3);
    assert.equal(turns.at(-1).pendingPatch, undefined);
}

async function multiSelection(page, createModelProject, width) {
    const { turns, commits, field, click, ask, ready } = await workbench(page, createModelProject);
    await click('toggle-inspector');
    await click('add-part');
    await field('part-select option').nth(1).waitFor({ state: 'attached' });
    await field('scene-panel summary').click();
    await field('tree-search').fill('长方体 2');
    assert.equal(await field('scene-tree .tree-row').count(), 1);
    await field('tree-search').fill('');
    await click('tree-select-all');
    await field('batch-edit').waitFor();
    await field('batch-axis-0').fill('5');
    await click('batch-move');
    await field('status').filter({ hasText: '已更新所选' }).waitFor();
    assert.equal(await field('location0').inputValue(), '5');
    await click('batch-group');
    await field('scene-tree .tree-toggle').waitFor();
    await field('scene-tree .tree-toggle').click();
    assert.equal(await field('scene-tree .tree-row').count(), 1);
    await field('scene-tree .tree-toggle').click();
    await field('scene-tree .tree-pick').nth(1).click();
    await field('scene-tree input').nth(2).check();
    await click('toggle-ai');
    await field('assistant-target').filter({ hasText: '已选 2 项' }).waitFor();
    await field('instruction').fill('一起改成银色');
    await click('save-and-ask');
    await ready();
    assert.equal(turns[0].selectedIds.length, 2);
    assert.ok(turns[0].selectedIds.every(id => !id.startsWith('draft_')));
    assert.equal(await field('patch-diff tbody tr').count(), 4);
    assert.equal(await field('metallic').inputValue(), '0.85');
    const canvas = await field('viewport').boundingBox(), bar = await field('assistant').boundingBox();
    assert.ok(width < 691 ? canvas.y + canvas.height <= bar.y + 1 : bar.x + bar.width <= canvas.x + 1);
    assert.ok(await field('assistant').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await click('discard-patch');
    await field('pending-patch').waitFor({ state: 'hidden' });
    assert.equal(await field('metallic').inputValue(), '0');
    assert.equal(commits.length, 0);
    await ask('哪些对象被选中');
    await field('conversation').filter({ hasText: '收到选择' }).waitFor();
    assert.deepEqual(turns[1].history, []);
    if (width < 691) await click('toggle-inspector');
    await click('batch-remove');
    await click('batch-cancel');
    assert.equal(await field('scene-tree .tree-row').count(), 3);
    await click('batch-remove');
    await click('batch-delete');
    await field('tree-count').filter({ hasText: '1 / 1' }).waitFor();
    await click('undo');
    await field('tree-count').filter({ hasText: '2 / 3' }).waitFor();
}

async function draftFlow(page) {
    const turns = [], writes = [];
    const { assist } = require('../../server/services/modeling-3d');
    await page.route('**/api/apps/modeling-3d/assistant', async route => {
        const input = route.request().postDataJSON();
        turns.push(input);
        const json = await assist({ id: 1 }, input, null, {
            model: async () => ({ id: 1 }),
            call: async () => {
                const operations = turns.length === 1 ? [{ op: 'add', node: { shape: 'cube', dimensions: [6, 4, 2] } }]
                    : [{ op: 'update', id: input.selectedId, changes: { dimensions: [6, 4, 3] } }];
                return { content: JSON.stringify({ answer: '请确认高度。', operations }) };
            }
        });
        await route.fulfill({ json });
    });
    page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith('/projects')) writes.push(request.postDataJSON());
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    await page.locator('#m3d-new-project').click();
    await page.locator('#m3d-create-shape').selectOption('ai');
    await page.locator('#m3d-create-prompt').fill('请帮我做一个底板？');
    await page.locator('#m3d-preview').click();
    const frame = page.frameLocator('#modeling-3d-view iframe');
    const field = id => frame.locator('#' + id);
    await field('apply-patch:enabled').waitFor({ timeout: 13000 });
    assert.match(await field('stats').textContent(), /6 × 2 × 4/);
    await field('instruction').fill('高度改成三');
    await field('instruction').press('Enter');
    await field('apply-patch:enabled').filter({ hasText: '确认创建（2 步）' }).waitFor({ timeout: 6000 });
    assert.match(await field('stats').textContent(), /6 × 3 × 4/);
    assert.equal(writes.length, 0);
    assert.equal(turns[1].create, true);
    assert.equal(turns[1].projectId, undefined);
    assert.ok(turns[1].selectedId.startsWith('preview_'));
    await field('apply-patch').click();
    await field('status').filter({ hasText: '已保存为第 1 版' }).waitFor({ timeout: 6000 });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].initialPatch.operationCount, 2);
    assert.equal(writes[0].parameters, undefined);
    await field('undo').click();
    await field('stats').filter({ hasText: '空白画布' }).waitFor();
}

module.exports = { previewFlow, multiSelection, draftFlow };
