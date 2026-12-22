'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { turnScope, permitted, narrowScope, validateTurn } = require('../server/services/workspace-turn-policy');
const { actionFor } = require('../server/services/workspace-actions');
const { matches, normalizeGrant } = require('../server/services/workspace-auto-authorization');
const { createProject } = require('../scripts/test_support/workspace-project-scenario');
const { workspaceAction } = require('../desktop/workspace-project-dashboard');

test('明确修改目标、只补测试、只复测和全局禁止进入同一操作约束', () => {
    for (const message of ['修复订单状态显示错误并运行测试','修复登录超时问题，并解释原因','修复订单状态显示错误，保留旧接口，补上测试并解释原因']) {
        for (const mode of ['ask','plan','code']) {
            const scope = turnScope({ message, mode });
            assert.equal(scope.write, mode === 'code');
            assert.equal(scope.check, mode === 'code');
        }
    }
    const scope = turnScope({ mode: 'code', message: '只给登录接口补测试，不动业务代码' });
    const allows = (path, to) => permitted({ workspaceTurn: scope }, 'mcp.0.workspace.patch',
        { worktreeName: 'stars', changes: [{ op: to ? 'rename' : 'write', path, to }] });
    const exact = turnScope({ mode: 'code', message: '只修改 src/status.js，不改 src/user.js' });
    const permit = changes => permitted({ workspaceTurn: exact }, 'mcp.0.workspace.patch', { worktreeName: 'stars', changes });
    assert.ok(permit([{ path: 'src/status.js' }]));
    assert.ok(!permit([{ path: 'src/status.js', op: 'rename', to: 'src/user.js' }]));
    assert.ok(!permit([{ path: 'tests/login.js' }]));
    const explicitTests = turnScope({ mode: 'code', message: '只修改 tests/login.test.js 并运行测试，不动业务代码' });
    assert.ok(explicitTests.write && explicitTests.testsOnly && explicitTests.check);
    assert.deepEqual(explicitTests.allowedPaths, ['tests/login.test.js']);
    assert.ok(!allows('tests/payment.test.js'));
    assert.ok(!allows('tests/login.js', 'tests/payment.test.js'));
    const partial = turnScope({ mode: 'code', message: '修复登录问题，但不要改 src/user.js' });
    assert.ok(partial.write);
    assert.deepEqual(partial.deniedPaths, ['src/user.js']);
    const retest = turnScope({ mode: 'code', message: '只复测当前工作树，不要改代码' });
    assert.ok(retest.check && !retest.write);
    assert.ok(allows('tests/login.js'));
    assert.ok(allows('src/login.spec.ts'));
    assert.ok(!allows('app.js'));
    assert.ok(!allows('api.js','api.test.js'));
    assert.ok(!allows('tests/old.js','src/login.js'));
    assert.ok(!allows('tests/../main.js'));
    assert.ok(!narrowScope(scope, '只复测当前工作树').write);
    assert.ok(!narrowScope(scope, '先解释，不要改').check);
    assert.ok(!turnScope({ mode: 'code', message: '只补测试，但是不要做任何修改' }).write);
    const body = { message: '解释截图', mode: 'ask', activationId: 'b'.repeat(32), sessionId: 'test', requestId: 'request-100' };
    for (const attachmentIds of [[true],['1'],[1,1],[0],Array(8).fill(1),['file:///tmp/a']]) {
        assert.throws(() => validateTurn({ ...body, attachmentIds }), { status: 400 });
    }
});

