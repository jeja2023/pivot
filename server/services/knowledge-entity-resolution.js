'use strict';

const { query, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { buildAliasList, cleanEntityName, normalizeEntityName, parseEntityAliases, MAX_ENTITY_ALIASES } = require('./knowledge-graph-extraction');

function normalizeVector(value) {
    let vector = value;
    if (typeof vector === 'string') {
        try { vector = JSON.parse(vector); } catch (_) {
            vector = String(vector).replace(/^\[|\]$/g, '').split(',').map(Number);
        }
    }
    if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) return null;
    const norm = Math.sqrt(vector.reduce((sum, item) => sum + item * item, 0));
    return norm > 0 ? { vector, norm } : null;
}

function cosineSimilarity(left, right) {
    if (!left || !right || left.vector.length !== right.vector.length) return 0;
    let dot = 0;
    for (let index = 0; index < left.vector.length; index += 1) dot += left.vector[index] * right.vector[index];
    return dot / (left.norm * right.norm);
}

function bigrams(value = '') {
    const text = normalizeEntityName(value);
    if (!text) return new Set();
    if (text.length < 3) return new Set([text]);
    const result = new Set();
    for (let index = 0; index < text.length - 1; index += 1) result.add(text.slice(index, index + 2));
    return result;
}

function bigramSetSimilarity(a, b) {
    if (!a.size || !b.size) return 0;
    let shared = 0;
    a.forEach(item => { if (b.has(item)) shared += 1; });
    return (2 * shared) / (a.size + b.size);
}

function namesForEntity(entity) {
    return [...new Set([entity.name, ...parseEntityAliases(entity.aliases)])]
        .map(cleanEntityName).filter(Boolean).slice(0, MAX_ENTITY_ALIASES + 1);
}

async function syncKnowledgeEntityAliasBatch(entities, deps = {}) {
    const exec = deps.execute || execute;
    const rows = new Map();
    const now = getBeijingTimestamp();
    for (const entity of entities) {
        const manual = entity.origin === 'manual';
        for (const alias of namesForEntity(entity)) {
            const normalized = normalizeEntityName(alias);
            if (!normalized) continue;
            const key = `${entity.user_id}:${normalized}`;
            if (rows.has(key) && !manual) continue;
            rows.set(key, [entity.user_id, entity.id, alias, normalized, manual ? 'manual' : 'auto',
                Number(entity.confidence || 0.7), manual ? now : null, now, now]);
        }
    }
    const pending = [...rows.values()];
    for (let start = 0; start < pending.length; start += 250) {
        const batch = pending.slice(start, start + 250);
        const written = await exec(`
            INSERT INTO knowledge_entity_aliases (
                user_id, entity_id, alias, normalized_alias, source_kind, confidence, approved_at, created_at, updated_at
            ) VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
            ON CONFLICT (user_id, normalized_alias) DO UPDATE
            SET entity_id = CASE WHEN EXCLUDED.source_kind = 'manual' THEN EXCLUDED.entity_id ELSE knowledge_entity_aliases.entity_id END,
                alias = CASE WHEN EXCLUDED.source_kind = 'manual' OR knowledge_entity_aliases.entity_id = EXCLUDED.entity_id THEN EXCLUDED.alias ELSE knowledge_entity_aliases.alias END,
                source_kind = CASE WHEN EXCLUDED.source_kind = 'manual' OR knowledge_entity_aliases.entity_id = EXCLUDED.entity_id THEN EXCLUDED.source_kind ELSE knowledge_entity_aliases.source_kind END,
                confidence = CASE WHEN EXCLUDED.source_kind = 'manual' OR knowledge_entity_aliases.entity_id = EXCLUDED.entity_id THEN GREATEST(knowledge_entity_aliases.confidence, EXCLUDED.confidence) ELSE knowledge_entity_aliases.confidence END,
                approved_at = CASE WHEN EXCLUDED.source_kind = 'manual' OR knowledge_entity_aliases.entity_id = EXCLUDED.entity_id THEN EXCLUDED.approved_at ELSE knowledge_entity_aliases.approved_at END,
                updated_at = EXCLUDED.updated_at
            WHERE ?::bigint[] IS NULL OR knowledge_entity_aliases.entity_id = ANY(?::bigint[])
        `, [...batch.flat(), deps.allowedEntityIds ?? null, deps.allowedEntityIds ?? null]);
        if (deps.allowedEntityIds && Number(written) !== batch.length) {
            throw Object.assign(new Error('有别名已属于其他实体，请先核对别名归属。'), {
                code: 'KNOWLEDGE_GRAPH_ALIAS_CONFLICT', status: 409
            });
        }
    }
}

async function syncKnowledgeEntityAliases(entity, deps = {}) {
    if (!entity?.id || !entity?.user_id) return [];
    await syncKnowledgeEntityAliasBatch([entity], deps);
    return namesForEntity(entity);
}

