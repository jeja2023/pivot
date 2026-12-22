'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { query, queryOne, execute, transaction } = require('../server/db/client');
const { listAccessibleChunkEmbeddings } = require('../server/repositories/knowledge');
const { buildRetrievalScopeSql } = require('../server/services/rag-index/retrieval-scope-builder');
const { ensureKnowledgeVectorIndex, indexNameForProfile } = require('../server/services/knowledge-vector-index');
const { createKnowledgeArticle, publishDocumentVersion, reviewDocumentVersion, submitDocumentVersionForReview } = require('../server/services/knowledge-content');
const { searchWikiPages } = require('../server/services/knowledge-wiki');
const { indexKnowledgeGraphForChunks } = require('../server/services/knowledge-graph');

async function planQuery(context, label, sql, params) {
    const row = await queryOne('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, params);
    const report = row['QUERY PLAN'][0];
    const indexes = [];
    function visit(node) {
        if (node['Index Name']) indexes.push(node['Index Name']);
        for (const child of node.Plans || []) visit(child);
    }
    visit(report.Plan);
    context.diagnostic(JSON.stringify({ label, indexes: [...new Set(indexes)], executionMs: report['Execution Time'],
        sharedHit: report.Plan['Shared Hit Blocks'], sharedRead: report.Plan['Shared Read Blocks'], rows: report.Plan['Actual Rows'] }));
    return indexes;
}

function createOwner(name) {
    return queryOne(`INSERT INTO users (username, password_hash, role, status, created_at)
        VALUES (?, 'fixture', 'user', 'active', NOW()) RETURNING id, role, username`, [name]);
}

function createTopic(user) {
    return queryOne(`INSERT INTO knowledge_collections (user_id, name, created_at, updated_at)
        VALUES (?, '性能验收专题', NOW(), NOW()) RETURNING id`, [user.id]);
}

test('PostgreSQL 真实候选查询使用 HNSW 且保留用户范围', { timeout: 60000 }, async context => {
    const owner = await createOwner('kb_plan_vector_owner');
    const other = await createOwner('kb_plan_vector_other');
    const profile = 'release-fixture';
    // 背景向量使用与 d.id 无关的 doc_rank 沿无断层连续螺旋分布，避免大角度断层在
    // 不同自增主键偏移下被 HNSW 启发式剪枝孤立，同时保持目标向量严格唯一最高分。
    const vector = Array.from({ length: 16 }, (_, i) => (i === 0 ? 1 : 0));
    await execute(`
        WITH documents AS (
            INSERT INTO knowledge_docs (user_id, name, status, is_enabled, chunk_count, created_at, updated_at)
            SELECT CASE WHEN n <= 24 THEN ?::bigint ELSE ?::bigint END, 'release-plan-' || n, 'ready', 1, 360, NOW(), NOW()
            FROM generate_series(1, 32) n RETURNING id, user_id, name
        ),
        ranked AS (
            SELECT id, user_id, name, row_number() OVER (ORDER BY id) AS doc_rank
            FROM documents
        )
        INSERT INTO knowledge_chunks (doc_id, chunk_index, content, embedding, embedding_dimensions, embedding_profile)
        SELECT d.id, n, d.name || '-' || n, array(
            SELECT CASE
                WHEN n = 1 AND (d.user_id = ? OR d.name IN ('release-plan-1', 'release-plan-2'))
                    THEN CASE WHEN i = 1 THEN 1.0 ELSE 0.0 END
                WHEN i = 1 THEN cos(0.02 + (((n - 1) * 32 + d.doc_rank)::double precision / 11520.0) * 2.5)
                WHEN i = 2 THEN sin(0.02 + (((n - 1) * 32 + d.doc_rank)::double precision / 11520.0) * 2.5) * cos(d.doc_rank * 0.37 + n * 0.13)
                WHEN i = 3 THEN sin(0.02 + (((n - 1) * 32 + d.doc_rank)::double precision / 11520.0) * 2.5) * sin(d.doc_rank * 0.37 + n * 0.13)
                ELSE 0.005 * sin(i * n + d.doc_rank) END FROM generate_series(1, 16) i
        )::vector, 16, ?
        FROM ranked d CROSS JOIN generate_series(1, 360) n
    `, [owner.id, other.id, other.id, profile]);
    const expectedIndex = indexNameForProfile(16, profile);
    const index = await ensureKnowledgeVectorIndex(16, profile);
    assert.equal(index.indexName, expectedIndex);
    assert.ok(index.created || index.reason === 'already_valid', JSON.stringify(index));
    await execute('ANALYZE knowledge_chunks');
    await execute('ANALYZE knowledge_docs');
    const scoped = buildRetrievalScopeSql({}, 'd', owner);
    const result = await listAccessibleChunkEmbeddings({ user: owner, userId: owner.id, scopeFilter: scoped,
        queryVector: vector, embeddingProfile: profile, limit: 16 }, {
        async query(sql, params) {
            assert.doesNotMatch(sql, /embedding::text/);
            const indexes = await planQuery(context, 'vector-11520', sql, params);
            assert.ok(indexes.includes(expectedIndex), `应使用 ${expectedIndex}，实际索引：${indexes.join('、') || '无'}`);
            return query(sql, params);
        }
    });
    assert.equal(result.length, 16);
    assert.ok(result.every(row => /^release-plan-(?:[1-9]|1\d|2[0-4])$/.test(row.name)));
    assert.deepEqual(result.slice(0, 2).map(row => row.name).sort(), ['release-plan-1', 'release-plan-2']);
    assert.equal(result[0].dense_score, result[1].dense_score);
    assert.ok(result.every((row, index) => {
        const previous = result[index - 1];
        return !previous || previous.dense_score > row.dense_score
            || previous.dense_score === row.dense_score && Number(previous.id) < Number(row.id);
    }), '授权候选应按分数降序排列，同分按分块编号升序排列');
});

test('Wiki 混合查询使用词法和三元组索引，并仍核查每页来源', { timeout: 60000 }, async context => {
    const owner = await createOwner('kb_plan_wiki_owner');
    const collection = await createTopic(owner);
    const article = await createKnowledgeArticle({
        user: owner, collectionId: collection.id, title: '发布验收证据', content: '经过核对的发布验收证据。'
    });
    assert.ok(await submitDocumentVersionForReview({ versionId: article.version.id, actor: owner, reviewerUserId: owner.id }));
    assert.ok(await reviewDocumentVersion({ versionId: article.version.id, actor: owner, approved: true }));
    assert.ok(await publishDocumentVersion({ versionId: article.version.id, actor: owner }));
    const space = await queryOne(`INSERT INTO knowledge_wiki_spaces (owner_user_id, collection_id, name, status)
        VALUES (?, ?, '性能验收空间', 'active') RETURNING id`, [owner.id, collection.id]);
    await execute(`
        INSERT INTO knowledge_wiki_pages (space_id, slug, title, content_markdown, status)
        SELECT ?, 'release-plan-' || n, '流程说明 ' || n, '材料编号 ' || n, 'published' FROM generate_series(1, 8000) n
    `, [space.id]);
    const visible = await queryOne(`INSERT INTO knowledge_wiki_pages (space_id, slug, title, content_markdown, status)
        VALUES (?, 'visible', '归档流程 calibratevault', '缺少资料时联系管理员。', 'published') RETURNING id`, [space.id]);
    await execute(`INSERT INTO knowledge_wiki_pages (space_id, slug, title, status)
        VALUES (?, 'without-source', 'calibratevault', 'published')`, [space.id]);
    await execute(`INSERT INTO knowledge_wiki_page_sources (wiki_page_id, document_id, version_id, verified_status)
        SELECT id, ?, ?, 'verified' FROM knowledge_wiki_pages WHERE space_id = ? AND slug <> 'without-source'`,
    [article.document.id, article.version.id, space.id]);
    await execute('ANALYZE knowledge_wiki_pages');
    await execute('ANALYZE knowledge_wiki_page_sources');
    const pages = await searchWikiPages({ user: owner, queryText: 'calibratevault' }, {
        getKnowledgeWikiConfig: () => ({ enabled: true }),
        async query(sql, params) {
            const indexes = await planQuery(context, 'wiki-8002', sql, params);
            assert.ok(indexes.includes('idx_knowledge_wiki_pages_search'));
            assert.ok(indexes.includes('idx_knowledge_wiki_pages_published_trgm'));
            return query(sql, params);
        }
    });
    assert.deepEqual(pages.map(page => Number(page.id)), [Number(visible.id)]);
});

test('大文档图谱按批写入实体、别名、关系与规范证据', { timeout: 60000 }, async context => {
    const owner = await createOwner('kb_plan_graph_owner');
    const doc = await queryOne(`INSERT INTO knowledge_docs (user_id, name, status, is_enabled, chunk_count, created_at)
        VALUES (?, '批量图谱验收', 'ready', 1, 520, NOW()) RETURNING id`, [owner.id]);
    const chunks = await query(`INSERT INTO knowledge_chunks (doc_id, chunk_index, content)
        SELECT ?, n, 'DEPT' || lpad(n::text, 4, '0') || '负责FLOW' || lpad(n::text, 4, '0') || '。'
        FROM generate_series(1, 520) n RETURNING id AS "chunkId", content`, [doc.id]);
    let sqlCalls = 0;
    await transaction(async trx => {
        const result = await indexKnowledgeGraphForChunks({ userId: owner.id, docId: doc.id, chunks, deps: {
            query(sql, params) { sqlCalls += 1; return trx.query(sql, params); },
            execute(sql, params) { sqlCalls += 1; return trx.execute(sql, params); },
            getDocumentName(id) { sqlCalls += 1; return trx.queryOne('SELECT name FROM knowledge_docs WHERE id = ?', [id]); }
        } });
        assert.deepEqual(result, { entities: 1040, relations: 520 });
    }, { statementTimeoutMs: 60000 });
    const counts = await queryOne(`SELECT
        (SELECT COUNT(*)::integer FROM knowledge_entities WHERE user_id = ? AND evidence_count = 1 AND last_evidence_at IS NOT NULL) AS refreshed,
        (SELECT COUNT(*)::integer FROM knowledge_entity_aliases WHERE user_id = ?) AS aliases,
        (SELECT COUNT(*)::integer FROM knowledge_graph_claim_evidence WHERE user_id = ? AND source_state = 'active') AS evidence`,
    [owner.id, owner.id, owner.id]);
    assert.deepEqual(counts, { refreshed: 1040, aliases: 1040, evidence: 520 });
    context.diagnostic(JSON.stringify({ chunks: chunks.length, aliases: counts.aliases, normalizedEvidence: counts.evidence, sqlCalls }));
    assert.ok(sqlCalls <= 45, `图谱写入触发 ${sqlCalls} 次 SQL，超出批次预算`);
});