test('明确限定文件后禁止其他文件只收窄范围，未指明对象或另有全局禁止时保持只读', () => {
    for (const message of ['只改 src/login.js，禁止修改其他文件','只允许修改 src/login.js，禁止更改其他文件',
        '只修改 src/login.js 的 display', '只修改 src/login.js 中的 display 方法，禁止修改其余文件',
        '其他文件不要动，只修改 src/login.js 并运行测试', '仅编辑 src/login.js，别动其它代码']) {
        const scope = turnScope({ message, mode: 'code', worktreeName: 'login' });
        assert.ok(scope.write && scope.check, message);
        const can = changes => permitted({ workspaceTurn: scope }, 'mcp.0.workspace.patch', { worktreeName: 'login', changes });
        assert.ok(can([{ path: 'src/login.js' }]));
        for (const op of ['write','create','delete','replace','rename']) {
            assert.ok(!can([{ op, path: 'src/other.js', to: 'src/login.js' }]));
        }
        assert.ok(!can([{ op: 'rename', path: 'src/login.js', to: 'src/other.js' }]));
        assert.ok(narrowScope(scope, '其他文件不要修改').write);
        assert.ok(!narrowScope(scope, '不要修改 src/login.js').write);
        for (const mode of ['ask','plan']) assert.ok(!turnScope({ message, mode }).check);
    }
    for (const message of ['修复问题，其他文件不动','只改 src/login.js，禁止修改其他文件，不要写入',
        '只改 src/login.js，不改 src/login.js','只改登录模块，其他文件不要动']) {
        assert.ok(!turnScope({ message, mode: 'code' }).write, message);
    }
});

test('终态接续绑定同一目标修订，未知结果、停止和预算不足不能重排', () => {
    const row = { id: 'r', available: true, scope: { version: 1, check: true, worktreeName: 'demo' }, contract: { revision: 1 } };
    for (const status of ['partial','error','failed']) {
        const current = { ...row, status };
        assert.equal(actionFor(current).action, 'continue_tree');
        assert.notEqual(actionFor(current).actionRef, actionFor({ ...current, contract: { revision: 2 } }).actionRef);
        assert.equal(actionFor(current, true).action, 'review_receipt');
        for (const disallowed of [{ stop: {} }, { superseded: true }, { available: false }, { status: 'cancelled' }]) {
            assert.equal(actionFor({ ...current, ...disallowed }).action, 'none');
        }
    }
    assert.equal(actionFor({ ...row, status: 'needs_input', recovery: { version: 1, action: 'reverify', token: 'ref' } }).token, 'ref');
});

test('授权绑定双端身份与精确命令、参数、数据库及操作种类，空范围与未知版本关闭', () => {
    const grant = { version: 1, userId: 7, deviceId: 'desktop', projectId: 'a'.repeat(32), activationId: 'b'.repeat(32),
        worktreeName: 'stars', sessionId: 'session', owner: 'c'.repeat(64), id: 'd'.repeat(32),
        paths: ['src/a.js'], create: false, commands: [{ command: 'node_test', args: ['test.js'], postgres: false }], expires: Date.now() + 100000 };
    const input = { ...grant.commands[0], worktreeName: 'stars' };
    assert.ok(matches(grant, grant, 'workspace.test', input));
    for (const key of ['userId','deviceId','projectId','activationId','worktreeName','sessionId','owner']) {
        assert.ok(!matches(grant, { ...grant, [key]: 'other' }, 'workspace.test', input));
    }
    for (const change of [{ postgres: true }, { command: 'npm_test' }, { args: ['other.js'] }]) {
        assert.ok(!matches(grant, grant, 'workspace.test', { ...input, ...change }));
    }
    for (const amendment of [{ version: 2 }, { expires: Date.now() - 1 }, { paths: [], commands: [] }, { paths: ['../src'] }]) {
        assert.equal(normalizeGrant({ ...grant, ...amendment }), null);
    }
    const patch = op => matches(grant, grant, 'workspace.patch', { worktreeName: 'stars',
        changes: [{ op, content: '', path: 'src/a.js', expectedDigest: 'a'.repeat(64), to: 'src/b.js' }] });
    assert.ok(patch('write'));
    for (const op of ['create','delete','rename']) assert.ok(!patch(op));
    assert.ok(!matches(grant, grant, 'workspace.git_commit', input));
});

