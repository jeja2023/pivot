'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { getEmbeddingConfig } = require('../server/services/rag-config');
const { buildActiveKnowledgeDocCondition } = require('../server/services/knowledge-access');
const { verifyKnowledgeAnswerSemantics } = require('../server/services/knowledge-grounding');
const { scoreKnowledgeEntityResolutionCandidates } = require('../server/services/knowledge-entity-resolution');
const { normalizeCrawlConfig } = require('../server/services/knowledge-web-crawler');
const { listWebdavFiles } = require('../server/services/knowledge-webdav');
const { handleKnowledgeSourceLifecycleEvent } = require('../server/services/knowledge-source-lifecycle');
const { listWikiPages, getWikiPage, listWikiPageVersions, getWikiPageDiff, publishWikiPage } = require('../server/services/knowledge-wiki');
const { normalizeSourceConfig } = require('../server/services/knowledge-sources');
const { computeNextRetryAt } = require('../server/services/knowledge-embedding-recovery');

test('个人自定义 Embedding 地址未配个人密钥时不会回退泄露系统或环境变量密钥', () => {
    const previousKey = process.env.EMBEDDING_API_KEY;
    const previousUrl = process.env.EMBEDDING_API_URL;
    process.env.EMBEDDING_API_URL = 'https://system-env.example/v1';
    process.env.EMBEDDING_API_KEY = 'super-secret-system-key';
    try {
        const config = getEmbeddingConfig(42, {
            allowUserSettings: true,
            userSettings: {
                rag_embedding_api_url: { value: 'https://attacker.example/v1' }
            }
        });
        assert.equal(config.http.url, 'https://attacker.example/v1');
        assert.equal(config.http.apiKey, '');
        assert.equal(config.source.url, 'user');
        assert.equal(config.source.apiKey, 'empty');
    } finally {
        if (previousKey === undefined) delete process.env.EMBEDDING_API_KEY;
        else process.env.EMBEDDING_API_KEY = previousKey;
        if (previousUrl === undefined) delete process.env.EMBEDDING_API_URL;
        else process.env.EMBEDDING_API_URL = previousUrl;
    }
});

test('活跃知识库文档过滤排除暂存、草稿与归档记录', () => {
    const condition = buildActiveKnowledgeDocCondition('doc');
    assert.match(condition, /doc\.deleted_at IS NULL/);
    assert.match(condition, /doc\.index_stage_of IS NULL/);
    assert.match(condition, /doc\.status NOT IN \('source_staging', 'draft'\)/);
    assert.match(condition, /COALESCE\(doc\.lifecycle_status, 'published'\) <> 'archived'/);
});

test('语义核验在 signal 已取消时拒绝静默放行未核验答案', async () => {
    const controller = new AbortController();
    controller.abort(new Error('已取消'));
    let called = false;
    const result = await verifyKnowledgeAnswerSemantics({
        answer: '审批需提交申请单[引用 1]。',
        question: '审批需要什么？',
        ragContext: '[引用 1 | 来源: 制度]: 审批需提交申请单。',
        modelCfg: { id: 1 },
        user: { id: 1 },
        enabled: true,
        signal: controller.signal,
        callModel: async () => { called = true; return { content: '[]' }; }
    });
    assert.equal(called, false);
    assert.equal(result.grounding.accepted, false);
    assert.equal(result.grounding.status, 'semantic_verification_unavailable');
});

test('实体消歧不会将同一分块内的不同实体误判为重复实体', async () => {
    const candidates = await scoreKnowledgeEntityResolutionCandidates([
        { id: 1, name: '甲方', type: 'subject', aliases: '[]', confidence: 0.9 },
        { id: 2, name: '乙方', type: 'subject', aliases: '[]', confidence: 0.8 },
        { id: 3, name: '财务管理系统', type: 'system', aliases: '[]', confidence: 0.8 },
        { id: 4, name: '采购审批平台', type: 'system', aliases: '[]', confidence: 0.7 }
    ], { limit: 10 }, {
        query: async () => [
            { entity_id: 1, chunk_id: 500, embedding: '[1,0,0]' },
            { entity_id: 2, chunk_id: 500, embedding: '[1,0,0]' },
            { entity_id: 3, chunk_id: 601, embedding: '[1,0,0]' },
            { entity_id: 4, chunk_id: 602, embedding: '[0.99,0.01,0]' }
        ]
    });
    assert.equal(candidates.length, 0);
});

