'use strict';

const express = require('express');
const { setTimeout: delay } = require('node:timers/promises');
const { assert, test } = require('./security-helpers');
const { query, queryOne, execute } = require('../server/db/client');
const { createChatFixture, startFakeUpstream, startChatRouteServer, postChat, writeSseChunks } = require('./security-chat/chat-route-harness');
const { estimateMessagesTokens, getModelContextBudget } = require('../server/services/context-budget');
const { registerChatSessionContextRoutes } = require('../server/routes/chat-session-context');
const { compactBeforeSend, previewCompaction, startCompaction, getCompactionJob, sessionCompaction } = require('../server/services/chat-context-compaction');
const { acquireModelCapacity } = require('../server/services/model-runtime');
const { persistAssistantTurn } = require('../server/services/chat-persistence');
const { getAccessibleModelAsync } = require('../server/services/models');
const { getContext } = require('../server/llm');

async function addMessage(fixture, role, content, summary = 0) {
    return queryOne(`INSERT INTO messages (session_id,user_id,role,content,is_summary,created_at)
        VALUES (?,?,?,?,?,NOW()) RETURNING id`, [fixture.sessionId, fixture.userId, role, content, summary]);
}

function activeMessages(fixture) {
    return query(`SELECT id,role,content,is_summary FROM messages WHERE session_id = ? AND user_id = ?
        AND deleted_at IS NULL AND COALESCE(context_archived,0) = 0 ORDER BY id`, [fixture.sessionId, fixture.userId]);
}

async function fixtureWithHistory(title, handler, modelColumns = {}) {
    const upstream = await startFakeUpstream({ handler(request, response) {
        let raw = '';
        request.on('data', chunk => { raw += chunk; });
        request.on('end', () => { void handler(JSON.parse(raw), response); });
    } });
    const fixture = createChatFixture({ prefix: title, upstreamUrl: upstream.url, modelColumns });
    const model = await getAccessibleModelAsync(fixture.modelId, fixture.user);
    return { ...fixture, model, close: async () => { await upstream.close(); fixture.cleanup(); } };
}

function answer(response, text = '早期已确认金额 120 元，需要继续核对合同。', finishReason = 'stop', extra = {}) {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: finishReason }], ...extra }));
}