async function fixture(t) {
    const project = createProject(fn => t.after(fn));
    await project.start();
    const { root, tree } = project;
    const folder = path.dirname(root);
    const original = process.env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT;
    process.env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT = path.join(folder, 'snapshots');
    t.after(() => {
        if (original === undefined) delete process.env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT;
        else process.env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT = original;
    });
    const grant = { projectId: 'a'.repeat(32), activationId: 'b'.repeat(32), path: root,
        managedWorktrees: { stars: { owner: 'first', branch: 'codex/stars' } } };
    const task = { owner: 'first', sameActivation: true, undoReady: true, actor: 3, device: 'desktop', sessionId: 'session',
        tests: [], reviews: [], worktrees: [], status: 'completed' };
    const patch = async (runId, changes) => {
        const input = { workspaceOwner: 'first', worktreeName: 'stars', runId, workspaceActor: 3, workspaceDevice: 'desktop',
            workspaceTurnRevision: 1, workspaceSession: 'session', workspaceOperation: crypto.randomUUID(), changes };
        return require('../desktop/local-workspace-automation').runLocalWorkspaceTask({ grant, toolName: 'workspace.patch', input, confirmAction: async () => true });
    };
    const api = path.join(tree, 'api.js');
    const write = (id, content) => patch(id, [{ path: 'api.js', op: 'write', content,
        expectedDigest: crypto.createHash('sha256').update(fs.readFileSync(api)).digest('hex') }]);
    const act = (id, action = 'round', preview, confirm = async () => true) => workspaceAction({ action, worktreeName: 'stars', preview },
        { grant, task: { ...task, id }, folder, confirm, audit: async () => {}, current() {}, recheck: async () => ({ ...task, id }) });
    return { write, api, patch, act, tree, folder, grant, task };
}

test('真实三轮工作树保持原始差异，撤销复查人工保存、只还原末轮并使同版旧检查失效', async t => {
    const { write, api, act, patch, tree } = await fixture(t);
    await write('one','A\n');
    await write('two','A\nB\n');
    await write('three','A\nB\nC\n');
    await patch('three', [{ op: 'create', path: 'new.js', content: 'new' }]);
    const view = await act('three');
    assert.equal(view.files[0].additions, 1);
    assert.equal(view.blocked, '', JSON.stringify(view.paths));
    assert.ok((await act('one')).blocked);
    assert.match((await act('two')).diff, /\+B/);
    assert.doesNotMatch((await act('two')).diff, /\+C/);
    await assert.rejects(act('three', 'undo', view.preview, async () => {
        fs.writeFileSync(api, '人工修改'); return true;
    }), /变化/);
    assert.equal(fs.readFileSync(api, 'utf8'), '人工修改');
    fs.writeFileSync(api, 'A\nB\nC\n');
    assert.ok((await act('three','undo',view.preview)).undone);
    assert.equal(fs.readFileSync(api, 'utf8'), 'A\nB\n');
    assert.ok(!fs.existsSync(path.join(tree,'new.js')));
    assert.ok((await act('three')).undone);
    assert.ok((await act('two','diff')).undoEpoch);
});

test('恢复前核对中断记录，混合改动分段展示，净零变更仍保留历史', async t => {
    const { write, api, act, folder } = await fixture(t);
    const text = fs.readFileSync(api,'utf8');
    await write('one','A\n');
    await write('one',text);
    assert.equal((await act('one')).files[0].status,'无净变化');
    await write('two','B\n');
    const directory = path.join(folder,'snapshots','turns');
    const file = path.join(directory,fs.readdirSync(directory)[0]);
    const data = JSON.parse(fs.readFileSync(file));
    data.pending = { kind: 'undo', id: 'interrupted' };
    fs.writeFileSync(file, JSON.stringify(data));
    const view = await act('two');
    assert.equal(view.interrupted, 'undo');
    await assert.rejects(write('two','C\n'), /中断/);
    assert.ok((await act('two','reconcile',view.preview)).checked);
    fs.writeFileSync(api,'人工修改\n');
    await write('two','人工修改\n保留\n');
    const mixed = await act('two');
    assert.ok(mixed.externalEdits);
    assert.equal(mixed.patches.length, 2);
    await assert.rejects(act('two','undo',mixed.preview), /外部修改/);
});