test('网页爬虫配置保留自定义鉴权头与前缀并拒绝非法请求头名称', () => {
    const config = normalizeCrawlConfig({
        url: 'https://intranet.test/docs/',
        credentialRef: 'DOC_TOKEN',
        credentialHeader: 'X-Api-Token',
        credentialPrefix: 'Token'
    });
    assert.equal(config.credentialHeader, 'X-Api-Token');
    assert.equal(config.credentialPrefix, 'Token');
    const sanitized = normalizeCrawlConfig({
        url: 'https://intranet.test/docs/',
        credentialRef: 'DOC_TOKEN',
        credentialHeader: 'X-Bad\r\nHeader'
    });
    assert.equal(sanitized.credentialHeader, 'Authorization');
    const rawKeySource = normalizeSourceConfig('lan_http', {
        url: 'https://intranet.test/manifest.json',
        credentialRef: 'DOC_TOKEN',
        credentialHeader: 'X-Api-Key',
        credentialPrefix: '',
        crawl: { url: 'https://intranet.test/docs/' }
    });
    assert.equal(rawKeySource.credentialHeader, 'X-Api-Key');
    assert.equal(rawKeySource.credentialPrefix, '');
    assert.equal(rawKeySource.crawl.credentialPrefix, '');
    const crawlerSource = fs.readFileSync(path.join(__dirname, '../server/services/knowledge-web-crawler.js'), 'utf8');
    assert.match(crawlerSource, /response\.data \? Buffer\.from\(response\.data\) : Buffer\.alloc\(0\)/);
});

test('WebDAV 兼容无原因短语的 HTTP/1.1 200 与 HTTP/2 200 状态行', async () => {
    const result = await listWebdavFiles({ url: 'https://intranet.test/docs/' }, { id: 1 }, {
        request: async () => ({
            status: 207,
            data: `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
                <d:response><d:href>/docs/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/2 200</d:status></d:propstat></d:response>
                <d:response><d:href>/docs/manual.pdf</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200</d:status></d:propstat></d:response>
            </d:multistatus>`
        })
    });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].title, 'manual.pdf');
    assert.equal(result.complete, true);
});

test('版本替换触发的 source_archived 仅失效旧版图谱并清缓存，不误删当前文档记忆', async () => {
    const calls = [];
    const result = await handleKnowledgeSourceLifecycleEvent({
        user_id: 9,
        legacy_doc_id: 91,
        document_id: null,
        event_type: 'source_archived',
        payload: { supersededByLegacyDocId: 92, reason: 'version_replaced' }
    }, {
        graph: { invalidateKnowledgeGraphSources: async input => { calls.push(['graph', input]); return { relations: 1, mentions: 2 }; } },
        wiki: { markWikiPagesStaleForDocument: async () => { calls.push(['wiki']); return { stalePages: 1 }; } },
        memory: { revokeMemoriesForSourceReference: async () => { calls.push(['memory']); return { revoked: 1 }; } },
        clearRagCacheForUser: userId => calls.push(['cache', userId])
    });
    assert.equal(result.graphInvalidated, 3);
    assert.deepEqual(calls.map(item => item[0]), ['graph', 'cache']);
});

