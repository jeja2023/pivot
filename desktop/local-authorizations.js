'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chooseLocalBrowserAuthorization, sanitizeLocalBrowserGrant } = require('./local-browser-authorization');
const { registry, projectList, projectEnvironment, chooseProject, saveProject } = require('./workspace-registry');
const { writeJsonAtomic } = require('./atomic-json');
const { readWatchFile, watchAuthorizedDirectory } = require('./ocr-watch-directory');

const LOCAL_AUTH_TYPES = new Set(['local_database', 'local_report_dir', 'local_browser', 'local_blender', 'local_workspace', 'local_desktop_control', 'local_ocr_watch_dir']);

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
    const store = { version: 1, grants };
    if (Array.isArray(value?.workspaceProjects)) store.workspaceProjects = value.workspaceProjects.filter(item => item?.path && item.projectId);
    registry(store);
    return store;
}

function sanitizeLocalGrant(type, grant) {
    if (!grant || typeof grant !== 'object') return { type, authorized: false };
    if (type === 'local_blender') {
        const metadata = [1, 2].includes(grant.adapterVersion) &&
            require('../server/services/local-blender-tools').blenderGrant({ ...grant, adapterVersion: 2, booleanVersion: 1 });
        return { type, authorized: !!metadata, ...metadata, label: 'Blender', grantedAt: grant.grantedAt };
    }
    if (type === 'local_browser') {
        return sanitizeLocalBrowserGrant(grant, os.hostname());
    }
    if (type === 'local_workspace') {
        return {
            type, authorized: true, resourceKind: 'git_workspace', editVersion: 2, checkVersion: 2, projectVersion: 3,
            projectId: grant.projectId, activationId: grant.activationId,
            label: grant.label || localPathHint(grant.path) || '已授权 Git 工作区', pathHint: localPathHint(grant.path),
            provider: grant.provider || 'desktop', deviceName: grant.deviceName || os.hostname(),
            gitProvider: ['github_cli', 'gitlab_cli'].includes(grant.gitProvider) ? grant.gitProvider : 'none',
            grantedAt: grant.grantedAt || '', updatedAt: grant.updatedAt || grant.grantedAt || '',
            autoVersion: 1
        };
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
    let blenderController;
    let desktopController;
    const timed = require('../server/services/workspace-auto-authorization');
    let automatic;
    let timedRevision = 0;
    let expiry;
    const timedControllers = new Set();
    function revokeTimed() {
        timedRevision++;
        automatic = null;
        clearTimeout(expiry);
        for (const controller of timedControllers) controller.abort();
        timedControllers.clear();
    }
    let browserController = new AbortController();
    function endBrowsing() {
        browserController.abort();
        browserController = new AbortController();
        return browserSessions?.closeAll();
    }
    function closeSessions() {
        revokeTimed();
        blenderController?.abort();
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

    function buildLocalAuthorizationStatus({ includeProjects = true } = {}) {
        configureLocalAuthorizationEnvironment();
        const store = readLocalAuthorizations();
        const runtimeConfig = getRuntimeConfig();
        return {
            available: true,
            provider: 'desktop',
            mode: runtimeConfig && runtimeConfig.mode ? runtimeConfig.mode : 'unknown',
            deviceName: os.hostname(),
            supportedTypes: Array.from(LOCAL_AUTH_TYPES),
            ...(includeProjects ? { workspaceRegistry: projectList(store, app?.isPackaged) } : {}),
            grants: {
                local_database: sanitizeLocalGrant('local_database', store.grants.local_database),
                local_report_dir: sanitizeLocalGrant('local_report_dir', store.grants.local_report_dir),
                local_blender: sanitizeLocalGrant('local_blender', store.grants.local_blender),
                local_browser: sanitizeLocalGrant('local_browser', store.grants.local_browser),
                local_workspace: { ...sanitizeLocalGrant('local_workspace', store.grants.local_workspace),
                    ...(!includeProjects && timed.normalizeGrant(automatic) ? { automaticAuthorization: automatic } : {}) },
                local_desktop_control: sanitizeLocalGrant('local_desktop_control', store.grants.local_desktop_control),
                local_ocr_watch_dir: sanitizeLocalGrant('local_ocr_watch_dir', store.grants.local_ocr_watch_dir)
            },
            message: '桌面客户端已就绪，本机授权信息仅保存在当前设备。'
        };
    }

    // 渲染页仅提交编号。归属、测试与独立审查证据由主进程通过当前登录会话直接取得。
    async function workspacePanel(input, editor) {
        const { projectId, activationId, runId, worktreeName, action } = input || {};
        const grant = readLocalAuthorizations().grants.local_workspace;
        const changed = () => new Error('授权或任务已变化，请同步本机项目后重试。');
        if (!grant?.path || !activationId || grant.projectId !== projectId || grant.activationId !== activationId
            || !/^[a-f0-9]{32}$/.test(projectId) || !/^[a-f0-9]{32}$/.test(activationId)) throw changed();
        if (!['overview','receipt'].includes(action) && (!/^[\w-]{1,128}$/.test(runId || '') || !/^[\w][\w.-]{0,63}$/.test(worktreeName || ''))) throw changed();
        const scope = item => JSON.stringify([item?.path, item?.activationId, item?.projectId, item?.image, item?.gitProvider,
            item?.requiredTest, worktreeName ? item?.managedWorktrees?.[worktreeName] : item?.managedWorktrees]);
        const current = () => { if (scope(readLocalAuthorizations().grants.local_workspace) !== scope(grant)) throw changed(); };
        const route = '/api/apps/code-workspace/projects/' + projectId;
        const request = async () => {
            const response = await options.workspaceRequest({ path: route + '/overview', query: action === 'overview'
                ? { page: input.page, sessionId: input.sessionId, runId: input.runId } : { runId } });
            current();
            const data = response.data;
            if (response.status !== 200 || data?.deviceId !== options.deviceId() || data.projectId !== projectId
                || data.activationId !== activationId) throw changed();
            return data;
        };
        const panel = require('./workspace-project-dashboard');
        if (action === 'overview') {
            const revision = timedRevision;
            const data = await request();
            const live = revision === timedRevision && timed.normalizeGrant(automatic);
            if (live && (!data.trial || live.userId !== data.actor || data.grantEpoch !== live.epoch ||
                live.sessionId === input.sessionId && data.activeGrant !== live.id)) revokeTimed();
            if (automatic && live && data.trial && live.userId === data.actor && live.sessionId === input.sessionId && live.activationId === activationId) {
                data.authorization = { expires: live.expires, worktreeName: live.worktreeName, paths: live.paths, commands: live.commands };
            }
            return panel.buildWorkspaceProjectDashboard(grant, data, current);
        }
        const recheck = async () => {
            const task = (await request()).tasks.find(item => item.id === runId);
            if (!task) throw changed();
            return task;
        };
        const audit = async (operation, state) => {
            const response = await options.workspaceRequest({ path: route + '/actions', method: 'POST', body: { runId, action: operation, state } });
            if (response.status !== 200) throw new Error('交付审计无法确认，请先核对本机和远程结果。');
        };
        if (action === 'receipt') {
            if (typeof runId !== 'string' || !/^[\w-]{1,128}$/.test(runId)) throw changed();
            const task = await recheck();
            const operation = task.pendingOperation;
            if (!operation?.id || !task.sameActivation) throw new Error('未找到待核对操作，请刷新任务或查看原始检查点。');
            const entry = operation.saved ? {} : await require('./workspace-operation-receipts').journal().find(operation.id, task, grant);
            if (!entry) throw new Error('未找到完整的本机回执，请从任务详情人工核对。');
            current();
            const reply = await options.workspaceRequest({ method: 'POST', path: '/api/apps/code-workspace/turns/' + runId + '/receipt',
                body: { ...entry, id: operation.id } });
            if (reply.status !== 200) throw new Error('暂时无法确认回执，已保留工作树，请稍后刷新或人工核对。');
            return { recovered: true };
        }
        if (action === 'revoke') {
            const previous = automatic;
            revokeTimed();
            try {
                await options.syncWorkspace?.();
                await audit('revoke', 'completed');
            } catch (_) {
                throw new Error('本机已停用自动授权，服务端未确认，请同步设备并核对在途操作。');
            }
            return { revoked: Boolean(previous) };
        }
        if (action === 'authorize') {
            // 其他窗口撤销、重新申请或退出后，旧对话框的确认不得重新激活授权。
            const revision = ++timedRevision;
            const assertPending = () => { current(); if (revision !== timedRevision) throw changed(); };
            const before = await request();
            assertPending();
            const task = before.tasks.find(t => t.id === runId && t.mode && t.sameActivation);
            if (!before.trial || !task || task.sessionId !== input.sessionId || !task.owner ||
                grant.managedWorktrees?.[worktreeName]?.owner !== task.owner || ![10, 30, 60].includes(input.minutes)) throw changed();
            const next = timed.normalizeGrant({ version: 1, epoch: before.grantEpoch ?? 0, id: crypto.randomBytes(16).toString('hex'), userId: before.actor,
                projectId, deviceId: before.deviceId, activationId, sessionId: task.sessionId, owner: task.owner, worktreeName,
                paths: input.paths, commands: input.commands, create: input.create, expires: Date.now() + input.minutes * 60000 });
            if (!next) throw new Error('请填写确切文件路径或受控测试命令及参数。');
            const accepted = await confirmLocal('允许在此对话中限时执行？', [
                grant.label + ' · ' + worktreeName + ' · ' + task.sessionTitle, '有效至 ' + new Date(next.expires).toLocaleTimeString(),
                '源码片段、差异和诊断可能发给所选模型。可随时在输入框撤销。',
                (next.create ? '允许新建和修改' : '允许修改已有文件') + '（不含删除和改名）', ...next.paths,
                '离线测试', ...next.commands.map(cmd => JSON.stringify(cmd))].join('\n'));
            if (!accepted) return { canceled: true };
            assertPending();
            const latest = await request();
            assertPending();
            if (!latest.trial || latest.grantEpoch !== before.grantEpoch || latest.actor !== before.actor || !latest.tasks.some(item => item.id === runId && item.sameActivation && item.mode &&
                item.sessionId === next.sessionId && item.owner === next.owner) || !timed.normalizeGrant(next)) throw changed();
            await audit('authorize', 'confirmed');
            assertPending();
            revokeTimed();
            automatic = next;
            expiry = setTimeout(revokeTimed, Math.max(0, next.expires - Date.now()));
            expiry.unref?.();
            try { await options.syncWorkspace(); if (automatic !== next) throw changed(); }
            catch (_) { if (automatic === next) revokeTimed(); throw changed(); }
            return { expires: next.expires };
        }
        const remove = async () => {
            current();
            const store = readLocalAuthorizations();
            delete store.grants.local_workspace.managedWorktrees[worktreeName];
            writeLocalAuthorizations(store);
        };
        const task = await recheck();
        const result = await panel.workspaceAction(input, { grant, task, current, recheck, audit, remove,
            editor, confirm: confirmLocal, folder: getUserDataPath() });
        if (action !== 'readiness' || !task.sameActivation || !result.summary) return result;
        const deviceId = options.deviceId();
        const response = await options.workspaceRequest({ method: 'POST', path: '/api/agents/local-devices/challenge',
            body: { purpose: 'connector', deviceId } });
        const nonce = response.data?.nonce;
        if (!nonce) throw changed();
        current();
        const summary = result.summary.slice(0, 1400);
        const payload = JSON.stringify(['workspace-readiness-v1', nonce, deviceId, projectId, activationId, task.sessionId, worktreeName, runId, summary]);
        const signature = require('./delivery/device-identity').signPayload(payload);
        return { proof: { nonce, signature, runId, summary } };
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
        if (type === 'local_blender') {
            return require('./local-blender').chooseBlender(showLocalAuthorizationDialog, confirmLocal, getUserDataPath());
        }
        if (type === 'local_browser') {
            return await chooseLocalBrowserAuthorization(chooseOptions, {
                showDialog: showLocalAuthorizationDialog,
                readStore: readLocalAuthorizations,
                platform: process.platform,
                deviceName: os.hostname()
            });
        }
        if (type === 'local_workspace') {
            return chooseProject(chooseOptions, {
                readStore: readLocalAuthorizations, choose: showLocalAuthorizationDialog,
                confirm: async (title, detail) => (await dialog.showMessageBox(getMainWindow() || undefined, {
                    type: 'question', title, message: title, detail, buttons: ['确认', '取消'], defaultId: 1, cancelId: 1, noLink: true
                })).response === 0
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
        const projectScope = store => JSON.stringify(registry(store).map(grant => [grant.projectId, grant.activationId]));
        const before = type === 'local_workspace' ? projectScope(readLocalAuthorizations()) : null;
        const grant = await chooseLocalAuthorizationTarget(type, grantOptions);
        if (!grant) return { canceled: true, status: buildLocalAuthorizationStatus() };
        const store = readLocalAuthorizations();
        if (type === 'local_workspace') {
            if (before !== projectScope(store)) throw new Error('项目授权已变化，请刷新后重试。');
            revokeTimed();
            saveProject(store, grant);
        } else store.grants[type] = grant;
        writeLocalAuthorizations(store);
        if (type === 'local_browser') void endBrowsing();
        if (type === 'local_blender') blenderController?.abort();
        if (type === 'local_desktop_control') desktopController?.abort();
        if (type === 'local_ocr_watch_dir') ensureOcrWatchDirectory();
        return { canceled: false, status: buildLocalAuthorizationStatus() };
    }

    function revokeLocalAuthorization(type) {
        assertLocalAuthorizationType(type);
        const store = readLocalAuthorizations();
        delete store.grants[type];
        if (type === 'local_workspace') { revokeTimed(); delete store.workspaceProjects; }
        writeLocalAuthorizations(store);
        if (type === 'local_browser') void endBrowsing();
        if (type === 'local_blender') blenderController?.abort();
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
        if (/^(browser|blender)\./.test(toolName)) {
            const type = toolName.startsWith('blender.') ? 'local_blender' : 'local_browser';
            const grant = readLocalAuthorizations().grants[type];
            const input = payload.input || {};
            const scoped = type === 'local_blender' || input.sessionId !== undefined || input.tabId !== undefined
                || require('../server/services/local-interactive-tools').browserActions.includes(toolName) || toolName === 'browser.click';
            if (scoped && (!connectorTask || !input.sessionOwner || !input.runId || !payload.check)) {
                throw new Error('请通过当前已审批的本机任务执行。');
            }
            const browserSignal = type === 'local_browser' ? browserController.signal : null;
            const combined = browserSignal && payload.signal ? AbortSignal.any([browserSignal, payload.signal]) : browserSignal || payload.signal;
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
            const options = { toolName, input, grant, check, signal: combined, onOutput, onStage: payload.onStage,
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
            if (type === 'local_blender') {
                if (blenderController) throw new Error('本机正在处理另一个 Blender 操作，请稍后重试。');
                blenderController = new AbortController();
                const signal = payload.signal ? AbortSignal.any([payload.signal, blenderController.signal]) : blenderController.signal;
                try {
                    return await require('./local-blender').runBlender({ ...options, grant: { ...grant, adapterVersion: 2, booleanVersion: 1 }, signal, confirm: (message, detail) => confirmLocal(message, detail, signal), tempRoot: getUserDataPath() });
                } catch (error) {
                    if (input.still && Object.hasOwn(require('../server/services/blender-still').failures, error.code)) throw error;
                    if (!error.code && /^[\u4e00-\u9fff]/.test(error.message)) throw error;
                    throw new Error('Blender 操作未完成，请核对版本、授权和文件后重试。');
                } finally { blenderController = null; }
            }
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
        if (/^workspace\./.test(toolName)) {
            // 工作树归属和审查回执只能来自主进程领取的任务。渲染进程传入的同名字段不构成授权。
            if (!connectorTask || (toolName === 'workspace.git_merge' && (!payload.input?.delivery || !payload.input?.workspaceOwner))
                || (['workspace.patch', 'workspace.git_commit'].includes(toolName) && !payload.input?.worktreeName)) {
                throw Object.assign(new Error('请通过已授权的智能体工作区任务执行，并确认服务端和桌面端均已更新。'),
                    { code: 'LOCAL_WORKSPACE_CONNECTOR_REQUIRED', status: 403 });
            }
            const { runLocalWorkspaceTask } = require('./local-workspace-automation');
            const grant = readLocalAuthorizations().grants.local_workspace;
            if (!grant?.projectId || grant.projectId !== payload.input?.workspaceProjectId || grant.activationId !== payload.input?.workspaceActivationId) {
                throw Object.assign(new Error('代码工作区授权已变化，请切回原项目并等待设备同步后重试。'), { code: 'LOCAL_WORKSPACE_PROJECT_CHANGED', status: 409 });
            }
            const mainWindow = getMainWindow();
            // 另一棵工作树的登记不改变当前权限，但授权和本次目标在确认前后必须一致。
            const target = payload.input?.worktreeName || payload.input?.name || payload.input?.delivery?.worktreeName;
            const scope = value => JSON.stringify([value?.projectId, value?.activationId, value?.path, value?.image, value?.requiredTest, value?.grantedAt, value?.gitProvider, value?.managedWorktrees?.[target]]);
            const input = payload.input;
            const automaticId = input.automaticId;
            const validateTimed = () => {
                if (automaticId && (!payload.check || !input.workspaceTurnRevision || !input.workspaceOperation || automatic?.id !== automaticId ||
                    !timed.matches(automatic, { userId: input.workspaceActor, deviceId: options.deviceId(), sessionId: input.workspaceSession,
                        projectId: grant.projectId, activationId: grant.activationId, owner: input.workspaceOwner, worktreeName: target }, toolName, input))) {
                    throw new Error('自动授权已失效，请在原项目重新确认。');
                }
            };
            const assertAuthorization = () => {
                validateTimed();
                if (scope(readLocalAuthorizations().grants.local_workspace) !== scope(grant)) {
                    throw new Error('代码工作区授权已变化，请重新核对授权和当前工作树。');
                }
            };
            await payload.check?.();
            assertAuthorization();
            const controller = automaticId ? new AbortController() : null;
            if (controller) timedControllers.add(controller);
            const result = await runLocalWorkspaceTask({
                toolName,
                input: payload.input && typeof payload.input === 'object' ? payload.input : {},
                grant,
                env: projectEnvironment(grant, app?.isPackaged),
                signal: controller ? AbortSignal.any([controller.signal, ...(payload.signal ? [payload.signal] : [])]) : payload.signal,
                recheckOperation: input.workspaceTurnRevision ? payload.check : null,
                assertAuthorization,
                onManagedWorktreeCreated: async record => {
                    assertAuthorization();
                    const store = readLocalAuthorizations();
                    const current = store.grants.local_workspace;
                    if (!current?.path || path.resolve(current.path) !== path.resolve(grant?.path || '')) throw new Error('代码工作区授权已变化，拒绝登记工作树。');
                    const managedWorktrees = current.managedWorktrees && typeof current.managedWorktrees === 'object' ? current.managedWorktrees : {};
                    managedWorktrees[record.name] = { ...record, createdAt: new Date().toISOString() };
                    current.managedWorktrees = managedWorktrees;
                    current.updatedAt = new Date().toISOString();
                    store.grants.local_workspace = current;
                    writeLocalAuthorizations(store);
                },
                onManagedWorktreeRemoved: async record => {
                    assertAuthorization();
                    const store = readLocalAuthorizations();
                    const current = store.grants.local_workspace;
                    if (!current?.path || path.resolve(current.path) !== path.resolve(grant?.path || '')) throw new Error('代码工作区授权已变化，拒绝移除工作树登记。');
                    const managedWorktrees = current.managedWorktrees && typeof current.managedWorktrees === 'object' ? current.managedWorktrees : {};
                    delete managedWorktrees[record.name];
                    current.managedWorktrees = managedWorktrees;
                    current.updatedAt = new Date().toISOString();
                    store.grants.local_workspace = current;
                    writeLocalAuthorizations(store);
                },
                confirmAction: async details => {
                    if (automaticId) {
                        await payload.check();
                        assertAuthorization();
                        return true;
                    }
                    const response = await dialog.showMessageBox(mainWindow || undefined, {
                        type: 'warning', title: String(details.title || '确认本机代码工作区操作'),
                        message: String(details.message || '确认继续？'),
                        detail: `${details.workspace || '代码工作区'}\n${Array.isArray(details.files) ? details.files.join('\n') : ''}`,
                        buttons: ['继续', '取消'], defaultId: 1, cancelId: 1, noLink: true,
                        ...(payload.signal ? { signal: payload.signal } : {})
                    });
                    if (response.response === 0) { await payload.check?.(); assertAuthorization(); }
                    return response.response === 0;
                }
            }).finally(() => timedControllers.delete(controller));
            if (options.signWorkspaceReceipt && input.workspaceCheckpoint) {
                try { await require('./workspace-operation-receipts').journal().save(input, result, options.signWorkspaceReceipt); }
                catch (_) { /* 本机归档失败仍须向主服务报告真实执行结果。 */ }
            }
            if (readLocalAuthorizations().grants.local_workspace?.activationId !== grant.activationId) {
                throw new Error('项目授权已变化，请先核对原工作区的执行结果。');
            }
            return { ...result, workspaceProjectId: grant.projectId, workspaceActivationId: grant.activationId };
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
        rejectTimed: id => { if (automatic?.id === id) revokeTimed(); },
        requireInspection: (input, result) => browserSessions?.requireInspection(input, result),
        sessionList: () => browserSessions?.list() || [],
        endSession: id => browserSessions?.close(id),
        focusSession: id => browserSessions.focus(id),
        buildLocalAuthorizationStatus,
        workspacePanel,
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