async function updateEntity({ userId, entityId, patch }) {
    return transaction(async trx => {
        const current = await trx.queryOne('SELECT * FROM knowledge_entities WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE',
            [entityId, userId]);
        if (!current) return null;
        const name = cleanEntityName(patch.name ?? current.name);
        const normalized = normalizeEntityName(name);
        if (!name || !normalized) throw Object.assign(new Error('实体名称不能为空。'), { status: 400 });
        const type = String(patch.type || current.type || 'concept').slice(0, 40);
        const description = String(patch.description ?? current.description ?? '').slice(0, 1000);
        const aliases = patch.aliases === undefined ? parseEntityAliases(current.aliases) : buildAliasList(patch.aliases);
        const frozen = patch.frozen === undefined ? true : patch.frozen === true;
        let updated;
        try {
            updated = await trx.queryOne(`UPDATE knowledge_entities
                SET name = ?, normalized_name = ?, type = ?, description = ?, aliases = ?::jsonb,
                    origin = 'manual', frozen = ?, updated_at = ? WHERE id = ? AND user_id = ? RETURNING *`,
            [name, normalized, type, description, JSON.stringify(aliases), frozen, getBeijingTimestamp(), entityId, userId]);
        } catch (error) {
            if (error.code === '23505') throw Object.assign(new Error('已存在同名实体，请使用实体合并或更换名称。'), { status: 409 });
            throw error;
        }
        const names = await syncKnowledgeEntityAliases(updated, { execute: trx.execute.bind(trx), allowedEntityIds: [entityId] });
        if (patch.aliases !== undefined || normalized !== current.normalized_name) {
            await trx.execute(`DELETE FROM knowledge_entity_aliases
                WHERE entity_id = ? AND user_id = ? AND NOT (normalized_alias = ANY(?::text[]))`,
            [entityId, userId, names.map(normalizeEntityName)]);
        }
        return updated;
    });
}

async function scoreKnowledgeEntityResolutionCandidates(rows = [], { limit = 20 } = {}, deps = {}) {
    const data = Array.isArray(rows) ? rows : [];
    if (data.length < 2) return [];
    const ids = data.map(row => Number(row.id)).filter(Number.isSafeInteger).slice(0, 250);
    const embeddings = new Map();
    const latestChunkIds = new Map();
    if (ids.length) {
        const vectors = await (deps.query || query)(`
            SELECT candidate.entity_id, latest.chunk_id, latest.embedding::text AS embedding
            FROM unnest(?::bigint[]) AS candidate(entity_id)
            CROSS JOIN LATERAL (
                SELECT mention.chunk_id, chunk.embedding
                FROM knowledge_entity_mentions mention
                JOIN knowledge_chunks chunk ON chunk.id = mention.chunk_id
                WHERE mention.entity_id = candidate.entity_id
                  AND COALESCE(mention.source_state, 'active') = 'active'
                  AND chunk.embedding IS NOT NULL
                ORDER BY mention.chunk_id DESC LIMIT 1
            ) latest
        `, [ids]).catch(error => {
            if (error.code === '57014') throw error;
            return [];
        });
        for (const row of vectors) {
            const entityId = Number(row.entity_id);
            if (embeddings.has(entityId)) continue;
            const vector = normalizeVector(row.embedding);
            if (vector) {
                embeddings.set(entityId, vector);
                if (row.chunk_id != null) latestChunkIds.set(entityId, Number(row.chunk_id));
            }
        }
    }
    const prepared = data.map(row => ({
        row,
        id: Number(row.id),
        type: row.type || 'concept',
        bigramSets: [row.name, ...parseEntityAliases(row.aliases)].map(bigrams).filter(set => set.size > 0)
    }));
    const candidates = [];
    for (let leftIndex = 0; leftIndex < prepared.length; leftIndex += 1) {
        const leftItem = prepared[leftIndex];
        const left = leftItem.row;
        const leftEmbedding = embeddings.get(leftItem.id);
        const leftChunkId = latestChunkIds.get(leftItem.id);
        for (let rightIndex = leftIndex + 1; rightIndex < prepared.length; rightIndex += 1) {
            const rightItem = prepared[rightIndex];
            if (leftItem.type !== rightItem.type) continue;
            const right = rightItem.row;
            let lexical = 0;
            for (const a of leftItem.bigramSets) {
                for (const b of rightItem.bigramSets) {
                    const sim = bigramSetSimilarity(a, b);
                    if (sim > lexical) lexical = sim;
                }
            }
            const rightChunkId = latestChunkIds.get(rightItem.id);
            // 同一分块内的不同实体共享同一份分块向量，余弦相似度恒为 1.0，不得据此判定重复。
            const sameLatestChunk = Boolean(leftChunkId && rightChunkId && leftChunkId === rightChunkId);
            const rawSemantic = cosineSimilarity(leftEmbedding, embeddings.get(rightItem.id));
            const semantic = sameLatestChunk ? 0 : rawSemantic;
            const semanticMatch = !sameLatestChunk && semantic >= 0.86 && lexical >= 0.2;
            if (lexical < 0.6 && !semanticMatch) continue;
            const score = Math.min(1, lexical * 0.45 + semantic * 0.55);
            candidates.push({
                entities: [left, right], lexicalSimilarity: Number(lexical.toFixed(3)), semanticSimilarity: Number(semantic.toFixed(3)),
                similarity: Number(score.toFixed(3)),
                reason: semanticMatch ? '名称/别名与来源分块向量均相近' : '名称或别名 n-gram 相似度较高',
                suggestedTargetId: [left, right].sort((a, b) => Number(b.confidence || 0) - Number(a.confidence || 0))[0].id
            });
        }
    }
    return candidates.sort((a, b) => b.similarity - a.similarity).slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)));
}

module.exports = {
    scoreKnowledgeEntityResolutionCandidates,
    syncKnowledgeEntityAliasBatch,
    syncKnowledgeEntityAliases,
    updateEntity
};
