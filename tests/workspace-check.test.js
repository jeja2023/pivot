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

test('受控检查使用只读无凭据副本，失败、撤权、代码变化与无效回执均清理临时目录', async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-verify-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = ['app.js', '.env.local', '.npmrc', 'config.json', 'secret.pem', '.git/config', 'node_modules/app.js'];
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
        assert.deepEqual(fs.readdirSync(source), ['app.js']);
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

test('编译、运行、断言、安装缺口与超时分类保留位置，脱敏连接串和令牌', () => {
    const issue = diagnose('test', 'src/a.ts(5,12): error TS1005\nError: token=hidden\nError: postgresql://example.invalid/private');
    assert.equal(issue.kind, 'compile');
    assert.deepEqual(issue.locations, ['src/a.ts(5,12)']);
    assert.doesNotMatch(issue.excerpt, /hidden|private/);
    assert.equal(diagnose('test', 'TypeError: undefined').kind, 'runtime');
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
