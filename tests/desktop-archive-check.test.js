'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPackage } = require('@electron/asar');
const { verifyDesktopArchive } = require('../scripts/desktop_archive_check');

test('桌面归档在签名前逐文件校验，拒绝等长改写和多余字节', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-archive-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const app = path.join(root, 'app');
    const archive = path.join(root, 'app.asar');
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, 'a.js'), '原文');
    fs.writeFileSync(path.join(app, 'b.js'), Buffer.alloc(1024 * 1024 + 1, 97));
    await createPackage(app, archive);
    assert.equal(verifyDesktopArchive(archive), 2);
    assert.throws(() => verifyDesktopArchive(archive, ['desktop/workspace-templates/App.csproj.txt']), /缺少必要文件.*App\.csproj/);
    const all = fs.readFileSync(archive);
    fs.appendFileSync(archive, 'x');
    assert.throws(() => verifyDesktopArchive(archive), /归档与清单不符/);
    all[all.length - 1] ^= 1;
    fs.writeFileSync(archive, all);
    assert.throws(() => verifyDesktopArchive(archive), /归档与清单不符/);
});

test('Windows 正式构建先验归档，签名后才启动主程序检查 SQLite，查询失败阻止生成安装器', async t => {
    const { createDesktopBuildStaging } = require('../scripts/desktop_build_staging');
    const sqlite = require('../scripts/desktop_sqlite_binding');
    const afterPack = require('../scripts/after-pack');
    const staging = createDesktopBuildStaging(path.resolve(__dirname, '..'), {
        windowsRelease: true, bundledConfig: { mode: 'remote' },
        environment: { PIVOT_WINDOWS_UPDATE_PUBLISHER: 'Pivot Test', PIVOT_WINDOWS_CERTIFICATE_SHA1: 'a'.repeat(40) }
    });
    t.after(() => staging.cleanup());
    const development = createDesktopBuildStaging(path.resolve(__dirname, '..'), {
        windowsTarget: true, windowsRelease: false, bundledConfig: { mode: 'remote' }, environment: {}
    });
    t.after(() => development.cleanup());
    const developmentConfig = JSON.parse(fs.readFileSync(development.builderConfigPath, 'utf8'));
    assert.equal(developmentConfig.afterSign, require.resolve('../scripts/after-windows-sign'));
    const config = JSON.parse(fs.readFileSync(staging.builderConfigPath, 'utf8'));
    assert.equal(config.afterSign, require.resolve('../scripts/after-windows-sign'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-signed-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const app = path.join(root, 'app');
    const resources = path.join(root, 'resources');
    const binary = path.join(resources, 'app.asar.unpacked', 'node_modules', 'better-sqlite3', 'build', 'Release');
    fs.mkdirSync(binary, { recursive: true });
    fs.writeFileSync(path.join(binary, 'better_sqlite3.node'), 'fixture');
    fs.mkdirSync(app);
    for (const name of ['desktop/blender-runner.py', 'desktop/local-blender.js', 'desktop/local-browser-sessions.js',
            'desktop/browser-session-actions.js', 'desktop/local-output.js', 'desktop/local-interactive-storage.js',
            'desktop/local-interactive-menu.js', 'desktop/application-menu.js', 'desktop/workspace-editor.js',
            'desktop/vscode/bridge.js', 'client/chat/desktop-menu.js', 'client/chat/personal-workbench-header.js',
            'server/services/file-magic.js', 'server/services/local-blender-tools.js', 'client/common/sandbox-model-policy.js',
            'desktop/blender-still.js', 'server/services/blender-still.js', 'server/services/agent-approval-grants.js',
            'server/services/local-interactive-tools.js', 'server/services/local-connector-catalog.js',
        'desktop/workspace-templates/App.csproj.txt', 'desktop/workspace-starters.js', 'client/chat/mcp-workbench-projects.js',
            'desktop/load-workspace.js', 'desktop/workspace-project-dashboard.js', 'desktop/workspace-review-notes.js', 'desktop/workspace-remote.js',
            'desktop/workspace-turn-history.js', 'desktop/workspace-operation-receipts.js',
            'server/services/workspace-auto-authorization.js', 'server/services/workspace-turn-policy.js',
            'client/chat/workspace-review-panel.js', 'client/chat/apps-workbench-code-workspace.js', 'client/chat/chat-workspace-status.js',
            'client/chat/chat-workspace-timeline.js', 'client/chat/chat-workspace-grants.js', 'client/chat/chat-workspace-turns.js']) {
        const target = path.join(app, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.resolve(__dirname, '..', name), target);
    }
    const archive = path.join(resources, 'app.asar');
    await createPackage(app, archive);
    const context = { appOutDir: root, arch: 1, electronPlatformName: 'win32', packager: { config, appInfo: { productFilename: 'Pivot' } } };
    const probe = t.mock.method(sqlite, 'verifyPackagedDesktopSqlite', () => { throw new Error('查询失败'); });
    await afterPack(context);
    await afterPack({ ...context, packager: { ...context.packager, config: developmentConfig } });
    assert.equal(probe.mock.callCount(), 0);
    const afterSign = require(config.afterSign);
    await assert.rejects(afterSign(context), /查询失败/);
    assert.deepEqual(probe.mock.calls[0].arguments, [context, 'win32', 'x64']);
    fs.appendFileSync(archive, 'x');
    await assert.rejects(afterPack(context), /归档与清单不符/);
});
