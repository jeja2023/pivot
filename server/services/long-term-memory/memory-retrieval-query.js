const { query, queryOne } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const { logger } = require('../../logger');
const { readTypedEnv } = require('../../config/env-registry');
const { buildKeywordCandidates, generateEmbedding, cosineSimilarity } = require('../rag-index');
const { filterMemoriesForRetrieval } = require('../memory-governance');
const {
    MEMORY_STATUS,
    DEFAULT_MAX_INJECTED_MEMORIES,
    normalizeScopeReference
} = require('./memory-utils');
const { serializeMemory } = require('./memory-serialization');
const {
    parseEmbedding,
    keywordScore,
    rankIndependentMemoryCandidates
} = require('./memory-retrieval');
const { isLongTermMemoryEnabled } = require('./memory-gate');
const { isGeneralResponsePreference, responsePreferenceKey } = require('./memory-candidate-policy');

const MEMORY_RETRIEVAL_MIN_RELEVANCE = readTypedEnv('LONG_TERM_MEMORY_MIN_RELEVANCE');

const currentEvidence = `(superseded_at IS NULL OR superseded_at > NOW())
    AND NOT EXISTS (SELECT 1 FROM memory_source_evidence e WHERE e.memory_id = memories.id AND e.review_required_at IS NOT NULL)`;

function buildMemoryScopeFilter(options = {}) {
    const sessionId = normalizeScopeReference(options.sessionId || options.session_id);
    const projectId = normalizeScopeReference(options.projectId || options.project_id);
    const scopeWhere = ["scope = 'user'", "scope = 'global'"];
    const scopeParams = [];
    if (sessionId) {
        scopeWhere.push("(scope = 'session' AND (scope_reference = ? OR (scope_reference = '' AND source_session_id = ?)))");
        scopeParams.push(sessionId, sessionId);
    }
    if (projectId) {
        scopeWhere.push("(scope = 'project' AND (project_id = ? OR scope_reference = ?))");
        scopeParams.push(projectId, projectId);
    }
    return { scopeSql: `(${scopeWhere.join(' OR ')}) AND ${currentEvidence}`, scopeParams };
}

function memoryCandidateLimit(limit) {
    return Math.max(32, Math.min(Math.max(Number(limit || 8) * 12, 80), 500));
}

async function selectLexicalMemoryCandidates(userId, queryText, now, scopeFilter, limit) {
    const terms = buildKeywordCandidates(queryText, 24)
        .map(term => String(term || '').trim())
        .filter(Boolean)
        .slice(0, 24);
    if (!terms.length) return [];
    const content = "COALESCE(NULLIF(search_content, ''), content)";
    const matchSql = terms.map(() => `${content} ILIKE ?`).join(' OR ');
    const scoreSql = `GREATEST(${terms.map(() => `similarity(${content}, ?)`).join(', ')})`;
    const baseParams = [Number(userId), MEMORY_STATUS.active, now, now, ...scopeFilter.scopeParams];
    try {
        const rows = await query(`
            SELECT *, ${scoreSql} AS lexical_score
            FROM memories
            WHERE user_id = ? AND status = ? AND (expires_at IS NULL OR expires_at > ?)
              AND (valid_from IS NULL OR valid_from <= ?)
              AND ${scopeFilter.scopeSql} AND (${matchSql})
            ORDER BY lexical_score DESC, updated_at DESC, id DESC
            LIMIT ?
        `, [...terms, ...baseParams, ...terms.map(term => `%${term}%`), limit]);
        return rows.map(row => ({
            ...row,
            // pg_trgm 对中文 ILIKE 命中仍可能返回 0；保留数据库候选过滤，
            // 再用确定性的分词分数排序，避免中文候选在 RRF 前丢失。
            __lexical: Math.max(Number(row.lexical_score || 0), keywordScore(row, queryText))
        })).filter(row => row.__lexical > 0)
            .sort((left, right) => right.__lexical - left.__lexical || Number(right.id) - Number(left.id))
            .map((row, index) => ({ ...row, __lexicalRank: index + 1 }));
    } catch (error) {
        logger.warn({ userId, err: error.message }, '长期记忆词法候选下推失败，回退应用层词法候选');
        const rows = await query(`
            SELECT * FROM memories
            WHERE user_id = ? AND status = ? AND (expires_at IS NULL OR expires_at > ?)
              AND (valid_from IS NULL OR valid_from <= ?)
              AND ${scopeFilter.scopeSql}
            ORDER BY updated_at DESC, id DESC
            LIMIT ?
        `, [...baseParams, Math.min(limit * 5, 2000)]);
        return rows.map(row => ({ ...row, __lexical: keywordScore(row, queryText) }))
            .filter(row => row.__lexical > 0)
            .sort((left, right) => right.__lexical - left.__lexical || Number(right.id) - Number(left.id))
            .slice(0, limit)
            .map((row, index) => ({ ...row, __lexicalRank: index + 1 }));
    }
}

