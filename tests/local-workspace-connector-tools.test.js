'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    localWorkspaceToolDefinitions,
    normalizeWorkspaceTask
} = require('../server/services/local-workspace-connector-tools');
const { normalizeToolContract } = require('../server/services/agent-contracts');
const { evaluateToolPolicy } = require('../server/services/agent-policy');
const { resolveRegisteredToolCapabilities } = require('../server/services/agent-tool-capabilities');
const {
    resolveWorkspace,
    runLocalWorkspaceTask
} = require('../desktop/local-workspace-automation');
const { clearWorkspaceSemanticIndexCache } = require('../desktop/workspace-semantic-index');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function createWorkspace(prefix = 'pivot-workspace-') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const git = (args) => {
        const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
        assert.equal(result.status, 0, result.stderr);
    };
    git(['init']);
    git(['config', 'user.email', 'test@example.invalid']);
    git(['config', 'user.name', 'Pivot Test']);
    fs.writeFileSync(path.join(root, 'sample.js'), 'export const value = 1;\nexport const doubled = value * 2;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'sample.py'), 'def double(value: int) -> int:\n    return value * 2\n\nresult = double(3)\n', 'utf8');
    git(['add', 'sample.js', 'sample.py']);
    git(['commit', '-m', 'initial']);
    return root;
}

test('code workspace contract accepts only bounded relative paths, managed worktree names, and registered test commands', () => {
    const names = localWorkspaceToolDefinitions().map(tool => tool.name);
    assert.deepEqual(names, ['workspace.inspect', 'workspace.read', 'workspace.search', 'workspace.symbols', 'workspace.definition', 'workspace.references', 'workspace.patch', 'workspace.restore_snapshot', 'workspace.install', 'workspace.test', 'workspace.git_status', 'workspace.git_diff', 'workspace.analyze', 'workspace.git_conflicts', 'workspace.git_sync', 'workspace.git_resolve', 'workspace.git_worktree', 'workspace.git_worktree_remove', 'workspace.git_merge', 'workspace.git_abort_merge', 'workspace.git_commit', 'workspace.git_push', 'workspace.git_pr']);
    assert.throws(
        () => normalizeWorkspaceTask('workspace.read', { path: '../secret.txt' }),
        error => error.code === 'LOCAL_WORKSPACE_PATH_DENIED'
    );
    assert.throws(
        () => normalizeWorkspaceTask('workspace.test', { command: 'shell' }),
        error => error.code === 'LOCAL_WORKSPACE_TEST_COMMAND_DENIED'
    );
    assert.throws(
        () => normalizeWorkspaceTask('workspace.git_pr', { title: 'x' }, { gitProvider: 'none' }),
        error => error.code === 'LOCAL_WORKSPACE_PR_NOT_AUTHORIZED'
    );
    assert.throws(
        () => normalizeWorkspaceTask('workspace.git_push', { remote: '--upload-pack' }),
        error => error.code === 'LOCAL_WORKSPACE_REMOTE_INVALID'
    );
    assert.throws(
        () => normalizeWorkspaceTask('workspace.git_worktree_remove', { name: '..' }),
        error => error.code === 'LOCAL_WORKSPACE_WORKTREE_NAME_INVALID'
    );
    assert.throws(
        () => normalizeWorkspaceTask('workspace.restore_snapshot', { archiveDigest: 'a'.repeat(64), restoreHandle: 'wrong', targetName: 'restore-one' }),
        error => error.code === 'LOCAL_WORKSPACE_RECOVERY_HANDLE_INVALID'
    );
});

test('代码工作区接受中文相对路径，保留长度限制和授权目录边界', () => {
    const file = '文档/设计、开发（第二版）/说明 𠮷.md';
    assert.equal(normalizeWorkspaceTask('workspace.read', { path: '开发规范.md' }).path, '开发规范.md');
    assert.equal(normalizeWorkspaceTask('workspace.read', { file_path: file.replaceAll('/', '\\') }).path, file);
    assert.equal(normalizeWorkspaceTask('workspace.read', { path: '文'.repeat(237) + '.md' }).path.length, 240);
    for (const invalid of [
        '/文档/说明.md', 'C:\\项目\\说明.md', '\\\\主机\\共享\\说明.md', '文档\\..\\说明.md',
        '文档/.git/config', '文档/.Git/config', '文档/说明\n.md', '文档/说明\0.md', '文档/*.md',
        '文'.repeat(238) + '.md', '𠮷'.repeat(119) + '.md'
    ]) {
        assert.throws(() => normalizeWorkspaceTask('workspace.read', { path: invalid }),
            error => error.code === 'LOCAL_WORKSPACE_PATH_DENIED' && error.status === 403, invalid);
    }
});

