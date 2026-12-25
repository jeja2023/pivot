'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createChatFixture } = require('./security-chat/chat-route-harness');
const { queryOne, execute } = require('../server/db/client');
const { createAgentRunFactory } = require('../server/services/agent-runtime/run-creation');
const { runs: { runAgent } } = require('../server/services/agent-runtime');
const { createTaskTransaction, getTaskTransactionForUser } = require('../server/services/agent-task-transactions');
const { getChatTaskFeed } = require('../server/services/chat-task-feed');
const { requestVerification, loadCandidate } = require('../server/services/agent-verification-recovery');
const { recoveryDecision, admitVerificationPolicy, recoveryView } = require('../server/services/agent-verification-policy');
const { normalizeTaskContract } = require('../server/services/agent-verification');

test('灰度只影响指定账号的新任务，程序检查、工作流和未知版本互相隔离', () => {
    const { observeChatDecision } = require('../server/services/agent-verification-policy');
    const direct = { action: 'direct_answer', routing: { tools: 'read_only' } };
    assert.equal(observeChatDecision(direct, 1, '1').recommendedLevel, 'L1');
    assert.equal(observeChatDecision(direct, 2, '1'), direct);
    assert.equal(direct.recommendedLevel, undefined);
    assert.equal(observeChatDecision({ action: 'direct_answer' }, 1, '*').recommendedLevel, 'L0');
    assert.equal(observeChatDecision({ action: 'agent_run', acceptance: { artifactRequired: true } }, 1, '*').recommendedLevel, 'L3');
    const metadata = { taskContract: normalizeTaskContract({ acceptance: { requireJson: true } }) };
    admitVerificationPolicy(metadata, 'standard', { id: 2 }, '1,3');
    assert.equal(metadata.verificationPolicy, undefined);
    admitVerificationPolicy(metadata, 'dag', { id: 2 }, '*');
    assert.equal(metadata.verificationPolicy, undefined);
    admitVerificationPolicy(metadata, 'standard', { id: 2 }, '1, 2');
    assert.equal(metadata.verificationPolicy.semantic, false);
    assert.equal(recoveryView('needs_input', { version: 2, action: 'reverify', token: '伪造' }).action, 'none');
    assert.equal(recoveryView('cancelled', { version: 1, action: 'reverify' }).action, 'none');
    const decide = reason => recoveryDecision({ semanticVerification: { reason } }, {});
    assert.equal(decide('user_input_required').action, 'supplement');
    assert.equal(decide('authorization_required').action, 'reauthorize');
    assert.equal(decide('verification_context_limit').action, 'none');
    assert.equal(decide('receipt_unknown').action, 'review_receipt');
    assert.equal(decide('budget_exceeded').waiting, 'budget');
    assert.equal(recoveryDecision({ semanticVerification: { reason: 'verifier_timeout' } }, {}, [{ status: 'staged' }]).action, 'review_receipt');
});

