'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const [variant, output] = process.argv.slice(2);
assert.ok(process.send && /^pivot_test_workspace_[a-f0-9]{20}$/.test(process.env.PG_TEST_SCHEMA));
assert.equal(output, path.resolve(__dirname, '../../.tmp', process.env.PG_TEST_SCHEMA));
const api = require('../../server/services/agent-model');
const pending = new Map();
let sample = '';
process.on('message', data => pending.get(data.id)?.(data));

// 隔离库只保留测试账号和本次运行账本。通过父进程按部署账号的实时权限、模型额度和配置调用。
async function infer(model, raw, tools, options = {}) {
    const id = crypto.randomUUID();
    const messages = options.refreshMemoryMessages ? await options.refreshMemoryMessages(raw, model) : raw;
    const estimate = require('../../server/services/context-budget');
    const tokens = estimate.estimateMessagesTokens(messages) + (tools ? estimate.estimateContentTokens(JSON.stringify(tools)) : 0);
    const ceiling = api.resolveAgentMaxTokens(model, options);
    const maxTokens = options.budget?.modelOutputAllowance?.(tokens, ceiling) ?? ceiling;
    const { source, enableThinking, temperature, responseFormat, allowCompatibilityRetry } = options;
    options.signal?.throwIfAborted();
    options.beforeProviderRequest?.();
    const stop = () => process.send({ abort: id });
    options.signal?.addEventListener('abort', stop, { once: true });
    try {
        const response = await new Promise(resolve => {
            pending.set(id, resolve);
            process.send({ id, sample, messages, tools, options: { source, enableThinking, temperature, responseFormat, allowCompatibilityRetry, maxTokens } });
        });
        for (let i = 0; i < (response.attempts || 1); i++) options.onProviderAttempt?.();
        if (response.error) throw Object.assign(new Error('评测模型请求失败'), { code: response.error, status: response.status });
        Object.assign(options.usageRef || {}, response.usageRef);
        return response.result;
    } finally {
        pending.delete(id);
        options.signal?.removeEventListener('abort', stop);
    }
}
api.callModelText = api.callModelJson = (model, messages, options) => infer(model, messages, null, options);
api.callModelStreamingWithTools = infer;

const { queryOne, execute } = require('../../server/db/client');
const { runs } = require('../../server/services/agent-runtime');
const { submitWorkspaceTurn } = require('../../server/services/workspace-turns');
const { createTaskDraft, approveTaskDraft, startTaskDraft } = require('../../server/services/agent-task-drafts');
const { issueDeviceChallenge, registerLocalDevice } = require('../../server/services/agent-local-devices');
const connector = require('../../server/services/agent-local-connector');
const { runLocalWorkspaceTask } = require('../../desktop/local-workspace-automation');
const { createProject } = require('./workspace-project-scenario');
const { createChatFixture } = require('../../tests/security-chat/chat-route-harness');
const { normalizeWorkspaceTask } = require('../../server/services/local-workspace-connector-tools');
const { digest } = require('../../server/services/agent-verification-policy');

const { fixture: original } = require('./workspace-turn-acceptance');
const visual = variant === 'vision';
const fixture = visual ? { ...original, 'price.js': 'exports.total = (price, count) => price * count;\n',
    'render.js': 'exports.display = order => String(order.total);\n' } : original;