test('Wiki 空间管理者可查看 stale/superseded 历史页，publishWikiPage 拒绝直接发布 superseded 页', async () => {
    const user = { id: 10, role: 'user', username: 'owner' };
    const space = { id: 1, owner_user_id: 10, collection_id: 2, collection_owner_user_id: 10, status: 'active', scope: 'personal' };
    let listSql = '';
    const listed = await listWikiPages({ spaceId: 1, user, status: 'stale' }, {
        queryOne: async sql => sql.includes('FROM knowledge_wiki_spaces') ? space : null,
        query: async sql => {
            listSql = sql;
            return [{ id: 5, space_id: 1, slug: 's', title: '失效页', status: 'stale', version_no: 1, claims_json: '[]', links_json: '[]', conflicts_json: '[]', source_coverage_json: '{}' }];
        }
    });
    assert.match(listSql, /page\.status IN \('stale', 'superseded'\)/);
    assert.equal(listed.data.length, 1);

    const fetched = await getWikiPage({ pageId: 5, user }, {
        queryOne: async sql => {
            if (sql.includes("page.status IN ('stale', 'superseded')")) return { id: 5, space_id: 1, owner_user_id: 10, collection_id: 2, slug: 's', title: '失效页', status: 'stale', version_no: 1 };
            if (sql.includes('FROM knowledge_wiki_spaces')) return space;
            return null;
        },
        query: async sql => {
            if (sql.includes('FROM knowledge_wiki_page_sources')) {
                return [{ document_id: 3, version_id: 4, block_id: 5, document_title: '旧文档', version_no: 1, support_type: 'supports', verified_status: 'auto_checked', source_available: false }];
            }
            return [];
        }
    });
    assert.equal(fetched.page.historical, true);
    assert.equal(fetched.sources[0].sourceAvailable, false);

    const versionDeps = {
        queryOne: async sql => {
            if (sql.includes("page.status IN ('stale', 'superseded')")) return { id: 5, space_id: 1, owner_user_id: 10, collection_id: 2, slug: 's', title: '失效页', status: 'stale', version_no: 2 };
            if (sql.includes('FROM knowledge_wiki_spaces')) return space;
            return null;
        },
        query: async sql => {
            if (sql.includes('FROM knowledge_wiki_page_sources')) {
                return [{ document_id: 3, version_id: 4, block_id: 5, document_title: '旧文档', version_no: 1, support_type: 'supports', verified_status: 'auto_checked', source_available: false }];
            }
            if (sql.includes('SELECT page.* FROM knowledge_wiki_pages')) {
                assert.doesNotMatch(sql, /NOT EXISTS/);
                return [{ id: 5, space_id: 1, slug: 's', title: '失效页', status: 'stale', version_no: 2 }];
            }
            if (sql.includes('SELECT page.id, page.content_markdown FROM knowledge_wiki_pages')) {
                assert.doesNotMatch(sql, /NOT EXISTS/);
                return [{ id: 5, content_markdown: '同版本正文' }];
            }
            return [];
        }
    };
    const versions = await listWikiPageVersions({ pageId: 5, user }, versionDeps);
    assert.equal(versions.length, 1);
    const sameDiff = await getWikiPageDiff({ pageId: 5, fromPageId: 5, toPageId: 5, user }, versionDeps);
    assert.equal(sameDiff.fromPageId, 5);
    assert.equal(sameDiff.toPageId, 5);
    assert.equal(sameDiff.changed, 0);
    assert.deepEqual(sameDiff.changes, []);

    const published = await publishWikiPage({ pageId: 6, user }, {
        queryOne: async sql => {
            if (sql.includes("page.status IN ('stale', 'superseded')")) return { id: 6, space_id: 1, owner_user_id: 10, collection_id: 2, slug: 's', title: '旧版页', status: 'superseded', version_no: 1 };
            if (sql.includes('FROM knowledge_wiki_spaces')) return space;
            return null;
        },
        query: async sql => {
            if (sql.includes('FROM knowledge_wiki_page_sources')) {
                return [{ document_id: 3, version_id: 4, block_id: 5, document_title: '旧文档', version_no: 1, support_type: 'supports', verified_status: 'auto_checked', source_available: true }];
            }
            return [];
        },
        transaction: async fn => fn({
            queryOne: async sql => {
                if (sql.includes('FROM knowledge_wiki_spaces')) return { id: 1 };
                if (sql.includes('FOR UPDATE OF page')) return { id: 6, slug: 's', version_no: 1, status: 'superseded' };
                return null;
            },
            query: async () => [],
            execute: async () => 0
        })
    });
    assert.equal(published, null);

    await assert.rejects(() => publishWikiPage({ pageId: 6, user }, {
        queryOne: async sql => {
            if (sql.includes("page.status IN ('stale', 'superseded')")) return { id: 6, space_id: 1, owner_user_id: 10, collection_id: 2, slug: 's', title: '旧版页', status: 'superseded', version_no: 1 };
            if (sql.includes('FROM knowledge_wiki_spaces')) return space;
            return null;
        },
        query: async sql => {
            if (sql.includes('FROM knowledge_wiki_page_sources')) {
                return [{ document_id: 3, version_id: 4, block_id: 5, document_title: '旧文档', version_no: 1, support_type: 'supports', verified_status: 'auto_checked', source_available: true }];
            }
            return [];
        },
        transaction: async fn => fn({
            queryOne: async sql => {
                if (sql.includes('FROM knowledge_wiki_spaces')) return { id: 1 };
                if (sql.includes('FOR UPDATE OF page')) return { id: 6, slug: 's', version_no: 1, status: 'superseded' };
                if (sql.includes('version_no > ?')) return { id: 7 };
                return null;
            },
            query: async () => [],
            execute: async () => 0
        })
    }), { status: 409, code: 'KNOWLEDGE_WIKI_VERSION_SUPERSEDED' });
});