test('两种协议遇到连续无效响应只追加一次核验，重新认领不规划、不重复交付', async t => {
    const saved = Object.fromEntries(['AGENT_STREAMING_TOOLS','AGENT_NATIVE_TOOL_CALLS','AGENT_VERIFICATION_RECOVERY_USERS','AGENT_EXECUTION_ROUTING_MODE','AGENT_VERIFICATION_RECOVERY_SCENES'].map(key => [key, process.env[key]]));
    const answer = '原始候选结果只核验一次，不重做已有操作。';
    const calls = [];
    let valid = false, comparison = '';
    const fake = http.createServer((req, res) => {
        let data = '';
        req.on('data', chunk => { data += chunk; });
        req.on('end', () => {
            const input = JSON.parse(data);
            const verify = input.messages[0].content.includes('独立核验交付');
            calls.push({ verify, stream: Boolean(input.stream), answer: verify ? JSON.parse(input.messages[1].content).answer : '' });
            if (comparison === 'timeout' && verify && calls.length === 2) {
                res.writeHead(408, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: '合成网关等待超时' } }));
                return;
            }
            const usage = { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 };
            if (input.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] }) + '\n\n');
                res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }) + '\n\ndata: [DONE]\n\n');
                return;
            }
            const verdict = comparison === 'business' ? { passed: false, needsInput: true, coveredDeliverables: [], missing: ['统计月份'] }
                : { passed: true, coveredDeliverables: [], missing: [] };
            const content = verify ? (valid ? JSON.stringify(verdict) : '无效响应')
                : JSON.stringify({ action: 'final', answer });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage }));
        });
    });
    await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
    const fixture = createChatFixture({ prefix: 'verification_recovery', upstreamUrl: 'http://127.0.0.1:' + fake.address().port + '/v1',
        modelColumns: { max_input_tokens: 16000, supports_tool_calls: true, tool_call_mode: 'enabled' } });
    t.after(async () => {
        for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
        fake.closeAllConnections();
        await new Promise(resolve => fake.close(resolve));
        fixture.cleanup();
    });
    process.env.AGENT_NATIVE_TOOL_CALLS = 'enabled';
    process.env.AGENT_EXECUTION_ROUTING_MODE = 'observe';
    process.env.AGENT_VERIFICATION_RECOVERY_SCENES = 'agent';
    const user = fixture.user;
    const totals = [];
    valid = true;
    for (const enabled of [false, true]) {
        process.env.AGENT_VERIFICATION_RECOVERY_USERS = enabled ? String(user.id) : '';
        for (const streaming of [false, true]) {
            process.env.AGENT_STREAMING_TOOLS = String(streaming);
            for (const fault of ['none', 'business', 'timeout']) {
                comparison = fault;
                calls.length = 0;
                const sample = await createAgentRunFactory({ createTaskTransaction })({ user, modelId: fixture.modelId, modelRouter: 'fixed',
                    sessionId: fixture.sessionId, maxSteps: 8, metadata: { autoPersonalSkill: false },
                    goal: fault === 'business' ? '统计指定月份金额，缺少月份必须追问。' : '核对合成材料并给出摘要。' });
                const start = Date.now();
                await runAgent(sample.id, user);
                const row = await queryOne('SELECT status, total_tokens, metadata FROM agent_runs WHERE id=?', [sample.id]);
                totals.push({ enabled, protocol: streaming ? 'native' : 'json', fault, status: row.status, ms: Date.now() - start, tokens: Number(row.total_tokens) });
                assert.equal(calls[0].stream, streaming);
                assert.equal(calls.filter(item => !item.verify).length, 1);
                assert.equal(calls.filter(item => item.verify).length, enabled && fault === 'timeout' ? 2 : 1);
                assert.equal(row.status, fault === 'business' || (!enabled && fault === 'timeout') ? 'needs_input' : 'completed');
                if (enabled && fault === 'business') assert.equal(row.metadata.recovery.action, 'supplement');
                if (enabled && fault === 'timeout') assert.equal(row.metadata.recovery.autoRecovered, true);
            }
        }
    }
    t.diagnostic('同样本对照 ' + JSON.stringify(totals));
    comparison = '';
    for (const streaming of [false, true]) {
        valid = false;
        calls.length = 0;
        process.env.AGENT_STREAMING_TOOLS = String(streaming);
        process.env.AGENT_VERIFICATION_RECOVERY_USERS = String(user.id);
        const run = await createAgentRunFactory({ createTaskTransaction })({ user, modelId: fixture.modelId, modelRouter: 'fixed',
            sessionId: fixture.sessionId, goal: '核对合成材料并给出摘要。', maxSteps: 8, metadata: { autoPersonalSkill: false,
                verificationPolicy: { version: 99 }, recovery: { version: 99 } } });
        const read = () => queryOne('SELECT * FROM agent_runs WHERE id = ?', [run.id]);
        assert.equal((await read()).metadata.verificationPolicy.version, 1);
        await runAgent(run.id, user);
        const paused = await read();
        assert.equal(paused.status, 'needs_input', paused.error_message);
        assert.equal(paused.metadata.recovery?.action, 'reverify', paused.error_message);
        assert.equal(calls[0].stream, streaming);
        assert.deepEqual(calls.map(item => item.verify), [false, true, true]);
        assert.equal(Number(paused.total_tokens), 30);
        assert.equal(paused.final_answer, '');
        const feed = await getChatTaskFeed(run.id, user);
        assert.equal(feed.verification.needsBusinessInput, false);
        assert.equal(feed.run.statusText, '待重新核验');
        const { token } = feed.run.recovery;
        const transactionId = paused.metadata.taskTransactionId;
        assert.equal((await getTaskTransactionForUser(transactionId, user)).status, 'needs_input');
        await assert.rejects(requestVerification(paused, user, '无效令牌'), { status: 400 });
        await assert.rejects(requestVerification(paused, user, '0'.repeat(36)), { status: 409 });
        const attempts = await Promise.allSettled([requestVerification(paused, user, token), requestVerification(paused, user, token)]);
        assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1, attempts.map(item => item.reason?.message).join(','));
        const queued = await read();
        assert.equal(queued.status, 'queued');
        assert.equal((await loadCandidate(queued)).answer, answer);
        assert.equal((await getTaskTransactionForUser(transactionId, user)).status, 'executing');
        process.env.AGENT_VERIFICATION_RECOVERY_USERS = '';
        valid = true;
        await require('node:util').promisify(require('node:child_process').execFile)(process.execPath,
            ['-e', '(' + claimInFreshProcess.toString() + ')()', run.id], { cwd: require('node:path').resolve(__dirname, '..'), timeout: 45000 });
        const completed = await read();
        assert.equal(completed.status, 'completed', completed.error_message);
        assert.equal(completed.final_answer, answer);
        assert.equal(Number(completed.total_tokens), 40);
        const dashboard = await require('../server/services/agent-quality').getAgentQualityDashboard(user);
        const group = dashboard.verification.groups.find(item => Number(item.model_id) === Number(fixture.modelId) && item.protocol === (streaming ? 'native' : 'json'));
        assert.equal(group.routing, 'observe');
        assert.equal(group.tasks, 4);
        assert.equal(group.service_failures, 2);
        assert.equal(group.automatic_recoveries, 1);
        assert.equal(group.manual_handling, 2);
        assert.deepEqual(calls.map(item => item.verify), [false, true, true, true]);
        assert.ok(calls.slice(1).every(item => item.answer === answer));
        assert.deepEqual(completed.metadata.recovery.history.map(item => item.reason), ['verifier_invalid_response', 'verifier_invalid_response', 'verified']);
        assert.equal((await getTaskTransactionForUser(transactionId, user)).status, 'committed');
        assert.equal(await queryOne('SELECT run_id FROM agent_verification_candidates WHERE run_id = ?', [run.id]), null);
        await assert.rejects(requestVerification(paused, user, token), { status: 409 });
    }
});

// 独立进程只有数据库快照和本次认领的执行权。限制到夹具运行，避免触碰同库其他排队测试。
async function claimInFreshProcess() {
    const id = process.argv[1];
    const db = require('./server/db/client');
    const { createAgentQueue } = require('./server/services/agent-queue');
    const { AGENT_INSTANCE_ID } = require('./server/services/agent-runtime/runtime-env');
    const runtime = require('./server/services/agent-runtime');
    const queue = createAgentQueue({ instanceId: AGENT_INSTANCE_ID, maxConcurrent: 1,
        getTimestamp: require('./server/time').getBeijingTimestamp,
        getRunUser: runId => db.queryOne('SELECT u.* FROM users u JOIN agent_runs r ON u.id = r.user_id WHERE r.id = ?', [runId]),
        runAgent: runtime.runs.runAgent,
        dbRunner: { ...db, query: (sql, args) => db.query(sql.replace("WHERE status = 'queued'", "WHERE id = ? AND status = 'queued'"), [id, ...args]) }
    });
    await queue.processQueue();
    while (queue.getStatus().active) await new Promise(resolve => setTimeout(resolve, 50));
    await require('./server/db/pg-connection').closePgPool();
}

