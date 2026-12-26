'use strict';

const { isPgStatementTimeout } = require('../db/client');
const { readKnowledgeRows } = require('./knowledge-read-budget');
const { getRequestId } = require('../services/request-context');
const { logger } = require('../logger');

const GRAPH_LIST_TOTAL_CAP = 10000;

// 为简要统计、重复实体检查和响应留出时间。已有会话沿用当前事务的可见范围和时限。
function query(sql, params, budgetMs = 1500) {
    return readKnowledgeRows(sql, params, budgetMs);
}

async function getGraphSummaryCounts({
    entityAccess, entityScope, relationAccess, relationScope, mentionAccess, mentionScope,
    documentReadySql, entityEvidenceSql, lowConfidenceThreshold
}) {
    const mentions = `FROM knowledge_entity_mentions m
        JOIN knowledge_docs d ON d.id = m.doc_id AND ${documentReadySql}
        WHERE ${mentionAccess.sql} AND (m.source_state = 'active' OR m.source_state IS NULL) ${mentionScope.sql}`;
    const mentionParams = [...mentionAccess.params, ...mentionScope.params];
    const relationParams = [...relationAccess.params, ...relationScope.params];
    const entityParams = [...entityAccess.params, ...entityScope.params];
    // 合并三类窄记录后按实体编号归组，避免统计信息滞后时为每个提及分组反复扫描同一账号的实体。
    // 限定范围时，原始来源在范围内的实体也可能仅在范围外有有效提及。
    const scoped = Boolean(entityScope.sql);
    try {
        const [counts] = await query(`
            WITH scoped_relations AS (
                SELECT r.source_entity_id, r.target_entity_id, r.status, r.confidence, d.id IS NOT NULL AS ready
                FROM knowledge_relations r
                LEFT JOIN knowledge_docs d ON d.id = r.source_doc_id
                    AND COALESCE(r.source_state, 'active') = 'active' AND ${documentReadySql}
                WHERE ${relationAccess.sql} AND r.status IN ('active', 'pending') ${relationScope.sql}
            ), by_entity AS (
                SELECT id, MAX(type) AS type, BOOL_OR(is_entity) ${scoped ? '' : 'AND BOOL_OR(is_mention)'} AS visible,
                       BOOL_OR(connected) AS connected, COUNT(*) FILTER (WHERE is_mention) AS mentions
                FROM (
                    SELECT e.id, e.type, TRUE AS is_entity, FALSE AS is_mention, FALSE AS connected
                    FROM knowledge_entities e WHERE ${entityAccess.sql} AND e.deleted_at IS NULL
                        ${scoped ? `AND ${entityEvidenceSql} ${entityScope.sql}` : ''}
                    UNION ALL
                    SELECT m.entity_id, NULL, FALSE, TRUE, FALSE ${mentions}
                    UNION ALL
                    SELECT endpoint.id, NULL, FALSE, FALSE, TRUE FROM scoped_relations r
                    CROSS JOIN LATERAL (VALUES (r.source_entity_id), (r.target_entity_id)) endpoint(id)
                    WHERE r.ready
                ) records GROUP BY id
            ), entity_types AS (
                SELECT type, COUNT(*) FILTER (WHERE visible) AS count,
                       COUNT(*) FILTER (WHERE visible AND NOT connected) AS orphans, SUM(mentions) AS mentions
                FROM by_entity GROUP BY type
            )
            SELECT COUNT(*) FILTER (WHERE ready AND status = 'active') AS relations,
                   COUNT(*) FILTER (WHERE ready AND status = 'pending') AS pending,
                   COUNT(*) FILTER (WHERE ready AND confidence < ?) AS low_confidence,
                   COUNT(*) FILTER (WHERE NOT ready) AS source_less,
                   (SELECT SUM(count) FROM entity_types) AS entities,
                   (SELECT SUM(orphans) FROM entity_types) AS orphans,
                   (SELECT json_agg(t) FROM (
                        SELECT type, count FROM entity_types WHERE count > 0 ORDER BY count DESC, type ASC LIMIT 12
                   ) t) AS top_types,
                   (SELECT COALESCE(SUM(mentions), 0) FROM entity_types) AS mentions
            FROM scoped_relations
        `, [...relationParams, ...entityParams, ...mentionParams, lowConfidenceThreshold], 5000);
        return counts;
    } catch (error) {
        if (!isPgStatementTimeout(error)) throw error;
    }

    // 四个计数分别截断，避免一个状态占满名额后把另一状态错误地显示为零。
    const cap = GRAPH_LIST_TOTAL_CAP;
    const relationCount = `(SELECT COUNT(*) FROM (
        SELECT 1 FROM knowledge_relations r
        JOIN knowledge_docs d ON d.id = r.source_doc_id AND ${documentReadySql}
        WHERE ${relationAccess.sql} AND COALESCE(r.source_state, 'active') = 'active' ${relationScope.sql}
          AND r.status = ? LIMIT ?
    ) bounded)`;
    const [counts] = await query(`
        SELECT (SELECT COUNT(*) FROM (
                    SELECT 1 FROM knowledge_entities e WHERE ${entityAccess.sql} AND e.deleted_at IS NULL
                    AND ${entityEvidenceSql} ${entityScope.sql} LIMIT ?
                ) bounded) AS entities,
               ${relationCount} AS relations, ${relationCount} AS pending,
               (SELECT COUNT(*) FROM (SELECT 1 ${mentions} LIMIT ?) bounded) AS mentions
    `, [...entityParams, cap + 1, ...relationParams, 'active', cap + 1, ...relationParams, 'pending', cap + 1,
        ...mentionParams, cap + 1], 3000);
    const capped = {};
    for (const key of ['entities', 'relations', 'pending', 'mentions']) {
        capped[key] = counts[key] > cap;
        counts[key] = Math.min(counts[key], cap);
    }
    return { ...counts, capped };
}

