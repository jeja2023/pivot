'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const compiler = require('../server/services/knowledge-wiki-compiler');
const {
    createLexicalReadyScheduler,
    createEmbeddingProfileMismatchScheduler
} = require('../server/services/knowledge-embedding-recovery');
const { createKnowledgeIngestionQueue } = require('../server/services/knowledge-ingestion-jobs');
const { ensureKnowledgeVectorIndex } = require('../server/services/knowledge-vector-index');
const {
    getFromCache,
    setToCache,
    clearRagCacheForUser,
    clearAllRagCache
} = require('../server/services/rag-cache');
const { scoreKnowledgeEntityResolutionCandidates } = require('../server/services/knowledge-entity-resolution');
const { transaction } = require('../server/db/client');
const { SUPER_ADMIN_USERNAME } = require('../server/permissions');
const {
    enqueueKnowledgeReindexBatch,
    controlKnowledgeReindexRun,
    cancelAllKnowledgeReindexRuns
} = require('../server/services/knowledge-reindex-runs');
const { garbageCollectKnowledgeGraph } = require('../server/services/knowledge-graph');
const { createKnowledgeIndexStage, swapKnowledgeIndexStage } = require('../server/services/rag-index-staging');
const { markWikiPagesStaleForDocument } = require('../server/services/knowledge-wiki');
const { registerKnowledgeDraftRoutes } = require('../server/routes/knowledge-drafts');

test('Wiki 编译器导出 safeMarkdown，冲突页渲染不抛 TypeError', () => {
    assert.equal(typeof compiler.safeMarkdown, 'function');
    assert.equal(compiler.safeMarkdown('  # 冲突说明\n内容  ', 100), '# 冲突说明\n内容');
    const candidatesSource = fs.readFileSync(path.join(__dirname, '..', 'server/services/knowledge-wiki-candidates.js'), 'utf8');
    assert.match(candidatesSource, /safeMarkdown/);
});

test('向量恢复巡检排除 lexical_ready 重复调度，支持按文档指数退避并在配置变更时立即重置', async () => {
    let now = 1_000_000;
    let model = 'embed-v1';
    let mismatchSql = '';
    const lexicalCalls = [];
    const mismatchCalls = [];

    const lexicalScheduler = createLexicalReadyScheduler({
        query: async () => [{ id: 101, user_id: 7 }],
        scheduleKnowledgeDocumentIndexing: async args => { lexicalCalls.push(args); return { started: true }; },
        getSystemEmbeddingConfig: () => ({ mode: 'http', http: { url: 'http://embed.local/v1', model } }),
        getEmbeddingProfile: cfg => `http:${cfg.http.model}`,
        nowFn: () => now,
        cooldownMs: 300_000,
        maxBackoffMs: 3_600_000
    });

    const mismatchScheduler = createEmbeddingProfileMismatchScheduler({
        query: async sql => { mismatchSql = sql; return [{ id: 202, user_id: 7, needs_embedding: true }]; },
        scheduleKnowledgeDocumentIndexing: async args => { mismatchCalls.push(args); return { started: true }; },
        getSystemEmbeddingConfig: () => ({ mode: 'http', http: { url: 'http://embed.local/v1', model } }),
        getEmbeddingProfile: cfg => `http:${cfg.http.model}`,
        nowFn: () => now,
        cooldownMs: 300_000,
        maxBackoffMs: 3_600_000
    });

    assert.equal((await lexicalScheduler()).scheduled, 1);
    assert.equal((await mismatchScheduler()).scheduled, 1);
    assert.equal(lexicalCalls[0].recoverEmbeddings, true);
    assert.equal(mismatchCalls[0].recoverEmbeddings, true);
    assert.notEqual(mismatchCalls[0].force, true);
    assert.match(mismatchSql, /WHERE d\.status = 'ready'/);
    assert.doesNotMatch(mismatchSql, /IN \('ready', 'lexical_ready'\)/);

    // 5 分钟冷却期内不再重复入队
    now += 299_000;
    assert.equal((await lexicalScheduler()).skippedBackoff, 1);
    assert.equal((await mismatchScheduler()).skippedBackoff, 1);
    assert.equal(lexicalCalls.length, 1);
    assert.equal(mismatchCalls.length, 1);

    // 到达第一次退避（5 分钟）后重试一次，下一次退避变为 10 分钟
    now += 2_000;
    assert.equal((await lexicalScheduler()).scheduled, 1);
    now += 300_000;
    assert.equal((await lexicalScheduler()).skippedBackoff, 1);
    now += 300_000;
    assert.equal((await lexicalScheduler()).scheduled, 1);

    // 切换系统 Embedding 模型后立即清空退避状态
    model = 'embed-v2';
    now += 1_000;
    assert.equal((await lexicalScheduler()).scheduled, 1);
    assert.equal((await mismatchScheduler()).scheduled, 1);
});