async function selectDenseMemoryCandidates(userId, queryVector, now, scopeFilter, limit) {
    if (!Array.isArray(queryVector) || queryVector.length === 0) return [];
    const baseParams = [Number(userId), MEMORY_STATUS.active, now, now, ...scopeFilter.scopeParams];
    const vectorTextPattern = "'^\\s*\\[\\s*-?(?:[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(?:\\s*,\\s*-?(?:[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?))*\\s*\\]\\s*$'";
    const vectorExpression = `embedding::vector(${queryVector.length})`;
    try {
        const rows = await query(`
            SELECT *, 1 - (${vectorExpression} <=> ?::vector) AS dense_score
            FROM memories
            WHERE user_id = ? AND status = ? AND (expires_at IS NULL OR expires_at > ?)
              AND (valid_from IS NULL OR valid_from <= ?)
              AND ${scopeFilter.scopeSql}
              AND embedding IS NOT NULL
              AND trim(embedding::text) ~ ${vectorTextPattern}
              AND embedding_dimensions = ?
            ORDER BY ${vectorExpression} <=> ?::vector ASC, id ASC
            LIMIT ?
        `, [JSON.stringify(queryVector), ...baseParams, queryVector.length, JSON.stringify(queryVector), limit]);
        return rows.map((row, index) => ({ ...row, __semantic: Math.max(0, Number(row.dense_score || 0)), __semanticRank: index + 1 }));
    } catch (error) {
        logger.warn({ userId, err: error.message }, '长期记忆向量候选下推失败，回退应用层语义候选');
        const rows = await query(`
            SELECT * FROM memories
            WHERE user_id = ? AND status = ? AND (expires_at IS NULL OR expires_at > ?)
              AND (valid_from IS NULL OR valid_from <= ?)
              AND ${scopeFilter.scopeSql} AND embedding IS NOT NULL
            ORDER BY updated_at DESC, id DESC LIMIT ?
        `, [...baseParams, Math.min(limit * 5, 2000)]);
        return rows.map(row => {
            const vector = parseEmbedding(row.embedding);
            return { ...row, __semantic: vector && vector.length === queryVector.length ? Math.max(0, cosineSimilarity(queryVector, vector)) : 0 };
        }).filter(row => row.__semantic > 0)
            .sort((left, right) => right.__semantic - left.__semantic || Number(right.id) - Number(left.id))
            .slice(0, limit)
            .map((row, index) => ({ ...row, __semanticRank: index + 1 }));
    }
}

async function currentMemoryRows(userId, ids, scopeFilter) {
    return query(`SELECT * FROM memories WHERE user_id=? AND status='active' AND id=ANY(?::bigint[])
        AND (expires_at IS NULL OR expires_at > NOW()) AND (valid_from IS NULL OR valid_from <= NOW())
        AND ${scopeFilter.scopeSql}`, [Number(userId), ids, ...scopeFilter.scopeParams]);
}

async function memoryMatchesCurrent(userId, matches, options) {
    if (!matches?.length) return true;
    const live = await currentMemoryRows(userId, matches.map(item => item.id), buildMemoryScopeFilter(options));
    const allowed = await filterMemoriesForRetrieval(userId, live);
    return await isLongTermMemoryEnabled(userId) && matches.every(item => allowed.some(row =>
        Number(row.id) === Number(item.id) && item.content === row.content && item.scope === row.scope));
}

async function prepareMemoryCandidates(userId, queryText, options) {
    const normalizedQuery = String(queryText || '').trim();
    if (!normalizedQuery || options.signal?.aborted || !(await isLongTermMemoryEnabled(userId)) || options.signal?.aborted) return null;
    const now = getBeijingTimestamp();
    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || DEFAULT_MAX_INJECTED_MEMORIES, 20));
    const scopeFilter = buildMemoryScopeFilter(options);
    const candidateLimit = memoryCandidateLimit(limit);
    const hasEmbeddings = queryOne(`
            SELECT 1 AS found FROM memories
            WHERE user_id = ? AND status = ? AND embedding IS NOT NULL
              AND (expires_at IS NULL OR expires_at > ?) AND (valid_from IS NULL OR valid_from <= ?)
              AND ${scopeFilter.scopeSql}
            LIMIT 1
        `, [Number(userId), MEMORY_STATUS.active, now, now, ...scopeFilter.scopeParams]).catch(error => {
        logger.warn({ userId, err: error.message }, '长期记忆向量候选可用性检查失败，按词法候选继续');
        return false;
    });
    const lexical = Promise.all([
        selectLexicalMemoryCandidates(userId, normalizedQuery, now, scopeFilter, candidateLimit),
        // 语言、篇幅和格式偏好适用于普通问题，即使问题未重复偏好关键词。
        query(`SELECT id,content,scope,scope_reference,project_id,type,updated_at FROM memories
            WHERE user_id=? AND status='active' AND type='preference'
              AND (expires_at IS NULL OR expires_at > ?) AND (valid_from IS NULL OR valid_from <= ?)
              AND ${scopeFilter.scopeSql} ORDER BY id DESC`, [Number(userId), now, now, ...scopeFilter.scopeParams])
            .then(rows => rows.filter(isGeneralResponsePreference)
                .map(row => ({ ...row, __lexical: keywordScore(row, normalizedQuery), __defaultPreference: true })))
    ]).then(value => ({ value }), error => ({ error }));
    return { normalizedQuery, now, limit, scopeFilter, candidateLimit, hasEmbeddings, lexical };
}

