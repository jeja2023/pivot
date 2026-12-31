'use strict';

const { test, assert } = require('./security-helpers');
const { createChatFixture, startFakeUpstream, startChatRouteServer, postChat, writeSseChunks } = require('./security-chat/chat-route-harness');
const selection = require('../server/services/chat-knowledge-selection');
const sessions = require('../server/repositories/sessions');
const { getTurnStatus } = require('../server/repositories/chat-conversation-turns');
const { queryOne } = require('../server/db/client');

test('同会话后发先答时两轮分别读取并保存自己的问题，重放不再次调用模型', async t => {
    const questions = ['请解释甲号样本。', '请解释乙号样本。'];
    const seen = [];
    const upstream = await startFakeUpstream({ handler(req, res) {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            const data = JSON.parse(body);
            if (!data.stream) {
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ choices: [{ message: { content: '样本标题' } }] }));
            }
            const latest = data.messages.findLast(message => message.role === 'user').content;
            seen.push(latest);
            writeSseChunks(res, { chunks: ['答复' + latest] });
        });
    } });
    const fixture = createChatFixture({ prefix: 'send_order', upstreamUrl: upstream.url });
    const { sessionId, userId, modelId } = fixture;
    const server = await startChatRouteServer({ fixture });
    const requests = questions.map((content, index) => ({ sessionId, modelId, content, clientRequestId: 'send-order-' + index,
        chatMode: 'normal', autoRouteEnabled: false, ragEnabled: false, mcpEnabled: false, resumeOnDisconnect: true }));
    const select = selection.resolveChatKnowledgeSelection;
    let release, ready;
    const gate = new Promise(resolve => { release = resolve; });
    const claimed = new Promise(resolve => { ready = resolve; });
    t.mock.method(selection, 'resolveChatKnowledgeSelection', async (state, ...args) => {
        if (state.sessionId === sessionId && state.modelContent === questions[0]) {
            ready();
            await gate;
        }
        return select(state, ...args);
    });
    const first = postChat(server.port, requests[0]);
    try {
        await Promise.race([claimed, first.then(result => assert.fail(result.errorEvent?.error || '首轮未完成认领'))]);
        const second = await postChat(server.port, requests[1]);
        release();
        const results = [await first, second];
        const pairs = [];
        for (const [index, result] of results.entries()) {
            assert.equal(result.errorEvent, undefined);
            const turn = await getTurnStatus(sessionId, userId, requests[index].clientRequestId);
            assert.equal(turn.status, 'completed');
            assert.equal(Number(turn.user_message_id), result.findEvent(event => event.role === 'user').messageId);
            const reply = await queryOne('SELECT content FROM messages WHERE session_id = ? AND id = ?', [sessionId, turn.assistant_message_id]);
            assert.equal(reply.content, '答复' + questions[index]);
            pairs.push([turn.user_message_id, turn.assistant_message_id].map(Number));
            if (!index) {
                const rows = await sessions.listMessages(sessionId, userId, { maxMessageId: turn.user_message_id });
                assert.deepEqual(rows.map(row => row.content), [questions[0]]);
            }
        }
        const { listShareRounds } = require('../server/services/chat-session-shares');
        const { rounds } = await listShareRounds(sessionId, fixture.user, null);
        assert.deepEqual(rounds.map(row => row.messageIds.map(Number)), [pairs[1], pairs[0]]);
        const earlier = await listShareRounds(sessionId, fixture.user, pairs[1][0]);
        assert.deepEqual(earlier.rounds.map(row => row.messageIds.map(Number)), [pairs[0]]);
        const replay = await postChat(server.port, requests[0]);
        assert.equal(replay.findEvent(event => event.role === 'assistant').content, '答复' + questions[0]);
        assert.deepEqual(seen, [questions[1], questions[0]]);
        const { messages } = await sessions.listMessagePage(sessionId, userId);
        assert.equal(messages.length, 4);
        for (const [index, pair] of pairs.entries()) {
            const round = messages.filter(row => row.chat_request_id === requests[index].clientRequestId);
            assert.deepEqual(round.map(row => Number(row.id)), pair);
            assert.ok(round.every(row => Number(row.source_user_message_id) === pair[0]));
        }
    } finally {
        release();
        await first.catch(() => {});
        await server.close();
        await upstream.close();
        fixture.cleanup();
    }
});
