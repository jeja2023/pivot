'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { query, queryOne, execute } = require('../server/db/client');
const { createKnowledgeArticle, createArticleDraftVersion, publishDocumentVersion, reviewDocumentVersion,
    submitDocumentVersionForReview, listProductDocumentsForUser } = require('../server/services/knowledge-content');
const { createKnowledgeTag, processKnowledgeDocument, setKnowledgeDocumentCollection, setKnowledgeDocumentEnabled, setKnowledgeDocumentTags } = require('../server/services/rag-documents');
const { enqueueKnowledgeSourceSync, runKnowledgeSourceSync, syncKnowledgeSource } = require('../server/services/knowledge-sources');
const { claimSyncRun } = require('../server/repositories/knowledge-source-sync-runs');
const { createKnowledgeIndexStage, discardKnowledgeIndexStage, swapKnowledgeIndexStage } = require('../server/services/rag-index-staging');
const { cancelWikiCompileRun, createWikiCompileRun, createWikiSpace, getWikiPage, publishWikiPage, runWikiCompile,
    retrieveWikiContext } = require('../server/services/knowledge-wiki');
const { createKnowledgeEvaluationCase, executeKnowledgeEvaluationRun, getKnowledgeEvaluationRun, getKnowledgeGapReport,
    startKnowledgeEvaluation, updateKnowledgeEvaluationCase } = require('../server/services/knowledge-evaluations');
const { materializeKnowledgeAnswerEvidence, isKnowledgeAnswerEvidenceCurrent } = require('../server/services/knowledge-answer-service');
const { confirmRelation, deleteRelation, getEntityGraph, indexKnowledgeGraphForChunks, rebuildGraphForDocument, updateEntity, updateRelation } = require('../server/services/knowledge-graph');
const { listKnowledgeGraphMergeAudits, mergeKnowledgeGraphEntities, revertKnowledgeGraphEntityMerge } = require('../server/services/knowledge-graph-merge');
const { upsertGraphClaimEvidence } = require('../server/services/knowledge-graph-facts');
const { extractKnowledgeGraph } = require('../server/services/knowledge-graph-extraction');
const { normalizeRetrievalScope } = require('../server/services/rag-index/retrieval-scope-builder');
const { listChatKnowledgeCatalog } = require('../server/repositories/knowledge');
const { resolveChatKnowledgeSelection } = require('../server/services/chat-knowledge-selection');

async function owner(name) {
    return queryOne(`INSERT INTO users (username, password_hash, role, status, created_at)
        VALUES (?, 'fixture', 'user', 'active', NOW()) RETURNING id, role, username`, [`kb_release_${name}`]);
}

function topic(user, name) {
    return queryOne(`INSERT INTO knowledge_collections (user_id, name, created_at, updated_at)
        VALUES (?, ?, NOW(), NOW()) RETURNING id`, [user.id, name]);
}

async function approve(user, version) {
    assert.ok(await submitDocumentVersionForReview({ versionId: version.id, actor: user, reviewerUserId: user.id }));
    assert.ok(await reviewDocumentVersion({ versionId: version.id, actor: user, approved: true }));
}

test('带空格标签在入库、聊天范围、目录过滤和缓存键中保持完整', async () => {
    const user = await owner('spaced_tags');
    const article = await createKnowledgeArticle({ user, title: '质量手册', content: '质量管理体系依据 ISO 9001 编制。' });
    await approve(user, article.version);
    await publishDocumentVersion({ versionId: article.version.id, actor: user });
    const docId = article.document.legacy_doc_id;
    await createKnowledgeTag({ userId: user.id, tag: 'ISO 9001' });
    assert.deepEqual(await setKnowledgeDocumentTags({ docId, userId: user.id, tags: ['ISO 9001'] }), ['ISO 9001']);
    for (const state of [{ ragScope: { tagNames: ['ISO 9001'] } }, { routeOverrides: { tagName: 'ISO 9001' } }]) {
        const { scope } = await resolveChatKnowledgeSelection(state, user);
        assert.deepEqual(scope.tagNames, ['ISO 9001']);
        assert.deepEqual((await listChatKnowledgeCatalog(user, scope)).map(row => Number(row.id)), [Number(docId)]);
    }
    assert.notEqual(normalizeRetrievalScope({ tagNames: ['甲,乙'] }).cacheKey, normalizeRetrievalScope({ tagNames: ['甲', '乙'] }).cacheKey);
});

