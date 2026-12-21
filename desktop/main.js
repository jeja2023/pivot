const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { app, BrowserWindow, dialog, ipcMain, Menu, screen, session, shell } = require('electron');
const { installDesktopVoice } = require('./voice');

// 提前初始化桌面环境基础路径，避免引入 server 模块时因 asar 路径导致 ENOTDIR
function initEarlyDesktopEnv() {
    try {
        const userData = app.getPath('userData');
        process.env.DOTENV_CONFIG_QUIET = 'true';
        process.env.PIVOT_DESKTOP = 'true';
        if (!process.env.LOG_DIR) process.env.LOG_DIR = path.join(userData, 'logs');
        if (!process.env.DATA_DIR) process.env.DATA_DIR = path.join(userData, 'data');
        if (!process.env.PIVOT_UPLOAD_DIR) process.env.PIVOT_UPLOAD_DIR = path.join(userData, 'uploads');
        if (!process.env.PIVOT_ANALYSIS_DIR) process.env.PIVOT_ANALYSIS_DIR = path.join(userData, 'data', 'analysis');
    } catch (_) {}
}
initEarlyDesktopEnv();

// 禁用 Windows 11 Fluent 自动隐藏浮动滚动条，确保桌面端始终渲染常驻且可交互的滚动条
app.commandLine.appendSwitch('disable-features', 'OverlayScrollbar,FluentOverlayScrollbar,FluentScrollbar');

const { loadDesktopConfig, normalizeRemoteUrl, normalizeTrustedExternalOrigins, saveUserDesktopConfig } = require('./config');
const { resolveInitializedServer } = require('./local-server');
const { isTrustedRendererUrl } = require('./navigation-policy');
const { createStealthHeaders, installStealthHeaderInterceptor, publicDesktopConfig } = require('./stealth-policy');
const { getNetSession: getUpdaterNetSession } = require('electron-updater/out/electronHttpExecutor');
const { isTrustedExternalNavigation } = require('./external-navigation-policy');
const { setupAutoUpdater } = require('./updater');
const { isDesktopWorkerRuntimeAvailable, runDesktopWorker } = require('./agent-runtime/broker');
const { createDesktopDeliveryController } = require('./delivery/controller');
const { createLazyLocalMcpController } = require('./local-mcp-controller');
const { createLocalAuthorizationManager } = require('./local-authorizations');
const { normalizeLocalMcpExecutionError } = require('./local-mcp-execution-error');
const { writeJsonAtomic } = require('./atomic-json');
const { buildApplicationMenu } = require('./application-menu');
const { installRendererPermissionPolicy } = require('./renderer-permissions');
const { normalizeSessionListViewport, shouldForwardSessionListWheel } = require('./session-list-wheel');
const { createServerConfigController } = require('./server-config-controller');
const { MAIN_WINDOW_TITLEBAR_HEIGHT, resolveMainWindowLayout, resolveViewportZoomFactor } = require('./window-bounds');
const {
    createWorkerApprovalStore,
    isSecureWorkerRendererUrl,
    normalizeWorkerRequest
} = require('./worker-security');

let mainWindow = null;
let pivotServer = null;
let runtimeConfig = null;
let currentTargetUrl = '';
let lastLoadError = null;
let updaterController = null;
let aboutWindow = null;
let deliveryController = null;
let hasManualZoomAdjustment = false;
const sessionListViewports = new Map();
const localAuthManager = createLocalAuthorizationManager({
    app,
    dialog,
    getMainWindow: () => mainWindow,
    getRuntimeConfig: () => runtimeConfig,
    onLocalOutput: output => interactiveMenu.remember(output),
    workspaceRequest: options => getDeliveryController().request(options),
    deviceId: () => require('./delivery/device-identity').getDeviceId()
});
const interactiveMenu = require('./local-interactive-menu').createInteractiveMenu({
    Menu, dialog, shell, getWindow: () => mainWindow, manager: localAuthManager
});
const getLocalMcpConnector = createLazyLocalMcpController({
    request: options => getDeliveryController().request(options),
    canPoll: () => getDeliveryController().canPoll(),
    ensureRegistered: deviceId => getDeliveryController().ensureRegistered(deviceId),
    getLocalAuthorizationStatus: () => localAuthManager.buildLocalAuthorizationStatus({ includeProjects: false }),
    closeSessions: () => {
        interactiveMenu.reset();
        return localAuthManager.closeSessions();
    },
    sessionList: localAuthManager.sessionList,
    endSession: localAuthManager.endSession,
    requireInspection: (input, result) => localAuthManager.requireInspection(input, result),
    executeLocalTool: payload => localAuthManager.executeLocalMcpTool(payload, { connectorTask: true }),
    logger: console
});
const workerApprovals = createWorkerApprovalStore();
let workspaceEditor;

