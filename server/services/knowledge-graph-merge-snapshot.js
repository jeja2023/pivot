'use strict';

const { createHash } = require('node:crypto');

const CHILD_TABLES = Object.freeze({
    aliases: 'knowledge_entity_aliases',
    mentions: 'knowledge_entity_mentions',
    relations: 'knowledge_relations',
    claims: 'knowledge_graph_claims',
    evidence: 'knowledge_graph_claim_evidence'
});

function conflict() {
    return Object.assign(new Error('合并后图谱或来源已有变化，撤销会覆盖后续改动。请核对当前关系后再整理。'), {
        status: 409, code: 'KNOWLEDGE_GRAPH_MERGE_CHANGED'
    });
}

async function lockedRows(trx, table, predicate, params) {
    const rows = await trx.query(`SELECT to_jsonb(row) AS record FROM ${table} row WHERE ${predicate} ORDER BY row.id FOR UPDATE`, params);
    return rows.map(item => item.record);
}

async function captureGraphMergeState(trx, userId, ids) {
    const entities = await lockedRows(trx, 'knowledge_entities', 'row.user_id = ? AND row.id = ANY(?::bigint[])', [userId, ids]);
    if (entities.length !== ids.length) return null;
    const owned = 'row.user_id = ? AND row.entity_id = ANY(?::bigint[])';
    const endpoints = 'row.user_id = ? AND (row.source_entity_id = ANY(?::bigint[]) OR row.target_entity_id = ANY(?::bigint[]))';
    const aliases = await lockedRows(trx, CHILD_TABLES.aliases, owned, [userId, ids]);
    const mentions = await lockedRows(trx, CHILD_TABLES.mentions, owned, [userId, ids]);
    const relations = await lockedRows(trx, CHILD_TABLES.relations, endpoints, [userId, ids, ids]);
    const claims = await lockedRows(trx, CHILD_TABLES.claims, endpoints, [userId, ids, ids]);
    const evidence = await lockedRows(trx, CHILD_TABLES.evidence,
        'row.user_id = ? AND (row.claim_id = ANY(?::bigint[]) OR row.legacy_relation_id = ANY(?::bigint[]))',
        [userId, claims.map(row => row.id), relations.map(row => row.id)]);
    return { entities, aliases, mentions, relations, claims, evidence };
}

function graphMergeStateDigest(state) {
    return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

async function readGraphMergeDependencies(trx, userId, snapshot) {
    const sources = [...snapshot.mentions, ...snapshot.relations, ...snapshot.evidence];
    const docIds = [...new Set(sources.map(row => row.source_doc_id ?? row.doc_id).filter(Boolean))];
    const chunkIds = [...new Set(sources.map(row => row.source_chunk_id ?? row.chunk_id).filter(Boolean))];
    const docs = await trx.query(`SELECT id, status, is_enabled, lifecycle_status, index_fingerprint,
        source_hash, collection_id, deleted_at::text AS deleted_at
        FROM knowledge_docs WHERE user_id = ? AND id = ANY(?::bigint[]) ORDER BY id FOR SHARE`, [userId, docIds]);
    const chunks = await trx.query(`SELECT chunk.id, chunk.doc_id FROM knowledge_chunks chunk
        JOIN knowledge_docs doc ON doc.id = chunk.doc_id AND doc.user_id = ?
        WHERE chunk.id = ANY(?::bigint[]) ORDER BY chunk.id FOR SHARE OF chunk`, [userId, chunkIds]);
    if (docs.length !== docIds.length || chunks.length !== chunkIds.length) throw conflict();
    return { docs, chunks };
}

async function restoreGraphMergeState(trx, userId, before, current) {
    for (const key of ['evidence', 'claims', 'relations', 'mentions', 'aliases']) {
        if (!current[key].length) continue;
        await trx.execute(`DELETE FROM ${CHILD_TABLES[key]} WHERE user_id = ? AND id = ANY(?::bigint[])`, [userId, current[key].map(row => row.id)]);
    }
    // 实体保留原主键，逐一恢复合并实际修改的字段，外部边与标签引用保持有效。
    await trx.execute(`UPDATE knowledge_entities entity SET aliases = original.aliases, origin = original.origin,
        frozen = original.frozen, evidence_count = original.evidence_count, last_evidence_at = original.last_evidence_at,
        deleted_at = original.deleted_at, updated_at = original.updated_at
        FROM jsonb_populate_recordset(NULL::knowledge_entities, ?::jsonb) original
        WHERE entity.user_id = ? AND entity.id = original.id`, [JSON.stringify(before.entities), userId]);
    for (const [key, table] of Object.entries(CHILD_TABLES)) {
        if (!before[key].length) continue;
        await trx.execute(`INSERT INTO ${table} OVERRIDING SYSTEM VALUE
            SELECT * FROM jsonb_populate_recordset(NULL::${table}, ?::jsonb) original WHERE original.user_id = ?`,
        [JSON.stringify(before[key]), userId]);
    }
}

module.exports = { captureGraphMergeState, conflict, graphMergeStateDigest, readGraphMergeDependencies, restoreGraphMergeState };
