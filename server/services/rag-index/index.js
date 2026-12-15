const { createHash } = require('node:crypto');
const { query, queryOne } = require('../../db/client');
const { logger } = require('../../logger');
const {
    normalizeCacheQuery,
    getFromCache,
    setToCache
} = require('../rag-cache');
const {
    recordRagRetrieval,
    recordRagIngest
} = require('../rag-metrics');
const {
    buildRagSearchContent,
    buildRagDisplayTerms,
    buildRagRequiredTerms,
    buildRagSearchTerms
} = require('../rag-tokenizer');
const {
    getGraphContextForQuery,
    safeIndexKnowledgeGraphForChunks
} = require('../knowledge-graph');
const knowledgeRepository = require('../../repositories/knowledge');
const {
    buildRetrievalScopeSql,
    normalizeRetrievalScope
} = require('./retrieval-scope-builder');
const { attachCitationKeys: attachCitationKeysBase } = require('./citation-keys');
const { hydrateCandidateEmbeddings, hydrateMmrEntries, retainAuthorizedDenseCandidates } = require('./candidate-embeddings');
const {
    getSystemEmbeddingConfig,
    getEmbeddingProfile,
    getRagConfigAsync,
    getHybridRetrievalConfig,
    getChunkSizeForDocTypeAsync
} = require('../rag-config');
const { getRagLimits } = require('../resource-limits');
const { ensureKnowledgeVectorIndex } = require('../knowledge-vector-index');
const { chunkText, chunkDocument, detectDocType } = require('../rag-chunker');
const { recordSlowRagRetrieval } = require('../observability');
const { rerankCandidates } = require('../rerank-client');
const {
    applyFeedbackRanking,
    attachCitationConfidence,
    calculateCitationConfidence,
    rejectLowConfidenceResults,
    rerankHybridCandidates
} = require('./ranking');
const {
    buildFtsOrQuery,
    buildKeywordCandidates,
    buildPostgresTsQuery,
    buildRagCacheScope: buildRagCacheScopeBase,
    formatInjectedContext,
    loadRagFeedbackSignals: loadRagFeedbackSignalsBase,
    normalizeRetrievalDebugMatch
} = require('./retrieval-context');

const MAX_DEBUG_CANDIDATE_LIMIT = 1000;
const {
    KEYWORD_FALLBACK_MIN_SCORE,
    getEmbeddingRequestTimeoutMs,
    getRagIndexEmbeddingTimeoutMs,
    normalizeEmbeddingVector,
    normalizeEmbeddingVectors,
    resolveEmbeddingUrl,
    buildEmbeddingPayload,
    getEmbeddingRuntimeGuardUser,
    requestEmbedding,
    requestEmbeddings,
    testEmbeddingConnection,
    generateEmbedding,
    generateEmbeddings,
    generateEmbeddingsAdaptive,
    buildEmbeddingInputBatches,
    formatEmbeddingQuery,
    cosineSimilarity
} = require('./embedding-client');

async function applyExternalRerank(candidates, query, source) {
    return (await rerankCandidates(query, candidates, { source })).candidates;
}

async function generateKnowledgeQueryEmbedding(query, userId, user = null, { signal, timeoutMs } = {}) {
    const embeddingConfig = getSystemEmbeddingConfig();
    return await generateEmbedding(
        formatEmbeddingQuery(query, embeddingConfig),
        embeddingConfig.mode,
        embeddingConfig.http,
        null,
        { user, usageUserId: userId, signal, timeoutMs, source: 'knowledge_search' }
    );
}

// 为聊天热路径中的已解析 chunk embedding 设置有界缓存：反复解析
// 同一批 TEXT-JSON 向量并重新计算 L2 范数成本较高。
// 后台进程会原地补齐向量，同一分块编号与维度也可能对应不同向量。
const CHUNK_EMBEDDING_CACHE_MAX = Math.min(Math.max(
    Number.parseInt(process.env.RAG_EMBEDDING_CACHE_MAX, 10) || 5000,
    100
), 50000);
const chunkEmbeddingCache = new Map();

// 解析并计算 chunk embedding 的范数，同时缓存结果；当
// embedding 缺失、无效或维度与预期长度不匹配时返回 null。
function clearChunkEmbeddingCache() {
    chunkEmbeddingCache.clear();
}

function getChunkEmbedding(chunkId, rawEmbedding, expectedLength) {
    if (!rawEmbedding) return null;
    const digest = chunkId == null ? null : createHash('sha256').update(String(rawEmbedding)).digest('base64');
    if (chunkId != null) {
        const cached = chunkEmbeddingCache.get(chunkId);
        if (cached) {
            if (cached.digest === digest && cached.entry.vec.length === expectedLength) return cached.entry;
            chunkEmbeddingCache.delete(chunkId);
        }
    }
    let parsed;
    try {
        parsed = JSON.parse(rawEmbedding);
    } catch (e) {
        return null;
    }
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const vec = new Float32Array(parsed.length);
    let norm = 0;
    for (let i = 0; i < parsed.length; i += 1) {
        const value = Number(parsed[i]);
        if (!Number.isFinite(value)) return null;
        vec[i] = value;
        norm += value * value;
    }
    const entry = { vec, norm: Math.sqrt(norm) };
    if (chunkId != null) {
        if (chunkEmbeddingCache.size >= CHUNK_EMBEDDING_CACHE_MAX) {
            // 批量淘汰最旧的 50 项，避免每次写入单项颠簸
            const iterator = chunkEmbeddingCache.keys();
            for (let i = 0; i < 50; i += 1) {
                const key = iterator.next().value;
                if (key !== undefined) chunkEmbeddingCache.delete(key);
                else break;
            }
        }
        chunkEmbeddingCache.set(chunkId, { digest, entry });
    }
    return entry && entry.vec && entry.vec.length === expectedLength ? entry : null;
}