test('桌面限时授权需原生确认，逐次校验队列，撤权后旧调用不可写入', async t => {
    const { createLocalAuthorizationManager } = require('../desktop/local-authorizations');
    const { root, tree, start } = createProject(fn => t.after(fn));
    await start();
    const folder = path.dirname(root);
    const env = { ...process.env };
    t.after(() => {
        for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
        Object.assign(process.env, env);
    });
    process.env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT = path.join(folder,'snapshots');
    const target = { projectId: 'a'.repeat(32), activationId: 'b'.repeat(32), runId: 'run', sessionId: 'session', worktreeName: 'stars' };
    const owner = 'f'.repeat(64);
    const task = { id: 'run', owner, sessionId: 'session', sameActivation: true, mode: 'code' };
    const overview = { ...target, actor: 7, deviceId: 'device', trial: true, tasks: [task] };
    let prompts = 0, checks = 0, disconnected = false, duringConfirm, duringWrite;
    const manager = createLocalAuthorizationManager({
        app: { getPath: () => folder }, deviceId: () => 'device',
        dialog: { showMessageBox: async () => { prompts++; await duringConfirm?.(); return { response: 0 }; } },
        workspaceRequest: async () => ({ status: 200, data: overview }), syncWorkspace: async () => { if (disconnected) throw new Error('断线'); }
    });
    const grant = { ...target, path: root, label: '测试', managedWorktrees: { stars: { owner, branch: 'codex/stars' } } };
    manager.writeLocalAuthorizations({ grants: { local_workspace: grant } });
    const settings = { ...target, action: 'authorize', paths: ['api.js'], commands: [], create: false, minutes: 10 };
    await manager.workspacePanel(settings);
    const { automaticAuthorization } = manager.buildLocalAuthorizationStatus({ includeProjects: false }).grants.local_workspace;
    const file = path.join(tree, 'api.js');
    const write = content => manager.executeLocalMcpTool({ toolName: 'workspace.patch', check: async () => { checks++; await duringWrite?.(); },
        input: { worktreeName: 'stars', runId: 'run', workspaceSession: 'session', workspaceActor: 7, workspaceOwner: owner,
            workspaceDevice: 'device', workspaceProjectId: target.projectId, workspaceActivationId: target.activationId,
            workspaceTurnRevision: 1, workspaceOperation: crypto.randomUUID(), automaticId: automaticAuthorization.id,
            changes: [{ path: 'api.js', op: 'write', expectedDigest: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), content }] }
    }, { connectorTask: true });
    await write('一次');
    await write('两次');
    assert.equal(prompts, 1);
    assert.ok(checks >= 4);
    const revoke = () => manager.workspacePanel({ ...target, action: 'revoke' });
    disconnected = true;
    const initialChecks = checks;
    duringWrite = async () => {
        if (checks === initialChecks + 2) await assert.rejects(revoke(), /本机已停用/);
    };
    await assert.rejects(write('在途'), /已失效|aborted|取消/);
    assert.ok(checks >= initialChecks + 2);
    disconnected = false;
    duringConfirm = revoke;
    await assert.rejects(manager.workspacePanel(settings), /授权或任务已变化/);
    assert.equal(manager.buildLocalAuthorizationStatus({ includeProjects: false }).grants.local_workspace.automaticAuthorization, undefined);
    await assert.rejects(write('失效'), /自动授权已失效/);
    assert.equal(fs.readFileSync(file,'utf8'), '两次');
});

