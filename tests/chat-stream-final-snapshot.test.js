'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatFixture, startFakeUpstream, startChatRouteServer, postChat, readSessionMessages } = require('./security-chat/chat-route-harness');
const { createChatModelStream } = require('../server/services/chat-stream-completion');
const { execute } = require('../server/db/client');
const ledger = require('../server/repositories/chat-conversation-turns');

test('上游损坏事件、无结束的 Responses 增量和 JSON 非正常结束不能覆盖有效版本', () => {
    const finish = source => {
        const stream = createChatModelStream({ disableChatThinking: true,
            usage: { count() {}, observe() {} }, writeContent() {} });
        for (const byte of Buffer.from(source)) stream.push(Buffer.from([byte]));
        return stream.finish();
    };
    const malformed = 'data: {"choices":[{"delta":{"content":"未完成"}}]}\n\ndata: {"choices":\n\ndata: [DONE]\n\n';
    assert.equal(finish(malformed).interruption.code, 'MODEL_STREAM_INTERRUPTED');
    assert.equal(finish('data: {"type":"response.output_text.delta","delta":"部分结果"}\n\ndata: [DONE]\n\n').interruption.code, 'MODEL_STREAM_INTERRUPTED');
    const json = reason => JSON.stringify({ choices: [{ message: { content: '完整中文' }, finish_reason: reason }] });
    assert.equal(finish(json('tool_calls')).interruption.code, 'MODEL_STREAM_INTERRUPTED');
    assert.equal(finish(json('length')).interruption.code, 'MODEL_STREAM_INCOMPLETE');
    assert.equal(finish(json('stop')).interruption, null);
    assert.equal(finish(json('stop')).assistantContent, '完整中文');
});

test('重试提示限最新意外中断，旧回合仍可核对，主动停止和过期处理记录不提醒', async () => {
    const fixture = createChatFixture({ prefix: 'retry_notice', role: 'user' });
    const { sessionId, userId, modelId } = fixture;
    const claim = key => ledger.claimTurn({ userId, sessionId, modelId, requestKey: key,
        inputHash: 'a'.repeat(64), content: '测试中断提示', resumable: true });
    const recent = () => ledger.listResumableTurns(sessionId, userId);
    try {
        const first = await claim('notice-interrupted');
        await ledger.releaseTurn(first);
        assert.equal((await recent())[0].retry_eligible, true);
        assert.deepEqual(await ledger.listResumableTurns(sessionId, userId + 1000000), []);
        const stopped = await claim('notice-user-stop');
        assert.ok(await ledger.requestTurnStop(sessionId, userId, stopped.request_key));
        await ledger.releaseTurn(stopped);
        assert.equal((await recent()).length, 2);
        assert.ok((await recent()).every(turn => !turn.retry_eligible));
        const expired = await claim('notice-expired');
        await execute(`UPDATE chat_conversation_turns SET updated_at = NOW() - INTERVAL '1 hour',
            lease_until = NOW() - INTERVAL '16 minutes' WHERE id = ?`, [expired.id]);
        assert.ok(!(await recent()).some(turn => turn.request_key === expired.request_key));
        assert.equal((await ledger.getTurnStatus(sessionId, userId, expired.request_key)).status, 'interrupted');
        await execute(`UPDATE chat_conversation_turns SET lease_until = NOW() + INTERVAL '1 minute',
            outcome = '{"status":"error"}'::jsonb WHERE id = ?`, [expired.id]);
        const active = (await recent()).find(turn => turn.request_key === expired.request_key);
        assert.equal(active.status, 'processing');
        assert.equal(active.retry_eligible, false);
        await execute("UPDATE chat_conversation_turns SET lease_until = NOW() - INTERVAL '1 minute' WHERE id = ?", [expired.id]);
        assert.deepEqual((await recent()).filter(turn => turn.retry_eligible).map(turn => turn.request_key), [expired.request_key]);
    } finally { fixture.cleanup(); }
});