async function startContextApi(actor) {
    const app = express();
    const router = express.Router();
    app.use(express.json());
    registerChatSessionContextRoutes(router, (req, _res, next) => { req.user = actor.value; next(); }, () => {});
    app.use(router);
    const server = await new Promise(resolve => {
        const socket = app.listen(0, '127.0.0.1', () => resolve(socket));
    });
    return { url: `http://127.0.0.1:${server.address().port}`, close() { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

test('预览完整轮次，按模型预算分批，合并旧摘要，历史重答恢复原文', async () => {
    const calls = [];
    const fixture = await fixtureWithHistory('compact_complete_turns', (body, response) => {
        calls.push(body);
        answer(response);
    }, { context_window_tokens: 5200, max_input_tokens: 3500, max_tokens: 350 });
    const actor = { value: fixture.user };
    const api = await startContextApi(actor);
    try {
        const first = await addMessage(fixture, 'user', `首轮原始关键证据 ${'重要数字'.repeat(350)}`);
        const firstReply = await addMessage(fixture, 'assistant', `首轮结论 ${'合同事实'.repeat(410)}`);
        await addMessage(fixture, 'assistant', '同一问题有第二条回复，归档范围必须包括它。');
        for (let index = 0; index < 3; index += 1) {
            await addMessage(fixture, 'user', `近期问题 ${index}`);
            await addMessage(fixture, 'assistant', `近期回答 ${index}`);
        }
        await addMessage(fixture, 'system', '【短期会话记忆摘要】：老决策A。', 1);
        await addMessage(fixture, 'system', '【短期会话记忆摘要】：老待办B。', 1);
        const endpoint = `${api.url}/sessions/${fixture.sessionId}`;
        const { contextMeta } = await (await fetch(`${endpoint}/context?modelId=${fixture.modelId}`)).json();
        assert.equal(contextMeta.effectiveThreshold, 3500);
        assert.equal(contextMeta.totalTokens, contextMeta.activeTokens + contextMeta.summaryTokens);
        const { preview } = await (await fetch(`${endpoint}/compact?modelId=${fixture.modelId}`)).json();
        assert.deepEqual([preview.turnCount, preview.messageCount, preview.retainedTurns, preview.mergedSummaries], [1, 3, 3, 2]);
        assert.equal(calls.length, 0);
        const response = await fetch(`${endpoint}/compact`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ modelId: fixture.modelId, selectionId: preview.selectionId, async: true }) });
        assert.equal(response.status, 202);
        const { job } = await response.json();
        const same = startCompaction(fixture.sessionId, fixture.userId, fixture.model, { force: true, user: fixture.user });
        assert.equal(same.job.id, job.id);
        const completed = await same.job.promise;
        assert.equal(completed.compressed, true, JSON.stringify(completed));
        const finished = await (await fetch(`${endpoint}/compact?jobId=${job.id}`)).json();
        assert.equal(finished.job.status, 'completed');
        assert.ok(finished.job.result.releasedTokens > 0);
        actor.value = { id: Number(fixture.userId) + 99999, role: 'admin' };
        assert.equal((await fetch(`${endpoint}/compact?jobId=${job.id}`)).status, 404);
        assert.ok(calls.length > 1);
        assert.ok(calls.every(call => estimateMessagesTokens(call.messages) <= getModelContextBudget(fixture.model, { maxOutputTokens: call.max_tokens }).inputBudget));
        assert.ok(JSON.stringify(calls).includes('老决策A') && JSON.stringify(calls).includes('老待办B'));
        const active = await activeMessages(fixture);
        assert.equal(active.filter(row => Number(row.is_summary)).length, 1);
        assert.equal(active.filter(row => !Number(row.is_summary)).length, 6);
        const originalWindow = await getContext(fixture.sessionId, fixture.userId, {}, { maxMessageId: firstReply.id, user: fixture.user });
        assert.ok(originalWindow.some(message => message.content.includes('首轮原始关键证据')));
        assert.equal(originalWindow.some(message => message.is_summary), false);
        assert.ok(first.id);
    } finally { await api.close(); await fixture.close(); }
});

test('空摘要、归档写入失败和压缩期间改动均保留原记录', { timeout: 15000 }, async () => {
    let mode = 'empty';
    let onStarted;
    let respond;
    const fixture = await fixtureWithHistory('compact_atomicity', (_body, response) => {
        if (mode === 'pause') { respond = () => { respond = null; answer(response); }; onStarted(); }
        else answer(response, mode === 'empty' ? '<think>未生成正文</think>' : undefined);
    });
    try {
        const prefix = await addMessage(fixture, 'user', '原始提问与数据。'.repeat(15));
        await addMessage(fixture, 'assistant', '原始回答和依据。'.repeat(15));
        await addMessage(fixture, 'user', '后续问题');
        await addMessage(fixture, 'assistant', '后续回答');
        const before = await activeMessages(fixture);
        const start = options => startCompaction(fixture.sessionId, fixture.userId, fixture.model, { force: true, user: fixture.user, ...options }).job.promise;
        assert.equal((await start()).code, 'COMPACTION_SUMMARY_INVALID');
        assert.deepEqual(await activeMessages(fixture), before);

        mode = 'normal';
        await execute(`CREATE FUNCTION test_reject_compaction_update() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.context_archived = 1 THEN RAISE EXCEPTION '测试归档写入失败'; END IF; RETURN NEW; END $$`);
        await execute('CREATE TRIGGER test_reject_compaction_update BEFORE UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION test_reject_compaction_update()');
        try {
            assert.equal((await start()).code, 'COMPACTION_FAILED');
            assert.deepEqual(await activeMessages(fixture), before);
        } finally {
            await execute('DROP TRIGGER test_reject_compaction_update ON messages');
            await execute('DROP FUNCTION test_reject_compaction_update()');
        }

        const { preview } = await previewCompaction(fixture.sessionId, fixture.userId, fixture.model);
        mode = 'pause';
        const began = new Promise(resolve => { onStarted = resolve; });
        const pending = start({ selectionId: preview.selectionId });
        await began;
        await execute('UPDATE messages SET content = ? WHERE id = ?', ['用户修改了早期消息', prefix.id]);
        respond();
        assert.equal((await pending).code, 'COMPACTION_PLAN_CHANGED');
        assert.equal((await activeMessages(fixture)).length, before.length);
        assert.equal((await start({ selectionId: preview.selectionId })).code, 'COMPACTION_PLAN_CHANGED');
    } finally { respond?.(); await fixture.close(); }
});

