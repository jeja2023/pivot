'use strict';
/* global document, window */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('桌面与窄屏的检索评测表单可录入范围和负例并重置', async t => {
    const browser = await require('@playwright/test').chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const client = path.resolve(__dirname, '../client');
    const html = fs.readFileSync(path.join(client, 'chat/partials/settings/memories.html'), 'utf8');
    await page.setContent('<!doctype html><html lang="zh-CN"><body>' + html + '</body></html>');
    for (const css of ['common/styles/theme.css', 'chat/chat.shell.css', 'chat/chat.workspace.settings.css']) {
        await page.addStyleTag({ path: path.join(client, css) });
    }
    await page.evaluate(() => {
        const modal = document.getElementById('memory-evaluations-modal');
        document.body.appendChild(modal);
        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
        window.Pivot = { legacy: {}, exposeModule() {} };
    });
    await page.addScriptTag({ path: path.join(client,'chat/admin-settings-memory.js') });
    for (const width of [1440,390]) {
        await page.setViewportSize({ width, height: 850 });
        await page.evaluate(() => window.fillMemoryEvaluationForm({ id: 4, name: '空召回', query: '测试', scope: { sessionId: 'abc', projectId: 'def' }, expectsNoMemory: true }));
        assert.equal(await page.locator('#memory-evaluation-empty').isChecked(), true);
        for (const [field, expected] of [['session','abc'],['project','def']]) {
            const input = page.locator('#memory-evaluation-' + field);
            assert.equal(await input.inputValue(), expected);
            const box = await input.boundingBox();
            assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.width >= 70, JSON.stringify({ width, box }));
        }
        await page.evaluate(() => window.resetMemoryEvaluationForm());
        assert.equal(await page.locator('#memory-evaluation-empty').isChecked(), false);
    }
});

test('待复核筛选、切页和账号切换丢弃迟到的列表响应', async () => {
    const html = fs.readFileSync(path.resolve(__dirname, '../client/chat/partials/settings/memories.html'), 'utf8');
    assert.match(html, /value="review_required"/);
    const filter = { value: 'active' };
    const toggle = { checked: false };
    const requests = [];
    const sandbox = {
        window: { Pivot: { legacy: {}, exposeModule() {} } },
        document: { getElementById: id => ({ 'memory-status-filter': filter, 'long-term-memory-toggle': toggle })[id] || null },
        currentUser: { id: 1 }, pageState: {}, API_BASE: '/api', URLSearchParams,
        apiFetch: url => url.includes('/memories?') ? new Promise(resolve => requests.push({ resolve, url }))
            : Promise.resolve({ ok: true, json: async () => ({}) }),
        showToast(message) { assert.fail(message); }
    };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/admin-settings-memory.js'), 'utf8'), sandbox);
    const load = sandbox.window.Pivot.legacy.loadMemories;
    const finish = async (request, pending, enabled) => {
        request.resolve({ ok: true, json: async () => ({ total: 60, enabled, memories: [] }) });
        await pending;
    };
    const first = load(1);
    filter.value = 'review_required';
    const second = load(2);
    assert.match(requests[1].url, /status=review_required/);
    await finish(requests[1], second, true);
    await finish(requests[0], first, false);
    assert.equal(toggle.checked, true);
    const third = load(1);
    sandbox.currentUser = { id: 2 };
    await finish(requests[2], third, false);
    assert.equal(toggle.checked, true);
});
