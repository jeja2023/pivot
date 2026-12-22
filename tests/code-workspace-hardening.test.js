'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { normalizeWorkspaceTask } = require('../server/services/local-workspace-connector-tools');
const { verifyWorkspaceChecks } = require('../server/services/workspace-verification');
const { reviewWorkspaceChanges } = require('../server/services/workspace-review');
const { writeJsonAtomic } = require('../desktop/atomic-json');
const { isSensitiveSnapshotFile, createWorkspaceRecoverySnapshot } = require('../desktop/workspace-recovery-snapshot');
const { workspaceInstructions } = require('../desktop/workspace-instructions');
const { extractProjectFacts } = require('../desktop/workspace-project-facts');
const { findWorkspaceDefinition, findPythonWorkspaceSymbols } = require('../desktop/workspace-semantic-index');

test('safeRelativePath 拒绝 git_commit/patch 传入根目录点号，同时允许 git_commit 提交超过 32 个路径', () => {
    assert.throws(
        () => normalizeWorkspaceTask('workspace.git_commit', { message: 'commit all', paths: ['.'] }, {}),
        err => err.code === 'LOCAL_WORKSPACE_PATH_DENIED'
    );
    assert.throws(
        () => normalizeWorkspaceTask('workspace.git_commit', { message: 'commit all', paths: ['./'] }, {}),
        err => err.code === 'LOCAL_WORKSPACE_PATH_DENIED'
    );
    assert.throws(
        () => normalizeWorkspaceTask('workspace.patch', { worktreeName: 'wt-1', changes: [{ op: 'write', path: '.', content: 'x' }] }, {}),
        err => err.code === 'LOCAL_WORKSPACE_PATH_DENIED'
    );
    const paths = Array.from({ length: 40 }, (_, i) => `src/file-${i}.js`);
    const task = normalizeWorkspaceTask('workspace.git_commit', { message: 'merge 40 files', paths }, {});
    assert.equal(task.paths.length, 40);
});

test('verifyWorkspaceChecks 保留前置 git_diff / git_worktree_remove 状态并按 input.workspaceProjectId 回退', () => {
    const digest = 'a'.repeat(64);
    const diffText = 'diff --git a/a.js b/a.js\n+1\n';
    const observations = [
        {
            evidenceId: 'step:1',
            tool: 'mcp.0.workspace.git_diff',
            input: { worktreeName: 'wt-1', deviceId: 'dev-1' },
            output: {
                action: 'workspace.git_diff',
                worktreeName: 'wt-1',
                workspaceDeviceId: 'dev-1',
                workspaceProjectId: 'proj-1',
                sourceDigest: digest,
                diff: diffText,
                workspace: { branch: 'feat/a', head: '123456', dirty: false },
                project: { files: ['a.js'], primaryHead: '000000', primaryBranch: 'main' }
            }
        },
        {
            evidenceId: 'step:2',
            tool: 'mcp.0.workspace.git_worktree_remove',
            input: { name: 'wt-2', deviceId: 'dev-1', workspaceProjectId: 'proj-1' },
            output: { action: 'workspace.git_worktree_remove', worktreeName: 'wt-2', workspaceDeviceId: 'dev-1', removed: true }
        }
    ];
    const results = verifyWorkspaceChecks(observations, 'run-1');
    const tree1 = results.find(t => t.worktreeName === 'wt-1');
    const tree2 = results.find(t => t.worktreeName === 'wt-2');
    assert.ok(tree1, '前置 git_diff 的工作树状态应被保留');
    assert.equal(tree1.diff?.digest, createHash('sha256').update(diffText).digest('hex'));
    const partial = { ...observations[0], output: { ...observations[0].output, truncated: true } };
    assert.equal(verifyWorkspaceChecks([...observations, partial], 'run-1').find(t => t.worktreeName === 'wt-1').diff, null);
    assert.ok(tree2, '前置 git_worktree_remove 的工作树状态应被保留');
    assert.equal(tree2.projectId, 'proj-1');
    assert.equal(tree2.passed, false);
    assert.ok(tree2.gaps.some(gap => gap.includes('请核对工作树和修改回执')));
});