async function verificationFixture(t, acceptance = {}) {
    const user = await queryOne('SELECT * FROM users ORDER BY id LIMIT 1');
    const metadata = { taskContract: normalizeTaskContract({ acceptance: { ...acceptance, requireSemanticVerification: true } }, '核对合成报告') };
    admitVerificationPolicy(metadata, 'standard', user, '*');
    const id = 'verify-' + require('node:crypto').randomUUID();
    await execute("INSERT INTO agent_runs(id,user_id,title,goal,status,metadata) VALUES (?,?,'核对报告','核对合成报告','verifying',?)", [id, user.id, JSON.stringify(metadata)]);
    t.after(async () => { await execute('DELETE FROM agent_runs WHERE id = ?', [id]); });
    const read = () => queryOne('SELECT * FROM agent_runs WHERE id = ?', [id]);
    const run = await read();
    const budget = new (require('../server/services/agent-budget').TaskBudget)();
    budget.phase = 'finalization';
    const verify = (callModelJson, options = {}, deps = {}) => require('../server/services/agent-verification').verifyAndRecordTaskOutcome({
        run, runId: id, user, budget, observations: [], answer: '原报告',
        buildFinalState: report => ({ status: report.outcomeStatus === 'verified' ? 'completed' : 'needs_input',
            final_answer: report.outcomeStatus === 'verified' ? '原报告' : '', error_message: '' }), ...options
    }, { ...deps, wait: async () => {}, verifier: { getModel: async () => ({ id: 1 }), callModelJson } });
    return { user, read, run, verify, budget };
}

test('真实登记的报告超时后只核验原版本，文件和证据未被改写', async t => {
    const { run, user, read, verify, budget } = await verificationFixture(t, { requiredFormats: ['html'] });
    const { materializeToolArtifact } = require('../server/services/tool-result-artifacts');
    const result = await materializeToolArtifact({ structuredContent: { pivotArtifact: { kind: 'audit', data: { status: 'completed', issues: [] } } } },
        user, { runId: run.id, stepId: run.id + ':1' });
    t.after(() => execute('DELETE FROM agent_artifacts WHERE id = ?', [result.artifactId]));
    const versions = [];
    const report = await verify(async (_, messages) => {
        budget.recordTokens(5);
        versions.push(JSON.parse(messages[1].content).verifiedArtifacts);
        if (versions.length === 1) throw Object.assign(new Error('超时'), { code: 'ETIMEDOUT' });
        return { passed: true, coveredDeliverables: [], missing: [] };
    });
    assert.equal(report.outcomeStatus, 'verified', report.semanticVerification?.reason);
    assert.equal(versions.length, 2);
    assert.deepEqual(versions[0], versions[1]);
    assert.equal(versions[0].length, 1);
    assert.equal(versions[0][0].contentDigest, result.contentDigest);
    assert.equal((await read()).usage_stats.counts.tokens_total, 10);
    assert.deepEqual(report.recovery.history.map(item => item.reason), ['verifier_timeout', 'verified']);
});

test('核验中暂停、停止或修改目标后，迟到的通过结论不得提交', async t => {
    for (const change of ['paused', 'cancelled', 'revision']) {
        const { run, read, verify } = await verificationFixture(t);
        await assert.rejects(verify(async () => {
            if (change === 'revision') await execute("UPDATE agent_runs SET metadata = jsonb_set(metadata,'{taskContract,revision}','2') WHERE id = ?", [run.id]);
            else if (change === 'paused') await require('../server/services/agent-verification-recovery').suspendRecovery(run, 'verification_interrupted', { pause: true });
            else await execute("UPDATE agent_runs SET status = 'cancelled' WHERE id = ?", [run.id]);
            return { passed: true, coveredDeliverables: [], missing: [] };
        }), error => ['AGENT_VERIFICATION_BLOCKED', 'AGENT_RUN_PAUSED', 'AGENT_RUN_CANCELLED'].includes(error.code));
        const current = await read();
        assert.notEqual(current.status, 'completed');
        if (change === 'paused') {
            assert.equal(current.metadata.recovery.waiting, 'paused');
            assert.equal(current.metadata.recovery.action, 'reverify');
        }
        assert.equal(await queryOne('SELECT id FROM agent_verifications WHERE run_id = ?', [run.id]), null);
    }
});

test('凭据失效、额度耗尽与缺统计月份不会触发第二次核验', async t => {
    for (const reason of ['authorization_required', 'budget_exceeded', 'user_input_required']) {
        const { verify, budget } = await verificationFixture(t);
        let calls = 0;
        const report = await verify(async () => {
            calls++;
            if (reason === 'authorization_required') throw Object.assign(new Error('授权失效'), { response: { status: 401 } });
            if (reason === 'budget_exceeded') {
                budget.counts.tokens_total = budget.limits.max_tokens_total;
                throw Object.assign(new Error('超时'), { code: 'ETIMEDOUT' });
            }
            return { passed: false, needsInput: true, missing: ['统计月份'], coveredDeliverables: [] };
        });
        assert.equal(calls, 1);
        assert.equal(report.recovery.reason, reason);
        assert.equal(report.recovery.action === 'supplement', reason === 'user_input_required');
    }
});

test('服务恢复先核对未知回执，不能重复发送或通过核验', async t => {
    const { run, user, read, verify } = await verificationFixture(t);
    const operation = run.id + ':send';
    await execute(`INSERT INTO agent_run_checkpoints (checkpoint_id,run_id,checkpoint_type,status,state,operation_key,idempotent)
        VALUES (?,?,'tool','uncertain','{}',?,false)`, [operation, run.id, operation]);
    await assert.rejects(verify(async () => assert.fail('不应调用核验模型')), { reason: 'receipt_unknown' });
    const { suspendRecovery } = require('../server/services/agent-verification-recovery');
    assert.equal(await suspendRecovery(run, null, { staleBefore: new Date(Date.now() + 1000) }), true);
    const paused = await read();
    assert.equal(paused.status, 'needs_input');
    assert.equal(paused.metadata.recovery.action, 'review_receipt');
    assert.equal(paused.metadata.recovery.operationKey, operation);
    await assert.rejects(requestVerification(paused, user, '0'.repeat(36)), { status: 409 });
    assert.equal(await suspendRecovery(run, 'verification_interrupted'), false);
    const { reviewOperation } = require('../server/services/agent-verification-recovery');
    const review = { checkpointId: operation, conclusion: 'committed', evidence: '已核对原系统操作标识和回执时间，操作已完成。' };
    await assert.rejects(reviewOperation(run.id, user, { ...review, evidence: '' }), { status: 400 });
    await assert.rejects(reviewOperation(run.id, user, { ...review, checkpointId: 'other' }), { status: 409 });
    assert.equal((await reviewOperation(run.id, user, review)).hasMore, false);
    await assert.rejects(reviewOperation(run.id, user, review), { status: 409 });
    const current = await read();
    assert.equal(current.status, 'needs_input');
    assert.equal(current.metadata.recovery.action, 'none');
    assert.equal((await queryOne('SELECT status FROM agent_run_checkpoints WHERE checkpoint_id=?', [operation])).status, 'reviewed');
});

