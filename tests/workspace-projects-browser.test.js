'use strict';
/* global document, window, renderMcpLocalAuthorizationCenter */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright');

test('从授权中心进入代码工作区，在桌面和窄屏选择项目、保存配置和创建工程，只传登记标识', { timeout: 120000 }, async t => {
    const browser = await chromium.launch({ headless: true, timeout: 60000 });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const html = fs.readFileSync('client/chat/partials/workspaces/mcp.html', 'utf8');
    const start = html.indexOf('<div id="mcp-local-auth-modal"');
    await page.setContent('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
        html.slice(start, html.indexOf('\n</div>', start) + 7) + '<main><section id="code-workspace-view"></section></main>');
    for (const file of ['client/common/styles/theme.css', 'client/chat/chat.css', 'client/chat/chat.workspace.mcp.css', 'client/chat/chat.workspace.apps.css']) {
        await page.addStyleTag({ path: path.resolve(file) });
    }
    await page.addScriptTag({ path: path.join(path.dirname(require.resolve('dompurify')), 'purify.min.js') });
    for (const file of ['pivot-core', 'safe-html', 'mcp-workbench-projects', 'mcp-workbench-local-auth', 'apps-workbench-code-workspace', 'chat-task-state']) {
        await page.addScriptTag({ path: path.resolve('client/chat', file + '.js') });
    }
    await page.evaluate(() => {
        document.querySelector('#mcp-local-auth-modal').classList.remove('hidden');
        document.querySelector('#mcp-local-auth-modal').setAttribute('aria-hidden', 'false');
        window.mcpEscape = value => { const node = document.createElement('span'); node.textContent = String(value ?? ''); return node.innerHTML; };
        window.actions = [];
        window.API_BASE = '/api';
        window.apiFetch = async (url, options) => {
            window.lastRequest = { url, options };
            return { ok: true, json: async () => options.method ? { id: 'new' } : { data: [{ id: 'prior', title: '已有项目对话' }] } };
        };
        window.Pivot.exposeModule('chat.sessions', { selectSession: id => { window.selected = id; } });
        window.showToast = (text, type) => { if (type === 'error') window.lastError = text; };
        window.pivotDesktop = { getLocalAuthorizationStatus() { return { grants: { local_workspace: { projectId: 'a'.repeat(32) } } }; }, revokeLocalAuthorization() {},
            requestLocalAuthorization(type, options) { window.actions.push({ type, options }); return { canceled: true }; } };
        const projects = [{ id: 'a'.repeat(32), active: true, label: '订单', treeCount: 1, image: '', requiredTest: 'go_test',
            profile: { languages: ['Go', 'Rust'], buildTools: [], frameworks: [], suggestedTests: ['go_test'], supportedTests: ['go_test', 'cargo_test'],
                environment: '设备默认镜像', checks: { message: '请配置离线镜像' } } },
            { id: 'b'.repeat(32), label: '一个较长的仓库名称'.repeat(9), treeCount: 0 }];
        window.escapeAppsHtml = window.mcpEscape;
        window.Pivot.legacy.currentUser = { id: 1 };
        document.body.dataset.activeWorkspace = 'apps';
        window.Pivot.exposeModule('apps.availability', { isEnabled: () => true });
        window.Pivot.exposeModule('workspaces.apps', { setAppsTitle() {}, setStoredAppsActiveApp() {} });
        window.Pivot.exposeModule('workspaces.navigation', { openAppsWorkbench: () => window.Pivot.moduleApi('apps.codeWorkspace').show() });
        const status = { provider: 'desktop', available: true, supportedTypes: ['local_workspace'],
            workspaceRegistry: { projects, requiredTests: ['go_test', 'cargo_test', 'maven_test'] },
            grants: { local_workspace: { authorized: true, label: '订单', activationId: '1'.repeat(32), projectId: projects[0].id } } };
        window.pivotDesktop.getLocalAuthorizationStatus = async () => status;
        window.pivotDesktop.workspaceProjectAction = async input => ({ ...input, tasks: [], worktrees: [] });
        renderMcpLocalAuthorizationCenter(status);
    });
    await page.locator('[data-mcp-local-auth-tab="local_workspace"]').click();
    await page.locator('[data-workspace-manage]').click();
    await page.locator('[data-cw="open-settings"]').click();
    await page.locator('summary').filter({ hasText: '快速切换项目' }).click();
    const unmatched = page.locator('[data-code-test] option[value="maven_test"]');
    assert.ok(await unmatched.evaluate(option => option.disabled && option.matches(':disabled')), await unmatched.evaluate(option => option.outerHTML));
    assert.ok(await page.getByText('设备默认镜像 · 请配置离线镜像').isVisible());
    for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: 780 });
        const panel = page.locator('.mcp-code-projects');
        assert.ok(await panel.evaluate(node => node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1));
        assert.ok(await page.locator('#code-workspace-view').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
        assert.ok(await page.locator('[data-project-action="switch"]').isDisabled());
        await page.locator('[data-code-project]').selectOption('b'.repeat(32));
        await page.locator('[data-project-action="switch"]').click();
        await page.locator('[data-code-test]').selectOption('cargo_test');
        await page.locator('[data-project-action="configure"]').click();
        await page.locator('[data-project-manage-close]').first().click();
        await page.locator('[data-project-dialog-open]').click();
        await page.locator('[data-code-template]').selectOption('rust');
        await page.locator('[data-project-action="create"]').click();
        await page.locator('[data-cw="open-settings"]').click();
        await page.locator('[data-code-project]').selectOption('a'.repeat(32));
    }
    await page.locator('[data-project-manage-close]').first().click();
    await page.locator('[data-cw="open-sessions"]').click();
    await page.waitForFunction(() => window.lastError || document.querySelector('[data-project-history] button'));
    assert.equal(await page.evaluate(() => window.lastError), undefined);
    await page.getByRole('button', { name: '已有项目对话' }).click();
    assert.equal(await page.evaluate(() => window.selected), 'prior');
    assert.ok((await page.evaluate(() => window.lastRequest.url)).includes('workspaceProjectId=' + 'a'.repeat(32)));
    await page.locator('[data-project-sessions-dialog] [data-project-action="new"]').click();
    assert.equal(await page.evaluate(() => window.selected), 'new');
    assert.equal(await page.evaluate(() => JSON.parse(window.lastRequest.options.body).workspaceProjectId), 'a'.repeat(32));
    const actions = await page.evaluate(() => window.actions);
    assert.deepEqual(actions.map(item => item.options.action), ['switch', 'configure', 'create', 'switch', 'configure', 'create']);
    assert.equal(actions[0].options.projectId, 'b'.repeat(32));
    assert.equal(actions[1].options.projectId, 'a'.repeat(32));
    assert.equal(actions[1].options.requiredTest, 'cargo_test');
    assert.equal(actions[2].options.template, 'rust');
    assert.deepEqual(errors, []);
});
