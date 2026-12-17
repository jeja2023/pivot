'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { queryOne, query, execute, transaction } = require('../server/db/client');
const { getBeijingTimestamp } = require('../server/time');
const memory = require('../server/services/long-term-memory');
const { assertMemoryWriteGate } = require('../server/services/long-term-memory/memory-gate');
const { prepareChatMemoryLookup } = require('../server/services/long-term-memory/memory-retrieval-query');
const { updateMemoryPolicy } = require('../server/services/memory-governance');
const { handleChatMemoryRequest } = require('../server/services/chat-memory-actions');
const { applyMemoryIntent } = require('../server/services/agent-memory-intents');
const { deleteAgentPersonalData } = require('../server/services/agent-data');
const { resolveResponsePreferences } = require('../server/services/agent-response-preferences');
const { normalizeExtractorCandidates } = require('../server/services/long-term-memory/memory-extraction');
const { softDeleteMessageTurn } = require('../server/repositories/sessions');
const { startMemoryJobRunner } = require('../server/services/long-term-memory/memory-jobs');
const evaluations = require('../server/services/long-term-memory/memory-evaluation-runner');
const { summarizeMemoryEvaluation } = require('../server/services/long-term-memory/memory-evaluations');
const short = '我更喜欢回答简洁一些。';
const long = '我更喜欢回答详细一些。';

async function fixture() {
    const sessionId = randomUUID();
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'test','user','active') RETURNING id,username,role", [sessionId]);
    const uid = user.id;
    await execute("INSERT INTO sessions(id,user_id,title,created_at) VALUES (?,?,'回归',NOW())", [sessionId, uid]);
    const msg = async content => (await queryOne("INSERT INTO messages(session_id,user_id,role,content,created_at) VALUES (?,?,'user',?,NOW()) RETURNING id", [sessionId, uid, content])).id;
    const extract = (...messageIds) => memory.runMemoryExtraction({ user, userId: uid, sessionId, messageIds });
    const save = (content, extra = {}) => memory.upsertMemory(uid, { type: 'fact', content, ...extra }, { skipEmbedding: true });
    const list = async (status = 'active') => (await memory.listMemories(uid, { status })).memories;
    const search = (text = '四季成因', options = {}) => memory.retrieveLongTermMemories(uid, text, { sessionId, ...options });
    const job = (...messageIds) => memory.scheduleMemoryExtraction({ user, sessionId, messageIds, triggerWorker: false });
    const run = async metadata => {
        const id = randomUUID();
        await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata,created_at,updated_at) VALUES (?,?,?,'结算','按规则结算','completed',?::jsonb,NOW(),NOW())",
            [id, uid, sessionId, JSON.stringify(metadata)]);
        return id;
    };
    return { user, uid, sessionId, msg, extract, save, list, search, job, run };
}

test('个人擦除保留单调修订号，清掉任务记忆副本，重新开启也不接收迟到写入', async () => {
    const { uid, user, sessionId, msg, extract, run, list } = await fixture();
    const id = await msg(short);
    await extract(id);
    const runId = await run({ chatBridge: { memoryContext: short, sessionId, memoryUsageReasons: [{}] }, memoryUsage: {}, agentProfileContext: short });
    const original = (await assertMemoryWriteGate(uid)).gate.revision;
    await deleteAgentPersonalData(user);
    assert.equal(await memory.isLongTermMemoryEnabled(uid), false);
    assert.deepEqual((await queryOne('SELECT metadata FROM agent_runs WHERE id=?', [runId])).metadata, { chatBridge: { sessionId } });
    await memory.setLongTermMemoryEnabled(uid, true);
    const result = await memory.runMemoryExtraction({ userId: uid, sessionId, messageIds: [id], memoryRevision: original });
    assert.equal(result.reason, 'memory_revision_changed');
    assert.deepEqual(await list('all'), []);
});