function openWorkspaceEditor(key, mode, worktreeName = '', check) {
    workspaceEditor ||= require('./workspace-editor').desktopEditorActions({
        localAuthManager, getWindow: () => mainWindow, dialog, isTrustedMainRendererUrl
    });
    return workspaceEditor.open(key, mode, worktreeName, check || assertWorkspaceEnabled);
}

function randomSecret() {
    return crypto.randomBytes(48).toString('hex');
}

function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_err) {
        return {};
    }
}

const writeJson = writeJsonAtomic;

function findAvailablePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.unref();
        probe.on('error', reject);
        probe.listen(0, () => {
            const address = probe.address();
            const port = address && typeof address === 'object' ? address.port : 0;
            probe.close(() => {
                if (!port) {
                    reject(new Error('分配本地服务端口失败。'));
                    return;
                }
                resolve(port);
            });
        });
    });
}
function sanitizeErrorMessage(msg) {
    if (!msg) return '无法连接到智枢服务器，请检查您的网络连接或服务器运行状态。';
    const text = String(msg);
    if (text.includes('ERR_EMPTY_RESPONSE')) {
        return '目标服务器已开启「客户端隐身模式」，当前客户端未携带或配置了错误的通信密钥，连接已被阻断。';
    }
    if (text.includes('ERR_CONNECTION_REFUSED')) {
        return '无法连接到目标服务器，请确认服务端进程已启动且端口正常监听。';
    }
    if (text.includes('ERR_ABORTED')) {
        return '连接被中断或重置，请重试或检查服务器配置。';
    }
    return text
        .replace(/(?:https?|file):\/\/[^\s'")]+/gi, '')
        .replace(/loading\s*['"][^'"]*['"]/gi, '')
        .replace(/\s+/g, ' ')
        .trim() || '无法连接到智枢服务器，请检查您的网络连接或服务器运行状态。';
}

let isLoadingErrorPage = false;
async function loadErrorPage(message) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (isLoadingErrorPage) return;
    isLoadingErrorPage = true;
    try {
        await mainWindow.loadFile(path.join(__dirname, 'error.html'), {
            query: {
                message: sanitizeErrorMessage(message),
                env: runtimeConfig && runtimeConfig.environmentName ? runtimeConfig.environmentName : ''
            }
        });
    } catch (err) {
        if (err?.code !== 'ERR_ABORTED') {
            console.error('加载错误页面失败:', err);
        }
    } finally {
        isLoadingErrorPage = false;
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
            mainWindow.show();
        }
    }
}
async function clearDesktopCaches() {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const webSession = mainWindow.webContents.session;
    await webSession.clearCache();
    if (typeof webSession.clearStorageData === 'function') {
        await webSession.clearStorageData({
            storages: ['appcache', 'shadercache', 'serviceworkers', 'cachestorage']
        }).catch(() => { });
    }
    return true;
}

async function reloadDesktop(options = {}) {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (options.clearCache === true) await clearDesktopCaches();
    lastLoadError = null;
    const currentUrl = mainWindow.webContents.getURL();
    if (!currentUrl || currentUrl.startsWith('file://')) {
        await loadTarget();
        return true;
    }
    mainWindow.webContents.reloadIgnoringCache();
    return true;
}

async function resetRendererPivotCaches() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    await mainWindow.webContents.executeJavaScript(
        "window.PivotPwa && window.PivotPwa.reset ? window.PivotPwa.reset() : null",
        true
    ).catch(() => { });
}

async function clearCacheAndReloadDesktop() {
    await resetRendererPivotCaches();
    return reloadDesktop({ clearCache: true });
}
function desktopModeLabel(mode) {
    if (mode === 'remote') return '远程模式 (remote)';
    if (mode === 'local') return '本地模式 (local)';
    return mode || '未配置';
}