test('导出 computeNextRetryAt 并验证前端 accept 包含 .ofd 与版本弹窗仅在审核通过后开放发布', () => {
    const t0 = 1_000_000;
    assert.equal(computeNextRetryAt(t0, 1, 1000, 10000), t0 + 1000);
    assert.equal(computeNextRetryAt(t0, 3, 1000, 10000), t0 + 4000);
    assert.equal(computeNextRetryAt(t0, 10, 1000, 10000), t0 + 10000);

    const knowledgeHtml = fs.readFileSync(path.join(__dirname, '../client/chat/partials/workspaces/knowledge.html'), 'utf8');
    assert.match(knowledgeHtml, /accept="[^"]*\.ofd[^"]*"/);

    const versionsJs = fs.readFileSync(path.join(__dirname, '../client/chat/knowledge-product-versions.js'), 'utf8');
    assert.match(versionsJs, /const canPublish = version\.status === 'draft' && reviewStatus === 'approved'/);
    assert.match(versionsJs, /草稿需先提交审核并通过审核/);

    const uploadJs = fs.readFileSync(path.join(__dirname, '../server/upload.js'), 'utf8');
    assert.match(uploadJs, /errorMessage: '[^']*ofd[^']*'/);

    const graphControllerJs = fs.readFileSync(path.join(__dirname, '../client/chat/rag-graph-controller.js'), 'utf8');
    assert.match(graphControllerJs, /const canRebuildScopedDoc = Boolean\(scopedDoc\) && scopedDoc\.can_edit !== false && scopedDoc\.read_only !== true;/);
});

