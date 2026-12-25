'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chooseLocalBrowserAuthorization, sanitizeLocalBrowserGrant } = require('./local-browser-authorization');
const { writeJsonAtomic } = require('./atomic-json');
const { readWatchFile, watchAuthorizedDirectory } = require('./ocr-watch-directory');

const LOCAL_AUTH_TYPES = new Set(['local_database', 'local_report_dir', 'local_browser', 'local_desktop_control', 'local_ocr_watch_dir']);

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

function localPathHint(resourcePath) {
    const base = path.basename(resourcePath || '');
    const parent = path.basename(path.dirname(resourcePath || ''));
    return !base ? '' : (parent ? path.join(parent, base) : base);
}

function normalizeLocalAuthorizationStore(value) {
    const grants = value && typeof value.grants === 'object' && value.grants ? value.grants : {};
    return { version: 1, grants };
}

function sanitizeLocalGrant(type, grant) {
    if (!grant || typeof grant !== 'object') return { type, authorized: false };
    if (type === 'local_browser') {
        return sanitizeLocalBrowserGrant(grant, os.hostname());
    }
    if (type === 'local_desktop_control') {
        const activationId = typeof grant.activationId === 'string' && /^[a-f0-9]{32}$/.test(grant.activationId)
            ? grant.activationId
            : crypto.createHash('sha256').update(JSON.stringify(grant)).digest('hex').slice(0, 32);
        return {
            type, authorized: true, resourceKind: 'desktop_application', activationId, label: grant.label || '已授权桌面应用',
            windowTitle: String(grant.windowTitle || '').slice(0, 240), processName: String(grant.processName || '').slice(0, 160),
            provider: grant.provider || 'desktop', deviceName: grant.deviceName || os.hostname(),
            grantedAt: grant.grantedAt || '', updatedAt: grant.updatedAt || grant.grantedAt || ''
        };
    }
    return {
        type,
        authorized: true,
        resourceKind: grant.resourceKind || 'local_resource',
        label: grant.label || localPathHint(grant.path) || '已授权资源',
        pathHint: localPathHint(grant.path),
        provider: grant.provider || 'desktop',
        deviceName: grant.deviceName || os.hostname(),
        grantedAt: grant.grantedAt || '',
        updatedAt: grant.updatedAt || grant.grantedAt || ''
    };
}

function assertLocalAuthorizationType(type) {
    if (!LOCAL_AUTH_TYPES.has(type)) throw new Error('不支持的本机授权类型。');
}