function showAboutDialog() {
    if (aboutWindow && !aboutWindow.isDestroyed()) {
        aboutWindow.focus();
        return;
    }
    const env = runtimeConfig && runtimeConfig.environmentName ? runtimeConfig.environmentName : '默认环境';
    const mode = desktopModeLabel(runtimeConfig && runtimeConfig.mode ? runtimeConfig.mode : '');
    // 预留透明投影边距（上 14 / 左右 16 / 下 20），确保四个圆角与底部投影完整呈现不被裁切
    const aboutWidth = 502;
    const aboutHeight = 328;
    aboutWindow = new BrowserWindow({
        width: aboutWidth,
        height: aboutHeight,
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        show: false,
        frame: false,
        transparent: true,
        hasShadow: false,
        modal: Boolean(mainWindow),
        parent: mainWindow || undefined,
        title: '关于 Pivot',
        backgroundColor: '#00000000',
        autoHideMenuBar: true,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            preload: path.join(__dirname, 'about-preload.js')
        }
    });
    let shown = false;
    let readyToShow = false;
    let layoutReady = false;
    let fallbackRevealTimer = null;
    const revealAboutWindow = () => {
        if (shown || !readyToShow || !layoutReady || !aboutWindow || aboutWindow.isDestroyed()) return;
        shown = true;
        if (fallbackRevealTimer) {
            clearTimeout(fallbackRevealTimer);
            fallbackRevealTimer = null;
        }
        aboutWindow.show();
    };
    fallbackRevealTimer = setTimeout(() => {
        readyToShow = true;
        layoutReady = true;
        revealAboutWindow();
    }, 800);
    aboutWindow.webContents.once('did-finish-load', async () => {
        if (!aboutWindow || aboutWindow.isDestroyed()) return;
        try {
            // 按实际排版高度微调窗口，避免不同 DPI 或字体下出现底部大块留白或文字裁切
            const measuredHeight = await aboutWindow.webContents.executeJavaScript(`(() => {
                const bodyStyles = window.getComputedStyle(document.body);
                const bodyPadY = parseFloat(bodyStyles.paddingTop || '0') + parseFloat(bodyStyles.paddingBottom || '0');
                const bar = document.querySelector('.titlebar');
                const content = document.querySelector('.content');
                if (!bar || !content) return 0;
                const styles = window.getComputedStyle(content);
                const padY = parseFloat(styles.paddingTop || '0') + parseFloat(styles.paddingBottom || '0');
                const gap = parseFloat(styles.rowGap || styles.gap || '0');
                const children = Array.from(content.children);
                const childrenHeight = children.reduce((sum, el) => sum + el.getBoundingClientRect().height, 0);
                const totalGap = Math.max(0, children.length - 1) * gap;
                return Math.ceil(bodyPadY + bar.getBoundingClientRect().height + padY + childrenHeight + totalGap + 2);
            })()`);
            if (Number.isFinite(measuredHeight) && measuredHeight >= 260 && measuredHeight <= 440) {
                const targetHeight = Math.round(measuredHeight);
                if (Math.abs(targetHeight - aboutHeight) > 2) {
                    aboutWindow.setResizable(true);
                    aboutWindow.setContentSize(aboutWidth, targetHeight);
                    aboutWindow.setResizable(false);
                }
            }
        } catch (_) {}
        layoutReady = true;
        revealAboutWindow();
    });
    aboutWindow.once('ready-to-show', () => {
        readyToShow = true;
        revealAboutWindow();
    });
    aboutWindow.on('closed', () => {
        if (fallbackRevealTimer) {
            clearTimeout(fallbackRevealTimer);
            fallbackRevealTimer = null;
        }
        aboutWindow = null;
    });
    aboutWindow.loadFile(path.join(__dirname, 'about.html'), {
        query: {
            version: app.getVersion(),
            env,
            mode
        }
    }).catch((error) => {
        console.error('加载关于窗口失败:', error);
        if (aboutWindow && !aboutWindow.isDestroyed()) aboutWindow.close();
        dialog.showMessageBox(mainWindow || undefined, {
            type: 'info',
            title: '关于 Pivot',
            message: 'Pivot 智枢',
            detail: [
                '当前版本：v' + app.getVersion(),
                '运行模式：' + mode
            ].filter(Boolean).join('\n'),
            buttons: ['确定']
        });
    });
}

function showServerConfigDialog() {
    serverConfigController.showServerConfigDialog();
}

function runWindowAction(action) {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const webContents = mainWindow.webContents;
    switch (action) {
        case 'zoom-reset': hasManualZoomAdjustment = true; webContents.setZoomLevel(0); return true;
        case 'zoom-in': hasManualZoomAdjustment = true; webContents.setZoomLevel(Math.min(webContents.getZoomLevel() + 0.5, 6)); return true;
        case 'zoom-out': hasManualZoomAdjustment = true; webContents.setZoomLevel(Math.max(webContents.getZoomLevel() - 0.5, -6)); return true;
        case 'toggle-fullscreen': mainWindow.setFullScreen(!mainWindow.isFullScreen()); return true;
        case 'about': showAboutDialog(); return true;
        case 'server-config': showServerConfigDialog(); return true;
        case 'configure-delivery': void getDeliveryController().configureDirectoryFromMenu(); return true;
        case 'delivery-status': void getDeliveryController().showStatusFromMenu(); return true;
        case 'interactive-menu': interactiveMenu.show(); return true;
        case 'external-editors': {
            const editors = Menu.getApplicationMenu()?.getMenuItemById('external-editors')?.submenu;
            if (!editors) return false;
            editors.popup({ window: mainWindow });
            return true;
        }
        default:
            return false;
    }
}