test('双格式报告保留 HTML，补导从原 IR 生成 Markdown，限制原格式重做', async t => {
    const { verify, run, user, read } = await verificationFixture(t, { requiredFormats: ['html', 'md'] });
    const { executeArtifactTool } = require('../server/services/agent-tools-artifacts');
    const { readyRunArtifacts } = require('../server/repositories/chat-conversation-turns');
    const ir = { ir_version: '1', doc_type: 'report', meta: { title: '合成月报' }, blocks: [{ type: 'paragraph', runs: [{ text: '合成统计结果' }] }] };
    const first = await executeArtifactTool('artifact.render', { format: 'html', ir }, user, { run, stepId: run.id + ':1' });
    t.after(() => execute('DELETE FROM agent_artifacts WHERE id = ?', [first.artifactId]));
    const repair = await verify(async () => assert.fail('格式缺失应先做程序检查'), { repairOptions: { allowed: true, remainingSteps: 4 } });
    assert.equal(repair.recovery.action, 'repair');
    assert.deepEqual(repair.recovery.missingFormats, ['md']);
    run.metadata = (await read()).metadata;
    await assert.rejects(executeArtifactTool('artifact.render', { format: 'html', ir }, user, { run, stepId: run.id + ':2' }), /缺失的导出格式/);
    const second = await executeArtifactTool('artifact.render', { format: 'md', ir: { ...ir, meta: { title: '替换内容' } } }, user, { run, stepId: run.id + ':3' });
    assert.equal(first.irDigest, second.irDigest);
    assert.equal(first.artifactId, second.artifactId);
    const final = await verify(async () => ({ passed: true, coveredDeliverables: [], missing: [] }));
    assert.equal(final.outcomeStatus, 'verified', final.semanticVerification?.reason);
    assert.equal(final.semanticVerification.verifiedArtifacts.length, 2);
    assert.equal((await readyRunArtifacts(run.id, user.id)).find(row => row.format === 'html').content_digest, first.contentDigest);
});

test('已退役场景配置不会误关通用智能体与对话的分级恢复，非法配置仍拒绝', () => {
    const { routeChatExecution } = require('../server/services/agent-verification-policy');
    const meta = { taskContract: normalizeTaskContract({}, '分析报告') };
    admitVerificationPolicy(meta, 'standard', { id: 7 }, '7', { scenes: 'agent,chat,workspace_read_only', routing: 'active' });
    assert.equal(meta.verificationPolicy?.scene, 'agent');
    assert.equal(meta.verificationPolicy?.routing, 'active');
    const routed = routeChatExecution(
        { action: 'direct_answer', routing: { source: 'semantic_intent', tools: 'none', knowledge: 'none' } },
        { userId: 7, agentExecutionAllowed: true, autoExecutionEnabled: true },
        { AGENT_VERIFICATION_RECOVERY_USERS: '7', AGENT_VERIFICATION_RECOVERY_SCENES: 'agent,chat,workspace_read_only,workspace', AGENT_EXECUTION_ROUTING_MODE: 'active' }
    );
    assert.equal(routed.executionPath, 'direct');
    for (const scenes of ['workspace_read_only', 'workspace', '', 'agent,unknown', 'agent,workspace_read_only,']) {
        const denied = { taskContract: normalizeTaskContract({}, '分析报告') };
        admitVerificationPolicy(denied, 'standard', { id: 7 }, '7', { scenes, routing: 'active' });
        assert.equal(denied.verificationPolicy, undefined, scenes);
    }
    const retiredScene = { taskContract: normalizeTaskContract({}, '分析报告') };
    admitVerificationPolicy(retiredScene, 'standard', { id: 7 }, '7', { scenes: 'workspace_read_only,agent' });
    assert.equal(retiredScene.verificationPolicy?.scene, 'agent');
});

test('月份补充更新同一任务契约，迟到的旧动作和旧缺口不得沿用', async t => {
    const { run, verify, user, read } = await verificationFixture(t, { requireEvidence: true });
    const report = await verify(async () => ({ passed: false, needsInput: true, missing: ['统计月份'], coveredDeliverables: [] }));
    assert.equal(report.recovery.action, 'supplement');
    const control = require('../server/services/agent-control');
    await control.sendAgentControlMessage({ user, toRunId: run.id, type: 'steer', payload: { source: 'chat', instruction: '统计十二月',
        taskContractPatch: { businessScope: { timeRange: '十二月' }, acceptance: { requireEvidence: false } } } });
    const queued = [];
    await require('../server/services/chat-task-continuation').resumeWaitingConversationTask(await read(), user, { enqueueAgentRun: id => queued.push(id) });
    const updated = await read();
    assert.deepEqual(queued, [run.id]);
    assert.equal(updated.metadata.taskContract.revision, 2);
    assert.equal(updated.metadata.taskContract.acceptance.requireEvidence, true);
    assert.equal(updated.metadata.taskContract.businessScope.timeRange, '十二月');
    assert.equal(updated.metadata.verificationPolicy.revision, 2);
    assert.equal(updated.metadata.recovery, undefined);
});

test('核验请求独立超时可取消，供应方兼容请求计入同一个两次上限', async t => {
    const single = await verificationFixture(t);
    const signal = new AbortController().signal;
    let calls = 0;
    const report = await single.verify(async (_, __, options) => {
        calls++;
        options.onProviderAttempt();
        if (calls === 1) await require('node:timers/promises').setTimeout(2000, undefined, { signal: options.signal });
        return { passed: true, coveredDeliverables: [], missing: [] };
    }, { signal }, { attemptTimeoutMs: 400 });
    assert.equal(report.outcomeStatus, 'verified');
    assert.equal(calls, 2);
    assert.equal(signal.aborted, false);
    assert.equal(report.recovery.autoRecovered, true);
    const compatibility = await verificationFixture(t);
    let sends = 0;
    const failure = await compatibility.verify(async (_, __, options) => {
        options.onProviderAttempt();
        options.onProviderAttempt();
        sends += 2;
        return '没有取得有效响应';
    });
    assert.equal(sends, 2);
    assert.equal(failure.recovery.attempts, 2);
    assert.equal(failure.recovery.action, 'reverify');
});

