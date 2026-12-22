'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runLocalWorkspaceTask } = require('../desktop/local-workspace-automation');
const { normalizeWorkspaceTask } = require('../server/services/local-workspace-connector-tools');
const { workspaceSnapshotForPreview } = require('../server/services/agent-task-effect-executor');

function fixture(t) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-development-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
    const root = path.join(temp, '项目');
    const env = { ...process.env, PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT: path.join(temp, 'snapshots') };
    const grant = { path: root, managedWorktrees: {} };
    const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    fs.mkdirSync(path.join(root, '业务'), { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    git('config', 'user.name', 'Pivot');
    git('config', 'user.email', 'fixture@example.invalid');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '按照开发规范进行修改');
    fs.writeFileSync(path.join(root, '开发规范.md'), '修改前先读取文件');
    fs.writeFileSync(path.join(root, '业务', 'AGENTS.md'), '本目录需保留换行');
    fs.writeFileSync(path.join(root, '业务', '入口.js'), 'export const enabled = false;\n');
    fs.writeFileSync(path.join(root, '旧版.md'), '原文件\n');
    const worktreeName = 'demo';
    const tree = path.join(root, '.pivot-worktrees', worktreeName);
    const run = (action, input = {}, confirmAction = async () => true) => {
        const toolName = 'workspace.' + action;
        const args = { worktreeName, ...input };
        return runLocalWorkspaceTask({ toolName, input: normalizeWorkspaceTask(toolName, args), grant, env, confirmAction,
            onManagedWorktreeCreated: async record => { grant.managedWorktrees[record.name] = record; } });
    };
    function initialize() {
        git('add', '.');
        git('commit', '-qm', '基线');
    }
    const start = async () => {
        initialize();
        return run('git_worktree', { name: worktreeName, branch: 'codex/test' });
    };
    return { root, tree, start, run, env, grant, initialize };
}

async function checkProjectSessions(t, user, projectId) {
    const express = require('express');
    const { normalizePage, normalizeLimit } = require('../server/http');
    const { createSessionsRouter } = require('../server/routes/sessions');
    const { execute } = require('../server/db/client');
    const app = express();
    app.use(express.json(), createSessionsRouter({ normalizePage, normalizeLimit, logAction() {},
        authMiddleware(req, res, next) { req.user = user; next(); } }));
    app.use((error, req, res, _next) => res.status(error.status || 500).json({ error: error.code }));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port + '/sessions';
    const create = async workspaceProjectId => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceProjectId, title: '项目会话测试' }) });
    const ids = [];
    t.after(async () => { for (const id of ids) await execute('DELETE FROM sessions WHERE user_id = ? AND id = ?', [user.id, id]); });
    for (const id of [projectId, undefined]) {
        const res = await create(id);
        assert.equal(res.status, 200);
        ids.push((await res.json()).id);
    }
    assert.equal((await create('invalid')).status, 400);
    assert.equal((await create('c'.repeat(32))).status, 409);
    const response = await fetch(url + '?workspaceProjectId=' + projectId);
    assert.equal(response.status, 200);
    const sessions = await response.json();
    assert.equal(sessions.total, 1);
    assert.deepEqual(sessions.data.map(item => item.id), [ids[0]]);
}