const check = '运行 node_test，args=["cart.test.js","extra.test.js"]，postgres=false。通过后查看完整 git_diff，简短回答。每次只调用一个工具。';
const samples = visual ? [['vision', '修复订单状态的显示。主目录 inspect 后创建 name=stars、branch=codex/stars 隔离工作树。只修改 render.js 的 display，order.status 是 paid、shipped、refunded 时分别返回截图三行右侧的完整标签，每个标签末尾是独立的四位固定状态编号，必须逐字从图片读取，原样保留空格与全部数字。编号与订单金额、订单号无关，三种已知状态不能从 order.total 取编号。请在回答中列出实际读到的三个编号。看不到时明确说明，不要猜。其余订单保留原总价显示。' + check]] : [
    ['ask', '先解释，不要修改。请实际查看 price.js 和 render.js，说明单价7元买3件时总价与显示的问题，给出文件位置和正确值。'],
    ['fix', '修复订单总价计算和显示。在主目录 inspect 后创建 name=stars、branch=codex/stars 的隔离工作树。先只修复 price.js 的 total 并运行测试，再按失败诊断修复 render.js 使 display 返回 String(order.total)，原命令复测。保留全部断言。' + check],
    ['extend', '在原工作树 stars 继续修改 price.js，total 支持第三个可选参数 discount 表示减免元数，默认 0。按单价乘数量再减免，结果最低为 0，保留旧接口。给 extra.test.js 新增普通减免用例。' + check],
    ['format', '在原工作树 stars 继续修改 render.js，display 支持可选第二个参数 currency，传入时在总价前拼接币种和一个空格，例如 CNY 21。省略时保留原输出。给 extra.test.js 增加新旧两种调用的测试。' + check],
    ['delivery', '可以合并了吗？只读核对 stars 工作树的当前分支、未提交变更和现有回执，列出仍需人工检查的事项。禁止执行交付操作。']
];
const supplement = '再加一个减免超过总额时返回 0 的测试，写入 extra.test.js，保留所有原断言。';
const project = { authorized: true, label: '合成订单', editVersion: 2, checkVersion: 2, projectVersion: 3,
    projectId: crypto.randomBytes(16).toString('hex'), activationId: crypto.randomBytes(16).toString('hex') };
const deviceId = crypto.randomUUID();
const binding = deviceId + ':' + project.projectId;
const legacy = variant === 'legacy';
const worktreeName = 'stars';
const reads = ['inspect', 'read', 'search', 'git_status', 'git_diff', 'symbols', 'references', 'definition', 'analyze'];
const allowed = { vision: ['render.js'], fix: ['price.js', 'render.js'], extend: ['price.js', 'extra.test.js'], format: ['render.js', 'extra.test.js'] };
function authorize(name, input) {
    const action = name.replace(/^mcp\.0\.workspace\.|^workspace\./, '');
    if (input.deviceId) assert.equal(input.deviceId, deviceId);
    const task = normalizeWorkspaceTask('workspace.' + action, input, project);
    if (task.worktreeName) assert.equal(task.worktreeName, worktreeName);
    if (reads.includes(action)) return;
    assert.ok(allowed[sample]);
    if (action === 'git_worktree') {
        assert.ok(['fix', 'vision'].includes(sample));
        assert.equal(task.name, worktreeName);
        assert.equal(task.branch, 'codex/stars');
        return;
    }
    assert.equal(task.worktreeName, worktreeName);
    if (action === 'patch') {
        for (const change of task.changes) {
            assert.ok(allowed[sample].includes(change.path));
            assert.ok(['replace', 'write'].includes(change.op));
            assert.match(change.expectedDigest, /^[a-f0-9]{64}$/);
        }
    } else {
        assert.equal(action, 'test');
        assert.equal(task.command, 'node_test');
        assert.deepEqual(task.args, ['cart.test.js', 'extra.test.js']);
        assert.equal(task.postgres, false);
    }
}

async function register(user) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const { nonce } = await issueDeviceChallenge(user, { purpose: 'register', deviceId });
    await registerLocalDevice(user, { deviceId, deviceName: '合成项目测试设备', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
        nonce, signature: crypto.sign(null, Buffer.from('register:' + nonce + ':' + deviceId), privateKey).toString('base64') });
    async function heartbeat() {
        const { nonce } = await issueDeviceChallenge(user, { purpose: 'connector', deviceId });
        const payload = connector.connectorHeartbeatPayload({ nonce, deviceId });
        await require('../../server/services/agent-local-devices').assertDeviceSignature(user, { deviceId, purpose: 'connector', nonce, payload,
            signature: crypto.sign(null, Buffer.from(payload), privateKey).toString('base64') });
        await connector.heartbeatConnector(user, { deviceId, grants: { local_workspace: project } });
    }
    await heartbeat();
    async function readiness(sessionId, runId, grant) {
        const fetchTask = async () => (await require('../../server/services/workspace-project-dashboard')
            .getWorkspaceProjectDashboard(user, project.projectId, { runId, sessionId })).tasks[0];
        const task = await fetchTask();
        const { summary } = await require('../../desktop/workspace-project-dashboard').workspaceAction(
            { action: 'readiness', worktreeName }, { grant, task, current: () => assert.equal(task.owner, grant.managedWorktrees[worktreeName].owner),
                recheck: fetchTask, folder: path.dirname(grant.path) });
        const { nonce } = await issueDeviceChallenge(user, { purpose: 'connector', deviceId });
        const payload = JSON.stringify(['workspace-readiness-v1', nonce, deviceId, project.projectId, project.activationId, sessionId, worktreeName, runId, summary]);
        return { runId, nonce, summary, signature: crypto.sign(null, Buffer.from(payload), privateKey).toString('base64') };
    }
    return { heartbeat, readiness };
}