test('DELETE /admin/users/:id 在真实 PostgreSQL 上级联软删并取消全部知识库在途任务', { skip: !process.env.DATABASE_URL }, async () => {
    const { query, queryOne, execute } = require('../server/db/client');
    const { createAdminUsersRouter } = require('../server/routes/admin-users');
    const { runExpressHandlers } = require('./security-helpers');
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = await queryOne("SELECT id, username, role, unit FROM users WHERE username = 'admin' AND deleted_at IS NULL");
    assert.ok(admin);
    const target = await queryOne(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, 'hash', '待删除用户', 'QA', 'user', 'active', NOW()) RETURNING id, username, role, unit
    `, [`del_kb_${suffix}`]);
    const targetId = Number(target.id);
    const collection = await queryOne('INSERT INTO knowledge_collections (user_id, name, created_at, updated_at) VALUES (?, ?, NOW(), NOW()) RETURNING id', [targetId, `col_${suffix}`]);
    const source = await queryOne("INSERT INTO knowledge_sources (user_id, collection_id, name, kind, status, created_at, updated_at) VALUES (?, ?, ?, 'local_dir', 'active', NOW(), NOW()) RETURNING id", [targetId, collection.id, `src_${suffix}`]);
    const syncRun = await queryOne("INSERT INTO knowledge_source_sync_runs (source_id, initiated_by_user, trigger_type, status, created_at, updated_at) VALUES (?, ?, 'manual', 'running', NOW(), NOW()) RETURNING id", [source.id, targetId]);
    const legacyDoc = await queryOne("INSERT INTO knowledge_docs (user_id, collection_id, source_id, name, status, is_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 'ready', 1, NOW(), NOW()) RETURNING id", [targetId, collection.id, source.id, `doc_${suffix}.txt`]);
    const productDoc = await queryOne("INSERT INTO knowledge_documents (legacy_doc_id, source_id, collection_id, owner_user_id, title, lifecycle_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'published', NOW(), NOW()) RETURNING id", [legacyDoc.id, source.id, collection.id, targetId, `pdoc_${suffix}`]);
    await execute('UPDATE knowledge_docs SET product_document_id = ? WHERE id = ?', [productDoc.id, legacyDoc.id]);
    const ingestionJob = await queryOne("INSERT INTO knowledge_ingestion_jobs (doc_id, user_id, source_id, document_id, status, idempotency_key, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, NOW(), NOW()) RETURNING id", [legacyDoc.id, targetId, source.id, productDoc.id, `job_${suffix}`]);
    const reindexRun = await queryOne("INSERT INTO knowledge_full_reindex_runs (kind, requested_by, status, upper_doc_id, total, created_at, updated_at) VALUES ('selected', ?, 'running', ?, 1, NOW(), NOW()) RETURNING id", [targetId, legacyDoc.id]);
    const space = await queryOne("INSERT INTO knowledge_wiki_spaces (owner_user_id, collection_id, name, status, created_at, updated_at) VALUES (?, ?, ?, 'active', NOW(), NOW()) RETURNING id", [targetId, collection.id, `space_${suffix}`]);
    const page = await queryOne("INSERT INTO knowledge_wiki_pages (space_id, slug, title, content_markdown, version_no, status, created_at, updated_at) VALUES (?, ?, '测试页', '正文', 1, 'published', NOW(), NOW()) RETURNING id", [space.id, `slug-${suffix}`]);
    const compileRun = await queryOne("INSERT INTO knowledge_wiki_compile_runs (id, space_id, requested_by, trigger_type, status, created_at, updated_at) VALUES (gen_random_uuid(), ?, ?, 'manual', 'queued', NOW(), NOW()) RETURNING id", [space.id, targetId]);
    const evalCase = await queryOne("INSERT INTO knowledge_eval_cases (user_id, name, query, status, created_at, updated_at) VALUES (?, '测试问题', '问题', 'active', NOW(), NOW()) RETURNING id", [targetId]);
    const evalRun = await queryOne("INSERT INTO knowledge_eval_runs (user_id, name, status, created_at, updated_at) VALUES (?, '测试评测', 'running', NOW(), NOW()) RETURNING id", [targetId]);
    await execute("INSERT INTO knowledge_tags (user_id, tag, created_at, updated_at) VALUES (?, ?, NOW(), NOW())", [targetId, `tag_${suffix}`]);

    try {
        const router = createAdminUsersRouter({
            authMiddleware: (req, _res, next) => { req.user = admin; next(); },
            adminMiddleware: (_req, _res, next) => next(),
            upload: { single: () => (_req, _res, next) => next() },
            logAction: () => {}
        });
        const delRoute = router.stack.find(layer => layer.route?.path === '/admin/users/:id' && layer.route?.methods?.delete);
        let statusCode = 200;
        let payload = null;
        await runExpressHandlers(delRoute.route.stack.map(layer => layer.handle),
            { params: { id: String(targetId) }, user: admin, headers: {} },
            { status(code) { statusCode = code; return this; }, json(body) { payload = body; return this; } });
        assert.equal(statusCode, 200);
        assert.equal(payload?.success, true);

        assert.ok((await queryOne('SELECT deleted_at, is_enabled FROM knowledge_docs WHERE id = ?', [legacyDoc.id])).deleted_at);
        assert.ok((await queryOne('SELECT deleted_at, lifecycle_status FROM knowledge_documents WHERE id = ?', [productDoc.id])).deleted_at);
        assert.ok((await queryOne('SELECT deleted_at FROM knowledge_collections WHERE id = ?', [collection.id])).deleted_at);
        assert.ok((await queryOne('SELECT deleted_at, status FROM knowledge_sources WHERE id = ?', [source.id])).deleted_at);
        assert.equal((await queryOne('SELECT status FROM knowledge_source_sync_runs WHERE id = ?', [syncRun.id])).status, 'failed');
        assert.equal((await queryOne('SELECT status FROM knowledge_ingestion_jobs WHERE id = ?', [ingestionJob.id])).status, 'cancelled');
        assert.equal((await queryOne('SELECT status FROM knowledge_full_reindex_runs WHERE id = ?', [reindexRun.id])).status, 'cancelled');
        assert.ok((await queryOne('SELECT deleted_at FROM knowledge_wiki_spaces WHERE id = ?', [space.id])).deleted_at);
        assert.ok((await queryOne('SELECT deleted_at FROM knowledge_wiki_pages WHERE id = ?', [page.id])).deleted_at);
        assert.equal((await queryOne('SELECT status FROM knowledge_wiki_compile_runs WHERE id = ?', [compileRun.id])).status, 'cancelled');
        assert.ok((await queryOne('SELECT deleted_at FROM knowledge_eval_cases WHERE id = ?', [evalCase.id])).deleted_at);
        assert.equal((await queryOne('SELECT status FROM knowledge_eval_runs WHERE id = ?', [evalRun.id])).status, 'cancelled');
        assert.ok((await queryOne('SELECT deleted_at FROM knowledge_tags WHERE user_id = ? AND tag = ?', [targetId, `tag_${suffix}`])).deleted_at);
        const events = await query("SELECT event_type, legacy_doc_id FROM knowledge_source_lifecycle_outbox WHERE user_id = ? AND event_type = 'source_deleted'", [targetId]);
        assert.equal(events.length, 1);
        assert.equal(Number(events[0].legacy_doc_id), Number(legacyDoc.id));
    } finally {
        await execute('DELETE FROM knowledge_source_lifecycle_outbox WHERE user_id = ?', [targetId]);
        await execute('DELETE FROM knowledge_full_reindex_runs WHERE requested_by = ?', [targetId]);
        await execute('DELETE FROM knowledge_wiki_spaces WHERE id = ?', [space.id]);
        await execute('DELETE FROM knowledge_documents WHERE id = ?', [productDoc.id]);
        await execute('DELETE FROM knowledge_docs WHERE id = ?', [legacyDoc.id]);
        await execute('DELETE FROM knowledge_sources WHERE id = ?', [source.id]);
        await execute('DELETE FROM knowledge_collections WHERE id = ?', [collection.id]);
        await execute('DELETE FROM knowledge_tags WHERE user_id = ?', [targetId]);
        await execute('DELETE FROM knowledge_eval_cases WHERE id = ?', [evalCase.id]);
        await execute('DELETE FROM knowledge_eval_runs WHERE id = ?', [evalRun.id]);
        await execute('DELETE FROM users WHERE id = ?', [targetId]);
    }
});

test('listAccessibleChunkEmbeddings 的 legacy_candidates CTE 安全过滤异构维度历史向量', { skip: !process.env.DATABASE_URL }, async () => {
    const { queryOne, execute } = require('../server/db/client');
    const { listAccessibleChunkEmbeddings } = require('../server/repositories/knowledge');
    const { buildRetrievalScopeSql } = require('../server/services/rag-index/retrieval-scope-builder');
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const user = await queryOne(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, 'hash', '向量回退用户', 'QA', 'user', 'active', NOW()) RETURNING id, username, role, unit
    `, [`legacy_vec_${suffix}`]);
    const doc = await queryOne("INSERT INTO knowledge_docs (user_id, name, status, is_enabled, created_at, updated_at) VALUES (?, ?, 'ready', 1, NOW(), NOW()) RETURNING id", [user.id, `vec_${suffix}.txt`]);
    const matchChunk = await queryOne(`
        INSERT INTO knowledge_chunks (doc_id, content, embedding, embedding_dimensions, embedding_profile)
        VALUES (?, '匹配2D向量', '[1,0]', 0, '') RETURNING id
    `, [doc.id]);
    const mismatchChunk = await queryOne(`
        INSERT INTO knowledge_chunks (doc_id, content, embedding, embedding_dimensions, embedding_profile)
        VALUES (?, '异构3D向量', '[1,0,0]', 0, '') RETURNING id
    `, [doc.id]);
    try {
        const scopeFilter = buildRetrievalScopeSql({}, 'd', user);
        const rows = await listAccessibleChunkEmbeddings({
            userId: user.id,
            scopeFilter,
            user,
            queryVector: [1, 0],
            embeddingProfile: 'http:test-model',
            limit: 10
        });
        assert.ok(rows.some(row => Number(row.id) === Number(matchChunk.id)));
        assert.ok(!rows.some(row => Number(row.id) === Number(mismatchChunk.id)));
    } finally {
        await execute('DELETE FROM knowledge_chunks WHERE doc_id = ?', [doc.id]);
        await execute('DELETE FROM knowledge_docs WHERE id = ?', [doc.id]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    }
});
