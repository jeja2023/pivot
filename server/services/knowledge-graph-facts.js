'use strict';

// 兼容旧 knowledge_relations 读模型的同时，把每条关系收敛成可多证据支撑的
// claim。图谱问答只使用存在有效证据的关系；人工冻结的 claim 不会被后续抽取覆盖。
const crypto = require('crypto');
const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');

function normalizeId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function normalizeConfidence(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
}

function claimStatusForConfidence(confidence) {
    return normalizeConfidence(confidence) >= 0.6 ? 'active' : 'pending';
}

function excerptHash(value = '') {
    return 'sha256:' + crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function summarizeGraphClaim(claim, rows) {
    const supports = rows.filter(row => String(row.stance || 'supports') === 'supports');
    const contradicts = rows.filter(row => String(row.stance || 'supports') === 'contradicts');
    const count = supports.length;
    const nowMs = Date.now();
    const weightedConfidence = supports.reduce((total, row) => {
        const ageDays = Math.max(0, (nowMs - Date.parse(row.updated_at || 0)) / 86400000);
        const freshness = Number.isFinite(ageDays) ? Math.max(0.4, Math.exp(-ageDays / 365)) : 0.7;
        return total + normalizeConfidence(row.confidence) * freshness;
    }, 0);
    const supportScore = count ? weightedConfidence / count : 0;
    const corroborationBonus = count > 1 ? Math.min(0.15, Math.log2(count) * 0.06) : 0;
    const contradictionPenalty = contradicts.length
        ? Math.min(0.65, contradicts.reduce((sum, row) => sum + normalizeConfidence(row.confidence), 0) / contradicts.length * 0.65)
        : 0;
    const evidenceConfidence = count
        ? Math.max(0, Math.min(1, supportScore + corroborationBonus - contradictionPenalty))
        : 0;
    const lastEvidenceAt = rows.reduce((latest, row) => {
        const value = row.updated_at || '';
        return value > latest ? value : latest;
    }, '');
    const confidence = claim.frozen ? normalizeConfidence(claim.confidence) : evidenceConfidence;
    const status = contradicts.length ? 'pending' : claim.frozen ? claim.status : (count ? claimStatusForConfidence(confidence) : 'deleted');
    return {
        id: claim.id, evidence_count: count, last_evidence_at: lastEvidenceAt || null, confidence, status,
        confidence_reason_json: {
            supportCount: count, contradictionCount: contradicts.length,
            supportScore: Number(supportScore.toFixed(4)), corroborationBonus: Number(corroborationBonus.toFixed(4)),
            contradictionPenalty: Number(contradictionPenalty.toFixed(4)), formula: 'freshness_weighted_support_v2'
        }
    };
}

async function refreshGraphClaims(claimIds, deps = {}) {
    const ids = [...new Set(claimIds.map(normalizeId).filter(Boolean))];
    if (!ids.length) return [];
    if (!deps.query) return transaction(trx => refreshGraphClaims(ids, { query: trx.query.bind(trx) }));
    const q = deps.query;
    const claims = await q('SELECT * FROM knowledge_graph_claims WHERE id = ANY(?::bigint[]) ORDER BY id FOR UPDATE', [ids]);
    const rows = await q(`SELECT claim_id, confidence, stance, updated_at FROM knowledge_graph_claim_evidence
        WHERE claim_id = ANY(?::bigint[]) AND source_state = 'active'`, [ids]);
    const evidence = new Map();
    for (const row of rows) {
        if (!evidence.has(row.claim_id)) evidence.set(row.claim_id, []);
        evidence.get(row.claim_id).push(row);
    }
    const states = claims.map(claim => summarizeGraphClaim(claim, evidence.get(claim.id) || []));
    return q(`
        UPDATE knowledge_graph_claims claim
        SET evidence_count = state.evidence_count, last_evidence_at = state.last_evidence_at,
            confidence = CASE WHEN claim.frozen THEN claim.confidence ELSE state.confidence END,
            status = CASE WHEN (state.confidence_reason_json->>'contradictionCount')::integer > 0 THEN 'pending'
                WHEN claim.frozen THEN claim.status ELSE state.status END,
            confidence_reason_json = state.confidence_reason_json, updated_at = ?
        FROM jsonb_to_recordset(?::jsonb) AS state(id bigint, evidence_count integer, last_evidence_at timestamptz,
            confidence double precision, status text, confidence_reason_json jsonb)
        WHERE claim.id = state.id RETURNING claim.*
    `, [getBeijingTimestamp(), JSON.stringify(states)]);
}

async function refreshGraphClaim(claimId, deps = {}) {
    return (await refreshGraphClaims([claimId], deps))[0] || null;
}

async function captureActiveManualGraphSources(trx, userId, docId) {
    const rows = await trx.query(`SELECT relation.id FROM knowledge_relations relation
        JOIN knowledge_chunks chunk ON chunk.id = relation.source_chunk_id AND chunk.doc_id = relation.source_doc_id
        WHERE relation.user_id = ? AND relation.source_doc_id = ? AND relation.source_state = 'active'
            AND relation.status IN ('pending', 'active') AND (relation.frozen OR relation.origin = 'manual')
        ORDER BY relation.id FOR UPDATE OF relation`, [userId, docId]);
    const relationIds = rows.map(row => row.id);
    const evidence = relationIds.length ? await trx.query(`SELECT id, claim_id FROM knowledge_graph_claim_evidence
        WHERE user_id = ? AND legacy_relation_id = ANY(?::bigint[]) AND source_state = 'active' ORDER BY id FOR UPDATE`,
    [userId, relationIds]) : [];
    return { relationIds, evidence };
}

async function restoreActiveManualGraphSources(trx, userId, { relationIds, evidence }) {
    if (relationIds.length) await trx.execute(`UPDATE knowledge_relations SET source_state = 'active'
        WHERE id = ANY(?::bigint[]) AND user_id = ?`, [relationIds, userId]);
    if (!evidence.length) return;
    await trx.execute(`UPDATE knowledge_graph_claim_evidence SET source_state = 'active'
        WHERE id = ANY(?::bigint[]) AND user_id = ?`, [evidence.map(row => row.id), userId]);
    await refreshGraphClaims(evidence.map(row => row.claim_id), { query: trx.query.bind(trx) });
}

async function upsertIndexedGraphEvidence(relations, extractorVersion, deps = {}) {
    if (!deps.query) {
        return transaction(trx => upsertIndexedGraphEvidence(relations, extractorVersion, {
            query: trx.query.bind(trx), execute: trx.execute.bind(trx)
        }));
    }
    const q = deps.query;
    const exec = deps.execute || execute;
    const now = getBeijingTimestamp();
    const rows = relations.map(row => ({
        ...row, excerpt_hash: excerptHash(row.snippet), snippet: String(row.snippet).slice(0, 1200)
    }));
    const inserted = await q(`
        WITH incoming AS (
            SELECT * FROM jsonb_to_recordset(?::jsonb) AS datum(id bigint, user_id bigint, source_entity_id bigint,
                target_entity_id bigint, relation_type text, description text, confidence double precision, origin text,
                source_doc_id bigint, source_chunk_id bigint, "extractionMethod" text, excerpt_hash text, snippet text, locator jsonb)
        ), claims AS (
            INSERT INTO knowledge_graph_claims (user_id, source_entity_id, target_entity_id, relation_type,
                description, confidence, origin, status, created_at, updated_at)
            SELECT DISTINCT ON (user_id, source_entity_id, target_entity_id, relation_type) user_id, source_entity_id,
                target_entity_id, relation_type, description, confidence, origin,
                CASE WHEN confidence >= 0.6 THEN 'active' ELSE 'pending' END, ?::timestamptz, ?::timestamptz
            FROM incoming ORDER BY user_id, source_entity_id, target_entity_id, relation_type, confidence DESC, id
            ON CONFLICT (user_id, source_entity_id, target_entity_id, relation_type) DO UPDATE SET
                description = CASE WHEN knowledge_graph_claims.frozen OR EXCLUDED.description = ''
                    THEN knowledge_graph_claims.description ELSE EXCLUDED.description END,
                origin = CASE WHEN knowledge_graph_claims.origin = 'manual' THEN 'manual' ELSE EXCLUDED.origin END,
                updated_at = EXCLUDED.updated_at
            RETURNING id, user_id, source_entity_id, target_entity_id, relation_type
        )
        INSERT INTO knowledge_graph_claim_evidence (claim_id, user_id, legacy_relation_id, source_doc_id, source_chunk_id,
            source_state, extraction_method, extractor_version, stance, confidence, excerpt_hash, excerpt_text,
            locator_json, created_at, updated_at)
        SELECT claims.id, incoming.user_id, incoming.id, incoming.source_doc_id, incoming.source_chunk_id, 'active',
            incoming."extractionMethod", ?, 'supports', incoming.confidence, incoming.excerpt_hash, incoming.snippet, incoming.locator, ?, ?
        FROM incoming JOIN claims USING (user_id, source_entity_id, target_entity_id, relation_type)
        ON CONFLICT (claim_id, source_doc_id, source_chunk_id) DO UPDATE SET
            legacy_relation_id = EXCLUDED.legacy_relation_id, source_state = 'active', extraction_method = EXCLUDED.extraction_method,
            extractor_version = EXCLUDED.extractor_version, confidence = GREATEST(knowledge_graph_claim_evidence.confidence, EXCLUDED.confidence),
            excerpt_hash = EXCLUDED.excerpt_hash, excerpt_text = EXCLUDED.excerpt_text, locator_json = EXCLUDED.locator_json,
            updated_at = EXCLUDED.updated_at
        WHERE knowledge_graph_claim_evidence.extraction_method <> 'manual' AND knowledge_graph_claim_evidence.source_state <> 'rejected'
        RETURNING claim_id, legacy_relation_id
    `, [JSON.stringify(rows), now, now, extractorVersion, now, now]);
    if (!inserted.length) return;
    await refreshGraphClaims(inserted.map(row => row.claim_id), deps);
    await exec(`
        UPDATE knowledge_relations relation
        SET evidence_count = claim.evidence_count, last_evidence_at = claim.last_evidence_at
        FROM knowledge_graph_claim_evidence evidence JOIN knowledge_graph_claims claim ON claim.id = evidence.claim_id
        WHERE relation.id = evidence.legacy_relation_id AND relation.id = ANY(?::bigint[])
    `, [inserted.map(row => row.legacy_relation_id)]);
}

async function upsertGraphClaimEvidence({
    userId,
    sourceEntityId,
    targetEntityId,
    relationType,
    description = '',
    confidence = 0,
    origin = 'rule',
    legacyRelationId = null,
    sourceDocId = null,
    sourceChunkId = null,
    snippet = '',
    locator = {},
    extractionMethod = 'rule_heuristic',
    extractorVersion = 'rule-heuristic-v1',
    stance = 'supports'
} = {}, deps = {}) {
    const q1 = deps.queryOne || queryOne;
    const exec = deps.execute || execute;
    const safeUserId = normalizeId(userId);
    const sourceId = normalizeId(sourceEntityId);
    const targetId = normalizeId(targetEntityId);
    if (!safeUserId || !sourceId || !targetId || sourceId === targetId || !String(relationType || '').trim()) return null;
    const now = getBeijingTimestamp();
    const normalizedConfidence = normalizeConfidence(confidence);
    const claim = await q1(`
        INSERT INTO knowledge_graph_claims (
            user_id, source_entity_id, target_entity_id, relation_type, description,
            status, confidence, origin, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, source_entity_id, target_entity_id, relation_type) DO UPDATE
        SET description = CASE WHEN knowledge_graph_claims.frozen OR EXCLUDED.description = ''
                THEN knowledge_graph_claims.description ELSE EXCLUDED.description END,
            confidence = CASE WHEN knowledge_graph_claims.frozen THEN knowledge_graph_claims.confidence
                ELSE GREATEST(knowledge_graph_claims.confidence, EXCLUDED.confidence) END,
            origin = CASE WHEN knowledge_graph_claims.origin = 'manual' THEN 'manual' ELSE EXCLUDED.origin END,
            updated_at = EXCLUDED.updated_at
        RETURNING *
    `, [safeUserId, sourceId, targetId, String(relationType).slice(0, 80), String(description || '').slice(0, 1000),
        claimStatusForConfidence(normalizedConfidence), normalizedConfidence, String(origin || 'rule').slice(0, 40), now, now]);
    if (!claim) return null;
    const safeSourceDocId = normalizeId(sourceDocId);
    const safeSourceChunkId = normalizeId(sourceChunkId);
    if (safeSourceDocId || safeSourceChunkId) {
        const evMethod = String(extractionMethod || 'rule_heuristic').slice(0, 80);
        const evVersion = String(extractorVersion || 'rule-heuristic-v1').slice(0, 120);
        const evStance = String(stance || 'supports') === 'contradicts' ? 'contradicts' : 'supports';
        const evHash = snippet ? excerptHash(snippet) : '';
        const evText = String(snippet || '').slice(0, 1200);
        const evLocator = JSON.stringify(locator || {});
        if (safeSourceChunkId) {
            await exec(`
                INSERT INTO knowledge_graph_claim_evidence (
                    claim_id, user_id, legacy_relation_id, source_doc_id, source_chunk_id, source_state,
                    extraction_method, extractor_version, stance, confidence, excerpt_hash, excerpt_text, locator_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
                ON CONFLICT (claim_id, source_doc_id, source_chunk_id) DO UPDATE
                SET legacy_relation_id = COALESCE(EXCLUDED.legacy_relation_id, knowledge_graph_claim_evidence.legacy_relation_id),
                    source_state = 'active', extraction_method = EXCLUDED.extraction_method,
                    extractor_version = EXCLUDED.extractor_version, stance = EXCLUDED.stance,
                    confidence = GREATEST(knowledge_graph_claim_evidence.confidence, EXCLUDED.confidence),
                    excerpt_hash = CASE WHEN EXCLUDED.excerpt_hash <> '' THEN EXCLUDED.excerpt_hash ELSE knowledge_graph_claim_evidence.excerpt_hash END,
                    excerpt_text = CASE WHEN EXCLUDED.excerpt_text <> '' THEN EXCLUDED.excerpt_text ELSE knowledge_graph_claim_evidence.excerpt_text END,
                    locator_json = CASE WHEN EXCLUDED.locator_json <> '{}'::jsonb THEN EXCLUDED.locator_json ELSE knowledge_graph_claim_evidence.locator_json END,
                    updated_at = EXCLUDED.updated_at
            `, [claim.id, safeUserId, normalizeId(legacyRelationId), safeSourceDocId, safeSourceChunkId,
                evMethod, evVersion, evStance, normalizedConfidence, evHash, evText, evLocator, now, now]);
        } else {
            // source_chunk_id 为 NULL 时 PostgreSQL 唯一约束不判重，先按 NULL 语义检索并更新已有证据。
            const existingNullChunk = await q1(`
                SELECT id FROM knowledge_graph_claim_evidence
                WHERE claim_id = ? AND source_doc_id IS NOT DISTINCT FROM ? AND source_chunk_id IS NULL
                ORDER BY id DESC LIMIT 1 FOR UPDATE
            `, [claim.id, safeSourceDocId]);
            if (existingNullChunk) {
                await exec(`
                    UPDATE knowledge_graph_claim_evidence
                    SET legacy_relation_id = COALESCE(?, legacy_relation_id),
                        source_state = 'active', extraction_method = ?, extractor_version = ?, stance = ?,
                        confidence = GREATEST(confidence, ?),
                        excerpt_hash = CASE WHEN ? <> '' THEN ? ELSE excerpt_hash END,
                        excerpt_text = CASE WHEN ? <> '' THEN ? ELSE excerpt_text END,
                        locator_json = CASE WHEN ?::jsonb <> '{}'::jsonb THEN ?::jsonb ELSE locator_json END,
                        updated_at = ?
                    WHERE id = ?
                `, [normalizeId(legacyRelationId), evMethod, evVersion, evStance, normalizedConfidence,
                    evHash, evHash, evText, evText, evLocator, evLocator, now, existingNullChunk.id]);
            } else {
                await exec(`
                    INSERT INTO knowledge_graph_claim_evidence (
                        claim_id, user_id, legacy_relation_id, source_doc_id, source_chunk_id, source_state,
                        extraction_method, extractor_version, stance, confidence, excerpt_hash, excerpt_text, locator_json, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, NULL, 'active', ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
                `, [claim.id, safeUserId, normalizeId(legacyRelationId), safeSourceDocId,
                    evMethod, evVersion, evStance, normalizedConfidence, evHash, evText, evLocator, now, now]);
            }
        }
    }
    return await refreshGraphClaim(claim.id, deps);
}

async function setGraphClaimManualReview({ legacyRelationId, status = 'active', confidence = null, description = null, frozen = true } = {}, deps = {}) {
    const q = deps.query || query;
    const exec = deps.execute || execute;
    const relationId = normalizeId(legacyRelationId);
    if (!relationId) return [];
    const evidence = await q(`
        SELECT claim_id FROM knowledge_graph_claim_evidence
        WHERE legacy_relation_id = ? AND source_state = 'active'
    `, [relationId]);
    const claimIds = [...new Set(evidence.map(row => normalizeId(row.claim_id)).filter(Boolean))];
    for (const claimId of claimIds) {
        const parts = ["status = CASE WHEN COALESCE((confidence_reason_json->>'contradictionCount')::integer, 0) > 0 THEN 'pending' ELSE ? END",
            "origin = 'manual'", 'frozen = ?', 'updated_at = ?'];
        const params = [String(status || 'active').slice(0, 40), frozen === true, getBeijingTimestamp()];
        if (confidence !== null && confidence !== undefined) { parts.splice(1, 0, 'confidence = ?'); params.splice(1, 0, normalizeConfidence(confidence)); }
        if (description !== null && description !== undefined) { parts.splice(1, 0, 'description = ?'); params.splice(1, 0, String(description).slice(0, 1000)); }
        params.push(claimId);
        await exec(`UPDATE knowledge_graph_claims SET ${parts.join(', ')} WHERE id = ?`, params);
    }
    return claimIds;
}

async function rejectGraphClaimEvidenceByRelation(legacyRelationId, deps = {}) {
    const q = deps.query || query;
    const exec = deps.execute || execute;
    const relationId = normalizeId(legacyRelationId);
    if (!relationId) return [];
    const rows = await q('SELECT claim_id FROM knowledge_graph_claim_evidence WHERE legacy_relation_id = ?', [relationId]);
    await exec(`UPDATE knowledge_graph_claim_evidence SET source_state = 'rejected', updated_at = ? WHERE legacy_relation_id = ?`, [getBeijingTimestamp(), relationId]);
    const claimIds = [...new Set(rows.map(row => normalizeId(row.claim_id)).filter(Boolean))];
    await refreshGraphClaims(claimIds, deps);
    return claimIds;
}

async function refreshAffectedClaims(trx, claimIds, signal) {
    const ids = [...new Set(claimIds.map(normalizeId).filter(Boolean))].sort((a, b) => a - b);
    for (let start = 0; start < ids.length; start += 200) {
        signal?.throwIfAborted();
        await refreshGraphClaims(ids.slice(start, start + 200), { query: trx.query.bind(trx) });
    }
}

async function invalidateGraphClaimEvidenceForDocument({ docId, userId } = {}, deps = {}) {
    const exec = deps.execute || execute;
    const q = deps.query || query;
    const safeDocId = normalizeId(docId);
    if (!safeDocId) return { evidence: 0, claims: 0 };
    if (!deps.query) return transaction(trx => invalidateGraphClaimEvidenceForDocument({ docId, userId }, trx));
    const owner = userId ? ' AND user_id = ?' : '';
    const params = userId ? [safeDocId, userId] : [safeDocId];
    // 兼容旧版失效后重算中断的记录，重放时也要找回已经撤下的事实。
    const rows = await q(`SELECT DISTINCT claim_id FROM knowledge_graph_claim_evidence
        WHERE source_doc_id = ? AND source_state IN ('active', 'inactive') ${owner}`, params);
    const evidence = await exec(`
        UPDATE knowledge_graph_claim_evidence SET source_state = 'inactive', updated_at = ?
        WHERE source_doc_id = ? AND source_state = 'active' ${owner}
    `, [getBeijingTimestamp(), ...params]);
    await refreshAffectedClaims(deps, rows.map(row => row.claim_id));
    return { evidence: Number(evidence || 0), claims: rows.length };
}

async function mergeGraphClaims({ userId, sourceEntityId, targetEntityId } = {}, deps = {}) {
    const q = deps.query || query;
    const q1 = deps.queryOne || queryOne;
    const exec = deps.execute || execute;
    const sourceId = normalizeId(sourceEntityId);
    const targetId = normalizeId(targetEntityId);
    const safeUserId = normalizeId(userId);
    if (!safeUserId || !sourceId || !targetId || sourceId === targetId) return { merged: 0 };
    const claims = await q(`
        SELECT * FROM knowledge_graph_claims
        WHERE user_id = ? AND (source_entity_id = ? OR target_entity_id = ?)
        ORDER BY id ASC
    `, [safeUserId, sourceId, sourceId]);
    let merged = 0;
    for (const claim of claims) {
        const nextSource = Number(claim.source_entity_id) === sourceId ? targetId : Number(claim.source_entity_id);
        const nextTarget = Number(claim.target_entity_id) === sourceId ? targetId : Number(claim.target_entity_id);
        if (nextSource === nextTarget) {
            await exec('DELETE FROM knowledge_graph_claims WHERE id = ?', [claim.id]);
            merged += 1;
            continue;
        }
        const existing = await q1(`
            SELECT * FROM knowledge_graph_claims
            WHERE user_id = ? AND source_entity_id = ? AND target_entity_id = ? AND relation_type = ? AND id <> ?
            FOR UPDATE
        `, [safeUserId, nextSource, nextTarget, claim.relation_type, claim.id]);
        if (existing) {
            const evidenceRows = await q('SELECT * FROM knowledge_graph_claim_evidence WHERE claim_id = ?', [claim.id]);
            for (const evidence of evidenceRows) {
                await exec(`
                    INSERT INTO knowledge_graph_claim_evidence (
                        claim_id, user_id, legacy_relation_id, source_doc_id, source_chunk_id, source_state,
                        extraction_method, extractor_version, stance, confidence, excerpt_text, excerpt_hash, locator_json, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
                    ON CONFLICT (claim_id, source_doc_id, source_chunk_id) DO UPDATE
                    SET legacy_relation_id = COALESCE(EXCLUDED.legacy_relation_id, knowledge_graph_claim_evidence.legacy_relation_id),
                        confidence = EXCLUDED.confidence, stance = EXCLUDED.stance,
                        excerpt_text = EXCLUDED.excerpt_text, excerpt_hash = EXCLUDED.excerpt_hash,
                        locator_json = EXCLUDED.locator_json, source_state = EXCLUDED.source_state,
                        extraction_method = EXCLUDED.extraction_method, extractor_version = EXCLUDED.extractor_version,
                        updated_at = EXCLUDED.updated_at
                    WHERE (EXCLUDED.source_state = 'active' AND knowledge_graph_claim_evidence.source_state <> 'active')
                        OR (EXCLUDED.source_state = knowledge_graph_claim_evidence.source_state AND (
                            (EXCLUDED.stance = 'contradicts' AND knowledge_graph_claim_evidence.stance <> 'contradicts')
                            OR (EXCLUDED.stance = knowledge_graph_claim_evidence.stance AND
                                EXCLUDED.extraction_method = 'manual' AND knowledge_graph_claim_evidence.extraction_method <> 'manual')
                        ))
                `, [existing.id, evidence.user_id, evidence.legacy_relation_id, evidence.source_doc_id, evidence.source_chunk_id,
                    evidence.source_state, evidence.extraction_method, evidence.extractor_version,
                    evidence.stance || 'supports', evidence.confidence, evidence.excerpt_text || '',
                    evidence.excerpt_hash, JSON.stringify(evidence.locator_json || {}), evidence.created_at, getBeijingTimestamp()]);
            }
            if (claim.frozen && !existing.frozen) {
                await exec(`UPDATE knowledge_graph_claims SET frozen = TRUE, origin = 'manual',
                    status = ?, confidence = ?, description = ? WHERE id = ? AND user_id = ?`,
                [claim.status, claim.confidence, claim.description, existing.id, safeUserId]);
            }
            await exec('DELETE FROM knowledge_graph_claims WHERE id = ?', [claim.id]);
            await refreshGraphClaim(existing.id, deps);
        } else {
            await exec(`UPDATE knowledge_graph_claims SET source_entity_id = ?, target_entity_id = ?, updated_at = ? WHERE id = ?`, [nextSource, nextTarget, getBeijingTimestamp(), claim.id]);
            await refreshGraphClaim(claim.id, deps);
        }
        merged += 1;
    }
    return { merged };
}

module.exports = {
    refreshAffectedClaims,
    captureActiveManualGraphSources,
    invalidateGraphClaimEvidenceForDocument,
    mergeGraphClaims,
    rejectGraphClaimEvidenceByRelation,
    restoreActiveManualGraphSources,
    setGraphClaimManualReview,
    upsertGraphClaimEvidence,
    upsertIndexedGraphEvidence
};