test('级联删除完整撤回第 21 条及以后消息的来源与任务', async () => {
    const { uid, sessionId, msg, extract, search, job } = await fixture();
    const first = await msg('开头');
    for (let n = 1; n < 20; n++) await msg('历史 ' + n);
    const last = await msg(short);
    await extract(last);
    const task = await job(last);
    const removed = await transaction(trx => softDeleteMessageTurn(trx, { userId: uid, sessionId, messageId: first, cascadeAfter: true, now: getBeijingTimestamp() }));
    assert.equal(removed.changes, 21);
    assert.deepEqual(await search(), []);
    assert.equal((await queryOne('SELECT status FROM memory_extraction_jobs WHERE id=?', [task.jobId])).status, 'skipped');
});

test('运行学习写入可撤回的证据并兼容只有会话引用的历史记录', async () => {
    const { uid, sessionId, save, run, list, search } = await fixture();
    const sourceRunId = await run({ projectId: 'alpha' });
    const scope = { origin: 'learning', scope: 'project', scopeReference: 'alpha', projectId: 'alpha', sourceSessionId: sessionId };
    const a = await save('结算时需要核对每笔含税金额。', { ...scope, sourceRunId });
    const b = await save('结算时需保留两位小数。', scope);
    const ref = 'agent_run:' + sourceRunId;
    assert.equal((await memory.getMemorySource(uid, a.id)).evidence[0].sourceRef, ref);
    const { runs } = require('../server/services/agent-runtime');
    await runs.softDeleteAgentRun(sourceRunId, { id: uid, role: 'user' });
    assert.deepEqual((await list()).map(row => row.id), [b.id]);
    await memory.revokeMemoriesForSourceSession(uid, sessionId);
    assert.deepEqual(await search('结算', { sessionId: 'elsewhere', projectId: 'alpha' }), []);
});

test('用户遗忘检查全部指纹并先于暂存，禁用条目不会因同一消息重放而重建', async () => {
    const { uid, msg, extract, list, save } = await fixture();
    const source = await msg(short);
    await extract(source);
    const id = (await list())[0].id;
    await memory.updateMemoryStatus(uid, id, 'disabled');
    assert.equal((await extract(source)).skippedCount, 1);
    await memory.softDeleteMemory(uid, id);
    await execute("INSERT INTO memory_suppressions(user_id,fingerprint) SELECT ?,md5(n::text) FROM generate_series(1,500) n", [uid]);
    assert.equal((await save(short, { type: 'preference' })).reason, 'suppressed_by_user');
    await updateMemoryPolicy(uid, { requireConfirmation: true });
    assert.equal((await extract(source)).staged, 0);
    assert.deepEqual(await list('pending'), []);
});

test('真实抽取的消息证据可复核，启停操作保留待复核约束及用户禁用意愿', async t => {
    const original = process.env.PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET;
    process.env.PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET = randomUUID();
    t.after(() => { if (original) process.env.PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET = original; else delete process.env.PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET; });
    const { uid, msg, extract, list, search } = await fixture();
    const a = await msg(short), b = await msg(short);
    await extract(a);
    await extract(b);
    const id = (await list())[0].id;
    await memory.revokeMemoriesForSourceMessages(uid, [a]);
    const evidence = (await memory.getMemorySource(uid, id)).evidence[0];
    assert.equal(evidence.sourceKind, 'message');
    await memory.updateMemoryStatuses(uid, [id], 'disabled');
    assert.deepEqual((await memory.updateMemoryStatuses(uid, [id], 'active')).reviewRequiredIds, [id]);
    assert.deepEqual(await search(), []);
    const reviewed = await memory.approveMemorySourceReview(uid, id, evidence);
    assert.equal(reviewed.activated, false);
    assert.equal((await list('disabled')).length, 1);
    await memory.updateMemoryStatus(uid, id, 'active');
    assert.equal((await search()).length, 1);
    const ref = { sourceKind: 'workspace', sourceRef: 'workspace:device:primary', sourceContent: 'one' };
    await memory.attachMemorySourceEvidence(uid, id, ref);
    await memory.updateMemoryStatus(uid, id, 'disabled');
    await memory.markMemoriesForSourceReview(uid, ref);
    await memory.attachMemorySourceEvidence(uid, id, { ...ref, sourceContent: 'two' });
    await assert.rejects(memory.updateMemoryStatus(uid, id, 'active'), { code: 'MEMORY_SOURCE_REVIEW_REQUIRED' });
    assert.ok((await memory.getMemorySource(uid, id)).evidence.some(row => row.reviewRequiredAt));
});

