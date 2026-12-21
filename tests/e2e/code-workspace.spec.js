'use strict';
/* global window */
const { test, expect } = require('@playwright/test');
const { _electron } = require('playwright');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execute, queryOne } = require('../../server/db/client');
const { ownerKey } = require('../../server/services/workspace-project-bindings');
const { runGit } = require('../../desktop/local-workspace-automation');

test('完整桌面端登记、项目会话、工作树差异、讨论、重载和撤权', async () => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true' || !/^pivot_e2e_/.test(process.env.PG_TEST_SCHEMA), '仅在隔离数据库中验收');
    test.skip(process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY, '当前 Linux 环境缺少 X/Wayland 显示服务');
    test.setTimeout(240000);
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-code-window-'));
    const repo = path.join(profile, 'repo');
    fs.mkdirSync(repo);
    const config = path.join(profile, 'config.json');
    const remoteUrl = process.env.PIVOT_E2E_BASE_URL + '/chat';
    expect(remoteUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/chat$/);
    fs.writeFileSync(config, JSON.stringify({ mode: 'remote', remoteUrl, lockServerConfig: true, autoUpdate: { enabled: false } }));
    const env = { ...process.env, PIVOT_DESKTOP_CONFIG: config };
    delete env.ELECTRON_RUN_AS_NODE;
    let desktop;
    try {
        desktop = await _electron.launch({ timeout: 90000, args: ['--user-data-dir=' + profile, path.resolve('tests/fixtures/workspace-electron.js'), profile], env });
        const page = await desktop.firstWindow({ timeout: 90000 });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.locator('#username, #retry').first().waitFor({ state: 'visible', timeout: 60000 });
        if (page.url().startsWith('file:')) {
            await page.locator('#retry').click();
            await page.waitForURL(remoteUrl, { timeout: 60000 });
        }
        await page.locator('#username').fill('admin');
        await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
        await page.locator('#auth-submit').click();
        await expect(page.locator('#app')).toBeVisible({ timeout: 30000 });
        const open = () => page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'code-workspace' }));
        await open();
        const view = page.locator('#code-workspace-view');
        await view.locator('summary').filter({ hasText: '新建工程' }).click();
        await view.locator('[data-code-template]').selectOption('node');
        await view.locator('[data-project-action="create"]').click();
        await expect(view.locator('[data-project-action="new"]')).toBeVisible({ timeout: 25000 });
        await view.locator('[data-project-action="new"]').click();
        await expect(page.locator('#chat-project-status')).toBeVisible({ timeout: 20000 });
        const id = await page.evaluate(() => window.Pivot.legacy.currentSessionId);
        const session = await queryOne('SELECT user_id, workspace_project_binding FROM sessions WHERE id = ?', [id]);
        const [deviceId, projectId] = session.workspace_project_binding.split(':');
        const run = randomUUID();
        const target = { deviceId, projectId };
        await execute(`INSERT INTO agent_runs(id,user_id,session_id,title,goal,status,metadata,workspace_project_binding,created_at,updated_at)
            VALUES(?,?,?,'订单回归','复核变化','completed',?::jsonb,?,NOW(),NOW())`,
        [run, session.user_id, id, JSON.stringify({ workspaceTarget: target }), session.workspace_project_binding]);
        const file = path.join(profile, 'local-authorizations.json');
        const store = JSON.parse(fs.readFileSync(file, 'utf8'));
        const owner = ownerKey({ id: session.user_id }, deviceId, { id: run }, {});
        const tree = path.join(repo, '.pivot-worktrees', 'test');
        const unrelated = path.join(repo, '.pivot-worktrees', 'other');
        await runGit(repo, ['worktree', 'add', '-b', 'codex/other', unrelated]);
        await runGit(repo, ['worktree', 'add', '-b', 'codex/test', tree]);
        fs.appendFileSync(path.join(tree, 'index.js'), '// 待复核\n');
        store.grants.local_workspace.managedWorktrees = { other: { owner: 'unrelated', name: 'other', branch: 'codex/other' }, test: { owner, branch: 'codex/test', name: 'test' } };
        fs.writeFileSync(file, JSON.stringify(store));
        await page.evaluate(() => window.Pivot.moduleApi('chat.workspaceStatus').refresh());
        await expect(page.locator('[data-chat-project-detail]')).toContainText('codex/test');
        await expect(page.locator('[data-chat-tree] option')).toHaveCount(1);
        const stale = await page.evaluate(async input => {
            try { await window.pivotDesktop.workspaceProjectAction(input); return false; } catch (_) { return true; }
        }, { projectId, activationId: store.grants.local_workspace.activationId, runId: run, action: 'diff', worktreeName: 'other', owner });
        expect(stale).toBe(true);
        await page.locator('[data-chat-project-action="diff"]').click({ timeout: 20000 });
        await expect(view.locator('[data-raw]')).toContainText('待复核', { timeout: 20000 });
        await view.locator('[data-review="layout"]').click();
        await view.locator('[data-side="new"]').last().click();
        await view.locator('[data-note]').fill('核对空值');
        await view.locator('[data-review="comment"]').click();
        await expect(view.locator('summary').filter({ hasText: '待处理' })).toBeVisible({ timeout: 20000 });
        await page.reload();
        await expect(page.locator('#app')).toBeVisible({ timeout: 30000 });
        await open();
        await view.locator('[data-cw="detail"]').filter({ hasText: '订单回归' }).click();
        await view.locator('[data-cw="diff"]').click();
        await expect(view.locator('.cw-review')).toContainText('核对空值', { timeout: 20000 });
        await page.evaluate(() => window.document.body.classList.add('dark-mode'));
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(view).toBeVisible();
        expect(await view.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        await page.setViewportSize({ width: 1280, height: 800 });
        await view.locator('[data-project-action="forget"]').click();
        await expect(view.locator('[data-project-action="new"]')).toHaveCount(0, { timeout: 20000 });
        expect(fs.existsSync(path.join(tree, 'index.js'))).toBeTruthy();
        await page.locator('#apps-back-btn').click();
        await page.locator('[data-app-toggle="code-workspace"]').click();
        try {
            await expect(page.locator('[data-app-id="code-workspace"]')).toBeDisabled();
            expect(await page.evaluate(async key => (await window.Pivot.api.fetch('/api/apps/code-workspace/projects/' + key + '/overview')).status, projectId)).toBe(403);
            await expect(page.locator('#chat-project-status')).toBeHidden();
        } finally {
            await page.evaluate(() => window.Pivot.api.fetch('/api/apps/code-workspace/availability', {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true })
            }));
        }
        expect(errors).toEqual([]);
    } finally {
        if (desktop) await desktop.close();
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
});