test('普通发送按本轮截点自动压缩，晚写入的摘要不得混入后续提问', async () => {
    const fixture = await fixtureWithHistory('compact_boundary', (_body, response) => answer(response),
        { context_window_tokens: 5200, max_input_tokens: 3500, max_tokens: 350 });
    try {
        await addMessage(fixture, 'user', '早期问题' + '重要数字'.repeat(280));
        await addMessage(fixture, 'assistant', '早期答复' + '合同事实'.repeat(220));
        const current = await addMessage(fixture, 'user', '当前问题');
        const options = { user: fixture.user, maxMessageId: current.id, restoreArchivedHistory: false };
        const read = () => getContext(fixture.sessionId, fixture.userId, fixture.model, options);
        const history = await read();
        assert.ok(history.some(row => row.is_summary && row.content.includes('120 元')));
        assert.equal(history.at(-1).content, '当前问题');
        const future = await addMessage(fixture, 'user', '未来问题');
        await execute('UPDATE messages SET route_metadata = ? WHERE session_id = ? AND is_summary = 1',
            [JSON.stringify({ contextCompaction: { sources: { [future.id]: '后续轮次' } } }), fixture.sessionId]);
        const bounded = await read();
        assert.equal(bounded.at(-1).content, '当前问题');
        assert.ok(!bounded.some(row => row.is_summary || row.content.includes('未来问题')));
    } finally { await fixture.close(); }
});

test('换版或删除已压缩的回答后，下一次模型上下文不会沿用旧结论', async () => {
    const repository = require('../server/repositories/chat-context-compaction');
    const versions = require('../server/repositories/chat-reply-versions');
    const ledger = require('../server/repositories/chat-conversation-turns');
    const sessions = require('../server/repositories/sessions');
    const fixture = createChatFixture({ prefix: 'summary_revision' });
    const { sessionId, userId, modelId, user } = fixture;
    const prompt = await addMessage(fixture, 'user', '首轮问题');
    const reply = await addMessage(fixture, 'assistant', '过期答案');
    await addMessage(fixture, 'user', '接着说');
    const compact = async () => {
        const rows = await repository.listCompactionMessages(sessionId, userId);
        const saved = await repository.saveCompaction({ sessionId, userId, modelId, originals: rows.slice(0, 2),
            summaries: [], summary: { content: '摘要中的旧结论', tokens: 8 }, signal: new AbortController().signal });
        assert.equal(saved, true);
        const active = await activeMessages(fixture);
        assert.ok(active.some(row => row.content === '摘要中的旧结论'));
    };
    try {
        await compact();
        const identity = { sessionId, userId, messageId: reply.id };
        const target = await versions.getReplyTarget(identity);
        const turn = await ledger.claimTurn({ sessionId, userId, modelId, requestKey: 'compacted-reply',
            inputHash: 'b'.repeat(64), existingUserMessageId: prompt.id });
        await versions.replaceReply({ ...identity, turn, target, content: '替换后的新结论', modelId, tokenCount: 9,
            contextTokenCount: 9, createdAt: new Date(), routeMetadata: '{}' });
        const current = () => getContext(sessionId, userId, {}, { user });
        assert.deepEqual((await current()).map(row => row.content), ['首轮问题', '替换后的新结论', '接着说']);
        await compact();
        await require('../server/db/client').transaction(trx => sessions.softDeleteMessageTurn(trx,
            { messageId: reply.id, userId, now: new Date() }));
        assert.deepEqual((await current()).map(row => row.content), ['首轮问题', '接着说']);
    } finally { fixture.cleanup(); }
});

