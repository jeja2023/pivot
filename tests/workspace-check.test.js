'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeWorkspaceTask } = require('../server/services/local-workspace-connector-tools');
const { buildWorkerDockerArguments, normalizeDefinition } = require('../server/services/agent-capability-worker');
const { inspectWorkspaceChecks, runWorkspaceCheck, workspaceSourceDigest } = require('../desktop/workspace-check');
const { diagnose } = require('../docker/capability-workers/workspace-runner/diagnostics');
const { verifyTaskOutcome } = require('../server/services/agent-verification');
const { buildVerificationRepairMessage, canAttemptVerificationRepair } = require('../server/services/agent-verification-repair');
const { workspaceDelivery } = require('../server/services/workspace-verification');

const worktreeName = 'feature';
const image = 'sha256:' + 'b'.repeat(64);
const task = normalizeWorkspaceTask('workspace.test', { worktreeName, command: 'node_test', args: ['业务/入口.test.js'], postgres: true });
const sourceDigest = 'a'.repeat(64);
const receipt = { version: 2, command: task.command, args: task.args, postgres: true, passed: true, phase: 'test', exitCode: 0,
    timedOut: false, sourceDigest, image, output: '检查通过' };

test('项目检查只接受受控脚本、测试文件和布尔数据库选项，不截断非法输入', () => {
    assert.deepEqual(normalizeWorkspaceTask(task.action, task), task);
    for (const input of [
        { command: 'npm_run', args: ['start'] }, { command: 'npm_run', args: ['check', '--force'] },
        { command: 'node_test', args: ['--import=./init.js'] }, { command: 'node_test', args: ['a/../test.js'] },
        { command: 'node_test', args: Array(13).fill('a.js') }, { command: 'npm_test', postgres: 'false' },
        { command: 'playwright_test', args: ['a.test.js;echo'] }, { command: 'python_pytest', args: '-c' },
        { command: 'python_pytest', args: ['C:/project/test.py'] }, { command: 'npm_test', path: 'sub' }
    ]) assert.throws(() => normalizeWorkspaceTask(task.action, { worktreeName, ...input }), { status: 403 });
    assert.throws(() => normalizeWorkspaceTask('workspace.install', { worktreeName, command: 'pip_requirements', args: ['--index-url'] }), { status: 403 });
    assert.throws(() => normalizeWorkspaceTask('workspace.test', { command: 'npm_test' }), { code: 'LOCAL_WORKSPACE_CHECK_TREE_REQUIRED' });
    assert.equal(normalizeWorkspaceTask(task.action, { worktreeName, command: 'npm_run', args: ['typecheck'] }).postgres, false);
});

test('仅原生编译测试可在受限临时盘启动可执行文件，宿主挂载与隔离限制保持不变', () => {
    const spec = normalizeDefinition({ image, command: ['pivot-workspace-runner'] });
    const mount = { source: os.tmpdir(), readOnly: true, target: '/workspace' };
    for (const testCommand of ['cmake_test', 'cargo_test', 'go_test', 'npm_run', 'node_test', 'unknown', undefined]) {
        const args = buildWorkerDockerArguments(spec, { workspaceCheck: true, workspaceMount: mount, testCommand });
        const temporary = args.find(arg => arg.startsWith('/work:'));
        const native = ['cmake_test', 'go_test', 'cargo_test'].includes(testCommand);
        assert.ok(temporary.includes(native ? ',exec,' : ',noexec,'));
        assert.ok(args.includes('/tmp:rw,noexec,nosuid,size=64m'));
        assert.ok(args.includes('no-new-privileges') && args.includes('none') && args.includes('--read-only'));
        assert.ok(args.some(arg => arg.endsWith('dst=/workspace,readonly')));
    }
});

test('检查目录只包含通用命令，按文件运行时可以独立选择数据库', () => {
    const { TEST_COMMANDS } = require('../server/services/workspace-check-commands');
    assert.deepEqual([...TEST_COMMANDS].sort(), ['cargo_test', 'cmake_test', 'dotnet_test', 'go_test', 'gradle_test',
        'maven_test', 'node_test', 'npm_run', 'npm_test', 'playwright_test', 'python_pytest']);
    for (const [command, file] of [['node_test', 'tests/api.test.js'], ['playwright_test', 'tests/login.spec.ts'], ['python_pytest', 'test_api.py']]) {
        for (const postgres of [false, true]) {
            const parsed = normalizeWorkspaceTask(task.action, { worktreeName, command, args: [file], postgres });
            assert.deepEqual(parsed.args, [file]);
            assert.equal(parsed.postgres, postgres);
        }
    }
});