test('RAG 缓存对超过 500 字符截断的 super_admin scope 仍能按用户失效清理', () => {
    clearAllRagCache();
    const longScope = `algo=dual_rrf_v2|scope=${'a'.repeat(520)}|super=1|d=1`;
    setToCache(1, '报销制度', 5, { hits: ['old'] }, longScope);
    setToCache(2, '报销制度', 5, { hits: ['user2'] }, 'algo=dual_rrf_v2|super=0|d=1');
    assert.deepEqual(getFromCache(1, '报销制度', 5, longScope), { hits: ['old'] });
    clearRagCacheForUser(99);
    assert.equal(getFromCache(1, '报销制度', 5, longScope), null);
    assert.deepEqual(getFromCache(2, '报销制度', 5, 'algo=dual_rrf_v2|super=0|d=1'), { hits: ['user2'] });
    clearAllRagCache();
});

test('HNSW 索引维护检测到在建状态时不执行 DROP INDEX', async () => {
    const executed = [];
    const result = await ensureKnowledgeVectorIndex(16, 'in-progress-profile', {
        minRows: 1,
        logger: { warn() {} },
        async queryFn(sql) {
            if (sql.includes('indisvalid')) return [{ indisvalid: false, build_in_progress: true }];
            return [{ count: 100 }];
        },
        async executeFn(sql) { executed.push(sql); }
    });
    assert.equal(result.created, false);
    assert.equal(result.reason, 'build_in_progress');
    assert.equal(executed.length, 0);
});

test('实体消歧按候选实体读取最新一条有效向量，正确输出高相似度候选', async () => {
    let capturedSql = '';
    const candidates = await scoreKnowledgeEntityResolutionCandidates([
        { id: 1, name: '智枢知识库', type: 'system', aliases: '["智枢库"]', confidence: 0.9 },
        { id: 2, name: '智枢知识库系统', type: 'system', aliases: '[]', confidence: 0.7 }
    ], { limit: 10 }, {
        query: async sql => {
            capturedSql = sql;
            return [
                { entity_id: 1, chunk_id: 101, embedding: '[1,0]' },
                { entity_id: 2, chunk_id: 102, embedding: '[0.99,0.1]' }
            ];
        }
    });
    assert.match(capturedSql, /JOIN LATERAL[\s\S]*mention\.entity_id = candidate\.entity_id[\s\S]*ORDER BY mention\.chunk_id DESC LIMIT 1/);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].suggestedTargetId, 1);
});

test('Wiki 失效自动重编译在来源移除类事件下传空 sourceDocumentIds，避免 0 来源失败', async () => {
    const calls = [];
    const result = await markWikiPagesStaleForDocument({
        documentId: 88,
        reason: 'source_deleted'
    }, {
        execute: async () => 1,
        getKnowledgeWikiConfig: () => ({ enabled: true, autoCompile: true }),
        query: async () => [{ id: 12, owner_user_id: 5, compile_policy_json: JSON.stringify({ autoCompile: true, modelRef: 'm1' }) }],
        queryOne: async sql => {
            if (sql.includes('FROM users')) return { id: 5, username: 'u5', role: 'user', unit: '研发' };
            return null;
        },
        getAccessibleModelAsync: async () => ({ id: 9, name: 'm1' }),
        createWikiCompileRun: async args => { calls.push(args); return { run: { id: 'run-1' } }; },
        scheduleWikiCompile: () => {}
    });
    assert.equal(result.queuedRuns, 1);
    assert.deepEqual(calls[0].sourceDocumentIds, []);
});