async function configureLocalEnvironment() {
    const userData = app.getPath('userData');
    const secretsPath = path.join(userData, 'desktop-secrets.json');
    const secrets = readJson(secretsPath);
    let changed = false;

    if (!secrets.jwtSecret) {
        secrets.jwtSecret = randomSecret();
        changed = true;
    }
    if (!secrets.dataEncryptionKey) {
        secrets.dataEncryptionKey = randomSecret();
        changed = true;
    }
    if (!secrets.stealthSecret) {
        secrets.stealthSecret = randomSecret();
        changed = true;
    }
    if (changed) writeJson(secretsPath, secrets);

    process.env.PIVOT_DESKTOP = 'true';
    process.env.PIVOT_LOCAL_AUTHORIZATIONS_FILE = process.env.PIVOT_LOCAL_AUTHORIZATIONS_FILE
        || path.join(userData, 'local-authorizations.json');
    process.env.NODE_ENV = process.env.NODE_ENV || 'production';
    process.env.PORT = process.env.PORT || process.env.PIVOT_DESKTOP_PORT || String(await findAvailablePort());
    process.env.JWT_SECRET = process.env.JWT_SECRET || secrets.jwtSecret;
    process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || secrets.dataEncryptionKey;
    process.env.PIVOT_STEALTH_SECRET = process.env.PIVOT_STEALTH_SECRET || secrets.stealthSecret;
    process.env.DATA_DIR = process.env.DATA_DIR || path.join(userData, 'data');
    process.env.PIVOT_UPLOAD_DIR = process.env.PIVOT_UPLOAD_DIR || path.join(userData, 'uploads');
    process.env.PIVOT_ANALYSIS_DIR = process.env.PIVOT_ANALYSIS_DIR || path.join(userData, 'data', 'analysis');
    process.env.LOG_DIR = process.env.LOG_DIR || path.join(userData, 'logs');
}

function waitForServer(server) {
    return new Promise((resolve, reject) => {
        const address = server.address();
        if (server.listening && address && typeof address === 'object') {
            resolve(address.port);
            return;
        }
        server.once('listening', () => {
            const currentAddress = server.address();
            if (!currentAddress || typeof currentAddress !== 'object') {
                reject(new Error('Pivot 服务未暴露可用端口。'));
                return;
            }
            resolve(currentAddress.port);
        });
        server.once('error', reject);
    });
}

async function startLocalServer() {
    await configureLocalEnvironment();
    const exported = require('../server/index.js');
    pivotServer = await resolveInitializedServer(exported);
    const port = await waitForServer(pivotServer);
    return 'http://127.0.0.1:' + port + '/';
}

async function resolveTargetUrl(config) {
    if (config.mode === 'remote') return config.remoteUrl;
    return startLocalServer();
}

function shouldOpenExternal(targetUrl) {
    return isTrustedExternalNavigation(targetUrl, currentTargetUrl, runtimeConfig || {});
}

function trustedRendererOptions() {
    return {
        allowedFilePaths: [
            path.join(__dirname, 'error.html'),
            path.join(__dirname, 'server-config.html')
        ]
    };
}

function isTrustedMainRendererUrl(targetUrl) {
    return isTrustedRendererUrl(targetUrl, currentTargetUrl, trustedRendererOptions());
}

function assertTrustedIpcSender(event) {
    const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
    if (!isTrustedMainRendererUrl(senderUrl)) {
        const error = new Error('已拦截来自非受信渲染进程源的特权桌面 IPC 调用。');
        error.code = 'PIVOT_UNTRUSTED_RENDERER';
        throw error;
    }
    return true;
}

const desktopVoice = installDesktopVoice({
    ipcMain,
    authorize(event) {
        assertTrustedIpcSender(event);
        if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
            throw new Error('语音功能仅允许来自客户端主页面的调用。');
        }
    },
    send(sender, payload) { if (!sender.isDestroyed()) sender.send('pivot-voice:event', payload); }
});

function assertSecureWorkerIpcSender(event) {
    assertTrustedIpcSender(event);
    const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
    if (!isSecureWorkerRendererUrl(senderUrl)) {
        const error = new Error('本机 Worker 只允许 HTTPS 页面或本地回环页面调用。');
        error.code = 'PIVOT_WORKER_INSECURE_RENDERER';
        throw error;
    }
}

function updateSessionListViewport(event, payload) {
    try {
        assertTrustedIpcSender(event);
    } catch (_) {
        return;
    }
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    const normalized = normalizeSessionListViewport(payload);
    const zoomFactor = typeof event.sender?.getZoomFactor === 'function'
        ? Number(event.sender.getZoomFactor()) || 1
        : 1;
    if (normalized.active && zoomFactor > 0 && zoomFactor !== 1) {
        normalized.left *= zoomFactor;
        normalized.top *= zoomFactor;
        normalized.right *= zoomFactor;
        normalized.bottom *= zoomFactor;
    }
    sessionListViewports.set(event.sender.id, normalized);
}