test('全仓搜索覆盖隐藏项目模板并排除凭据、硬链接和其他工作树', async t => {
    const root = createWorkspace();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = (toolName, input) => runLocalWorkspaceTask({ toolName, input, grant: { path: root } });
    const paths = ['.env.example', '.env.local.js', 'config.json', 'credentials.json', '.pivot-worktrees/other/a.js', '.githooks/pre-commit'];
    for (const file of paths) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), '工作区标记\n');
    }
    fs.linkSync(path.join(root, 'config.json'), path.join(root, 'linked.js'));
    const search = await run('workspace.search', { query: '工作区标记' });
    assert.deepEqual(search.matches, ['.env.example:1:工作区标记', '.githooks/pre-commit:1:工作区标记']);
    assert.equal((await run('workspace.search', { query: '工作区标记', limit: 1 })).truncated, true);
    await assert.rejects(run('workspace.read', { path: 'linked.js' }), { status: 403 });
    await assert.rejects(run('workspace.patch', { changes: [{ path: 'linked.js', content: '新内容' }] }), { code: 'LOCAL_WORKSPACE_PATH_DENIED' });
    await assert.rejects(run('workspace.search', { query: '工作区标记', path: 'config.json' }), { status: 403 });
    assert.equal(spawnSync('git', ['add', '--force', 'config.json'], { cwd: root, windowsHide: true }).status, 0);
    fs.writeFileSync(path.join(root, 'config.json'), '私人配置');
    await assert.rejects(run('workspace.git_diff', {}), { code: 'LOCAL_WORKSPACE_DIFF_PROTECTED' });
});

test('按平台命名的 Python 锁文件只可显式读取，仍校验路径、链接、内容和大小', async t => {
    const root = createWorkspace();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = (toolName, input) => runLocalWorkspaceTask({ toolName, input, grant: { path: root } });
    const file = 'docker/requirements-sm75.lock';
    for (const name of [file, 'requirements-.lock', 'other.lock', '.ssh/requirements-cpu.lock', 'requirements-cuda12.1-x64.lock']) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), '依赖甲\n依赖乙\n');
    }
    const read = (path, options) => run('workspace.read', { path, ...options });
    assert.equal((await read(file, { startLine: 2, endLine: 2 })).content, '依赖乙\n');
    assert.match((await read('requirements-cuda12.1-x64.lock')).digest, /^[a-f0-9]{64}$/);
    for (const name of ['requirements-.lock', 'other.lock', '.ssh/requirements-cpu.lock']) {
        await assert.rejects(read(name), { code: 'LOCAL_WORKSPACE_FILE_TYPE_DENIED' });
    }
    await assert.rejects(read(file, { maxBytes: 2 }), { code: 'LOCAL_WORKSPACE_FILE_TOO_LARGE' });
    await assert.rejects(run('workspace.patch', { changes: [{ path: file, content: '修改' }] }), { code: 'LOCAL_WORKSPACE_FILE_TYPE_DENIED' });
    assert.deepEqual((await run('workspace.search', { query: '依赖甲' })).matches, []);
    fs.writeFileSync(path.join(root, file), Buffer.from([0xff, 0]));
    await assert.rejects(read(file), { code: 'LOCAL_WORKSPACE_FILE_TYPE_DENIED' });
    fs.linkSync(path.join(root, 'sample.js'), path.join(root, 'requirements-link.lock'));
    await assert.rejects(read('requirements-link.lock'), { code: 'LOCAL_WORKSPACE_PATH_DENIED' });
});