test('Wiki 当前版本发布后拒绝旧候选，已发布内容与原文链接保持有效', async () => {
    const user = await owner('wiki_version_order');
    const collection = await topic(user, 'Wiki 发布顺序');
    const source = await createKnowledgeArticle({ user, title: '审批制度', content: '所有申请均需复核审批。', collectionId: collection.id });
    await approve(user, source.version);
    await publishDocumentVersion({ versionId: source.version.id, actor: user });
    const space = await queryOne(`INSERT INTO knowledge_wiki_spaces (owner_user_id, collection_id, name, status)
        VALUES (?, ?, '审批空间', 'active') RETURNING id`, [user.id, collection.id]);
    const [older, newer] = await query(`INSERT INTO knowledge_wiki_pages (space_id, slug, title, content_markdown, version_no, status)
        SELECT ?, 'approval-version-order', '审批综述 ' || n, '所有申请均需复核审批。', n, 'review'
        FROM generate_series(1, 2) n RETURNING id`, [space.id]);
    await execute(`INSERT INTO knowledge_wiki_page_sources (wiki_page_id, document_id, version_id, verified_status)
        SELECT id, ?, ?, 'verified' FROM knowledge_wiki_pages WHERE space_id = ?`, [source.document.id, source.version.id, space.id]);
    assert.ok(await publishWikiPage({ pageId: newer.id, user }));
    await assert.rejects(publishWikiPage({ pageId: older.id, user }), { status: 409, code: 'KNOWLEDGE_WIKI_VERSION_SUPERSEDED' });
    const states = await query('SELECT status FROM knowledge_wiki_pages WHERE space_id = ? ORDER BY version_no', [space.id]);
    assert.deepEqual(states.map(row => row.status), ['superseded', 'published']);
    assert.equal((await getWikiPage({ pageId: newer.id, user })).sources.length, 1);
});

test('图谱合并在别名超限时原子拒绝，整理别名后保留源实体身份', async () => {
    const user = await owner('graph_alias_capacity');
    const makeEntity = name => queryOne('INSERT INTO knowledge_entities (user_id, name, normalized_name) VALUES (?, ?, ?) RETURNING id', [user.id, name, name]);
    const source = await makeEntity('源实体');
    const target = await makeEntity('目标实体');
    const aliases = Array.from({ length: 20 }, (_, i) => `目标别名 ${i + 1}`);
    await updateEntity({ userId: user.id, entityId: source.id, patch: { aliases: ['源别名'] } });
    await updateEntity({ userId: user.id, entityId: target.id, patch: { aliases } });
    const input = { userId: user.id, sourceEntityId: source.id, targetEntityId: target.id };
    await assert.rejects(mergeKnowledgeGraphEntities(input), { status: 409, code: 'KNOWLEDGE_GRAPH_ALIAS_LIMIT' });
    assert.equal((await queryOne('SELECT deleted_at FROM knowledge_entities WHERE id = ?', [source.id])).deleted_at, null);
    await updateEntity({ userId: user.id, entityId: target.id, patch: { aliases: aliases.slice(0, 18) } });
    assert.ok(await mergeKnowledgeGraphEntities(input));
    const mapping = await query("SELECT alias FROM knowledge_entity_aliases WHERE entity_id = ? AND alias IN ('源实体', '源别名')", [target.id]);
    assert.deepEqual(new Set(mapping.map(row => row.alias)), new Set(['源实体', '源别名']));
});