function installSessionListWheelBridge(window) {
    const contents = window?.webContents;
    if (!contents) return;

    const clearViewport = () => sessionListViewports.delete(contents.id);
    contents.on('did-start-loading', clearViewport);
    contents.on('destroyed', clearViewport);
    contents.on('before-mouse-event', (event, mouse) => {
        const viewport = sessionListViewports.get(contents.id);
        if (!shouldForwardSessionListWheel(mouse, viewport)) return;

        // 在 Chromium 将 wheel 事件分发给页面前接管，避免无边框窗口的
        // 合成层命中错误或直接吞掉输入后，DOM 侧兜底根本没有机会执行。
        event.preventDefault();
        contents.send('pivot-desktop:session-list-wheel', {
            deltaY: Number(mouse.deltaY),
            deltaX: Number(mouse.deltaX) || 0
        });
    });
}

function desktopWorkerRoot() {
    return path.join(app.getPath('userData'), 'agent-workspaces');
}

ipcMain.on('pivot-desktop:session-list-viewport', updateSessionListViewport);

function handleRendererNavigation(event, targetUrl, openExternal) {
    if (isTrustedMainRendererUrl(targetUrl)) return;
    event.preventDefault();
    if (openExternal && shouldOpenExternal(targetUrl)) {
        shell.openExternal(targetUrl).catch(() => {});
    }
}

function resolveStealthSecret(currentConfig, targetUrl) {
    if (process.env.PIVOT_STEALTH_SECRET) return process.env.PIVOT_STEALTH_SECRET;
    const activeConfig = currentConfig || runtimeConfig;
    if (activeConfig?.stealthSecret) return activeConfig.stealthSecret;
    try {
        const userData = app.getPath('userData');
        const userConfig = readJson(path.join(userData, 'user-config.json'));
        if (userConfig?.stealthSecret) return userConfig.stealthSecret;

        // 如果是本机/本地回环地址，自动回退读取同一机器上的 desktop-secrets.json
        const parsed = new URL(targetUrl || currentTargetUrl || '');
        if (['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
            const localSecrets = readJson(path.join(userData, 'desktop-secrets.json'));
            if (localSecrets?.stealthSecret) return localSecrets.stealthSecret;
        }
    } catch (_) {}
    return '';
}

function attachStealthHeaderInterceptor(targetSession) {
    try {
        return installStealthHeaderInterceptor(targetSession, {
            getTargetUrl: () => currentTargetUrl || runtimeConfig?.remoteUrl || '',
            getSecret: targetUrl => resolveStealthSecret(runtimeConfig, targetUrl)
        });
    } catch (_) { return false; }
}

function createMainWindow(config) {
    const workArea = typeof screen?.getPrimaryDisplay === 'function'
        ? screen.getPrimaryDisplay()?.workArea
        : null;
    const windowLayout = resolveMainWindowLayout(workArea);
    hasManualZoomAdjustment = false;
    let initialZoomApplied = false;

    mainWindow = new BrowserWindow({
        width: windowLayout.width,
        height: windowLayout.height,
        x: windowLayout.x,
        y: windowLayout.y,
        minWidth: windowLayout.minWidth,
        minHeight: windowLayout.minHeight,
        useContentSize: true,
        show: false,
        title: 'Pivot 智枢',
        titleBarStyle: 'hidden',
        titleBarOverlay: {
            color: 'rgba(0, 0, 0, 0)',
            symbolColor: '#334155',
            height: MAIN_WINDOW_TITLEBAR_HEIGHT
        },
        backgroundColor: '#ffffff',
        icon: path.join(__dirname, 'icon.ico'),
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: config.sandbox !== false,
            preload: path.join(__dirname, 'preload.js'),
            partition: config.partition,
            zoomFactor: windowLayout.zoomFactor
        }
    });

    let resizeZoomTimer = null;
    const applyFitZoom = () => {
        if (!mainWindow || mainWindow.isDestroyed() || hasManualZoomAdjustment) return;
        if (typeof mainWindow.getContentSize !== 'function' || typeof mainWindow.webContents.setZoomFactor !== 'function') return;
        const [contentW, contentH] = mainWindow.getContentSize();
        const nextZoom = resolveViewportZoomFactor(contentW, contentH);
        if (Math.abs((mainWindow.webContents.getZoomFactor?.() || 1) - nextZoom) > 0.002) {
            mainWindow.webContents.setZoomFactor(nextZoom);
        }
    };
    mainWindow.on('resize', () => {
        if (hasManualZoomAdjustment) return;
        clearTimeout(resizeZoomTimer);
        resizeZoomTimer = setTimeout(applyFitZoom, 60);
    });
    mainWindow.on('closed', () => clearTimeout(resizeZoomTimer));

    mainWindow.webContents.on('dom-ready', () => {
        if (!shuttingDown && isTrustedMainRendererUrl(mainWindow.webContents.getURL())) getLocalMcpConnector().start();
        if (!mainWindow || mainWindow.isDestroyed() || initialZoomApplied || hasManualZoomAdjustment) return;
        const loadedUrl = mainWindow.webContents.getURL();
        if (!loadedUrl || loadedUrl === 'about:blank') return;
        if (typeof mainWindow.webContents.setZoomFactor === 'function') {
            mainWindow.webContents.setZoomFactor(windowLayout.zoomFactor);
        }
        applyFitZoom();
        if (/^https?:\/\//i.test(loadedUrl)) {
            initialZoomApplied = true;
        }
    });

    let showTimer = setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
            mainWindow.show();
        }
    }, 2500);

    mainWindow.once('ready-to-show', () => {
        if (showTimer) {
            clearTimeout(showTimer);
            showTimer = null;
        }
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
            mainWindow.show();
        }
    });
    const webSession = mainWindow.webContents.session;
    installRendererPermissionPolicy(webSession, {
        isTrustedRenderer: targetUrl => isTrustedMainRendererUrl(targetUrl)
    });
    attachStealthHeaderInterceptor(webSession);
    installSessionListWheelBridge(mainWindow);
    mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
        if (shouldOpenExternal(targetUrl)) shell.openExternal(targetUrl);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
        handleRendererNavigation(event, targetUrl, true);
    });
    mainWindow.webContents.on('will-redirect', (event, targetUrl) => {
        handleRendererNavigation(event, targetUrl, false);
    });
    mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (!isMainFrame || !mainWindow || String(validatedUrl || '').startsWith('file://')) return;
        lastLoadError = { errorCode, errorDescription, validatedUrl };
        loadErrorPage(errorDescription + ' (' + errorCode + ')');
    });
    mainWindow.webContents.on('page-title-updated', (event, title) => {
        event.preventDefault();
        if (mainWindow) mainWindow.setTitle(title || 'Pivot');
    });
    mainWindow.on('closed', () => {
        desktopVoice.stop();
        if (showTimer) {
            clearTimeout(showTimer);
            showTimer = null;
        }
        mainWindow = null;
    });
    mainWindow.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) desktopVoice.stop();
    });
    mainWindow.webContents.on('render-process-gone', () => desktopVoice.stop());
}

