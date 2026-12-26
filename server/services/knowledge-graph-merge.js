'use strict';

const { query, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { parseEntityAliases, normalizeEntityName, cleanEntityName, MAX_ENTITY_ALIASES } = require('./knowledge-graph-extraction');
const { syncKnowledgeEntityAliases } = require('./knowledge-entity-resolution');
const { mergeGraphClaims } = require('./knowledge-graph-facts');

const { captureGraphMergeState, conflict, graphMergeStateDigest, readGraphMergeDependencies,
    restoreGraphMergeState } = require('./knowledge-graph-merge-snapshot');

async function mergeLegacyGraphRelations(trx, userId, sourceId, targetId, { relations, evidence }, now) {
    const groups = new Map();
    const discarded = [];
    const remaps = [];
    const reflectedContradictions = new Set(evidence.filter(row => row.stance === 'contradicts' && row.source_state === 'active').map(row => Number(row.legacy_relation_id)));
    const rank = row => row.status === 'deleted' && row.origin === 'manual' ? 5
        : reflectedContradictions.has(Number(row.id)) ? 4
            : row.frozen ? 3 : row.origin === 'manual' ? 2 : row.status === 'active' ? 1 : 0;
    for (const relation of relations) {
        const source = Number(relation.source_entity_id) === sourceId ? targetId : Number(relation.source_entity_id);
        const target = Number(relation.target_entity_id) === sourceId ? targetId : Number(relation.target_entity_id);
        if (source === target) { discarded.push(relation.id); continue; }
        const key = JSON.stringify([source, target, relation.relation_type, relation.source_chunk_id,
            relation.source_chunk_id === null ? relation.source_doc_id : null]);
        if (!groups.has(key)) groups.set(key, { source, target, records: [] });
        groups.get(key).records.push(relation);
    }
    const survivors = [];
    for (const { source, target, records } of groups.values()) {
        const survivor = records.find(row => Number(row.source_entity_id) === source && Number(row.target_entity_id) === target) || records[0];
        const reviewed = records.slice().sort((a, b) => rank(b) - rank(a) || Number(b.confidence) - Number(a.confidence) || Number(a.id) - Number(b.id))[0];
        const status = reviewed.status !== 'deleted' && records.some(row => reflectedContradictions.has(Number(row.id))) ? 'pending' : reviewed.status;
        survivors.push({ ...reviewed, id: survivor.id, source_entity_id: source, target_entity_id: target, status });
        for (const loser of records.filter(row => row.id !== survivor.id)) {
            discarded.push(loser.id);
            remaps.push({ old_id: loser.id, new_id: survivor.id });
        }
    }
    if (remaps.length) await trx.execute(`UPDATE knowledge_graph_claim_evidence evidence SET legacy_relation_id = mapping.new_id
        FROM jsonb_to_recordset(?::jsonb) AS mapping(old_id bigint, new_id bigint)
        WHERE evidence.user_id = ? AND evidence.legacy_relation_id = mapping.old_id`, [JSON.stringify(remaps), userId]);
    if (discarded.length) await trx.execute('DELETE FROM knowledge_relations WHERE user_id = ? AND id = ANY(?::bigint[])', [userId, discarded]);
    if (survivors.length) await trx.execute(`UPDATE knowledge_relations relation SET
        source_entity_id = reviewed.source_entity_id, target_entity_id = reviewed.target_entity_id,
        description = reviewed.description, confidence = reviewed.confidence, status = reviewed.status,
        origin = reviewed.origin, frozen = reviewed.frozen, source_state = reviewed.source_state,
        extractor_version = reviewed.extractor_version, updated_at = ?
        FROM jsonb_populate_recordset(NULL::knowledge_relations, ?::jsonb) reviewed
        WHERE relation.user_id = ? AND relation.id = reviewed.id`, [now, JSON.stringify(survivors), userId]);
}

async function mergeKnowledgeGraphEntities({ userId, sourceEntityId, targetEntityId } = {}) {
    const sourceId = Number.parseInt(sourceEntityId, 10);
    const targetId = Number.parseInt(targetEntityId, 10);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(targetId) || sourceId <= 0 || targetId <= 0 || sourceId === targetId) return null;
    return await transaction(async trx => {
        const ids = [sourceId, targetId];
        const before = await captureGraphMergeState(trx, userId, ids);
        const source = before?.entities.find(row => Number(row.id) === sourceId);
        const target = before?.entities.find(row => Number(row.id) === targetId);
        if (!source || source.deleted_at || !target || target.deleted_at) return null;
        const byName = new Map();
        const canonical = normalizeEntityName(target.name);
        for (const alias of [source.name, ...parseEntityAliases(source.aliases), ...parseEntityAliases(target.aliases),
            ...before.aliases.map(row => row.alias)]) {
            const cleanAlias = cleanEntityName(alias);
            const key = normalizeEntityName(cleanAlias);
            if (key && key !== canonical && !byName.has(key)) byName.set(key, cleanAlias);
        }
        const mergedAliases = [...byName.values()];
        if (mergedAliases.length > MAX_ENTITY_ALIASES) {
            throw Object.assign(new Error(`合并需保留 ${mergedAliases.length} 个别名，超过每实体 ${MAX_ENTITY_ALIASES} 个上限。请先在校准中整理别名。`), {
                status: 409, code: 'KNOWLEDGE_GRAPH_ALIAS_LIMIT'
            });
        }
        const dependencyDigest = graphMergeStateDigest(await readGraphMergeDependencies(trx, userId, before));
        const now = getBeijingTimestamp();
        await trx.execute(`
            UPDATE knowledge_entity_mentions SET entity_id = ?
            WHERE entity_id = ? AND user_id = ? AND NOT EXISTS (
                SELECT 1 FROM knowledge_entity_mentions m2
                WHERE m2.entity_id = ? AND m2.chunk_id = knowledge_entity_mentions.chunk_id
            )
        `, [targetId, sourceId, userId, targetId]);
        await trx.execute('DELETE FROM knowledge_entity_mentions WHERE entity_id = ? AND user_id = ?', [sourceId, userId]);
        await mergeLegacyGraphRelations(trx, userId, sourceId, targetId, before, now);
        await mergeGraphClaims({ userId, sourceEntityId: sourceId, targetEntityId: targetId }, {
            query: trx.query.bind(trx), queryOne: trx.queryOne.bind(trx), execute: trx.execute.bind(trx)
        });
        await trx.execute(`
            UPDATE knowledge_entities SET updated_at = ?, deleted_at = ?
            WHERE id = ? AND user_id = ?
        `, [now, now, sourceId, userId]);
        await trx.execute(`
            WITH stats AS (
                SELECT COUNT(document.id) AS ev_count,
                       MAX(mention.updated_at) FILTER (WHERE document.id IS NOT NULL) AS last_at
                FROM knowledge_entity_mentions mention
                LEFT JOIN knowledge_docs document
                  ON document.id = mention.doc_id
                 AND document.index_stage_of IS NULL
                 AND document.deleted_at IS NULL
                 AND (document.is_enabled = 1 OR document.is_enabled IS NULL)
                 AND document.status IN ('ready', 'lexical_ready')
                 AND COALESCE(document.lifecycle_status, 'published') NOT IN ('expired', 'archived')
                WHERE mention.entity_id = ? AND mention.user_id = ?
                  AND COALESCE(mention.source_state, 'active') = 'active'
            )
            UPDATE knowledge_entities entity
            SET aliases = ?::jsonb,
                origin = 'manual',
                frozen = TRUE,
                evidence_count = CASE WHEN stats.last_at IS NULL THEN 0 ELSE COALESCE(stats.ev_count, 0) END,
                last_evidence_at = stats.last_at,
                updated_at = ?
            FROM stats
            WHERE entity.id = ? AND entity.user_id = ?
        `, [targetId, userId, JSON.stringify(mergedAliases), now, targetId, userId]);
        await trx.execute('DELETE FROM knowledge_entity_aliases WHERE user_id = ? AND entity_id = ?', [userId, sourceId]);
        await syncKnowledgeEntityAliases({
            ...target,
            aliases: mergedAliases,
            origin: 'manual'
        }, { execute: trx.execute.bind(trx), allowedEntityIds: ids });
        const after = await captureGraphMergeState(trx, userId, ids);
        const afterDigest = graphMergeStateDigest(after);
        await trx.execute(`
            INSERT INTO knowledge_graph_merge_audits (user_id, source_entity_id, target_entity_id, payload_json, created_at)
            VALUES (?, ?, ?, ?::jsonb, ?)
        `, [userId, sourceId, targetId, JSON.stringify({ source, target, version: 2, before, afterDigest, dependencyDigest }), now]);
        return { sourceId, targetId };
    });
}

