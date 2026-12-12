'use strict';

const { assert, test } = require('./security-helpers');
const { execute, query, queryOne } = require('../server/db/client');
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

test('编辑重发只在完整回答落库后替换旧轮次，失败与重试保持原请求身份', async () => {
    let mode = 'unavailable';
    const visibleUpstreamPrompts = [];
    const upstream = await startFakeUpstream({ handler: (request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', chunk => { body += chunk; });
        request.on('end', () => {
            const input = JSON.parse(body);
            if (input.stream !== true) {
                response.end(JSON.stringify({ choices: [{ message: { content: '测试会话标题' }, finish_reason: 'stop' }] }));
                return;
            }
            visibleUpstreamPrompts.push(input.messages.map(message => message.content));
            if (mode === 'unavailable') {
                response.writeHead(503, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ error: { message: '临时不可用' } }));
                return;
            }
            if (mode === 'complete') {
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ choices: [{ message: { content: '编辑后的完整回答' }, finish_reason: 'stop' }] }));
                return;
            }
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '半截回答' } }] }) + '\n\n');
            if (mode === 'length') response.write('data: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
            if (mode === 'failed') response.write('data: {"type":"response.failed"}\n\ndata: {"type":"response.completed"}\n\n');
            response.end();
        });
    } });
    const fixture = createChatFixture({ prefix: 'edit_history', upstreamUrl: upstream.url });
    const route = await startChatRouteServer({ fixture });
    const active = async () => (await query('SELECT content FROM messages WHERE session_id = ? AND deleted_at IS NULL ORDER BY id', [fixture.sessionId])).map(row => row.content);
    try {
        const insert = (role, content) => queryOne('INSERT INTO messages (session_id,user_id,role,content,created_at) VALUES (?,?,?,?,NOW()) RETURNING id',
            [fixture.sessionId, fixture.userId, role, content]);
        await insert('user', '此前的提问');
        const prompt = await insert('user', '原提问');
        const reply = await insert('assistant', '原回答');
        await insert('user', '不得进入新回复的后续轮次');
        const before = await active();
        const edit = { sessionId: fixture.sessionId, modelId: fixture.modelId, content: '修改后的提问', editMessageId: prompt.id,
            ragEnabled: false, ragPreference: 'disabled', autoRouteEnabled: false, clientRequestId: 'edit-history-original-001' };
        assert.ok((await postChat(route.port, edit)).errorEvent);
        assert.deepEqual(await active(), before);

        mode = 'cut';
        const cut = await postChat(route.port, edit);
        assert.equal(cut.errorEvent?.code, 'MODEL_STREAM_INTERRUPTED');
        assert.deepEqual(await active(), before);
        for (const [status, code] of [['length', 'MODEL_STREAM_INCOMPLETE'], ['failed', 'MODEL_STREAM_ERROR']]) {
            mode = status;
            const shortened = await postChat(route.port, { ...edit, content: '', editMessageId: undefined, regenerate: true,
                replaceReplyId: reply.id, clientRequestId: 'replace-interrupted-' + status });
            assert.equal(shortened.errorEvent?.code, code);
            assert.deepEqual(await active(), before);
        }

        mode = 'complete';
        const success = await postChat(route.port, edit);
        assert.ok(success.findEvent(row => row.type === 'message_saved' && row.role === 'assistant'));
        assert.deepEqual(await active(), ['此前的提问', '修改后的提问', '编辑后的完整回答']);
        assert.ok(visibleUpstreamPrompts.some(messages => messages.includes('修改后的提问')));
        assert.ok(visibleUpstreamPrompts.every(messages => !messages.includes('不得进入新回复的后续轮次')));
        const turnCount = visibleUpstreamPrompts.length;
        await postChat(route.port, edit);
        assert.equal(visibleUpstreamPrompts.length, turnCount);
        assert.equal((await ledger.getTurnStatus(fixture.sessionId, fixture.userId, edit.clientRequestId)).status, 'completed');
    } finally {
        await route.close();
        await upstream.close();
        fixture.cleanup();
    }
});

test('两个模型候选分别生成，并且只有采用候选才会切换当前版本', async () => {
    const selectedModels = [];
    const upstream = await startFakeUpstream({ handler: (request, response) => {
        let body = '';
        request.on('data', chunk => { body += chunk; });
        request.on('end', () => {
            const { model } = JSON.parse(body);
            selectedModels.push(model);
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '候选来自 ' + model }, finish_reason: 'stop' }] }) + '\n\n');
        });
    } });
    const fixture = createChatFixture({ prefix: 'reply_candidates', upstreamUrl: upstream.url });
    const route = await startChatRouteServer({ fixture });
    let other;
    try {
        other = await queryOne("INSERT INTO models (user_id,name,url,model_name,status,created_at) VALUES (?,'另一模型',?,'second-candidate','active',NOW()) RETURNING id",
            [fixture.userId, upstream.url]);
        const insert = (role, content) => queryOne('INSERT INTO messages (session_id,user_id,role,content,created_at) VALUES (?,?,?,?,NOW()) RETURNING id',
            [fixture.sessionId, fixture.userId, role, content]);
        await insert('user', '解释一个概念');
        const original = await insert('assistant', '当前版本');
        const identity = { sessionId: fixture.sessionId, userId: fixture.userId, messageId: original.id, user: fixture.user };
        const candidate = modelId => postChat(route.port, { sessionId: fixture.sessionId, modelId, regenerate: true,
            replaceReplyId: original.id, candidateReply: true, ragEnabled: false, ragPreference: 'disabled', clientRequestId: 'candidate-model-' + modelId });
        const first = (await candidate(fixture.modelId)).findByType('candidate_saved');
        const second = (await candidate(other.id)).findByType('candidate_saved');
        assert.ok(first?.candidateId && second?.candidateId);
        assert.equal(selectedModels.length, 2);
        assert.notEqual(selectedModels[0], selectedModels[1]);
        assert.equal(readSessionMessages(fixture).at(-1).content, '当前版本');
        assert.equal((await versions.listReplyCandidates(identity, fixture.user)).length, 2);
        await versions.chooseReplyCandidate({ ...identity, candidateId: second.candidateId });
        assert.equal(readSessionMessages(fixture).at(-1).content, '候选来自 second-candidate');
        assert.equal((await versions.listReplyCandidates(identity, fixture.user)).length, 0);
        assert.deepEqual((await versions.listReplyVersions(identity, fixture.user)).versions.map(row => row.content), ['当前版本', '候选来自 second-candidate']);
    } finally {
        await route.close();
        await upstream.close();
        if (other) await execute('DELETE FROM models WHERE id = ?', [other.id]);
        fixture.cleanup();
    }
});