test('跨轮改名与删除都按原始材料展示，重建同名文件时拒绝原地撤销', async t => {
    const { patch, api, act, tree } = await fixture(t);
    const digest = crypto.createHash('sha256').update(fs.readFileSync(api)).digest('hex');
    const moved = path.join(tree, 'moved.js');
    const move = await patch('one', [{ op: 'rename', path: 'api.js', to: 'moved.js', expectedDigest: digest }]);
    assert.deepEqual(move.turnChanges.renames, [{ from: 'api.js', to: 'moved.js' }]);
    await patch('two', [{ op: 'delete', path: 'moved.js', expectedDigest: digest }]);
    const view = await act('two');
    assert.equal(view.files[0].status, '删除');
    assert.equal(view.files[0].deletions, 1);
    assert.ok((await act('one')).blocked);
    fs.writeFileSync(moved, '同名人工文件');
    await assert.rejects(act('two', 'undo', view.preview), /外部修改/);
    const copy = await act('two', 'copy', view.preview);
    assert.equal(fs.readFileSync(moved, 'utf8'), '同名人工文件');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(copy.directory, 'moved.js'))).digest('hex'), digest);
});

test('项目补丁后单次模型超时走原预算检查点，主动停止不会重排', async () => {
    const { createAgentRunErrorHandler } = require('../server/services/agent-runtime/run-error-handler');
    const calls = [];
    let status = 'planning';
    const { handle } = createAgentRunErrorHandler({
        logger: { error() {} }, getRunStatus: () => status, TERMINAL_STATUSES: new Set(['cancelled']),
        continueRunFromCheckpoint: async value => { calls.push(value); return true; }
    });
    const context = { runId: 'r', user: { id: 1 }, runForSummary: { id: 'r', metadata: { workspaceTurn: { version: 1 } } },
        taskBudget: { counts: { steps: 9 } }, observations: [{ tool: 'mcp.0.workspace.patch', output: { changed: [{ path: 'a.js' }] } }] };
    const error = Object.assign(new Error('智能体规划执行超时'), { code: 'AGENT_TIMEOUT' });
    await handle(error, context);
    assert.equal(calls[0].taskBudget, context.taskBudget);
    assert.equal(calls[0].run, context.runForSummary);
    status = 'cancelled';
    await handle({ code: 'AGENT_RUN_CANCELLED' }, context);
    assert.equal(calls.length, 1);
});

test('部分还原后只处理仍匹配的路径，可继续撤销或恢复到撤销前', async t => {
    const { write, api, act, patch, tree, folder } = await fixture(t);
    const original = fs.readFileSync(api, 'utf8');
    await write('one', '新版本');
    await patch('one', [{ op: 'create', path: 'new.js', content: '新增文件' }]);
    const directory = path.join(folder, 'snapshots', 'turns');
    const file = path.join(directory, fs.readdirSync(directory)[0]);
    for (const action of ['cancelUndo', 'finishUndo']) {
        const saved = JSON.parse(fs.readFileSync(file));
        saved.pending = { kind: 'undo', id: crypto.randomUUID() };
        fs.writeFileSync(file, JSON.stringify(saved));
        fs.writeFileSync(api, original);
        const view = await act('one');
        assert.ok(view.partial);
        const result = await act('one', action, view.preview);
        assert.equal(result.undone, action === 'finishUndo');
        assert.equal(fs.readFileSync(api, 'utf8'), result.undone ? original : '新版本');
        assert.equal(fs.existsSync(path.join(tree, 'new.js')), !result.undone);
    }
});