async function revertKnowledgeGraphEntityMerge({ userId, auditId } = {}) {
    const safeAuditId = Number.parseInt(auditId, 10);
    if (!Number.isSafeInteger(safeAuditId) || safeAuditId <= 0) return null;
    return await transaction(async trx => {
        const audit = await trx.queryOne(`
            SELECT * FROM knowledge_graph_merge_audits
            WHERE id = ? AND user_id = ? AND reverted_at IS NULL FOR UPDATE
        `, [safeAuditId, userId]);
        let payload = null;
        try { payload = typeof audit?.payload_json === 'object' ? audit.payload_json : JSON.parse(audit?.payload_json || '{}'); } catch (_) {}
        if (!audit || !payload?.source || !payload?.target) return null;
        if (payload.version !== 2 || !payload.before || !payload.afterDigest || !payload.dependencyDigest) {
            throw Object.assign(new Error('旧版审计无法确认合并后的状态，请根据审计记录在当前图谱中手动整理。'), {
                status: 409, code: 'KNOWLEDGE_GRAPH_MERGE_HISTORY_INCOMPLETE'
            });
        }
        const ids = [Number(audit.source_entity_id), Number(audit.target_entity_id)];
        const current = await captureGraphMergeState(trx, userId, ids);
        if (!current || graphMergeStateDigest(current) !== payload.afterDigest) throw conflict();
        if (graphMergeStateDigest(await readGraphMergeDependencies(trx, userId, payload.before)) !== payload.dependencyDigest) throw conflict();
        try {
            await restoreGraphMergeState(trx, userId, payload.before, current);
        } catch (error) {
            if (['23503', '23505'].includes(error.code)) throw conflict();
            throw error;
        }
        await trx.execute('UPDATE knowledge_graph_merge_audits SET reverted_at = ?, reverted_by = ? WHERE id = ? AND user_id = ?',
            [getBeijingTimestamp(), userId, audit.id, userId]);
        return { sourceId: ids[0], targetId: ids[1], relations: payload.before.relations.length };
    });
}

async function listKnowledgeGraphMergeAudits({ userId, limit = 50 } = {}) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
    const rows = await query(`
        SELECT id, source_entity_id, target_entity_id, payload_json, reverted_at, reverted_by, created_at
        FROM knowledge_graph_merge_audits WHERE user_id = ? ORDER BY created_at DESC LIMIT ?
    `, [userId, safeLimit]);
    return rows.map(row => {
        let payload = {};
        try { payload = typeof row.payload_json === 'object' ? row.payload_json : JSON.parse(row.payload_json || '{}'); } catch (_) {}
        return {
            id: Number(row.id), sourceEntityId: Number(row.source_entity_id), targetEntityId: Number(row.target_entity_id),
            sourceName: payload?.source?.name || '', targetName: payload?.target?.name || '',
            revertedAt: row.reverted_at || null, revertedBy: row.reverted_by || null, createdAt: row.created_at,
            canRevert: payload.version === 2 && !row.reverted_at
        };
    });
}

module.exports = {
    listKnowledgeGraphMergeAudits,
    mergeKnowledgeGraphEntities,
    revertKnowledgeGraphEntityMerge
};
