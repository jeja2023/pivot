'use strict';

// 同一实体可能同时是两条路径的端点。各方向先取足够填满当前页的有效边，
// 再合并去重和排序。无效来源、已删端点与上一跳的边不占候选名额。
async function expandGraphRelations({ read, frontier, baseWhereSql, baseParams, limitNeeded }) {
    const direction = endpoint => `(
            SELECT r.id, r.confidence, r.updated_at FROM knowledge_relations r
            WHERE r.${endpoint}_entity_id = ANY(?::bigint[]) AND ${baseWhereSql}
              AND EXISTS (SELECT 1 FROM knowledge_entities s WHERE s.id = r.source_entity_id AND s.deleted_at IS NULL)
              AND EXISTS (SELECT 1 FROM knowledge_entities t WHERE t.id = r.target_entity_id AND t.deleted_at IS NULL)
            ORDER BY r.confidence DESC, r.updated_at DESC, r.id DESC LIMIT ?
        )`;
    const params = [frontier, ...baseParams, limitNeeded];
    return read(`
        WITH matched_relations AS MATERIALIZED (
            ${direction('source')} UNION ${direction('target')}
            ORDER BY confidence DESC, updated_at DESC, id DESC LIMIT ?
        )
        SELECT r.*, s.name AS source_name, s.type AS source_type, t.name AS target_name, t.type AS target_type,
               d.name AS doc_name, c.content AS chunk_text, evidence.excerpt_text, evidence.locator_json, evidence.stance,
               claim.confidence_reason_json
        FROM matched_relations m JOIN knowledge_relations r ON r.id = m.id
        JOIN knowledge_entities s ON s.id = r.source_entity_id AND s.deleted_at IS NULL
        JOIN knowledge_entities t ON t.id = r.target_entity_id AND t.deleted_at IS NULL
        LEFT JOIN knowledge_docs d ON d.id = r.source_doc_id
        LEFT JOIN knowledge_chunks c ON c.id = r.source_chunk_id
        LEFT JOIN LATERAL (
            SELECT claim_id, excerpt_text, locator_json, stance FROM knowledge_graph_claim_evidence
            WHERE legacy_relation_id = r.id AND source_state = 'active'
            ORDER BY confidence DESC, id DESC LIMIT 1
        ) evidence ON TRUE
        LEFT JOIN knowledge_graph_claims claim ON claim.id = evidence.claim_id
        ORDER BY m.confidence DESC, m.updated_at DESC, m.id DESC
    `, [...params, ...params, limitNeeded], 4000);
}

async function findGraphClaims({ read, entityIds, access, scope, ready, limit }) {
    // 先按事实排序，仅为满足权限和范围的事实取一条证据。正文与定位信息在最终截断后读取。
    const direction = endpoint => `
        SELECT hit.* FROM unnest(?::bigint[]) node(id)
        CROSS JOIN LATERAL (
            SELECT claim.id, claim.confidence, claim.evidence_count, claim.last_evidence_at, source.id AS evidence_id
            FROM knowledge_graph_claims claim
            CROSS JOIN LATERAL (
                SELECT evidence.id FROM knowledge_graph_claim_evidence evidence
                JOIN knowledge_docs d ON d.id = evidence.source_doc_id AND ${ready}
                WHERE evidence.claim_id = claim.id AND evidence.source_state = 'active' ${scope.sql}
                ORDER BY evidence.confidence DESC, evidence.updated_at DESC, evidence.id DESC LIMIT 1
            ) source
            WHERE claim.${endpoint}_entity_id = node.id AND claim.status = 'active' AND ${access.sql}
              AND EXISTS (SELECT 1 FROM knowledge_entities s WHERE s.id = claim.source_entity_id AND s.deleted_at IS NULL)
              AND EXISTS (SELECT 1 FROM knowledge_entities t WHERE t.id = claim.target_entity_id AND t.deleted_at IS NULL)
            ORDER BY claim.confidence DESC, claim.evidence_count DESC, claim.last_evidence_at DESC NULLS LAST, claim.id DESC
            LIMIT ?
        ) hit`;
    const params = [entityIds, ...scope.params, ...access.params, limit];
    return read(`
        WITH ranked AS MATERIALIZED (
            ${direction('source')} UNION ${direction('target')}
            ORDER BY confidence DESC, evidence_count DESC, last_evidence_at DESC NULLS LAST, id DESC LIMIT ?
        )
        SELECT evidence.legacy_relation_id AS id, claim.id AS claim_id, claim.user_id,
               claim.source_entity_id, claim.target_entity_id, claim.relation_type, claim.description,
               claim.confidence, claim.status, claim.evidence_count, claim.last_evidence_at,
               evidence.source_doc_id, evidence.source_chunk_id, evidence.excerpt_hash, evidence.excerpt_text, evidence.locator_json,
               s.name AS source_name, t.name AS target_name, d.name AS doc_name
        FROM ranked JOIN knowledge_graph_claims claim ON claim.id = ranked.id
        JOIN knowledge_entities s ON s.id = claim.source_entity_id
        JOIN knowledge_entities t ON t.id = claim.target_entity_id
        JOIN knowledge_graph_claim_evidence evidence ON evidence.id = ranked.evidence_id
        JOIN knowledge_docs d ON d.id = evidence.source_doc_id
        ORDER BY ranked.confidence DESC, ranked.evidence_count DESC, ranked.last_evidence_at DESC NULLS LAST, ranked.id DESC
    `, [...params, ...params, limit]);
}

module.exports = { expandGraphRelations, findGraphClaims };