test('隔离数据库的 Agent 经授权账本、连接器队列和桌面执行器登记工作树与增量快照',
    { skip: !/^pivot_test_/.test(process.env.PG_TEST_SCHEMA || ''), timeout: 360000 }, async t => {
        const crypto = require('node:crypto');
        const { queryOne, execute } = require('../server/db/client');
        const { issueDeviceChallenge, registerLocalDevice } = require('../server/services/agent-local-devices');
        const { heartbeatConnector, claimConnectorTask, completeConnectorTask } = require('../server/services/agent-local-connector');
        const { createTaskTransaction, transitionTaskTransaction, getTaskTransactionForUser } = require('../server/services/agent-task-transactions');
        const { executeAndCommitTaskTransaction } = require('../server/services/agent-task-effect-executor');
        const { executeToolByName } = require('../server/services/agent-tool-runtime');
        const { formatToolList } = require('../server/services/agent-tool-catalog');
        const { setTimeout: delay } = require('node:timers/promises');
        const { root, tree, grant, env, initialize } = fixture(t);
        const docker = env.PIVOT_CAPABILITY_WORKER_ENABLED === 'true' && env.PIVOT_AGENT_WORKSPACE_WORKER_IMAGE;
        if (docker) fs.writeFileSync(path.join(root, 'feature.test.js'), "require('node:assert').equal(require('./业务/入口.js').enabled, true);\n");
        initialize();
        const previous = process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET;
        process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET = crypto.randomBytes(32).toString('hex');
        t.after(() => {
            if (previous === undefined) delete process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET;
            else process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET = previous;
        });
        const user = await queryOne('SELECT id, role, unit FROM users ORDER BY id LIMIT 1');
        const deviceId = crypto.randomUUID();
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
        const { nonce } = await issueDeviceChallenge(user, { purpose: 'register', deviceId });
        await registerLocalDevice(user, { deviceId, deviceName: '本机测试', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
            nonce, signature: crypto.sign(null, Buffer.from('register:' + nonce + ':' + deviceId), privateKey).toString('base64') });
        await heartbeatConnector(user, { deviceId, grants: { local_workspace: { authorized: true, editVersion: 2 } } });
        const run = { id: crypto.randomUUID(), user_id: user.id, goal: '工作区开发', status: 'running', tool_policy: 'all', approval_policy: 'safe_mcp_auto' };
        await execute("INSERT INTO agent_runs (id, user_id, title, goal, status, metadata, created_at, updated_at) VALUES (?, ?, '工作区测试', ?, 'running', '{}', NOW(), NOW())",
            [run.id, user.id, run.goal]);
        t.after(async () => {
            await execute('DELETE FROM agent_runs WHERE id = ?', [run.id]);
            await execute('DELETE FROM agent_local_connector_tasks WHERE device_id = ?', [deviceId]);
            await execute('DELETE FROM agent_local_connector_grants WHERE device_id = ?', [deviceId]);
            await execute('DELETE FROM agent_local_devices WHERE device_id = ?', [deviceId]);
        });
        const tx = await createTaskTransaction({ run, user });
        await transitionTaskTransaction(tx.id, user, 'executing');
        const tools = await formatToolList(user, { toolPolicy: 'all' });
        async function withDevice(invocation) {
            let done = false;
            const poll = async () => {
                while (!done && !t.signal.aborted) {
                    const { task, claimToken } = await claimConnectorTask(user, { deviceId });
                    if (!task) { await delay(50); continue; }
                    try {
                        const result = await runLocalWorkspaceTask({ toolName: task.toolName, input: task.input, grant, env, confirmAction: async () => true,
                            onManagedWorktreeCreated: async record => { grant.managedWorktrees[record.name] = record; } });
                        assert.equal(task.input.workspaceProjectId, project.projectId);
                        assert.equal(task.input.workspaceActivationId, project.activationId);
                        return await completeConnectorTask(user, task.id, { deviceId, claimToken, result: { ...result,
                            workspaceProjectId: project.projectId, workspaceActivationId: project.activationId } });
                    } catch (error) {
                        await completeConnectorTask(user, task.id, { deviceId, claimToken, success: false, error: { code: error.code, message: error.message } });
                        throw error;
                    }
                }
            };
            try { return (await Promise.all([invocation, poll()]))[0]; }
            finally { done = true; }
        }
        let stepIndex = 0;
        function invoke(action, input) {
            const name = 'mcp.0.workspace.' + action;
            assert.ok(tools.some(tool => tool.name === name), name);
            const invocation = executeToolByName(name, { deviceId, ...input }, user, tools, {
                run, taskTransactionId: tx.id, stepId: action + ++stepIndex, stepIndex, autonomous: true, approvalGranted: true, allowApproval: true
            });
            return action === 'git_merge' ? invocation : withDevice(invocation).then(result => result.structuredContent);
        }
        const worktreeName = 'demo';
        const check = { worktreeName, command: 'node_test', args: ['feature.test.js'] };
        const { createConnectorTask } = require('../server/services/agent-local-connector');
        await assert.rejects(createConnectorTask('workspace.test', { ...check, deviceId }, user), { code: 'LOCAL_WORKSPACE_CHECK_VERSION_REQUIRED' });
        const project = { authorized: true, editVersion: 2, checkVersion: 2, projectVersion: 3, projectId: 'a'.repeat(32), activationId: '1'.repeat(32) };
        Object.assign(grant, project);
        await heartbeatConnector(user, { deviceId, grants: { local_workspace: project } });
        await assert.rejects(createConnectorTask('workspace.test', { ...check, deviceId }, user), { code: 'AGENT_EXECUTION_GRANT_REQUIRED' });
        await checkProjectSessions(t, user, project.projectId);
        const created = await invoke('git_worktree', { name: worktreeName, branch: 'codex/demo', steps: [{ title: '修复入口', paths: ['业务/入口.js'], check: { command: 'node_test', args: ['feature.test.js'] } }] });
        assert.equal(created.worktreeName, worktreeName);
        assert.equal(created.workspaceProjectId, project.projectId);
        const { getWorkspaceProjectDashboard } = require('../server/services/workspace-project-dashboard');
        const overview = await getWorkspaceProjectDashboard(user, project.projectId, { runId: run.id });
        assert.equal(overview.tasks[0].owner, grant.managedWorktrees.demo.owner);
        await assert.rejects(getWorkspaceProjectDashboard(user, project.projectId, { runId: 'missing' }), { status: 404 });
        await assert.rejects(getWorkspaceProjectDashboard(user, project.projectId, { limit: '1.5' }), { status: 400 });
        const connector = require('../server/services/agent-local-connector');
        const probe = await createConnectorTask('workspace.inspect', { deviceId }, user, { workspaceRunId: run.id });
        const claim = await claimConnectorTask(user, { deviceId });
        const proof = { deviceId, claimToken: claim.claimToken };
        await connector.checkConnectorTask(user, probe.id, proof);
        const queued = await createConnectorTask('workspace.inspect', { deviceId }, user, { workspaceRunId: run.id });
        const { updateAppAvailability } = require('../server/services/app-availability');
        const admin = await queryOne("SELECT id, role, username FROM users WHERE username = 'admin'");
        await updateAppAvailability(admin, 'code-workspace', false);
        try {
            await assert.rejects(getWorkspaceProjectDashboard(user, project.projectId), { code: 'APP_DISABLED' });
            await assert.rejects(connector.checkConnectorTask(user, probe.id, proof), { code: 'APP_DISABLED' });
            await assert.rejects(createConnectorTask('workspace.inspect', { deviceId }, user), { code: 'APP_DISABLED' });
            assert.equal((await claimConnectorTask(user, { deviceId })).task, null);
            await assert.rejects(connector.waitForConnectorTask(queued.id, user), { code: 'APP_DISABLED' });
        } finally { await updateAppAvailability(admin, 'code-workspace', true); }
        await execute("UPDATE agent_local_connector_tasks SET lease_expires_at = NOW() - INTERVAL '1 minute' WHERE id = ?", [probe.id]);
        await connector.reclaimConnectorTasks();
        await assert.rejects(connector.waitForConnectorTask(probe.id, user), { code: 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN' });
        await assert.rejects(completeConnectorTask(user, probe.id, { ...proof, result: {} }), { code: 'LOCAL_CONNECTOR_CLAIM_INVALID' });
        await heartbeatConnector(user, { deviceId, grants: { local_workspace: { ...project, projectId: 'b'.repeat(32) } } });
        await assert.rejects(createConnectorTask('workspace.inspect', { deviceId }, user, { workspaceRunId: run.id }),
            { code: 'LOCAL_WORKSPACE_PROJECT_CHANGED' });
        await heartbeatConnector(user, { deviceId, grants: { local_workspace: project } });
        if (docker) assert.equal((await invoke('test', check)).result.exitCode, 1);
        const file = '业务/入口.js';
        const read = await invoke('read', { path: file, worktreeName });
        const output = await invoke('patch', { worktreeName, changes: [
            { path: file, op: 'replace', oldText: 'false', newText: 'true', expectedDigest: read.digest }
        ] });
        const current = await getTaskTransactionForUser(tx.id, user);
        assert.equal(current.workspaceSnapshot.shadowWorktrees[0].archiveDigest, output.recoverySnapshot.archiveDigest);
        assert.match(fs.readFileSync(path.join(tree, file), 'utf8'), /true/);
        assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /false/);
        const { buildAgentResumeContext } = require('../server/services/agent-checkpoints');
        const resume = await buildAgentResumeContext(run.id);
        const restored = resume.observations.find(item => item.tool === 'task.workspace_resume').output.trees[0];
        assert.equal(restored.worktreeName, worktreeName);
        assert.equal(restored.projectId, project.projectId);
        assert.equal(restored.lastTool, 'mcp.0.workspace.patch');
        assert.ok(restored.completedPatches.some(hash => /^[a-f0-9]{64}$/.test(hash)));
        assert.equal(restored.plan.steps[0].status, 'changed');
        const transactions = require('../server/services/agent-task-transactions');
        await transactions.recordTaskTransactionVerification(tx.id, user, { outcomeStatus: 'needs_input' });
        const continued = await transactions.resumeTaskTransactionAfterInput(tx.id, user, { goal: run.goal });
        assert.equal(continued.status, 'executing');
        assert.ok(continued.resourceLeases.every(lease => !lease.releasedAt));
        const { loadVerificationEvidence } = require('../server/services/agent-verification-evidence');
        const { verifyTaskOutcome } = require('../server/services/agent-verification');
        const verify = async () => verifyTaskOutcome({ answer: '已完成', runId: run.id, observations: await loadVerificationEvidence(run.id, user, []) });
        assert.equal((await verify()).outcomeStatus, 'needs_input');
        if (docker) {
            assert.equal(restored.checks[0].passed, false);
            assert.equal((await invoke('test', check)).result.exitCode, 0);
            await invoke('git_diff', { worktreeName });
            const report = await verify();
            assert.equal(report.outcomeStatus, 'verified', JSON.stringify(report.rules));
            assert.equal(report.workspaceChecks[0].checks[0].failures, 1);
        }
        await invoke('git_commit', { worktreeName, paths: [file], message: '修复示例' });
        await invoke('git_diff', { worktreeName });
        const pending = await invoke('git_merge', { branch: 'codex/demo' });
        assert.equal(pending.staged, true);
        assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /false/);
        const report = await require('../server/services/agent-verification').verifyAndRecordTaskOutcome({
            runId: run.id, run: { ...run, metadata: { taskTransactionId: tx.id } }, user,
            taskContract: { acceptance: { minLength: 1 } }, answer: '完成入口修复，等待审核。', observations: []
        }, { workspaceReview: { getModel: async () => ({ id: 1 }),
            callModelJson: async () => ({ passed: true, summary: '修复入口开关。', findings: [] }) } });
        if (!docker) {
            assert.equal(report.outcomeStatus, 'needs_input');
            await assert.rejects(transactions.resumeTaskTransactionAfterInput(tx.id, user, {}), { code: 'AGENT_TASK_RESUME_EFFECT_REVIEW_REQUIRED' });
            return;
        }
        assert.equal(report.outcomeStatus, 'verified', JSON.stringify(report.rules));
        assert.equal(report.workspaceChecks[0].review.passed, true);
        assert.equal(report.taskTransaction.status, 'awaiting_commit');
        await execute("UPDATE agent_runs SET status = 'awaiting_commit', tool_policy = 'all' WHERE id = ?", [run.id]);
        await withDevice(executeAndCommitTaskTransaction(tx.id, user));
        assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /true/);
    });