test('受控检查使用只读无凭据副本，失败、撤权、代码变化与无效回执均清理临时目录', async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-verify-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = ['app.js', '.env.example', '.env.local', '.npmrc', 'config.json', 'secret.pem', '.git/config', 'node_modules/app.js'];
    fs.writeFileSync(path.join(root, '.env.example'), 'PORT=3000\n');
    const git = async () => files.join('\0');
    const app = path.join(root, 'app.js');
    fs.writeFileSync(app, 'original');
    let source;
    const env = { PIVOT_AGENT_WORKSPACE_WORKER_IMAGE: image };
    assert.equal(inspectWorkspaceChecks(env).configured, false);
    assert.equal(inspectWorkspaceChecks({ ...env, PIVOT_CAPABILITY_WORKER_ENABLED: 'true', NODE_ENV: 'production' }).configured, false);
    assert.equal(inspectWorkspaceChecks({ ...env, PIVOT_CAPABILITY_WORKER_ENABLED: 'true' }).configured, true);
    const run = runWorker => runWorkspaceCheck(root, task, { git, runWorker, env });
    const result = await run(async (worker, input, options) => {
        assert.equal(worker.image, image);
        assert.equal(input.command, 'node_test');
        assert.equal(options.workspaceMount.readOnly, true);
        source = options.workspaceMount.source;
        assert.notEqual(source, root);
        assert.deepEqual(fs.readdirSync(source).sort(), ['.env.example', 'app.js']);
        const args = buildWorkerDockerArguments(normalizeDefinition(worker), options);
        assert.ok(args.includes('none') && args.includes('never') && args.includes('--read-only'));
        assert.ok(args.some(value => value.startsWith('/work:rw,nosuid,nodev')));
        assert.ok(args.some(value => value.endsWith('dst=/workspace,readonly')));
        return receipt;
    });
    assert.equal(result.sourceDigest, await workspaceSourceDigest(root, git));
    assert.ok(!fs.existsSync(source));
    await assert.rejects(run(async () => ({ ...receipt, exitCode: 1 })), { code: 'LOCAL_WORKSPACE_CHECK_INVALID' });
    await assert.rejects(run(async (_worker, _input, options) => {
        source = options.workspaceMount.source;
        fs.writeFileSync(app, 'modified');
        return receipt;
    }), { code: 'LOCAL_WORKSPACE_CHECK_STALE' });
    assert.ok(!fs.existsSync(source));
    await assert.rejects(runWorkspaceCheck(root, task, { git, env, runWorker: async () => assert.fail('不可启动'),
        assertAuthorization() { throw new Error('已撤权'); } }), /已撤权/);
    fs.linkSync(app, path.join(root, 'another.js'));
    await assert.rejects(workspaceSourceDigest(root, git), { code: 'LOCAL_WORKSPACE_CHECK_FILE_DENIED' });
});

test('同名项目脚本和 verify 不改变通用检查资源与隔离方式', async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-check-limits-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts/run_node_tests.js'), '');
    const git = async () => 'scripts/run_node_tests.js';
    const env = { PIVOT_AGENT_WORKSPACE_WORKER_IMAGE: image };
    const request = { action: 'workspace.test', command: 'npm_run', args: ['verify'], postgres: true };
    await runWorkspaceCheck(root, request, { git, env, runWorker: async (worker, input, options) => {
        assert.deepEqual(input, { version: 2, ...request });
        assert.equal(worker.limits.memoryMb, 1024);
        assert.equal(worker.limits.timeoutMs, 120000);
        const args = buildWorkerDockerArguments(normalizeDefinition(worker), options);
        assert.ok(args.some(arg => arg.startsWith('/work:rw,') && arg.endsWith('size=768m')));
        assert.ok(!args.some(arg => arg.startsWith('type=volume')));
        return { ...receipt, ...input };
    } });
});

test('编译、运行、断言、安装缺口与超时分类保留位置，脱敏连接串和令牌', () => {
    const issue = diagnose('test', 'src/a.ts(5,12): error TS1005\nError: token=hidden\nError: postgresql://example.invalid/private');
    assert.equal(issue.kind, 'compile');
    assert.deepEqual(issue.locations, ['src/a.ts(5,12)']);
    assert.doesNotMatch(issue.excerpt, /hidden|private/);
    assert.equal(diagnose('test', 'TypeError: undefined').kind, 'runtime');
    assert.equal(diagnose('test', 'error: out of shared memory').kind, 'database');
    assert.equal(diagnose('test', 'AssertionError: expected').kind, 'assertion');
    assert.equal(diagnose('test', '', true).kind, 'timeout');
    assert.deepEqual(diagnose('install', 'ENOTCACHED https://example.invalid/@demo/lib/-/lib-1.0.tgz').missing, ['@demo/lib (lib-1.0)']);
    assert.deepEqual(diagnose('install', 'ERROR: No matching distribution found for demo==1.2').missing, ['demo==1.2']);
});