test('同步来源保留稳定身份，执行中断后重新领取，未变化的原文件保留原资料', async () => {
    const user = await queryOne("SELECT id, role, username FROM users WHERE username = 'admin'");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-kb-sync-'));
    try {
        await fs.writeFile(path.join(dir, '材料.md'), '报销材料必须包含采购合同与验收回执。');
        const source = await queryOne(`INSERT INTO knowledge_sources (user_id,name,kind,config_json,status)
            VALUES (?, '资料目录','local_dir',?,'active') RETURNING id`, [user.id, JSON.stringify({ rootPath: dir, syncDeletes: true })]);
        const args = { sourceId: source.id, user };
        const queued = await Promise.all([enqueueKnowledgeSourceSync(args), enqueueKnowledgeSourceSync(args)]);
        assert.equal(queued[0].runId, queued[1].runId);
        const original = await claimSyncRun(queued[0].runId);
        await execute("UPDATE knowledge_source_sync_runs SET lease_until = NOW() - INTERVAL '1 second' WHERE id = ?", [original.id]);
        const jobs = [];
        const deps = { env: { KNOWLEDGE_LOCAL_SOURCE_ROOTS: dir }, async scheduleKnowledgeDocumentIndexing({ docId }) {
            jobs.push(docId);
            return { started: true };
        } };
        assert.equal((await runKnowledgeSourceSync({ runId: original.id, deps })).created, 1);
        await processKnowledgeDocument({ docId: jobs[0], userId: user.id, user });
        const repeated = await syncKnowledgeSource({ ...args, deps });
        assert.deepEqual([repeated.skipped, repeated.created, repeated.archived], [1, 0, 0]);
        const current = await queryOne('SELECT canonical_uri, lifecycle_status FROM knowledge_documents WHERE source_id = ?', [source.id]);
        assert.equal(current.canonical_uri, path.join(dir, '材料.md').replace(/\\/g, '/'));
        assert.equal(current.lifecycle_status, 'published');
        await execute("UPDATE knowledge_documents SET canonical_uri = 'uploads/knowledge_docs/历史路径.md' WHERE source_id = ?", [source.id]);
        const recovered = await syncKnowledgeSource({ ...args, deps });
        assert.deepEqual([recovered.identitiesRecovered, recovered.skipped, recovered.archived], [1, 1, 0]);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('网页来源同步汇报实际抓取完整性，发现式抓取不会归档原资料', async () => {
    const user = await queryOne("SELECT id, role, username FROM users WHERE username = 'admin'");
    const url = 'https://knowledge.example.invalid/policies/';
    const source = await queryOne(`INSERT INTO knowledge_sources (user_id,name,kind,config_json,status)
        VALUES (?, '网页政策', 'lan_http', ?, 'active') RETURNING id`,
    [user.id, JSON.stringify({ url, crawl: { maxPages: 1 }, syncDeletes: true })]);
    const items = [{ id: url, uri: url, title: '审批制度', content: '申请人填写审批材料。' }];
    const run = complete => syncKnowledgeSource({ sourceId: source.id, user, deps: {
        crawlKnowledgePages: async () => ({ items, complete }),
        scheduleKnowledgeDocumentIndexing: async () => ({ started: true })
    } });
    const partial = await run(false);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.scanComplete, false);
    assert.equal(partial.archived, 0);
    const completed = await run(true);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.scanComplete, true);
    assert.equal(completed.archived, 0);
    assert.equal(completed.deletionSupported, false);
});

test('图谱二跳优先返回尚未选中的关系，旧关系不抢占额度', async () => {
    const user = await owner('graph_depth');
    const article = await createKnowledgeArticle({ user, title: '图谱来源', content: '中心与六个业务节点关联，业务节点关联后续环节。' });
    await approve(user, article.version);
    await publishDocumentVersion({ versionId: article.version.id, actor: user });
    const doc = article.document.legacy_doc_id;
    const entity = name => queryOne(`INSERT INTO knowledge_entities (user_id, name, normalized_name, source_doc_id)
        VALUES (?, ?, ?, ?) RETURNING id`, [user.id, name, name, doc]);
    const root = await entity('中心');
    await execute('INSERT INTO knowledge_entity_mentions (user_id, entity_id, doc_id, chunk_id) VALUES (?, ?, ?, ?)', [user.id, root.id, doc, article.chunk.id]);
    const connect = (from, to, confidence) => execute(`INSERT INTO knowledge_relations (user_id, source_entity_id, target_entity_id,
        source_doc_id, source_chunk_id, confidence) VALUES (?, ?, ?, ?, ?, ?)`, [user.id, from, to, doc, article.chunk.id, confidence]);
    const endNodes = [];
    for (let i = 0; i < 6; i += 1) {
        const intermediate = await entity(`节点 ${i}`);
        const end = await entity(`后续 ${i}`);
        endNodes.push(Number(end.id));
        await connect(root.id, intermediate.id, 0.95);
        await connect(intermediate.id, end.id, 0.6);
    }
    const result = await getEntityGraph({ user, userId: user.id, entityId: root.id, depth: 2, limit: 10 });
    assert.equal(result.relations.length, 10);
    assert.equal(result.relations.filter(edge => endNodes.includes(Number(edge.target_entity_id))).length, 4);
    const retained = result.relations[0].id;
    await execute("UPDATE knowledge_relations SET frozen = TRUE, origin = 'manual' WHERE id = ?", [retained]);
    const stage = await createKnowledgeIndexStage({ doc: await queryOne('SELECT * FROM knowledge_docs WHERE id = ?', [doc]), userId: user.id });
    await execute("INSERT INTO knowledge_chunks (doc_id,content,chunk_index) VALUES (?, '新版原文', 0)", [stage.id]);
    await swapKnowledgeIndexStage({ docId: doc, stageId: stage.id, chunkCount: 1, userId: user.id });
    const relation = await queryOne('SELECT source_chunk_id, source_state FROM knowledge_relations WHERE id = ?', [retained]);
    assert.deepEqual(relation, { source_chunk_id: null, source_state: 'inactive' });
});

test('图谱合并可完整撤销，且不会覆盖合并之后的关系和来源变更', async () => {
    const user = await owner('graph_undo');
    const otherUser = await owner('graph_other');
    const article = await createKnowledgeArticle({ user, title: '图谱依据', content: '审核员与资料专员的职责相互独立。' });
    await approve(user, article.version);
    await publishDocumentVersion({ versionId: article.version.id, actor: user });
    const docId = article.document.legacy_doc_id;
    const entity = name => queryOne(`INSERT INTO knowledge_entities (user_id, name, normalized_name, source_doc_id)
        VALUES (?, ?, ?, ?) RETURNING id`, [user.id, name, name, docId]);
    const source = await entity('资料专员');
    const target = await entity('档案员');
    const subject = await entity('审批流程');
    const addRelation = (from, description) => queryOne(`INSERT INTO knowledge_relations (user_id, source_entity_id, target_entity_id,
        relation_type, source_doc_id, source_chunk_id, description, status)
        VALUES (?, ?, ?, 'responsible_for', ?, ?, ?, 'active') RETURNING id`, [user.id, from, subject.id, docId, article.chunk.id, description]);
    const edge = await addRelation(source.id, '原始关系');
    await upsertGraphClaimEvidence({ userId: user.id, sourceEntityId: source.id, targetEntityId: subject.id, relationType: 'responsible_for',
        legacyRelationId: edge.id, sourceDocId: docId, sourceChunkId: article.chunk.id, stance: 'contradicts',
        snippet: '审核员与资料专员的职责相互独立。', confidence: 0.8 });
    const pair = { userId: user.id, sourceEntityId: source.id, targetEntityId: target.id };
    assert.ok(await mergeKnowledgeGraphEntities(pair));
    const [audit] = await listKnowledgeGraphMergeAudits({ userId: user.id });
    assert.equal(audit.canRevert, true);
    assert.equal(await revertKnowledgeGraphEntityMerge({ userId: otherUser.id, auditId: audit.id }), null);
    assert.ok(await revertKnowledgeGraphEntityMerge({ userId: user.id, auditId: audit.id }));
    assert.deepEqual(await queryOne('SELECT source_entity_id, description FROM knowledge_relations WHERE id = ?', [edge.id]),
        { source_entity_id: source.id, description: '原始关系' });
    assert.deepEqual(await queryOne('SELECT stance, excerpt_text FROM knowledge_graph_claim_evidence WHERE legacy_relation_id = ?', [edge.id]),
        { stance: 'contradicts', excerpt_text: '审核员与资料专员的职责相互独立。' });

    assert.ok(await mergeKnowledgeGraphEntities(pair));
    const updatedAudit = (await listKnowledgeGraphMergeAudits({ userId: user.id })).find(item => item.id !== audit.id);
    await execute("UPDATE knowledge_relations SET description = '合并后人工校准' WHERE id = ?", [edge.id]);
    await assert.rejects(revertKnowledgeGraphEntityMerge({ userId: user.id, auditId: updatedAudit.id }), { status: 409 });
    assert.equal((await queryOne('SELECT description FROM knowledge_relations WHERE id = ?', [edge.id])).description, '合并后人工校准');
    await execute("UPDATE knowledge_relations SET description = '原始关系' WHERE id = ?", [edge.id]);
    await setKnowledgeDocumentEnabled({ docId, userId: user.id, enabled: false });
    await assert.rejects(revertKnowledgeGraphEntityMerge({ userId: user.id, auditId: updatedAudit.id }), { code: 'KNOWLEDGE_GRAPH_MERGE_CHANGED' });
});

test('法规图谱保留中文复合实体，识别条款行为并限制共现噪声', () => {
    const legal = extractKnowledgeGraph('《数据安全管理办法》适用于系统管理员。项目管理部门负责系统管理员培训。系统管理员应当保留审计日志。', 'legal');
    assert.ok(legal.entities.some(entity => entity.name === '项目管理部门' && entity.type === 'department'));
    assert.ok(legal.relations.some(edge => edge.relationType === 'applies_to' && edge.sourceName === '数据安全管理办法' && edge.targetName === '系统管理员'));
    assert.ok(legal.relations.some(edge => edge.relationType === 'requires' && edge.sourceName === '系统管理员' && edge.targetName === '保留审计日志'));
    assert.ok(!legal.relations.some(edge => edge.relationType === 'responsible_for' && edge.sourceName === '数据安全'));
    const weak = extractKnowledgeGraph('ALPHA BETA GAMMA DELTA EPSILON ZETA ETA THETA。另起一句 OMEGA。');
    assert.ok(weak.relations.length <= 4);
    assert.ok(!weak.relations.some(edge => [edge.sourceName, edge.targetName].includes('OMEGA')));
});

test('合并重复关系时人工反证仍有完整原文与规范关系引用，并可准确撤销', async () => {
    const user = await owner('graph_duplicate_claim');
    const article = await createKnowledgeArticle({ user, title: '流程证据', content: '审批专员负责审批流程。资料专员负责审批流程。' });
    await approve(user, article.version);
    await publishDocumentVersion({ versionId: article.version.id, actor: user });
    const docId = article.document.legacy_doc_id;
    await indexKnowledgeGraphForChunks({ userId: user.id, docId, chunks: [{ chunkId: article.chunk.id, content: '审批专员负责审批流程。资料专员负责审批流程。' }] });
    const entities = await query('SELECT id, name FROM knowledge_entities WHERE user_id = ?', [user.id]);
    const source = entities.find(row => row.name === '审批专员');
    const target = entities.find(row => row.name === '资料专员');
    const edges = await query("SELECT * FROM knowledge_relations WHERE user_id = ? AND relation_type = 'responsible_for'", [user.id]);
    const sourceEdge = edges.find(row => row.source_entity_id === source.id);
    const targetEdge = edges.find(row => row.source_entity_id === target.id);
    await updateRelation({ userId: user.id, relationId: sourceEdge.id, patch: { stance: 'contradicts', description: '人工核对，该角色仅负责资料收集。', confidence: 0.9 } });
    await mergeKnowledgeGraphEntities({ userId: user.id, sourceEntityId: source.id, targetEntityId: target.id });
    const kept = await queryOne('SELECT status, frozen, description FROM knowledge_relations WHERE id = ?', [targetEdge.id]);
    assert.deepEqual(kept, { status: 'pending', frozen: true, description: '人工核对，该角色仅负责资料收集。' });
    const mergedEvidence = await queryOne(`SELECT evidence.stance, evidence.excerpt_text, claim.status AS claim_status
        FROM knowledge_graph_claim_evidence evidence JOIN knowledge_graph_claims claim ON claim.id = evidence.claim_id
        WHERE evidence.legacy_relation_id = ?`, [targetEdge.id]);
    assert.deepEqual(mergedEvidence, { stance: 'contradicts', excerpt_text: kept.description, claim_status: 'pending' });
    const [audit] = await listKnowledgeGraphMergeAudits({ userId: user.id });
    assert.ok(await revertKnowledgeGraphEntityMerge({ userId: user.id, auditId: audit.id }));
    assert.ok(await queryOne('SELECT id FROM knowledge_relations WHERE id = ?', [sourceEdge.id]));
    assert.equal((await queryOne('SELECT stance FROM knowledge_graph_claim_evidence WHERE legacy_relation_id = ?', [targetEdge.id])).stance, 'supports');
});

test('重新抽取沿用合并别名，保留人工反证和已删除关系', async () => {
    const user = await owner('graph_manual');
    const content = '资料专员负责审批流程。档案员负责审批流程。项目管理部门负责实施方案。';
    const article = await createKnowledgeArticle({ user, title: '人工图谱治理', content });
    await approve(user, article.version);
    await publishDocumentVersion({ versionId: article.version.id, actor: user });
    const docId = article.document.legacy_doc_id;
    const chunks = [{ chunkId: article.chunk.id, content }];
    assert.ok((await indexKnowledgeGraphForChunks({ userId: user.id, docId, chunks })).relations >= 3);
    const entity = name => queryOne('SELECT * FROM knowledge_entities WHERE user_id = ? AND name = ?', [user.id, name]);
    const [source, target, department, approval] = await Promise.all([
        entity('档案员'), entity('资料专员'), entity('项目管理部门'), entity('审批流程')
    ]);
    assert.ok(source && target && department && approval);
    await mergeKnowledgeGraphEntities({ userId: user.id, sourceEntityId: source.id, targetEntityId: target.id });
    const approvedRelation = await queryOne(`SELECT id FROM knowledge_relations WHERE source_doc_id = ?
        AND source_entity_id = ? AND target_entity_id = ? AND relation_type = 'responsible_for' AND status <> 'deleted'`,
    [docId, target.id, approval.id]);
    const depRelation = await queryOne(`SELECT id FROM knowledge_relations WHERE source_doc_id = ?
        AND source_entity_id = ? AND relation_type = 'responsible_for' AND status <> 'deleted'`, [docId, department.id]);
    const reviewed = await updateRelation({ userId: user.id, relationId: approvedRelation.id,
        patch: { stance: 'contradicts', confidence: 0.95, status: 'active', description: '仅复核，无审批权限' } });
    assert.equal(reviewed.status, 'pending');
    assert.equal(await confirmRelation({ userId: user.id, relationId: reviewed.id }), null);
    assert.equal(await deleteRelation({ userId: user.id, relationId: depRelation.id }), true);
    await indexKnowledgeGraphForChunks({ userId: user.id, docId, chunks });
    assert.ok((await entity('档案员')).deleted_at);
    const contradiction = await queryOne(`SELECT stance, excerpt_text FROM knowledge_graph_claim_evidence
        WHERE legacy_relation_id = ? AND source_state = 'active'`, [reviewed.id]);
    assert.deepEqual(contradiction, { stance: 'contradicts', excerpt_text: '仅复核，无审批权限' });
    await rebuildGraphForDocument({ userId: user.id, docId });
    const after = await query(`SELECT id, status FROM knowledge_relations WHERE source_doc_id = ?
        AND relation_type = 'responsible_for' ORDER BY id`, [docId]);
    assert.ok(after.some(row => row.id === reviewed.id && row.status === 'pending'));
    assert.ok(after.some(row => row.id === depRelation.id && row.status === 'deleted'));
    assert.ok(after.every(row => row.status !== 'active'));
    assert.deepEqual(await queryOne(`SELECT stance, excerpt_text FROM knowledge_graph_claim_evidence
        WHERE legacy_relation_id = ? AND source_state = 'active'`, [reviewed.id]), contradiction);
});

test('原子索引提交失败后，旧分块和对应引用仍可读取', async () => {
    const user = await owner('index');
    const article = await createKnowledgeArticle({ user, title: '差旅资料', content: '本轮仍应读取原始的审批条件。' });
    await approve(user, article.version);
    await publishDocumentVersion({ versionId: article.version.id, actor: user });
    const doc = await queryOne('SELECT * FROM knowledge_docs WHERE id = ?', [article.document.legacy_doc_id]);
    const stage = await createKnowledgeIndexStage({ doc, userId: user.id });
    await execute("INSERT INTO knowledge_chunks (doc_id,content,chunk_index) VALUES (?, '待提交的新内容', 0)", [stage.id]);
    await assert.rejects(swapKnowledgeIndexStage({ docId: doc.id, stageId: stage.id, chunkCount: 1, userId: user.id,
        enqueueLifecycle() { throw new Error('注入投影写入失败'); } }), /注入投影写入失败/);
    assert.ok(await queryOne('SELECT id FROM knowledge_chunks WHERE doc_id = ? AND id = ?', [doc.id, article.chunk.id]));
    assert.ok(await queryOne('SELECT id FROM knowledge_citations WHERE citation_key = ? AND legacy_chunk_id = ?', [article.citationKey, article.chunk.id]));
    await discardKnowledgeIndexStage(stage.id);
});

test('人工文章结构化索引包含尾部段落，版本发布与专题移动保持一致', async () => {
    const user = await owner('versions');
    const [before, after] = [await topic(user, '旧专题'), await topic(user, '新专题')];
    const article = await createKnowledgeArticle({ user, collectionId: before.id, title: '原名称', content: '首版内容。' });
    const make = (title, content) => createArticleDraftVersion({ documentId: article.document.id, actor: user, title, content });
    const old = await make('旧标题', '旧版内容。');
    const latest = await make('新标题', `# 准备材料\n${'提交采购清单与验收证明。'.repeat(150)}\n\n# 最终核验\n核验编号为 QZKP-746。`);
    await approve(user, old.version);
    await approve(user, latest.version);
    await publishDocumentVersion({ versionId: latest.version.id, actor: user });
    await assert.rejects(publishDocumentVersion({ versionId: old.version.id, actor: user }), { code: 'KNOWLEDGE_VERSION_SUPERSEDED' });
    const chunks = await query('SELECT content FROM knowledge_chunks WHERE doc_id = ? ORDER BY chunk_index', [latest.version.legacy_doc_id]);
    assert.ok(chunks.length > 1);
    assert.match(chunks.at(-1).content, /QZKP-746/);
    await setKnowledgeDocumentCollection({ docId: latest.version.legacy_doc_id, userId: user.id, collectionId: after.id });
    const current = await queryOne('SELECT title, collection_id FROM knowledge_documents WHERE id = ?', [article.document.id]);
    assert.equal(current.title, '新标题');
    assert.equal(Number(current.collection_id), Number(after.id));
    const first = await listProductDocumentsForUser(user, { limit: 1, search: '新标', lifecycleStatus: 'published' });
    assert.equal(first.data.length, 1);
    const match = { chunkId: latest.chunk.id, selected: true, score: 1 };
    const scope = { collectionId: after.id };
    const evidence = await materializeKnowledgeAnswerEvidence({ selected: [match], retrievalModes: [] }, user, scope);
    assert.equal(await isKnowledgeAnswerEvidenceCurrent(evidence, user, scope), true);
    await setKnowledgeDocumentCollection({ docId: latest.version.legacy_doc_id, userId: user.id, collectionId: before.id });
    assert.equal(await isKnowledgeAnswerEvidenceCurrent(evidence, user, scope), false);
    const documentScope = { docIds: [latest.version.legacy_doc_id] };
    const other = await createKnowledgeArticle({ user, collectionId: before.id, title: '不在本轮的专题资料', content: '核验编号为 QZKP-746。' });
    await approve(user, other.version);
    await publishDocumentVersion({ versionId: other.version.id, actor: user });
    const repository = require('../server/repositories/knowledge');
    const catalog = await repository.listChatKnowledgeCatalog(user, documentScope);
    assert.deepEqual(catalog.map(row => Number(row.id)), [Number(latest.version.legacy_doc_id)]);
    const chunksInScope = await repository.readSourceChunks([latest.chunk.id, other.chunk.id], user, documentScope);
    assert.deepEqual(chunksInScope.map(row => Number(row.doc_id)), [Number(latest.version.legacy_doc_id)]);
    const { normalizeRetrievalScope } = require('../server/services/rag-index/retrieval-scope-builder');
    assert.notEqual(normalizeRetrievalScope(documentScope).cacheKey, normalizeRetrievalScope({ docIds: [other.version.legacy_doc_id] }).cacheKey);
});

test('Wiki 编译取消后，迟到的响应不能创建页面或覆写终态', async () => {
    const user = await owner('wiki');
    const collection = await topic(user, '资料专题');
    const articles = [];
    for (const title of ['差旅发票', '差旅时限']) {
        const article = await createKnowledgeArticle({ user, collectionId: collection.id, title, content: `${title}须由申请人核对。` });
        await approve(user, article.version);
        await publishDocumentVersion({ versionId: article.version.id, actor: user });
        articles.push(article);
    }
    const space = await createWikiSpace({ user, collectionId: collection.id, name: '报销规则' });
    const model = { name: '合成编译模型' };
    const create = () => createWikiCompileRun({ spaceId: space.id, user, modelRef: 'fixture' }, { getAccessibleModelAsync: async () => model });
    const response = { content: JSON.stringify({ pages: [{ slug: 'travel', pageType: 'topic', title: '差旅报销', markdown: '## 核验\n应核验发票和时限。',
        claims: [{ sectionAnchor: '核验', statement: '应核验发票和时限。', sourceRefs: articles.map(item => ({ documentId: item.document.id,
            versionId: item.version.id, blockId: item.block.id, chunkId: item.chunk.id, supportType: 'supports' })) }] }] }) };
    const job = await create();
    const createDeferred = () => {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    };
    const entered = createDeferred();
    const delayed = createDeferred();
    const running = runWikiCompile({ runId: job.run.id, user }, { modelCfg: model, callModelTextWithBudget() { entered.resolve(); return delayed.promise; } });
    await Promise.race([entered.promise, running]);
    assert.equal((await cancelWikiCompileRun({ runId: job.run.id, user })).status, 'cancelled');
    delayed.resolve(response);
    await assert.rejects(running);
    assert.equal((await queryOne('SELECT status FROM knowledge_wiki_compile_runs WHERE id = ?', [job.run.id])).status, 'cancelled');
    assert.equal((await query('SELECT id FROM knowledge_wiki_pages WHERE space_id = ?', [space.id])).length, 0);

    const next = await create();
    const duplicate = await create();
    assert.equal(duplicate.run.id, next.run.id);
    const result = await runWikiCompile({ runId: next.run.id, user }, { modelCfg: model, callModelTextWithBudget: async () => response });
    const pageId = result.pages[0].id;
    assert.ok(await publishWikiPage({ pageId, user }));
    assert.equal((await retrieveWikiContext({ user, queryText: '差旅报销', scope: { collectionId: collection.id } })).pages.length, 1);
    assert.equal((await retrieveWikiContext({ user, queryText: '差旅报销', scope: { tagNames: ['其他标签'] } })).pages.length, 0);
    assert.equal((await retrieveWikiContext({ user, queryText: '差旅报销', scope: { docIds: [articles[0].document.legacy_doc_id] } })).pages.length, 0);
    await execute("UPDATE knowledge_collections SET scope = 'shared', allowed_user_ids = ? WHERE id = ?", [String((await owner('wiki_reader')).id), collection.id]);
    const reader = await queryOne("SELECT id, username, role FROM users WHERE username = 'kb_release_wiki_reader'");
    await execute("UPDATE knowledge_wiki_spaces SET scope = 'shared', allowed_user_ids = ? WHERE id = ?", [String(reader.id), space.id]);
    const wiki = require('../server/services/knowledge-wiki');
    assert.deepEqual(await wiki.listWikiSpaces(reader), []);
    assert.equal(await wiki.listWikiCompileRuns({ spaceId: space.id, user: reader }), null);
    assert.equal(await wiki.getWikiMetrics({ spaceId: space.id, user: reader }), null);
    assert.equal(await wiki.getWikiCompileReadiness({ spaceId: space.id, user: reader }), null);
    assert.equal(await getWikiPage({ pageId, user: reader }), null);
    const admin = await queryOne("SELECT id, role, username FROM users WHERE username = 'admin'");
    const { updateKnowledgeCollectionSharing } = require('../server/services/rag-documents');
    await assert.rejects(updateKnowledgeCollectionSharing({ collectionId: collection.id, user: admin, body: { scope: 'shared' } }), { status: 400 });
    const reset = await updateKnowledgeCollectionSharing({ collectionId: collection.id, user: admin, body: { scope: 'personal', allowedUserIds: [reader.id] } });
    assert.deepEqual([reset.scope, reset.allowed_user_ids], ['personal', '']);
    assert.ok(await wiki.getWikiMetrics({ spaceId: space.id, user: admin }));
    await setKnowledgeDocumentEnabled({ docId: articles[1].document.legacy_doc_id, userId: user.id, enabled: false });
    assert.equal(await getWikiPage({ pageId, user }), null);
});

test('评测重启后复用已持久结果与用例快照，未测量项保持空值', async () => {
    const user = await owner('eval');
    const first = await createKnowledgeEvaluationCase(user, { name: '原始标注', query: '已有测试问题', expectedNoAnswer: true });
    const second = await createKnowledgeEvaluationCase(user, { name: '未标注用例', query: '仅作检索基线' });
    const run = await startKnowledgeEvaluation(user, { caseIds: [first.id, second.id] });
    await updateKnowledgeEvaluationCase(user, first.id, { name: '改名后的标注' });
    await execute("UPDATE knowledge_eval_runs SET status = 'running', lease_until = NOW() - INTERVAL '1 second' WHERE id = ?", [run.id]);
    await execute(`INSERT INTO knowledge_eval_results (run_id, case_id, metrics_json, case_snapshot, status)
        VALUES (?, ?, ?, ?::jsonb, 'completed')`, [run.id, first.id, JSON.stringify({ retrievalAbstentionCorrect: true }), JSON.stringify(first)]);
    const observed = [];
    await executeKnowledgeEvaluationRun(run.id, { debugRetrieveContext: async (_id, text) => {
        observed.push(text);
        return { matches: [], injectedContext: '', ranking: { mode: 'no_candidates' } };
    } });
    const detail = await getKnowledgeEvaluationRun(user.id, run.id);
    assert.deepEqual(observed, [second.query]);
    assert.equal(detail.summary.completed, 2);
    assert.equal(detail.summary.abstentionAccuracy, null);
    assert.equal(detail.summary.retrievalAbstentionAccuracy, 1);
    assert.equal(detail.results[0].name, '原始标注');
    assert.equal((await getKnowledgeGapReport(user.id)).missedCases.length, 0);
});