test('待确认记录复核后仍需确认，关闭状态不能被审批入口改变', async t => {
    const original = process.env.PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET;
    process.env.PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET = randomUUID();
    t.after(() => { if (original) process.env.PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET = original; else delete process.env.PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET; });
    const { uid, msg, extract, list, search } = await fixture();
    await updateMemoryPolicy(uid, { requireConfirmation: true });
    const source = await msg(short);
    await extract(source);
    const [pending] = await list('pending');
    const ref = { sourceKind: 'message', sourceRef: 'message:' + source };
    await memory.markMemoriesForSourceReview(uid, ref);
    const reviewed = await memory.approveMemorySourceReview(uid, pending.id, ref);
    assert.equal(reviewed.activated, false);
    assert.equal((await list('pending')).length, 1);
    assert.deepEqual(await search(), []);
    await memory.setLongTermMemoryEnabled(uid, false);
    await assert.rejects(memory.updateMemoryStatus(uid, pending.id, 'active'), { code: 'MEMORY_DISABLED' });
});

test('自动确认策略保留新值，在确认时原子停用原事实', async () => {
    const { uid, msg, extract, list, search } = await fixture();
    await extract(await msg(short));
    await updateMemoryPolicy(uid, { requireConfirmation: true });
    const id = await msg(long);
    assert.equal((await extract(id)).staged, 1);
    assert.equal((await extract(id)).staged, 0);
    const [pending] = await list('pending');
    assert.match(pending.content, /详细/);
    assert.match((await search())[0].content, /简洁/);
    await memory.updateMemoryStatus(uid, pending.id, 'active');
    assert.deepEqual((await list()).map(row => row.id), [pending.id]);
    assert.match((await search())[0].content, /详细/);
});

test('已选目标消失后不允许把遗忘转移到剩余候选', async () => {
    const { uid, user, msg, extract, list } = await fixture();
    await extract(await msg(short), await msg('我更喜欢回答先给结论。'));
    const [a,b] = await list();
    await memory.softDeleteMemory(uid, a.id);
    await assert.rejects(applyMemoryIntent(user, { text: '忘记我更喜欢回答', memoryId: a.id }), { code: 'MEMORY_INTENT_TARGET_CHANGED' });
    assert.equal((await list())[0].id, b.id);
});

test('语义属性保留中文与数值符号，未来替代在到期前不改变当期记录', async () => {
    const { save, list, search, uid } = await fixture();
    const value = { origin: 'explicit', factKey: '冷库:温度' };
    await save('冷库的恒温目标值为-18度。', value);
    const positive = await save('冷库的恒温目标值为18度。', value);
    assert.ok(positive.inserted);
    await save('另一库的恒温目标值为12度。', { ...value, factKey: '另一库:温度' });
    assert.equal((await list()).length, 2);
    const next = await save('冷库的恒温目标值为16度。', { ...value, validFrom: '2099-01-01' });
    assert.deepEqual((await search('冷库')).filter(row => row.factKey === value.factKey).map(row => row.id), [positive.id]);
    await memory.softDeleteMemory(uid, next.id);
    assert.equal((await queryOne('SELECT superseded_at FROM memories WHERE id=?', [positive.id])).superseded_at, null);
});

