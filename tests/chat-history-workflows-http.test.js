'use strict';

const express = require('express');
const fs = require('node:fs/promises');
const path = require('node:path');
const { assert, test, createSessionsRouter } = require('./security-helpers');
const { execute, queryOne, query } = require('../server/db/client');
const { normalizePage, normalizeLimit } = require('../server/http');
const { createAttachmentsRouter } = require('../server/routes/attachments');
const { registerKnowledgeDraftRoutes } = require('../server/routes/knowledge-drafts');
const { cleanupSoftDeletedStorage } = require('../server/services/storage-gc');
const { createChatFixture } = require('./security-chat/chat-route-harness');

async function startHistoryApi(owner) {
    const app = express();
    const router = express.Router();
    const headers = { 'Content-Type': 'application/json' };
    let actor = owner;
    const authMiddleware = (req, _res, next) => { req.user = actor; next(); };
    const options = { authMiddleware, logAction() {}, normalizePage, normalizeLimit };
    app.use(express.json());
    app.use(createSessionsRouter(options));
    const pass = (_req, _res, next) => next();
    app.use(createAttachmentsRouter({ ...options, uploadLimiter: pass, upload: { single: () => pass } }));
    registerKnowledgeDraftRoutes(router, options);
    app.use(router);
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    const request = (url, method = 'GET', payload) => fetch('http://127.0.0.1:' + server.address().port + url,
        { method, headers, body: payload && JSON.stringify(payload) });
    return { request, as(user) { actor = user; }, close() { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

function addMessage(fixture, role, content, { isSummary = 0, metadata = {} } = {}) {
    return queryOne('INSERT INTO messages (session_id,user_id,role,content,is_summary,route_metadata,created_at) VALUES (?,?,?,?,?,?::jsonb,NOW()) RETURNING id',
        [fixture.sessionId, fixture.userId, role, content, isSummary, JSON.stringify(metadata)]);
}

function addAttachment(fixture, fileName, token) {
    const filePath = ['uploads', fixture.userId, fixture.sessionId, fileName].join('/');
    return queryOne("INSERT INTO attachments (user_id,session_id,file_name,file_path,file_type,file_size,access_token,created_at) VALUES (?,?,?,?,'text/plain',20,?,NOW()) RETURNING id,file_path",
        [fixture.userId, fixture.sessionId, fileName, filePath, token]);
}

test('历史查找跨页定位，导出与打印只包含可见正文，共享按账号及来源状态读取', async () => {
    const owner = createChatFixture({ prefix: 'history_owner', role: 'user' });
    const recipient = createChatFixture({ prefix: 'history_recipient', role: 'user' });
    const outsider = createChatFixture({ prefix: 'history_outsider', role: 'user' });
    const api = await startHistoryApi(owner.user);
    const endpoint = '/sessions/' + owner.sessionId;
    try {
        const old = await addMessage(owner, 'user', '保留正文 literal %_needle [附件: 目录/样本.txt](/uploads/1/session/file.txt?token=fixture_access_marker)\n\n---\n【参考文档: 样本.txt】\nfixture_extract_marker\n---');
        const reply = await addMessage(owner, 'assistant', '<think>fixture_thought_marker</think>\n公开答复');
        await addMessage(owner, 'system', 'fixture_summary_marker %_needle', { isSummary: 1 });
        await execute("INSERT INTO messages (session_id,user_id,role,content,created_at) SELECT ?,?,'user','后续对话',NOW() FROM generate_series(1,70)",
            [owner.sessionId, owner.userId]);
        const history = await (await api.request(endpoint + '?messageLimit=60')).json();
        assert.ok(history.page.hasMore);
        assert.ok(!history.messages.some(message => String(message.id) === String(old.id)));
        const search = async keyword => (await api.request(endpoint + '/message-search?keyword=' + encodeURIComponent(keyword))).json();
        assert.deepEqual((await search('%_needle')).matches.map(row => row.id), [old.id]);
        assert.deepEqual((await search('fixture_extract_marker')).matches, []);
        assert.deepEqual((await search('fixture_thought_marker')).matches, []);
        const firstPage = await search('后续对话');
        assert.equal(firstPage.matches.length, 30);
        const secondPage = await (await api.request(endpoint + '/message-search?keyword=' + encodeURIComponent('后续对话')
            + '&afterId=' + firstPage.nextAfterId)).json();
        assert.equal(secondPage.matches.length, 30);
        assert.ok(Number(firstPage.matches.at(-1).id) < Number(secondPage.matches[0].id));
        assert.equal((await api.request(endpoint + '/message-search?keyword=x&afterId=-1')).status, 400);

        for (const suffix of ['/export', '/print']) {
            const response = await api.request(endpoint + suffix);
            assert.equal(response.status, 200);
            const document = await response.text();
            assert.match(document, /公开答复/);
            assert.match(document, /附件：样本\.txt/);
            assert.doesNotMatch(document, /fixture_(?:access|extract|thought|summary)_marker|\/uploads\/1\/session/);
        }
        const rounds = await (await api.request(endpoint + '/share-rounds?before=' + (Number(reply.id) + 1))).json();
        assert.deepEqual(rounds.rounds[0].messageIds, [old.id, reply.id]);
        const selected = { recipient: recipient.username, messageIds: [old.id, reply.id] };
        assert.equal((await api.request(endpoint + '/shares', 'POST', { ...selected, revisions: {} })).status, 400);
        const wrongRevision = { ...rounds.rounds[0].revisions, [reply.id]: 4 };
        assert.equal((await api.request(endpoint + '/shares', 'POST', { ...selected, revisions: wrongRevision })).status, 409);
        const shareSelected = async () => {
            const response = await api.request(endpoint + '/shares', 'POST', { ...selected, revisions: rounds.rounds[0].revisions });
            assert.equal(response.status, 201, await response.clone().text());
            return '/chat-shares/' + (await response.json()).id;
        };
        const share = await shareSelected();
        const hasNew = async () => (await (await api.request('/chat-shares/inbox')).json()).hasNew;
        const markSeen = (...ids) => api.request('/chat-shares/inbox', 'PUT', { ids });
        const sharedId = share.split('/').at(-1);
        assert.equal(await hasNew(), false);
        api.as(outsider.user);
        assert.equal(await hasNew(), false);
        assert.equal((await markSeen(sharedId)).status, 200);
        assert.equal((await api.request(share)).status, 404);
        assert.equal((await api.request(endpoint + '/message-search?keyword=needle')).status, 404);
        api.as(recipient.user);
        assert.equal(await hasNew(), true);
        const received = await (await api.request('/chat-shares')).json();
        assert.equal(received.items[0].unseen, true);
        assert.equal((await markSeen('invalid')).status, 400);
        assert.equal((await markSeen(...Array(31).fill(sharedId))).status, 400);
        assert.equal((await markSeen(sharedId)).status, 200);
        assert.equal(await hasNew(), false);
        const snapshot = await (await api.request(share)).json();
        assert.deepEqual(snapshot.messages.map(message => message.id), [old.id, reply.id]);
        assert.match(snapshot.title, /保留正文/);
        assert.equal(snapshot.messages[1].revision, 0);
        assert.doesNotMatch(JSON.stringify(snapshot), /fixture_(?:access|extract|thought)_marker/);
        assert.equal((await api.request(share, 'DELETE')).status, 404);
        api.as(owner.user);
        assert.equal((await api.request(share, 'DELETE')).status, 200);
        const secondShare = await shareSelected();
        api.as(recipient.user);
        await markSeen(sharedId);
        assert.equal(await hasNew(), true);
        assert.equal((await api.request(share)).status, 404);
        api.as(owner.user);
        assert.equal((await api.request('/messages/' + reply.id, 'DELETE')).status, 200);
        api.as(recipient.user);
        assert.equal((await api.request(secondShare)).status, 404);
        assert.equal((await api.request('/knowledge/drafts/from-chat', 'POST', { shareId: secondShare.split('/').at(-1) })).status, 404);
        api.as(owner.user);
        assert.equal((await api.request(secondShare, 'DELETE')).status, 200);
        api.as(recipient.user);
        assert.equal(await hasNew(), false);
    } finally {
        await api.close();
        owner.cleanup();
        recipient.cleanup();
        outsider.cleanup();
    }
});

test('整场、跨页轮次与单条回复在分享和沉淀中范围一致，变更后拒绝使用旧选择', async () => {
    const owner = createChatFixture({ prefix: 'scope_owner', role: 'user' });
    const recipient = createChatFixture({ prefix: 'scope_receiver', role: 'user' });
    const api = await startHistoryApi(owner.user);
    const sessionId = owner.sessionId;
    const endpoint = '/sessions/' + sessionId;
    const rounds = async (cursor = '') => (await api.request(endpoint + '/share-rounds' + cursor)).json();
    const share = data => api.request(endpoint + '/shares', 'POST', { recipient: recipient.username, ...data });
    const draft = data => api.request('/knowledge/drafts/from-chat', 'POST', { sessionId, ...data });
    const readDraft = async data => {
        const response = await draft(data);
        assert.equal(response.status, 201, await response.clone().text());
        const { draft: created } = await response.json();
        return (await queryOne('SELECT article_markdown FROM knowledge_document_versions WHERE id = ?', [created.versionId])).article_markdown;
    };
    const readShare = async data => {
        const response = await share(data);
        assert.equal(response.status, 201, await response.clone().text());
        return (await api.request('/chat-shares/' + (await response.json()).id)).json();
    };
    try {
        const question = await addMessage(owner, 'user', '最早的问题');
        const reply = await addMessage(owner, 'assistant', '<think>隐藏信息</think>最早的回复');
        await addMessage(owner, 'assistant', '隐藏摘要', { isSummary: 1 });
        await addMessage(owner, 'system', '系统提示');
        await execute(`INSERT INTO messages(session_id,user_id,role,content)
            SELECT ?,?,CASE WHEN n % 2 = 1 THEN 'user' ELSE 'assistant' END, '中间记录' || n
            FROM generate_series(1,50) n`, [sessionId, owner.userId]);
        await addMessage(owner, 'user', '最后的问题');
        await addMessage(owner, 'assistant', '最后的回复');
        const page = await rounds();
        assert.equal(page.rounds.length, 20);
        assert.equal(page.summary.messages, 54);
        assert.equal(page.summary.rounds, 27);
        const all = { scope: 'all', snapshot: page.summary.snapshot };
        const full = await readShare(all);
        assert.equal(full.messages.length, 54);
        assert.equal(full.messages[0].content, '最早的问题');
        assert.equal(full.messages.at(-1).content, '最后的回复');
        const fullDraft = await readDraft(all);
        assert.match(fullDraft, /最早的问题[\s\S]+中间记录50[\s\S]+最后的回复/);
        assert.doesNotMatch(fullDraft, /隐藏信息|隐藏摘要|系统提示/);
        assert.doesNotMatch(await readDraft({}), /最早的问题/);
        const extra = await addMessage(owner, 'user', '在确认范围之后追加的问题');
        assert.equal((await draft(all)).status, 409);
        assert.equal((await share(all)).status, 409);
        await execute('UPDATE messages SET deleted_at = NOW() WHERE id = ?', [extra.id]);
        const otherPage = await rounds('?before=' + page.nextBefore);
        const chosen = [page.rounds[0], otherPage.rounds.at(-1)];
        const some = { scope: 'rounds', messageIds: chosen.flatMap(item => item.messageIds),
            revisions: Object.assign({}, ...chosen.map(item => item.revisions)) };
        assert.deepEqual((await readShare(some)).messages.map(item => item.content), ['最早的问题', '最早的回复', '最后的问题', '最后的回复']);
        const partial = await readDraft(some);
        assert.match(partial, /最早的问题[\s\S]+最后的回复/);
        assert.doesNotMatch(partial, /中间记录/);
        const single = { scope: 'reply', messageIds: [reply.id], revisions: { [reply.id]: 0 } };
        assert.equal((await rounds('?replyId=' + reply.id)).reply.preview, '最早的回复');
        assert.equal(await readDraft(single), '### 助手\n最早的回复');
        const singleShare = await readShare(single);
        assert.equal(singleShare.messages.length, 1);
        assert.equal(singleShare.title, '单条回复');
        for (const submit of [share, draft]) {
            assert.equal((await submit({ scope: 'rounds', messageIds: [] })).status, 400);
            assert.equal((await submit({ scope: 'all' })).status, 400);
            assert.equal((await submit({ scope: 'reply', messageIds: [question.id], revisions: { [question.id]: 0 } })).status, 400);
        }
        await execute('UPDATE messages SET reply_revision = 1 WHERE id = ?', [reply.id]);
        for (const data of [all, some, single]) {
            assert.equal((await share(data)).status, 409);
            assert.equal((await draft(data)).status, 409);
        }
        api.as(recipient.user);
        assert.equal((await api.request(endpoint + '/share-rounds')).status, 404);
        assert.equal((await draft(all)).status, 404);
    } finally {
        await api.close();
        owner.cleanup();
        recipient.cleanup();
    }
});

test('选定轮次的资料引用保留版本，收件人无权查看或来源失效时拒绝读取和沉淀', async () => {
    const owner = createChatFixture({ prefix: 'source_owner', role: 'user' });
    const recipient = createChatFixture({ prefix: 'source_recipient', role: 'user' });
    const api = await startHistoryApi(owner.user);
    const endpoint = '/sessions/' + owner.sessionId;
    const knowledge = require('../server/services/knowledge-content');
    const { presentKnowledgeResult } = require('../server/services/knowledge-tool-results');
    const repo = require('../server/repositories/knowledge');
    try {
        const doc = await queryOne("INSERT INTO knowledge_docs (user_id,name,status,is_enabled,chunk_count,indexed_chunks,created_at,updated_at) VALUES (?,'测试流程.txt','ready',1,1,1,NOW(),NOW()) RETURNING id", [owner.userId]);
        const chunk = await queryOne("INSERT INTO knowledge_chunks (doc_id,content,chunk_index,char_start,char_end) VALUES (?,'流程中的核对事项',0,0,8) RETURNING id", [doc.id]);
        await knowledge.publishLegacyDocumentProjection({ legacyDocId: doc.id, userId: owner.userId });
        const rows = await repo.readSourceChunks([chunk.id], owner.user);
        const { sources } = presentKnowledgeResult('核对事项', { evidence: [{ chunkId: chunk.id }] }, rows);
        assert.ok(sources[0].citationKey);
        const prompt = await addMessage(owner, 'user', '查询流程');
        const reply = await addMessage(owner, 'assistant', '流程中的核对事项', {
            metadata: { knowledgeEvidence: { knowledgeSourceVersion: 1, sources } }
        });
        const result = await api.request(endpoint + '/shares', 'POST', { recipient: recipient.username, messageIds: [prompt.id, reply.id] });
        assert.equal(result.status, 201, await result.clone().text());
        const { id: shareId } = await result.json();
        const share = '/chat-shares/' + shareId;
        const original = await (await api.request(share)).json();
        assert.deepEqual(original.messages[1].citationKeys, [sources[0].citationKey]);
        api.as(recipient.user);
        assert.equal((await api.request(share)).status, 404);
        assert.equal((await api.request('/knowledge/drafts/from-chat', 'POST', { shareId })).status, 404);
        api.as(owner.user);
        await execute('UPDATE knowledge_docs SET is_enabled = 0 WHERE id = ?', [doc.id]);
        const scopePage = await (await api.request(endpoint + '/share-rounds')).json();
        assert.equal(scopePage.rounds[0].available, false);
        const scope = { scope: 'all', snapshot: scopePage.summary.snapshot };
        assert.equal((await api.request(endpoint + '/shares', 'POST', { ...scope, recipient: recipient.username })).status, 403);
        assert.equal((await api.request('/knowledge/drafts/from-chat', 'POST', { ...scope, sessionId: owner.sessionId })).status, 403);
        assert.equal((await api.request(share)).status, 404);
        const matches = await (await api.request(endpoint + '/message-search?keyword=' + encodeURIComponent('核对事项'))).json();
        assert.deepEqual(matches.matches, []);
        assert.equal((await api.request('/knowledge/drafts/from-chat', 'POST', { shareId })).status, 404);
    } finally {
        await api.close();
        owner.cleanup();
        recipient.cleanup();
    }
});

test('草稿同时写入时仅一个版本成功，恢复时过滤失效附件和资料范围', async () => {
    const owner = createChatFixture({ prefix: 'draft_owner', role: 'user' });
    const outsider = createChatFixture({ prefix: 'draft_other', role: 'user' });
    const api = await startHistoryApi(owner.user);
    const endpoint = '/sessions/' + owner.sessionId + '/draft';
    try {
        const allowed = await addAttachment(owner, '同步材料.txt', 'draft_fixture_access');
        const foreign = await addAttachment(outsider, '其他会话材料.txt', 'fixture_other_access');
        const input = { revision: 0, text: '未发送文字', attachmentIds: [allowed.id, foreign.id], scope: { docIds: [989190], collectionIds: [989191] } };
        assert.equal((await api.request(endpoint, 'PUT', { ...input, revision: -1 })).status, 400);
        const firstWrites = await Promise.all([api.request(endpoint, 'PUT', input), api.request(endpoint, 'PUT', { ...input, text: '另一设备修改' })]);
        assert.deepEqual(firstWrites.map(response => response.status).sort(), [200, 409]);
        const draft = await (await api.request(endpoint)).json();
        assert.equal(draft.revision, 1);
        assert.deepEqual(draft.attachments.map(row => row.attachmentId), [allowed.id]);
        assert.deepEqual(draft.scope, { collectionIds: [], docIds: [], tagNames: [] });
        assert.equal((await firstWrites.find(response => response.status === 409).json()).draft.text, draft.text);
        await execute('UPDATE attachments SET expires_at = NOW() - INTERVAL \'1 day\' WHERE id = ?', [allowed.id]);
        assert.deepEqual((await (await api.request(endpoint)).json()).attachments, []);
        api.as(outsider.user);
        assert.equal((await api.request(endpoint)).status, 404);
        assert.equal((await api.request(endpoint, 'PUT', input)).status, 404);
    } finally {
        await api.close();
        owner.cleanup();
        outsider.cleanup();
    }
});

test('压缩后默认从最后一条可见消息分叉，复制归档原文，不复制摘要', async () => {
    const owner = createChatFixture({ prefix: 'branch_compacted', role: 'user' });
    const api = await startHistoryApi(owner.user);
    const endpoint = '/sessions/' + owner.sessionId + '/fork';
    let target;
    try {
        await addMessage(owner, 'user', '原问题');
        await addMessage(owner, 'assistant', '原回复');
        await execute('UPDATE messages SET context_archived = 1 WHERE session_id = ?', [owner.sessionId]);
        const last = await addMessage(owner, 'user', '后续问题');
        const summary = await addMessage(owner, 'system', '早期摘要', { isSummary: 1 });
        assert.equal((await api.request(endpoint, 'POST', { messageId: summary.id })).status, 404);
        const result = await api.request(endpoint, 'POST', {});
        assert.equal(result.status, 201);
        const { session } = await result.json();
        target = session.id;
        assert.equal(String(session.forked_from_message_id), String(last.id));
        const messages = await query('SELECT content, context_archived FROM messages WHERE session_id = ? ORDER BY id', [target]);
        assert.deepEqual(messages.map(row => row.content), ['原问题', '原回复', '后续问题']);
        assert.ok(messages.every(row => !Number(row.context_archived)));
    } finally {
        await api.close();
        if (target) {
            await execute('DELETE FROM messages WHERE session_id = ?', [target]);
            await execute('DELETE FROM sessions WHERE id = ?', [target]);
        }
        owner.cleanup();
    }
});

test('分支仅取得截点前的附件，清理源会话后仍能通过分支读到同一文件', async () => {
    const owner = createChatFixture({ prefix: 'branch_attachment', role: 'user' });
    const api = await startHistoryApi(owner.user);
    const endpoint = '/sessions/' + owner.sessionId;
    let target;
    let secondTarget;
    let storedFile;
    try {
        const retained = await addAttachment(owner, 'retained.txt', 'fixture_source_token');
        const later = await addAttachment(owner, 'later.txt', 'fixture_later_token');
        storedFile = path.join(process.env.PIVOT_UPLOAD_DIR, String(owner.userId), owner.sessionId, 'retained.txt');
        await fs.mkdir(path.dirname(storedFile), { recursive: true });
        await fs.writeFile(storedFile, '仅保留一份物理文件');
        const point = await addMessage(owner, 'user', '[附件: retained.txt](/' + retained.file_path + '?token=fixture_source_token)');
        await addMessage(owner, 'user', '[附件: later.txt](/' + later.file_path + ')');
        const fork = async () => {
            const result = await api.request(endpoint + '/fork', 'POST', { messageId: point.id });
            assert.equal(result.status, 201, await result.clone().text());
            return (await result.json()).session.id;
        };
        const branchesIn = async url => {
            const result = await api.request(url);
            assert.equal(result.status, 200, await result.clone().text());
            return (await result.json()).data.filter(row => row.has_branches).map(row => row.id).sort();
        };
        assert.deepEqual(await branchesIn('/sessions'), []);
        target = await fork();
        secondTarget = await fork();
        assert.deepEqual(await branchesIn('/sessions'), [owner.sessionId, target, secondTarget].sort());
        assert.deepEqual(await branchesIn('/sessions/search/content?keyword=retained'), [owner.sessionId, target, secondTarget].sort());
        const branch = '/sessions/' + target;
        const rows = await query('SELECT file_path FROM attachments WHERE session_id = ?', [target]);
        assert.deepEqual(rows.map(row => row.file_path), [retained.file_path]);
        const tree = await (await api.request(branch + '/branches')).json();
        const node = tree.branches.find(row => row.id === target);
        assert.equal(Number(node.source_round), 1);
        assert.equal(String(node.forked_from_message_id), String(point.id));
        const body = await (await api.request(branch)).json();
        assert.match(body.messages[0].content, new RegExp('/uploads/' + owner.userId + '/' + target + '/retained\\.txt'));
        assert.doesNotMatch(body.messages[0].content, /fixture_source_token/);

        async function expireSession(sessionId) {
            assert.ok((await api.request('/sessions/' + sessionId, 'DELETE')).ok);
            await execute("UPDATE attachments SET deleted_at = NOW() - INTERVAL '5 days' WHERE session_id = ?", [sessionId]);
        }
        await expireSession(owner.sessionId);
        assert.deepEqual(await branchesIn('/sessions'), [target, secondTarget].sort());
        await cleanupSoftDeletedStorage({ retentionDays: 1, limit: 30 });
        const download = await api.request('/uploads/' + owner.userId + '/' + target + '/retained.txt');
        assert.equal(download.status, 200);
        assert.equal(await download.text(), '仅保留一份物理文件');
        assert.equal((await api.request('/' + retained.file_path)).status, 403);
        await expireSession(target);
        assert.deepEqual(await branchesIn('/sessions'), []);
        await expireSession(secondTarget);
        await cleanupSoftDeletedStorage({ retentionDays: 1, limit: 30 });
        await assert.rejects(fs.access(storedFile), { code: 'ENOENT' });
    } finally {
        await api.close();
        for (const sessionId of [target, secondTarget].filter(Boolean)) {
            await execute('DELETE FROM messages WHERE session_id = ?', [sessionId]);
            await execute('DELETE FROM attachments WHERE session_id = ?', [sessionId]);
            await execute('DELETE FROM sessions WHERE id = ?', [sessionId]);
        }
        if (storedFile) await fs.unlink(storedFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
        owner.cleanup();
    }
});
