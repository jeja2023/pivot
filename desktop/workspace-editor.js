'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { MAX_READ_BYTES, SAFE_TEXT_EXTENSIONS, resolveWorkspace, resolveManagedWorktree, runGit } = require('./local-workspace-automation');
const { workspaceSourceDigest } = require('./workspace-check');
const { regularWorkspaceText } = require('./workspace-git-files');
const { readWorkspaceFile } = require('./workspace-edits');
const { projectState, withWorkspaceLock } = require('./workspace-project-state');
const { bridgeFiles, readMessage, writeMessage, currentRequest } = require('./vscode/bridge');

const editors = {
    vscode: { label: 'VS Code', windows: ['Microsoft VS Code', 'Code.exe'], linux: 'code', mac: 'Visual Studio Code' },
    cursor: { label: 'Cursor', windows: ['cursor', 'Cursor.exe'], linux: 'cursor', mac: 'Cursor' }
};

function editorExecutable(key) {
    const editor = editors[key];
    const candidates = process.platform === 'win32'
        ? [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]
            .filter(Boolean).map(base => path.join(base, ...editor.windows))
        : process.platform === 'darwin'
            ? ['/Applications', path.join(os.homedir(), 'Applications')].map(base => path.join(base, editor.mac + '.app', 'Contents', 'MacOS', 'Electron'))
            : ['/usr/bin', '/usr/local/bin', '/snap/bin'].map(base => path.join(base, editor.linux));
    return candidates.find(file => path.isAbsolute(file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

function launchEditor(executable, args) {
    // 只传递普通桌面环境。禁止继承 Pivot 数据库、模型凭据及 Electron/Node 启动选项。
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(?:PATH|HOME|USER|USERNAME|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles|ProgramData|TEMP|TMP|SystemRoot|WINDIR|LANG|LC_ALL|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i.test(name)));
    return new Promise((resolve, reject) => {
        const child = spawn(executable, args, { shell: false, cwd: path.dirname(executable), env, detached: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
    });
}

const invalid = () => new Error('请重新选择当前授权的任务工作树或其中的普通文本文件。');
const duration = 30 * 60 * 1000;

function fileInfo(root, file) {
    if (!regularWorkspaceText(root, file, SAFE_TEXT_EXTENSIONS)) throw invalid();
    return readWorkspaceFile(path.join(root, file), { path: file, maxBytes: 8 * 1024 * 1024 });
}

async function baselineText(root, project, relative) {
    const change = project.changes.find(item => item.path === relative);
    if (!change || !['A', 'M'].includes(change.status)) throw new Error('请选取相对共同基线新增或修改的文件。');
    if (change.status === 'A') return '';
    const entry = await runGit(root, ['--literal-pathspecs', 'ls-tree', '-z', project.baseline, '--', relative]);
    const match = /^(?:100644|100755) blob ([a-f0-9]{40,64})\t/.exec(entry);
    if (!match || Number(await runGit(root, ['cat-file', '-s', match[1]])) > MAX_READ_BYTES) throw invalid();
    const text = await runGit(root, ['cat-file', 'blob', match[1]]);
    if (/[\0\ufffd]/.test(text)) throw invalid();
    return text;
}

function createWorkspaceEditor({ getGrant, pick, confirm, insert, home = os.homedir(), launch = launchEditor, find = editorExecutable }) {
    let session;
    const previews = new Map();

    function closeSession() {
        if (!session) return;
        const { files, timer, id } = session;
        session = null;
        clearTimeout(timer);
        for (const file of [files.request, files.reply]) {
            try { if (readMessage(file).id === id) fs.unlinkSync(file); } catch (_) { /* 未交回或已清理。 */ }
        }
    }

    function release(file) {
        clearTimeout(previews.get(file));
        previews.delete(file);
        try { fs.chmodSync(file, 0o600); } catch (_) {}
        try { fs.unlinkSync(file); fs.rmdirSync(path.dirname(file)); } catch (_) { /* 编辑器仍在占用时保留临时副本。 */ }
    }

    async function open(key, mode, requestedWorktreeName = '', validate) {
        if (!Object.hasOwn(editors, key) || !['tree', 'file', 'diff', 'share', 'receive', 'review'].includes(mode)) throw invalid();
        if (mode === 'review' && session) key = session.key;
        const editor = editors[key];
        await validate?.();
        const grant = getGrant();
        if (!grant?.path) throw new Error('请先在应用中心的代码工作区登记项目。');
        const primary = resolveWorkspace(grant);
        const parent = path.join(primary, '.pivot-worktrees');
        const receive = mode === 'receive' || mode === 'review';
        const directory = mode === 'tree' || mode === 'share';
        const executable = receive ? null : find(key);
        if (!receive && !executable) throw new Error('未找到 ' + editor.label + '，请先将其安装到本机标准位置。');
        if (!Object.keys(grant.managedWorktrees || {}).length) throw new Error('请先在编程任务中创建隔离工作树。');
        const active = session;
        if (receive && (!active || active.key !== key)) throw new Error('请先在 Pivot 中开启对应编辑器的协作。');
        const requested = String(requestedWorktreeName || '').trim();
        let selected = requested && !receive
            ? resolveManagedWorktree(primary, grant, requested)
            : receive ? active.root : await pick(parent, directory);
        if (!selected) return;
        let directDiff = false;
        if (requested && mode === 'diff') {
            const target = selected;
            const targetRecord = grant.managedWorktrees?.[requested];
            const targetProject = await projectState(target, primary, targetRecord, runGit);
            const first = targetProject.changes.find(item => ['M', 'A'].includes(item.status)
                && regularWorkspaceText(target, item.path, SAFE_TEXT_EXTENSIONS));
            if (!first) throw new Error('此工作树没有可在编辑器比较的新增或修改文本。');
            selected = path.join(target, first.path);
            directDiff = true;
        }
        const [name, ...parts] = path.relative(parent, selected).split(path.sep);
        const record = grant.managedWorktrees?.[name];
        if (!record?.owner || !record.branch || (!receive && !directDiff && directory !== !parts.length)) throw invalid();
        const root = resolveManagedWorktree(primary, grant, name);
        // 切回同一路径时，旧的确认窗口和交接记录也不能跨越项目切换。
        const scope = value => JSON.stringify([value?.projectId, value?.activationId, value?.path, value?.grantedAt, value?.managedWorktrees?.[name]]);
        const expected = scope(grant);
        const check = async () => {
            await validate?.();
            const common = (await runGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
            const branch = (await runGit(root, ['branch', '--show-current'])).trim();
            const current = getGrant();
            if (scope(current) !== expected || branch !== record.branch || path.relative(common, path.join(primary, '.git'))
                || resolveManagedWorktree(resolveWorkspace(current), current, name) !== root) throw invalid();
        };
        return withWorkspaceLock(primary, name, async () => {
            await check();
            if (receive) {
                if (active !== session || active.scope !== expected || currentRequest(active.files).id !== active.id) throw invalid();
                const revision = await workspaceSourceDigest(root, runGit);
                const changed = active.revision !== revision;
                const reminder = '工作树内容已变化，请重新查看差异、运行必测命令并独立审查。';
                if (mode === 'review') {
                    const project = await projectState(root, primary, record, runGit);
                    const detail = [editor.label, name, record.branch, changed ? reminder : '交接后源码摘要未变化。',
                        '相对共同基线共有 ' + project.changes.length + ' 项变更。', ...project.files.slice(0, 16)].join('\n');
                    if (!await confirm('将本次核对结果插入对话草稿？', detail)) return;
                    await check();
                    if (active !== session || currentRequest(active.files).id !== active.id || revision !== await workspaceSourceDigest(root, runGit)) throw invalid();
                    await insert('工作树 ' + name + '，相对共同基线有 ' + project.changes.length + ' 项变更。' +
                        (changed ? reminder : '交接后源码摘要未变化，仍需核对测试与审查回执。'));
                    return;
                }
                const reply = readMessage(active.files.reply);
                const { start, end } = reply;
                if (reply.id !== active.id || (reply.editor || 'vscode') !== key || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start
                    || end - start >= 2000 || typeof reply.path !== 'string') throw invalid();
                const info = fileInfo(root, reply.path);
                if (info.digest !== reply.hash || end > info.content.split('\n').length) throw invalid();
                const text = '工作树 ' + name + '，文件 ' + reply.path + '，第 ' + start + ' 至 ' + end + ' 行。' + (changed ? reminder : '');
                if (!await confirm('把 ' + editor.label + ' 定位插入当前对话草稿？', text + '\n只插入位置，不会发送消息或执行操作。')) return;
                await check();
                if (active !== session || currentRequest(active.files).id !== active.id || fileInfo(root, reply.path).digest !== info.digest
                    || revision !== await workspaceSourceDigest(root, runGit)) throw invalid();
                await insert(text);
                fs.unlinkSync(active.files.reply);
                return;
            }
            const relative = parts.join('/');
            const info = directory ? null : fileInfo(root, relative);
            const project = ['share', 'diff'].includes(mode) ? await projectState(root, primary, record, runGit) : null;
            const revision = mode === 'share' ? await workspaceSourceDigest(root, runGit) : null;
            const changes = project?.changes.filter(item => ['M', 'A'].includes(item.status) && regularWorkspaceText(root, item.path, SAFE_TEXT_EXTENSIONS))
                .slice(0, 256).map(({ status, path }) => ({ status, path }));
            const baseline = mode === 'diff' ? await baselineText(root, project, relative) : null;
            const detail = [path.basename(primary), record.branch, relative, baseline !== null ? '共同基线 ' + project.baseline.slice(0, 12) : '',
                mode === 'share' ? '向本机扩展提供 ' + changes.length + ' 个变更路径，协作有效期 30 分钟。' : '',
                '外部编辑器拥有本机权限。请核对工作区信任，保存修改后重新测试并审查。'].filter(Boolean).join('\n');
            const modePrompt = mode === 'diff' ? ' 查看差异？' : directory ? ' 打开工作树？' : ' 打开文件？';
            if (!await confirm('使用 ' + editor.label + modePrompt, detail)) return;
            await check();
            if (info && info.digest !== fileInfo(root, relative).digest) throw invalid();
            const args = ['--new-window', root];
            let preview;
            if (mode === 'diff') {
                const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-editor-'));
                preview = path.join(folder, path.basename(relative));
                fs.writeFileSync(preview, baseline, { flag: 'wx', mode: 0o400 });
                previews.set(preview, setTimeout(() => release(preview), duration).unref());
                args.splice(1, 1, '--diff', preview, path.join(root, relative));
            } else if (!directory) args.push(path.join(root, relative));
            if (mode === 'share') {
                if (revision !== await workspaceSourceDigest(root, runGit)) throw invalid();
                closeSession();
                const files = bridgeFiles(root, home);
                const id = randomUUID();
                writeMessage(files.request, { version: 1, id, editor: key, expires: Date.now() + duration, changes });
                session = { key, revision, files, root, scope: expected, id, timer: setTimeout(closeSession, duration).unref() };
            }
            try { await launch(executable, args); }
            catch (error) {
                if (preview) release(preview);
                if (mode === 'share') closeSession();
                throw error;
            }
        });
    }

    return { open, dispose() { closeSession(); for (const file of previews.keys()) release(file); } };
}

function desktopEditorActions({ localAuthManager, dialog, getWindow, isTrustedMainRendererUrl }) {
    let workspaceEditor;
    async function open(key, mode, worktreeName = '', validate) {
        const mainWindow = getWindow();
        if (!mainWindow || mainWindow.isDestroyed()) return;
        try {
            workspaceEditor ||= createWorkspaceEditor({
                getGrant: () => localAuthManager.readLocalAuthorizations().grants.local_workspace,
                pick: async (defaultPath, directory) => {
                    const result = await localAuthManager.showLocalAuthorizationDialog({
                        title: directory ? '选择 Pivot 任务工作树' : '选择任务工作树中的文件',
                        defaultPath, properties: [directory ? 'openDirectory' : 'openFile']
                    });
                    return result.canceled ? null : result.filePaths[0];
                },
                confirm: async (message, detail) => (await dialog.showMessageBox(getWindow(), {
                    type: 'question', title: '本机编辑器协作', message, detail,
                    buttons: ['继续', '取消'], defaultId: 1, cancelId: 1, noLink: true
                })).response === 0,
                insert: async text => {
                    const page = getWindow().webContents;
                    const url = page.getURL();
                    if (!/^https?:/.test(url) || !isTrustedMainRendererUrl(url) || !await page.executeJavaScript(
                        'Boolean(document.querySelector("textarea#user-input:enabled:not([readonly])")?.getClientRects().length)'
                    ) || page.getURL() !== url) throw new Error('请先打开当前对话。');
                    page.send('pivot-workspace:location', text);
                }
            });
            await workspaceEditor.open(key, mode, worktreeName, validate);
        } catch (error) {
            const message = !error.code && /^[\u4e00-\u9fff]/.test(error.message) ? error.message
                : '请核对本机授权、工作树、分支和文件状态。接收定位前请在对应编辑器保存文件并交回位置。';
            dialog.showErrorBox('编辑器协作未完成', message);
        }
    }
    return { open, dispose: () => workspaceEditor?.dispose() };
}

module.exports = { createWorkspaceEditor, desktopEditorActions, editorExecutable };
