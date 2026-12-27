'use strict';

const path = require('path');

function createServerConfigController(options = {}) {
    const {
        app,
        BrowserWindow,
        ipcMain,
        assertTrustedIpcSender,
        getMainWindow,
        getRuntimeConfig,
        setRuntimeConfig,
        onConfigSaved,
        createStealthHeaders,
        loadDesktopConfig,
        normalizeRemoteUrl,
        normalizeTrustedExternalOrigins,
        saveUserDesktopConfig
    } = options;

    let serverConfigWindow = null;

    function showServerConfigDialog() {
        if (serverConfigWindow && !serverConfigWindow.isDestroyed()) {
            serverConfigWindow.focus();
            return;
        }
        const mainWindow = typeof getMainWindow === 'function' ? getMainWindow() : null;
        const hasVisibleParent = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
        // 预留透明投影边距（上 14 / 左右 16 / 下 20），使 14px 圆角与柔和阴影完整呈现不被裁切
        serverConfigWindow = new BrowserWindow({
            width: 552,
            height: 594,
            resizable: false,
            maximizable: false,
            minimizable: false,
            fullscreenable: false,
            show: false,
            frame: false,
            transparent: true,
            hasShadow: false,
            modal: hasVisibleParent,
            parent: hasVisibleParent ? mainWindow : undefined,
            title: '服务器连接配置',
            backgroundColor: '#00000000',
            autoHideMenuBar: true,
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                preload: path.join(__dirname, 'server-config-preload.js')
            }
        });
        serverConfigWindow.once('ready-to-show', () => serverConfigWindow && serverConfigWindow.show());
        serverConfigWindow.on('closed', () => {
            serverConfigWindow = null;
        });
        serverConfigWindow.loadFile(path.join(__dirname, 'server-config.html')).catch((error) => {
            console.error('加载服务器配置窗口失败:', error);
            if (serverConfigWindow && !serverConfigWindow.isDestroyed()) serverConfigWindow.close();
        });
    }

    ipcMain.handle('pivot-server-config:close', async (event) => {
        if (!serverConfigWindow || serverConfigWindow.isDestroyed()) return true;
        if (event?.sender !== serverConfigWindow.webContents || event?.senderFrame !== event?.sender?.mainFrame) {
            return false;
        }
        serverConfigWindow.close();
        return true;
    });

    ipcMain.handle('pivot-desktop:get-server-config', async (event) => {
        assertTrustedIpcSender(event);
        const runtimeConfig = getRuntimeConfig();
        const secret = process.env.PIVOT_STEALTH_SECRET || runtimeConfig?.stealthSecret || '';
        return {
            mode: runtimeConfig?.mode || 'local',
            remoteUrl: runtimeConfig?.remoteUrl || '',
            hasStealthSecret: Boolean(secret),
            lockServerConfig: runtimeConfig?.lockServerConfig === true,
            allowExternalOpen: runtimeConfig?.allowExternalOpen === true,
            allowedExternalOrigins: runtimeConfig?.allowedExternalOrigins || [],
            environmentName: runtimeConfig?.environmentName || ''
        };
    });

    ipcMain.handle('pivot-desktop:open-server-config-dialog', async (event) => {
        assertTrustedIpcSender(event);
        showServerConfigDialog();
        return true;
    });

    ipcMain.handle('pivot-desktop:test-server-connection', async (event, payload = {}) => {
        assertTrustedIpcSender(event);
        const targetUrl = String(payload.url || '').trim();
        if (!targetUrl) return { success: false, error: '缺少服务器访问地址' };
        try {
            const parsed = new URL(targetUrl);
            if (!['http:', 'https:'].includes(parsed.protocol)) {
                return { success: false, error: '访问地址必须使用 http:// 或 https:// 协议' };
            }
            const runtimeConfig = getRuntimeConfig();
            const secret = String(payload.stealthSecret || process.env.PIVOT_STEALTH_SECRET || runtimeConfig?.stealthSecret || '').trim();
            const healthUrl = new URL('/api/health', parsed).toString();
            const headers = {};
            if (secret) {
                Object.assign(headers, createStealthHeaders(secret, healthUrl));
            }
            const start = Date.now();
            const res = await fetch(healthUrl, {
                headers,
                signal: AbortSignal.timeout(6000)
            });
            const latencyMs = Date.now() - start;
            if (res.ok) {
                return { success: true, latencyMs };
            }
            return { success: false, error: `服务器返回异常状态码 HTTP ${res.status}` };
        } catch (err) {
            const msg = err.name === 'TimeoutError' ? '连接超时（6秒未响应）' : (err.message || String(err));
            return { success: false, error: msg };
        }
    });

    ipcMain.handle('pivot-desktop:set-server-config', async (event, payload = {}) => {
        assertTrustedIpcSender(event);
        const runtimeConfig = getRuntimeConfig();
        if (runtimeConfig?.lockServerConfig === true) {
            return { success: false, error: '当前客户端配置已由管理员统一定制锁定。' };
        }
        const mode = payload.mode === 'local' ? 'local' : 'remote';
        let remoteUrl = '';
        if (mode === 'remote') {
            try {
                remoteUrl = normalizeRemoteUrl(payload.remoteUrl);
            } catch (err) {
                return { success: false, error: err.message || '远程服务器地址无效' };
            }
        }
        const rawSecret = typeof payload.stealthSecret === 'string' ? payload.stealthSecret.trim() : '';
        const stealthSecret = rawSecret ? rawSecret : undefined;
        const allowExternalOpen = payload.allowExternalOpen === true;
        let allowedExternalOrigins;
        try {
            allowedExternalOrigins = normalizeTrustedExternalOrigins(payload.allowedExternalOrigins);
        } catch (error) {
            return { success: false, error: error.message || '外部站点白名单无效' };
        }
        if (allowExternalOpen && allowedExternalOrigins.length === 0) {
            return { success: false, error: '启用外部站点打开前，至少需要配置一个受信任 Origin。' };
        }

        saveUserDesktopConfig(app, {
            mode,
            remoteUrl,
            allowExternalOpen,
            allowedExternalOrigins,
            ...(stealthSecret !== undefined ? { stealthSecret } : {})
        });

        if (stealthSecret !== undefined) {
            process.env.PIVOT_STEALTH_SECRET = stealthSecret;
        }

        const nextConfig = loadDesktopConfig(app);
        setRuntimeConfig(nextConfig);
        await onConfigSaved(nextConfig);
        return { success: true };
    });

    function isServerConfigSender(webContents) {
        return Boolean(serverConfigWindow && !serverConfigWindow.isDestroyed() && webContents === serverConfigWindow.webContents);
    }

    return {
        showServerConfigDialog,
        isServerConfigSender
    };
}

module.exports = {
    createServerConfigController
};