async function rankPreparedMemoryCandidates(userId, prepared, options) {
    if (!prepared || options.signal?.aborted) return [];
    const { normalizedQuery, now, limit, scopeFilter, candidateLimit, hasEmbeddings, lexical } = prepared;
    let queryVector = null;
    if (await hasEmbeddings && !options.signal?.aborted && await isLongTermMemoryEnabled(userId)) {
        try {
            queryVector = options.routeEmbedding?.text === normalizedQuery
                ? options.routeEmbedding.vector
                : await generateEmbedding(normalizedQuery, null, null, userId, {
                    user: options.user || null,
                    source: 'memory_embedding',
                    timeoutMs: options.embeddingTimeoutMs,
                    signal: options.signal
                });
        } catch (err) {
            if (!options.signal?.aborted) logger.warn({ userId, err: err.message }, '长期记忆查询向量生成失败，已回退关键词排序');
        }
    }

    if (options.signal?.aborted) return [];
    const [candidates, denseRows] = await Promise.all([
        lexical, queryVector ? selectDenseMemoryCandidates(userId, queryVector, now, scopeFilter, candidateLimit) : []
    ]);
    if (candidates.error) throw candidates.error;
    const [lexicalRows, defaultRows] = candidates.value;
    const merged = new Map();
    for (const row of [...defaultRows, ...lexicalRows, ...denseRows]) {
        const id = Number(row?.id);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        merged.set(id, { ...(merged.get(id) || {}), ...row, id });
    }
    if (!merged.size || options.signal?.aborted) return [];
    // 词法预取可能早于用户的撤回或纠正。仅允许此刻仍可用、正文未变的候选进入模型。
    const live = await currentMemoryRows(userId, [...merged.keys()], scopeFilter);
    const allowed = await filterMemoriesForRetrieval(userId, live.filter(row => merged.get(Number(row.id))?.content === row.content));
    if (!allowed.length || options.signal?.aborted || !(await isLongTermMemoryEnabled(userId))) return [];
    const priorities = { session: 3, project: 2, user: 1, global: 1 };
    const preferenceKeys = new Set();
    const rows = allowed.sort((a,b) => (priorities[b.scope] || 0) - (priorities[a.scope] || 0) || Number(b.id) - Number(a.id))
        .filter(row => {
            const dimension = row.type === 'preference' && responsePreferenceKey(row.content);
            if (!dimension) return true;
            if (preferenceKeys.has(dimension)) return false;
            preferenceKeys.add(dimension);
            return true;
        }).map(row => ({ ...merged.get(Number(row.id)), ...row }));
    const ranked = rankIndependentMemoryCandidates(rows, normalizedQuery, queryVector, {
        limit,
        candidateLimit,
        minRelevance: MEMORY_RETRIEVAL_MIN_RELEVANCE
    });
    return ranked.map(item => ({
        ...serializeMemory(item),
        score: item.score,
        relevance: item.relevance,
        recent: item.recent,
        lexical: item.lexical,
        semantic: item.semantic,
        rrf: item.rrf,
        usageReason: item.usageReason
    }));
}

async function retrieveLongTermMemories(userId, queryText, options = {}) {
    return await rankPreparedMemoryCandidates(userId, await prepareMemoryCandidates(userId, queryText, options), options);
}

function prepareChatMemoryLookup(userId, queryText, options) {
    const pending = prepareMemoryCandidates(userId, queryText, options).then(value => ({ value }), error => ({ error }));
    return async routeEmbedding => {
        const prepared = await pending;
        if (prepared.error) throw prepared.error;
        return await rankPreparedMemoryCandidates(userId, prepared.value, { ...options, routeEmbedding });
    };
}

module.exports = {
    memoryMatchesCurrent,
    retrieveLongTermMemories,
    prepareChatMemoryLookup
};
