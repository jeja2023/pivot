'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { createLocalAuthorizationManager } = require('../desktop/local-authorizations');
const { runGit } = require('../desktop/local-workspace-automation');
const { initializeProject } = require('../desktop/workspace-starters');
const { workspaceProfile } = require('../desktop/workspace-profile');
const { projectSettings } = require('../desktop/workspace-registry');
const { extractProjectFacts } = require('../desktop/workspace-project-facts');
const { TOOLCHAIN_TESTS, normalizeCheckCommand } = require('../server/services/workspace-check-commands');
const { verifyWorkspaceChecks } = require('../server/services/workspace-verification');
const { checkProjectResult } = require('../server/services/workspace-project-bindings');
const { workspaceMemorySourceReference } = require('../server/services/workspace-memory-source-lifecycle');
const { testsRan, runToolchain } = require('../docker/capability-workers/workspace-runner/toolchains');
const { parseArgs } = require('../scripts/build_workspace_languages');
const { acceptReceipt } = require('../scripts/verify_workspace_templates');

function temp(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-projects-')));
    t.after(() => fs.rmSync(root, { force: true, recursive: true, maxRetries: 4 }));
    return root;
}

test('制备参数和正式模板验收拒绝未知目标、错配镜像、演练签名和空回执', () => {
    assert.equal(parseArgs(['--target', 'dotnet', '--offline']).target, 'dotnet');
    assert.throws(() => parseArgs(['--target', 'missing']), /未知参数/);
    assert.throws(() => parseArgs(['--offline', '--tools-image', 'tools:local']), /离线复建/);
    assert.equal(parseArgs(['--prepared-sdk', 'pivot-sdk:8']).prepared, 'pivot-sdk:8');
    assert.throws(() => parseArgs(['--prepared-sdk', 'pivot-sdk:8', '--dotnet-image', 'sdk:local']), /不能同时/);
    assert.throws(() => parseArgs(['--base-image', '--pull']), /镜像引用/);
    const image = 'sha256:' + 'c'.repeat(64);
    const receipt = { phase: 'test', passed: true, command: 'maven_test', sourceDigest: 'b'.repeat(64),
        exitCode: 0, timedOut: false, image, workerTrust: { verified: true } };
    assert.ok(acceptReceipt('maven', receipt, false, image));
    for (const change of [{ image: 'other' }, { sourceDigest: '' }, { command: 'gradle_test' }, { workerTrust: { verified: false } },
        { workerTrust: { verified: true, development: true } }, { phase: 'install' }, { timedOut: true }]) {
        assert.equal(acceptReceipt('maven', { ...receipt, ...change }, false, image), false);
    }
    assert.ok(acceptReceipt('maven', { ...receipt, workerTrust: { verified: true, development: true } }, true, image));
});

test('Maven 和 .NET 模板在 Git 中完整登记，与项目建议测试一致', async t => {
    const root = temp(t);
    for (const [template, command, file] of [['maven', 'maven_test', 'src/test/java/AppTest.java'], ['dotnet', 'dotnet_test', 'App.csproj']]) {
        const dir = path.join(root, template);
        fs.mkdirSync(dir);
        await initializeProject(dir, template, async () => true, runGit);
        assert.equal(workspaceProfile(dir).suggestedTests[0], command);
        assert.ok((await runGit(dir, ['ls-files'])).includes(file));
        assert.equal((await runGit(dir, ['status', '--porcelain'])).trim(), '');
    }
});