test('双协议长上下文保留版本缺口与约束，不改变原始证据，恢复先检查差异', () => {
    const { windowForPlanning, nextStep, protectContext } = require('../server/services/workspace-context');
    const metadata = { workspaceTurn: { check: true, worktreeName: 'stars' }, workspaceTarget: { deviceId: 'desktop', projectId: 'repo' },
        taskContract: { revision: 4, goal: '修复订单', constraints: ['保留所有断言'] }, resumeContext: { previousStatus: 'needs_input' } };
    const saved = { changed: ['api.js'], sourceDigest: 'old', deviceId: 'desktop', projectId: 'repo', worktreeName: 'stars',
        checks: [{ command: 'node_test', passed: true, sourceDigest: 'old' }] };
    const list = [{ tool: 'task.workspace_resume', output: { trees: [saved] } }];
    for (let i = 0; i < 60; i++) list.push({ tool: 'mcp.0.workspace.read', output: { action: 'workspace.read',
        path: 'api.js', digest: 'one', content: '旧内容'.repeat(200) } });
    list.push({ tool: 'mcp.0.workspace.git_diff', output: { action: 'workspace.git_diff', worktreeName: 'stars', sourceDigest: 'new' } });
    const copy = JSON.stringify(list);
    assert.equal(nextStep(metadata, list).tool, 'mcp.0.workspace.git_diff');
    const packed = windowForPlanning(list);
    assert.equal(packed[0].output.sources.length, 1);
    const messages = protectContext([{ role: 'system', content: '系统要求' }, { role: 'user', content: '继续' }],
        { metadata }, list, { max_input_tokens: 16000 });
    assert.match(messages[1].content, /保留所有断言/);
    assert.match(messages[1].content, /node_test/);
    assert.match(messages[1].content, /版本已变化/);
    assert.equal(copy, JSON.stringify(list));
    list.push({ tool: 'mcp.0.workspace.git_diff', output: { action: 'workspace.git_diff', worktreeName: 'stars', truncated: true } });
    const partial = protectContext([{ role: 'system', content: '系统要求' }], { metadata }, list, { max_input_tokens: 16000 });
    assert.match(partial[1].content, /差异仅部分预览/);
    assert.doesNotMatch(partial[1].content, /版本已变化/);
});

test('首次建树后保留同树文件摘要，补丁后不再提示复用旧摘要', () => {
    const { protectContext } = require('../server/services/workspace-context');
    const run = { metadata: { workspaceTurn: { write: true, check: true } } };
    const list = [
        { output: { action: 'workspace.git_worktree', worktreeName: 'fix' } },
        { input: { worktreeName: 'fix' }, output: { action: 'workspace.read', path: 'src/app.js', digest: 'c'.repeat(64) } },
        { output: { action: 'workspace.read', path: 'other.js', digest: 'd'.repeat(64) } }
    ];
    const brief = () => JSON.parse(protectContext([{ role: 'system', content: '系统要求' }], run, list,
        { max_input_tokens: 16000 })[1].content.split('\n')[1]);
    assert.equal(brief().tree, 'fix');
    assert.deepEqual(brief().latestReads, [{ path: 'src/app.js', digest: 'c'.repeat(64) }]);
    list.push({ output: { action: 'workspace.patch', worktreeName: 'fix', sourceDigest: 'a'.repeat(64) } });
    assert.equal(brief().latestReads, undefined);
});

test('模拟一小时跨模块交接，分页重放与重连保留失败复测和范围限制，授权到点失效', () => {
    const vm = require('node:vm');
    const modules = {};
    const window = { Pivot: { exposeModule: (name, value) => { modules[name] = value; }, moduleApi: name => modules[name] } };
    for (const file of ['chat-task-state.js', 'chat-workspace-timeline.js']) {
        vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat', file), 'utf8'), { window, Date });
    }
    const api = modules['chat.taskState'];
    const start = Date.now(), run = { id: 'run', session_id: 's', status: 'executing', workspaceMode: 'code' };
    const grant = { version: 1, epoch: 0, id: 'a'.repeat(32), userId: 1, sessionId: 's', deviceId: 'd', projectId: 'b'.repeat(32),
        activationId: 'c'.repeat(32), worktreeName: 'stars', owner: 'd'.repeat(64), create: false, paths: ['api.js'], commands: [], expires: start + 3600000 };
    const rows = Array.from({ length: 60 }, (_, i) => ({
        id: 'r' + i, seq: i + 1, at: new Date(start + i * 60000).toISOString(), operationId: 'op' + i, kind: 'workspace_progress',
        stage: [41, 55].includes(i) ? 'test' : 'read', operation: i < 30 ? 'api.js' : 'ui.js', tree: 'stars',
        revision: i < 30 ? 1 : 2, status: i === 41 ? 'failed' : 'completed'
    }));
    rows[30].kind = 'control';
    const feed = (events, seq, id = 's') => ({ run: { ...run, session_id: id }, cursor: { eventSeq: seq }, events, nextAfter: seq });
    const first = api.create('run', 's'), second = api.create('run', 's');
    api.applyFeed(first, feed(rows.slice(0, 18), 18));
    api.applyFeed(first, feed(rows.slice(15, 42), 42));
    api.applyFeed(first, feed(rows.slice(41), 60));
    assert.equal(api.applyFeed(first, feed(rows.slice(0, 22), 22)), false);
    assert.equal(api.applyFeed(first, feed(rows, 65, 'other')), false);
    api.applyFeed(second, feed(rows.slice(-20), 60));
    api.applyFeed(second, feed(rows.slice(0, 42).reverse(), 60), { history: true });
    assert.deepEqual(api.records(first), api.records(second));
    const groups = modules['chat.workspaceTimeline'].groups(api.records(second));
    assert.equal(groups.filter(g => g.stage === 'test').length, 2);
    assert.ok(groups.some(g => g.status === 'failed'));
    assert.equal(groups.filter(g => g.boundary?.kind === 'control').length, 1);
    assert.ok(normalizeGrant(grant, start + 3599999));
    assert.equal(normalizeGrant(grant, start + 3600000), null);
});

