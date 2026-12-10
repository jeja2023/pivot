'use strict';

const { assert, test } = require('./security-helpers');
const { execute, queryOne } = require('../server/db/client');
const versions = require('../server/repositories/chat-reply-versions');
const sessions = require('../server/repositories/sessions');
const ledger = require('../server/repositories/chat-conversation-turns');
const { createChatFixture, postChat, readSessionMessages, startChatRouteServer, startFakeUpstream } = require('./security-chat/chat-route-harness');

test('重答失败保留原回复，成功后原位置换版并按账号读取版本', async () => {
    let streamCount = 0;
    const upstream = await startFakeUpstream({ handler: (request, response) => {
        request.resume();
        request.on('end', () => {
            streamCount += 1;
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const chunk = JSON.stringify({ choices: [{ delta: { content: '新的普通回答' } }] });
            response.end(`${streamCount === 1 ? '' : `data: ${chunk}\n\n`}data: [DONE]\n\n`);
        });
    } });
    const fixture = createChatFixture({ prefix: 'reply_versions', upstreamUrl: upstream.url });
    const other = createChatFixture({ prefix: 'other_reply_owner' });
    const routeServer = await startChatRouteServer({ fixture });
    try {
        const insert = (role, content) => queryOne(`INSERT INTO messages (session_id,user_id,role,content,model_id,token_count,created_at)
            VALUES (?,?,?,?,?,8,NOW()) RETURNING id`, [fixture.sessionId, fixture.userId, role, content, fixture.modelId]);
        await insert('user', '请解释第一个问题');
        const original = await insert('assistant', '保留这一版原回复');
        await insert('user', '后续轮次已经存在');
        await insert('assistant', '后续回答');
        const replacement = {
            sessionId: fixture.sessionId, modelId: fixture.modelId, regenerate: true, replaceReplyId: original.id,
            ragEnabled: false, ragPreference: 'disabled', clientRequestId: 'reply-replace-empty-001'
        };
        const empty = await postChat(routeServer.port, replacement);
        assert.equal(empty.errorEvent?.code, 'MODEL_EMPTY_RESPONSE');
        assert.deepEqual(readSessionMessages(fixture).map(row => row.content), ['请解释第一个问题', '保留这一版原回复', '后续轮次已经存在', '后续回答']);

        const successRequest = { ...replacement, clientRequestId: 'reply-replace-success-001' };
        const success = await postChat(routeServer.port, successRequest);
        const result = success.findEvent(row => row.type === 'message_saved' && row.role === 'assistant');
        assert.equal(String(result?.messageId), String(original.id));
        assert.deepEqual(readSessionMessages(fixture).map(row => row.content), ['请解释第一个问题', '新的普通回答', '后续轮次已经存在', '后续回答']);
        await postChat(routeServer.port, successRequest);
        assert.equal(streamCount, 2);
        const list = await versions.listReplyVersions({ sessionId: fixture.sessionId, userId: fixture.userId, messageId: original.id }, fixture.user);
        assert.deepEqual(list.versions.map(row => [row.revision, row.content]), [[0, '保留这一版原回复'], [1, '新的普通回答']]);
        assert.equal(await versions.listReplyVersions({ sessionId: fixture.sessionId, userId: other.userId, messageId: original.id }, other.user), null);
        const legacyUsage = await queryOne('SELECT token_count FROM chat_legacy_message_usage WHERE id = ?', [original.id]);
        assert.equal(Number(legacyUsage?.token_count), 8);
        const forbidden = await postChat(routeServer.port, { ...replacement, sessionId: other.sessionId, clientRequestId: 'reply-replace-foreign-001' });
        assert.equal(forbidden.errorEvent?.code, 'CHAT_REPLY_NOT_FOUND');
        assert.equal(streamCount, 2);

        await execute(`INSERT INTO messages (session_id,user_id,role,content,created_at)
            SELECT ?,?,'user','后续章节',NOW() FROM generate_series(1,410)`, [fixture.sessionId, fixture.userId]);
        const oldPage = await sessions.listMessagePage(fixture.sessionId, fixture.userId, { aroundMessageId: original.id });
        assert.equal(oldPage.page.hasNewer, true);
        assert.ok(oldPage.messages.some(message => String(message.id) === String(original.id)));

        const identity = { sessionId: fixture.sessionId, userId: fixture.userId, messageId: original.id };
        const target = await versions.getReplyTarget(identity);
        const claim = suffix => ledger.claimTurn({ ...identity, requestKey: `parallel-reply-${suffix}`,
            inputHash: suffix.repeat(64), modelId: fixture.modelId, existingUserMessageId: target.user_message_id });
        const first = await claim('a');
        const second = await claim('b');
        const replace = turn => versions.replaceReply({ ...identity, turn, target, content: `并发回复 ${turn.id}`,
            modelId: fixture.modelId, tokenCount: 10, contextTokenCount: 10, createdAt: new Date(), routeMetadata: '{}' });
        const outcomes = await Promise.allSettled([replace(first), replace(second)]);
        assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
        assert.equal(outcomes.find(item => item.status === 'rejected').reason.code, 'CHAT_REPLY_CHANGED');
        const replay = await postChat(routeServer.port, successRequest);
        assert.equal(replay.findEvent(item => item.type === 'message_saved' && item.role === 'assistant')?.content, '新的普通回答');
        assert.equal(streamCount, 2);

        await execute(`INSERT INTO chat_reply_versions (message_id, revision, snapshot)
            SELECT ?, revision, jsonb_build_object('role','assistant','content','先前生成版本') FROM generate_series(2,22) AS revision`, [original.id]);
        await execute('UPDATE messages SET reply_revision = 23 WHERE id = ?', [original.id]);
        const newest = await versions.listReplyVersions(identity, fixture.user);
        assert.equal(newest.versions.length, 21);
        assert.equal(newest.nextBeforeRevision, 3);
        const previous = await versions.listReplyVersions({ ...identity, beforeRevision: newest.nextBeforeRevision }, fixture.user);
        assert.deepEqual(previous.versions.map(row => row.revision), [0, 1, 2, 23]);
        assert.equal(previous.nextBeforeRevision, null);
    } finally {
        await routeServer.close();
        await upstream.close();
        fixture.cleanup();
        other.cleanup();
    }
});