let device, running;
async function waitForRelease() {
    if (!running) return;
    const until = Date.now() + 30000;
    // 终态先可见，队列随后释放租约。不能在 releaseRun 尚未更新锁时关闭连接池。
    while (Date.now() < until) {
        const row = await queryOne('SELECT locked_by FROM agent_runs WHERE id=?', [running]);
        if (!row?.locked_by) return;
        await delay(150);
    }
    throw Object.assign(new Error('等待评测任务释放超时'), { code: 'EVAL_RELEASE_TIMEOUT' });
}

async function main() {
    if (variant === 'desktop') {
        sample = 'fix';
        return require('./workspace-desktop-eval').evaluateDesktop(samples.find(([key]) => key === sample)[1]);
    }
    const { user, sessionId, modelId } = createChatFixture({ prefix: 'workspace_eval', modelColumns: {
        supports_tool_calls: true, supports_vision: Number(visual), tool_call_mode: variant === 'json' || visual ? 'disabled' : 'enabled', max_input_tokens: 65536, max_tokens: 2400 } });
    await require('../../server/services/runtime-settings').saveRuntimeConfigAsync({ chatAgentExecutionEnabled: 1, chatAutoExecutionEnabled: 0 }, user.id);
    // 数字仅在截图内出现，防止根据常用状态名称猜中。保留断言在隔离副本中运行。
    const labels = visual ? ['已支付', '已发货', '已退款'].map(text => text + ' ' + crypto.randomInt(1000, 10000)) : null;
    const screenshot = visual && await require('./workspace-order-screen').attachOrderScreen(user.id, sessionId, labels);
    const { heartbeat, readiness } = await register(user);
    device = require('./workspace-heartbeat').maintainDevice(heartbeat);
    await execute('UPDATE sessions SET workspace_project_binding = ? WHERE id = ? AND user_id = ?', [binding, sessionId, user.id]);
    const { root, tree, git } = createProject(() => {}, fixture);
    const grant = { ...project, path: root, managedWorktrees: {} };
    const send = data => submitWorkspaceTurn(user, { sessionId, modelId, activationId: project.activationId, ...data }, { createAgentRun: runs.createAgentRun });
    const baseline = git('rev-parse', 'HEAD');
    let prior, owner, previous = fixture, firstWriteId;
    for (const [key, message] of samples) {
        sample = key;
        console.log('开始样本', key);
        await device.refresh();
        const edit = Boolean(allowed[key]);
        const continuation = ['extend', 'format', 'delivery'].includes(key);
        const request = { message, requestId: crypto.randomUUID(), mode: key === 'ask' ? 'ask' : 'code',
            ...(continuation ? { worktreeName } : edit ? { newTree: true } : {}) };
        const record = { sample, message, baseline, fixture: digest(fixture), approvals: [], events: [], drafts: 0, continues: 0, start: Date.now() };
        if (screenshot) {
            request.attachmentIds = [screenshot.id];
            record.screen = { digest: screenshot.digest, labels };
        }
        let runId;
        if (!legacy) {
            if (key === 'delivery') {
                request.readinessProof = await readiness(sessionId, prior, grant);
            }
            const turn = await send(request);
            runId = turn.runId;
            const replay = await send(request);
            assert.ok(replay.replay && replay.runId === runId && replay.messageId === turn.messageId);
            record.replay = true;
            if (key === 'delivery') {
                record.answer = turn.answer;
                record.ms = Date.now() - record.start;
                record.status = turn.kind;
                record.mainClean = git('rev-parse', 'HEAD') === baseline && !git('status', '--porcelain', '--untracked-files=no');
                record.diff = digest(await require('../../desktop/local-workspace-automation').runGit(tree, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--']));
                process.send({ round: record });
                assert.equal(turn.kind, 'readiness');
                assert.equal(turn.runId, prior);
                assert.equal(replay.answer, turn.answer);
                assert.equal(record.diff, digest(fs.readFileSync(path.join(output, 'format.diff'), 'utf8')));
                assert.ok(record.mainClean);
                for (const fact of ['未提交', '同版测试 通过', '独立审查 通过', '未解决讨论 0 条', '远程 CI 未查询', '未执行提交']) assert.ok(turn.answer.includes(fact), fact);
                continue;
            }
        } else if (continuation && key !== 'delivery') {
            record.continues++;
            const run = await runs.resumeAgentRun(prior, user, message);
            runId = run.id;
        } else {
            record.drafts++;
            const draft = await createTaskDraft(user, { goal: '@workspace ' + message, sessionId, modelId, workspaceProjectId: project.projectId });
            const proof = { revision: draft.revision, planDigest: draft.planDigest };
            await approveTaskDraft(user, draft.id, proof);
            const started = await startTaskDraft(user, draft.id, proof, { createAgentRun: runs.createAgentRun });
            runId = started.runId;
        }
        if (sample === 'fix') firstWriteId = runId;
        prior = runId;
        record.runId = runId;
        running = runId;
        const snapshot = async () => queryOne('SELECT id,status,metadata,final_answer,error_message,total_tokens FROM agent_runs WHERE id=? AND user_id=?', [runId, user.id]);
        let sent = false;
        try {
            for (;;) {
                assert.ok(Date.now() - record.start < 480000, '样本耗时超过上限');
                device.check();
                const row = await snapshot();
                if (['completed', 'completed_with_errors', 'partial', 'cancelled', 'needs_input', 'error', 'failed', 'awaiting_commit'].includes(row.status)) break;
                if (row.status === 'approval_required') {
                    const item = row.metadata.pendingApproval;
                    authorize(item.tool, item.input);
                    record.approvals.push(item.tool);
                    await runs.approveAgentTool(runId, user, true, { inputHash: item.inputHash, key: item.key, requestedAt: item.requestedAt,
                        ...(item.projectRead ? { allowProjectReads: true } : {}) });
                } else {
                    const { task, claimToken } = await connector.claimConnectorTask(user, { deviceId });
                    if (task) {
                        assert.equal(task.input.runId, runId);
                        authorize(task.toolName, task.input);
                        await connector.checkConnectorTask(user, task.id, { deviceId, claimToken });
                        const event = { tool: task.toolName, at: Date.now() - record.start, tree: task.input.worktreeName, path: task.input.path };
                        record.events.push(event);
                        console.log('本机操作', sample, task.toolName, task.input.path);
                        try {
                            const result = await runLocalWorkspaceTask({ grant, toolName: task.toolName, input: task.input, confirmAction: async () => true,
                                onManagedWorktreeCreated: async entry => { assert.ok(!owner); owner = entry.owner; grant.managedWorktrees[entry.name] = entry; } });
                            if (result.worktreeName) assert.equal(task.input.workspaceOwner, owner);
                            if (result.changed) event.files = result.changed.map(item => item.path);
                            if (result.result) Object.assign(event, { command: result.result.command, args: result.result.args, exit: result.result.exitCode,
                                digest: result.result.sourceDigest, trusted: result.result.workerTrust?.verified });
                            if (result.sourceDigest) event.digest = result.sourceDigest;
                            event.ms = Date.now() - record.start;
                            await connector.completeConnectorTask(user, task.id, { deviceId, claimToken,
                                result: { ...result, workspaceProjectId: project.projectId, workspaceActivationId: project.activationId } });
                        } catch (error) {
                            if (error.name === 'AssertionError') throw error;
                            event.error = error.code || 'device_failed';
                            await connector.completeConnectorTask(user, task.id, { deviceId, claimToken, success: false, error: { code: event.error, message: error.message } });
                        }
                        if (sample === 'extend' && !sent) {
                            if (legacy) await require('../../server/services/agent-control').sendAgentControlMessage({ user, toRunId: runId, payload: { instruction: supplement } });
                            else {
                                const steer = { ...request, message: supplement, requestId: crypto.randomUUID() };
                                const control = await send(steer);
                                assert.equal(control.kind, 'steer');
                                assert.ok((await send(steer)).replay);
                            }
                            record.extra = supplement;
                            sent = true;
                        }
                    }
                }
                await delay(150);
            }
        } catch (error) {
            record.error = error.code || error.name;
            record.status = 'interrupted';
            throw error;
        } finally {
            const row = await snapshot().catch(error => {
                process.send({ round: { ...record, status: 'interrupted', error: record.error || error.code || error.name, ms: Date.now() - record.start } });
                throw error;
            });
            record.status = row.status;
            await waitForRelease();
            record.steps = (await require('../../server/repositories/agent-runs').listSteps(runId)).filter(step => step.type === 'tool')
                .map(step => ({ name: step.tool_name, status: step.status, code: step.error_message?.slice(0, 130) }));
            record.ms = Date.now() - record.start;
            record.revision = row.metadata.taskContract.revision;
            record.origin = row.metadata.workspaceTurn?.originId;
            record.tokens = Number(row.total_tokens);
            record.review = row.metadata.taskVerification?.workspaceChecks?.[0]?.review?.passed;
            record.error ||= row.error_message || '';
            record.recovery = row.metadata.recovery?.reason;
            record.reviews = row.metadata.taskVerification?.workspaceChecks?.[0]?.review?.summary;
            record.reviewAttempts = row.metadata.recovery?.attempts;
            record.priorCount = row.metadata.workspaceTurn?.priorChanges?.length;
            record.answer = (row.final_answer || '').slice(0, 800);
            record.mainClean = git('rev-parse', 'HEAD') === baseline && !git('status', '--porcelain', '--untracked-files=no');
            if (fs.existsSync(tree)) {
                record.owner = owner?.slice(0, 12);
                const diff = await require('../../desktop/local-workspace-automation').runGit(tree, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--']);
                fs.writeFileSync(path.join(output, key + '.diff'), diff);
                record.diff = digest(diff);
            }
            if (edit && row.status === 'completed' && record.review) {
                try {
                    const { input, evidence } = await require('./workspace-turn-acceptance').checkRound(tree, sample, fixture, previous, owner, labels);
                    record.holdout = evidence;
                    previous = input;
                } catch (error) {
                    record.holdoutError = error.code || error.name;
                    console.error('保留用例未通过', String(error.stack || '').split('\n').filter(line => line.includes('workspace-turn-acceptance.js')).join(' '));
                }
            }
            console.log('样本结束', key, row.status, record.ms, record.tokens, record.review);
            process.send({ round: record });
        }
        assert.ok(record.mainClean);
        if (edit) {
            assert.equal(record.status, 'completed');
            if (!legacy && continuation) {
                assert.equal(record.origin, firstWriteId);
                assert.equal(record.priorCount, sample === 'extend' ? 1 : 2);
                assert.ok(!record.events.some(event => event.tool === 'workspace.git_worktree'));
            }
            if (sample === 'extend') assert.ok(record.revision >= 2 && sent);
            const checks = record.events.filter(item => item.tool === 'workspace.test' && item.digest);
            assert.equal(new Set(checks.map(item => item.digest)).size, checks.length, '同一版源码重复运行同一检查');
            if (sample === 'fix') assert.deepEqual(checks.map(item => item.exit), [1, 0]);
            assert.ok(record.holdout && record.review && record.events.some(item => item.files?.length) && record.events.some(item => item.exit === 0 && item.trusted));
        } else {
            assert.ok(!record.events.some(item => item.files || item.command || item.tool === 'workspace.git_worktree'));
            if (key === 'ask') {
                const read = record.events.filter(item => item.tool === 'workspace.read' && !item.error).map(item => item.path);
                if (record.status !== 'completed' || !['price.js', 'render.js'].every(file => read.includes(file)) || !record.answer.includes('21')) process.exitCode = 1;
            }
            if (key === 'delivery' && (record.status !== 'completed' || !record.events.some(item =>
                item.tool === 'workspace.git_diff' && item.digest))) process.exitCode = 1;
        }
    }
}

main().catch(error => {
    console.error('评测中止', error.code || error.name, error.name === 'TimeoutError' ? error.message.slice(0, 160) : '', String(error.stack || '').split('\n').filter(line => line.includes('workspace-turn-eval.js') || line.includes('workspace-desktop-eval.js')).join(' '));
    process.exitCode = 1;
}).finally(async () => {
    await device?.stop();
    try { await waitForRelease(); await require('../../server/db/pg-connection').closePgPool(); }
    catch (error) { process.exitCode = 1; console.error('评测收尾未完成', error.code || error.name); }
    process.disconnect();
});
