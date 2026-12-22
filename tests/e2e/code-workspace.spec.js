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
        await page.locator('#username, #retry').first().waitFor({ state: 'visible', timeout: 95000 });
        if (page.url().startsWith('file:')) {
            await page.locator('#retry').click();
            await page.waitForURL(remoteUrl, { timeout: 60000 });
        }
        await page.waitForLoadState('load');
        await page.locator('#username').fill('admin');
        await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
        const login = page.waitForResponse(response => response.url().endsWith('/api/auth/login') && response.request().method() === 'POST', { timeout: 60000 });
        await page.locator('#auth-submit').click();
        expect((await login).status()).toBe(200);
        await expect(page.locator('#app')).toBeVisible({ timeout: 30000 });
        const open = () => page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'code-workspace' }));
        await open();
        const view = page.locator('#code-workspace-view');
        await view.locator('[data-project-dialog-open]').click();
        await view.locator('[data-code-template]').selectOption('node');
        await view.locator('[data-project-action="create"]').click();
        await view.locator('[data-cw="open-sessions"]').click();
        await expect(view.locator('[data-project-action="new"]')).toBeVisible({ timeout: 25000 });
        await view.locator('[data-project-action="new"]').click();
        await expect(page.locator('#chat-project-status')).toBeVisible({ timeout: 20000 });
        const mode = page.locator('[data-workspace-mode]');
        await expect(mode).toBeVisible();
        await expect(mode).toHaveAttribute('data-mode', 'ask');
        await expect(mode).toHaveAccessibleName('开发模式');
        const requests = [];
        await page.route('**/api/apps/code-workspace/turns', async route => {
            requests.push(route.request().postDataJSON());
            await route.fulfill({ status: 409, json: { error: '模拟设备断开' } });
        });
        const composer = page.locator('#user-input');
        await composer.fill('为什么失败？先解释，不要修改。');
        await composer.press('Enter');
        await page.locator('#confirm-ok-btn').click();
        await expect.poll(() => requests.length).toBe(1);
        await expect(page.locator('#chat-task-draft-modal')).toBeHidden();
        await expect(composer).toHaveValue(requests[0].message);
        await expect(composer).toBeFocused();
        await page.locator('#send-btn').click();
        await expect.poll(() => requests.length).toBe(2);
        expect(requests[1]).toEqual(requests[0]);
        expect(requests[1].mode).toBe('ask');
        await composer.fill('');
        await mode.click();
        await page.locator('[data-workspace-mode-option="plan"]').click();
        await expect(mode).toHaveAttribute('data-mode', 'plan');
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(mode).toBeVisible();
        expect(await page.locator('#chat-workspace-composer').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
        const timeline = await page.evaluate(() => {
            const ui = window.Pivot.moduleApi('chat.workspaceTimeline');
            const state = { run: { terminal: true }, disclosures: new Set() };
            const failed = { id: 'a', operationId: 'op1', kind: 'workspace_progress', stage: 'test', operation: 'node_test', status: 'failed', detail: '退出码 1', durationMs: 20 };
            const pass = { ...failed, id: 'b', operationId: 'op2', commandAttempt: 2, status: 'completed', detail: '退出码 0' };
            const rows = [failed, failed, pass];
            const read = { ...pass, kind: 'workspace_progress', groupId: 'persistent-1', stage: 'read', operation: 'a.js' };
            const earlier = { ...read, id: 'prior', operationId: 'op0' };
            const newer = { ...read, id: 'later', operationId: 'op3' };
            const group = ui.groups([earlier, { kind: 'approval', type: 'approval.auto_reviewed' }, read, newer]);
            if (group.length !== 1 || group[0].id !== ui.groups([newer])[0].id) throw new Error('历史页改变了操作组标识。');
            return { count: ui.groups(rows).length, html: ui.timeline(rows, state, true) };
        });
        expect(timeline.count).toBe(2);
        expect(timeline.html).toContain('退出码 1');
        expect(timeline.html).toContain('退出码 0');
        expect(timeline.html).toContain('同一命令第 2 次');
        await mode.focus();
        await page.evaluate(() => {
            void window.Pivot.moduleApi('chat.workspaceTimeline').authorize({ worktreeName: 'demo' }, () => false);
        });
        const permissions = page.getByRole('dialog', { name: '限时授权' });
        await expect(permissions).toBeVisible();
        const paths = permissions.getByRole('textbox', { name: /可修改文件/ });
        await expect(paths).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(permissions.getByRole('checkbox', { name: /允许在所列路径新建文件/ })).toBeFocused();
        const accessible = await permissions.ariaSnapshot();
        for (const name of ['可修改文件', '断网测试', '每条测试启用独立 PostgreSQL', '有效时间', '取消', '在本机确认']) expect(accessible).toContain(name);
        await page.keyboard.press('Tab');
        await expect(permissions.getByRole('textbox', { name: /断网测试/ })).toBeFocused();
        expect(await permissions.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
        await page.keyboard.press('Escape');
        await expect(permissions).toHaveCount(0);
        await expect(mode).toBeFocused();
        await page.setViewportSize({ width: 1280, height: 800 });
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
        await expect(page.locator('[data-chat-tree] option')).toHaveCount(2);
        await expect(page.locator('[data-chat-tree]')).toHaveValue('test');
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
        await view.locator('[data-cw="enter-project"]').click();
        await view.locator('tr').filter({ hasText: '订单回归' }).locator('[data-cw="detail"]').click();
        await view.locator('[data-cw="diff"]').click();
        await expect(view.locator('.cw-review')).toContainText('核对空值', { timeout: 20000 });
        await page.evaluate(() => window.document.body.classList.add('dark-mode'));
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(view).toBeVisible();
        expect(await view.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        await page.setViewportSize({ width: 1280, height: 800 });
        await view.locator('[data-cw="back-projects"]').click();
        await view.locator('[data-cw="forget-project"]').click();
        await expect(view.locator('[data-project-action="new"]')).toHaveCount(0, { timeout: 20000 });
        expect(fs.existsSync(path.join(tree, 'index.js'))).toBeTruthy();
        await page.locator('#apps-back-btn').click();
        await page.locator('[data-workspace-authorizations]').click();
        const history = page.getByRole('dialog', { name: '管理限时授权' });
        await expect(history).toBeVisible();
        await history.getByRole('button', { name: '紧急停用全站限时授权' }).click();
        await history.getByRole('button', { name: '重新开放试用' }).click();
        await expect(history.getByRole('button', { name: '紧急停用全站限时授权' })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(history).toHaveCount(0);
        await expect(page.locator('[data-workspace-authorizations]')).toBeFocused();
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
