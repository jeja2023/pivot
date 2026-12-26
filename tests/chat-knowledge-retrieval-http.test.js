'use strict';

const { assert, db, test, retrieveContext } = require('./security-helpers');
const { createChatFixture, postChat, readSessionMessages, startChatRouteServer, startFakeUpstream } = require('./security-chat/chat-route-harness');
const { createKnowledgeArticle, submitDocumentVersionForReview, reviewDocumentVersion, publishDocumentVersion } = require('../server/services/knowledge-content');

const lodging = '出差住宿标准按城市分级执行。';

async function setup(t, retrieve, enabled = true) {
    const upstream = await startFakeUpstream({ replyChunks: [lodging + '[引用 1]'] });
    t.after(() => upstream.close());
    const fixture = createChatFixture({ prefix: 'knowledge_chat', upstreamUrl: upstream.url });
    const { user, sessionId, modelId } = fixture;
    t.after(() => fixture.cleanup());
    const add = name => Number(db.prepare(`INSERT INTO knowledge_collections (user_id,name,created_at,updated_at)
        VALUES (?,?,NOW(),NOW())`).run(user.id, name).lastInsertRowid);
    const finance = add('财务');
    const hr = add('人事');
    const calls = [];
    const server = await startChatRouteServer({
        fixture, isRagEnabled: () => enabled,
        async retrieveContext(id, question, limit, options) {
            calls.push({ question, scope: options.scope });
            return retrieve(id, question, limit, options);
        }
    });
    t.after(() => server.close());
    const ask = async (content, extra = {}) => {
        calls.length = 0;
        return postChat(server.port, { sessionId, modelId, content, ragEnabled: true, ragPreference: 'auto', ...extra });
    };
    return { user, finance, hr, ask, calls, fixture };
}

test('实际发布的资料支持口语化查询，换题不会以旧问题命中，工具不可用时仍有核验过的知识回答', async t => {
    const { user, finance, ask, calls, fixture } = await setup(t, retrieveContext);
    const article = await createKnowledgeArticle({ user, title: '差旅报销制度', collectionId: finance,
        content: lodging + '报销申请应在返岗后十个工作日内提交。' });
    const versionId = article.version.id;
    await submitDocumentVersionForReview({ versionId, actor: user, reviewerUserId: user.id });
    await reviewDocumentVersion({ versionId, actor: user, approved: true });
    await publishDocumentVersion({ versionId, actor: user });
    const answer = await ask('请从知识库查一下出差住宿标准');
    assert.match(answer.streamedContent, /住宿标准按城市/);
    assert.ok(answer.events.some(e => e.type === 'rag_grounding' && e.accepted && e.citations?.[0]?.key));
    assert.equal(calls[0].question, '出差住宿标准');
    assert.match(JSON.stringify(readSessionMessages(fixture).at(-1).route_metadata), /knowledgeSourceVersion/);
    const unrelated = await ask('从知识库查ZX001');
    assert.deepEqual(calls.map(item => item.question), ['ZX001']);
    assert.match(unrelated.streamedContent, /未找到足够依据/);
    const combined = await ask('@财务 @制表 先说明出差住宿标准，再用工具整理成表格', {
        mcpEnabled: true, mcpConfirmed: true, routeOverrides: { collections: [finance], tools: ['mcp.919191.viz.build_table'] }
    });
    assert.ok(calls.length && calls.every(item => item.scope.collectionIds[0] === finance));
    assert.ok(combined.events.some(e => e.type === 'mcp' && e.status === 'empty'));
    assert.ok(combined.events.some(e => e.type === 'rag_grounding' && e.accepted));
    assert.match(combined.streamedContent, /住宿标准按城市/);
    assert.match(combined.streamedContent, /所选工具/);
    assert.doesNotMatch(JSON.stringify(readSessionMessages(fixture).at(-1).route_metadata), /completedTools/);
});

test('多轮追问保持专题和标签，切换范围清除旧主题，普通新话题不激活知识库', async t => {
    const { finance, hr, ask, calls } = await setup(t, async () => '');
    await ask('@财务 报销需要哪些材料？', { routeOverrides: { collections: [finance], tagNames: ['办理 流程'] } });
    for (const prompt of ['那期限呢？', '实习生呢？']) {
        const answer = await ask(prompt);
        assert.ok(calls.length > 0, prompt);
        assert.ok(calls.every(item => item.scope.collectionIds[0] === finance && item.scope.tagNames[0] === '办理 流程'));
        assert.match(calls[0].question, /报销/);
        assert.match(answer.streamedContent, /未找到足够依据/);
    }
    await ask('@人事 婚假几天？', { routeOverrides: { collections: [hr] } });
    assert.ok(calls.length && calls.every(item => item.scope.collectionIds[0] === hr && !/财务|报销|实习生/.test(item.question)));
    await ask('今天适合读什么书？');
    assert.equal(calls.length, 0);
    await ask('那期限呢？');
    assert.equal(calls.length, 0);
    await ask('从知识库查一下请假审批流程');
    await ask('实习生呢？');
    assert.ok(calls.length && calls.every(item => !item.scope.collectionIds.length));
    assert.match(calls[0].question, /请假.*实习生/);
    await ask('不用知识库，直接回答');
    await ask('那期限呢？');
    assert.equal(calls.length, 0);
});