test('自动压缩只短等，后台完成后同一会话只归档一次', async () => {
    let respond;
    let calls = 0;
    const fixture = await fixtureWithHistory('compact_send_wait', (_body, response) => {
        if (++calls === 1) respond = () => answer(response);
        else answer(response);
    },
        { context_window_tokens: 5200, max_input_tokens: 4800, max_tokens: 350 });
    try {
        await addMessage(fixture, 'user', `详细问题${'数字金额'.repeat(420)}`);
        await addMessage(fixture, 'assistant', `详细答案${'合同材料'.repeat(360)}`);
        await addMessage(fixture, 'user', `最新提问${'继续核对'.repeat(250)}`);
        await addMessage(fixture, 'assistant', '当前答案');
        const waiting = compactBeforeSend(fixture.sessionId, fixture.userId, fixture.model, { user: fixture.user });
        const manual = startCompaction(fixture.sessionId, fixture.userId, fixture.model, { force: true, user: fixture.user });
        assert.equal(manual.started, false);
        assert.equal(await waiting, undefined);
        // 第一批仍在上游，旧原文仍然活跃。
        assert.equal((await activeMessages(fixture)).length, 4);
        assert.equal(typeof respond, 'function');
        respond();
        assert.equal((await manual.job.promise).compressed, true);
        assert.equal((await activeMessages(fixture)).filter(row => Number(row.is_summary)).length, 1);
    } finally { await fixture.close(); }
});

const smallModel = { context_window_tokens: 6400, max_input_tokens: 4000, max_tokens: 360, max_concurrent: 1 };

async function seedEarlyTurn(fixture) {
    await addMessage(fixture, 'user', '甲'.repeat(500));
    await addMessage(fixture, 'assistant', '乙'.repeat(400));
}

async function waitForJob(fixture, id) {
    for (let i = 0; i < 150; i++) {
        const job = getCompactionJob(fixture.sessionId, fixture.userId, id);
        if (job && job.status !== 'running') return job;
        await delay(20);
    }
    assert.fail('压缩任务未结束');
}

test('手动压缩逐批拒绝异常结束、过滤、截断及错误正文，不覆盖已存在的摘要', async () => {
    let reason, extra;
    const fixture = await fixtureWithHistory('compact_invalid', (_body, response) => answer(response, '部分回复。', reason, extra), smallModel);
    const { sessionId, userId, user, model } = fixture;
    try {
        await seedEarlyTurn(fixture);
        await addMessage(fixture, 'user', '近期消息');
        await addMessage(fixture, 'system', '【短期会话记忆摘要】：此前确认总额为120元。', 1);
        const before = await activeMessages(fixture);
        const { preview } = await previewCompaction(sessionId, userId, model);
        for ([reason, extra] of [['content_filter'], ['safety'], ['error'], ['length'], ['max_tokens'], ['tool_calls'],
            ['stop', { status: 'incomplete' }], ['stop', { error: { message: '模型返回错误' } }]]) {
            const { job } = startCompaction(sessionId, userId, model, { user, force: true, selectionId: preview.selectionId });
            assert.equal((await job.promise).code, 'COMPACTION_SUMMARY_INVALID', reason);
            assert.deepEqual(await activeMessages(fixture), before);
        }
        reason = 'end_turn';
        extra = {};
        assert.ok((await startCompaction(sessionId, userId, model, { user, force: true }).job.promise).compressed);
    } finally { await fixture.close(); }
});