async function loadTarget() {
    if (!mainWindow) return;
    if (!currentTargetUrl) currentTargetUrl = await resolveTargetUrl(runtimeConfig);
    try {
        await require('./load-workspace').loadWorkspace(mainWindow, currentTargetUrl);
    } catch (err) {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (err?.code === 'ERR_ABORTED' || err?.errno === -3) {
            return;
        }
        const message = err && err.message ? err.message : String(err);
        lastLoadError = {
            errorCode: err?.code || 'LOAD_FAILED',
            errorDescription: message,
            validatedUrl: currentTargetUrl
        };
        try {
            mainWindow.webContents.stop();
        } catch (_) {}
        await loadErrorPage(message);
    }
}

function getDeliveryController() {
    if (deliveryController) return deliveryController;
    deliveryController = createDesktopDeliveryController({
        getTargetUrl: () => currentTargetUrl || runtimeConfig?.remoteUrl || '',
        getSession: () => mainWindow?.webContents?.session || session.defaultSession,
        getStealthSecret: targetUrl => resolveStealthSecret(runtimeConfig, targetUrl),
        getUserAgent: () => mainWindow?.webContents?.getUserAgent?.() || `PivotDesktop/${app.getVersion()} Electron/${process.versions.electron || ''}`,
        refreshAuth: async () => {
            if (!mainWindow || mainWindow.isDestroyed()) return false;
            try {
                return Boolean(await mainWindow.webContents.executeJavaScript(
                    'window.Pivot?.api?.refreshAccessToken ? window.Pivot.api.refreshAccessToken().then(() => true, () => false) : false',
                    true
                ));
            } catch (_) {
                return false;
            }
        },
        showDirectoryPicker: async () => {
            const result = await localAuthManager.showLocalAuthorizationDialog({ title: '选择 Pivot 文件输出目录', properties: ['openDirectory', 'createDirectory'] });
            return result?.canceled || !result?.filePaths?.[0] ? { canceled: true } : { directory: result.filePaths[0] };
        },
        showMessageBox: (parent, config) => dialog.showMessageBox(parent, config),
        getParentWindow: () => mainWindow || undefined,
        logger: console
    });
    return deliveryController;
}

async function shutdownServer() {
    if (!pivotServer) return;
    await new Promise((resolve) => {
        pivotServer.close(() => resolve());
        setTimeout(resolve, 3000).unref();
    });
    pivotServer = null;
}

ipcMain.handle('pivot-local-auth:disconnect', async event => {
    assertTrustedIpcSender(event);
    workspaceEditor?.dispose();
    getLocalMcpConnector().stop();
    await localAuthManager.closeSessions();
});

ipcMain.handle('pivot-local-auth:status', async (event, options = {}) => {
    assertTrustedIpcSender(event);
    return localAuthManager.buildLocalAuthorizationStatus({ includeProjects: options?.includeProjects !== false });
});

