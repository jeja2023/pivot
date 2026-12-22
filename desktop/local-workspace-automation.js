'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
    isLocalWorkspaceConnectorTool,
    normalizeWorkspaceGrant,
    normalizeWorkspaceTask,
    requiresWorkspaceGrant,
    workspaceError
} = require('../server/services/local-workspace-connector-tools');
const { excluded, inspectWorkspaceChecks, runWorkspaceCheck, workspaceSourceDigest } = require('./workspace-check');
const { applyWorkspaceEdits, readWorkspaceFile } = require('./workspace-edits');
const { workspaceInstructions, projectMemory } = require('./workspace-instructions');
const { withWorkspaceLock, projectPlan, projectState, conflictDetails, resolveConflict, commitWorkspace, mergeReviewed } = require('./workspace-project-state');
const { changedWorkspacePaths, restoreGitFiles, workspaceDiff, previewLargeDiff, supportedWorkspaceText, regularWorkspaceText, searchWorkspace } = require('./workspace-git-files');
const { createWorkspaceRecoverySnapshot, restoreWorkspaceRecoverySnapshot, snapshotRoot } = require('./workspace-recovery-snapshot');
const {
    clearWorkspaceSemanticIndexCache,
    findPythonWorkspaceDefinition,
    findPythonWorkspaceReferences,
    findPythonWorkspaceSymbols,
    findWorkspaceDefinition,
    findWorkspaceReferences,
    findWorkspaceSymbols
} = require('./workspace-semantic-index');

const MAX_READ_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const { workspaceProfile } = require('./workspace-profile');
const SAFE_TEXT_EXTENSIONS = new Set(['.c', '.cc', '.cpp', '.cs', '.css', '.go', '.h', '.html', '.java', '.js', '.json', '.jsx', '.md', '.mjs', '.cjs', '.mts', '.cts', '.php', '.py', '.pyi', '.rb', '.rs', '.sh', '.sql', '.ts', '.tsx', '.txt', '.vue', '.xml', '.yaml', '.yml',
    '.ps1', '.bat', '.cmd', '.nsh', '.dockerfile', '.dockerignore', '.csv', '.toml', '.mod', '.sum', '.gradle', '.kts', '.csproj', '.sln', '.slnx',
    '.props', '.targets', '.cmake', '.hpp', '.cxx', '.hh', '.hxx']);

function workspaceAutomationError(message, code = 'LOCAL_WORKSPACE_EXECUTION_FAILED', status = 400) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    error.statusCode = status;
    return error;
}

