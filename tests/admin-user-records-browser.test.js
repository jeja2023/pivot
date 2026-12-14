'use strict';
/* global window */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');

test('用户记录保持单行，悬停或点击可操作全文并按筛选条件导出', async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    const root = path.join(__dirname, '../client');
    const markup = fs.readFileSync(path.join(root, 'chat/partials/pre-app-modals.html'), 'utf8');
    const input = '请核对以下内容\n    <em>保留原文</em>\n' + '连续中文'.repeat(100) + '输入结尾';
    const output = '第一段\n\n第二段\n' + 'abcdefgh'.repeat(300) + '输出结尾';
    await page.setContent('<!doctype html><html lang="zh-CN"><body><div id="toast-container"></div></body></html>');
    await page.evaluate(({ markup, input, output }) => {
        const modal = new window.DOMParser().parseFromString(markup, 'text/html').getElementById('user-records-modal');
        window.document.body.appendChild(modal);
        window.isSuperAdminUser = () => true;
        window.API_BASE = '/api';
        window.authHeaders = () => ({});
        const record = { user_content: input, assistant_content: output, session_title: '长文本会话', created_at: '2026-12-12 15:06:53' };
        const data = [...Array(14).fill(record), { user_content: '你好', assistant_content: '' }];
        Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: value => { window.copied = value; } } });
        window.apiFetch = async url => {
            if (url.includes('/messages/export')) {
                window.lastExport = url;
                return new window.Response('序号,时间');
            }
            if (url.includes('/sessions')) return window.Response.json({ data: [{ id: 's1', title: '会话一' }] });
            window.lastMessagesUrl = url;
            return window.Response.json({ data: url.includes('page=2') ? [record] : data, total: 16 });
        };
    }, { markup, input, output });
    for (const file of ['common/styles/theme.css', 'chat/chat.shell.css', 'chat/chat.workspace.settings.css']) {
        await page.addStyleTag({ path: path.join(root, file) });
    }
    for (const file of ['chat/pivot-core.js', 'common/vendor/purify.min.js', 'chat/safe-html.js', 'chat/ui.js',
        'chat/admin.js', 'chat/admin-settings-events.js', 'chat/admin-settings.js', 'chat/app/dialogs.js',
        'chat/users.js', 'chat/user-record-preview.js']) {
        await page.addScriptTag({ path: path.join(root, file) });
    }
    await page.evaluate(() => window.Pivot.legacy.openUserRecords({ id: 1, username: 'admin' }));
    const rows = page.locator('#user-records-body tr');
    const cells = rows.nth(4).locator('.user-record-text');
    const preview = page.locator('#user-record-preview');
    const text = page.locator('#user-record-preview-text');
    assert.equal(await rows.first().locator('td').count(), 8);
    assert.equal(await rows.nth(4).locator('td').first().textContent(), '5');
    for (const width of [1560, 390]) {
        await page.setViewportSize({ width, height: 844 });
        for (const [index, content] of [input, output].entries()) {
            const cell = cells.nth(index);
            assert.ok(await cell.evaluate(el => el.scrollWidth > el.clientWidth && el.scrollHeight <= el.clientHeight));
            if (width === 1560) await cell.hover();
            else await cell.click();
            await preview.waitFor();
            await page.mouse.move(5, 5);
            await text.hover();
            assert.equal(await text.textContent(), content);
            assert.equal((await rows.nth(4).boundingBox()).height, (await rows.last().boundingBox()).height);
            assert.ok(await text.evaluate(el => window.getComputedStyle(el).whiteSpace === 'pre-wrap'
                && el.scrollWidth <= el.clientWidth + 1 && window.getComputedStyle(el).userSelect === 'text'));
            await text.evaluate(el => { el.scrollTop = el.scrollHeight; });
            assert.ok(await text.evaluate(el => el.scrollTop + el.clientHeight >= el.scrollHeight - 1));
            await page.locator('#user-record-preview-copy').click();
            assert.equal(await page.evaluate(() => window.copied), content);
            const box = await preview.boundingBox();
            assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 844);
            await page.keyboard.press('Escape');
            assert.equal(await preview.isVisible(), false);
        }
        assert.ok(await page.locator('.user-records-panel, .user-records-toolbar, #pagination-userRecords')
            .evaluateAll(elements => elements.every(el => el.scrollWidth <= el.clientWidth + 1)));
    }
    await cells.first().press('Enter');
    await preview.waitFor();
    await page.evaluate(() => window.Pivot.legacy.loadUserRecordMessages(2));
    assert.equal(await preview.isVisible(), false);
    assert.equal(await text.textContent(), '');
    assert.equal(await rows.first().locator('td').first().textContent(), '16');
    await page.locator('#user-record-session-select').selectOption('s1');
    await page.locator('#user-record-include-deleted').uncheck();
    await page.waitForFunction(() => String(window.lastMessagesUrl || '').includes('includeDeleted=false')
        && String(window.lastMessagesUrl || '').includes('sessionId=s1')
        && window.document.querySelectorAll('#user-records-body tr').length === 15);
    assert.equal(await rows.first().locator('td').first().textContent(), '2');
    assert.equal(await rows.last().locator('td').first().textContent(), '16');
    const download = page.waitForEvent('download');
    await page.locator('#user-record-export-btn').click();
    assert.equal((await download).suggestedFilename(), 'user_records_1.csv');
    assert.equal(await page.evaluate(() => window.lastExport), '/api/admin/users/1/messages/export?includeDeleted=false&sessionId=s1');
    for (const [status, message] of [[200, '暂无输入输出记录'], [403, '记录加载失败，请刷新后重试']]) {
        await page.evaluate(async status => {
            window.apiFetch = async () => window.Response.json({ data: [] }, { status });
            await window.Pivot.legacy.loadUserRecordMessages(1);
        }, status);
        const cell = rows.locator('td');
        assert.equal(await cell.getAttribute('colspan'), '8');
        assert.equal(await cell.textContent(), message);
    }
});