test('桌面撤销中强制结束真实子进程，重新加载后核对部分结果，外部修改不会被覆盖', { timeout: 120000 }, async t => {
    const { fork } = require('node:child_process');
    const { once } = require('node:events');
    const { write, api, act, patch, tree, folder, grant, task } = await fixture(t);
    const original = fs.readFileSync(api, 'utf8');
    const created = path.join(tree, 'new.js');
    await write('crash', '修改版');
    await patch('crash', [{ op: 'create', path: 'new.js', content: '本轮新建' }]);
    const { preview } = await act('crash');
    const child = fork(path.resolve(__dirname, 'fixtures/workspace-undo-crash.cjs'), [], { execArgv: [], windowsHide: true });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const exited = once(child, 'exit');
    const first = once(child, 'message');
    child.send({ grant, task: { ...task, id: 'crash' }, folder, preview });
    const [event] = await Promise.race([first, exited]);
    assert.equal(event?.restored, 'api.js');
    assert.ok(child.kill('SIGKILL'));
    await exited;
    assert.equal(fs.readFileSync(api, 'utf8'), original);
    assert.equal(fs.readFileSync(created, 'utf8'), '本轮新建');
    const view = await act('crash');
    assert.equal(view.interrupted, 'undo');
    assert.ok(view.partial);
    await assert.rejects(act('crash', 'finishUndo', view.preview, async () => {
        fs.writeFileSync(created, '用户保存');
        return true;
    }), /变化/);
    assert.equal(fs.readFileSync(created, 'utf8'), '用户保存');
    assert.equal((await act('crash')).partial, false);
    fs.writeFileSync(created, '本轮新建');
    assert.ok((await act('crash', 'finishUndo', (await act('crash')).preview)).undone);
    assert.equal(fs.readFileSync(api, 'utf8'), original);
    assert.ok(!fs.existsSync(created));
});

