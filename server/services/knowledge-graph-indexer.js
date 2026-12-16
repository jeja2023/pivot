'use strict';

// 图谱索引的写路径独立于查询/治理服务。每份文档最多以三类批量 SQL 写入
// 实体、mention 和关系，避免逐实体/逐关系往返放大索引时延。
const { query, execute } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { detectDocType } = require('./rag-chunker');
const { extractKnowledgeGraph, normalizeEntityName, relationStatusForConfidence } = require('./knowledge-graph-extraction');
const { normalizeGraphRelationType } = require('./knowledge-graph-ontology');
const { syncKnowledgeEntityAliasBatch } = require('./knowledge-entity-resolution');
const { upsertIndexedGraphEvidence } = require('./knowledge-graph-facts');
const knowledgeRepository = require('../repositories/knowledge');

const EXTRACTOR_VERSION = 'rule-heuristic-v2';
const SQL_BATCH_SIZE = 250;

function entityKey(name) {
    return normalizeEntityName(name);
}

async function resolveManualAliases(userId, names, deps) {
    const rows = await (deps.query || query)(`SELECT alias.normalized_alias, entity.*
        FROM knowledge_entity_aliases alias JOIN knowledge_entities entity ON entity.id = alias.entity_id
          AND entity.user_id = alias.user_id AND entity.deleted_at IS NULL
        WHERE alias.user_id = ? AND alias.source_kind = 'manual' AND alias.approved_at IS NOT NULL AND alias.normalized_alias = ANY(?::text[])
          AND NOT EXISTS (SELECT 1 FROM knowledge_entities canonical WHERE canonical.user_id = alias.user_id
              AND canonical.normalized_name = alias.normalized_alias AND canonical.deleted_at IS NULL)`, [userId, names]);
    return new Map(rows.map(row => [row.normalized_alias, row]));
}

async function bulkUpsertEntities(entities, { userId, docId, signal }, deps = {}) {
    if (!entities.length) return [];
    const now = getBeijingTimestamp();
    const runner = deps.query || query;
    const rows = [];
    for (let index = 0; index < entities.length; index += SQL_BATCH_SIZE) {
        signal?.throwIfAborted();
        const batch = entities.slice(index, index + SQL_BATCH_SIZE);
        const batchRows = await runner(`
            INSERT INTO knowledge_entities (
                user_id, name, normalized_name, type, description, confidence, source_doc_id,
                origin, evidence_count, last_evidence_at, created_at, updated_at
            ) VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?, \'auto\', 0, ?, ?, ?)').join(', ')}
            ON CONFLICT(user_id, normalized_name) DO UPDATE SET
                name = CASE WHEN knowledge_entities.frozen THEN knowledge_entities.name
                    WHEN LENGTH(EXCLUDED.name) > LENGTH(knowledge_entities.name) THEN EXCLUDED.name ELSE knowledge_entities.name END,
                type = CASE WHEN knowledge_entities.frozen THEN knowledge_entities.type
                    WHEN knowledge_entities.type = 'concept' THEN EXCLUDED.type ELSE knowledge_entities.type END,
                confidence = CASE WHEN knowledge_entities.frozen THEN knowledge_entities.confidence
                    ELSE GREATEST(knowledge_entities.confidence, EXCLUDED.confidence) END,
                origin = CASE WHEN knowledge_entities.origin = 'manual' THEN 'manual' ELSE EXCLUDED.origin END,
                updated_at = EXCLUDED.updated_at, deleted_at = NULL
            RETURNING *
        `, batch.flatMap(entity => [
            userId, entity.name, entity.normalizedName, entity.type, '', entity.confidence, docId, now, now, now
        ]));
        await syncKnowledgeEntityAliasBatch(batchRows || [], deps);
        rows.push(...(batchRows || []));
    }
    return rows;
}