test('两个真实仓库保留独立工作树、设置与项目记忆，切回后拒绝旧队列，撤销不删除文件', async t => {
    const root = temp(t);
    const locations = ['订单', '库存'].map(name => path.join(root, name));
    for (const dir of locations) fs.mkdirSync(dir);
    let selected = locations[0], accepted = true;
    const options = {
        app: { getPath: () => root },
        dialog: { showOpenDialog: async () => ({ filePaths: [selected] }), showMessageBox: async () => ({ response: accepted ? 0 : 1 }) }
    };
    let manager = createLocalAuthorizationManager(options);
    const update = async options => (await manager.grantLocalAuthorization('local_workspace', options)).status;
    const active = status => status.grants.local_workspace;
    const call = (status, action, input = {}) => manager.executeLocalMcpTool({
        toolName: 'workspace.' + action, input: { workspaceOwner: 'owner', workspaceProjectId: active(status).projectId,
            workspaceActivationId: active(status).activationId, ...input }
    }, { connectorTask: true });
    const a = await update({ action: 'create', template: 'go' });
    assert.match(await runGit(selected, ['rev-parse', 'HEAD']), /^[a-f0-9]{40}/);
    assert.equal(a.workspaceRegistry.projects[0].profile.suggestedTests[0], 'go_test');
    const create = status => call(status, 'git_worktree', { name: 'task', branch: 'codex/feature' });
    await create(a);
    const first = active(a).projectId;
    await assert.rejects(update({ action: 'configure', projectId: first, image: 'image:latest' }), /镜像/);
    const image = 'sha256:' + 'a'.repeat(64);
    const configured = await update({ action: 'configure', projectId: first, requiredTest: 'go_test', image });
    selected = locations[1];
    const b = await update({ action: 'create', template: 'rust' });
    assert.equal(b.workspaceRegistry.projects.length, 2);
    assert.equal(b.workspaceRegistry.projects[0].image, '');
    assert.ok(!JSON.stringify(b).includes(image));
    assert.ok(!JSON.stringify(b.grants).includes(first));
    assert.ok(!JSON.stringify(b).includes(root.replaceAll('\\', '\\\\')));
    await assert.rejects(call(configured, 'inspect'), { code: 'LOCAL_WORKSPACE_PROJECT_CHANGED' });
    await create(b);
    assert.match((await call(b, 'read', { worktreeName: 'task', path: 'Cargo.toml' })).content, /edition/);
    accepted = false;
    assert.equal(active(await update({ action: 'switch', projectId: first })).projectId, active(b).projectId);
    accepted = true;
    manager = createLocalAuthorizationManager(options);
    const again = await update({ action: 'switch', projectId: first });
    assert.equal(again.workspaceRegistry.projects[0].treeCount, 1);
    assert.equal(again.workspaceRegistry.projects[0].image, image);
    await assert.rejects(call(configured, 'inspect'), { code: 'LOCAL_WORKSPACE_PROJECT_CHANGED' });
    await assert.rejects(call(again, 'read', { path: 'go.mod', worktreeName: 'task', workspaceOwner: 'other' }), { code: 'LOCAL_WORKSPACE_TASK_MISMATCH' });
    const inspect = await call(again, 'inspect', { worktreeName: 'task' });
    assert.equal(inspect.profile.requiredTest, 'go_test');
    const symbols = await call(again, 'symbols', { language: 'go', path: 'app.go', query: 'Add', worktreeName: 'task' });
    assert.equal(symbols.symbols[0].path, 'app.go');
    assert.equal(symbols.symbols[0].name, 'Add');
    assert.equal(inspect.projectMemory.path, 'docs/PIVOT_MEMORY.md');
    assert.equal((await call(again, 'git_diff', { worktreeName: 'task' })).project.requiredTest, 'go_test');
    assert.equal((await update({ action: 'forget', projectId: first })).grants.local_workspace.authorized, false);
    assert.equal(manager.revokeLocalAuthorization('local_workspace').workspaceRegistry.projects.length, 0);
    for (const dir of locations) assert.ok(fs.existsSync(path.join(dir, '.pivot-worktrees/task/README.md')));
});

test('拒绝覆盖现有文件、未知模板、受管目录和取消操作，保留旧授权和登记', async t => {
    const root = temp(t);
    const manager = createLocalAuthorizationManager({ app: { getPath: () => root } });
    const grant = { path: root, managedWorktrees: { old: { owner: 'original' } }, grantedAt: '2026' };
    manager.writeLocalAuthorizations({ version: 1, grants: { local_workspace: grant } });
    const legacy = manager.readLocalAuthorizations().grants.local_workspace;
    assert.equal(legacy.managedWorktrees.old.owner, 'original');
    assert.match(legacy.projectId, /^[0-9a-f]{32}$/);
    await assert.rejects(initializeProject(root, 'node', async () => true, runGit), /空的项目目录/);
    const dir = path.join(root, 'new');
    fs.mkdirSync(dir);
    await assert.rejects(initializeProject(dir, '../node', async () => true, runGit), /模板/);
    assert.equal(await initializeProject(dir, 'empty', async () => false, runGit), false);
    fs.mkdirSync(path.join(root, '.git'));
    await assert.rejects(initializeProject(path.join(root, '.git'), 'empty', async () => true, runGit), /工作树之外/);
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('静态识别项目依赖、构建方式与多语言声明，不回传脚本和私有源内容', t => {
    const root = temp(t);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'private', dev: 'private' }, dependencies: { vue: 'private' } }));
    fs.writeFileSync(path.join(root, 'pom.xml'), '<artifactId>spring-boot</artifactId>');
    const profile = workspaceProfile(root);
    assert.deepEqual(profile.frameworks.sort(), ['Spring Boot', 'vue']);
    assert.deepEqual(profile.scripts, ['test']);
    assert.deepEqual(profile.dependencies, ['vue']);
    assert.throws(() => projectSettings({ requiredTest: 'go_test' }, profile), /未识别出/);
    assert.ok(!JSON.stringify(profile).includes('private'));
    fs.writeFileSync(path.join(root, 'go.mod'), 'module local/app\nrequire github.com/gin-gonic/gin v1.10.0\n');
    fs.writeFileSync(path.join(root, 'Cargo.toml'), '[dependencies]\naxum = "0.7"\n');
    fs.writeFileSync(path.join(root, 'App.csproj'), '<PackageReference Include="MSTest.TestAdapter" Version="3" />');
    const mixed = workspaceProfile(root);
    assert.ok(mixed.frameworks.includes('gin-gonic/gin') && mixed.frameworks.includes('axum'));
    assert.ok(mixed.dependencies.includes('MSTest.TestAdapter'));
    for (const [file, source] of Object.entries({ 'a.go': 'func Add(x int) int {', 'a.rs': 'pub fn Add() {',
        'a.cs': 'public class Add {', 'a.java': 'class Add {', 'a.cpp': 'int Add(int a) {', 'a.h': 'struct Add {' })) {
        assert.equal(extractProjectFacts(root, file, source).symbols[0].name, 'Add');
    }
});