test('历史行只为同树检索补充上下文，重写、版本变化和多树歧义均不自动沿用', async () => {
    const { protectContext, nextStep } = require('../server/services/workspace-context');
    const metadata = { workspaceTurn: { check: true, worktreeName: 'orders', deniedPaths: ['private.js'] },
        autoContinuation: true, workspaceTarget: { deviceId: 'local', projectId: 'p' } };
    const input = { worktreeName: 'orders' };
    const read = { step: 1, input, output: { action: 'workspace.read', path: 'ui.js', digest: 'd'.repeat(64),
        startLine: 20, content: '历史相邻行\nshowStatus()\nend' } };
    const find = { input, output: { action: 'workspace.search', matches: ['ui.js:21:showStatus()'] } };
    const list = [read, ...Array.from({ length: 12 }, () => ({ input, output: { action: 'workspace.inspect' } }))];
    const context = (...extra) => JSON.stringify(protectContext([{ role: 'system', content: '系统' }, { role: 'user', content: '解释' }],
        { metadata }, [...list, ...extra, find], { max_input_tokens: 16000 }));
    assert.match(context(), /历史相邻行/);
    assert.match(context(), /private.js/);
    assert.doesNotMatch(context({ input, output: { action: 'workspace.patch' } }), /历史相邻行/);
    assert.doesNotMatch(context({ ...read, output: { ...read.output, digest: 'e'.repeat(64), startLine: 50 } }), /历史相邻行/);
    find.input = { worktreeName: 'other' };
    assert.doesNotMatch(context(), /历史相邻行/);
    const changes = [{ path: 'ui.js', content: 'done' }];
    const completedPatches = [require('../server/services/agent-checkpoints').checkpointInputHash(changes)];
    const trees = ['orders','other'].map(worktreeName => ({ ...metadata.workspaceTarget, changed: ['ui.js'], worktreeName, completedPatches }));
    const observations = [{ tool: 'task.workspace_resume', output: { trees } }];
    assert.equal(nextStep({ ...metadata, workspaceTurn: { check: true } }, observations), null);
    await assert.rejects(require('../server/services/agent-runtime/run-operation').runOperation({
        run: { metadata }, input: { ...input, changes }, observations, name: 'mcp.0.workspace.patch'
    }, { assertRunNotCancelled: async () => {} }), { code: 'WORKSPACE_DUPLICATE_PATCH' });
});

test('只在正向修改范围不清时提供路径确认，禁止事项、补充约束和停止状态优先', () => {
    const { turnScope, narrowScope } = require('../server/services/workspace-turn-policy');
    const { actionFor } = require('../server/services/workspace-actions');
    const scope = turnScope({ mode: 'code', message: '只修改登录模块' });
    const view = (scope, extra) => actionFor({ available: true, status: 'completed', scope, ...extra });
    assert.equal(view(scope).action, 'confirm_paths');
    assert.equal(view(narrowScope(scope, '先解释，不要改')).action, 'none');
    assert.equal(view(scope, { exhausted: true }).action, 'none');
    assert.equal(view(scope, { superseded: true }).action, 'none');
    assert.equal(view(turnScope({ mode: 'code', message: '只修改登录模块，禁止改任何文件' })).action, 'none');
    assert.equal(view(turnScope({ mode: 'ask', message: '只修改登录模块' })).action, 'none');
});

test('步骤和检查点复用一个测试回执只计一次，同命令真实重测和冲突回执分开判断', () => {
    const { verifyWorkspaceChecks } = require('../server/services/workspace-verification');
    const check = (workspaceOperation, exitCode) => {
        const input = { command: 'node_test', args: ['cart.test.js'], worktreeName: 'orders', postgres: false };
        return { tool: 'mcp.0.workspace.test', input, sourceRunId: 'r', output: { action: 'workspace.test', workspaceOperation,
            worktreeName: input.worktreeName, result: { ...input, version: 2, passed: !exitCode, exitCode, phase: 'test',
                image: 'sha256:' + 'b'.repeat(64), sourceDigest: 'a'.repeat(64), timedOut: false } } };
    };
    const failed = check('first', 1);
    const copy = { ...failed, output: { structuredContent: failed.output } };
    const verify = (...rows) => verifyWorkspaceChecks(rows, 'r')[0];
    assert.equal(verify(failed, copy, check('second', 0)).checks[0].failures, 1);
    assert.equal(verify(failed, copy, check('second', 1), check('third', 0)).checks[0].failures, 2);
    assert.equal(verify(check(undefined, 1), check(undefined, 1)).checks[0].failures, 2);
    const conflict = verify(failed, check('first', 0));
    assert.ok(conflict.blocked && !conflict.passed);
    assert.match(conflict.gaps.join(), /冲突回执/);
});
