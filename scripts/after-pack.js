const fs = require('fs');
const path = require('path');
const { readTypedEnv } = require('../server/config/env-registry');

const DEFAULT_ELECTRON_LOCALES = new Set(['en-US', 'zh-CN']);

function targetPrebuildNames(platform, arch) {
    if (platform === 'linux') return new Set([`linux-${arch}.node`, `linuxmusl-${arch}.node`]);
    if (platform === 'win32') return new Set([`win32-${arch}.node`]);
    if (platform === 'darwin') return new Set([`darwin-${arch}.node`]);
    throw new Error(`不支持裁剪 better-sqlite3 原生包的平台：${platform}`);
}

function normalizeArch(value) {
    if (typeof value === 'string' && value) return value;
    return ({ 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' })[Number(value)] || '';
}

function assertInside(parent, target) {
    const relative = path.relative(parent, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`拒绝处理包输出目录之外的路径：${target}`);
}

function configuredElectronLocales(value = process.env.PIVOT_ELECTRON_LOCALES) {
    const locales = String(value || readTypedEnv('PIVOT_ELECTRON_LOCALES').join(','))
        .split(',')
        .map(item => item.trim())
        .filter(item => /^[A-Za-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(item));
    const selected = new Set(locales.length ? locales : DEFAULT_ELECTRON_LOCALES);
    // Electron 必须保留 en-US 以防本地化包缺失时无法启动；中文是产品默认语言。
    selected.add('en-US');
    selected.add('zh-CN');
    return selected;
}

function pruneElectronLocales(appOutDir, locales = configuredElectronLocales()) {
    const root = path.resolve(appOutDir);
    const localesDir = path.join(root, 'locales');
    assertInside(root, localesDir);
    if (!fs.existsSync(localesDir)) return [];
    const removed = [];
    for (const entry of fs.readdirSync(localesDir)) {
        if (!entry.endsWith('.pak') || locales.has(entry.slice(0, -4))) continue;
        const target = path.join(localesDir, entry);
        assertInside(localesDir, target);
        fs.rmSync(target, { force: true });
        removed.push(entry);
    }
    return removed.sort();
}

async function afterPack(context) {
    const appOutDir = path.resolve(context.appOutDir);
    const platform = context.electronPlatformName || context.packager?.platform?.nodeName;
    const arch = normalizeArch(context.arch);
    const packageRoot = path.join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules', 'better-sqlite3');
    assertInside(appOutDir, packageRoot);
    if (process.env.PIVOT_DESKTOP_SQLITE_MANIFEST) {
        const { readDesktopSqliteBinding } = require('./desktop_sqlite_binding');
        const binding = readDesktopSqliteBinding(process.env.PIVOT_DESKTOP_SQLITE_MANIFEST, platform, arch);
        const version = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version;
        if (version !== binding.packageVersion) throw new Error('SQLite 构建版本与实际打包依赖不符。');
        const destination = path.join(packageRoot, 'build', 'Release', 'better_sqlite3.node');
        assertInside(packageRoot, destination);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(binding.binding, destination);
        console.log(`[afterPack] 已安装实际 Electron ${binding.electronVersion} / ABI ${binding.abi} 查询验证的 SQLite 绑定。`);
    }
    const prebuilds = path.join(packageRoot, 'prebuilds');
    const wanted = targetPrebuildNames(platform, arch);
    let retainedPrebuild = false;
    if (fs.existsSync(prebuilds)) {
        const present = fs.readdirSync(prebuilds).filter(name => name.endsWith('.node'));
        for (const name of wanted) {
            if (!present.includes(name)) throw new Error(`缺少目标平台 better-sqlite3 原生模块：${name}`);
        }
        for (const name of present) {
            if (!wanted.has(name)) fs.rmSync(path.join(prebuilds, name), { force: true });
        }
        retainedPrebuild = true;
    } else {
        const releaseBinary = path.join(packageRoot, 'build', 'Release', 'better_sqlite3.node');
        const debugBinary = path.join(packageRoot, 'build', 'Debug', 'better_sqlite3.node');
        if (!fs.existsSync(releaseBinary) && !fs.existsSync(debugBinary)) {
            throw new Error(`缺少 better-sqlite3 原生模块：未找到 ${prebuilds} 或 ${releaseBinary}`);
        }
    }
    for (const name of ['deps', 'src', 'binding.gyp']) {
        const target = path.join(packageRoot, name);
        assertInside(packageRoot, target);
        fs.rmSync(target, { recursive: true, force: true });
    }
    const removedLocales = pruneElectronLocales(appOutDir);
    const binaryInfo = retainedPrebuild ? `保留 ${[...wanted].join(', ')}` : '保留 build/Release 原生二进制';
    console.log(`[afterPack] 已裁剪 better-sqlite3：${platform}/${arch}，${binaryInfo}；Electron 语言包保留 ${[...configuredElectronLocales()].sort().join(', ')}，移除 ${removedLocales.length} 个。`);
    if (context.packager?.appInfo) {
        const count = require('./desktop_archive_check').verifyDesktopArchive(path.join(appOutDir, 'resources', 'app.asar'), [
            'desktop/blender-runner.py', 'desktop/local-blender.js', 'desktop/local-browser-sessions.js',
            'desktop/browser-session-actions.js', 'desktop/local-output.js', 'desktop/local-interactive-storage.js',
            'desktop/local-interactive-menu.js', 'desktop/application-menu.js', 'desktop/workspace-editor.js',
            'desktop/vscode/bridge.js', 'client/chat/desktop-menu.js', 'client/chat/personal-workbench-header.js',
            'server/services/file-magic.js', 'server/services/local-blender-tools.js', 'client/common/sandbox-model-policy.js',
            'desktop/blender-still.js', 'server/services/blender-still.js', 'server/services/agent-approval-grants.js',
            'server/services/local-interactive-tools.js', 'server/services/local-connector-catalog.js',
            'desktop/workspace-templates/App.csproj.txt', 'desktop/workspace-starters.js', 'client/chat/mcp-workbench-projects.js',
            'desktop/load-workspace.js', 'desktop/workspace-turn-history.js', 'desktop/workspace-operation-receipts.js',
            'server/services/workspace-auto-authorization.js', 'server/services/workspace-turn-policy.js',
            'client/chat/chat-workspace-timeline.js', 'client/chat/chat-workspace-grants.js', 'desktop/workspace-project-dashboard.js', 'desktop/workspace-review-notes.js', 'desktop/workspace-remote.js',
            'client/chat/workspace-review-panel.js', 'client/chat/apps-workbench-code-workspace.js', 'client/chat/chat-workspace-status.js', 'client/chat/chat-workspace-turns.js'
        ]);
        console.log(`[afterPack] 桌面归档校验通过，共 ${count} 个内嵌文件。`);
        // Windows 开发构建也会写入可执行文件资源。资源写完后再打开主程序，避免引起文件占用。
        if (platform !== 'win32' || context.packager.config?.afterSign !== require.resolve('./after-windows-sign')) {
            require('./desktop_sqlite_binding').verifyPackagedDesktopSqlite(context, platform, arch);
        }
    }
}

module.exports = afterPack;
module.exports.configuredElectronLocales = configuredElectronLocales;
module.exports.targetPrebuildNames = targetPrebuildNames;
module.exports.normalizeArch = normalizeArch;
module.exports.pruneElectronLocales = pruneElectronLocales;