test('并发更正不会留下两个可召回的活跃版本，旧查询不返回已删除的内容', async () => {
    const { save, list, search, uid, sessionId } = await fixture();
    const a = await save('部门工程报表每月十五日交付。', { factKey: 'department:date' });
    const updates = await Promise.allSettled(['十七','十八'].map(day => memory.updateMemory(uid, a.id, { content: '部门工程报表每月' + day + '日交付。' }, { skipEmbedding: true, requireActive: true })));
    assert.equal(updates.filter(row => row.status === 'fulfilled').length, 1);
    const [active] = await list();
    assert.equal((await search('工程报表')).length, 1);
    const lookup = prepareChatMemoryLookup(uid, '工程报表', { sessionId });
    await new Promise(resolve => setTimeout(resolve, 50));
    await memory.softDeleteMemory(uid, active.id);
    assert.deepEqual(await lookup(), []);
});

test('取消与调整未生效版本时保留当前事实，提前生效后只使用新值', async () => {
    const { save, uid, search } = await fixture();
    const value = { origin: 'explicit', factKey: 'meeting:weekday' };
    const a = await save('星河例会定在每周一。', value);
    await save('星河例会定在每周三。', { ...value, validFrom: '2097-01-01' });
    const b = await save('星河例会定在每周五。', { ...value, validFrom: '2098-01-01' });
    assert.deepEqual((await search('星河例会')).map(item => item.id), [a.id]);
    await memory.updateMemory(uid, b.id, { validFrom: '2020-01-01' });
    assert.deepEqual((await search('星河例会')).map(item => item.id), [b.id]);
});

test('历史数据迁移重新标注消息证据，撤回旧删除记录，保留有效证据供复核', async () => {
    const { uid, msg, extract, list } = await fixture();
    const a = await msg(short), b = await msg(short);
    await extract(a);
    await extract(b);
    const id = (await list())[0].id;
    await execute("UPDATE memory_source_evidence SET source_kind='automatic' WHERE memory_id=?", [id]);
    await execute("UPDATE messages SET deleted_at=NOW() WHERE id=?", [a]);
    const [migration] = require('../server/db/migrations/long-term-memory-consistency');
    await transaction(async trx => {
        await migration.upPg(trx);
        await migration.upPg(trx);
    });
    const source = await memory.getMemorySource(uid, id);
    assert.equal(source.memory.status, 'review_required');
    assert.equal(source.evidence.length, 1);
    assert.equal(source.evidence[0].sourceKind, 'message');
    assert.equal(source.evidence[0].messageId, b);
    assert.ok(source.evidence[0].reviewRequiredAt);
});

test('实际合并刷新词法列，跨范围不出合并建议', async () => {
    const { uid, save, search } = await fixture();
    for (const projectId of ['a','b']) await save('工程培训课件采用白色模板。', { scope: 'project', projectId, scopeReference: projectId });
    assert.deepEqual(await memory.getMemoryMergeSuggestions(uid), []);
    const a = await save('销售报表的审批使用蓝色模板。');
    const b = await save('研发资料统一存入故乡银河仓库。');
    await memory.mergeMemories(uid, a.id, b.id, { skipEmbedding: true });
    assert.equal((await search('故乡银河仓库'))[0].id, a.id);
});

test('规则保留完整限制句，不抽取疑问、引语、临时要求与矛盾模型摘录', async () => {
    const { msg, extract, search, sessionId } = await fixture();
    await extract(await msg('我更喜欢用中文回答。仅限当前会话。'));
    assert.deepEqual(await search('地球为什么会有四季', { sessionId: 'other' }), []);
    assert.equal((await search()).length, 1);
    for (const content of ['我更喜欢回答用英文吗？','请翻译这句话：“我更喜欢回答使用英文。”']) {
        assert.deepEqual(memory.extractMemoryCandidatesFromMessages([{ id: 1, role: 'user', content }], { sessionId }), []);
    }
    for (const [content, evidenceSnippet] of [['这次回答请详细一些。','回答请详细一些'],['我偏好中文回答。','我偏好中文回答。']]) {
        const result = normalizeExtractorCandidates([{ type: 'preference', content: '用户偏好使用英文详细回答。', evidenceSnippet, sourceMessageIds: [1] }],
            { sessionId, sourceMessages: [{ id: 1, role: 'user', content }] });
        assert.deepEqual(result, []);
    }
});