function nativeRealpath(target) {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

function isPathWithin(root, target) {
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function assertPathWithinWorkspace(root, target) {
    if (!isPathWithin(root, target)) {
        throw workspaceAutomationError('工作区路径越界。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
    }
    return target;
}

function resolveWorkspace(grant = {}) {
    const root = String(grant.path || '').trim();
    if (!root) throw workspaceAutomationError('当前设备没有授权本机代码工作区。', 'LOCAL_WORKSPACE_GRANT_REQUIRED', 403);
    const requested = path.resolve(root);
    let stat;
    try { stat = fs.statSync(requested); } catch (_) { throw workspaceAutomationError('授权的代码工作区不存在或不可访问。', 'LOCAL_WORKSPACE_ROOT_UNAVAILABLE', 404); }
    if (!stat.isDirectory()) throw workspaceAutomationError('代码工作区授权必须指向目录。', 'LOCAL_WORKSPACE_ROOT_INVALID');
    let resolved;
    try { resolved = nativeRealpath(requested); } catch (_) { throw workspaceAutomationError('授权的代码工作区无法解析物理路径。', 'LOCAL_WORKSPACE_ROOT_UNAVAILABLE', 404); }
    const git = path.join(resolved, '.git');
    if (!fs.existsSync(git)) throw workspaceAutomationError('授权目录不是 Git 工作区。', 'LOCAL_WORKSPACE_NOT_GIT_REPOSITORY', 409);
    return resolved;
}

function resolvePath(root, relative = '.', { forWrite = false } = {}) {
    const target = path.resolve(root, relative);
    assertPathWithinWorkspace(root, target);

    if (!forWrite) {
        let resolved;
        try { resolved = nativeRealpath(target); } catch (_) { throw workspaceAutomationError('工作区中没有指定文件或目录。', 'LOCAL_WORKSPACE_FILE_NOT_FOUND', 404); }
        return assertPathWithinWorkspace(root, resolved);
    }

    // 先解析最近的已存在父目录，拒绝越出授权物理工作区的符号链接或 Windows 目录联接。
    let existing = target;
    while (!fs.existsSync(existing)) {
        const parent = path.dirname(existing);
        if (parent === existing) throw workspaceAutomationError('工作区路径无法解析。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
        existing = parent;
    }
    let resolvedExisting;
    try { resolvedExisting = nativeRealpath(existing); } catch (_) { throw workspaceAutomationError('工作区路径无法解析。', 'LOCAL_WORKSPACE_PATH_DENIED', 403); }
    assertPathWithinWorkspace(root, resolvedExisting);
    return path.join(resolvedExisting, path.relative(existing, target));
}

function runProcess(command, args, { cwd, timeoutMs = 30000, env = process.env, checkout = false, onOutputLimit } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true,
            detached: checkout && process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
        const stdout = [], stderr = [];
        let outputBytes = 0;
        let settled = false;
        let stopped = null;
        const stop = error => {
            if (settled || stopped) return;
            stopped = error;
            // Git for Windows 的入口还会派生检出进程，必须等它们关闭管道后再返回。
            if (checkout && child.pid && child.exitCode === null) {
                if (process.platform === 'win32') {
                    const killer = spawn(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
                        ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
                    killer.on('error', () => child.kill('SIGKILL'));
                    killer.on('close', code => { if (code !== 0) child.kill('SIGKILL'); });
                    return;
                }
                try { process.kill(-child.pid, 'SIGKILL'); return; } catch (_) { /* 进程组已退出时尝试结束单个进程。 */ }
            }
            child.kill('SIGKILL');
        };
        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            // 仅单文件预览保留已接收的标准输出片段。超限仍中止并报错，诊断输出不进入差异。
            if (error?.code === 'LOCAL_WORKSPACE_OUTPUT_LIMIT') onOutputLimit?.(result.stdout);
            error ? reject(error) : resolve(result);
        };
        const append = (list, chunk) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            outputBytes += buffer.length;
            if (outputBytes > MAX_OUTPUT_BYTES) {
                return stop(workspaceAutomationError('工作区命令输出超过安全上限。', 'LOCAL_WORKSPACE_OUTPUT_LIMIT', 413));
            }
            list.push(buffer);
        };
        child.stdout.on('data', chunk => append(stdout, chunk));
        child.stderr.on('data', chunk => append(stderr, chunk));
        child.on('error', error => finish(workspaceAutomationError(`工作区命令启动失败：${error.message}`, 'LOCAL_WORKSPACE_COMMAND_FAILED', 502)));
        child.on('close', (code, signal) => finish(stopped, { code, signal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
        const timer = setTimeout(() => {
            stop(workspaceAutomationError('工作区命令执行超时，请检查工作树状态。', 'LOCAL_WORKSPACE_TIMEOUT', 504));
        }, Math.min(Math.max(Number(timeoutMs) || 30000, 1000), checkout ? 300000 : 120000));
    });
}

function safeGitEnvironment(env = process.env) {
    const next = { ...env };
    [
        'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_DIR', 'GIT_WORK_TREE',
        'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES',
        'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_CONFIG_COUNT',
        'GIT_CONFIG_PARAMETERS', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR'
    ].forEach(key => delete next[key]);
    Object.keys(next).filter(key => /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)).forEach(key => delete next[key]);
    next.GIT_CONFIG_NOSYSTEM = '1';
    next.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
    next.GIT_OPTIONAL_LOCKS = '0';
    return next;
}

async function runGit(root, args, options = {}) {
    const safeArgs = [
        '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
        '-c', 'protocol.ext.allow=never', '-c', 'protocol.file.allow=never',
        '-c', 'core.sshCommand=ssh', '-c', 'core.fsmonitor=false',
        '-c', 'core.untrackedCache=false', '-c', 'core.quotePath=false', ...args
    ];
    const result = await runProcess('git', safeArgs, { cwd: root, ...options, env: safeGitEnvironment(options.env || process.env) });
    if (result.code !== 0 && !(options.allowNoMatch && result.code === 1)) throw workspaceAutomationError(result.stderr || `Git 命令失败（退出码 ${result.code}）。`, 'LOCAL_WORKSPACE_GIT_FAILED', 502);
    return result.stdout;
}

function assertSafeGitRemote(remoteUrl) {
    const value = String(remoteUrl || '').trim();
    const isHttps = /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._/~:-]+(?:\.git)?\/?$/i.test(value);
    const isSsh = /^(?:ssh:\/\/)?(?:git@)?[A-Za-z0-9.-]+(?::\d+)?[:/][A-Za-z0-9._/~:-]+(?:\.git)?\/?$/i.test(value);
    if (!isHttps && !isSsh) throw workspaceAutomationError('Git 远程必须是受支持的 HTTPS 或 SSH 仓库地址。', 'LOCAL_WORKSPACE_REMOTE_DENIED', 403);
    return value;
}

async function safeRemoteUrl(root, remote) {
    return assertSafeGitRemote((await runGit(root, ['remote', 'get-url', remote])).trim());
}

async function confirm(confirmAction, details) {
    if (typeof confirmAction !== 'function') throw workspaceAutomationError('本机工作区操作缺少用户确认通道。', 'LOCAL_WORKSPACE_CONFIRMATION_UNAVAILABLE', 409);
    if (await confirmAction(details) !== true) throw workspaceAutomationError('用户取消了本机工作区操作。', 'LOCAL_WORKSPACE_USER_CANCELLED', 409);
}

async function workspaceSummary(root) {
    const branch = (await runGit(root, ['branch', '--show-current'])).trim();
    let head = '';
    try { head = (await runGit(root, ['rev-parse', '--verify', 'HEAD'])).trim(); } catch (_) {}
    const fullStatus = (await runGit(root, ['status', '--porcelain=v1', '--untracked-files=all', '--', '.', ':(exclude).pivot-worktrees'])).split(/\r?\n/).filter(Boolean);
    // revision 只传播由当前已授权桌面端计算的摘要；服务端不会保存路径、文件名或源代码。
    const memory = projectMemory(root, resolvePath)?.digest;
    const revision = crypto.createHash('sha256').update(JSON.stringify({ head, branch, status: fullStatus, memory })).digest('hex');
    return { rootHint: path.basename(root), branch, head, revision, changedFiles: fullStatus.slice(0, 200), dirty: fullStatus.length > 0 };
}

function managedWorktreeNames(grant = {}) {
    const entries = grant?.managedWorktrees && typeof grant.managedWorktrees === 'object' ? grant.managedWorktrees : {};
    return new Set(Object.keys(entries).filter(name => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) && name !== '.' && name !== '..'));
}

function resolveManagedWorktree(root, grant, name) {
    if (!managedWorktreeNames(grant).has(name)) {
        throw workspaceAutomationError('指定工作树不是由 Pivot 在当前授权工作区创建。', 'LOCAL_WORKSPACE_WORKTREE_NOT_MANAGED', 403);
    }
    const managedRoot = resolvePath(root, '.pivot-worktrees');
    const target = resolvePath(root, path.posix.join('.pivot-worktrees', name));
    if (target === managedRoot || !isPathWithin(managedRoot, target) || path.relative(path.join(root, '.pivot-worktrees', name), target)
        || !fs.existsSync(path.join(target, '.git'))) {
        throw workspaceAutomationError('指定的受控 Git 工作树不可用。', 'LOCAL_WORKSPACE_WORKTREE_NOT_FOUND', 404);
    }
    return target;
}

function prepareManagedWorktreeRoot(root) {
    const candidate = resolvePath(root, '.pivot-worktrees', { forWrite: true });
    fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
    return resolvePath(root, '.pivot-worktrees');
}

async function runLocalWorkspaceTask(options = {}) {
    const { toolName, input, grant } = options;
    if (!isLocalWorkspaceConnectorTool(toolName)) throw workspaceAutomationError('不支持的本机代码工作区任务。', 'LOCAL_WORKSPACE_TOOL_INVALID');
    const primaryRoot = resolveWorkspace(grant);
    const task = normalizeWorkspaceTask(toolName, input, normalizeWorkspaceGrant(grant));
    if (task.action === 'workspace.patch' && input.workspacePaths &&
        !require('../server/services/workspace-turn-policy').patchWithinScope(input.workspacePaths, task.changes)) {
        throw workspaceAutomationError('仅允许修改本轮确认的文件路径。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
    }
    const name = task.worktreeName || task.name;
    const record = name && Object.hasOwn(grant.managedWorktrees || {}, name) ? grant.managedWorktrees[name] : null;
    if (task.action === 'workspace.inspect' && input?.revisionOnly === true) {
        const target = name ? resolveManagedWorktree(primaryRoot, grant, name) : primaryRoot;
        return { action: task.action, revision: (await workspaceSummary(target)).revision, worktreeName: name || null };
    }
    if ((record?.owner && record.owner !== input?.workspaceOwner) || (record && !record.owner && input?.workspaceOwner && requiresWorkspaceGrant(toolName))) {
        throw workspaceAutomationError('该工作树属于另一项任务，请使用原任务续跑或创建新工作树。', 'LOCAL_WORKSPACE_TASK_MISMATCH', 403);
    }
    const execute = () => executeWorkspaceTask({ ...options, primaryRoot, task, record });
    return requiresWorkspaceGrant(task.action) ? withWorkspaceLock(primaryRoot, name, execute) : execute();
}

async function executeWorkspaceTask({ input, grant, confirmAction, env, signal, assertAuthorization, recheckOperation, onManagedWorktreeCreated, onManagedWorktreeRemoved, primaryRoot, task, record }) {
    const root = task.worktreeName ? resolveManagedWorktree(primaryRoot, grant, task.worktreeName) : primaryRoot;
    function ensureTextFile(filePath) {
        if (!supportedWorkspaceText(path.relative(root, filePath).split(path.sep).join('/'), SAFE_TEXT_EXTENSIONS, task.action)) {
            throw workspaceAutomationError('当前工作区仅允许读取或修改受支持的文本代码文件。', 'LOCAL_WORKSPACE_FILE_TYPE_DENIED', 403);
        }
    }
    const state = () => projectState(root, primaryRoot, record, runGit);
    const history = record?.owner && task.worktreeName && require('./workspace-turn-history').history({
        primary: primaryRoot, root, grant, name: task.worktreeName, owner: record.owner, env });
    const confirmed = async details => { await confirm(confirmAction, details); assertAuthorization?.(); signal?.throwIfAborted(); };
    if (record && task.worktreeName && record.branch && (await runGit(root, ['branch', '--show-current'])).trim() !== record.branch) {
        throw workspaceAutomationError('受控工作树已切换分支，请先在本机核对。', 'LOCAL_WORKSPACE_BRANCH_CHANGED', 409);
    }
    if (task.action === 'workspace.restore_snapshot') {
        await confirmed({ kind: 'workspace_restore_snapshot', title: '确认恢复工作区快照', message: '将在 Pivot 受控新目录创建恢复副本，不会覆盖原工作区。', workspace: path.basename(root) });
        const recoveryRoot = path.join(snapshotRoot(env || process.env), 'restored', task.targetName);
        const restored = await restoreWorkspaceRecoverySnapshot({
            archiveDigest: task.archiveDigest, restoreHandle: task.restoreHandle, targetRoot: recoveryRoot, env: env || process.env, primaryRoot,
            restoreBase: (...args) => restoreGitFiles(primaryRoot, runGit, safeGitEnvironment(), ...args)
        });
        return { action: task.action, ...restored, targetName: task.targetName };
    }
    if (task.action === 'workspace.inspect') {
        return { action: task.action, ...await workspaceSummary(root), worktreeName: task.worktreeName || null,
            profile: workspaceProfile(root, grant), projectMemory: projectMemory(root, resolvePath), ...(record?.steps ? { plan: (await state()).plan } : {}),
            checks: inspectWorkspaceChecks(env), instructions: workspaceInstructions(root, task.path, resolvePath) };
    }
    if (task.action === 'workspace.analyze') {
        const project = await state();
        const analysis = await require('./workspace-project-index').analyzeWorkspace(root, task, { git: runGit, changed: project.files, env, signal });
        assertAuthorization?.();
        return { action: task.action, worktreeName: task.worktreeName || null, needsSync: project.needsSync, plan: project.plan, ...analysis };
    }
    if (task.action === 'workspace.git_conflicts') return conflictDetails(root, task, runGit, resolvePath, ensureTextFile);
    if (task.action === 'workspace.git_resolve') {
        const resolved = await resolveConflict({ root, task, git: runGit, resolvePath, ensureTextFile, confirm: confirmed, summary: workspaceSummary });
        clearWorkspaceSemanticIndexCache(root);
        return resolved;
    }
    if (task.action === 'workspace.read') {
        const file = resolvePath(root, task.path);
        ensureTextFile(file);
        if (!regularWorkspaceText(root, task.path, SAFE_TEXT_EXTENSIONS, task.action)) throw workspaceAutomationError('请读取工作树内的普通文本文件。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
        return { ...readWorkspaceFile(file, task), instructions: workspaceInstructions(root, task.path, resolvePath, { summary: true }) };
    }
    if (task.action === 'workspace.search') {
        const searchRoot = resolvePath(root, task.path);
        if (path.relative(searchRoot, path.join(root, task.path)) || excluded(task.path)) {
            throw workspaceAutomationError('不能搜索链接或受保护目录。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
        }
        return searchWorkspace(root, task, runGit, SAFE_TEXT_EXTENSIONS);
    }
    if (task.action === 'workspace.symbols') {
        try {
            if (task.language === 'python') return { action: task.action, ...await findPythonWorkspaceSymbols(root, task), worktreeName: task.worktreeName || null };
            if (task.language === 'javascript' || task.language === 'typescript') {
                return { action: task.action, ...findWorkspaceSymbols(root, task), worktreeName: task.worktreeName || null };
            }
            if (task.language !== 'auto') {
                const result = await require('./workspace-project-index').analyzeWorkspace(root, task, { git: runGit, changed: [], env, signal });
                assertAuthorization?.();
                return { action: task.action, language: task.language, ...result, scannedFiles: result.index.scannedFiles,
                    notice: '仅返回静态声明候选，请结合源码确认。', worktreeName: task.worktreeName || null };
            }
            const [typescript, python] = await Promise.all([
                Promise.resolve(findWorkspaceSymbols(root, task)),
                findPythonWorkspaceSymbols(root, task)
            ]);
            const symbols = [...typescript.symbols, ...python.symbols].slice(0, task.limit);
            return {
                action: task.action,
                symbols,
                scannedFiles: typescript.scannedFiles,
                truncated: typescript.truncated || python.truncated || symbols.length >= task.limit,
                language: 'mixed',
                index: typescript.index || null,
                worktreeName: task.worktreeName || null
            };
        } catch (error) {
            throw workspaceAutomationError(`代码语义索引失败：${error.message}`, 'LOCAL_WORKSPACE_SEMANTIC_INDEX_FAILED', 422);
        }
    }
    if (task.action === 'workspace.definition' || task.action === 'workspace.references') {
        try {
            const isPython = task.language === 'python' || (task.language === 'auto' && /\.pyi?$/i.test(task.path));
            const semantic = isPython
                ? (task.action === 'workspace.definition' ? await findPythonWorkspaceDefinition(root, task) : await findPythonWorkspaceReferences(root, task))
                : (task.action === 'workspace.definition' ? findWorkspaceDefinition(root, task) : findWorkspaceReferences(root, task));
            return { action: task.action, ...semantic, worktreeName: task.worktreeName || null };
        } catch (error) {
            throw workspaceAutomationError(`代码语义查询失败：${error.message}`, 'LOCAL_WORKSPACE_SEMANTIC_QUERY_FAILED', 422);
        }
    }
    if (task.action === 'workspace.patch') {
        return applyWorkspaceEdits({
            root, task, resolvePath, ensureTextFile, confirm: confirmed,
            begin: history && input.workspaceTurnRevision ? async edits => {
                const { head, branch } = await workspaceSummary(root);
                const { baseline, primaryHead } = await state();
                await recheckOperation?.();
                assertAuthorization?.();
                signal?.throwIfAborted();
                if (input.automaticId && task.changes.some(c => c.op === 'write' && !edits.find(e => e.relative === c.path)?.before)) {
                    throw workspaceAutomationError('新建文件需要明确的创建授权。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
                }
                if (branch !== record.branch) throw new Error('工作树分支已变化，请重新核对。');
                return history.begin(input, edits, { head, branch, baseline, primaryHead }, task.changes);
            } : null,
            finalize: async changed => {
                clearWorkspaceSemanticIndexCache(root);
                const workspace = await workspaceSummary(root);
                const result = { action: task.action, changed, workspace, worktreeName: task.worktreeName || null };
                if (task.worktreeName) {
                    if (record?.steps) result.plan = (await state()).plan;
                    // 大仓库或受保护文件仍可保留原有编辑与恢复能力，缺少摘要的修改不能作为测试通过的依据。
                    result.sourceDigest = await workspaceSourceDigest(root, runGit, null, changed).catch(() => null);
                    const paths = await changedWorkspacePaths(root, runGit);
                    result.recoverySnapshot = createWorkspaceRecoverySnapshot({
                        root, primaryRoot, worktreeName: task.worktreeName, branch: workspace.branch, head: workspace.head,
                        revision: workspace.revision, env: env || process.env, changedPaths: [...paths, ...changed.map(item => item.path)]
                    });
                }
                return result;
            }
        });
    }
    if (task.action === 'workspace.install' || task.action === 'workspace.test') {
        const test = task.action === 'workspace.test';
        const label = [task.command, ...(task.args || [])].join(' ');
        await confirmed({ kind: test ? 'workspace_test' : 'workspace_install',
            title: test ? '确认运行隔离代码测试' : '确认预检离线依赖',
            message: `将在本机断网容器的临时副本中运行 ${label}。${task.postgres ? '将启动独立 PostgreSQL 测试库。' : ''}`,
            workspace: path.basename(root) });
        const result = await runWorkspaceCheck(root, task, { git: runGit, env, signal, assertAuthorization, recheckOperation, resources: input.resources });
        return { action: task.action, result, workspace: await workspaceSummary(root), worktreeName: task.worktreeName,
            ...(history ? { undoEpoch: history.epoch() } : {}) };
    }
    if (task.action === 'workspace.git_status') return { action: task.action, ...await workspaceSummary(root), worktreeName: task.worktreeName || null };
    if (task.action === 'workspace.git_diff') {
        const digest = async () => task.worktreeName && !task.base ? workspaceSourceDigest(root, runGit).catch(() => null) : null;
        const before = await digest();
        const project = task.worktreeName && !task.base ? await state() : null;
        if (project && grant.requiredTest) project.requiredTest = grant.requiredTest;
        if (project?.changes.some(change => excluded(change.path))) {
            throw workspaceAutomationError('存在未纳入检查的受保护文件，请先在本机核对工作树。', 'LOCAL_WORKSPACE_DIFF_PROTECTED', 403);
        }
        const request = { ...task, baseline: project?.baseline };
        let diff;
        try {
            diff = await workspaceDiff(root, request, runGit, SAFE_TEXT_EXTENSIONS);
        } catch (error) {
            if (error.code !== 'LOCAL_WORKSPACE_OUTPUT_LIMIT') throw error;
            const preview = await previewLargeDiff(root, request, runGit, SAFE_TEXT_EXTENSIONS, () => {
                signal?.throwIfAborted();
                assertAuthorization?.();
            });
            return { action: task.action, ...preview, sourceDigest: null, workspace: await workspaceSummary(root),
                worktreeName: task.worktreeName || null, ...(project ? { project } : {}), ...(history ? { undoEpoch: history.epoch() } : {}) };
        }
        const incomplete = project?.changes.some(change => !['A', 'M', 'D'].includes(change.status)
            || !supportedWorkspaceText(change.path, SAFE_TEXT_EXTENSIONS)
            || change.untracked && fs.lstatSync(resolvePath(root, change.path)).size > MAX_READ_BYTES);
        const sourceDigest = before && !incomplete && !/^Binary files .* differ$/m.test(diff) && before === await digest() ? before : null;
        return { action: task.action, diff, sourceDigest, ...(history ? { undoEpoch: history.epoch() } : {}), workspace: await workspaceSummary(root), worktreeName: task.worktreeName || null,
            ...(project ? { project } : {}),
            ...(task.worktreeName && !task.base && !sourceDigest ? { warning: '未能确认稳定的检查副本，本次差异仅供查看，请核对仓库大小、链接和并发修改。' } : {}) };
    }
    if (task.action === 'workspace.git_worktree') {
        if (typeof onManagedWorktreeCreated !== 'function') throw workspaceAutomationError('本机工作树登记通道不可用。', 'LOCAL_WORKSPACE_WORKTREE_REGISTRY_UNAVAILABLE', 409);
        await confirmed({ kind: 'git_worktree', title: '确认创建隔离 Git 工作树', message: `将从当前提交创建分支 ${task.branch} 的隔离工作树，主目录未提交的修改不会带入。`, workspace: path.basename(root) });
        const managedRoot = prepareManagedWorktreeRoot(primaryRoot);
        const target = resolvePath(primaryRoot, path.posix.join('.pivot-worktrees', task.name), { forWrite: true });
        if (!isPathWithin(managedRoot, target) || target === managedRoot) throw workspaceAutomationError('Git 工作树路径越界。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
        if (fs.existsSync(target)) throw workspaceAutomationError('目标 Git 工作树目录已存在。', 'LOCAL_WORKSPACE_WORKTREE_EXISTS', 409);
        try {
            await runGit(primaryRoot, ['worktree', 'add', '-b', task.branch, target], { timeoutMs: 300000, checkout: true });
            const workspace = await workspaceSummary(target);
            const instructions = workspaceInstructions(target, '.', resolvePath);
            await onManagedWorktreeCreated({ name: task.name, branch: task.branch, pathHint: path.relative(primaryRoot, target),
                owner: input.workspaceOwner, steps: task.steps });
            return { action: task.action, branch: task.branch, worktreeName: task.name, worktreeHint: path.relative(primaryRoot, target), workspace, instructions,
                profile: workspaceProfile(target, grant), projectMemory: projectMemory(target, resolvePath), plan: projectPlan(task.steps) };
        } catch (error) {
            try { await runGit(primaryRoot, ['worktree', 'remove', '--force', target]); } catch (_) {}
            try { await runGit(primaryRoot, ['worktree', 'prune']); } catch (_) {}
            try { await runGit(primaryRoot, ['branch', '-D', task.branch]); } catch (_) {}
            throw error;
        }
    }
    if (task.action === 'workspace.git_worktree_remove') {
        const target = resolveManagedWorktree(primaryRoot, grant, task.name);
        if (!fs.existsSync(target)) throw workspaceAutomationError('指定的受控 Git 工作树不存在。', 'LOCAL_WORKSPACE_WORKTREE_NOT_FOUND', 404);
        if (typeof onManagedWorktreeRemoved !== 'function') throw workspaceAutomationError('本机工作树登记通道不可用。', 'LOCAL_WORKSPACE_WORKTREE_REGISTRY_UNAVAILABLE', 409);
        await confirmed({ kind: 'git_worktree_remove', title: '确认移除隔离 Git 工作树', message: `将移除工作树 ${task.name}，主工作区不会删除。`, workspace: path.basename(primaryRoot) });
        await runGit(primaryRoot, ['worktree', 'remove', target]);
        try {
            await onManagedWorktreeRemoved({ name: task.name });
        } catch (error) {
            throw workspaceAutomationError(`工作树已移除，但本机登记清理失败：${error.message}`, 'LOCAL_WORKSPACE_WORKTREE_REGISTRY_FAILED', 502);
        }
        return { action: task.action, name: task.name, removed: true, workspace: await workspaceSummary(primaryRoot) };
    }
    if (task.action === 'workspace.git_sync') {
        const before = await workspaceSummary(root);
        const target = (await runGit(primaryRoot, ['rev-parse', '--verify', 'HEAD'])).trim();
        if (before.dirty) throw workspaceAutomationError('请先提交工作树修改，再同步主工作区提交。', 'LOCAL_WORKSPACE_SYNC_DIRTY', 409);
        await confirmed({ kind: 'git_sync', title: '确认同步主工作区', message: '将主工作区提交 ' + target + ' 合入并提交到隔离分支 ' + before.branch + '，冲突时暂停。', workspace: path.basename(root) });
        if ((await workspaceSummary(root)).revision !== before.revision) throw workspaceAutomationError('确认期间工作树已变化，请重新核对。', 'LOCAL_WORKSPACE_SYNC_STALE', 409);
        let conflicts = [];
        const authorName = (await runGit(root, ['config', '--local', '--get', 'user.name']).catch(() => '')).trim();
        const authorEmail = (await runGit(root, ['config', '--local', '--get', 'user.email']).catch(() => '')).trim();
        const authorArgs = [
            ...(authorName ? [] : ['-c', 'user.name=Pivot Workspace']),
            ...(authorEmail ? [] : ['-c', 'user.email=workspace@pivot.local'])
        ];
        try { await runGit(root, [...authorArgs, 'merge', '--no-edit', '--no-gpg-sign', target]); }
        catch (error) {
            conflicts = (await conflictDetails(root, { ...task, path: '.' }, runGit, resolvePath, ensureTextFile)).conflicts;
            if (!conflicts.length) throw error;
        }
        clearWorkspaceSemanticIndexCache(root);
        return { action: task.action, worktreeName: task.worktreeName, workspace: await workspaceSummary(root),
            sourceDigest: conflicts.length ? null : await workspaceSourceDigest(root, runGit), conflicts, requiresResolution: conflicts.length > 0 };
    }
    if (task.action === 'workspace.git_merge') {
        if (input.delivery || input.workspaceOwner) {
            const delivery = input.delivery;
            const sourceRecord = grant.managedWorktrees?.[delivery?.worktreeName];
            if (!delivery || task.worktreeName || !sourceRecord || sourceRecord.owner !== input.workspaceOwner || sourceRecord.branch !== task.branch
                || (grant.projectId || '') !== (delivery.projectId || '') || (grant.activationId || '') !== (delivery.activationId || '')) {
                throw workspaceAutomationError('请先在本任务内完成检查和独立审查。', 'LOCAL_WORKSPACE_DELIVERY_REQUIRED', 403);
            }
            const source = resolveManagedWorktree(primaryRoot, grant, delivery.worktreeName);
            return withWorkspaceLock(primaryRoot, delivery.worktreeName, () => mergeReviewed({
                root, source, task, delivery, git: runGit, summary: workspaceSummary, extensions: SAFE_TEXT_EXTENSIONS, confirm: confirmed,
                epoch: require('./workspace-turn-history').history({ primary: primaryRoot, root: source, grant,
                    name: delivery.worktreeName, owner: sourceRecord.owner, env }).epoch
            }));
        }
        await confirm(confirmAction, { kind: 'git_merge', title: '确认合并 Git 分支', message: `将分支 ${task.branch} 合并到当前工作区。发生冲突时不会自动覆盖。`, workspace: path.basename(root) });
        try {
            const output = await runGit(root, ['merge', '--no-commit', '--no-ff', task.branch]);
            return { action: task.action, merged: true, output, workspace: await workspaceSummary(root), worktreeName: task.worktreeName || null };
        } catch (error) {
            let conflicts = [];
            try { conflicts = (await runGit(root, ['diff', '--no-ext-diff', '--name-only', '--diff-filter=U'])).split(/\r?\n/).filter(Boolean).slice(0, 200); } catch (_) {}
            if (conflicts.length) return { action: task.action, merged: false, conflicts, requiresResolution: true, workspace: await workspaceSummary(root), worktreeName: task.worktreeName || null };
            throw error;
        }
    }
    if (task.action === 'workspace.git_abort_merge') {
        await confirmed({ kind: 'git_abort_merge', title: '确认中止 Git 合并', message: '将撤销当前尚未提交的合并状态。', workspace: path.basename(root) });
        try { await runGit(root, ['merge', '--abort']); }
        catch (error) { throw workspaceAutomationError('当前没有可中止的 Git 合并。', 'LOCAL_WORKSPACE_MERGE_NOT_ACTIVE', 409); }
        return { action: task.action, aborted: true, workspace: await workspaceSummary(root), worktreeName: task.worktreeName || null };
    }
    if (task.action === 'workspace.git_commit') {
        return commitWorkspace(root, task, runGit, confirmed, workspaceSummary);
    }
    if (['workspace.git_push', 'workspace.git_pr'].includes(task.action)) {
        const proof = input.delivery;
        const remote = task.remote || 'origin';
        const { targetFromUrl, updateRemote } = require('./workspace-remote');
        const target = targetFromUrl(await safeRemoteUrl(root, remote), grant.gitProvider);
        const check = async () => {
            const info = await workspaceSummary(root);
            const project = await state();
            const epoch = history ? history.epoch() : '';
            if (!proof || !record?.owner || epoch === 'pending' || epoch !== (proof.undoEpoch || '') || proof.worktreeName !== task.worktreeName || proof.projectId !== grant.projectId
                || proof.activationId !== grant.activationId || info.dirty || info.head !== proof.head || info.branch !== record.branch
                || info.branch === project.primaryBranch || project.needsSync || project.primaryHead !== proof.primaryHead
                || project.primaryBranch !== proof.primaryBranch || task.base && task.base !== project.primaryBranch
                || target.url !== await safeRemoteUrl(root, remote) || proof.sourceDigest !== await workspaceSourceDigest(root, runGit)
                || proof.diffDigest !== crypto.createHash('sha256').update(await workspaceDiff(root,
                    { ...task, base: '', baseline: project.primaryHead }, runGit, SAFE_TEXT_EXTENSIONS)).digest('hex')) {
                throw workspaceAutomationError('请在同一工作树完成提交、复测和独立审查。', 'LOCAL_WORKSPACE_DELIVERY_REQUIRED', 409);
            }
            assertAuthorization?.();
        };
        await check();
        await confirmed({ kind: task.action.slice(10), title: '确认远程交付',
            message: [target.host + '/' + target.repo, record.branch, proof.head, task.title || '推送分支', task.base, task.body].filter(Boolean).join('\n') });
        await check();
        if (task.action === 'workspace.git_push') {
            await runGit(root, ['push', '--no-verify', '--', target.url, proof.head + ':refs/heads/' + record.branch], { timeoutMs: 120000 });
            return { action: task.action, pushed: true, workspace: await workspaceSummary(root), worktreeName: task.worktreeName };
        }
        const tip = await runGit(root, ['ls-remote', '--heads', target.url, 'refs/heads/' + record.branch]);
        if (tip.split(/\s/)[0] !== proof.head) throw new Error('远程分支与已审查提交不一致，请先核对推送结果。');
        const result = await updateRemote(target, 'create', task, record.branch, proof.head, undefined, check);
        return { action: task.action, url: result.url, workspace: await workspaceSummary(root), worktreeName: task.worktreeName };
    }
    throw workspaceError('未实现的本机代码工作区操作。', 'LOCAL_WORKSPACE_TOOL_INVALID');
}

module.exports = { MAX_READ_BYTES, SAFE_TEXT_EXTENSIONS, resolvePath, resolveWorkspace, resolveManagedWorktree, runGit, runLocalWorkspaceTask, workspaceAutomationError, workspaceSummary };