async function assertWorkspaceEnabled() {
    const response = await getDeliveryController().request({ path: '/api/apps/catalog' });
    if (response.status !== 200 || !response.data?.apps?.some(item => item.id === 'code-workspace' && item.enabled)) {
        throw new Error('代码工作区已停用或当前登录已过期，请刷新后核对。');
    }
}

ipcMain.handle('pivot-workspace-project:action', async (event, input) => {
    assertTrustedIpcSender(event);
    try {
        return { value: await localAuthManager.workspacePanel(input, openWorkspaceEditor) };
    } catch (error) {
        const message = !error.code && /^[\u4e00-\u9fff]/.test(error.message) || error.code?.startsWith('LOCAL_WORKSPACE_') && error.code !== 'LOCAL_WORKSPACE_GIT_FAILED'
            ? error.message : '本机操作未能确认，请核对授权、工作树和交付记录后刷新。';
        return { error: message };
    }
});

ipcMain.handle('pivot-local-auth:grant', async (event, type, options = {}) => {
    assertTrustedIpcSender(event);
    if (type === 'local_workspace' && options?.action !== 'forget') await assertWorkspaceEnabled();
    const result = await localAuthManager.grantLocalAuthorization(String(type || ''), options || {});
    if (!result.canceled && type === 'local_workspace') workspaceEditor?.dispose();
    return result;
});

ipcMain.handle('pivot-local-auth:revoke', async (event, type) => {
    assertTrustedIpcSender(event);
    if (type === 'local_workspace') workspaceEditor?.dispose();
    return localAuthManager.revokeLocalAuthorization(String(type || ''));
});

ipcMain.handle('pivot-local-auth:execute-tool', async (event, payload) => {
    assertTrustedIpcSender(event);
    try {
        return { success: true, result: await localAuthManager.executeLocalMcpTool(payload || {}) };
    } catch (error) {
        return { success: false, error: normalizeLocalMcpExecutionError(error) };
    }
});

ipcMain.handle('pivot-local-connector:status', async (event) => {
    assertTrustedIpcSender(event);
    return getLocalMcpConnector().status();
});

ipcMain.handle('pivot-local-connector:sync', async event => { assertTrustedIpcSender(event); return getLocalMcpConnector().sync(); });

ipcMain.handle('pivot-delivery:status', async (event) => {
    assertTrustedIpcSender(event);
    return getDeliveryController().status();
});

ipcMain.handle('pivot-delivery:start', async (event) => {
    assertTrustedIpcSender(event);
    return getDeliveryController().start();
});

ipcMain.handle('pivot-delivery:prepare', async (event) => {
    assertTrustedIpcSender(event);
    return await getDeliveryController().prepare();
});

ipcMain.handle('pivot-delivery:stop', async (event) => {
    assertTrustedIpcSender(event);
    return getDeliveryController().stop();
});

ipcMain.handle('pivot-delivery:authorize-directory', async (event, options = {}) => {
    assertTrustedIpcSender(event);
    return getDeliveryController().authorizeDirectory(options || {});
});

ipcMain.handle('pivot-delivery:revoke-directory', async (event, grantId) => {
    assertTrustedIpcSender(event);
    return getDeliveryController().revokeDirectory(grantId);
});
ipcMain.handle('pivot-agent:request-approval', async (event, payload = {}) => {
    assertSecureWorkerIpcSender(event);
    if (!isDesktopWorkerRuntimeAvailable()) {
        const error = new Error('当前桌面端未配置可强制隔离的脚本执行 Worker。');
        error.code = 'AGENT_DESKTOP_WORKER_UNAVAILABLE';
        throw error;
    }
    localAuthManager.configureLocalAuthorizationEnvironment();
    const request = normalizeWorkerRequest(payload, { workspaceRoot: desktopWorkerRoot() });
    const result = await dialog.showMessageBox(mainWindow || undefined, {
        type: 'warning',
        title: '批准本机脚本执行',
        message: `是否允许 Pivot 执行 ${path.basename(request.args[0])}？`,
        detail: `解释器：${request.command}\n任务：${request.taskId}\n网络：禁止\n\n仅在确认该任务由你发起时批准。`,
        buttons: ['批准一次', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
    });
    if (result.response !== 0) return { approved: false, canceled: true };
    const approval = workerApprovals.issue(request);
    return { approved: true, approvalToken: approval.token, expiresAt: new Date(approval.expiresAt).toISOString() };
});

ipcMain.handle('pivot-agent:run-worker', async (event, payload = {}, approvalToken = '') => {
    assertSecureWorkerIpcSender(event);
    if (!isDesktopWorkerRuntimeAvailable()) {
        const error = new Error('当前桌面端未配置可强制隔离的脚本执行 Worker。');
        error.code = 'AGENT_DESKTOP_WORKER_UNAVAILABLE';
        throw error;
    }
    localAuthManager.configureLocalAuthorizationEnvironment();
    const request = normalizeWorkerRequest(payload, { workspaceRoot: desktopWorkerRoot() });
    workerApprovals.consume(approvalToken, request);
    return runDesktopWorker({
        ...request,
        approvedByMainProcess: true
    });
});
ipcMain.handle('pivot-desktop:retry', async (event) => {
    assertTrustedIpcSender(event);
    lastLoadError = null;
    await loadTarget();
    return true;
});

ipcMain.handle('pivot-desktop:reload', async (event, options = {}) => {
    assertTrustedIpcSender(event);
    return reloadDesktop({ clearCache: options && options.clearCache === true });
});

ipcMain.handle('pivot-desktop:window-action', async (event, action) => {
    assertTrustedIpcSender(event);
    return runWindowAction(String(action || ''));
});

ipcMain.handle('pivot-desktop:quit', async (event) => {
    assertTrustedIpcSender(event);
    app.quit();
    return true;
});

ipcMain.handle('pivot-about:close', async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window && !window.isDestroyed()) window.close();
    return true;
});