test('不含关键词的问题优先选本会话偏好，否定不会变成肯定指令', async () => {
    const { save, sessionId, search } = await fixture();
    await save(short, { type: 'preference' });
    const local = await save(long, { type: 'preference', scope: 'session', scopeReference: sessionId });
    assert.deepEqual((await search(undefined, { limit: 1 })).map(row => row.id), [local.id]);
    const preferences = resolveResponsePreferences({ communicationStyle: { language: 'en' } }, [{ type: 'preference', scope: 'user', content: '以后回答不要使用英文。' }]);
    assert.notEqual(preferences.profile.communicationStyle.language, 'en');
});

test('关闭自动采集后显式记住仍由总开关控制', async () => {
    const { uid, sessionId, user, msg, search } = await fixture();
    await updateMemoryPolicy(uid, { autoCapture: false, blockedCategories: ['preference'] });
    const prompt = '记住我更喜欢回答先给结论。';
    const input = { user, sessionId, prompt, userMessageId: await msg(prompt) };
    assert.equal((await handleChatMemoryRequest(input)).stored, true);
    assert.equal((await search()).length, 1);
    await memory.setLongTermMemoryEnabled(uid, false);
    assert.equal((await handleChatMemoryRequest(input)).stored, false);
});

test('部分跳过按成功入账，过期领取者不能落库或覆盖新任务结果', async () => {
    const { uid, job, msg, extract, list } = await fixture();
    const a = await msg(short);
    await extract(await msg(long));
    const b = await msg('我更喜欢回答先给结论。');
    const first = await job(a,b);
    const result = await memory.processMemoryExtractionJobs({ userId: uid, runMemoryExtraction: o => memory.runMemoryExtraction({ ...o, modelCfg: null }) });
    assert.equal(result.succeeded, 1);
    const row = await queryOne('SELECT status,result FROM memory_extraction_jobs WHERE id=?', [first.jobId]);
    assert.equal(row.status, 'succeeded');
    assert.equal(row.result.skippedCount, 1);
    const late = await job(await msg('我更喜欢回答使用英文。'));
    const stale = await memory.processMemoryExtractionJobs({ userId: uid, runMemoryExtraction: async options => {
        await execute("UPDATE memory_extraction_jobs SET lease_token='next' WHERE id=?", [late.jobId]);
        return memory.runMemoryExtraction({ ...options, modelCfg: null });
    } });
    assert.equal(stale.leaseLost, 1);
    assert.equal((await list()).length, 2);
    assert.equal((await queryOne('SELECT lease_token FROM memory_extraction_jobs WHERE id=?', [late.jobId])).lease_token, 'next');
});

test('无新对话时周期领取到期重试', async () => {
    const { uid, job, msg } = await fixture();
    const task = await job(await msg(short));
    await memory.processMemoryExtractionJobs({ userId: uid, runMemoryExtraction: async () => ({ modelFallbackReason: 'timeout' }) });
    await execute("UPDATE memory_extraction_jobs SET next_run_at=NOW()-INTERVAL '1 minute' WHERE id=?", [task.jobId]);
    const runner = startMemoryJobRunner();
    try {
        await runner.tick();
        const row = await queryOne('SELECT status,attempts FROM memory_extraction_jobs WHERE id=?', [task.jobId]);
        assert.equal(row.status, 'succeeded');
        assert.equal(Number(row.attempts), 2);
    } finally { await runner.stop(); }
});