async function loadManuallyRejectedRelations(userId, docId, deps) {
    const rows = await (deps.query || query)(`
        SELECT relation.source_entity_id, relation.target_entity_id, relation.relation_type
        FROM knowledge_docs doc JOIN knowledge_relations relation ON relation.source_doc_id = COALESCE(doc.index_stage_of, doc.id)
        WHERE doc.id = ? AND doc.user_id = ? AND relation.user_id = ?
          AND (relation.status = 'deleted' AND relation.origin = 'manual' OR EXISTS (
              SELECT 1 FROM knowledge_graph_claim_evidence evidence
              WHERE evidence.legacy_relation_id = relation.id AND evidence.user_id = relation.user_id
                AND evidence.stance = 'contradicts' AND evidence.extraction_method = 'manual' AND evidence.source_state <> 'rejected'
          ))
    `, [docId, userId, userId]);
    return new Set(rows.map(row => `${row.source_entity_id}:${row.target_entity_id}:${row.relation_type}`));
}

async function bulkRecordMentions(mentions, deps, signal) {
    if (!mentions.length) return 0;
    const now = getBeijingTimestamp();
    const exec = deps.execute || execute;
    let total = 0;
    for (let index = 0; index < mentions.length; index += SQL_BATCH_SIZE) {
        signal?.throwIfAborted();
        const batch = mentions.slice(index, index + SQL_BATCH_SIZE);
        total += Number(await exec(`
            INSERT INTO knowledge_entity_mentions (
                user_id, entity_id, doc_id, chunk_id, snippet, source_state, extractor_version, created_at, updated_at
            ) VALUES ${batch.map(() => '(?, ?, ?, ?, ?, \'active\', ?, ?, ?)').join(', ')}
            ON CONFLICT(entity_id, chunk_id) DO UPDATE
            SET doc_id = EXCLUDED.doc_id, snippet = EXCLUDED.snippet, source_state = 'active',
                extractor_version = EXCLUDED.extractor_version, updated_at = EXCLUDED.updated_at
        `, batch.flatMap(mention => [
            mention.userId, mention.entityId, mention.docId, mention.chunkId, mention.snippet.slice(0, 500), EXTRACTOR_VERSION, now, now
        ])) || 0);
    }
    return total;
}

async function bulkUpsertRelations(relations, deps, signal) {
    if (!relations.length) return [];
    const now = getBeijingTimestamp();
    const runner = deps.query || query;
    const rows = [];
    for (let index = 0; index < relations.length; index += SQL_BATCH_SIZE) {
        signal?.throwIfAborted();
        const batch = relations.slice(index, index + SQL_BATCH_SIZE);
        const batchRows = await runner(`
            INSERT INTO knowledge_relations (
                user_id, source_entity_id, target_entity_id, relation_type, description, confidence,
                source_doc_id, source_chunk_id, status, origin, source_state, extractor_version,
                last_evidence_at, created_at, updated_at
            ) VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'active\', ?, ?, ?, ?)').join(', ')}
            ON CONFLICT(user_id, source_entity_id, target_entity_id, relation_type, source_chunk_id) DO UPDATE SET
                description = CASE WHEN knowledge_relations.frozen OR EXCLUDED.description = ''
                    THEN knowledge_relations.description ELSE EXCLUDED.description END,
                confidence = CASE WHEN knowledge_relations.frozen THEN knowledge_relations.confidence
                    ELSE GREATEST(knowledge_relations.confidence, EXCLUDED.confidence) END,
                origin = CASE WHEN knowledge_relations.origin = 'manual' THEN 'manual' ELSE EXCLUDED.origin END,
                source_state = 'active', extractor_version = EXCLUDED.extractor_version,
                last_evidence_at = EXCLUDED.last_evidence_at,
                status = CASE WHEN knowledge_relations.frozen OR knowledge_relations.status = 'active' THEN knowledge_relations.status ELSE EXCLUDED.status END,
                updated_at = EXCLUDED.updated_at
            WHERE knowledge_relations.status <> 'deleted' AND NOT knowledge_relations.frozen
            RETURNING *
        `, batch.flatMap(relation => [
            relation.userId, relation.sourceEntityId, relation.targetEntityId, relation.relationType, relation.description,
            relation.confidence, relation.docId, relation.chunkId, relationStatusForConfidence(relation.confidence), relation.origin,
            EXTRACTOR_VERSION, now, now, now
        ]));
        rows.push(...(batchRows || []));
    }
    return rows;
}