test('Agent 运行沉淀草稿校验 knowledgeAccess 并安全序列化对象输出', async () => {
    const routes = {};
    const mockRouter = {
        post(routePath, _auth, handler) { routes[routePath] = handler; }
    };
    const articles = [];
    let detailPayload = null;
    registerKnowledgeDraftRoutes(mockRouter, {
        authMiddleware: (_req, _res, next) => next(),
        getRunDetailForUser: async () => detailPayload,
        createKnowledgeArticle: async args => {
            articles.push(args);
            return { document: { id: 1 }, version: { id: 2 }, citationKey: 'cit_1' };
        }
    });

    const invoke = body => new Promise((resolve, reject) => {
        let statusCode = 200;
        const res = {
            status(code) { statusCode = code; return res; },
            json(payload) { resolve({ statusCode, jsonBody: payload }); return res; }
        };
        routes['/knowledge/drafts/from-agent']({ user: { id: 1 }, body }, res, reject);
    });

    detailPayload = {
        run: { id: 'r1', title: '受限运行', goal: '查询制度', final_answer: '旧结论' },
        knowledgeAccess: { current: false, reasonCode: 'KNOWLEDGE_SOURCE_UNAVAILABLE', message: '资料已失效' },
        steps: []
    };
    const blocked = await invoke({ runId: 'r1' });
    assert.equal(blocked.statusCode, 403);
    assert.equal(blocked.jsonBody.code, 'KNOWLEDGE_SOURCE_UNAVAILABLE');

    detailPayload = {
        run: { id: 'r2', title: '正常运行', goal: '汇总制度', final_answer: '汇总完成' },
        knowledgeAccess: { current: true },
        steps: [
            { status: 'success', title: '已屏蔽检索', output: { retrieval: { status: 'blocked' }, text: '不应泄露' } },
            { status: 'success', title: '结构化结果', output: { summary: '正常指标', count: 3 } }
        ]
    };
    const ok = await invoke({ runId: 'r2' });
    assert.equal(ok.statusCode, 201);
    assert.equal(articles.length, 1);
    assert.doesNotMatch(articles[0].content, /\[object Object\]/);
    assert.doesNotMatch(articles[0].content, /不应泄露/);
    assert.match(articles[0].content, /"summary": "正常指标"/);
});

test('终止重建任务结算无分块的 processing 文档，且删除文档同事务取消 running 任务', async () => {
    const rollback = new Error('回滚生命周期测试');
    await assert.rejects(transaction(async trx => {
        const user = await trx.queryOne("INSERT INTO users (username, password_hash) VALUES ('kb_life_u1', 'fixture') RETURNING id");
        const docProc = await trx.queryOne(`INSERT INTO knowledge_docs (user_id, name, status, chunk_count, progress, source_path)
            VALUES (?, '处理中文档.txt', 'processing', 0, 20, 'fixture.txt') RETURNING id`, [user.id]);
        const docReady = await trx.queryOne(`INSERT INTO knowledge_docs (user_id, name, status, chunk_count, progress, source_path)
            VALUES (?, '已就绪文档.txt', 'ready', 3, 100, 'fixture.txt') RETURNING id`, [user.id]);
        const deps = { ...trx, transaction: fn => fn(trx) };
        const queue = createKnowledgeIngestionQueue(deps);

        const batch = await enqueueKnowledgeReindexBatch({ actor: user, ids: [Number(docProc.id), Number(docReady.id)], kind: 'selected' }, deps);
        assert.equal(batch.scheduled, 2);
        await controlKnowledgeReindexRun(user, batch.run.id, 'cancel', deps);

        const afterProc = await trx.queryOne('SELECT status, error_message, progress FROM knowledge_docs WHERE id = ?', [docProc.id]);
        const afterReady = await trx.queryOne('SELECT status, chunk_count FROM knowledge_docs WHERE id = ?', [docReady.id]);
        assert.equal(afterProc.status, 'error');
        assert.match(afterProc.error_message, /重建任务已终止/);
        assert.equal(Number(afterProc.progress), 0);
        assert.equal(afterReady.status, 'ready');
        assert.equal(Number(afterReady.chunk_count), 3);

        // 验证 cancelQueuedForDocument 可在同一事务内取消 running 任务
        await queue.enqueue({ docId: Number(docReady.id), userId: Number(user.id) });
        const runningJob = await queue.claimNext({ workerId: 'life-worker' });
        assert.equal(runningJob.status, 'running');
        const cancelled = await queue.cancelQueuedForDocument(Number(docReady.id), Number(user.id), { execute: trx.execute.bind(trx) });
        assert.equal(cancelled, 1);
        const jobRow = await trx.queryOne('SELECT status, locked_by FROM knowledge_ingestion_jobs WHERE id = ?', [runningJob.id]);
        assert.equal(jobRow.status, 'cancelled');
        assert.equal(jobRow.locked_by, '');

        // 一键终止全部同样结算 processing 文档
        await trx.execute("UPDATE knowledge_docs SET status = 'processing', chunk_count = 0, error_message = '' WHERE id = ?", [docProc.id]);
        const batch2 = await enqueueKnowledgeReindexBatch({ actor: user, ids: [Number(docProc.id)], kind: 'single' }, deps);
        assert.equal(batch2.scheduled, 1);
        const cancelledAll = await cancelAllKnowledgeReindexRuns(user, deps);
        assert.equal(cancelledAll.cancelledRuns, 1);
        const afterAll = await trx.queryOne('SELECT status FROM knowledge_docs WHERE id = ?', [docProc.id]);
        assert.equal(afterAll.status, 'error');

        throw rollback;
    }), err => err === rollback);
});