async function countGraphRowsBounded(fromWhereSql, params, { known, complete, phase }) {
    if (complete) return { total: Math.min(known, GRAPH_LIST_TOTAL_CAP), totalCapped: known > GRAPH_LIST_TOTAL_CAP };
    try {
        const [row] = await query(`SELECT COUNT(*) AS count FROM (SELECT 1 ${fromWhereSql} LIMIT ?) bounded`, [...params, GRAPH_LIST_TOTAL_CAP + 1], 2000);
        const count = Number(row.count);
        return { total: Math.min(count, GRAPH_LIST_TOTAL_CAP), totalCapped: count > GRAPH_LIST_TOTAL_CAP };
    } catch (error) {
        if (!isPgStatementTimeout(error)) throw error;
        logger.warn({ requestId: getRequestId(), phase, code: error.code }, '图谱总数统计超时，保留已读取的列表');
        return { total: Math.min(known, GRAPH_LIST_TOTAL_CAP), totalCapped: true };
    }
}

async function queryRankedCandidates({
    whereSql, params = [], candidateLimit, degreeCap,
    mentionScope, relationAccess1, relationScope1, relationAccess2, relationScope2, relationEvidenceReady1, relationEvidenceReady2
}) {
    return await query(`
        WITH candidates AS MATERIALIZED (
            SELECT e.*
            FROM knowledge_entities e
            WHERE ${whereSql}
            ORDER BY e.evidence_count DESC, e.updated_at DESC, e.id DESC
            LIMIT ?
        )
        SELECT e.*,
               mc.count AS mention_count,
               r1.count AS source_relation_count,
               r2.count AS target_relation_count
        FROM candidates e
        CROSS JOIN LATERAL (
            SELECT COUNT(*) AS count FROM (
                SELECT 1 FROM knowledge_entity_mentions m
                WHERE m.entity_id = e.id AND COALESCE(m.source_state, 'active') = 'active' ${mentionScope.sql}
                LIMIT ?
            ) capped
        ) mc
        CROSS JOIN LATERAL (
            SELECT COUNT(*) AS count FROM (
                SELECT 1 FROM knowledge_relations r1
                WHERE r1.source_entity_id = e.id AND r1.status = 'active'
                  AND ${relationEvidenceReady1} AND (${relationAccess1.sql}) ${relationScope1.sql}
                LIMIT ?
            ) capped
        ) r1
        CROSS JOIN LATERAL (
            SELECT COUNT(*) AS count FROM (
                SELECT 1 FROM knowledge_relations r2
                WHERE r2.target_entity_id = e.id AND r2.status = 'active'
                  AND ${relationEvidenceReady2} AND (${relationAccess2.sql}) ${relationScope2.sql}
                LIMIT ?
            ) capped
        ) r2
    `, [
        ...params, candidateLimit,
        ...mentionScope.params, degreeCap,
        ...relationAccess1.params, ...relationScope1.params, degreeCap,
        ...relationAccess2.params, ...relationScope2.params, degreeCap
    ], 4500);
}

async function listGraphEntityCandidates(options) {
    const { whereSql, params, candidateLimit, limit, offset, skipLateral = false } = options;
    if (!skipLateral && candidateLimit > 0) {
        try {
            const rows = await queryRankedCandidates(options);
            const counted = await countGraphRowsBounded(`FROM knowledge_entities e WHERE ${whereSql}`, params,
                { known: rows.length, complete: rows.length < candidateLimit, phase: 'entity_total' });
            return { rows, ...counted };
        } catch (error) {
            if (!isPgStatementTimeout(error)) throw error;
        }
    }
    // 深分页或统计超时时跳过逐实体 LATERAL 计数，避免大 offset 放大候选扫描窗口。
    const page = await query(`
        SELECT e.* FROM knowledge_entities e WHERE ${whereSql}
        ORDER BY e.evidence_count DESC, e.updated_at DESC, e.id DESC LIMIT ? OFFSET ?
    `, [...params, limit + 1, offset], 3000);
    const rows = page.slice(0, limit).map(row => ({ ...row, mention_count: null, relation_count: null, countsUnavailable: true }));
    if (!skipLateral) {
        logger.warn({ requestId: getRequestId(), phase: 'entity_counts', code: '57014' }, '图谱实体统计超时，已按证据数返回实体');
    }
    const known = rows.length ? offset + rows.length : 0;
    return { rows, partial: true, total: Math.min(known, GRAPH_LIST_TOTAL_CAP),
        totalCapped: page.length > limit || known > GRAPH_LIST_TOTAL_CAP || (!rows.length && offset > 0) };
}

module.exports = { getGraphSummaryCounts, query, countGraphRowsBounded, listGraphEntityCandidates };