test('所有新增命令限制参数、拒绝零用例并在首个构建失败后停止', async t => {
    const root = temp(t);
    for (const command of TOOLCHAIN_TESTS) {
        assert.equal(normalizeCheckCommand('workspace.test', { command }).command, command);
        await assert.rejects(async () => normalizeCheckCommand('workspace.test', { command, args: ['foo.js'] }), { status: 403 });
        assert.equal(testsRan(command, '0 passed', root), false);
        let count = 0;
        const result = await runToolchain(command, async () => { count++; return { exitCode: 1, raw: '失败' }; }, {}, root);
        assert.equal(result.exitCode, 1);
        assert.equal(count, 1);
    }
    assert.ok(testsRan('go_test', '--- PASS: TestAdd (0.01s)', root));
    assert.ok(testsRan('cmake_test', '1/1 Test #1: add ....   Passed 0.01 sec', root));
    assert.ok(testsRan('cargo_test', 'test result: ok. 1 passed', root));
    const folder = path.join(root, 'build/test-results/test');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'TEST-App.xml'), '<testsuite name="App" tests="2" skipped="1" failures="0"/>');
    assert.ok(testsRan('gradle_test', '', root));
    assert.ok(testsRan('dotnet_test', 'Passed:  1', root));
    assert.ok(testsRan('maven_test', 'Tests run: 2, Failures: 0, Errors: 0, Skipped: 1', root));
    assert.ok(!testsRan('maven_test', 'Tests run: 2, Failures: 0, Errors: 0, Skipped: 2', root));
});

test('旧激活回执、跨项目同名工作树、缺少项目必测命令均不能通过', () => {
    const a = 'a'.repeat(32), b = 'b'.repeat(32), input = { workspaceProjectId: a, workspaceActivationId: a };
    assert.throws(() => checkProjectResult({ projectId: a, activationId: b }, input, { workspaceProjectId: a }), { code: 'LOCAL_WORKSPACE_PROJECT_CHANGED' });
    assert.notEqual(workspaceMemorySourceReference('device', 'demo', a), workspaceMemorySourceReference('device', 'demo', b));
    const sourceDigest = 'd'.repeat(64);
    const observation = (name, projectId, details, request = {}) => ({ tool: 'mcp.0.workspace.' + name, input: { worktreeName: 'demo', ...request },
        output: { workspaceDeviceId: 'device', workspaceProjectId: projectId, action: 'workspace.' + name, worktreeName: 'demo', sourceDigest, ...details } });
    const patch = observation('patch', a, { changed: [{ path: 'app.go' }] });
    const diff = observation('git_diff', a, { diff: '修改', project: { files: ['app.go'], requiredTest: 'go_test' } });
    const check = (id, command) => observation('test', id, { result: { version: 2, command, args: [], postgres: false, passed: true, phase: 'test',
        timedOut: false, exitCode: 0, sourceDigest, image: 'sha256:' + sourceDigest } }, { command });
    const verify = (...checks) => verifyWorkspaceChecks([patch, ...checks, diff])[0];
    assert.equal(verify(check(b, 'go_test')).passed, false);
    assert.match(verify(check(a, 'node_test')).gaps.join(''), /必测命令/);
    assert.equal(verify(check(a, 'go_test')).passed, true);
    const previous = check(a, 'go_test');
    previous.output.workspaceActivationId = '1'.repeat(32);
    diff.output.workspaceActivationId = '2'.repeat(32);
    assert.match(verify(previous).gaps.join(''), /配置已变化/);
    const current = check(a, 'go_test');
    current.output.workspaceActivationId = diff.output.workspaceActivationId;
    assert.equal(verify(previous, current).passed, true);
});