test('回复落库达到九成时自动压缩，运行和完成通知按会话返回，异常结束保留原文', async t => {
    const publish = t.mock.method(require('../server/services/realtime-events'), 'publishUserEvent');
    for (const [total, reason] of [[3598, 'stop'], [3600, 'stop'], [3602, 'error']]) {
        let calls = 0;
        const fixture = await fixtureWithHistory('compact_early', (_body, response) => {
            calls++;
            answer(response, reason === 'stop' ? '确认合同金额为120元。' : '未能正常生成。', reason);
        }, smallModel);
        const { sessionId, userId, model, user } = fixture;
        try {
            await seedEarlyTurn(fixture);
            const latest = await addMessage(fixture, 'user', '丙'.repeat(400));
            await persistAssistantTurn({ sessionId, userId, user, userMessageId: latest.id, modelCfg: model,
                assistantContent: '丁'.repeat((total - 2600) / 2), skipTitleGeneration: true,
                skipMemoryExtraction: true, scheduleContextCompaction: true });
            const { job, started } = startCompaction(sessionId, userId, model, { user, early: true });
            assert.equal(started, false);
            const result = await job.promise;
            const events = publish.mock.calls.map(call => call.arguments).filter(([id, , data]) => id === userId && data.sessionId === sessionId);
            const state = sessionCompaction(sessionId, userId);
            assert.equal(sessionCompaction(sessionId, userId + 1), null);
            if (total < 3600) {
                assert.equal(result.reason, 'threshold_not_reached');
                assert.equal(calls, 0);
                assert.equal(state, null);
                assert.equal(events.length, 0);
                continue;
            }
            assert.equal(calls, 1);
            assert.equal(state.automatic, true);
            assert.equal(state.id, job.id);
            assert.equal(state.status, reason === 'stop' ? 'completed' : 'failed');
            assert.deepEqual(events.map(([, , data]) => data.compaction.status), ['running', state.status]);
            assert.equal(events[0][1], 'chat.context_compaction');
            assert.equal(events[1][1], reason === 'stop' ? 'chat.context_compacted' : 'chat.context_compaction');
            const active = await activeMessages(fixture);
            if (reason === 'stop') {
                assert.ok(result.compressed && state.releasedTokens > 0);
                assert.equal(active.length, 3);
                assert.ok(active.at(-1).content.includes('120元'));
            } else {
                assert.equal(result.code, 'COMPACTION_SUMMARY_INVALID');
                assert.equal(active.length, 4);
                assert.ok(active.every(row => !Number(row.is_summary)));
            }
        } finally { await fixture.close(); }
    }
});

test('发送时恰好达到阈值会自动压缩，摘要与最新提问一并返回', async () => {
    const fixture = await fixtureWithHistory('compact_exact', (_body, response) => answer(response), smallModel);
    try {
        await seedEarlyTurn(fixture);
        const current = await addMessage(fixture, 'user', '丙'.repeat(1100));
        const history = await getContext(fixture.sessionId, fixture.userId, fixture.model,
            { user: fixture.user, maxMessageId: current.id, restoreArchivedHistory: false });
        assert.ok(history.some(row => row.is_summary && row.content.includes('120 元')));
        assert.equal(history.at(-1).content, '丙'.repeat(1100));
    } finally { await fixture.close(); }
});

test('发送前只读预览不改变取消策略，短等超时释放单并发名额且保留原文', { timeout: 12000 }, async () => {
    let began;
    const started = new Promise(resolve => { began = resolve; });
    const fixture = await fixtureWithHistory('compact_preview', () => began(), smallModel);
    const { sessionId, userId, user, model } = fixture;
    const api = await startContextApi({ value: user });
    try {
        await seedEarlyTurn(fixture);
        await addMessage(fixture, 'user', '丙'.repeat(1200));
        const waiting = compactBeforeSend(sessionId, userId, model, { user });
        await started;
        const endpoint = api.url + '/sessions/' + sessionId;
        const { job } = await (await fetch(endpoint + '/compact?modelId=' + model.id)).json();
        const { contextMeta } = await (await fetch(endpoint + '/context?modelId=' + model.id)).json();
        assert.equal(contextMeta.compaction.id, job.id);
        assert.ok(job.automatic);
        assert.equal(await waiting, undefined);
        assert.equal((await waitForJob(fixture, job.id)).status, 'cancelled');
        const release = await acquireModelCapacity(model, { timeoutMs: 500 });
        release();
        assert.equal((await activeMessages(fixture)).length, 3);
    } finally { await api.close(); await fixture.close(); }
});

