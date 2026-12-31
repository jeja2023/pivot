/* global window */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium, expect } = require('@playwright/test');

test('服务与资源展示模型排队和推理，窄屏确认停止时只提交原编号，账号变化清理明细', { timeout: 45000 }, async t => {
    const root = path.join(__dirname, '../client');
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(4500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const template = fs.readFileSync(path.join(root, 'chat/partials/settings/monitor.html'), 'utf8');
    await page.setContent('<!doctype html><html lang="zh-CN"><style>.hidden{display:none!important}</style><main class="settings-workspace-view">' + template + '</main></html>');
    for (const file of ['common/styles/theme.css', 'chat/styles/stats-monitor/stats-monitor-common.css', 'chat/styles/stats-monitor/stats-system-monitor.css']) {
        await page.addStyleTag({ path: path.join(root, file) });
    }
    await page.addScriptTag({ path: path.join(root, 'chat/pivot-core.js') });
    await page.evaluate(() => {
        const doc = window.document;
        doc.getElementById('tab-content-monitor').classList.remove('hidden');
        window.API_BASE = '/api';
        window.Pivot.legacy.currentUser = { id: 1 };
        window.canManage = true;
        window.isSuperAdminUser = () => window.canManage;
        window.calls = [];
        window.toasts = [];
        window.showToast = message => window.toasts.push(message);
        window.Pivot.legacy.showConfirm = () => new Promise(resolve => { window.approve = resolve; });
        window.items = [
            { id: '1fb92671-2d06-458f-ba0c-dcbaf8162403', modelName: '推理模型 <b>内网</b>', userId: 8, username: '李明',
                purpose: 'PPT 精排', page: 7, taskId: 'tooltask_0123456789abcdef0123456789abcdef', stage: 'waiting', stream: false, queueMs: 6000, inferenceMs: 1820000, severity: 'critical' },
            { id: 'a59382e7-e62e-4e86-ac11-6356152a7b0b', modelName: '通用模型', userId: 9, username: '王宁',
                purpose: '智能体规划', stage: 'endpoint', queueClass: 'background', queueMs: 79000, inferenceMs: 0, severity: 'normal' }
        ];
        window.apiFetch = async (url, options) => {
            if (options.method === 'POST') {
                window.calls.push(url);
                window.items = window.items.filter(row => !url.includes(row.id));
                return { ok: true };
            }
            return { ok: true, json: async () => ({ total: window.items.length, page: 1, limit: 10, warnings: 1, queued: 1, rows: window.items, instance: 'abcdef12' }) };
        };
    });
    await page.addScriptTag({ path: path.join(root, 'chat/monitor-model-requests.js') });
    const refresh = () => page.evaluate(() => window.Pivot.moduleApi('settings.modelRequests').refresh());
    await refresh();
    const list = page.locator('#monitor-requests-list'), buttons = list.getByRole('button');
    await expect(list).toBeHidden();
    await page.locator('#monitor-requests-toggle').click();
    const description = page.locator('#monitor-requests-body .monitor-panel-description');
    await expect(description).toContainText('同时到期时先记录提示或告警');
    await expect(buttons).toHaveCount(2);
    await expect(list).toContainText('30 分 20 秒');
    await expect(list).toContainText('超长等待');
    await expect(list).toContainText('端点排队');
    await expect(list).toContainText('后台任务 · 排队不限时');
    await expect(list.locator('b')).toHaveCount(0);
    for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        assert.ok(await description.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    await buttons.first().click();
    await page.evaluate(() => window.approve(false));
    await expect(buttons.first()).toBeEnabled();
    assert.deepEqual(await page.evaluate(() => window.calls), []);
    await buttons.first().click();
    await page.evaluate(() => window.items.reverse());
    await refresh();
    await page.evaluate(() => window.approve(true));
    await expect(buttons).toHaveCount(1);
    assert.deepEqual(await page.evaluate(() => window.calls), ['/api/stats/model-requests/1fb92671-2d06-458f-ba0c-dcbaf8162403/stop']);
    await buttons.first().click();
    await page.evaluate(() => {
        window.Pivot.legacy.currentUser = { id: 2 };
        window.canManage = false;
        window.approve(true);
    });
    await refresh();
    await expect(list).toBeHidden();
    assert.equal(await list.textContent(), '');
    assert.equal(await page.evaluate(() => window.calls.length), 1);
    assert.deepEqual(errors, []);
});