test('核验期间执行租约过期，旧执行器不能写入结果或触发提交', async t => {
    const { run, verify, read } = await verificationFixture(t);
    await execute("UPDATE agent_runs SET locked_by = 'owner-test', lock_expires_at = NOW() + INTERVAL '60 seconds' WHERE id = ?", [run.id]);
    run.realtimeLeaseOwner = 'owner-test';
    run.realtimeLeaseEpoch = (await read()).realtime_lease_epoch;
    await assert.rejects(verify(async () => {
        await execute("UPDATE agent_runs SET lock_expires_at = NOW() - INTERVAL '1 second' WHERE id = ?", [run.id]);
        return { passed: true, coveredDeliverables: [], missing: [] };
    }), { code: 'AGENT_RUN_LEASE_LOST' });
    const current = await read();
    assert.equal(current.status, 'verifying');
    assert.equal(current.metadata.taskVerification, undefined);
    assert.equal(await require('../server/services/agent-verification-recovery').suspendRecovery(run, null, { lost: true }), true);
    assert.equal((await read()).metadata.recovery.action, 'reverify');
});

test('候选文件在核验中发生改变，原结论不得覆盖新版本', async t => {
    const { verify, run, user } = await verificationFixture(t, { requiredFormats: ['html'] });
    const { materializeToolArtifact } = require('../server/services/tool-result-artifacts');
    const file = await materializeToolArtifact({ structuredContent: { pivotArtifact: { kind: 'audit', data: { status: 'completed', issues: [] } } } },
        user, { runId: run.id, stepId: run.id + ':1' });
    t.after(() => execute('DELETE FROM agent_artifacts WHERE id = ?', [file.artifactId]));
    await assert.rejects(verify(async () => {
        await execute("UPDATE agent_artifact_renditions SET status = 'failed' WHERE id = ?", [file.renditionId]);
        return { passed: true, coveredDeliverables: [], missing: [] };
    }), { reason: 'candidate_changed' });
    assert.equal(await queryOne('SELECT id FROM agent_verifications WHERE run_id = ?', [run.id]), null);
});

test('受控渠道按外部回执收尾，领取后断线和进程退出都不能自动重发', async t => {
    const { stageDeferredToolEffect, executeAndCommitTaskTransaction } = require('../server/services/agent-task-effect-executor');
    const { transitionTaskTransaction } = require('../server/services/agent-task-transactions');
    const { reconcileNotificationReceipts } = require('../server/services/agent-delivery-receipts');
    const { claimChannelDelivery, dispatchChannelDeliveries, retryChannelDeliveryForUser, deliverChannelDelivery } = require('../server/services/agent-channel-adapters');
    for (const mode of ['confirmed','interrupted','changed']) {
        const { user, run, verify } = await verificationFixture(t);
        const bindingId = 'receipt-' + run.id;
        await execute(`INSERT INTO agent_channel_bindings(id,user_id,channel_type,channel_key,config,status)
            VALUES (?,?,'web',?,'{"platform":"wecom"}','active')`, [bindingId, user.id, run.id]);
        t.after(async () => { await execute('DELETE FROM agent_channel_bindings WHERE id=?', [bindingId]); });
        const tx = await createTaskTransaction({ run, user, taskContract: run.metadata.taskContract });
        await transitionTaskTransaction(tx.id, user, 'executing');
        run.metadata.taskTransactionId = tx.id;
        await execute('UPDATE agent_runs SET metadata=? WHERE id=?', [JSON.stringify(run.metadata), run.id]);
        const staged = await stageDeferredToolEffect({ transactionId: tx.id, run, user, tool: { name: 'workflow.notify' },
            input: { bindingId, body: '合成通知，不发送到外部' }, operationKey: run.id + ':notify' });
        const report = await verify(async () => ({ passed: true, missing: [], coveredDeliverables: [] }), {
            buildFinalState: () => ({ status: 'awaiting_commit', final_answer: '待发送', error_message: '' })
        });
        assert.equal(report.taskTransaction.status, 'awaiting_commit');
        if (mode === 'changed') {
            await execute("UPDATE agent_channel_bindings SET updated_at=NOW()+INTERVAL '1 minute' WHERE id=?", [bindingId]);
            await assert.rejects(executeAndCommitTaskTransaction(tx.id, user), { code: 'AGENT_APPROVAL_STALE' });
            continue;
        }
        const queued = await executeAndCommitTaskTransaction(tx.id, user);
        assert.equal(queued.status, 'awaiting_commit');
        assert.equal(queued.effects[0].status, 'executing');
        const delivery = await queryOne('SELECT id FROM agent_channel_deliveries WHERE binding_id=? AND idempotency_key=?', [bindingId, 'effect:' + staged.effect.id]);
        await assert.rejects(executeAndCommitTaskTransaction(tx.id, user), { code: 'AGENT_TASK_EFFECT_NOT_READY' });
        if (mode === 'confirmed') {
            assert.equal((await deliverChannelDelivery(delivery.id)).status, 'delivered');
        } else {
            assert.ok(await claimChannelDelivery(delivery.id));
            await execute("UPDATE agent_channel_deliveries SET claim_expires_at=NOW()-INTERVAL '1 minute' WHERE id=?", [delivery.id]);
            await dispatchChannelDeliveries(1);
            await assert.rejects(retryChannelDeliveryForUser(delivery.id, user), { code: 'AGENT_RECEIPT_REVIEW_REQUIRED' });
            assert.equal(await deliverChannelDelivery(delivery.id), null);
        }
        for (let i = 0; i < 2; i++) await reconcileNotificationReceipts({ getRunUser: async id => id === run.id ? user : null,
            logger: { warn: item => assert.fail(item.code) } });
        const actual = await getTaskTransactionForUser(tx.id, user);
        assert.equal(actual.status, mode === 'confirmed' ? 'committed' : 'awaiting_commit');
        if (mode === 'interrupted') assert.equal(actual.effects[0].errorInfo.outcomeUncertain, true);
    }
});