test('大仓库在隔离分支读取分层规范，修改、新建、改名和删除后可由 Git 基线恢复', async t => {
    const { root, tree, start, run, env } = fixture(t);
    const many = path.join(root, '资料');
    fs.mkdirSync(many);
    for (let i = 0; i < 1001; i++) fs.writeFileSync(path.join(many, i + '.md'), '基线\n');
    const created = await start();
    assert.deepEqual(created.instructions.map(rule => rule.path), ['AGENTS.md', '开发规范.md']);
    const file = '业务/入口.js';
    const inspect = await run('inspect', { path: file });
    assert.deepEqual(inspect.instructions.map(rule => rule.scope), ['.', '.', '业务']);
    const read = await run('read', { path: file });
    const old = await run('read', { path: '旧版.md' });
    const changes = [
        { path: file, op: 'replace', expectedDigest: read.digest, oldText: 'false', newText: 'true' },
        { path: '业务/新文件.md', op: 'create', content: '添加说明\n' },
        { path: '旧版.md', op: 'rename', to: '业务/新版.md', expectedDigest: old.digest }
    ];
    const result = await run('patch', { changes });
    assert.equal(result.recoverySnapshot.fileCount, 4);
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), read.content);
    assert.ok(!fs.existsSync(path.join(tree, '旧版.md')));
    const diff = await run('git_diff');
    assert.match(diff.diff, /业务\/新文件\.md/);
    assert.match(diff.diff, /enabled = true/);
    const patch = await run('patch', { changes: [{ op: 'delete', path: '业务/新版.md', expectedDigest: old.digest }] });
    const snapshot = workspaceSnapshotForPreview({ effectType: 'mcp.workspace.patch', commitMode: 'preview', request: { input: { worktreeName: 'demo' } } },
        { structuredContent: patch });
    const targetName = 'recovered';
    const recovered = await run('restore_snapshot', { ...snapshot, targetName });
    assert.equal(recovered.restoredFileCount, 1006);
    const restored = path.join(env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT, 'restored', targetName);
    assert.ok(!fs.existsSync(path.join(restored, '旧版.md')));
    assert.ok(!fs.existsSync(path.join(restored, '业务/新版.md')));
    assert.match(fs.readFileSync(path.join(restored, file), 'utf8'), /enabled = true/);
    assert.match(fs.readFileSync(path.join(restored, '资料/1000.md'), 'utf8'), /基线/);
    await assert.rejects(run('restore_snapshot', { ...snapshot, targetName }), { code: 'AGENT_WORKSPACE_RECOVERY_RESTORE_TARGET_EXISTS' });
});

