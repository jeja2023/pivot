const {
    query,
    queryOne,
    queryWithStatementTimeout,
    execute,
    cosineSimilarity,
    generateEmbeddings,
    formatEmbeddingQuery,
    normalizeRegulationField,
    normalizeRegulationId,
    normalizeRegulationAlias,
    normalizeSearchText
} = require('./shared');
const { applicableVersion } = require('./eligibility');
const { normalizeArticleKey } = require('./grounding');
const { getSystemEmbeddingConfig, getEmbeddingProfile, getRerankConfig } = require('../rag-config');
const { rerankCandidates } = require('../rerank-client');
const { readTypedEnv } = require('../../config/env-registry');
const { logger } = require('../../logger');

const MAX_REGULATION_SEARCH_RESULTS = 100;
const MAX_REGULATION_RETRIEVAL_CANDIDATES = 300;
const RECIPROCAL_RANK_K = 60;

function regulationHybridSearchBudget(env = process.env) {
    return {
        lexicalTimeoutMs: readTypedEnv('REGULATION_LEXICAL_QUERY_TIMEOUT_MS', env),
        semanticTimeoutMs: readTypedEnv('REGULATION_SEMANTIC_QUERY_TIMEOUT_MS', env),
        semanticCandidateLimit: readTypedEnv('REGULATION_SEMANTIC_CANDIDATE_LIMIT', env)
    };
}

function normalizeSearchLimit(value, fallback = 8, maximum = MAX_REGULATION_SEARCH_RESULTS) {
    return Math.min(Math.max(Number.parseInt(value, 10) || fallback, 1), maximum);
}

function normalizeSearchStatus(value) {
    const status = String(value || '').trim().toLowerCase();
    return ['active', 'archived'].includes(status) ? status : '';
}

function articleLabels(input) {
    const value = normalizeRegulationField(input, 80).replace(/\s/g, '');
    if (!value) return [];
    const key = normalizeArticleKey(/^\d+$/.test(value) ? `第${value}条` : value);
    if (!key || !/^(?:\d+|第[零〇一二两三四五六七八九十百千万\d]+条(?:之[零〇一二两三四五六七八九十百千万\d]+)?)$/.test(value)) {
        throw Object.assign(new Error('请填写数字或完整条号，如第十二条。'), { statusCode: 400 });
    }
    const chinese = key.replace(/\d+/g, digits => {
        if (digits.length > 4) return digits;
        return [...digits].map((digit, i) => digit === '0' ? '零' : '零一二三四五六七八九'[Number(digit)] + ['', '十', '百', '千'][digits.length - i - 1])
            .join('').replace(/零+$/, '').replace(/零+/g, '零').replace(/^一十/, '十');
    });
    return [...new Set([key, chinese, value])];
}

function buildArticleFilters({ documentId = null, versionId = null, category = '', issuingBody = '', jurisdiction = '', status = '', includeArchived = false, effectiveOnly = false, effectiveAt = '', effectStatus = '', title = '', article = '', fullText = '' } = {}) {
    const filters = ['d.deleted_at IS NULL'];
    const params = [];
    applicableVersion({ versionId: normalizeRegulationId(versionId), effectiveAt, effectiveOnly, effectStatus, filters, params });
    if (title) {
        filters.push("trim(d.title, '《》 ') = ?");
        params.push(normalizeRegulationField(title, 120).replace(/^《|》$/g, ''));
    }
    const labels = articleLabels(article);
    if (labels.length) {
        filters.push(`regexp_replace(a.article_label, '[[:space:]]', '', 'g') IN (${labels.map(() => '?').join(',')})`);
        params.push(...labels);
    }
    if (fullText) {
        filters.push('strpos(lower(a.content), lower(?)) > 0');
        params.push(normalizeRegulationField(fullText, 500));
    }
    const normalizedDocId = normalizeRegulationId(documentId);
    const normalizedCategory = normalizeRegulationField(category, 120);
    const normalizedIssuingBody = normalizeRegulationField(issuingBody, 120);
    const normalizedJurisdiction = normalizeRegulationField(jurisdiction, 120);
    const normalizedStatus = normalizeSearchStatus(status);
    if (!includeArchived) filters.push("d.status <> 'archived'");
    if (normalizedDocId) {
        filters.push('d.id = ?');
        params.push(normalizedDocId);
    }
    if (normalizedCategory) {
        filters.push('d.category ILIKE ?');
        params.push(`%${normalizedCategory}%`);
    }
    if (normalizedIssuingBody) {
        filters.push('d.issuing_body ILIKE ?');
        params.push(`%${normalizedIssuingBody}%`);
    }
    if (normalizedJurisdiction) {
        filters.push('d.jurisdiction ILIKE ?');
        params.push(`%${normalizedJurisdiction}%`);
    }
    if (normalizedStatus) {
        filters.push('d.status = ?');
        params.push(normalizedStatus);
    }
    return { filters, params };
}

