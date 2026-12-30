'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getPgPool } = require('../server/db/pg-connection');
const { runWithScopedSession } = require('../server/db/scoped-session');
const { query, queryOne, execute } = require('../server/db/client');
const { getGraphSummary, listEntities } = require('../server/services/knowledge-graph');
const { getKnowledgeQualityReport } = require('../server/services/rag-documents');
const { buildKnowledgeQualitySignals } = require('../server/services/rag-document-quality');

test('文档评分排除未检查的图谱指标，完整报告仍区分空图谱和已有图谱', () => {
    const report = {
        overview: { total: 1, ready: 1, readyEnabled: 1, chunks: 10 },
        feedback: { helpful: 1 }
    };
    const documents = buildKnowledgeQualitySignals({ ...report, graph: null });
    assert.equal(documents.score, 100);
    assert.equal(documents.graphEntities, null);
    assert.equal(buildKnowledgeQualitySignals({ ...report, graph: { entities: 0 } }).score, 95);
    assert.equal(buildKnowledgeQualitySignals({ ...report, graph: { entities: 1 } }).score, 100);
});

test('图谱概览批量统计关系两端，按归属、文档及有效证据区分孤立实体和缺失来源', async () => {
    const client = await getPgPool().connect();
    try {
        await client.query('BEGIN');
        const statements = [];
        await runWithScopedSession({
            query(sql, params) {
                statements.push(sql);
                return client.query(sql, params);
            }
        }, async () => {
            const owner = await queryOne(`INSERT INTO users (username, password_hash, role, status)
                VALUES (?, 'hash', 'user', 'active') RETURNING id`, [`summary_${Date.now()}`]);
            const doc = await queryOne(`INSERT INTO knowledge_docs (user_id, name, status, is_enabled, chunk_count)
                VALUES (?, '范围内资料', 'lexical_ready', 1, 10) RETURNING id`, [owner.id]);
            const other = await queryOne(`INSERT INTO knowledge_docs (user_id, name, status, is_enabled)
                VALUES (?, '其他资料', 'ready', 1) RETURNING id`, [owner.id]);
            const entities = await query(`INSERT INTO knowledge_entities (user_id, name, normalized_name, type, source_doc_id)
                SELECT ?, '实体' || i, '实体' || i, '类别' || i, ? FROM generate_series(1, 14) i RETURNING id`, [owner.id, doc.id]);
            const ids = entities.map(row => row.id);
            await execute(`INSERT INTO knowledge_entity_mentions (user_id, entity_id, doc_id)
                SELECT ?, id, ? FROM knowledge_entities WHERE user_id = ?`, [owner.id, doc.id, owner.id]);
            await execute(`INSERT INTO knowledge_relations (user_id, source_entity_id, target_entity_id, source_doc_id, status, confidence, source_state)
                VALUES (?, ?, ?, ?, 'active', 0.6, 'active'), (?, ?, ?, ?, 'pending', 0.4, 'active'),
                       (?, ?, ?, ?, 'active', 0.3, 'inactive'), (?, ?, ?, ?, 'active', 0.7, 'active'),
                       (?, ?, ?, NULL, 'pending', 0.1, 'active')`, [
                owner.id, ids[0], ids[1], doc.id, owner.id, ids[1], ids[2], doc.id,
                owner.id, ids[2], ids[3], doc.id, owner.id, ids[3], ids[4], other.id,
                owner.id, ids[4], ids[5]
            ]);
            statements.length = 0;
            const report = await getKnowledgeQualityReport(owner, { includeGraph: false });
            assert.equal(report.graph, null);
            assert.ok(!statements.some(sql => /knowledge_(entities|relations|entity_mentions)/.test(sql)));
            statements.length = 0;
            const scoped = await getGraphSummary(owner, { docId: doc.id });
            assert.equal(statements.filter(sql => sql.includes('knowledge_relations')).length, 1);
            assert.equal(scoped.entities, 14);
            assert.equal(scoped.mentions, 14);
            assert.equal(scoped.topTypes.length, 12);
            assert.equal(scoped.relations, 1);
            assert.equal(scoped.pendingRelations, 1);
            assert.equal(scoped.quality.orphanEntities, 11);
            assert.equal(scoped.quality.lowConfidenceRelations, 1);
            assert.equal(scoped.quality.sourceLessRelations, 1);

            const all = await getGraphSummary(owner);
            assert.equal(all.relations, 2);
            assert.equal(all.quality.orphanEntities, 9);
            assert.equal(all.quality.sourceLessRelations, 2);
            const outsider = { id: owner.id + 1, username: 'manager', role: 'admin' };
            const denied = await getGraphSummary(outsider, { docId: doc.id });
            assert.deepEqual([denied.doc, denied.entities, denied.relations, denied.mentions, denied.topTypes], [null, 0, 0, 0, []]);
            const admin = { id: 1, username: 'admin', role: 'admin' };
            assert.equal(scoped.doc.can_edit, true);
            assert.deepEqual(await getGraphSummary(admin, { docId: doc.id }), {
                ...scoped,
                doc: { ...scoped.doc, can_edit: false }
            });
            await execute('UPDATE knowledge_docs SET is_enabled = 0 WHERE id = ?', [doc.id]);
            const disabled = await getGraphSummary(admin, { docId: doc.id });
            assert.deepEqual([disabled.entities, disabled.mentions, disabled.relations, disabled.quality.sourceLessRelations], [0, 0, 0, 3]);
        });
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});

test('完整统计超时后只返回授权范围的有界计数，不伪造质量分，人工取消不重试', async () => {
    const client = await getPgPool().connect();
    try {
        await client.query('BEGIN');
        let fail = 'counts';
        let fallbacks = 0;
        await runWithScopedSession({
            query(sql, params) {
                if (sql.includes('WITH scoped_relations') && fail === 'cancel') {
                    throw Object.assign(new Error('canceling statement due to user request'), { code: '57014' });
                }
                if ((fail === 'counts' && sql.includes('WITH scoped_relations')) ||
                    (fail === 'entity_total' && sql.includes('SELECT COUNT(*) AS count FROM (SELECT 1 FROM knowledge_entities')) ||
                    (fail === 'duplicates' && sql.includes('latest.embedding'))) {
                    throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
                }
                if (sql.includes(') bounded) AS entities')) fallbacks++;
                return client.query(sql, params);
            }
        }, async () => {
            const owner = await queryOne("INSERT INTO users (username, password_hash) VALUES (?, 'hash') RETURNING id", ['summary_timeout_' + Date.now()]);
            const doc = await queryOne("INSERT INTO knowledge_docs (user_id, name, status) VALUES (?, '测试资料', 'ready') RETURNING id", [owner.id]);
            const scope = { docId: doc.id };
            await execute(`INSERT INTO knowledge_entities (user_id, name, normalized_name, source_doc_id)
                SELECT ?, '名称' || n, '名称' || n, ? FROM generate_series(1, 10001) n`, [owner.id, doc.id]);
            await execute(`INSERT INTO knowledge_entity_mentions (user_id, entity_id, doc_id)
                SELECT user_id, id, ? FROM knowledge_entities WHERE user_id = ?`, [doc.id, owner.id]);
            const [a, b] = await query('SELECT id FROM knowledge_entities WHERE user_id = ? ORDER BY id LIMIT 2', [owner.id]);
            await execute(`INSERT INTO knowledge_relations (user_id, source_entity_id, target_entity_id, source_doc_id, status, source_state)
                VALUES (?, ?, ?, ?, 'active','active'), (?, ?, ?, ?, 'pending','active'), (?, ?, ?, ?, 'pending','inactive')`,
            [owner.id, a.id, b.id, doc.id, owner.id, b.id, a.id, doc.id, owner.id, a.id, b.id, doc.id]);
            // 批量插入 10001 条实体与提及后刷新事务内统计信息，避免未分析状态下 scoped EXISTS 误选嵌套全表扫描触发超时。
            await client.query('ANALYZE knowledge_entities, knowledge_entity_mentions');
            const summary = await getGraphSummary(owner, scope);
            assert.equal(summary.partial, true);
            assert.deepEqual(summary.capped, { entities: true, mentions: true, relations: false, pending: false });
            assert.deepEqual([summary.entities, summary.mentions, summary.relations, summary.pendingRelations], [10000, 10000, 1, 1]);
            assert.equal(summary.quality, null);
            assert.deepEqual(summary.topTypes, []);
            const denied = await getGraphSummary({ id: owner.id + 1, role: 'user' }, scope);
            assert.deepEqual([denied.doc, denied.entities, denied.relations, denied.pendingRelations, denied.mentions], [null, 0, 0, 0, 0]);
            fail = 'cancel';
            await assert.rejects(getGraphSummary(owner, scope), /due to user request/);
            fail = 'duplicates';
            const exact = await getGraphSummary(owner);
            assert.equal(exact.partial, true);
            assert.equal(exact.entities, 10001);
            assert.equal(exact.quality, null);
            assert.equal(fallbacks, 2);
            fail = 'entity_total';
            const page = await listEntities({ userId: owner.id, limit: 80 });
            assert.equal(page.data.length, 80);
            assert.equal(page.data[0].mention_count, 1);
            assert.equal(page.totalCapped, true);
            assert.equal(page.total, 240);
            fail = '';
            const recovered = await getGraphSummary(owner, scope);
            assert.equal(recovered.entities, 10001);
            assert.equal(recovered.quality.orphanEntities, 9999);
        });
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});