test('图谱 GC 跳过正在重建或暂存文档引用的自动实体，切换暂存索引时恢复软删实体', async () => {
    const rollback = new Error('回滚图谱竞态测试');
    await assert.rejects(transaction(async trx => {
        const admin = await trx.queryOne('SELECT id, username, role FROM users WHERE username = ?', [SUPER_ADMIN_USERNAME]);
        const doc = await trx.queryOne(`INSERT INTO knowledge_docs (user_id, name, status, chunk_count, source_path)
            VALUES (?, '图谱暂存文档.txt', 'ready', 1, 'fixture.txt') RETURNING *`, [admin.id]);
        let stageWrites = 0;
        const stage = await createKnowledgeIndexStage({ doc, userId: admin.id, deps: {
            queryOne: (...args) => { stageWrites++; return trx.queryOne(...args); }
        } });
        assert.equal(stageWrites, 1);
        const entity = await trx.queryOne(`INSERT INTO knowledge_entities
            (user_id, name, normalized_name, type, origin, frozen, evidence_count, source_doc_id, created_at, updated_at)
            VALUES (?, '暂存实体A', '暂存实体a', 'concept', 'auto', FALSE, 0, ?, NOW(), NOW()) RETURNING id`, [admin.id, stage.id]);
        const orphan = await trx.queryOne(`INSERT INTO knowledge_entities
            (user_id, name, normalized_name, type, origin, frozen, evidence_count, created_at, updated_at)
            VALUES (?, '真正孤立实体B', '真正孤立实体b', 'concept', 'auto', FALSE, 0, NOW(), NOW()) RETURNING id`, [admin.id]);
        const stageChunk = await trx.queryOne("INSERT INTO knowledge_chunks (doc_id, content) VALUES (?, '暂存正文') RETURNING id", [stage.id]);
        await trx.execute(`INSERT INTO knowledge_entity_mentions (user_id, entity_id, doc_id, chunk_id, source_state, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'active', NOW(), NOW())`, [admin.id, entity.id, stage.id, stageChunk.id]);

        await garbageCollectKnowledgeGraph({ userId: admin.id, limit: 100 }, { execute: trx.execute.bind(trx) });
        const protectedEntity = await trx.queryOne('SELECT deleted_at FROM knowledge_entities WHERE id = ?', [entity.id]);
        const deletedOrphan = await trx.queryOne('SELECT deleted_at FROM knowledge_entities WHERE id = ?', [orphan.id]);
        assert.equal(protectedEntity.deleted_at, null);
        assert.ok(deletedOrphan.deleted_at);

        // 模拟极端竞态下实体已被软删，切换暂存索引时应自动恢复 deleted_at = NULL
        await trx.execute('UPDATE knowledge_entities SET deleted_at = NOW() WHERE id = ?', [entity.id]);
        await swapKnowledgeIndexStage({
            docId: doc.id,
            stageId: stage.id,
            userId: admin.id,
            chunkCount: 1,
            deps: { transaction: fn => fn(trx) }
        });
        const revived = await trx.queryOne('SELECT deleted_at, evidence_count FROM knowledge_entities WHERE id = ?', [entity.id]);
        assert.equal(revived.deleted_at, null);
        assert.equal(Number(revived.evidence_count), 1);

        throw rollback;
    }), err => err === rollback);
});

test('静态契约：数据源创建校验凭据与连接归属、同步使用所有者身份、单文档重试支持系统管理员、实体更新清理缓存', () => {
    const knowledgeRoute = fs.readFileSync(path.join(__dirname, '..', 'server/routes/knowledge.js'), 'utf8');
    const sourcesService = fs.readFileSync(path.join(__dirname, '..', 'server/services/knowledge-sources.js'), 'utf8');
    const ragRoute = fs.readFileSync(path.join(__dirname, '..', 'server/routes/rag.js'), 'utf8');
    const wikiService = fs.readFileSync(path.join(__dirname, '..', 'server/services/knowledge-wiki.js'), 'utf8');
    assert.match(knowledgeRoute, /hasWorkflowCredentialAccess\(config\.credentialRef, req\.user\)/);
    assert.match(knowledgeRoute, /hasWorkflowCredentialAccess\(config\.crawl\.cookieCredentialRef, req\.user\)/);
    assert.match(knowledgeRoute, /SELECT DISTINCT ON \(c\.legacy_chunk_id\)/);
    assert.match(sourcesService, /const sourceOwner =/);
    assert.match(sourcesService, /approvalActor: initiator/);
    assert.match(ragRoute, /getKnowledgeDocumentForUser\(req\.params\.id, req\.user\)/);
    assert.match(ragRoute, /PUT|put\('\/graph\/entities\/:id'[\s\S]{0,400}clearRagCacheForUser\(req\.user\.id\)/);
    assert.match(wikiService, /summary: \{ \.\.\.latestSummary, sourceCount: sources\.length/);
});