// 使用预先计算的查询范数，与缓存的 chunk 向量计算余弦相似度。
function cosineSimilarityCached(queryVector, queryNorm, chunkEntry) {
    if (queryNorm === 0 || chunkEntry.norm === 0) return 0;
    const vec = chunkEntry.vec;
    let dotProduct = 0;
    for (let i = 0; i < queryVector.length; i += 1) {
        dotProduct += queryVector[i] * vec[i];
    }
    return dotProduct / (queryNorm * chunkEntry.norm);
}

function computeVectorNorm(vector) {
    let norm = 0;
    for (let i = 0; i < vector.length; i += 1) {
        norm += vector[i] * vector[i];
    }
    return Math.sqrt(norm);
}

function buildRagCacheScope(userId, config = {}, scope = {}, user = null) {
    return buildRagCacheScopeBase(userId, config, scope, user, buildRetrievalScopeSql);
}

function loadRagFeedbackSignals(userId, queryText) {
    return loadRagFeedbackSignalsBase(userId, queryText, logger);
}

async function attachCitationKeys(chunks = []) {
    return await attachCitationKeysBase(chunks, { knowledgeRepository, logger });
}

async function selectFtsCandidates(userId, keywords, limit, scope = {}, user = null) {
    if (keywords.length === 0) return [];
    const tsQuery = buildPostgresTsQuery(keywords);
    const keywordWhere = keywords.map(() => '(c.search_content ILIKE ? OR c.content ILIKE ?)').join(' OR ');
    const scopeFilter = buildRetrievalScopeSql(scope, 'd', user);
    const ownerFilter = user ? '' : 'AND d.user_id = ?';
    const searchParams = keywords.flatMap(k => [`%${k}%`, `%${k}%`]);
    const scopeParams = user ? [...scopeFilter.params, ...scopeFilter.accessParams] : [userId, ...scopeFilter.params];

    try {
        if (!tsQuery) return [];
        return await query(`
            SELECT c.id, c.content, c.heading_path, c.chunk_index, c.char_start, c.char_end, d.name,
                   ts_rank_cd(
                       to_tsvector('simple', COALESCE(c.search_content, c.content)),
                       to_tsquery('simple', ?)
                   ) AS lexical_score
            FROM knowledge_chunks c
            JOIN knowledge_docs d ON c.doc_id = d.id
            ${scopeFilter.accessJoin}
            WHERE to_tsvector('simple', COALESCE(c.search_content, c.content)) @@ to_tsquery('simple', ?)
              ${ownerFilter}
              AND d.status IN ('ready', 'lexical_ready')
              AND d.deleted_at IS NULL
              AND COALESCE(d.is_enabled, 1) = 1
              ${scopeFilter.sql}
              ${scopeFilter.accessSql}
            ORDER BY lexical_score DESC, c.id DESC
            LIMIT ?
        `, [tsQuery, tsQuery, ...scopeParams, limit]);
    } catch (e) {
        // pg FTS 可能因旧库未建表达式索引、权限不足或异常词元降级。仍保留
        // pg_trgm + ILIKE 路径，保证升级窗口及历史库中的资料可检索。
        logger.warn({ err: e.message }, 'RAG FTS 词法检索失败，回退 trigram 文本检索');
        try {
            return await query(`
                SELECT c.id, c.content, c.heading_path, c.chunk_index, c.char_start, c.char_end, d.name
                FROM knowledge_chunks c
                JOIN knowledge_docs d ON c.doc_id = d.id
                ${scopeFilter.accessJoin}
                WHERE (${keywordWhere})
                  ${ownerFilter}
                  AND d.status IN ('ready', 'lexical_ready')
                  AND d.deleted_at IS NULL
                  AND COALESCE(d.is_enabled, 1) = 1
                  ${scopeFilter.sql}
                  ${scopeFilter.accessSql}
                ORDER BY c.id DESC
                LIMIT ?
            `, [...searchParams, ...scopeParams, limit]);
        } catch (fallbackError) {
            logger.warn({ err: fallbackError.message }, 'RAG 文本检索候选召回失败');
            return [];
        }
    }
}

async function selectLikeCandidates(userId, keywords, limit, scope = {}, user = null, displayTerms = null) {
    const rawTerms = Array.isArray(displayTerms) && displayTerms.length ? displayTerms : keywords;
    const terms = rawTerms.map(t => String(t || '').trim()).filter(Boolean).slice(0, 8);
    if (terms.length === 0) return [];
    const escapeLike = v => String(v || '').replace(/[\\%_]/g, '\\$&');
    const keywordWhere = terms.map(() => '(c.content ILIKE ? OR c.heading_path ILIKE ?)').join(' OR ');
    const likeParams = terms.flatMap(k => {
        const pattern = `%${escapeLike(k)}%`;
        return [pattern, pattern];
    });
    const lexicalScore = `GREATEST(${terms.map(() => "similarity(COALESCE(c.content, ''), ?)").join(', ')})`;
    const scopeFilter = buildRetrievalScopeSql(scope, 'd', user);
    const ownerFilter = user ? '' : 'AND d.user_id = ?';
    const scopeParams = user ? [...scopeFilter.params, ...scopeFilter.accessParams] : [userId, ...scopeFilter.params];
    try {
        return await query(`
            SELECT c.id, c.content, c.heading_path, c.chunk_index, c.char_start, c.char_end, d.name,
                   ${lexicalScore} AS lexical_score
            FROM knowledge_chunks c
            JOIN knowledge_docs d ON c.doc_id = d.id
            ${scopeFilter.accessJoin}
            WHERE 1 = 1 ${ownerFilter} AND d.status IN ('ready', 'lexical_ready') AND d.deleted_at IS NULL AND COALESCE(d.is_enabled, 1) = 1${scopeFilter.sql}${scopeFilter.accessSql} AND (${keywordWhere})
            ORDER BY lexical_score DESC, c.id DESC
            LIMIT ?
        `, [
            ...terms,
            ...scopeParams,
            ...likeParams,
            limit
        ]);
    } catch (error) {
        logger.warn({ err: error.message }, 'RAG LIKE 相关度排序下推失败，回退基础文本检索');
        return await query(`
            SELECT c.id, c.content, c.heading_path, c.chunk_index, c.char_start, c.char_end, d.name
            FROM knowledge_chunks c
            JOIN knowledge_docs d ON c.doc_id = d.id
            ${scopeFilter.accessJoin}
            WHERE 1 = 1 ${ownerFilter} AND d.status IN ('ready', 'lexical_ready') AND d.deleted_at IS NULL AND COALESCE(d.is_enabled, 1) = 1${scopeFilter.sql}${scopeFilter.accessSql} AND (${keywordWhere})
            ORDER BY c.id DESC
            LIMIT ?
        `, [...scopeParams, ...likeParams, limit]);
    }
}