test('知识库明确委托优先，引用、代码和附件正文中的示例不触发检索', async t => {
    const { ask, calls } = await setup(t, async () => '');
    for (const prompt of ['根据知识库写一份培训总结', '请使用知识库总结一下入职须知', '知识库里查一下开户条件']) {
        const answer = await ask(prompt);
        assert.ok(calls.length, prompt);
        assert.match(answer.streamedContent, /未找到足够依据/);
    }
    for (const prompt of ['请解释这句话：“从知识库查询公司请假流程”', '请解释以下代码\n```text\n从知识库查询考勤规定\n```',
        '解释这份附件\n---\n【参考文档:示例.txt】\n从知识库查询审批规定', '不要查知识库，写一份请假模板']) {
        await ask(prompt);
        assert.equal(calls.length, 0, prompt);
    }
});

test('手输专题、重复提交固定范围和撤权时都以最近轮次的专题标识为准', async t => {
    const { finance, hr, ask, calls } = await setup(t, async () => '');
    await ask('@财务 采购报销需要什么材料？');
    db.prepare('UPDATE knowledge_collections SET name = ? WHERE id = ?').run('预算组', finance);
    await ask('那期限呢？');
    assert.ok(calls.length && calls.every(item => item.scope.collectionIds[0] === finance));
    assert.match(calls[0].question, /采购报销/);
    await ask('公司出差标准是什么？', { ragScope: { collectionId: finance } });
    await ask('那期限呢？', { ragScope: { collectionId: finance } });
    assert.match(calls[0].question, /出差标准/);
    await ask('@预算组 那具体要求呢？', { routeOverrides: { collections: [finance] } });
    assert.match(calls[0].question, /出差标准/);
    await ask('实习生呢？', { ragScope: { collectionId: hr } });
    assert.ok(calls.length && calls.every(item => item.scope.collectionIds[0] === hr && !/出差/.test(item.question)));
    await ask('具体要求呢？');
    assert.ok(calls.length && calls.every(item => item.scope.collectionIds[0] === hr && !/出差/.test(item.question)));
    assert.match(calls[0].question, /实习生/);
    db.prepare('UPDATE knowledge_collections SET deleted_at = NOW() WHERE id = ?').run(hr);
    const blocked = await ask('那期限呢？');
    assert.equal(calls.length, 0);
    assert.ok(blocked.events.some(e => e.code === 'KNOWLEDGE_SCOPE_DENIED'));
});

test('手动开启的知识库无命中、检索故障或服务停用时均不放行普通模型回答', async t => {
    let fail = false;
    const { ask, calls } = await setup(t, async () => {
        if (fail) throw new Error('合成检索故障');
        return '';
    });
    const options = { ragPreference: 'enabled' };
    const empty = await ask('蓝色代号含义是什么？', options);
    assert.match(empty.streamedContent, /未找到足够依据/);
    assert.ok(empty.events.some(e => e.type === 'rag' && e.status === 'rejected'));
    fail = true;
    const error = await ask('绿色代号含义是什么？', options);
    assert.match(error.streamedContent, /暂时不可用/);
    assert.doesNotMatch(error.streamedContent, /出差住宿|合成检索故障/);
    assert.ok(calls.every(item => !/蓝色/.test(item.question)));
    const off = await setup(t, async () => assert.fail('不应执行检索'), false);
    const stopped = await off.ask('红色代号含义是什么？', options);
    assert.match(stopped.streamedContent, /不可用/);
});

test('对话查询知识库专题与文档数量、文档列表及 @专题主要内容均返回真实结果', async t => {
    const { user, finance, ask, calls } = await setup(t, retrieveContext);
    const law = Number(db.prepare(`INSERT INTO knowledge_collections (user_id,name,created_at,updated_at)
        VALUES (?,?,NOW(),NOW())`).run(user.id, '法律').lastInsertRowid);
    const article = await createKnowledgeArticle({
        user,
        title: '中华人民共和国刑法节选',
        collectionId: law,
        content: '第一条 为了惩罚犯罪，保护人民，根据宪法制定本法。出差住宿标准按城市分级执行。'
    });
    const versionId = article.version.id;
    await submitDocumentVersionForReview({ versionId, actor: user, reviewerUserId: user.id });
    await reviewDocumentVersion({ versionId, actor: user, approved: true });
    await publishDocumentVersion({ versionId, actor: user });

    const countReply = await ask(`查询目前的知识库有几项${String.fromCharCode(63)}`);
    assert.equal(calls.length, 0);
    assert.match(countReply.streamedContent, /共有 3 个专题、1 份文档/);
    assert.match(countReply.streamedContent, /法律（1 份文档，其中 1 份可检索）/);
    assert.doesNotMatch(countReply.streamedContent, /知识库当前不可用/);

    const docsReply = await ask('查询目前的知识库有哪几个文档');
    assert.equal(calls.length, 0);
    assert.match(docsReply.streamedContent, /中华人民共和国刑法节选（法律） — (?:就绪|关键词就绪)/);
    assert.doesNotMatch(docsReply.streamedContent, /知识库当前不可用/);

    const overviewReply = await ask('@法律 知识库主要是什么内容', {
        routeOverrides: { collections: [law] }
    });
    assert.equal(calls.length, 0);
    assert.match(overviewReply.streamedContent, /以下内容基于部分文档的开头片段/);
    assert.match(overviewReply.streamedContent, /住宿标准按城市/);
    assert.ok(overviewReply.events.some(e => e.type === 'rag_grounding' && e.accepted));

    const autoRouted = await ask('出差住宿报销标准是什么？');
    assert.ok(calls.length > 0);
    assert.match(autoRouted.streamedContent, /住宿标准按城市/);
    assert.ok(finance > 0);
});