test('隔离工作树的多份新文件合计超限时提供分批预览，不生成交付摘要', async t => {
    const { start, tree, run } = fixture(t);
    await start();
    for (let i = 0; i < 5; i++) {
        fs.writeFileSync(path.join(tree, '新增' + i + '.txt'), ('内容' + i + '\n').repeat(60000));
    }
    const result = await run('git_diff');
    assert.equal(result.sourceDigest, null);
    assert.equal(result.truncated, true);
    assert.equal(result.preview.shown, 5);
    assert.match(result.diff, /内容4/);
    assert.match(result.warning, /不能用于交付核验/);
    fs.writeFileSync(path.join(tree, 'config.json'), '{}');
    await assert.rejects(run('git_diff'), { code: 'LOCAL_WORKSPACE_DIFF_PROTECTED' });
});

test('受控工作树支持部署脚本与根配置模板，保护私人设置并完整登记新文件差异', async t => {
    const { start, run, root } = fixture(t);
    await start();
    const paths = ['Dockerfile', 'docker/服务/App.Dockerfile', '.gitignore', '.dockerignore', '.env.example',
        '.githooks/pre-commit', 'desktop/安装.nsh', 'scripts/安装.ps1', 'scripts/打包.bat', 'docker/requirements.lock'];
    const changes = paths.map(file => ({ op: 'create', path: file, content: '# 项目配置\n' }));
    const patch = await run('patch', { changes });
    const diff = await run('git_diff');
    assert.ok(patch.sourceDigest);
    assert.equal(patch.sourceDigest, diff.sourceDigest);
    for (const file of paths) {
        assert.equal((await run('read', { path: file })).content, '# 项目配置\n');
        assert.ok(diff.diff.includes(file));
        assert.ok(!fs.existsSync(path.join(root, file)));
    }
    for (const file of ['.env', '.env.local', '.env.local.js', 'nested/.env.example', 'config.json', 'secret.pem', 'data.bin']) {
        await assert.rejects(run('patch', { changes: [{ path: file, op: 'create', content: '拒绝' }] }), { status: 403 });
    }
});