test('超过 2 MiB 的 Git 差异按文件分批预览，保留基线和保护规则，完整差异仍严格限长', async t => {
    const root = createWorkspace();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { runGit, SAFE_TEXT_EXTENSIONS } = require('../desktop/local-workspace-automation');
    const { workspaceDiff } = require('../desktop/workspace-git-files');
    const run = (input = {}) => runLocalWorkspaceTask({ toolName: 'workspace.git_diff', input, grant: { path: root } });
    const base = (await runGit(root, ['rev-parse', 'HEAD'])).trim();
    for (const name of ['sample.js', 'sample.py']) {
        fs.writeFileSync(path.join(root, name), (name + ' 实测行\n').repeat(80000));
    }
    await assert.rejects(workspaceDiff(root, {}, runGit, SAFE_TEXT_EXTENSIONS), { code: 'LOCAL_WORKSPACE_OUTPUT_LIMIT' });
    const preview = await run();
    assert.equal(preview.truncated, true);
    assert.equal(preview.sourceDigest, null);
    assert.equal(preview.preview.shown, 2);
    assert.ok(preview.preview.files.every(file => file.truncated));
    assert.ok(Buffer.byteLength(preview.diff) < 128 * 1024);
    for (const file of ['sample.js', 'sample.py']) assert.ok(preview.diff.includes(file + ' 实测行'));
    await runGit(root, ['commit', '-am', '大差异']);
    fs.appendFileSync(path.join(root, 'sample.js'), '尚未提交\n');
    const branch = await run({ base });
    assert.equal(branch.truncated, true);
    assert.equal(branch.preview.shown, 2);
    assert.doesNotMatch(branch.diff, /尚未提交/);
    const normal = await run();
    assert.match(normal.diff, /尚未提交/);
    assert.ok(!normal.truncated);
    fs.appendFileSync(path.join(root, 'sample.js'), '单文件超限\n'.repeat(160000));
    const single = await run();
    assert.equal(single.preview.shown, 1);
    assert.ok(single.preview.files[0].truncated);
    assert.match(single.diff, /单文件超限/);
    assert.ok(Buffer.byteLength(single.diff) < 128 * 1024);
    fs.writeFileSync(path.join(root, 'config.json'), '{}');
    await runGit(root, ['add', '-f', 'config.json']);
    fs.writeFileSync(path.join(root, 'config.json'), '禁止\n'.repeat(400000));
    await assert.rejects(run(), { code: 'LOCAL_WORKSPACE_DIFF_PROTECTED' });
});