function step(action, details, input = {}) {
    return { tool: 'mcp.0.workspace.' + action, input: { worktreeName, ...input },
        output: { structuredContent: { action: 'workspace.' + action, worktreeName, ...details } } };
}
const patch = step('patch', { sourceDigest, changed: [{ path: 'app.js' }] });
const diff = step('git_diff', { diff: '+修改', sourceDigest });
const check = step('test', { result: receipt }, task);
const failure = step('test', { result: { ...receipt, passed: false, exitCode: 1, diagnostic: { kind: 'assertion', hint: '请核对断言', locations: ['app.js:3'] } } }, task);
const verify = observations => verifyTaskOutcome({ runId: 'now', answer: '已完成', observations,
    taskContract: { acceptance: { requireSemanticVerification: true } }, semanticVerification: { passed: true } });

test('跨层计划要求所有目标路径和指定检查，独立审查拒绝自评、无效位置和超出容量的差异', async () => {
    const plan = step('git_worktree', { plan: { steps: [
        { title: '接口', paths: ['app.js'] }, { title: '迁移', paths: ['ddl.sql'], check: { command: 'npm_test' } }
    ] } });
    const missing = verify([plan, patch, check, diff]);
    assert.equal(missing.outcomeStatus, 'needs_input');
    assert.match(missing.workspaceChecks[0].gaps.join(), /ddl.sql.*npm_test/);
    const { reviewWorkspaceChanges } = require('../server/services/workspace-review');
    for (const [raw, budget] of [[{ passed: true, summary: '自评' }, 65536],
        [{ passed: false, summary: '未通过', findings: [{ path: 'other.js', line: 3, trigger: '调用', impact: '错误', fix: '检查' }] }, 65536],
        [{ passed: true, summary: '全部通过', findings: [] }, 20]]) {
        const observations = [patch, check, diff];
        const report = verify(observations);
        let calls = 0;
        await reviewWorkspaceChanges(report, { observations, run: { id: 'now' }, user: { id: 1 } }, {
            getModel: async () => ({ id: 1, max_input_tokens: budget }), callModelJson: async () => { calls++; return raw; }
        });
        assert.equal(calls, budget === 20 ? 0 : 1);
        assert.equal(report.outcomeStatus, 'needs_input');
        assert.ok(report.workspaceChecks[0].blocked);
    }
});

test('验收拒绝旧版本、跨设备/工作树、仅安装、空差异、超时和绕过先前失败的命令', () => {
    const other = step('test', { result: { ...receipt, postgres: false } }, { ...task, postgres: false });
    for (const observations of [
        [patch], [patch, check], [patch, diff], [check, patch, diff], [patch, check, diff, patch],
        [patch, check, diff, failure], [patch, failure, other, diff], [patch, failure, patch, other, diff],
        [patch, { ...check, sourceRunId: 'previous' }, diff], [patch, { ...check, tool: 'mcp.9.workspace.test' }, diff],
        [patch, step('test', { result: receipt, workspaceDeviceId: 'other' }, task), diff],
        [patch, step('test', { result: receipt, worktreeName: 'other' }, task), diff],
        [patch, step('test', { result: { ...receipt, timedOut: true } }, task), diff],
        [patch, step('test', { result: { ...receipt, phase: 'install' } }, task), diff],
        [patch, check, step('git_diff', { sourceDigest, diff: '' })],
        [step('patch', { sourceDigest: 'b'.repeat(64), changed: [{ path: 'app.js' }] }), check, diff],
        [patch, check, step('git_diff', { sourceDigest: 'b'.repeat(64), diff: '+修改' })]
    ]) assert.equal(verify(observations).outcomeStatus, 'needs_input');
    assert.equal(verify([diff]).outcomeStatus, 'verified');
    assert.equal(verify([patch, failure, patch, check, diff]).outcomeStatus, 'verified');
});

test('人工保存后必须先核对新差异、原样复测并再次查看同版差异，旧检查和跨运行差异不能复用', () => {
    const updated = 'd'.repeat(64);
    const external = step('git_diff', { diff: '+人工修订', sourceDigest: updated, project: { files: ['app.js'] } });
    const rerun = step('test', { result: { ...receipt, sourceDigest: updated } }, task);
    const initial = [patch, check, diff];
    for (const after of [[external], [rerun, external], [external, rerun], [external, rerun, diff],
        [{ ...external, sourceRunId: 'old' }, rerun, external], [external, { ...rerun, sourceRunId: 'old' }, external]]) {
        assert.equal(verify([...initial, ...after]).outcomeStatus, 'needs_input');
    }
    const report = verify([...initial, external, rerun, external]);
    assert.equal(report.outcomeStatus, 'verified');
    assert.equal(report.workspaceChecks[0].externalEdits, true);
    assert.match(workspaceDelivery('已交付', report), /外部编辑/);
});