test('单并发模型优先接收交互请求，自动压缩让位，手动压缩在空闲后继续且只归档一次', { timeout: 15000 }, async () => {
    for (const force of [false, true]) {
        let began, calls = 0;
        const started = new Promise(resolve => { began = resolve; });
        const fixture = await fixtureWithHistory('compact_yield', (_body, response) => {
            if (++calls === 1) began();
            else answer(response);
        }, smallModel);
        const { sessionId, userId, user, model } = fixture;
        try {
            await seedEarlyTurn(fixture);
            await addMessage(fixture, 'user', '丙'.repeat(950));
            const { job } = startCompaction(sessionId, userId, model, { user, early: !force, force });
            await started;
            const same = startCompaction(sessionId, userId, model, { user, force: true });
            assert.equal(same.started, false);
            assert.equal(same.job.id, job.id);
            const release = await acquireModelCapacity(model, { timeoutMs: 800 });
            try {
                assert.equal(calls, 1);
                assert.equal((await activeMessages(fixture)).length, 3);
                await addMessage(fixture, 'assistant', '新回答不能被旧压缩任务归档。');
            } finally { release(); }
            const result = await job.promise;
            const rows = await activeMessages(fixture);
            assert.ok(rows.some(row => row.content.includes('新回答')));
            assert.equal(rows.filter(row => Number(row.is_summary)).length, force ? 1 : 0);
            assert.equal(calls, force ? 2 : 1);
            if (force) assert.equal(result.compressed, true);
            else assert.equal(result.reason, 'yielded');
        } finally { await fixture.close(); }
    }
});

test('压缩总时限中止未响应的模型，释放名额并允许手动重试', { timeout: 10000 }, async t => {
    const timeouts = require('../server/services/model-timeouts');
    const limit = t.mock.method(timeouts, 'auxiliaryTimeoutMs', () => 1000);
    let calls = 0;
    const fixture = await fixtureWithHistory('compact_timeout', (_body, response) => {
        if (++calls > 1) answer(response);
    }, smallModel);
    const { sessionId, userId, user, model } = fixture;
    try {
        await seedEarlyTurn(fixture);
        await addMessage(fixture, 'user', '近期问题');
        const start = () => startCompaction(sessionId, userId, model, { user, force: true }).job.promise;
        assert.equal((await start()).code, 'MEMORY_COMPRESSION_TIMEOUT');
        assert.equal((await activeMessages(fixture)).length, 3);
        assert.equal(calls, 1);
        limit.mock.restore();
        assert.equal((await start()).compressed, true);
    } finally { await fixture.close(); }
});

test('单并发手动压缩期间真实聊天请求先得到回答，继续压缩不覆盖新消息', { timeout: 20000 }, async () => {
    let began;
    const started = new Promise(resolve => { began = resolve; });
    const order = [];
    const fixture = await fixtureWithHistory('compact_chat', (body, response) => {
        if (body.stream) {
            order.push('聊天');
            return writeSseChunks(response, { chunks: ['已收到新问题。'] });
        }
        if (body.messages[0].content.includes('整理当前会话的短期记忆')) {
            order.push('压缩');
            if (order.length === 1) return began();
        }
        answer(response);
    }, { max_concurrent: 1, context_window_tokens: 32000 });
    const { sessionId, userId, modelId, model, user } = fixture;
    const server = await startChatRouteServer({ fixture });
    try {
        await seedEarlyTurn(fixture);
        await addMessage(fixture, 'user', '保留最近一轮');
        await addMessage(fixture, 'assistant', '最近一轮的回复');
        const { preview } = await previewCompaction(sessionId, userId, model);
        const { job } = startCompaction(sessionId, userId, model, { force: true, user, selectionId: preview.selectionId });
        await started;
        const result = await postChat(server.port, { sessionId, modelId, content: '请解释新问题。', clientRequestId: 'send-during-compaction',
            chatMode: 'normal', autoRouteEnabled: false, ragEnabled: false, mcpEnabled: false });
        assert.equal(result.errorEvent, undefined);
        assert.ok((await job.promise).compressed);
        assert.deepEqual(order, ['压缩', '聊天', '压缩']);
        const rows = await activeMessages(fixture);
        assert.deepEqual(rows.filter(row => !Number(row.is_summary)).map(row => row.content),
            ['保留最近一轮', '最近一轮的回复', '请解释新问题。', '已收到新问题。']);
        assert.equal(rows.filter(row => Number(row.is_summary)).length, 1);
    } finally { await server.close(); await fixture.close(); }
});