test('中文工作区中的文件可读写、搜索、定位定义并以原名显示 Git 状态和差异', async () => {
    const root = createWorkspace('pivot-中文工作区-');
    const dir = '源码/业务 模块';
    const file = dir + '/计算示例.js';
    const content = 'export const value = 1;\nexport const doubled = value * 2;\n';
    const run = (toolName, input) => runLocalWorkspaceTask({
        toolName, input, grant: { path: root }, confirmAction: async () => true
    });
    const previousCacheRoot = process.env.PIVOT_AGENT_SEMANTIC_CACHE_ROOT;
    process.env.PIVOT_AGENT_SEMANTIC_CACHE_ROOT = path.join(root, '.git', 'semantic-cache');
    try {
        const created = await run('workspace.patch', { changes: [{ path: file, content }] });
        assert.ok(created.workspace.changedFiles.some(line => line.startsWith('?? ') && line.includes(file)));
        const read = await run('workspace.read', { path: file.replaceAll('/', '\\') });
        assert.equal(read.content, content);
        const search = await run('workspace.search', { path: dir, query: 'doubled' });
        assert.ok(search.matches.some(line => line.includes('计算示例.js')));
        const definition = await run('workspace.definition', { path: file, line: 2, column: 24 });
        assert.equal(definition.definitions[0].path, file);
        const committed = await run('workspace.git_commit', { message: '添加计算示例', paths: [file] });
        assert.equal(committed.workspace.dirty, false);
        await run('workspace.patch', { changes: [{ path: file, content: content.replace('1', '3'), expectedDigest: read.digest }] });
        const diff = await run('workspace.git_diff', {});
        assert.ok(diff.diff.includes('a/' + file));
        assert.ok(diff.workspace.changedFiles.some(line => line.startsWith(' M ') && line.includes(file)));
    } finally {
        clearWorkspaceSemanticIndexCache(root);
        if (previousCacheRoot === undefined) delete process.env.PIVOT_AGENT_SEMANTIC_CACHE_ROOT;
        else process.env.PIVOT_AGENT_SEMANTIC_CACHE_ROOT = previousCacheRoot;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('workspace delivery and native desktop tools require Agent approval before queueing a device task', () => {
    const patch = normalizeToolContract({ name: 'mcp.0.workspace.patch', source: 'mcp', risk: 'high', requiresApproval: true, side_effect: true });
    const desktop = normalizeToolContract({ name: 'mcp.0.desktop.click', source: 'mcp', risk: 'high', requiresApproval: true, side_effect: true });
    const run = { tool_policy: 'all', approval_policy: 'safe_mcp_auto' };
    assert.equal(patch.approval_required, true);
    assert.equal(desktop.approval_required, true);
    assert.equal(evaluateToolPolicy({ run, tool: patch, input: {}, user: { id: 1 } }).decision, 'require_approval');
    assert.equal(evaluateToolPolicy({ run, tool: desktop, input: {}, user: { id: 1 } }).decision, 'require_approval');
    assert.deepEqual(resolveRegisteredToolCapabilities('mcp.0.workspace.git_pr', 'mcp'), ['code.git_delivery']);
    assert.deepEqual(resolveRegisteredToolCapabilities('mcp.0.workspace.restore_snapshot', 'mcp'), ['filesystem.write_workspace']);
    assert.deepEqual(resolveRegisteredToolCapabilities('mcp.0.workspace.read', 'mcp'), ['filesystem.read_workspace']);
    assert.deepEqual(resolveRegisteredToolCapabilities('mcp.0.desktop.click', 'mcp'), ['desktop.control']);
});

test('desktop workspace automation reads, searches, patches, commits, and fails closed for tests without a worker', async () => {
    const root = createWorkspace();
    const semanticCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-semantic-cache-'));
    const previousSemanticCacheRoot = process.env.PIVOT_AGENT_SEMANTIC_CACHE_ROOT;
    process.env.PIVOT_AGENT_SEMANTIC_CACHE_ROOT = semanticCacheRoot;
    const grant = { path: root, label: 'Fixture', gitProvider: 'github_cli', managedWorktrees: {} };
    const confirmed = [];
    const confirmAction = async detail => { confirmed.push(detail.kind); return true; };
    const onManagedWorktreeCreated = async record => { grant.managedWorktrees[record.name] = record; };
    const onManagedWorktreeRemoved = async record => { delete grant.managedWorktrees[record.name]; };
    try {
        assert.equal(resolveWorkspace(grant), root);
        const inspect = await runLocalWorkspaceTask({ toolName: 'workspace.inspect', input: {}, grant, confirmAction });
        assert.equal(inspect.branch, 'master');
        assert.match(inspect.revision, /^[a-f0-9]{64}$/);
        const read = await runLocalWorkspaceTask({ toolName: 'workspace.read', input: { path: 'sample.js' }, grant, confirmAction });
        assert.match(read.content, /value = 1/);
        const search = await runLocalWorkspaceTask({ toolName: 'workspace.search', input: { query: 'value' }, grant, confirmAction });
        assert.ok(search.matches.some(line => /sample\.js/.test(line)));
        const symbols = await runLocalWorkspaceTask({ toolName: 'workspace.symbols', input: { query: 'value' }, grant, confirmAction });
        assert.equal(symbols.symbols[0].name, 'value');
        assert.equal(symbols.symbols[0].kind, 'variable');
        assert.ok(Number(symbols.index?.changedFiles || 0) >= 1);
        const definition = await runLocalWorkspaceTask({ toolName: 'workspace.definition', input: { path: 'sample.js', line: 2, column: 24 }, grant, confirmAction });
        assert.equal(definition.definitions[0].path, 'sample.js');
        assert.equal(definition.definitions[0].line, 1);
        const references = await runLocalWorkspaceTask({ toolName: 'workspace.references', input: { path: 'sample.js', line: 2, column: 24 }, grant, confirmAction });
        assert.ok(references.references.length >= 2);
        const pythonSymbols = await runLocalWorkspaceTask({ toolName: 'workspace.symbols', input: { query: 'double', language: 'python' }, grant, confirmAction });
        assert.ok(pythonSymbols.symbols.some(symbol => symbol.name === 'double' && symbol.path === 'sample.py'), JSON.stringify(pythonSymbols));
        assert.ok(Number(pythonSymbols.index?.reusedFiles || 0) >= 1, JSON.stringify(pythonSymbols));
        clearWorkspaceSemanticIndexCache(root);
        const reusedPython = await runLocalWorkspaceTask({ toolName: 'workspace.symbols', input: { query: 'double', language: 'python' }, grant, confirmAction });
        assert.ok(reusedPython.symbols.some(symbol => symbol.name === 'double' && symbol.path === 'sample.py'));
        assert.ok(Number(reusedPython.index?.reusedFiles || 0) >= 1);
        fs.appendFileSync(path.join(root, 'sample.py'), '\ndef refreshed_python() -> int:\n    return double(4)\n', 'utf8');
        const refreshedPython = await runLocalWorkspaceTask({ toolName: 'workspace.symbols', input: { query: 'refreshed_python', language: 'python' }, grant, confirmAction });
        assert.equal(refreshedPython.symbols[0].name, 'refreshed_python');
        assert.ok(Number(refreshedPython.index?.changedFiles || 0) >= 1);
        const pythonDefinition = await runLocalWorkspaceTask({ toolName: 'workspace.definition', input: { path: 'sample.py', line: 4, column: 10 }, grant, confirmAction });
        assert.equal(pythonDefinition.language, 'python');
        assert.equal(pythonDefinition.definitions[0].path, 'sample.py');
        assert.equal(pythonDefinition.definitions[0].line, 1);
        const pythonReferences = await runLocalWorkspaceTask({ toolName: 'workspace.references', input: { path: 'sample.py', line: 4, column: 10 }, grant, confirmAction });
        assert.equal(pythonReferences.language, 'python');
        assert.ok(pythonReferences.references.length >= 2);
        const flagLikeSearch = await runLocalWorkspaceTask({ toolName: 'workspace.search', input: { query: '--pre=definitely-not-a-preprocessor' }, grant, confirmAction });
        assert.deepEqual(flagLikeSearch.matches, []);
        const patched = await runLocalWorkspaceTask({
            toolName: 'workspace.patch',
            input: { changes: [{ path: 'sample.js', content: 'export const value = 2;\nexport function refreshed() { return value; }\n', expectedDigest: read.digest }] },
            grant, confirmAction
        });
        assert.equal(patched.changed[0].path, 'sample.js');
        assert.match(patched.workspace.revision, /^[a-f0-9]{64}$/);
        const refreshed = await runLocalWorkspaceTask({ toolName: 'workspace.symbols', input: { query: 'refreshed', language: 'typescript' }, grant, confirmAction });
        assert.equal(refreshed.symbols[0].name, 'refreshed');
        assert.ok(Number(refreshed.index?.changedFiles || 0) >= 1);
        clearWorkspaceSemanticIndexCache(root);
        const reused = await runLocalWorkspaceTask({ toolName: 'workspace.symbols', input: { query: 'refreshed', language: 'typescript' }, grant, confirmAction });
        assert.equal(reused.symbols[0].name, 'refreshed');
        assert.ok(Number(reused.index?.reusedFiles || 0) >= 1);
        await assert.rejects(
            () => runLocalWorkspaceTask({ toolName: 'workspace.patch', input: { changes: [{ path: 'sample.js', content: 'x', expectedDigest: read.digest }] }, grant, confirmAction }),
            error => error.code === 'LOCAL_WORKSPACE_DIGEST_MISMATCH'
        );
        const committed = await runLocalWorkspaceTask({ toolName: 'workspace.git_commit', input: { message: 'change value', paths: ['sample.js'] }, grant, confirmAction });
        assert.match(committed.commit, /change value/);
        assert.match(committed.workspace.revision, /^[a-f0-9]{64}$/);
        const worktree = await runLocalWorkspaceTask({ toolName: 'workspace.git_worktree', input: { branch: 'codex/isolated-test', name: 'isolated-test' }, grant, confirmAction, onManagedWorktreeCreated });
        assert.equal(worktree.branch, 'codex/isolated-test');
        assert.equal(worktree.workspace.branch, 'codex/isolated-test', '返回的状态必须来自新建工作树而非主工作区');
        assert.equal(fs.existsSync(path.join(root, worktree.worktreeHint)), true);
        const worktreeRead = await runLocalWorkspaceTask({ toolName: 'workspace.read', input: { worktreeName: 'isolated-test', path: 'sample.js' }, grant, confirmAction });
        assert.match(worktreeRead.content, /value = 2/);
        for (const [toolName, command] of [['workspace.test', 'npm_test'], ['workspace.install', 'npm_ci']]) {
            await assert.rejects(runLocalWorkspaceTask({ toolName, input: { command, worktreeName: 'isolated-test' }, grant, confirmAction, env: {} }),
                { code: 'LOCAL_WORKSPACE_WORKER_REQUIRED' });
        }
        const removed = await runLocalWorkspaceTask({ toolName: 'workspace.git_worktree_remove', input: { name: 'isolated-test' }, grant, confirmAction, onManagedWorktreeRemoved });
        assert.equal(removed.removed, true);
        assert.equal(fs.existsSync(path.join(root, worktree.worktreeHint)), false);
        const git = args => {
            const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
            assert.equal(result.status, 0, result.stderr);
        };
        git(['checkout', '-b', 'codex/merge-source']);
        fs.writeFileSync(path.join(root, 'merge-note.txt'), 'isolated change\n', 'utf8');
        git(['add', 'merge-note.txt']);
        git(['commit', '-m', 'merge source']);
        git(['checkout', inspect.branch]);
        const merged = await runLocalWorkspaceTask({ toolName: 'workspace.git_merge', input: { branch: 'codex/merge-source' }, grant, confirmAction });
        assert.equal(merged.merged, true);
        const aborted = await runLocalWorkspaceTask({ toolName: 'workspace.git_abort_merge', input: {}, grant, confirmAction });
        assert.equal(aborted.aborted, true);
        await assert.rejects(
            () => runLocalWorkspaceTask({ toolName: 'workspace.test', input: { command: 'npm_test' }, grant, confirmAction }),
            error => error.code === 'LOCAL_WORKSPACE_CHECK_TREE_REQUIRED'
        );
        await assert.rejects(
            () => runLocalWorkspaceTask({ toolName: 'workspace.install', input: { command: 'npm_ci' }, grant, confirmAction }),
            error => error.code === 'LOCAL_WORKSPACE_CHECK_TREE_REQUIRED'
        );
        assert.deepEqual(confirmed, ['workspace_patch', 'git_commit', 'git_worktree', 'workspace_test', 'workspace_install', 'git_worktree_remove', 'git_merge', 'git_abort_merge']);
    } finally {
        clearWorkspaceSemanticIndexCache(root);
        if (previousSemanticCacheRoot === undefined) delete process.env.PIVOT_AGENT_SEMANTIC_CACHE_ROOT;
        else process.env.PIVOT_AGENT_SEMANTIC_CACHE_ROOT = previousSemanticCacheRoot;
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(semanticCacheRoot, { recursive: true, force: true });
    }
});

test('workspace tools reject symbolic-link and junction escapes before reading, searching, or patching', async t => {
    const root = createWorkspace();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-workspace-outside-'));
    const link = path.join(root, 'linked');
    const grant = { path: root, label: 'Fixture' };
    try {
        fs.writeFileSync(path.join(outside, 'escape.js'), 'export const escaped = true;\n', 'utf8');
        try {
            fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
        } catch (error) {
            t.skip(`当前测试环境无法创建目录链接：${error.code || error.message}`);
            return;
        }
        await assert.rejects(
            () => runLocalWorkspaceTask({ toolName: 'workspace.read', input: { path: 'linked/escape.js' }, grant, confirmAction: async () => true }),
            error => error.code === 'LOCAL_WORKSPACE_PATH_DENIED'
        );
        await assert.rejects(
            () => runLocalWorkspaceTask({ toolName: 'workspace.search', input: { path: 'linked', query: 'escaped' }, grant, confirmAction: async () => true }),
            error => error.code === 'LOCAL_WORKSPACE_PATH_DENIED'
        );
        await assert.rejects(
            () => runLocalWorkspaceTask({ toolName: 'workspace.patch', input: { changes: [{ path: 'linked/escape.js', content: 'changed\n' }] }, grant, confirmAction: async () => true }),
            error => error.code === 'LOCAL_WORKSPACE_PATH_DENIED'
        );
        await assert.rejects(
            () => runLocalWorkspaceTask({ toolName: 'workspace.definition', input: { path: 'linked/escape.js', line: 1, column: 14 }, grant, confirmAction: async () => true }),
            error => error.code === 'LOCAL_WORKSPACE_SEMANTIC_QUERY_FAILED'
        );
        await assert.rejects(
            () => runLocalWorkspaceTask({ toolName: 'workspace.symbols', input: { path: 'linked', language: 'javascript', query: 'escaped' }, grant, confirmAction: async () => true }),
            error => error.code === 'LOCAL_WORKSPACE_SEMANTIC_INDEX_FAILED'
        );
        assert.equal(fs.readFileSync(path.join(outside, 'escape.js'), 'utf8'), 'export const escaped = true;\n');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});