test('真实检查失败触发受限修复，交付只引用最新结果，环境缺口不能循环试错', () => {
    const failed = verify([patch, failure, diff]);
    const options = { allowed: true, remainingSteps: 6 };
    assert.ok(canAttemptVerificationRepair(failed, options));
    assert.ok(canAttemptVerificationRepair({ ...failed, semanticVerification: { reason: 'verification_rejected' } }, options));
    assert.ok(!canAttemptVerificationRepair({ ...failed, semanticVerification: { reason: 'source_revoked' } }, options));
    assert.match(buildVerificationRepairMessage(failed), /app.js:3/);
    failed.taskContract.repairAttempts = 2;
    assert.ok(!canAttemptVerificationRepair(failed, options));
    const blocked = verify([patch, step('test', { result: { ...receipt, phase: 'install', passed: false, diagnostic: { kind: 'dependency', hint: '请补齐缓存' } } }, task)]);
    assert.ok(!canAttemptVerificationRepair(blocked, options));
    assert.doesNotMatch(workspaceDelivery('已全部通过', failed), /已全部通过/);
    const answer = workspaceDelivery('已完成', verify([patch, failure, patch, check, diff]), [diff]);
    assert.match(answer, /退出码 0，累计失败 1 次/);
    assert.match(answer, /代码差异 SHA-256/);
    assert.match(answer, /\+修改/);
    assert.equal(require('../server/services/tool-chain-status').resultStage(failure.output).status, 'failed');
    assert.match(require('../server/services/agent-tool-progress').summarizeToolOutcome(failure.output), /未通过，退出码为 1/);
});

test('本地导入错误可以修复，重复失败停止，有新证据可继续到限定轮次', async () => {
    const { verifyAndRecordTaskOutcome } = require('../server/services/agent-verification');
    for (const target of ['./missing', '../业务/入口.js', '/work/project/server/new.js']) {
        assert.equal(diagnose('test', "Cannot find module '" + target + "'").kind, 'local_import');
    }
    assert.equal(diagnose('test', "Cannot find package 'express'").kind, 'dependency');
    const diagnostic = diagnose('test', "Cannot find module './missing'");
    const attempt = (taskContract, n) => {
        const digest = String(n).repeat(64);
        return verifyAndRecordTaskOutcome({ taskContract, answer: '待复测',
            observations: [step('patch', { sourceDigest: digest, changed: [{ path: 'app.js' }] }),
                step('test', { result: { ...receipt, sourceDigest: digest, passed: false, exitCode: 1, diagnostic } }, task),
                step('git_diff', { sourceDigest: digest, diff: '+修改' })],
            repairOptions: { allowed: true, remainingSteps: 12 } });
    };
    let contract = { acceptance: { minLength: 1 } };
    for (let n = 1; n <= 5; n++) {
        const report = await attempt(contract, n);
        assert.equal(report.repair.attempt, n);
        contract = report.taskContract;
        assert.equal((await attempt(contract, n)).repair, undefined);
    }
    assert.equal((await attempt(contract, 6)).repair, undefined);
});

test('静态检查不能代替功能验证，普通项目可用通用测试交付', () => {
    const lint = step('test', { result: { ...receipt, command: 'npm_run', args: ['lint'] } },
        { command: 'npm_run', args: ['lint'], postgres: true });
    const current = step('git_diff', { sourceDigest, diff: '+修改', project: { files: ['client/app.js', 'tests/api.test.js'] } });
    assert.equal(verify([patch, lint, current]).outcomeStatus, 'needs_input');
    assert.equal(verify([patch, lint, check, current]).outcomeStatus, 'verified');
});

test('旧计划或回执包含已下线检查时保留工作树并要求重新规划，其他检查不能代替', () => {
    const obsolete = { command: 'retired_command', args: ['tests/api.test.js'], postgres: true };
    assert.throws(() => normalizeWorkspaceTask(task.action, { worktreeName, ...obsolete }), { status: 403 });
    const plan = step('git_worktree', { plan: { steps: [{ title: '接口', paths: ['app.js'], check: obsolete }] } });
    const previous = step('test', { result: { ...receipt, ...obsolete } }, obsolete);
    for (const observations of [[plan, patch, check, diff], [patch, previous, check, diff]]) {
        const report = verify(observations);
        assert.equal(report.outcomeStatus, 'needs_input');
        const tree = report.workspaceChecks[0];
        assert.equal(tree.worktreeName, worktreeName);
        assert.ok(tree.blocked);
        assert.match(tree.gaps.join(), /重新制定测试计划/);
        assert.ok(!canAttemptVerificationRepair(report, { allowed: true, remainingSteps: 6 }));
    }
});
