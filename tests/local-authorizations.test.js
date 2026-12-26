const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createLocalAuthorizationManager } = require('../desktop/local-authorizations');

test('本机报表目录授权可授予与撤销，已下线的 OCR 监控目录授权被拒绝', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-local-auth-'));
    const reportDirectory = path.join(root, 'reports');
    fs.mkdirSync(reportDirectory);
    const manager = createLocalAuthorizationManager({
        app: { getPath: () => root },
        dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [reportDirectory] }) },
        getMainWindow: () => null
    });
    try {
        const granted = await manager.grantLocalAuthorization('local_report_dir');
        assert.equal(granted.canceled, false);
        assert.equal(granted.status.grants.local_report_dir.authorized, true);
        assert.ok(granted.status.supportedTypes.includes('local_report_dir'));
        assert.equal(granted.status.supportedTypes.includes('local_ocr_watch_dir'), false);
        assert.equal(granted.status.grants.local_ocr_watch_dir, undefined);

        const status = manager.revokeLocalAuthorization('local_report_dir');
        assert.equal(status.grants.local_report_dir.authorized, false);

        await assert.rejects(() => manager.grantLocalAuthorization('local_ocr_watch_dir'), /不支持的本机授权类型/);
        await assert.rejects(() => manager.executeLocalMcpTool({ toolName: 'ocr.watch.read', input: { fileName: 'scan.png' } }), /不支持的本机 MCP 工具/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('桌面截图请求进入桌面控制处理器，而非旧版 MCP 工具拒绝分支', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-local-auth-desktop-'));
    const manager = createLocalAuthorizationManager({
        app: { getPath: () => root },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 1 }) },
        getMainWindow: () => null
    });
    try {
        await assert.rejects(
            () => manager.executeLocalMcpTool({ toolName: 'desktop.screenshot', input: {} }),
            error => ['LOCAL_DESKTOP_CONTROL_GRANT_REQUIRED', 'LOCAL_DESKTOP_CONTROL_UNAVAILABLE'].includes(error?.code)
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('本机桌面授权变更后，等待确认的旧操作不能通过授权复核', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-local-auth-revoke-'));
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const manager = createLocalAuthorizationManager({
        app: { getPath: () => root }, dialog: {}, getMainWindow: () => null,
        runLocalDesktopControlTask: async ({ assertAuthorization }) => { entered(); await wait; await assertAuthorization(); return {}; }
    });
    try {
        await manager.grantLocalAuthorization('local_desktop_control', { windowTitle: '测试窗口', processName: 'fixture.exe' });
        const task = manager.executeLocalMcpTool({ toolName: 'desktop.click', input: {} });
        await started; manager.revokeLocalAuthorization('local_desktop_control'); release();
        await assert.rejects(task, { code: 'LOCAL_DESKTOP_CONTROL_GRANT_CHANGED' });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