const serverConfigController = createServerConfigController({
    app,
    BrowserWindow,
    ipcMain,
    assertTrustedIpcSender,
    getMainWindow: () => mainWindow,
    getRuntimeConfig: () => runtimeConfig,
    setRuntimeConfig: nextConfig => { runtimeConfig = nextConfig; },
    onConfigSaved: async (nextConfig) => {
        try {
            updaterController?.destroy?.();
            updaterController = setupAutoUpdater({
                app,
                mainWindow,
                config: nextConfig,
                authorizeIpc: assertTrustedIpcSender
            });
        } catch (updaterErr) {
            console.warn('重新初始化更新控制器失败:', updaterErr);
        }
        currentTargetUrl = '';
        lastLoadError = null;
        await loadTarget();
    },
    createStealthHeaders,
    loadDesktopConfig,
    normalizeRemoteUrl,
    normalizeTrustedExternalOrigins,
    saveUserDesktopConfig
});
ipcMain.handle('pivot-desktop:status', async (event) => {
    assertTrustedIpcSender(event);
    return {
        config: publicDesktopConfig(runtimeConfig),
        targetUrl: currentTargetUrl,
        lastLoadError,
        updateState: updaterController ? updaterController.getState() : { enabled: false, status: 'not-ready' }
    };
});

let shuttingDown = false;
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (!mainWindow.isVisible()) {
            mainWindow.show();
        }
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    });

    app.whenReady().then(async () => {
        app.setAppUserModelId('com.pivot.desktop');
        Menu.setApplicationMenu(buildApplicationMenu({
            Menu,
            reloadDesktop,
            clearCacheAndReloadDesktop,
            showServerConfigDialog,
            configureDeliveryDirectory: () => getDeliveryController().configureDirectoryFromMenu(),
            showDeliveryStatus: () => getDeliveryController().showStatusFromMenu(),
            openWorkspaceEditor,
            showInteractiveMenu: interactiveMenu.show,
            checkForUpdates: () => updaterController?.checkForUpdates?.(true),
            showAboutDialog,
            quit: () => app.quit()
        }));
        try {
            await require('./local-interactive-storage').sweepTemporaryDirectories(app.getPath('userData'))
                .catch(() => console.warn('本机交互临时目录清理未完成。'));
            runtimeConfig = loadDesktopConfig(app);
            if (runtimeConfig.partition) {
                attachStealthHeaderInterceptor(session.fromPartition(runtimeConfig.partition));
            }
            attachStealthHeaderInterceptor(session.defaultSession);
            attachStealthHeaderInterceptor(getUpdaterNetSession());
            createMainWindow(runtimeConfig);
            localAuthManager.ensureOcrWatchDirectory();
            updaterController = setupAutoUpdater({
                app,
                mainWindow,
                config: runtimeConfig,
                authorizeIpc: assertTrustedIpcSender
            });
            await loadTarget();
            getDeliveryController().start();
            getLocalMcpConnector().start();
        } catch (err) {
            dialog.showErrorBox('Pivot 启动失败', err && err.stack ? err.stack : String(err));
            app.quit();
        }
    });

    app.on('before-quit', (event) => {
        event.preventDefault();
        if (shuttingDown) return;
        shuttingDown = true;
        workspaceEditor?.dispose();
        desktopVoice.stop();
        try { updaterController?.destroy?.(); deliveryController?.stop?.(); } catch (_) {}
        const deadline = setTimeout(() => app.exit(0), 6000);
        Promise.allSettled([getLocalMcpConnector().stopAndDrain(), shutdownServer()]).finally(() => {
            clearTimeout(deadline);
            app.exit(0);
        });
    });

    app.on('window-all-closed', () => {
        app.quit();
    });
}