test('reviewWorkspaceChanges 在后续存在带 base 参数的 git_diff 时仍能定位原始完整差异', async () => {
    const diffText = 'diff --git a/app.js b/app.js\n+const ok = true;\n';
    const diffDigest = createHash('sha256').update(diffText).digest('hex');
    const sourceDigest = 'b'.repeat(64);
    const tree = {
        device: 'dev-1',
        projectId: 'proj-1',
        worktreeName: 'wt-1',
        modified: true,
        passed: true,
        files: ['app.js'],
        steps: [],
        checks: [{ request: { command: 'npm', args: ['test'] }, exitCode: 0 }],
        gaps: [],
        diff: { sourceDigest, digest: diffDigest, evidenceId: 'step:10', branch: 'feat/x', head: 'abc' }
    };
    const observations = [
        {
            evidenceId: 'step:10',
            tool: 'mcp.0.workspace.git_diff',
            input: { worktreeName: 'wt-1', deviceId: 'dev-1' },
            output: { worktreeName: 'wt-1', workspaceDeviceId: 'dev-1', workspaceProjectId: 'proj-1', diff: diffText }
        },
        {
            evidenceId: 'step:11',
            tool: 'mcp.0.workspace.git_diff',
            input: { worktreeName: 'wt-1', deviceId: 'dev-1', base: 'main' },
            output: { worktreeName: 'wt-1', workspaceDeviceId: 'dev-1', workspaceProjectId: 'proj-1', diff: 'other diff' }
        }
    ];
    const report = { workspaceChecks: [tree], taskContract: { goal: 'test', constraints: [], deliverables: [] }, rules: [], hardFailures: [], outcomeStatus: 'completed' };
    await reviewWorkspaceChanges(report, { run: { id: 'run-1', model_id: 'm1' }, user: { id: 1 }, observations }, {
        getModel: async () => ({ id: 'm1', context_window: 32768 }),
        callModelJson: async () => ({ passed: true, summary: '审查通过', findings: [] })
    });
    assert.equal(tree.review.passed, true);
    assert.equal(tree.passed, true);
});

test('writeJsonAtomic 连续高频写入不发生临时文件碰撞且保留完整 JSON', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-atomic-'));
    const target = path.join(dir, 'auth.json');
    try {
        for (let i = 0; i < 30; i += 1) {
            writeJsonAtomic(target, { seq: i, items: ['a', 'b'] });
        }
        const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
        assert.equal(parsed.seq, 29);
        const leftovers = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
        assert.equal(leftovers.length, 0);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('恢复快照敏感文件过滤拦截 .env.* / .ssh / .aws / config.json 与硬链接，保留 .env.example', () => {
    assert.equal(isSensitiveSnapshotFile('.env.example'), false);
    assert.equal(isSensitiveSnapshotFile('.env.local'), true);
    assert.equal(isSensitiveSnapshotFile('.ssh/id_ed25519'), true);
    assert.equal(isSensitiveSnapshotFile('.aws/credentials'), true);
    assert.equal(isSensitiveSnapshotFile('config.json'), true);
    assert.equal(isSensitiveSnapshotFile('.netrc'), true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-snap-'));
    try {
        const orig = path.join(dir, 'orig.txt');
        const link = path.join(dir, 'hardlink.txt');
        fs.writeFileSync(orig, 'hello');
        fs.linkSync(orig, link);
        assert.throws(
            () => createWorkspaceRecoverySnapshot({ root: dir, primaryRoot: dir, worktreeName: 'wt-1', changedPaths: ['hardlink.txt'], env: { PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT: path.join(dir, 'out') } }),
            err => err.code === 'AGENT_WORKSPACE_RECOVERY_PATH_DENIED'
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('workspaceInstructions 在单个规范文件超限时降级而不中断整体读取', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-inst-'));
    try {
        fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'x'.repeat(600 * 1024));
        fs.writeFileSync(path.join(dir, '开发规范.md'), '# 规范\n内容');
        const resolvePath = (root, rel) => path.resolve(root, rel);
        const list = workspaceInstructions(dir, '.', resolvePath);
        assert.equal(list.length, 2);
        assert.equal(list[0].unavailable, true);
        assert.ok(list[1].content.includes('规范'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('workspace-project-facts 正确统计 SQL 行号且 Python 导入正则抗超长点号回溯', () => {
    const sql = 'SELECT 1;\n\nCREATE TABLE users (\n  id INT\n);\n\nALTER TABLE users ADD COLUMN name TEXT;\n';
    const sqlFacts = extractProjectFacts('/tmp', 'schema.sql', sql);
    assert.equal(sqlFacts.tables[0].line, 3);
    assert.equal(sqlFacts.tables[1].line, 7);

    const start = Date.now();
    const evilPy = 'from ' + '.'.repeat(5000) + ' import x\nfrom .pkg.mod import helper as h\n';
    const pyFacts = extractProjectFacts('/tmp', 'mod.py', evilPy);
    assert.ok(Date.now() - start < 500, '正则解析不应发生回溯卡顿');
    assert.equal(pyFacts.imports.length, 1);
    assert.equal(pyFacts.imports[0].local, 'h');
});

test('workspace-semantic-index 跳过 .venv 并拦截非源码或超限语义查询', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-sem-'));
    try {
        fs.mkdirSync(path.join(dir, '.venv', 'lib'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.venv', 'lib', 'third_party.py'), 'def venv_only():\n    pass\n');
        fs.writeFileSync(path.join(dir, 'app.py'), 'def project_fn():\n    return 1\n');
        fs.writeFileSync(path.join(dir, 'notes.txt'), 'plain text');
        assert.throws(() => findWorkspaceDefinition(dir, { path: 'notes.txt', line: 1, column: 1 }), /源码文件/);
        const pyResult = await findPythonWorkspaceSymbols(dir, { query: '' });
        assert.equal(pyResult.symbols.some(s => s.name === 'venv_only'), false);
        assert.equal(pyResult.symbols.some(s => s.name === 'project_fn'), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