test('按场景启用与回退不得改变已接纳版本，旧工作流和普通对话保持原入口', () => {
    const { observeChatDecision, operationLevel } = require('../server/services/agent-verification-policy');
    for (const [scene, fields] of [['application', { chatBridge: { application: 'ocr' } }], ['automation', { goalKind: 'goal' }],
        ['chat', { chatBridge: {} }], ['agent', {}]]) {
        const metadata = { ...fields, taskContract: normalizeTaskContract({}, '核对合成材料') };
        admitVerificationPolicy(metadata, 'standard', { id: 1 }, '*', { scenes: 'unknown' });
        assert.equal(metadata.verificationPolicy, undefined);
        admitVerificationPolicy(metadata, 'standard', { id: 1 }, '1', { scenes: scene });
        assert.equal(metadata.verificationPolicy.scene, scene);
        const version = metadata.verificationPolicy;
        admitVerificationPolicy(metadata, 'standard', { id: 1 }, '', { scenes: '' });
        assert.equal(metadata.verificationPolicy, version);
    }
    const dag = { taskContract: normalizeTaskContract({}) };
    admitVerificationPolicy(dag, 'dag', { id: 1 }, '*', { scenes: 'automation' });
    assert.equal(dag.verificationPolicy, undefined);
    const request = { action: 'direct_answer', routing: { tools: 'none' } };
    assert.equal(observeChatDecision(request, 1, '*').action, 'direct_answer');
    assert.equal(operationLevel({ name: 'agent.http' }, { method: 'POST' }), 'L4');
    assert.equal(operationLevel({ name: 'agent.http' }, { method: 'GET' }), 'L2');
});

test('完整证据超限可指定另一个可用核验模型，严格限制账号、容量及候选版本', async t => {
    const { run, user, verify, read } = await verificationFixture(t);
    const longAnswer = '本月共收到两笔订单。'.repeat(6000);
    const verdict = await verify(async () => assert.fail('超限时不得调用模型'), { answer: longAnswer });
    assert.equal(verdict.recovery.action, 'select_verifier');
    const paused = await read(), token = paused.metadata.recovery.token;
    await assert.rejects(requestVerification(paused, user, token), { status: 400 });
    await assert.rejects(requestVerification(paused, user, token, 999999999), { status: 409 });
    const model = await queryOne(`INSERT INTO models(user_id,name,url,model_name,status,max_input_tokens)
        VALUES (?,?,'http://127.0.0.1:1/v1','context-fixture','active',2048) RETURNING id`, [user.id, run.id]);
    t.after(() => execute('DELETE FROM models WHERE id=?', [model.id]));
    await assert.rejects(requestVerification(paused, user, token, Number(model.id)), { reason: 'verification_context_limit' });
    await execute('UPDATE models SET max_input_tokens=250000 WHERE id=?', [model.id]);
    await requestVerification(paused, user, token, Number(model.id));
    const queued = await read();
    assert.equal((await loadCandidate(queued)).answer, longAnswer);
    assert.equal(queued.metadata.recovery.verifierBinding.modelId, Number(model.id));
    assert.equal(queued.chosen_model_id, run.chosen_model_id);
});

test('连续相同工具错误按证据进展停止，重载预算不清空失败记录', () => {
    const { TaskBudget } = require('../server/services/agent-budget');
    const task = new TaskBudget();
    const fail = budget => budget.recordOperationFailure('data.read', { page: 1 }, { code: 'INVALID', message: '页码无效' });
    fail(task);
    fail(task);
    const restored = new TaskBudget({}, { progress: task.snapshot().progress });
    assert.throws(() => fail(restored), { code: 'AGENT_NO_PROGRESS' });
    restored.recordProgress('data.read', { page: 2 }, { rows: [{ id: 3 }] });
    assert.doesNotThrow(() => fail(restored));
});

test('分级执行只在账号、场景与原开关同时允许时收窄当前路由', () => {
    const { routeChatExecution, verificationPolicy, operationLevel } = require('../server/services/agent-verification-policy');
    const env = { AGENT_VERIFICATION_RECOVERY_USERS: '17', AGENT_VERIFICATION_RECOVERY_SCENES: 'chat', AGENT_EXECUTION_ROUTING_MODE: 'active' };
    const options = { userId: 17, agentExecutionAllowed: true, autoExecutionEnabled: true };
    const direct = { action: 'direct_answer', routing: { source: 'semantic_intent', tools: 'none', knowledge: 'none' } };
    const read = { ...direct, routing: { ...direct.routing, tools: 'read_only', allowAutomaticRead: true } };
    const task = { action: 'agent_run', routing: { ...direct.routing, tools: 'task' }, objective: '整理样本并对照数据' };
    for (const [input, path] of [[direct,'direct'], [read,'single_read'], [task,'collaboration'], [{ ...task, objective: '导出 PDF 和 DOCX' },'delivery']]) {
        const routed = routeChatExecution(input, options, env);
        assert.equal(routed.executionPath, path);
        assert.equal(routed.action, input.action);
        assert.deepEqual(input.routing, routed.routing);
        assert.equal(input.executionPath, undefined);
        for (const extra of [{ userId: 18 }, { observeOnly: true }, { autoExecutionEnabled: false }, { agentExecutionAllowed: false },
            { regenerate: true }, { routeOverrides: { tools: ['mcp.1.lookup'] } }]) {
            assert.equal(routeChatExecution(input, { ...options, ...extra }, env).executionPath, undefined);
        }
        for (const flag of ['observe','invalid','']) {
            assert.equal(routeChatExecution(input, options, { ...env, AGENT_EXECUTION_ROUTING_MODE: flag }).executionPath, undefined);
        }
    }
    assert.equal(operationLevel({ name: 'artifact.render', source: 'builtin', risk_level: 4 }), 'L4');
    const scope = { taskContract: normalizeTaskContract({ acceptance: { requireJson: true } }, '导出 PDF 和 DOCX') };
    admitVerificationPolicy(scope, 'standard', { id: 17 }, '17', { scenes: 'automation', routing: 'active', scheduleId: 42 });
    assert.equal(scope.verificationPolicy.path, 'delivery');
    assert.deepEqual(scope.taskContract.acceptance.requiredFormats.sort(), ['docx','pdf']);
    assert.equal(scope.verificationPolicy.semantic, true);
    scope.taskContract.revision++;
    assert.equal(verificationPolicy(scope).routing, 'active');
    const fresh = { taskContract: normalizeTaskContract({}, '导出 PDF') };
    admitVerificationPolicy(fresh, 'standard', { id: 17 }, '', { scenes: 'automation', routing: 'active', scheduleId: 42 });
    assert.equal(fresh.verificationPolicy, undefined);
});