function buildArticleSelect(scoreSql = '0 AS score') {
    return `
        d.id AS document_id,
        d.title AS document_title,
        d.category,
        d.issuing_body,
        d.jurisdiction,
        d.summary AS document_summary,
        d.status AS document_status,
        v.id AS version_id,
        v.version_label,
        v.effective_from,
        v.effective_to,
        v.effect_status,
        v.review_status,
        a.id AS article_id,
        a.sort_order, a.status AS article_status, a.amended_date,
        a.article_label,
        a.article_title,
        a.heading_path,
        a.page_start,
        a.page_end,
        a.content,
        ${scoreSql}
    `;
}

function buildRegulationSearchExcerpt(content, searchQuery = '', maxLength = 600) {
    const text = String(content || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const limit = Math.max(Number(maxLength) || 600, 80);
    if (text.length <= limit) return text;
    const terms = normalizeSearchText(searchQuery).split(/\s+/).map(term => term.trim()).filter(Boolean);
    const lowerText = text.toLocaleLowerCase();
    let matchIndex = -1;
    for (const term of terms) {
        const index = lowerText.indexOf(term.toLocaleLowerCase());
        if (index !== -1 && (matchIndex === -1 || index < matchIndex)) matchIndex = index;
    }
    if (matchIndex === -1) return `${text.slice(0, limit - 1)}…`;
    const start = Math.max(0, matchIndex - Math.floor(limit * 0.35));
    const end = Math.min(text.length, start + limit);
    return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function formatSearchRows(rows, searchQuery, retrieval = 'keyword') {
    return (Array.isArray(rows) ? rows : []).map(row => ({
        ...row,
        score: Number.isFinite(Number(row.score)) ? Number(row.score) : 0,
        vectorScore: Number.isFinite(Number(row.vectorScore ?? row.vector_score)) ? Number(row.vectorScore ?? row.vector_score) : null,
        excerpt: buildRegulationSearchExcerpt(row.content, searchQuery),
        retrieval
    }));
}

async function searchRegulationArticles({
    query: searchQuery,
    documentId = null,
    versionId = null,
    category = '',
    issuingBody = '',
    jurisdiction = '',
    status = '',
    limit = 8,
    includeArchived = false,
    effectiveOnly = false,
    effectiveAt = '',
    candidateMode = false,
    queryFn = query,
    statementTimeoutMs = 0,
    offset = 0, title = '', article = '', fullText = '', effectStatus = ''
} = {}) {
    const normalizedQuery = normalizeSearchText(searchQuery);
    const safeLimit = normalizeSearchLimit(limit, 8, candidateMode ? MAX_REGULATION_RETRIEVAL_CANDIDATES : MAX_REGULATION_SEARCH_RESULTS);
    const { filters, params } = buildArticleFilters({ documentId, versionId, category, issuingBody, jurisdiction, status, includeArchived, effectiveOnly, effectiveAt, title, article, fullText, effectStatus });
    const skip = Math.max(0, Number.parseInt(offset, 10) || 0);
    const whereBase = `WHERE ${filters.join(' AND ')}`;
    if (!normalizedQuery) {
        const rows = await queryFn(`
            SELECT ${buildArticleSelect()}
            FROM regulation_documents d
            JOIN regulation_articles a ON a.document_id = d.id
            JOIN regulation_versions v ON v.id = a.version_id
            ${whereBase}
            ORDER BY d.updated_at DESC, a.sort_order ASC, a.id ASC
            LIMIT ? OFFSET ?
        `, [...params, safeLimit, skip], statementTimeoutMs);
        return formatSearchRows(rows, fullText, 'metadata');
    }

    const like = `%${normalizedQuery}%`;
    const normalizedAlias = normalizeRegulationAlias(normalizedQuery);
    const aliasLike = `%${normalizedAlias}%`;
    const relevanceSql = `GREATEST(
        similarity(COALESCE(d.title, ''), ?),
        similarity(COALESCE(d.summary, ''), ?),
        similarity(COALESCE(d.issuing_body, ''), ?),
        similarity(COALESCE(a.article_label, ''), ?),
        similarity(COALESCE(a.article_title, ''), ?),
        similarity(COALESCE(a.content, ''), ?)
    )`;
    const relevanceParams = Array(6).fill(normalizedQuery);
    const aliasMatchSql = normalizedAlias ? `
        OR EXISTS (
            SELECT 1 FROM regulation_aliases ra
            WHERE ra.document_id = d.id
              AND (ra.alias ILIKE ? OR ra.normalized_alias = ? OR ra.normalized_alias ILIKE ?)
        )` : '';
    const matchSql = `(
        d.title ILIKE ?
        OR d.summary ILIKE ?
        OR d.issuing_body ILIKE ?
        OR d.category ILIKE ?
        OR d.jurisdiction ILIKE ?
        OR a.article_label ILIKE ?
        OR a.article_title ILIKE ?
        OR a.content ILIKE ?
        ${aliasMatchSql}
    )`;
    const matchParams = [...Array(8).fill(like), ...(normalizedAlias ? [like, normalizedAlias, aliasLike] : [])];
    const titleOrAliasFirstSql = normalizedAlias ? `
        d.title ILIKE ? OR a.article_label ILIKE ? OR EXISTS (
            SELECT 1 FROM regulation_aliases ra
            WHERE ra.document_id = d.id AND (ra.normalized_alias = ? OR ra.normalized_alias ILIKE ?)
        )` : 'd.title ILIKE ? OR a.article_label ILIKE ?';
    const titleOrAliasFirstParams = normalizedAlias ? [like, like, normalizedAlias, aliasLike] : [like, like];
    try {
        const rows = await queryFn(`
            SELECT ${buildArticleSelect(`${relevanceSql} AS score`)}
            FROM regulation_documents d
            JOIN regulation_articles a ON a.document_id = d.id
            JOIN regulation_versions v ON v.id = a.version_id
            ${whereBase} AND ${matchSql}
            ORDER BY
                CASE WHEN ${titleOrAliasFirstSql} THEN 1 ELSE 0 END DESC,
                score DESC,
                d.updated_at DESC,
                a.sort_order ASC,
                a.id ASC
            LIMIT ? OFFSET ?
        `, [...relevanceParams, ...params, ...matchParams, ...titleOrAliasFirstParams, safeLimit, skip], statementTimeoutMs);
        return formatSearchRows(rows, normalizedQuery);
    } catch (error) {
        console.warn('[regulations] 词法相关度排序不可用，回退基础检索:', error.message);
        const rows = await queryFn(`
            SELECT ${buildArticleSelect('0 AS score')}
            FROM regulation_documents d
            JOIN regulation_articles a ON a.document_id = d.id
            JOIN regulation_versions v ON v.id = a.version_id
            ${whereBase} AND ${matchSql}
            ORDER BY d.updated_at DESC, a.sort_order ASC, a.id ASC
            LIMIT ? OFFSET ?
        `, [...params, ...matchParams, safeLimit, skip], statementTimeoutMs);
        return formatSearchRows(rows, normalizedQuery);
    }
}

async function searchRegulationArticlesByVector(queryVector, options = {}) {
    if (!Array.isArray(queryVector) || !queryVector.length) return [];
    const safeLimit = normalizeSearchLimit(options.limit, 48, MAX_REGULATION_RETRIEVAL_CANDIDATES);
    const { filters, params } = buildArticleFilters(options);
    const embeddingProfile = String(options.embeddingProfile || '').trim();
    if (!embeddingProfile) return [];
    const queryFn = typeof options.queryFn === 'function' ? options.queryFn : queryWithStatementTimeout;
    const statementTimeoutMs = Number(options.statementTimeoutMs) || regulationHybridSearchBudget().semanticTimeoutMs;
    const vectorTextPattern = "'^\\s*\\[\\s*-?(?:[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(?:\\s*,\\s*-?(?:[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?))*\\s*\\]\\s*$'";
    const vectorExpression = `a.embedding::vector(${queryVector.length})`;
    try {
        const rows = await queryFn(`
            SELECT ${buildArticleSelect(`1 - (${vectorExpression} <=> ?::vector) AS vector_score`)}
            FROM regulation_documents d
            JOIN regulation_articles a ON a.document_id = d.id
            JOIN regulation_versions v ON v.id = a.version_id
            WHERE ${filters.join(' AND ')}
              AND a.embedding IS NOT NULL
              AND trim(a.embedding::text) ~ ${vectorTextPattern}
              AND a.embedding_profile = ?
              AND vector_dims(${vectorExpression}) = ?
            ORDER BY ${vectorExpression} <=> ?::vector ASC, a.id ASC
            LIMIT ?
        `, [JSON.stringify(queryVector), ...params, embeddingProfile, queryVector.length, JSON.stringify(queryVector), safeLimit], statementTimeoutMs);
        return formatSearchRows(rows, options.query, 'semantic');
    } catch (error) {
        if (options.propagateFailure) throw error;
        const timedOut = error?.code === '57014' || /statement timeout|query timeout/i.test(String(error?.message || ''));
        logger.warn({
            err: error?.message || String(error),
            code: error?.code || '',
            timedOut,
            timeoutMs: statementTimeoutMs,
            candidateLimit: safeLimit,
            embeddingProfile
        }, timedOut
            ? '[regulations] 语义召回达到独立时限，已保留词法检索结果'
            : '[regulations] 语义召回不可用，已保留词法检索结果');
        return [];
    }
}

function mergeRegulationCandidates(lexical, semantic, limit) {
    const combined = new Map();
    lexical.forEach((item, index) => {
        const key = String(item.article_id);
        const record = combined.get(key) || { ...item, lexicalRank: null, vectorRank: null };
        record.lexicalRank = index + 1;
        record.score = Number(item.score) || 0;
        combined.set(key, record);
    });
    semantic.forEach((item, index) => {
        const key = String(item.article_id);
        const record = combined.get(key) || { ...item, lexicalRank: null, vectorRank: null };
        record.vectorRank = index + 1;
        record.vectorScore = Number(item.vectorScore) || 0;
        combined.set(key, record);
    });
    return [...combined.values()]
        .map(item => {
            const lexicalScore = item.lexicalRank ? 1 / (RECIPROCAL_RANK_K + item.lexicalRank) : 0;
            const semanticScore = item.vectorRank ? 1 / (RECIPROCAL_RANK_K + item.vectorRank) : 0;
            return {
                ...item,
                hybridScore: lexicalScore + semanticScore,
                retrieval: item.lexicalRank && item.vectorRank ? 'hybrid' : (item.lexicalRank ? 'keyword' : 'semantic')
            };
        })
        .sort((left, right) => (
            right.hybridScore - left.hybridScore
            || right.score - left.score
            || (right.vectorScore || 0) - (left.vectorScore || 0)
            || Number(left.article_id) - Number(right.article_id)
        ))
        .slice(0, limit);
}

function searchUnavailable() {
    return Object.assign(new Error('法规检索暂不可用，请稍后重试。'), { statusCode: 503, code: 'REGULATION_SEARCH_UNAVAILABLE' });
}

// 所有分支共用本次请求的截止时间。超时后停止等待，数据库与模型自身也有执行上限。
async function withinBudget(task, deadline, controller) {
    let timer;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw searchUnavailable();
    try {
        return await Promise.race([task(remaining), new Promise((_, reject) => {
            timer = setTimeout(() => { controller?.abort(); reject(searchUnavailable()); }, remaining);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

async function searchRegulationArticlesHybrid(options = {}) {
    const normalizedQuery = normalizeSearchText(options.query);
    const limit = normalizeSearchLimit(options.limit, 8, MAX_REGULATION_RETRIEVAL_CANDIDATES);
    const shared = { ...options, query: normalizedQuery };
    const budget = regulationHybridSearchBudget();
    const watchdog = Number(process.env.API_REQUEST_WATCHDOG_MS) || 20000;
    const deadline = Date.now() + Math.max(100, Math.min(10000, watchdog * 0.75));
    const retrievalDeadline = Math.min(deadline, Date.now() + 6500);
    const lexicalTask = () => withinBudget(remaining => searchRegulationArticles({
        ...shared, limit: normalizedQuery ? MAX_REGULATION_RETRIEVAL_CANDIDATES : limit,
        candidateMode: true, queryFn: queryWithStatementTimeout,
        statementTimeoutMs: Math.min(budget.lexicalTimeoutMs, remaining)
    }), retrievalDeadline);
    if (!normalizedQuery) return lexicalTask();

    const semanticTask = async () => {
        const config = getSystemEmbeddingConfig();
        const input = formatEmbeddingQuery(normalizedQuery, config);
        const controller = new AbortController();
        const timeout = Math.min(4000, require('../model-timeouts').auxiliaryTimeoutMs());
        const vectors = await withinBudget(remaining => generateEmbeddings([input], config.mode, config.http, null, {
            source: 'regulations_search', timeoutMs: remaining, signal: controller.signal
        }), Math.min(retrievalDeadline, Date.now() + timeout), controller);
        if (!vectors?.[0]?.length) throw searchUnavailable();
        return withinBudget(remaining => searchRegulationArticlesByVector(vectors[0], {
            ...shared, embeddingProfile: getEmbeddingProfile(config), propagateFailure: true,
            limit: budget.semanticCandidateLimit, statementTimeoutMs: Math.min(remaining, budget.semanticTimeoutMs)
        }), retrievalDeadline);
    };
    const [lexical, semantic] = await Promise.allSettled([lexicalTask(), semanticTask()]);
    if (lexical.status === 'rejected' && lexical.reason?.statusCode === 400) throw lexical.reason;
    if (lexical.status === 'rejected' && !semantic.value?.length) throw searchUnavailable();
    if (options.diagnostics && (lexical.status === 'rejected' || semantic.status === 'rejected')) {
        options.diagnostics.fallback = lexical.status === 'rejected' ? 'semantic' : 'keyword';
    }
    const candidates = semantic.value?.length
        ? mergeRegulationCandidates(lexical.value || [], semantic.value, MAX_REGULATION_RETRIEVAL_CANDIDATES)
        : lexical.value;
    if (!candidates.length) return [];
    const config = getRerankConfig();
    if (config.enabled && config.http?.url && Date.now() < deadline) {
        try {
            const result = await withinBudget(remaining => rerankCandidates(normalizedQuery, candidates, {
                source: 'regulations_search',
                config: { ...config, http: { ...config.http, timeoutMs: Math.min(remaining, config.http.timeoutMs) } }
            }), deadline);
            if (result.applied) return result.candidates.slice(0, limit).map(item => ({ ...item, retrieval: item.retrieval + '_reranked' }));
        } catch (_error) {
            logger.warn('[regulations] 重排序超时，已保留原检索顺序');
        }
    }
    return candidates.slice(0, limit);
}

// 相似条文推荐：优先使用 pgvector，在向量不可用时退回同分类或同发布机构。
async function findSimilarRegulationArticles({ articleId, limit = 5, includeArchived = false } = {}) {
    const aid = normalizeRegulationId(articleId);
    if (!aid) return [];
    const safeLimit = normalizeSearchLimit(limit, 5, 20);
    const statusFilter = includeArchived ? '' : " AND d.status <> 'archived'";
    const source = await queryOne(`
        SELECT a.embedding, a.embedding_profile, a.document_id, a.content
        FROM regulation_articles a
        JOIN regulation_documents d ON d.id = a.document_id
        WHERE a.id = ? AND d.deleted_at IS NULL${statusFilter}
    `, [aid]);
    if (!source) return [];
    let sourceVector;
    try {
        if (source.embedding && String(source.embedding).trim()) sourceVector = JSON.parse(source.embedding);
    } catch (_error) {
        sourceVector = null;
    }
    if (!Array.isArray(sourceVector) || !sourceVector.length) {
        const doc = await queryOne('SELECT category, issuing_body FROM regulation_documents WHERE id = ? AND deleted_at IS NULL', [source.document_id]);
        const clause = doc?.category ? 'AND d.category = ?' : (doc?.issuing_body ? 'AND d.issuing_body = ?' : '');
        const param = doc?.category || doc?.issuing_body || '';
        return await query(`
            SELECT d.id AS document_id, d.title AS document_title, d.category, d.issuing_body,
                   a.id AS article_id, a.article_label, a.article_title,
                   substr(replace(a.content, '\n', ' '), 1, 200) AS excerpt
            FROM regulation_articles a
            JOIN regulation_documents d ON d.id = a.document_id AND a.version_id = d.current_version_id
            WHERE a.id != ? AND d.deleted_at IS NULL${statusFilter} ${clause}
            ORDER BY d.updated_at DESC, a.sort_order ASC
            LIMIT ?
        `, [aid, ...(param ? [param] : []), safeLimit]);
    }
    let candidates;
    try {
        candidates = await query(`
            SELECT a.id, a.document_id, a.article_label, a.article_title,
                   substr(replace(a.content, '\n', ' '), 1, 200) AS excerpt,
                   d.title AS document_title, d.category, d.issuing_body,
                   1 - (a.embedding::vector <=> ?::vector) AS similarity
            FROM regulation_articles a
            JOIN regulation_documents d ON d.id = a.document_id AND a.version_id = d.current_version_id
            WHERE a.id != ? AND a.embedding IS NOT NULL
              AND a.embedding_profile = ?
              AND vector_dims(a.embedding::vector) = ? AND d.deleted_at IS NULL${statusFilter}
            ORDER BY a.embedding::vector <=> ?::vector ASC, a.id ASC
            LIMIT ?
        `, [JSON.stringify(sourceVector), aid, source.embedding_profile || '', sourceVector.length, JSON.stringify(sourceVector), Math.min(1000, Math.max(safeLimit * 20, 100))]);
    } catch (error) {
        console.warn('[regulations] 相似条文向量排序下推失败，回退应用层计算:', error.message);
        candidates = await query(`
            SELECT a.id, a.document_id, a.article_label, a.article_title, a.embedding,
                   substr(replace(a.content, '\n', ' '), 1, 200) AS excerpt,
                   d.title AS document_title, d.category, d.issuing_body
            FROM regulation_articles a
            JOIN regulation_documents d ON d.id = a.document_id AND a.version_id = d.current_version_id
            WHERE a.id != ? AND a.embedding IS NOT NULL AND a.embedding_profile = ? AND d.deleted_at IS NULL${statusFilter}
            LIMIT 1000
        `, [aid, source.embedding_profile || '']);
    }
    const withScore = candidates.map(candidate => {
        if (Number.isFinite(Number(candidate.similarity))) {
            return { ...candidate, article_id: candidate.id, similarity: Number(candidate.similarity) };
        }
        try {
            return { ...candidate, article_id: candidate.id, similarity: cosineSimilarity(sourceVector, JSON.parse(candidate.embedding)) };
        } catch (_error) {
            return null;
        }
    }).filter(Boolean);
    withScore.sort((left, right) => (right.similarity || 0) - (left.similarity || 0));
    return withScore.slice(0, safeLimit);
}

async function createSavedSearch({ userId, name, query: searchQuery = '', category = '', jurisdiction = '', searchMode = 'hybrid', issuingBody = '', status = '', includeArchived = false, effectiveAt = '', effectStatus = 'effective', article = '', fullText = '', title = '' }) {
    const uid = normalizeRegulationId(userId);
    if (!uid || !String(name || '').trim()) return null;
    return await queryOne(`
        INSERT INTO regulation_saved_searches (user_id, name, query, category, jurisdiction, filters_json)
        VALUES (?, ?, ?, ?, ?, ?::jsonb)
        RETURNING *
    `, [
        uid,
        normalizeRegulationField(name, 100),
        normalizeRegulationField(searchQuery, 500),
        normalizeRegulationField(category, 120),
        normalizeRegulationField(jurisdiction, 120),
        JSON.stringify({ searchMode, issuingBody, status, includeArchived, effectiveAt, effectStatus, article, fullText, title })
    ]);
}

async function listSavedSearches({ userId }) {
    const uid = normalizeRegulationId(userId);
    if (!uid) return [];
    return await query('SELECT * FROM regulation_saved_searches WHERE user_id = ? ORDER BY created_at DESC', [uid]);
}

async function deleteSavedSearch({ searchId, userId }) {
    const id = normalizeRegulationId(searchId);
    const uid = normalizeRegulationId(userId);
    if (!id || !uid) return false;
    const existing = await queryOne('SELECT user_id FROM regulation_saved_searches WHERE id = ?', [id]);
    if (!existing || Number(existing.user_id) !== Number(uid)) return false;
    await execute('DELETE FROM regulation_saved_searches WHERE id = ?', [id]);
    return true;
}

module.exports = {
    articleLabels, buildArticleFilters, searchUnavailable,
    buildRegulationSearchExcerpt,
    createSavedSearch,
    deleteSavedSearch,
    findSimilarRegulationArticles,
    listSavedSearches,
    mergeRegulationCandidates,
    searchRegulationArticles,
    searchRegulationArticlesByVector,
    regulationHybridSearchBudget,
    searchRegulationArticlesHybrid
};