test('负例与禁止项经建例、部分编辑和执行后保持语义，错误单列', async () => {
    const { user, sessionId } = await fixture();
    const a = await evaluations.createMemoryEvaluationCase(user, { name: '无召回', query: '山川', scope: { sessionId }, expectsNoMemory: true, forbiddenMemoryIds: [12] });
    const b = await evaluations.createMemoryEvaluationCase(user, { name: '只禁止', query: '河流', forbiddenMemoryIds: [12] });
    const updated = await evaluations.updateMemoryEvaluationCase(user, a.id, { name: '改名' });
    assert.equal(updated.expectsNoMemory, true);
    assert.equal(updated.scope.sessionId, sessionId);
    assert.deepEqual(updated.forbiddenMemoryIds, [12]);
    const result = await evaluations.runMemoryEvaluation(user, { caseIds: [a.id,b.id] });
    assert.equal(result.run.summary.passed, 2);
    assert.equal(result.run.summary.noMemoryAccuracy, 1);
    const summary = summarizeMemoryEvaluation([...result.results, { error: '测试', passed: false }]);
    assert.equal(summary.errors, 1);
    assert.equal(summary.evaluated, 2);
    assert.equal(summary.passRate, 1);
});

test('真实流式请求在取消前不记注入，送出前复查当前有效性', async t => {
    const { uid, user, save, run, sessionId } = await fixture();
    const a = await save(short, { type: 'preference' });
    const id = await run({});
    const ctx = await require('../server/services/agent-runtime/run-memory').resolveRunLongTermMemory({
        run: { id, session_id: sessionId, goal: '四季成因', metadata: {} }, user, modelCfg: {}
    });
    const bodies = [];
    const server = require('node:http').createServer(async (req, res) => {
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) body += chunk;
        bodies.push(body);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"完成"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { callModelStreamingWithTools } = require('../server/services/agent-model');
    const send = signal => callModelStreamingWithTools({ id: 3, model_name: 'memory-stream', url: 'http://127.0.0.1:' + server.address().port },
        [{ role: 'user', content: ctx.longTermMemoryContext }, { role: 'user', content: '四季成因' }], [],
        { signal, refreshMemoryMessages: ctx.refreshMemoryMessages, onProviderMessages: ctx.recordPlannerMemoryUsage });
    const events = () => query('SELECT event_type FROM memory_usage_events WHERE user_id=? AND memory_id=?', [uid,a.id]);
    await assert.rejects(send(AbortSignal.abort()));
    assert.deepEqual(await events(), []);
    await send(AbortSignal.timeout(5000));
    assert.match(bodies[0], /简洁/);
    assert.deepEqual(await events(), [{ event_type: 'injected' }]);
    await memory.softDeleteMemory(uid, a.id);
    await send(AbortSignal.timeout(5000));
    assert.doesNotMatch(bodies[1], /简洁|PIVOT_LONG_TERM_MEMORY/);
});

test('规划器按最终保留正文记录使用，裁剪后回退可以重新记为实际注入', async () => {
    const { uid, user, save, run, sessionId } = await fixture();
    const a = await save(short, { type: 'preference' });
    const id = await run({});
    const ctx = await require('../server/services/agent-runtime/run-memory').resolveRunLongTermMemory({
        run: { id, session_id: sessionId, goal: '四季成因', metadata: {} }, user, modelCfg: {}
    });
    const events = () => query('SELECT event_type FROM memory_usage_events WHERE user_id=? AND memory_id=? ORDER BY id', [uid, a.id]);
    assert.deepEqual(await events(), []);
    await ctx.recordPlannerMemoryUsage([{ role: 'user', content: 'PIVOT_LONG_TERM_MEMORY_BEGIN' }]);
    await ctx.recordPlannerMemoryUsage([{ role: 'user', content: ctx.longTermMemoryContext }]);
    await ctx.recordPlannerMemoryUsage([{ role: 'user', content: ctx.longTermMemoryContext }]);
    assert.deepEqual((await events()).map(row => row.event_type), ['trimmed', 'injected']);
    await memory.softDeleteMemory(uid, a.id);
    const actual = await ctx.refreshMemoryMessages([{ role: 'user', content: ctx.longTermMemoryContext }, { role: 'user', content: '本轮问题' }]);
    assert.deepEqual(actual, [{ role: 'user', content: '本轮问题' }]);
});