test('中断回答沿原请求重放时仍标为部分结果，不重复生成或保存', async () => {
    let calls = 0;
    const upstream = await startFakeUpstream({ handler(_req, res) {
        calls++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (calls > 1) return res.end('data: {"choices":[{"delta":{"content":"已完成重答"},"finish_reason":"stop"}]}\n\n');
        res.end('data: {"choices":[{"delta":{"content":"半截回答"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
    } });
    const fixture = createChatFixture({ prefix: 'partial_replay', upstreamUrl: upstream.url });
    const server = await startChatRouteServer({ fixture });
    try {
        const request = { sessionId: fixture.sessionId, modelId: fixture.modelId, clientRequestId: 'partial-replay-001',
            autoRouteEnabled: false, ragEnabled: false, resumeOnDisconnect: true, content: '请解释一个概念。' };
        const original = await postChat(server.port, request);
        const replay = await postChat(server.port, request);
        for (const result of [original, replay]) {
            assert.equal(result.errorEvent?.code, 'MODEL_STREAM_INCOMPLETE');
            assert.equal(result.errorEvent.partial, true);
            assert.match(result.errorEvent.content, /半截回答/);
            assert.equal(result.findEvent(row => row.type === 'message_saved' && row.role === 'assistant'), undefined);
        }
        assert.equal(replay.errorEvent.messageId, original.errorEvent.messageId);
        assert.equal(calls, 1);
        assert.equal(readSessionMessages(fixture).length, 2);
        const recent = () => ledger.listResumableTurns(fixture.sessionId, fixture.userId);
        assert.equal((await recent())[0].outcome_status, 'interrupted');
        assert.equal((await recent())[0].retry_eligible, true);
        const replacement = await postChat(server.port, {
            ...request, regenerate: true, content: '', replaceReplyId: original.errorEvent.messageId, clientRequestId: 'complete-retry-002'
        });
        assert.equal(replacement.errorEvent, undefined);
        assert.equal(readSessionMessages(fixture).at(-1).content, '已完成重答');
        assert.deepEqual(await recent(), []);
        const previous = await ledger.getTurnStatus(fixture.sessionId, fixture.userId, request.clientRequestId);
        assert.equal(previous.outcome_status, 'superseded');
    } finally {
        await server.close();
        await upstream.close();
        fixture.cleanup();
    }
});

test('真实聊天路由的 Responses 增量、结束快照、落库和保存通知内容一致且不重复', async () => {
    const expected = '已完成核对，全部内容只返回一遍。';
    const paths = [];
    const upstream = await startFakeUpstream({ handler(req, res) {
        paths.push(req.url);
        if (!/\/responses$/.test(req.url)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '普通对话标题' } }] }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const frames = [
            { type: 'response.output_text.delta', delta: '已完成核对，' },
            { type: 'response.output_text.delta', delta: '全部内容只返回一遍。' },
            { type: 'response.completed', response: { id: 'response-route', output: [
                { type: 'message', content: [{ type: 'output_text', text: expected }] }
            ], usage: { input_tokens: 8, output_tokens: 12, total_tokens: 20 } } }
        ];
        frames.forEach(frame => res.write(`data: ${JSON.stringify(frame)}\n\n`));
        res.end('data: [DONE]\n\n');
    } });
    let fixture;
    let server;
    try {
        fixture = createChatFixture({ prefix: 'gpt-5.6-stream-snapshot', upstreamUrl: upstream.url,
            modelColumns: { supports_reasoning: 1, chat_thinking_enabled: 0 } });
        server = await startChatRouteServer({ fixture });
        const result = await postChat(server.port, { sessionId: fixture.sessionId, content: '你好，请简要解释一次普通对话。', modelId: fixture.modelId, chatMode: 'normal', ragEnabled: false, mcpEnabled: false });
        assert.equal(result.errorEvent, undefined);
        assert.ok(paths.some(path => /\/responses$/.test(path)));
        assert.equal(result.streamedContent, expected);
        const saved = result.events.find(event => event.type === 'message_saved' && event.role === 'assistant');
        assert.equal(saved.content, expected);
        const messages = readSessionMessages(fixture).filter(row => row.role === 'assistant');
        assert.equal(messages.length, 1);
        assert.equal(messages[0].content, expected);
    } finally {
        await server?.close();
        await upstream.close();
        fixture?.cleanup();
    }
});