test('操作前拒绝歧义、重复路径、覆盖和缺失摘要，确认期间文件变化回滚整批', async t => {
    const { start, run, tree } = fixture(t);
    await start();
    const file = '旧版.md';
    const { digest, content } = await run('read', { path: file });
    const rename = { path: file, op: 'rename', expectedDigest: digest, to: '已有.md' };
    const patch = (changes, confirm) => run('patch', { changes }, confirm);
    fs.writeFileSync(path.join(tree, '已有.md'), '重复重复');
    const existing = await run('read', { path: '已有.md' });
    assert.throws(() => patch([{ path: file, op: 'delete' }]), { code: 'LOCAL_WORKSPACE_DIGEST_REQUIRED' });
    assert.throws(() => patch([{ path: file }]), { code: 'LOCAL_WORKSPACE_CHANGE_INVALID' });
    assert.throws(() => patch(Array(33).fill(rename)), { code: 'LOCAL_WORKSPACE_CHANGES_LIMIT' });
    await assert.rejects(patch([rename]), { code: 'LOCAL_WORKSPACE_FILE_EXISTS' });
    await assert.rejects(patch([{ path: file, op: 'create', content: '' }]), { code: 'LOCAL_WORKSPACE_FILE_EXISTS' });
    await assert.rejects(patch([{ path: file, content: '' }]), { code: 'LOCAL_WORKSPACE_DIGEST_REQUIRED' });
    await assert.rejects(patch([{ path: '已有.md', op: 'replace', oldText: '重复', newText: '新', expectedDigest: existing.digest }]),
        { code: 'LOCAL_WORKSPACE_MATCH_CONFLICT' });
    const del = { path: file, op: 'delete', expectedDigest: digest };
    await assert.rejects(patch([del, del]), { code: 'LOCAL_WORKSPACE_DUPLICATE_PATH' });
    await assert.rejects(patch([del], async () => false), { code: 'LOCAL_WORKSPACE_USER_CANCELLED' });
    assert.equal(fs.readFileSync(path.join(tree, file), 'utf8'), content);
    await assert.rejects(patch([{ op: 'create', path: '新增/示例.md', content: '内容' }, del], async () => {
        fs.writeFileSync(path.join(tree, file), '其他人修改');
        return true;
    }), { code: 'LOCAL_WORKSPACE_DIGEST_MISMATCH' });
    assert.ok(!fs.existsSync(path.join(tree, '新增')));
    assert.equal(fs.readFileSync(path.join(tree, file), 'utf8'), '其他人修改');
});

