'use strict';
/* global window */

const { test, expect } = require('@playwright/test');
const { chromium, _electron } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { queryOne, execute } = require('../../server/db/client');
const { captureToolApprovalBinding } = require('../../server/services/tool-approval-binding');
const { formatToolList } = require('../../server/services/agent-tool-catalog');
const { executeToolByName } = require('../../server/services/agent-tool-runtime');

test('完整桌面登录后用真实连接器打开单站点会话，在聊天拒绝填写并自动关闭', async () => {
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true' || !/^pivot_e2e_/.test(process.env.PG_TEST_SCHEMA), '仅在隔离数据库中验收');
    test.setTimeout(180000);
    const host = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))?.address;
    test.skip(!host || (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY), '需要本地网卡和交互桌面');
    const packaged = process.env.PIVOT_TEST_CLIENT;
    if (packaged) {
        expect(path.isAbsolute(packaged)).toBe(true);
        expect(fs.statSync(packaged).isFile()).toBe(true);
    }
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-code-window-'));
    const config = path.join(profile, 'config.json');
    const remoteUrl = process.env.PIVOT_E2E_BASE_URL + '/chat';
    expect(remoteUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/chat$/);
    fs.writeFileSync(config, JSON.stringify({ mode: 'remote', remoteUrl, lockServerConfig: true, autoUpdate: { enabled: false } }));
    const env = { ...process.env, PIVOT_DESKTOP_CONFIG: config };
    delete env.ELECTRON_RUN_AS_NODE;
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<label>备注<input id="remark"></label>');
    });
    let desktop;
    const stop = new AbortController();
    try {
        await new Promise(resolve => server.listen(0, host, resolve));
        const url = 'http://' + host + ':' + server.address().port;
        const args = ['--user-data-dir=' + profile];
        if (!packaged) args.push(path.resolve('tests/fixtures/workspace-electron.js'), profile);
        desktop = await _electron.launch({ timeout: 90000, ...(packaged ? { executablePath: packaged } : {}), args, env });
        const environment = await desktop.evaluate(({ app }) => ({ packaged: app.isPackaged, profile: app.getPath('userData') }));
        expect(environment.packaged).toBe(Boolean(packaged));
        expect(fs.realpathSync(environment.profile)).toBe(fs.realpathSync(profile));
        const page = await desktop.firstWindow({ timeout: 90000 });
        await page.locator('#username, #retry').first().waitFor({ state: 'visible', timeout: 60000 });
        if (page.url().startsWith('file:')) await page.locator('#retry').click();
        await page.waitForURL(remoteUrl, { timeout: 60000 });
        await page.locator('#username').fill('admin');
        await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
        await page.locator('#auth-submit').click();
        await expect(page.locator('#app')).toBeVisible({ timeout: 30000 });
        if (await page.evaluate(() => window.pivotDesktop.localToolsMenu === true)) {
            const menu = page.locator('#desktop-app-menu [data-desktop-menu="file"]');
            await menu.click();
            const popup = page.locator('.desktop-app-menu-popover');
            await expect(popup.getByText('浏览器会话与本机文件…')).toBeVisible();
            await expect(popup.getByText('外部编辑器…')).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(popup).toBeHidden();
            const commands = await desktop.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('external-editors')
                .submenu.items.map(item => item.label));
            expect(commands).toContain('接收 VS Code 定位');
            expect(commands).toContain('接收 Cursor 定位');
        }
        await desktop.evaluate(({ dialog }, executable) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [executable] });
            dialog.showMessageBox = async (_window, options) => ({ response: options.message.startsWith('仅允许本任务访问') ? 0 : 1 });
        }, chromium.executablePath());
        const { deviceId, browserId, sessionId } = await page.evaluate(async origin => {
            const bridge = window.pivotDesktop;
            const result = await bridge.requestLocalAuthorization('local_browser', { allowedOrigins: [origin] });
            const sync = await bridge.syncLocalMcpConnector();
            const response = await window.Pivot.api.fetch('/api/sessions', { method: 'POST',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '本机交互验收' }) });
            if (!response.ok) throw new Error('创建测试对话失败。');
            return { deviceId: sync.deviceId, browserId: result.status.grants.local_browser.browsers[0].id, sessionId: (await response.json()).id };
        }, url);
        const actor = await queryOne("SELECT id, role, unit FROM users WHERE username='admin'");
        const run = { id: randomUUID(), user_id: actor.id, tool_policy: 'all', approval_policy: 'safe_mcp_auto',
            status: 'executing', session_id: sessionId, goal: '填写备注', metadata: { chatBridge: { version: 1, sessionId, mcpEnabled: true },
                taskDraft: { source: 'chat_task_draft', browserOrigin: url } } };
        const tools = await formatToolList(actor, { toolPolicy: 'all' });
        const request = async (action, args) => {
            const name = 'mcp.0.browser.' + action;
            const tool = tools.find(item => item.name === name);
            expect(tool, name).toBeTruthy();
            const input = { deviceId, browserId, url, ...args };
            const binding = await captureToolApprovalBinding(run, tool, input, actor);
            return { tool: name, input, title: tool.title, binding, key: randomUUID(), hashVersion: 2,
                requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120000).toISOString(), inputHash: binding.inputHash };
        };
        // 用固定已审操作代替模型规划。网页填写必须由真实待审批界面拒绝，不能交给本机执行。
        const first = await request('start', {});
        run.metadata.approvalGrants = [first];
        await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata,created_at,updated_at) VALUES (?,?,?,'本机交互验收',?,'executing',?::jsonb,NOW(),NOW())",
            [run.id, actor.id, sessionId, run.goal, JSON.stringify(run.metadata)]);
        const output = await executeToolByName(first.tool, first.input, actor, tools, {
            run, signal: stop.signal, approvalKey: first.key, stepId: first.key, stepIndex: 1, autonomous: true, approvalGranted: true, allowApproval: true
        });
        const opened = output.structuredContent.sessionId;
        expect(opened).toMatch(/^[a-f0-9]{32}$/);
        const root = path.join(profile, 'interactive-temporary', 'browser_' + opened);
        expect(fs.existsSync(root)).toBe(true);
        const value = '合成的普通内容';
        run.metadata.pendingApproval = await request('fill', { sessionId: opened, target: { selector: '#remark' }, value });
        await execute("UPDATE agent_runs SET status='approval_required', metadata=?::jsonb WHERE id=?", [JSON.stringify(run.metadata), run.id]);
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), sessionId);
        const card = page.locator('#chat-task-approval-dock [data-task-run-id="' + run.id + '"]');
        await expect(card).toBeVisible({ timeout: 25000 });
        await expect(card).toContainText('#remark');
        await expect(card).not.toContainText(value);
        await expect(card.locator('[data-task-approval-remember]')).toHaveCount(0);
        await card.getByRole('button', { name: '拒绝当前操作并停止后续处理' }).click();
        await expect.poll(async () => (await queryOne('SELECT status FROM agent_runs WHERE id=?', [run.id])).status).toBe('cancelled');
        await expect.poll(() => fs.existsSync(root), { timeout: 60000 }).toBe(false);
        expect(await queryOne("SELECT id FROM agent_local_connector_tasks WHERE device_id=? AND tool_name='browser.fill'", [deviceId])).toBeFalsy();
        const revoked = await page.evaluate(() => window.pivotDesktop.revokeLocalAuthorization('local_browser'));
        expect(revoked.grants.local_browser.authorized).toBe(false);
    } finally {
        stop.abort();
        if (desktop) await desktop.close();
        server.closeAllConnections();
        server.close();
        await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
});