async function indexKnowledgeGraphBatch({ userId, docId, chunks = [], signal } = {}, deps = {}) {
    signal?.throwIfAborted();
    if (!userId || !docId || !Array.isArray(chunks) || !chunks.length) return { entities: 0, relations: 0 };
    const doc = await (deps.getDocumentName || knowledgeRepository.getDocumentName)(docId);
    const docType = deps.rebuild?.docType || detectDocType(doc?.name || '', chunks.slice(0, 24).map(chunk => chunk.content).join('\n'));
    if (deps.rebuild) deps.rebuild.docType = docType;
    const uniqueEntities = new Map();
    const extractedChunks = chunks.map(chunk => {
        const graph = extractKnowledgeGraph(chunk.content, docType);
        graph.entities.forEach(entity => {
            const key = entityKey(entity.name);
            const current = uniqueEntities.get(key);
            if (!current || Number(entity.confidence) > Number(current.confidence)) uniqueEntities.set(key, { ...entity, normalizedName: key });
        });
        return { chunk, graph };
    });
    if (!uniqueEntities.size) return { entities: 0, relations: 0 };
    const entityByName = await resolveManualAliases(userId, [...uniqueEntities.keys()], deps);
    const entityRows = await bulkUpsertEntities([...uniqueEntities.values()].filter(entity => !entityByName.has(entity.normalizedName)), { userId, docId, signal }, deps);
    for (const row of entityRows) {
        if (row.normalized_name) entityByName.set(row.normalized_name, row);
        entityByName.set(entityKey(row.name), row);
    }
    const mentions = new Map();
    const relations = new Map();
    const rejected = deps.rebuild?.rejected || await loadManuallyRejectedRelations(userId, docId, deps);
    if (deps.rebuild) deps.rebuild.rejected = rejected;
    for (const { chunk, graph } of extractedChunks) {
        graph.entities.forEach(entity => {
            const row = entityByName.get(entityKey(entity.name));
            if (row) mentions.set(`${row.id}:${chunk.chunkId}`, { userId, entityId: row.id, docId, chunkId: chunk.chunkId, snippet: chunk.content });
        });
        graph.relations.forEach(relation => {
            const source = entityByName.get(entityKey(relation.sourceName));
            const target = entityByName.get(entityKey(relation.targetName));
            if (!source || !target || Number(source.id) === Number(target.id)) return;
            const relationType = normalizeGraphRelationType(relation.relationType, { docType });
            const tuple = `${source.id}:${target.id}:${relationType}`;
            if (rejected.has(tuple)) return;
            const key = `${tuple}:${chunk.chunkId}`;
            if (Number(relations.get(key)?.confidence || 0) >= relation.confidence) return;
            relations.set(key, {
                userId, sourceEntityId: source.id, targetEntityId: target.id,
                relationType, description: relation.description,
                confidence: relation.confidence, docId, chunkId: chunk.chunkId,
                origin: relation.relationType === 'related_to' ? 'heuristic' : 'rule', snippet: chunk.content,
                locator: {
                    headingPath: chunk.headingPath || '', chunkIndex: Number(chunk.chunkIndex || 0),
                    charStart: chunk.charStart ?? null, charEnd: chunk.charEnd ?? null
                }
            });
        });
    }
    await bulkRecordMentions([...mentions.values()], deps, signal);
    const relationRows = await bulkUpsertRelations([...relations.values()], deps, signal);
    const evidence = relationRows.flatMap(row => {
        const source = relations.get(`${row.source_entity_id}:${row.target_entity_id}:${row.relation_type}:${row.source_chunk_id}`);
        return source ? [{ ...row, snippet: source.snippet, locator: source.locator, extractionMethod: source.origin === 'heuristic' ? 'co_occurrence' : 'rule_heuristic' }] : [];
    });
    for (let index = 0; index < evidence.length; index += SQL_BATCH_SIZE) {
        signal?.throwIfAborted();
        await upsertIndexedGraphEvidence(evidence.slice(index, index + SQL_BATCH_SIZE), EXTRACTOR_VERSION, deps);
    }
    return { entities: mentions.size, relations: relationRows.length };
}

module.exports = { indexKnowledgeGraphBatch };