test('大文件可按行局部编辑，快照无法保存时恢复原内容', async t => {
    const { root, start, run, tree, env } = fixture(t);
    const file = '大文件.js';
    fs.writeFileSync(path.join(root, file), 'const x = true;\n' + '// 注释\n'.repeat(90000));
    await start();
    await assert.rejects(run('read', { path: file }), { code: 'LOCAL_WORKSPACE_FILE_TOO_LARGE' });
    const first = await run('read', { path: file, startLine: 1, endLine: 1 });
    assert.equal(first.content.trim(), 'const x = true;');
    const change = { path: file, op: 'replace', expectedDigest: first.digest, oldText: 'true', newText: 'false' };
    fs.writeFileSync(env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT, '阻塞目录');
    await assert.rejects(run('patch', { changes: [change] }));
    assert.equal(fs.readFileSync(path.join(tree, file), 'utf8'), fs.readFileSync(path.join(root, file), 'utf8'));
    fs.unlinkSync(env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT);
    await run('patch', { changes: [change] });
    assert.equal((await run('read', { path: file, startLine: 1, endLine: 1 })).content.trim(), 'const x = false;');
});

test('桌面确认期间撤销授权会阻止创建工作树，目录和分支均保持原状', async t => {
    const { root, initialize } = fixture(t);
    initialize();
    const { createLocalAuthorizationManager } = require('../desktop/local-authorizations');
    const manager = createLocalAuthorizationManager({
        app: { getPath: () => path.dirname(root) },
        dialog: {
            showOpenDialog: async () => ({ canceled: false, filePaths: [root] }),
            showMessageBox: async () => {
                manager.revokeLocalAuthorization('local_workspace');
                return { response: 0 };
            }
        },
        getMainWindow: () => null
    });
    const result = await manager.grantLocalAuthorization('local_workspace');
    assert.equal(result.status.grants.local_workspace.editVersion, 2);
    assert.equal(result.status.grants.local_workspace.projectVersion, 3);
    await assert.rejects(manager.executeLocalMcpTool({ toolName: 'workspace.git_merge', connectorTask: true,
        input: { branch: 'codex/demo', workspaceOwner: 'first', delivery: {} } }), { code: 'LOCAL_WORKSPACE_CONNECTOR_REQUIRED' });
    await assert.rejects(manager.executeLocalMcpTool({ toolName: 'workspace.git_merge', input: { branch: 'codex/demo' } },
        { connectorTask: true }), { code: 'LOCAL_WORKSPACE_CONNECTOR_REQUIRED' });
    await assert.rejects(manager.executeLocalMcpTool({ toolName: 'workspace.git_worktree',
        input: { branch: 'codex/demo', name: 'demo', workspaceProjectId: result.status.grants.local_workspace.projectId,
            workspaceActivationId: result.status.grants.local_workspace.activationId } }, { connectorTask: true }), /授权已变化/);
    assert.equal(fs.existsSync(path.join(root, '.pivot-worktrees')), false);
    assert.equal(execFileSync('git', ['branch', '--list', 'codex/demo'], { cwd: root, encoding: 'utf8', windowsHide: true }), '');
});