test('专业应用均须使用本次持久回执，语义判断无法覆盖执行缺口', () => {
    const { verificationPolicy, checkExecutionEvidence } = require('../server/services/agent-verification-policy');
    for (const [metadata, tool, format] of [
        [{ chatBridge: { application: 'mindmaps' } }, 'viz.mindmap','svg'],
        [{ chatBridge: { application: 'official-writing' } }, 'official_writing.create','docx'],
        [{ chatBridge: { application: 'pdf-tools' } }, 'chat_document.pdf']
    ]) {
        metadata.taskContract = normalizeTaskContract({}, '核对材料');
        metadata.verificationPolicy = verificationPolicy(metadata, undefined, true);
        if (format) assert.deepEqual(metadata.taskContract.acceptance.requiredFormats, [format]);
        const actual = { sourceRunId: 'own', evidenceId: 'checkpoint:one', tool, status: 'completed', output: { ok: true } };
        for (const override of [{ sourceRunId: 'other' }, { evidenceId: null }, { output: { executed: false } },
            { output: { exitCode: 1 } }, { output: { staged: true } }, { status: 'error' }, { tool: 'tools.describe' }, {}]) {
            const report = { outcomeStatus: 'verified', rules: [], hardFailures: [], semanticVerification: { passed: true } };
            checkExecutionEvidence(report, metadata, [{ ...actual, ...override }], 'own');
            assert.equal(report.outcomeStatus, Object.keys(override).length ? 'needs_input' : 'verified');
        }
    }
});

test('进程在外部写入认领后丢失，等待执行期限与租约到期后只开放人工核对', async t => {
    const { run, user, verify } = await verificationFixture(t);
    const tx = await createTaskTransaction({ run, user, taskContract: run.metadata.taskContract });
    const { transitionTaskTransaction, updateTaskEffect } = require('../server/services/agent-task-transactions');
    const { stageDeferredToolEffect, executeAndCommitTaskTransaction } = require('../server/services/agent-task-effect-executor');
    const { reconcileNotificationReceipts } = require('../server/services/agent-delivery-receipts');
    await transitionTaskTransaction(tx.id, user, 'executing');
    run.metadata.taskTransactionId = tx.id;
    await execute('UPDATE agent_runs SET metadata=? WHERE id=?', [JSON.stringify(run.metadata), run.id]);
    const effect = await stageDeferredToolEffect({ transactionId: tx.id, run, user, tool: { name: 'agent.http' },
        input: { method: 'POST', url: 'https://example.invalid/fixture' }, operationKey: run.id + ':write' });
    await verify(async () => ({ passed: true, missing: [], coveredDeliverables: [] }), {
        buildFinalState: () => ({ status: 'awaiting_commit', final_answer: '', error_message: '' })
    });
    await updateTaskEffect(effect.effect.id, user, 'executing', { requireRunAwaitingCommit: true });
    const recover = () => reconcileNotificationReceipts({ getRunUser: async id => id === run.id ? user : null,
        logger: { warn: item => assert.fail(item.code) } });
    await execute("UPDATE agent_task_effects SET updated_at=NOW()-INTERVAL '1 hour' WHERE id=?", [effect.effect.id]);
    await recover();
    assert.equal((await getTaskTransactionForUser(tx.id, user)).effects[0].status, 'executing');
    await execute("UPDATE agent_task_resource_leases SET lease_expires_at=NOW()-INTERVAL '1 minute' WHERE transaction_id=?", [tx.id]);
    await recover();
    await recover();
    const result = await getTaskTransactionForUser(tx.id, user);
    assert.equal(result.status, 'awaiting_commit');
    assert.equal(result.effects[0].status, 'failed');
    assert.equal(result.effects[0].errorInfo.outcomeUncertain, true);
    await assert.rejects(executeAndCommitTaskTransaction(tx.id, user, {}, { executeEffect: () => assert.fail('禁止重放') }),
        { code: 'AGENT_TASK_EFFECT_NOT_READY' });
});

test('停止时撤销未提交事务，保留未知操作的人工核对入口且不复活任务', async t => {
    const { run, user, read, verify } = await verificationFixture(t);
    const { transitionTaskTransaction } = require('../server/services/agent-task-transactions');
    const { reviewOperation } = require('../server/services/agent-verification-recovery');
    const tx = await createTaskTransaction({ run, user, taskContract: run.metadata.taskContract });
    await transitionTaskTransaction(tx.id, user, 'executing');
    run.metadata.taskTransactionId = tx.id;
    await execute('UPDATE agent_runs SET metadata=? WHERE id=?', [JSON.stringify(run.metadata), run.id]);
    const id = run.id + ':late';
    await assert.rejects(verify(async () => {
        await execute("INSERT INTO agent_run_checkpoints (checkpoint_id,run_id,checkpoint_type,status,state,operation_key,idempotent) VALUES (?,?,'tool','uncertain','{}',?,false)", [id, run.id, id]);
        await require('../server/services/agent-runtime').runs.cancelAgentRun(run.id, user);
        return { passed: true, missing: [], coveredDeliverables: [] };
    }), { code: 'AGENT_RUN_CANCELLED' });
    const cancelled = await read();
    assert.equal(cancelled.status, 'cancelled');
    assert.equal((await getTaskTransactionForUser(tx.id, user)).status, 'cancelled');
    assert.equal(recoveryView('cancelled', cancelled.metadata.recovery).checkpointId, id);
    assert.equal(await queryOne('SELECT run_id FROM agent_verification_candidates WHERE run_id=?', [run.id]), null);
    await reviewOperation(run.id, user, { checkpointId: id, conclusion: 'not_committed', evidence: '已按操作编号查阅原系统，未发生发送。' });
    assert.equal((await read()).status, 'cancelled');
    assert.equal((await read()).metadata.recovery.action, 'none');
});