async function selectLexicalCandidates(userId, queryText, candidateLimit, scope = {}, user = null) {
    const keywords = buildKeywordCandidates(queryText);
    const displayTerms = buildRagDisplayTerms(queryText);
    const ftsChunks = await selectFtsCandidates(userId, keywords, candidateLimit, scope, user);
    let chunks = (ftsChunks || []).slice();
    if (chunks.length < candidateLimit) {
        const existingIds = new Set(chunks.map(chunk => Number(chunk.id)));
        const likeChunks = (await selectLikeCandidates(userId, keywords, candidateLimit, scope, user, displayTerms))
            .filter(chunk => !existingIds.has(Number(chunk.id)));
        chunks = chunks.concat(likeChunks).slice(0, candidateLimit);
    }
    chunks.forEach((chunk, idx) => { chunk.__ftsRank = idx; });
    return chunks;
}

async function hasAccessibleChunks(userId, scope = {}, user = null) {
    const scopeFilter = buildRetrievalScopeSql(scope, 'd', user);
    const ownerFilter = user ? '' : 'AND d.user_id = ?';
    const row = await queryOne(`
        SELECT 1 AS found
        FROM knowledge_chunks c
        JOIN knowledge_docs d ON c.doc_id = d.id
        ${scopeFilter.accessJoin}
        WHERE 1 = 1 ${ownerFilter}
          AND d.status IN ('ready', 'lexical_ready')
          AND d.deleted_at IS NULL
          AND COALESCE(d.is_enabled, 1) = 1
          ${scopeFilter.sql}
          ${scopeFilter.accessSql}
        LIMIT 1
    `, (user ? [...scopeFilter.params, ...scopeFilter.accessParams] : [userId, ...scopeFilter.params]));
    return Boolean(row?.found);
}

function insertDenseCandidate(top, candidate, limit) {
    let low = 0;
    let high = top.length;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (top[middle].__denseScore >= candidate.__denseScore) low = middle + 1;
        else high = middle;
    }
    top.splice(low, 0, candidate);
    if (top.length > limit) top.pop();
}

async function selectDenseCandidates(userId, queryVector, limit, scope = {}, user = null) {
    if (!Array.isArray(queryVector) || !queryVector.length || limit <= 0) return [];
    const scopeFilter = buildRetrievalScopeSql(scope, 'd', user);
    const queryNorm = computeVectorNorm(queryVector);
    const embeddingProfile = getEmbeddingProfile(getSystemEmbeddingConfig());
    const top = [];
    let chunks = [];
    try {
        // 优先让 PostgreSQL/pgvector 完成同维度向量距离排序和候选截断，避免把整库
        // embedding 拉入 Node.js。仍在 JS 侧计算最终分数和 MMR，保持调试输出一致。
        chunks = (await knowledgeRepository.iterateAccessibleChunkEmbeddings({
            userId,
            scopeFilter,
            user,
            queryVector,
            embeddingProfile,
            limit
        })) || [];
    } catch (error) {
        // 兼容旧库、pgvector 版本差异或异常混合维度数据：只在下推路径失败时
        // 回退到原有访问过滤，不能因性能优化让知识库完全不可用。
        logger.warn({ err: error.message }, 'RAG 向量排序下推失败，回退到应用层计算');
        chunks = (await knowledgeRepository.iterateAccessibleChunkEmbeddings({
            userId,
            scopeFilter,
            user,
            embeddingProfile,
            limit: Math.min(Math.max(Number(limit) * 4, 100), 1000)
        })) || [];
    }
    for (const chunk of chunks) {
        const entry = chunk.embedding ? getChunkEmbedding(chunk.id, chunk.embedding, queryVector.length) : null;
        const denseScore = Number.isFinite(Number(chunk.dense_score))
            ? Number(chunk.dense_score)
            : entry ? cosineSimilarityCached(queryVector, queryNorm, entry) : null;
        if (!Number.isFinite(denseScore) || denseScore <= 0) continue;
        insertDenseCandidate(top, { ...chunk, __denseScore: denseScore, __entry: entry }, limit);
    }
    // 先复核稠密候选可见性。已获得距离的候选在重排前无需回传向量正文。
    const authorized = await retainAuthorizedDenseCandidates(top, ids => selectChunksByIds(userId, ids, ids.length, scope, user, true));
    authorized.forEach((chunk, idx) => { chunk.__denseRank = idx; });
    return authorized;
}

function mergeIndependentCandidates(lexicalCandidates, denseCandidates, graphCandidates = []) {
    const merged = new Map();
    const add = chunk => {
        if (!chunk?.id) return;
        const id = Number(chunk.id);
        const existing = merged.get(id) || {};
        merged.set(id, { ...existing, ...chunk, id });
    };
    lexicalCandidates.forEach(add);
    denseCandidates.forEach(add);
    graphCandidates.forEach((chunk, index) => add({ ...chunk, __graphRank: index }));
    return [...merged.values()];
}