function createLocalAuthorizationManager(options = {}) {
    const app = options.app;
    const dialog = options.dialog;
    const getMainWindow = typeof options.getMainWindow === 'function' ? options.getMainWindow : () => null;
    const onOutput = options.onLocalOutput;
    const getRuntimeConfig = typeof options.getRuntimeConfig === 'function' ? options.getRuntimeConfig : () => null;
    let ocrWatchStop = null;
    let browserSessions;
    let desktopController;
    let browserController = new AbortController();
    function endBrowsing() {
        browserController.abort();
        browserController = new AbortController();
        return browserSessions?.closeAll();
    }
    function closeSessions() {
        desktopController?.abort();
        return endBrowsing();
    }
    async function confirmLocal(message, detail, signal) {
        signal?.throwIfAborted();
        return (await dialog.showMessageBox(getMainWindow() || undefined, {
            type: 'question', title: '确认本机操作', message, detail, signal, buttons: ['确认', '取消'], defaultId: 1, cancelId: 1, noLink: true
        })).response === 0;
    }

    function getUserDataPath() {
        return typeof app?.getPath === 'function' ? app.getPath('userData') : process.cwd();
    }

    function localAuthorizationFilePath() {
        return path.join(getUserDataPath(), 'local-authorizations.json');
    }

    function readLocalAuthorizations() {
        return normalizeLocalAuthorizationStore(readJson(localAuthorizationFilePath()));
    }

    function writeLocalAuthorizations(value) {
        writeJson(localAuthorizationFilePath(), normalizeLocalAuthorizationStore(value));
    }

    function configureLocalAuthorizationEnvironment() {
        const userData = getUserDataPath();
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
        if (changed) writeJson(secretsPath, secrets);

        process.env.PIVOT_DESKTOP = 'true';
        process.env.PIVOT_LOCAL_AUTHORIZATIONS_FILE = localAuthorizationFilePath();
        process.env.NODE_ENV = process.env.NODE_ENV || 'production';
        process.env.JWT_SECRET = process.env.JWT_SECRET || secrets.jwtSecret;
        process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || secrets.dataEncryptionKey;
        process.env.DATA_DIR = process.env.DATA_DIR || path.join(userData, 'data');
        process.env.PIVOT_UPLOAD_DIR = process.env.PIVOT_UPLOAD_DIR || path.join(userData, 'uploads');
        process.env.PIVOT_ANALYSIS_DIR = process.env.PIVOT_ANALYSIS_DIR || path.join(userData, 'data', 'analysis');
        process.env.LOG_DIR = process.env.LOG_DIR || path.join(userData, 'logs');
    }

    function buildLocalAuthorizationStatus() {
        configureLocalAuthorizationEnvironment();
        const store = readLocalAuthorizations();
        const runtimeConfig = getRuntimeConfig();
        return {
            available: true,
            provider: 'desktop',
            mode: runtimeConfig && runtimeConfig.mode ? runtimeConfig.mode : 'unknown',
            deviceName: os.hostname(),
            supportedTypes: Array.from(LOCAL_AUTH_TYPES),
            grants: {
                local_database: sanitizeLocalGrant('local_database', store.grants.local_database),
                local_report_dir: sanitizeLocalGrant('local_report_dir', store.grants.local_report_dir),
                local_browser: sanitizeLocalGrant('local_browser', store.grants.local_browser),
                local_desktop_control: sanitizeLocalGrant('local_desktop_control', store.grants.local_desktop_control),
                local_ocr_watch_dir: sanitizeLocalGrant('local_ocr_watch_dir', store.grants.local_ocr_watch_dir)
            },
            message: '桌面客户端已就绪，本机授权信息仅保存在当前设备。'
        };
    }

    function showLocalAuthorizationDialog(dialogOptions) {
        const mainWindow = getMainWindow();
        return mainWindow && !mainWindow.isDestroyed()
            ? dialog.showOpenDialog(mainWindow, dialogOptions)
            : dialog.showOpenDialog(dialogOptions);
    }

    async function chooseLocalAuthorizationTarget(type, chooseOptions = {}) {
        assertLocalAuthorizationType(type);
        const now = new Date().toISOString();
        if (type === 'local_browser') {
            return await chooseLocalBrowserAuthorization(chooseOptions, {
                showDialog: showLocalAuthorizationDialog,
                readStore: readLocalAuthorizations,
                platform: process.platform,
                deviceName: os.hostname()
            });
        }
        if (type === 'local_desktop_control') {
            const windowTitle = String(chooseOptions.windowTitle || '').trim().slice(0, 240);
            const processName = String(chooseOptions.processName || '').trim().slice(0, 160);
            if (!windowTitle || !processName || /[\u0000-\u001f]/.test(windowTitle) || /[\u0000-\u001f\\/]/.test(processName)) {
                throw new Error('桌面控制授权需要指定有效的当前应用窗口标题和进程名（不能包含路径分隔符或控制字符）。');
            }
            return {
                resourceKind: 'desktop_application', activationId: crypto.randomBytes(16).toString('hex'),
                label: String(chooseOptions.label || processName).slice(0, 160), windowTitle, processName,
                provider: 'desktop', deviceName: os.hostname(), grantedAt: now, updatedAt: now
            };
        }
        if (type === 'local_ocr_watch_dir') {
            const result = await showLocalAuthorizationDialog({ title: '选择文字识别监控目录', properties: ['openDirectory'] });
            if (result.canceled || !result.filePaths?.[0]) return null;
            const selectedPath = path.resolve(result.filePaths[0]);
            return { resourceKind: 'ocr_watch_directory', label: path.basename(selectedPath) || '文字识别监控目录', path: selectedPath, provider: 'desktop', deviceName: os.hostname(), grantedAt: now, updatedAt: now };
        }
        if (type === 'local_database') {
            const result = await showLocalAuthorizationDialog({
                title: '选择本机 SQLite 数据库文件',
                properties: ['openFile'],
                filters: [{ name: 'SQLite 数据库', extensions: ['sqlite', 'sqlite3', 'db'] }]
            });
            if (result.canceled || !result.filePaths || !result.filePaths[0]) return null;
            const selectedPath = result.filePaths[0];
            return {
                resourceKind: 'sqlite_file',
                label: path.basename(selectedPath) || '本机 SQLite 数据库',
                path: selectedPath,
                provider: 'desktop',
                deviceName: os.hostname(),
                grantedAt: now,
                updatedAt: now
            };
        }
        const result = await showLocalAuthorizationDialog({
            title: '选择本机报表目录',
            properties: ['openDirectory']
        });
        if (result.canceled || !result.filePaths || !result.filePaths[0]) return null;
        const selectedPath = result.filePaths[0];
        return {
            resourceKind: 'report_directory',
            label: path.basename(selectedPath) || '本机报表目录',
            path: selectedPath,
            provider: 'desktop',
            deviceName: os.hostname(),
            grantedAt: now,
            updatedAt: now
        };
    }

    async function grantLocalAuthorization(type, grantOptions = {}) {
        const grant = await chooseLocalAuthorizationTarget(type, grantOptions);
        if (!grant) return { canceled: true, status: buildLocalAuthorizationStatus() };
        const store = readLocalAuthorizations();
        store.grants[type] = grant;
        writeLocalAuthorizations(store);
        if (type === 'local_browser') void endBrowsing();
        if (type === 'local_desktop_control') desktopController?.abort();
        if (type === 'local_ocr_watch_dir') ensureOcrWatchDirectory();
        return { canceled: false, status: buildLocalAuthorizationStatus() };
    }

    function revokeLocalAuthorization(type) {
        assertLocalAuthorizationType(type);
        const store = readLocalAuthorizations();
        delete store.grants[type];
        writeLocalAuthorizations(store);
        if (type === 'local_browser') void endBrowsing();
        if (type === 'local_desktop_control') desktopController?.abort();
        if (type === 'local_ocr_watch_dir' && ocrWatchStop) {
            ocrWatchStop();
            ocrWatchStop = null;
        }
        return buildLocalAuthorizationStatus();
    }

    function ensureOcrWatchDirectory() {
        if (ocrWatchStop) return;
        const grant = readLocalAuthorizations().grants.local_ocr_watch_dir;
        if (!grant?.path) return;
        try {
            ocrWatchStop = watchAuthorizedDirectory(grant, fileName => {
                const mainWindow = getMainWindow();
                if (!mainWindow || mainWindow.isDestroyed()) return;
                mainWindow.webContents.send('pivot-ocr-watch:file', { fileName: String(fileName).slice(0, 255), directoryName: path.basename(grant.path) });
            });
        } catch (_) { ocrWatchStop = null; }
    }

    async function executeLocalMcpTool(payload = {}, { connectorTask = false } = {}) {
        configureLocalAuthorizationEnvironment();
        const toolName = String(payload.toolName || payload.name || '').trim();
        if (toolName === 'ocr.watch.read') {
            const grant = readLocalAuthorizations().grants.local_ocr_watch_dir;
            if (!grant?.path) throw new Error('尚未授权文字识别监控目录。');
            return { action: toolName, file: await readWatchFile(grant, payload.input?.fileName) };
        }
        if (/^browser\./.test(toolName)) {
            const type = 'local_browser';
            const grant = readLocalAuthorizations().grants[type];
            const input = payload.input || {};
            const scoped = input.sessionId !== undefined || input.tabId !== undefined
                || require('../server/services/local-interactive-tools').browserActions.includes(toolName) || toolName === 'browser.click';
            if (scoped && (!connectorTask || !input.sessionOwner || !input.runId || !payload.check)) {
                throw new Error('请通过当前已审批的本机任务执行。');
            }
            const browserSignal = browserController.signal;
            const combined = payload.signal ? AbortSignal.any([browserSignal, payload.signal]) : browserSignal;
            const check = async () => {
                combined?.throwIfAborted();
                if (connectorTask && input.activationId) await payload.check();
                combined?.throwIfAborted();
                if (!grant || JSON.stringify(readLocalAuthorizations().grants[type]) !== JSON.stringify(grant)
                    || input.activationId && sanitizeLocalGrant(type, grant).activationId !== input.activationId) {
                    throw new Error('本机授权已变化，请重新确认。');
                }
            };
            await check();
            const options = { toolName, input, grant, check, signal: combined, onOutput,
                choose: async settings => {
                    await check();
                    const selected = await showLocalAuthorizationDialog(settings);
                    await check();
                    if (settings.properties.includes('openDirectory') && selected.filePaths?.[0]) {
                        const actual = await fs.promises.realpath(selected.filePaths[0]);
                        const base = await fs.promises.realpath(getUserDataPath());
                        const relative = path.relative(base, actual);
                        if (!relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
                            throw new Error('请在客户端配置目录以外选择保存位置。');
                        }
                    }
                    return selected;
                } };
            if (toolName === 'browser.start' || input.sessionId !== undefined) {
                browserSessions ||= require('./local-browser-sessions').createBrowserSessions();
                return browserSessions.run({ ...options, profileRoot: getUserDataPath(),
                    confirmAction: details => confirmLocal(details.message, details.browser + '\n' + details.url, details.signal) });
            }
            const { runLocalBrowserTask } = require('./local-browser-automation');
            const mainWindow = getMainWindow();
            return await runLocalBrowserTask({
                toolName, signal: combined,
                input: payload.input && typeof payload.input === 'object' ? payload.input : {},
                grant,
                profileRoot: path.join(getUserDataPath(), 'browser-automation-profiles'),
                confirmAction: async details => {
                    const response = await dialog.showMessageBox(mainWindow || undefined, {
                        type: 'question',
                        signal: combined,
                        title: String(details.title || '确认本机浏览器操作'),
                        message: String(details.message || '确认继续？'),
                        detail: [details.browser || '浏览器', details.url, details.target && JSON.stringify(details.target)].filter(Boolean).join('\n'),
                        buttons: ['继续', '取消'],
                        defaultId: 1,
                        cancelId: 1,
                        noLink: true
                    });
                    if (response.response === 0) await check();
                    return response.response === 0;
                }
            });
        }
        if (/^desktop\./.test(toolName)) {
            const control = require('./local-desktop-control');
            const runLocalDesktopControlTask = options.runLocalDesktopControlTask || control.runLocalDesktopControlTask;
            const grant = readLocalAuthorizations().grants.local_desktop_control;
            const grantSnapshot = JSON.stringify(grant || null);
            const expectedActivation = sanitizeLocalGrant('local_desktop_control', grant).activationId;
            const input = payload.input && typeof payload.input === 'object' ? payload.input : {};
            const mainWindow = getMainWindow();
            if (desktopController) {
                throw Object.assign(new Error('本机正在处理另一个桌面应用操作，请稍后重试。'), { code: 'LOCAL_DESKTOP_CONTROL_BUSY', status: 409 });
            }
            desktopController = new AbortController();
            const signal = payload.signal instanceof AbortSignal ? AbortSignal.any([payload.signal, desktopController.signal]) : desktopController.signal;
            const assertAuthorization = async () => {
                const current = readLocalAuthorizations().grants.local_desktop_control;
                if (JSON.stringify(current || null) !== grantSnapshot
                    || (input.activationId && expectedActivation !== input.activationId)) {
                    throw Object.assign(new Error('本机桌面应用授权已变化，请重新授权后操作。'), { code: 'LOCAL_DESKTOP_CONTROL_GRANT_CHANGED', status: 403 });
                }
                if (connectorTask && payload.check) await payload.check();
                if (JSON.stringify(readLocalAuthorizations().grants.local_desktop_control || null) !== grantSnapshot) {
                    throw Object.assign(new Error('本机桌面应用授权已变化，请重新授权后操作。'), { code: 'LOCAL_DESKTOP_CONTROL_GRANT_CHANGED', status: 403 });
                }
            };
            try {
                return await runLocalDesktopControlTask({
                    toolName,
                    input,
                    grant,
                    signal,
                    assertAuthorization,
                    confirmAction: async details => {
                        const response = await dialog.showMessageBox(mainWindow || undefined, {
                            type: 'warning', title: String(details.title || '确认原生桌面应用操作'),
                            message: String(details.message || '确认继续？'),
                            detail: `${details.windowTitle || details.application || ''}\n${details.target?.name || details.target?.automationId || ''}${details.text ? '\n填写内容：' + details.text : ''}`.slice(0, 4600) +
                                `\n继续后请切回授权窗口并保持在前台，最多等待 ${control.DESKTOP_FOREGROUND_WAIT_MS / 1000} 秒。`,
                            buttons: ['继续', '取消'], defaultId: 1, cancelId: 1, noLink: true,
                            signal
                        });
                        return response.response === 0;
                    }
                });
            } finally { desktopController = null; }
        }
        if (!/^(db|reports)\./.test(toolName)) {
            const err = new Error('不支持的本机 MCP 工具。');
            err.status = 400;
            throw err;
        }
        const input = payload.input && typeof payload.input === 'object' ? payload.input : {};
        const { executeLocalDeviceMcpTool } = require('../server/services/local-device-mcp');
        return executeLocalDeviceMcpTool(toolName, input, null);
    }

    return {
        LOCAL_AUTH_TYPES,
        closeSessions,
        requireInspection: (input, result) => browserSessions?.requireInspection(input, result),
        sessionList: () => browserSessions?.list() || [],
        endSession: id => browserSessions?.close(id),
        focusSession: id => browserSessions.focus(id),
        buildLocalAuthorizationStatus,
        chooseLocalAuthorizationTarget,
        configureLocalAuthorizationEnvironment,
        executeLocalMcpTool,
        grantLocalAuthorization,
        localAuthorizationFilePath,
        readLocalAuthorizations,
        revokeLocalAuthorization,
        ensureOcrWatchDirectory,
        showLocalAuthorizationDialog,
        writeLocalAuthorizations
    };
}

module.exports = {
    LOCAL_AUTH_TYPES,
    createLocalAuthorizationManager,
    normalizeLocalAuthorizationStore,
    sanitizeLocalGrant
};