test('未知版本隔离后原始快照不丢失，兼容版本重新核验不得跨越异常事务状态', async t => {
    const { run, user, verify, read } = await verificationFixture(t);
    const { transitionTaskTransaction } = require('../server/services/agent-task-transactions');
    const tx = await createTaskTransaction({ run, user, taskContract: run.metadata.taskContract });
    await transitionTaskTransaction(tx.id, user, 'executing');
    run.metadata.taskTransactionId = tx.id;
    await execute('UPDATE agent_runs SET metadata=? WHERE id=?', [JSON.stringify(run.metadata), run.id]);
    await verify(async () => '无效响应');
    const waiting = await read();
    await execute("UPDATE agent_task_transactions SET status='executing' WHERE id=?", [tx.id]);
    await assert.rejects(requestVerification(waiting, user, waiting.metadata.recovery.token), { code: 'AGENT_TASK_RESUME_EFFECT_REVIEW_REQUIRED' });
    assert.equal((await read()).status, 'needs_input');
    const next = { ...waiting.metadata, verificationPolicy: { version: 91 }, recovery: { version: 91, other: '保持原样' } };
    await execute("UPDATE agent_runs SET status='running', metadata=? WHERE id=?", [JSON.stringify(next), run.id]);
    assert.equal(await require('../server/services/agent-verification-recovery').suspendRecovery(await read(), 'unsupported_policy'), true);
    const held = await read();
    assert.equal(held.status, 'needs_input');
    assert.deepEqual(held.metadata, next);
    assert.equal(recoveryView(held.status, held.metadata.recovery).action, 'none');
    assert.ok(await queryOne('SELECT run_id FROM agent_verification_candidates WHERE run_id=?', [run.id]));
});

test('多步外部写入只提交已确认回执，处理中断后列表、详情和对话均提示核对', async t => {
    const { stageDeferredToolEffect, executeAndCommitTaskTransaction } = require('../server/services/agent-task-effect-executor');
    const { transitionTaskTransaction } = require('../server/services/agent-task-transactions');
    const { getRunDetailForUser, listRuns } = require('../server/services/agent-runs');
    for (const pending of [false, true]) {
        const { run, verify, user } = await verificationFixture(t);
        const tx = await createTaskTransaction({ run, user, taskContract: run.metadata.taskContract });
        await transitionTaskTransaction(tx.id, user, 'executing');
        run.metadata.taskTransactionId = tx.id;
        await execute('UPDATE agent_runs SET metadata=? WHERE id=?', [JSON.stringify(run.metadata), run.id]);
        for (const part of ['one','two']) {
            await stageDeferredToolEffect({ transactionId: tx.id, run, user, tool: { name: 'agent.http' },
                input: { method: 'POST', url: 'https://example.invalid/' + part }, operationKey: run.id + ':' + part });
        }
        await verify(async () => ({ passed: true, missing: [], coveredDeliverables: [] }), {
            buildFinalState: () => ({ status: 'awaiting_commit', final_answer: '核验完成', error_message: '' })
        });
        let calls = 0;
        const commit = () => executeAndCommitTaskTransaction(tx.id, user, {}, {
            executeEffect: async () => ({ ok: true, statusCode: ++calls === 1 && pending ? 202 : 201 })
        });
        if (pending) {
            await assert.rejects(commit(), { code: 'AGENT_RECEIPT_REVIEW_REQUIRED' });
            await assert.rejects(commit(), { code: 'AGENT_TASK_EFFECT_NOT_READY' });
            const detail = await getRunDetailForUser(run.id, user);
            const row = (await listRuns(user, { limit: 100 })).data.find(item => item.id === run.id);
            for (const view of [detail.run, row, (await getChatTaskFeed(run.id, user)).run]) {
                assert.equal(view.recovery.action, 'review_receipt');
                assert.equal(view.recovery.label, '待核对回执');
                assert.ok(!view.final_answer);
            }
            assert.equal(calls, 1);
        } else {
            const result = await commit();
            assert.equal(result.status, 'committed');
            assert.ok(result.effects.every(effect => effect.status === 'committed'));
            assert.equal((await commit()).status, 'committed');
            assert.equal(calls, 2);
        }
    }
});

test('取消后的迟到回执只推进核对清单，仍在执行的操作不能被人工覆盖', async t => {
    const { run, user, read } = await verificationFixture(t);
    const { completeAgentToolCheckpoint, failAgentToolCheckpoint } = require('../server/services/agent-checkpoints');
    const { reviewOperation } = require('../server/services/agent-verification-recovery');
    const ids = ['one', 'two', 'three'].map(part => run.id + ':' + part);
    for (const id of ids) {
        await execute("INSERT INTO agent_run_checkpoints (checkpoint_id,run_id,checkpoint_type,status,state,operation_key,idempotent) VALUES (?,?,'tool','pending','{}',?,false)", [id, run.id, id]);
    }
    await require('../server/services/agent-runtime').runs.cancelAgentRun(run.id, user);
    const review = { conclusion: 'committed', checkpointId: ids[0], evidence: '在回执系统核对过原操作的流水号。' };
    await execute("UPDATE agent_runs SET locked_by='owner', lock_expires_at=NOW()+INTERVAL '2 minutes' WHERE id=?", [run.id]);
    await assert.rejects(reviewOperation(run.id, user, review), { status: 409 });
    assert.equal(await completeAgentToolCheckpoint(ids[0], { ok: true }, { user }), true);
    assert.equal((await read()).metadata.recovery.checkpointId, ids[1]);
    assert.equal(await failAgentToolCheckpoint(ids[1], new Error('未执行')), true);
    assert.equal((await read()).metadata.recovery.checkpointId, ids[2]);
    assert.equal(await failAgentToolCheckpoint(ids[2], new Error('响应丢失'), { executionMayHaveOccurred: true }), true);
    assert.equal((await read()).metadata.recovery.checkpointId, ids[2]);
    await assert.rejects(reviewOperation(run.id, user, review), { status: 409 });
    assert.equal((await reviewOperation(run.id, user, { ...review, checkpointId: ids[2] })).hasMore, false);
    const current = await read();
    assert.equal(current.metadata.recovery.action, 'none');
    assert.equal(current.status, 'cancelled');
});
