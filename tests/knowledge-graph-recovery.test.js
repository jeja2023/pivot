'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { queryOne, query, execute, transaction } = require('../server/db/client');
const { createKnowledgeDocumentFromUpload, processKnowledgeDocument } = require('../server/services/rag-documents');
const { invalidateKnowledgeGraphSources, indexKnowledgeGraphForChunks, rebuildGraphForDocument } = require('../server/services/knowledge-graph');
const { runWithScopedSession } = require('../server/db/scoped-session');
const { attachGraphRepairStatus } = require('../server/repositories/knowledge-graph-repair');
const { handleKnowledgeSourceLifecycleEvent } = require('../server/services/knowledge-source-lifecycle');
const { listDuplicateKnowledgeDocuments } = require('../server/services/rag-document-quality');
const { listProblemDocuments } = require('../server/repositories/knowledge');

async function owner(t) {
    const user = await queryOne("INSERT INTO users (username,password_hash) VALUES (?, 'fixture') RETURNING id",
        ['graph_recovery_' + Date.now() + '_' + process.pid]);
    t.after(async () => {
        await execute('DELETE FROM rag_feedback WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM knowledge_docs WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    });
    return user.id;
}

test('图谱批次失败后正文仍可用，只有当前版本和有效领取者能完成补建', async t => {
    const userId = await owner(t);
    const file = path.join(os.tmpdir(), 'graph-recovery-' + process.pid + '.txt');
    await fs.writeFile(file, '运维中心负责测试平台。测试平台依赖知识系统。');
    const { docId } = await createKnowledgeDocumentFromUpload({ userId, file: { path: file, originalname: '制度.txt' } });
    // 在隔离库中模拟写入提及时发生语句超时，校验批次前半段的实体也被回滚。
    await execute(`CREATE FUNCTION fail_graph_mention() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = '57014'; END $$`);
    await execute('CREATE TRIGGER fail_graph_mention BEFORE INSERT ON knowledge_entity_mentions FOR EACH ROW EXECUTE FUNCTION fail_graph_mention()');
    let result;
    try {
        result = await processKnowledgeDocument({ userId, docId });
    } finally {
        await execute('DROP TRIGGER fail_graph_mention ON knowledge_entity_mentions');
        await execute('DROP FUNCTION fail_graph_mention()');
    }
    assert.equal(result.graphStatus, 'pending');
    assert.equal(result.degraded, true);
    assert.equal(await queryOne('SELECT id FROM knowledge_entities WHERE user_id = ?', [userId]), null);
    const snapshot = async () => query('SELECT id, block_id FROM knowledge_chunks WHERE doc_id = ? ORDER BY id', [docId]);
    const before = await snapshot();
    assert.ok(before.length && before[0].block_id);
    const status = async () => {
        const doc = await queryOne('SELECT * FROM knowledge_docs WHERE id = ?', [docId]);
        await attachGraphRepairStatus([doc]);
        return doc.graph_repair_status;
    };
    assert.equal(await status(), 'pending');
    assert.equal(await runWithScopedSession({ query() {
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    } }, async () => {
        const doc = { id: docId, user_id: userId, product_document_id: result.projection.documentId, status: 'ready' };
        await attachGraphRepairStatus([doc]);
        return doc.graph_repair_status;
    }), 'unknown');
    const event = await queryOne(`UPDATE knowledge_source_lifecycle_outbox SET status='claimed',locked_by='worker'
        WHERE event_type='graph_repair' AND legacy_doc_id = ? AND status='pending' RETURNING *`, [docId]);
    const run = overrides => handleKnowledgeSourceLifecycleEvent({ ...event, ...overrides });
    assert.deepEqual(await run({ locked_by: 'previous' }), { repaired: false });
    assert.deepEqual(await run({ payload: { versionId: Number(result.projection.versionId) + 1 } }), { repaired: false });
    await execute('UPDATE knowledge_docs SET is_enabled=0 WHERE id=?', [docId]);
    assert.deepEqual(await run({}), { repaired: false });
    await execute('UPDATE knowledge_docs SET is_enabled=1 WHERE id=?', [docId]);
    assert.equal(await status(), 'pending');
    assert.deepEqual(await run({}), { repaired: true });
    assert.deepEqual(await run({}), { repaired: false });
    assert.equal(await status(), undefined);
    assert.deepEqual(await snapshot(), before);
    assert.ok(await queryOne("SELECT id FROM knowledge_relations WHERE source_doc_id = ? AND relation_type = 'responsible_for'", [docId]));
    await execute("UPDATE knowledge_source_lifecycle_outbox SET status='failed' WHERE id=?", [event.id]);
    assert.equal(await status(), 'failed');
    assert.equal(await rebuildGraphForDocument({ docId, userId: userId + 1 }), null);
    await rebuildGraphForDocument({ docId, userId });
    assert.equal(await status(), undefined);
    assert.deepEqual(await snapshot(), before);
});

test('自动补建跨页读取完整分块，索引迁移可重复执行并保留双向有序索引', async t => {
    const userId = await owner(t);
    const migration = require('../server/db/migrations').find(item => item.id === '202612160001_knowledge_graph_traversal');
    await transaction(async trx => {
        await migration.upPg(trx);
        const settings = await trx.queryOne("SELECT current_setting('lock_timeout') AS timeout");
        assert.equal(settings.timeout, '5s');
        const indexes = await trx.query(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()
            AND tablename = 'knowledge_graph_claims' AND indexname IN ('idx_kg_claims_source_rank', 'idx_kg_claims_target_rank')`);
        assert.equal(indexes.length, 2);
    });
    const doc = await queryOne("INSERT INTO knowledge_docs(user_id,name,status,chunk_count) VALUES (?, '分页', 'ready',101) RETURNING id", [userId]);
    await execute(`INSERT INTO knowledge_chunks (doc_id, content, chunk_index)
        SELECT ?, 'DEPT' || n || '负责FLOW' || n || '。', n FROM generate_series(1, 101) n`, [doc.id]);
    const result = await rebuildGraphForDocument({ userId, docId: doc.id });
    assert.equal(result.relations, 101);
    assert.equal((await queryOne("SELECT COUNT(*) AS n FROM knowledge_graph_claim_evidence WHERE source_doc_id=? AND source_state='active'", [doc.id])).n, 101);
});

test('证据重算超时使失效事务整体回滚，重放也能修复已失效却未重算的旧数据', async t => {
    const userId = await owner(t);
    const doc = await queryOne("INSERT INTO knowledge_docs(user_id,name,status) VALUES (?, '资料', 'ready') RETURNING id", [userId]);
    const content = '运维中心负责测试平台。';
    const chunk = await queryOne('INSERT INTO knowledge_chunks (doc_id,content) VALUES (?,?) RETURNING id', [doc.id, content]);
    await indexKnowledgeGraphForChunks({ userId, docId: doc.id, chunks: [{ chunkId: chunk.id, content }] });
    const state = () => queryOne(`SELECT c.evidence_count, c.status, e.source_state, r.source_state AS relation_state
        FROM knowledge_graph_claims c JOIN knowledge_graph_claim_evidence e ON e.claim_id = c.id
        JOIN knowledge_relations r ON r.id = e.legacy_relation_id WHERE e.source_doc_id = ? LIMIT 1`, [doc.id]);
    const initial = await state();
    assert.equal(initial.evidence_count, 1);
    const target = { userId, docId: doc.id, reason: 'source_disabled' };
    assert.ok((await invalidateKnowledgeGraphSources(target, { lifecycle: true })).skipped);
    await execute('UPDATE knowledge_docs SET is_enabled=0 WHERE id=?', [doc.id]);
    await assert.rejects(invalidateKnowledgeGraphSources(target, {
        transaction: (fn, options) => transaction(trx => fn({
            ...trx,
            async query(sql, params) {
                if (sql.includes('UPDATE knowledge_graph_claims claim')) {
                    await trx.execute('SET LOCAL statement_timeout = 20');
                    await trx.query('SELECT pg_sleep(0.3)');
                }
                return trx.query(sql, params);
            }
        }), options)
    }), { code: '57014' });
    assert.deepEqual(await state(), initial);
    await execute("UPDATE knowledge_graph_claim_evidence SET source_state='inactive' WHERE source_doc_id=?", [doc.id]);
    await invalidateKnowledgeGraphSources(target);
    assert.deepEqual(await state(), { evidence_count: 0, status: 'deleted', source_state: 'inactive', relation_state: 'inactive' });
});

test('质量检查按同名资料汇总反馈，重复预览截断但总数准确且排除暂存和未完成记录', async t => {
    const userId = await owner(t);
    const docs = await query(`INSERT INTO knowledge_docs(user_id,name,status,source_hash,chunk_count)
        SELECT ?, '同名文件', 'ready', 'fixture', 1 FROM generate_series(1, 26) RETURNING id`, [userId]);
    await execute("UPDATE knowledge_docs SET status='processing' WHERE id=?", [docs[0].id]);
    await execute('UPDATE knowledge_docs SET index_stage_of=? WHERE id=?', [docs[2].id, docs[1].id]);
    await execute(`INSERT INTO rag_feedback(user_id,doc_name,query,helpful)
        SELECT ?, '同名文件','问题', CASE WHEN n=1 THEN 1 ELSE 0 END FROM generate_series(1,40) n`, [userId]);
    const problems = await listProblemDocuments(userId);
    assert.equal(problems.length, 12);
    assert.ok(problems.every(row => row.helpful === 1 && row.unhelpful === 39));
    const { groups } = await listDuplicateKnowledgeDocuments(userId);
    assert.equal(groups[0].count, 24);
    assert.equal(groups[0].documents.length, 20);
    assert.equal(groups[0].truncated, true);
    assert.ok(groups[0].documents.every(row => row.id > docs[1].id));
});