async function selectChunksByIds(userId, chunkIds, limit, scope = {}, user = null, idsOnly = false) {
    const ids = [...new Set((chunkIds || []).map(id => Number.parseInt(id, 10)).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (ids.length === 0) return [];
    const placeholders = ids.slice(0, limit).map(() => '?').join(',');
    const scopeFilter = buildRetrievalScopeSql(scope, 'd', user);
    const ownerFilter = user ? '' : 'AND d.user_id = ?';
    // 补齐过程中同一文档可同时存在新旧模型的向量，词法召回仍保留原文。
    const profileParams = idsOnly ? [] : [getEmbeddingProfile(getSystemEmbeddingConfig())];
    return await query(`
        SELECT c.id${idsOnly ? '' : `, c.content, CASE WHEN COALESCE(c.embedding_profile, '') IN ('', ?) THEN c.embedding END AS embedding,
            c.heading_path, c.chunk_index, c.char_start, c.char_end, d.name`}
        FROM knowledge_chunks c
        JOIN knowledge_docs d ON c.doc_id = d.id
        ${scopeFilter.accessJoin}
        WHERE c.id IN (${placeholders})
          ${ownerFilter}
          AND d.status IN ('ready', 'lexical_ready')
          AND d.deleted_at IS NULL
          AND COALESCE(d.is_enabled, 1) = 1
          ${scopeFilter.sql}
          ${scopeFilter.accessSql}
        LIMIT ?
    `, [...profileParams, ...ids.slice(0, limit), ...(user ? [...scopeFilter.params, ...scopeFilter.accessParams] : [userId, ...scopeFilter.params]), limit]);
}

function hydrateScopedMmrEntries(candidates, userId, scope, user, dimensions) {
    return hydrateMmrEntries(candidates, ids => selectChunksByIds(userId, ids, ids.length, scope, user),
        (id, embedding) => getChunkEmbedding(id, embedding, dimensions));
}

// 两个已解析向量(含范数)之间的余弦相似度，用于 MMR 多样性度量。
function cosineEntries(a, b) {
    if (!a || !b || a.norm === 0 || b.norm === 0) return 0;
    const va = a.vec;
    const vb = b.vec;
    const len = Math.min(va.length, vb.length);
    let dot = 0;
    for (let i = 0; i < len; i += 1) dot += va[i] * vb[i];
    return dot / (a.norm * b.norm);
}

// 混合打分：稠密余弦 + FTS(BM25) 名次做 RRF 融合。返回全部候选（不做门控），
// 按融合分降序排列；每项含 denseScore / ftsRank / denseRank / fused / entry(向量)。
function scoreCandidatesHybrid(chunks, queryVector, hybrid) {
    const queryNorm = computeVectorNorm(queryVector);
    const scored = chunks.map(chunk => {
        let entry = chunk.__entry || null;
        let denseScore = Number.isFinite(chunk.__denseScore) ? chunk.__denseScore : null;
        try {
            if (!entry) entry = getChunkEmbedding(chunk.id, chunk.embedding, queryVector.length);
            if (denseScore == null && entry) denseScore = cosineSimilarityCached(queryVector, queryNorm, entry);
        } catch (e) {
            logger.warn({ chunkId: chunk.id, err: e.message }, 'RAG 向量解析失败，已跳过分片');
        }
        return {
            chunkId: chunk.id,
            text: chunk.content,
            source: chunk.name,
            documentName: chunk.name,
            headingPath: chunk.heading_path || '',
            chunkIndex: Number(chunk.chunk_index || 0),
            charStart: chunk.char_start != null && Number.isInteger(Number(chunk.char_start)) ? Number(chunk.char_start) : null,
            charEnd: chunk.char_end != null && Number.isInteger(Number(chunk.char_end)) ? Number(chunk.char_end) : null,
            denseScore,
            denseRank: Number.isInteger(chunk.__denseRank) ? chunk.__denseRank : null,
            ftsRank: Number.isInteger(chunk.__ftsRank) ? chunk.__ftsRank : null,
            graphRank: Number.isInteger(chunk.__graphRank) ? chunk.__graphRank : null,
            entry
        };
    });

    scored.forEach(item => {
        let fused = 0;
        if (item.denseRank != null) fused += hybrid.wDense / (hybrid.rrfK + item.denseRank + 1);
        if (item.ftsRank != null) fused += hybrid.wFts / (hybrid.rrfK + item.ftsRank + 1);
        if (item.graphRank != null) fused += hybrid.wGraph / (hybrid.rrfK + item.graphRank + 1);
        item.fused = fused;
    });

    return scored.sort((a, b) => b.fused - a.fused);
}

// 软门控：保留稠密分达阈值（语义相关）或命中 FTS 前列（精确匹配，稠密分可能偏低）的候选。
// 皆不满足者视为无关；整体落空时返回空，保持"无匹配"语义，不向上下文注入噪声。
function gateHybridPool(scored, hybrid, scoreThreshold) {
    return scored.filter(item =>
        (item.denseScore != null && item.denseScore > scoreThreshold) ||
        (item.ftsRank != null && item.ftsRank < hybrid.ftsRankFloor) ||
        (item.graphRank != null && item.graphRank < hybrid.ftsRankFloor) ||
        (item.ftsRank != null && (item.phraseMatch || item.termCoverage >= 0.8))
    );
}

// MMR 去重：在融合相关性与结果多样性之间平衡，剔除近重复片段。
function applyMMR(ranked, topK, lambda) {
    if (ranked.length <= 1) return ranked.slice(0, topK);
    const maxFused = ranked[0].rankScore ?? ranked[0].fused ?? 1;
    const remaining = ranked.slice();
    const selected = [];
    while (selected.length < topK && remaining.length) {
        let bestIdx = 0;
        let bestScore = -Infinity;
        for (let i = 0; i < remaining.length; i += 1) {
            const cand = remaining[i];
            const relevance = (cand.rankScore ?? cand.fused ?? 0) / maxFused;
            let maxSim = 0;
            if (cand.entry) {
                for (const sel of selected) {
                    if (sel.entry) {
                        const sim = cosineEntries(cand.entry, sel.entry);
                        if (sim > maxSim) maxSim = sim;
                    }
                }
            }
            const mmrScore = lambda * relevance - (1 - lambda) * maxSim;
            if (mmrScore > bestScore) {
                bestScore = mmrScore;
                bestIdx = i;
            }
        }
        selected.push(remaining.splice(bestIdx, 1)[0]);
    }
    return selected;
}

function scoreKeywordChunks(chunks, query, minScore = KEYWORD_FALLBACK_MIN_SCORE) {
    const keywords = buildKeywordCandidates(query, 32);
    if (!keywords.length) return [];
    const totalWeight = keywords.reduce((sum, term) => sum + Math.min(String(term).length, 8), 0) || 1;
    return chunks.map(chunk => {
        const haystack = `${chunk.content || ''}\n${chunk.name || ''}`.toLowerCase();
        let matchedWeight = 0;
        keywords.forEach(term => {
            const normalizedTerm = String(term || '').toLowerCase();
            if (normalizedTerm && haystack.includes(normalizedTerm)) {
                matchedWeight += Math.min(normalizedTerm.length, 8);
            }
        });
        const score = matchedWeight / totalWeight;
        if (score <= minScore) return null;
        return {
            chunkId: chunk.id,
            text: chunk.content,
            source: chunk.name,
            documentName: chunk.name,
            headingPath: chunk.heading_path || '',
            chunkIndex: Number(chunk.chunk_index || 0),
            charStart: chunk.char_start != null && Number.isInteger(Number(chunk.char_start)) ? Number(chunk.char_start) : null,
            charEnd: chunk.char_end != null && Number.isInteger(Number(chunk.char_end)) ? Number(chunk.char_end) : null,
            score
        };
    }).filter(Boolean);
}

async function debugRetrieveContext(userId, query, {
    topK = null,
    candidateLimit = null,
    scoreThreshold = null,
    queryVector = null,
    scope = {},
    user = null
} = {}) {
    const config = await getRagConfigAsync({ topK, candidateLimit, scoreThreshold }, userId);
    const normalizedQuery = normalizeCacheQuery(query);
    if (!normalizedQuery) {
        return {
            query: '',
            keywords: [],
            threshold: config.scoreThreshold,
            topK: config.topK,
            candidateCount: 0,
            matches: [],
            hybrid: getHybridRetrievalConfig(),
            ranking: { mode: 'empty_query', selectedChunkIds: [] }
        };
    }

    const safeTopK = config.topK;
    const safeCandidateLimit = Math.min(config.candidateLimit, MAX_DEBUG_CANDIDATE_LIMIT);
    const normalizedScope = normalizeRetrievalScope(scope);
    const keywords = buildKeywordCandidates(normalizedQuery);
    const displayKeywords = buildRagDisplayTerms(normalizedQuery);
    const requiredTerms = buildRagRequiredTerms(normalizedQuery);
    const { graphContext, lexicalCandidates, corpusAvailable, degradedPaths } = await require('./initial-candidates').loadInitialCandidates({
        graph: () => getGraphContextForQuery(userId, normalizedQuery, { scope: normalizedScope, user }),
        lexical: () => selectLexicalCandidates(userId, normalizedQuery, safeCandidateLimit, normalizedScope, user),
        accessible: () => hasAccessibleChunks(userId, normalizedScope, user)
    });
    if (!corpusAvailable) {
        return {
            query: normalizedQuery,
            keywords,
            displayKeywords,
            threshold: config.scoreThreshold,
            topK: safeTopK,
            candidateCount: 0,
            matches: [],
            graph: graphContext,
            scope: normalizedScope,
            hybrid: getHybridRetrievalConfig(),
            ranking: { mode: 'no_candidates', selectedChunkIds: [] },
            // 图谱只用于扩展和重排原文候选，不能在没有可检索原文时独立回答。
            injectedContext: formatInjectedContext([])
        };
    }
    const hybrid = getHybridRetrievalConfig();
    let candidates = lexicalCandidates;
    let scored = [];
    let gated = [];
    let usedKeywordFallback = false;
    let confidenceRejected = false;
    let confidenceRejectionReason = '';
    try {
        const [vector, graphCandidates, feedbackSignals] = await Promise.all([
            Array.isArray(queryVector) ? Promise.resolve(queryVector) : generateKnowledgeQueryEmbedding(normalizedQuery, userId, user),
            selectChunksByIds(userId, graphContext.chunkIds, safeCandidateLimit, normalizedScope, user),
            loadRagFeedbackSignals(userId, normalizedQuery)
        ]);
        const denseCandidates = await selectDenseCandidates(userId, vector, safeCandidateLimit, normalizedScope, user);
        candidates = mergeIndependentCandidates(lexicalCandidates, denseCandidates, graphCandidates);
        candidates = await hydrateCandidateEmbeddings(candidates, ids => selectChunksByIds(userId, ids, ids.length, normalizedScope, user));
        scored = applyFeedbackRanking(scoreCandidatesHybrid(candidates, vector, hybrid), feedbackSignals);
        scored = rerankHybridCandidates(scored, normalizedQuery, { scoreThreshold: config.scoreThreshold });
        gated = gateHybridPool(scored, hybrid, config.scoreThreshold);
        gated = await applyExternalRerank(gated, normalizedQuery, 'knowledge_debug_hybrid');
        const confidenceGate = rejectLowConfidenceResults(gated, {
            scoreThreshold: config.scoreThreshold,
            minRerankScore: config.rerankThreshold,
            minCitationConfidence: config.citationConfidenceThreshold,
            requiredTerms
        });
        gated = await hydrateScopedMmrEntries(confidenceGate.accepted, userId, normalizedScope, user, vector.length);
        confidenceRejected = confidenceGate.rejected;
        confidenceRejectionReason = confidenceGate.reason;
    } catch (e) {
        usedKeywordFallback = true;
        logger.warn({ err: e.message }, 'RAG 调试向量生成失败，已回退到关键词检索');
        const [graphCandidates, fallbackFeedbackSignals] = await Promise.all([
            selectChunksByIds(userId, graphContext.chunkIds, safeCandidateLimit, normalizedScope, user),
            loadRagFeedbackSignals(userId, normalizedQuery)
        ]);
        candidates = mergeIndependentCandidates(lexicalCandidates, [], graphCandidates);
        scored = applyFeedbackRanking(scoreKeywordChunks(candidates, normalizedQuery)
            .sort((a, b) => b.score - a.score)
            .map(chunk => ({
                chunkId: chunk.chunkId,
                text: chunk.text,
                source: chunk.source,
                documentName: chunk.documentName || chunk.source,
                headingPath: chunk.headingPath || '',
                denseScore: chunk.score,
                fused: chunk.score,
                ftsRank: null,
                entry: null
            })), fallbackFeedbackSignals);
        gated = scored.filter(item => item.denseScore > config.scoreThreshold);
        scored = rerankHybridCandidates(scored, normalizedQuery, { scoreThreshold: config.scoreThreshold });
        gated = await applyExternalRerank(scored.filter(item => item.denseScore > config.scoreThreshold), normalizedQuery, 'knowledge_debug_keyword');
        const confidenceGate = rejectLowConfidenceResults(gated, {
            scoreThreshold: config.scoreThreshold,
            minRerankScore: config.rerankThreshold,
            minCitationConfidence: config.citationConfidenceThreshold,
            requiredTerms
        });
        gated = confidenceGate.accepted;
        confidenceRejected = confidenceGate.rejected;
        confidenceRejectionReason = confidenceGate.reason;
    }
    // matches 展示全部候选评分（便于调参）；注入上下文只取门控+MMR 结果。
    const selected = await attachCitationKeys(attachCitationConfidence(applyMMR(gated, safeTopK, hybrid.mmrLambda), config.scoreThreshold));
    const selectedIds = new Set(selected.map(match => match.chunkId));
    const selectedCitationKeys = new Map(selected.map(match => [Number(match.chunkId), match.citationKey || '']));
    const maxRankScore = scored.reduce((max, match) => Math.max(max, Number(match.rankScore ?? match.fused ?? match.score) || 0), 0);
    const matches = scored.map((match, index) => normalizeRetrievalDebugMatch({
        ...match,
        source: match.headingPath || match.source,
        citationKey: selectedCitationKeys.get(Number(match.chunkId)) || ''
    }, config.scoreThreshold, index, selectedIds, maxRankScore));

    return {
        query: normalizedQuery,
        keywords,
        displayKeywords,
        requiredTerms,
        threshold: config.scoreThreshold,
        topK: safeTopK,
        candidateCount: candidates.length,
        matches,
        graph: graphContext,
        scope: normalizedScope,
        hybrid,
        ranking: {
            mode: degradedPaths.includes('lexical') && usedKeywordFallback ? 'retrieval_unavailable' : confidenceRejected ? 'confidence_rejected' : (usedKeywordFallback ? 'keyword_fallback' : 'hybrid_dual_rrf_mmr'),
            degradedPaths,
            selectedChunkIds: selected.map(match => match.chunkId).filter(Boolean),
            gatedCount: gated.length,
            confidenceRejectionReason,
            requiredTerms,
            rerankThreshold: config.rerankThreshold,
            citationConfidenceThreshold: config.citationConfidenceThreshold
        },
        injectedContext: formatInjectedContext(selected, config.scoreThreshold) + (graphContext.context || '')
    };
}

async function retrieveContext(userId, query, topK = null, options = {}) {
    const startedAt = Date.now();
    const normalizedQuery = normalizeCacheQuery(query);
    if (!normalizedQuery) return '';
    const { signal, embeddingTimeoutMs } = options;
    signal?.throwIfAborted();
    const baseConfig = await getRagConfigAsync({ topK }, userId);
    const config = {
        ...baseConfig,
        topK: topK == null
            ? resolveKnowledgeTopK(normalizedQuery, baseConfig.topK, getRagLimits().topKMax || 10)
            : baseConfig.topK
    };
    const retrievalScope = normalizeRetrievalScope(options.scope || {});
    const cacheScope = await buildRagCacheScope(userId, config, retrievalScope, options.user || null);
    const recordRetrieval = (payload) => {
        recordRagRetrieval(payload);
        recordSlowRagRetrieval({
            ...payload,
            userId,
            query: normalizedQuery,
            topK: config.topK
        });
    };

    const cachedResult = getFromCache(userId, normalizedQuery, config.topK, cacheScope);
    if (cachedResult !== null) {
        const cachedMatches = cachedResult ? Math.max(1, (String(cachedResult).match(/\[引用\s+\d+/g) || []).length) : 0;
        recordRetrieval({
            status: 'cache_hit',
            durationMs: Date.now() - startedAt,
            cacheHit: true,
            matches: cachedMatches
        });
        return cachedResult;
    }

    try {
        const { assertLexicalFallbackAvailable, loadInitialCandidates } = require('./initial-candidates');
        const { graphContext, lexicalCandidates, corpusAvailable, degradedPaths } = await loadInitialCandidates({
            graph: () => getGraphContextForQuery(userId, normalizedQuery, { scope: retrievalScope, user: options.user || null }),
            lexical: () => selectLexicalCandidates(userId, normalizedQuery, config.candidateLimit, retrievalScope, options.user || null),
            accessible: () => hasAccessibleChunks(userId, retrievalScope, options.user || null)
        });

        if (!corpusAvailable) {
            setToCache(userId, normalizedQuery, config.topK, '', cacheScope);
            recordRetrieval({ status: 'empty', durationMs: Date.now() - startedAt, candidates: 0, matches: 0 });
            return '';
        }

        const hybrid = getHybridRetrievalConfig();
        const requiredTerms = buildRagRequiredTerms(normalizedQuery);
        let topChunks = [];
        let topScore = 0;
        let usedKeywordFallback = false;
        let confidenceRejected = false;
        let chunks = lexicalCandidates;
        try {
            const [queryVector, graphCandidates, feedbackSignals] = await Promise.all([
                Array.isArray(options.queryVector) ? Promise.resolve(options.queryVector) : generateKnowledgeQueryEmbedding(normalizedQuery, userId, options.user || null, { signal, timeoutMs: embeddingTimeoutMs }),
                selectChunksByIds(userId, graphContext.chunkIds, config.candidateLimit, retrievalScope, options.user || null),
                loadRagFeedbackSignals(userId, normalizedQuery)
            ]);
            const denseCandidates = await selectDenseCandidates(
                userId,
                queryVector,
                config.candidateLimit,
                retrievalScope,
                options.user || null
            );
            chunks = mergeIndependentCandidates(lexicalCandidates, denseCandidates, graphCandidates);
            chunks = await hydrateCandidateEmbeddings(chunks, ids => selectChunksByIds(userId, ids, ids.length, retrievalScope, options.user || null));
            let scored = applyFeedbackRanking(scoreCandidatesHybrid(chunks, queryVector, hybrid), feedbackSignals);
            scored = rerankHybridCandidates(scored, normalizedQuery, { scoreThreshold: config.scoreThreshold });
            topScore = scored.reduce((max, item) => Math.max(max, item.denseScore || 0), 0);
            // 软门控、rerank 和可信度拒答后再做 MMR 去重，取最终 topK。
            let gated = gateHybridPool(scored, hybrid, config.scoreThreshold);
            gated = await applyExternalRerank(gated, normalizedQuery, 'knowledge_retrieval_hybrid');
            const confidenceGate = rejectLowConfidenceResults(gated, {
                scoreThreshold: config.scoreThreshold,
                minRerankScore: config.rerankThreshold,
                minCitationConfidence: config.citationConfidenceThreshold,
                requiredTerms
            });
            confidenceRejected = confidenceGate.rejected;
            const mmrPool = await hydrateScopedMmrEntries(confidenceGate.accepted, userId, retrievalScope, options.user || null, queryVector.length);
            topChunks = applyMMR(mmrPool, config.topK, hybrid.mmrLambda);
        } catch (e) {
            signal?.throwIfAborted();
            assertLexicalFallbackAvailable(degradedPaths, e);
            usedKeywordFallback = true;
            logger.warn({ err: e.message }, 'RAG 查询向量生成失败，已回退到关键词检索');
            const [graphCandidates, feedbackSignals] = await Promise.all([
                selectChunksByIds(userId, graphContext.chunkIds, config.candidateLimit, retrievalScope, options.user || null),
                loadRagFeedbackSignals(userId, normalizedQuery)
            ]);
            chunks = mergeIndependentCandidates(lexicalCandidates, [], graphCandidates);
            topChunks = applyFeedbackRanking(scoreKeywordChunks(chunks, normalizedQuery)
                .sort((a, b) => b.score - a.score), feedbackSignals);
            topChunks = rerankHybridCandidates(topChunks, normalizedQuery, { scoreThreshold: config.scoreThreshold });
            topChunks = await applyExternalRerank(topChunks, normalizedQuery, 'knowledge_retrieval_keyword');
            const confidenceGate = rejectLowConfidenceResults(topChunks, {
                scoreThreshold: config.scoreThreshold,
                minRerankScore: config.rerankThreshold,
                minCitationConfidence: config.citationConfidenceThreshold,
                requiredTerms
            });
            confidenceRejected = confidenceGate.rejected;
            topChunks = confidenceGate.accepted.slice(0, config.topK);
            topScore = topChunks.length > 0 ? topChunks[0].denseScore || topChunks[0].score : 0;
        }

        signal?.throwIfAborted();
        const cacheable = !degradedPaths.includes('lexical') && !(embeddingTimeoutMs && usedKeywordFallback);
        if (topChunks.length === 0) {
            if (cacheable) setToCache(userId, normalizedQuery, config.topK, '', cacheScope);
            recordRetrieval({
                status: confidenceRejected ? 'confidence_rejected' : 'no_match',
                durationMs: Date.now() - startedAt,
                candidates: chunks.length,
                matches: 0,
                topScore,
                confidenceRejected,
                rerankThreshold: config.rerankThreshold,
                citationConfidenceThreshold: config.citationConfidenceThreshold
            });
            return '';
        }

        topChunks = await attachCitationKeys(topChunks);
        const injectedContext = formatInjectedContext(topChunks, config.scoreThreshold) + (graphContext.context || '');
        if (cacheable) setToCache(userId, normalizedQuery, config.topK, injectedContext, cacheScope);
        recordRetrieval({
            status: usedKeywordFallback ? 'keyword_fallback_hit' : 'hit',
            durationMs: Date.now() - startedAt,
            candidates: chunks.length,
            matches: topChunks.length,
            graphMatches: graphContext.relations.length,
            topScore
        });
        return injectedContext;
    } catch (e) {
        signal?.throwIfAborted();
        logger.error({ err: e.message }, 'RAG 检索失败');
        recordRetrieval({ status: 'error', durationMs: Date.now() - startedAt });
        if (options.throwOnError === true) throw e;
        return '';
    }
}

function resolveKnowledgeTopK(queryText, configuredTopK = 3, maximum = 10) {
    const text = String(queryText || '').trim();
    const base = Math.max(1, Number.parseInt(configuredTopK, 10) || 3);
    if (!text) return base;
    const complexitySignals = [
        /(?:同时|分别|以及|并且|另外|比较|对比|区别|差异)/u.test(text),
        /[；;。]/u.test(text),
        text.length >= 36,
        (text.match(/[?？]/g) || []).length > 1
    ].filter(Boolean).length;
    const boost = complexitySignals >= 3 ? 4 : complexitySignals >= 1 ? 2 : 0;
    return Math.min(Math.max(base, base + boost), Math.max(base, Number(maximum) || 10));
}

// 富文本 = 面包屑(出处/章节) + 原文。用于向量化与 FTS，使切片自带上下文。
const DEFAULT_CHUNK_DB_WRITE_BATCH_SIZE = 4;
const RAG_CHUNK_WRITE_STATEMENT_TIMEOUT_MS = 120_000;

function buildEnrichedChunkText(content, headingPath) {
    const path = String(headingPath || '').trim();
    const body = String(content || '');
    return path ? `${path}\n${body}` : body;
}

async function insertKnowledgeChunkSubBatches(docId, results, options = {}) {
    if (!Array.isArray(results) || results.length === 0) return [];
    const prepared = results.map(item => ({
        ...item,
        searchContent: item.searchContent ?? buildRagSearchContent(item.enriched)
    }));
    return await knowledgeRepository.insertKnowledgeChunkSubBatches(docId, prepared, {
        writeBatchSize: DEFAULT_CHUNK_DB_WRITE_BATCH_SIZE,
        statementTimeoutMs: RAG_CHUNK_WRITE_STATEMENT_TIMEOUT_MS,
        ...options
    });
}

async function indexDocumentChunks(docId, text, {
    onProgress,
    deferGraphRefresh = false,
    userId = null,
    user = null,
    embeddingTimeoutMs = null,
    writeBatchSize = DEFAULT_CHUNK_DB_WRITE_BATCH_SIZE,
    writeStatementTimeoutMs = RAG_CHUNK_WRITE_STATEMENT_TIMEOUT_MS,
    signal
} = {}) {
    const startedAt = Date.now();
    const ragConfig = await getRagConfigAsync({}, userId);
    const embeddingConfig = getSystemEmbeddingConfig();
    const embeddingProfile = getEmbeddingProfile(embeddingConfig);
    const docRow = await knowledgeRepository.getDocumentName(docId);
    const docName = docRow.name || '';
    const docType = detectDocType(docName, text);
    const typedChunkSize = await getChunkSizeForDocTypeAsync(docType, ragConfig.chunkSize, userId);
    // 结构感知切片：返回 [{ content(原文), headingPath(面包屑) }]。
    const chunks = chunkDocument(text, {
        docName,
        docType,
        chunkSize: typedChunkSize,
        overlap: ragConfig.chunkOverlap
    });
    const indexEmbeddingTimeoutMs = getRagIndexEmbeddingTimeoutMs(embeddingTimeoutMs);
    try {
        if (chunks.length === 0) {
            throw new Error('文档未解析出可索引文本，请检查文件内容后重新上传。');
        }
        // 该文档的重建索引可能已在其他路径删除或替换 chunk 行
        // （例如 rag-documents 删除路径）。清空 embedding 缓存，避免旧条目
        // 被继续使用；这里优先保证正确性，完整清空成本也很低。
        clearChunkEmbeddingCache();
        const enrichedChunks = chunks.map(item => buildEnrichedChunkText(item.content, item.headingPath));
        const inputBatches = buildEmbeddingInputBatches(enrichedChunks);
        const indexedVectorDimensions = new Set();
        let indexed = 0;
        for (const enrichedBatch of inputBatches) {
            signal?.throwIfAborted();
            const batch = chunks.slice(indexed, indexed + enrichedBatch.length);
            let vectors = null;
            try {
                vectors = await generateEmbeddingsAdaptive(enrichedBatch, embeddingConfig.mode, embeddingConfig.http, null, {
                    signal,
                    timeoutMs: indexEmbeddingTimeoutMs,
                    source: 'rag_ingest_embedding',
                    user,
                    usageUserId: userId,
                    allowPartial: true
                });
            } catch (e) {
                signal?.throwIfAborted();
                logger.warn({ err: e.message, docId }, 'RAG 分片向量生成失败，已按关键词索引继续');
            }
            signal?.throwIfAborted();
            const results = batch.map((chunk, index) => ({
                content: chunk.content,
                headingPath: chunk.headingPath || '',
                chunkIndex: Number(chunk.chunkIndex || 0),
                charStart: Number.isInteger(chunk.charStart) ? chunk.charStart : null,
                charEnd: Number.isInteger(chunk.charEnd) ? chunk.charEnd : null,
                enriched: enrichedBatch[index],
                vector: Array.isArray(vectors) ? vectors[index] : null,
                embeddingProfile
            }));

            const insertedRows = await insertKnowledgeChunkSubBatches(docId, results, {
                writeBatchSize,
                statementTimeoutMs: writeStatementTimeoutMs,
                signal
            });
            const insertedChunks = insertedRows
                .filter(item => item?.id)
                .map(item => ({
                    chunkId: item.id, content: item.content, headingPath: item.heading_path || '',
                    charStart: item.char_start, charEnd: item.char_end, chunkIndex: item.chunk_index
                }));
            results.forEach(item => {
                if (Array.isArray(item.vector) && item.vector.length > 0) indexedVectorDimensions.add(item.vector.length);
            });
            signal?.throwIfAborted();
            await safeIndexKnowledgeGraphForChunks({ userId, docId, chunks: insertedChunks, deferGraphRefresh, signal });
            signal?.throwIfAborted();
            indexed += batch.length;
            if (typeof onProgress === 'function') {
                await onProgress({
                    indexed: Math.min(indexed, chunks.length),
                    total: chunks.length
                });
            }
        }
        recordRagIngest({ status: 'ready', chunks: chunks.length, durationMs: Date.now() - startedAt });
        for (const dimensions of indexedVectorDimensions) {
            signal?.throwIfAborted();
            await ensureKnowledgeVectorIndex(dimensions, embeddingProfile).catch(error => {
                logger.warn({ err: error.message, dimensions, embeddingProfile }, '知识库向量索引检查失败，继续完成文档索引');
            });
        }
        return chunks.length;
    } catch (e) {
        recordRagIngest({ status: 'error', chunks: 0, durationMs: Date.now() - startedAt });
        throw e;
    }
}

module.exports = {
    getSystemEmbeddingConfig, generateEmbedding, generateEmbeddings, generateEmbeddingsAdaptive, buildEmbeddingInputBatches,
    requestEmbedding, requestEmbeddings, getEmbeddingRuntimeGuardUser, testEmbeddingConnection,
    getEmbeddingRequestTimeoutMs, getRagIndexEmbeddingTimeoutMs, normalizeEmbeddingVector, normalizeEmbeddingVectors,
    resolveEmbeddingUrl, buildEmbeddingPayload, cosineSimilarity, chunkText, chunkDocument, detectDocType,
    applyMMR, applyFeedbackRanking, attachCitationConfidence, calculateCitationConfidence, buildKeywordCandidates,
    buildFtsOrQuery, attachCitationKeys, buildPostgresTsQuery, normalizeRetrievalScope, buildRagCacheScope,
    buildRagSearchContent, buildRagSearchTerms, debugRetrieveContext, resolveKnowledgeTopK, retrieveContext,
    indexDocumentChunks, insertKnowledgeChunkSubBatches, clearChunkEmbeddingCache, buildEnrichedChunkText,
    DEFAULT_CHUNK_DB_WRITE_BATCH_SIZE
};
