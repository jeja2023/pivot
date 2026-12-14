// RAG 检索上下文和缓存范围辅助模块。
// 这里不负责召回或模型调用，只把排序结果转换成可审计、可注入的上下文。
const { query, queryOne } = require('../../db/client');
const { isSuperAdmin } = require('../../permissions');
const { normalizeCacheQuery } = require('../rag-cache');
const { getHybridRetrievalConfig, getRerankProfile, getSystemEmbeddingConfig, getEmbeddingProfile } = require('../rag-config');
const { calculateCitationConfidence } = require('./ranking');
const { buildRagSearchTerms } = require('../rag-tokenizer');

async function loadRagFeedbackSignals(userId, queryText, logger = console) {
    const normalizedQuery = normalizeCacheQuery(queryText);
    const normalizedUserId = Number.parseInt(userId, 10);
    if (!normalizedQuery || !Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0) return new Map();
    try {
        const rows = await query(`
            SELECT chunk_id, doc_name, query, helpful
            FROM rag_feedback
            WHERE user_id = ?
            ORDER BY created_at DESC, id DESC
            LIMIT ?
        `, [normalizedUserId, 300]);
        const signals = new Map();
        const add = (key, helpful) => {
            if (!key) return;
            const current = signals.get(key) || { helpful: 0, unhelpful: 0 };
            if (helpful) current.helpful += 1;
            else current.unhelpful += 1;
            signals.set(key, current);
        };
        for (const row of rows || []) {
            // 仅归一化后完全相同的问题参与校正，避免相似问法互相污染。
            if (normalizeCacheQuery(row.query) !== normalizedQuery) continue;
            const helpful = row.helpful === true || Number(row.helpful) === 1 || String(row.helpful).toLowerCase() === 'true';
            const chunkId = Number.parseInt(row.chunk_id, 10);
            if (Number.isSafeInteger(chunkId) && chunkId > 0) add(`chunk:${chunkId}`, helpful);
            const documentName = String(row.doc_name || '').trim();
            if (documentName) add(`doc:${documentName}`, helpful);
        }
        return signals;
    } catch (error) {
        logger.warn?.({ err: error.message, userId: normalizedUserId }, 'RAG 反馈排序信号读取失败，继续使用基础排序');
        return new Map();
    }
}

function normalizeInjectedKnowledgeText(value) {
    return String(value || '').replace(/\[(?=引用\s*\d)/gu, '［').replace(/PIVOT_(?:RAG|WIKI)_[A-Z_]+/g, '[文档中的标记]');
}

function formatInjectedContext(topChunks, scoreThreshold = 0) {
    let injectedContext = '\n\n【参考内部知识库信息如下】：\n';
    const maxRankScore = (topChunks || []).reduce((max, chunk) => Math.max(
        max,
        Number(chunk?.rankScore ?? chunk?.fused ?? chunk?.score) || 0
    ), 0);
    (topChunks || []).forEach((chunk, index) => {
        const offset = chunk.charStart != null && chunk.charEnd != null && Number.isInteger(Number(chunk.charStart)) && Number.isInteger(Number(chunk.charEnd))
            ? `字符 ${Number(chunk.charStart)}-${Number(chunk.charEnd)}`
            : `片段 ${Number(chunk.chunkIndex || index) + 1}`;
        const location = [String(chunk.headingPath || '').trim() || chunk.source, offset].filter(Boolean).join(' · ')
            .replace(/[\r\n\[\]|]+/g, ' ').slice(0, 500);
        const confidence = Number.isFinite(Number(chunk.citationConfidence))
            ? Number(chunk.citationConfidence)
            : calculateCitationConfidence(chunk, scoreThreshold, maxRankScore);
        const citationKey = String(chunk.citationKey || '').trim();
        const keySegment = citationKey ? ` | citation: ${citationKey}` : '';
        const text = normalizeInjectedKnowledgeText(chunk.text);
        injectedContext += `[引用 ${index + 1}${keySegment} | 来源: ${location} | 检索可信度: ${Math.round(confidence * 100)}%]: ${text}\n`;
    });
    injectedContext += '请基于上述参考信息回答我的问题。如果参考信息中没有答案，请告知无法在知识库中查阅到该信息。\n';
    return injectedContext;
}

async function buildRagCacheScope(userId, config = {}, scope = {}, user = null, buildScopeSql) {
    if (typeof buildScopeSql !== 'function') throw new TypeError('RAG cache scope requires a scope SQL builder');
    const hybrid = getHybridRetrievalConfig();
    const superAdmin = isSuperAdmin(user);
    const scopeFilter = buildScopeSql(scope, 'knowledge_docs', user);
    const ownerFilter = user ? '' : 'AND knowledge_docs.user_id = ?';
    const accessFilter = user ? scopeFilter.accessSql : '';
    const accessJoin = scopeFilter.accessJoin || '';
    const graphUserFilter = superAdmin ? '1 = 1' : 'user_id = ?';
    const graphParams = superAdmin ? [] : [userId];
    // 使用同一数据库快照读取授权文档与版本，减少连接占用并避免版本组合跨时刻。
    const docs = await queryOne(`
            SELECT
                COUNT(*) AS doc_count,
                COALESCE(SUM(knowledge_docs.chunk_count), 0) AS chunk_count,
                COALESCE(MAX(COALESCE(knowledge_docs.updated_at, knowledge_docs.processed_at, knowledge_docs.created_at))::text, '') AS doc_version,
                (SELECT COUNT(*)::text || ':' || COALESCE(MAX(updated_at)::text, '') FROM knowledge_entities WHERE ${graphUserFilter}) AS entity_version,
                (SELECT COUNT(*)::text || ':' || COALESCE(MAX(updated_at)::text, '') FROM knowledge_relations WHERE ${graphUserFilter}) AS relation_version,
                (SELECT COUNT(*)::text || ':' || COALESCE(MAX(updated_at)::text, '') FROM knowledge_graph_claims WHERE ${graphUserFilter}) AS claim_version,
                (SELECT COALESCE(MAX(created_at)::text, '') FROM rag_feedback WHERE user_id = ?) AS feedback_version
            FROM knowledge_docs
            ${accessJoin}
            WHERE 1 = 1 ${ownerFilter}
              AND knowledge_docs.deleted_at IS NULL
              AND knowledge_docs.status IN ('ready', 'lexical_ready')
              AND COALESCE(knowledge_docs.is_enabled, 1) = 1
              ${scopeFilter.sql}
              ${accessFilter}
        `, [...graphParams, ...graphParams, ...graphParams, userId, ...(user ? [...scopeFilter.params, ...scopeFilter.accessParams] : [userId, ...scopeFilter.params])]) || {};

    return [
        'algo=dual_rrf_v2',
        `k=${Number(config.topK || 0)}`,
        `c=${Number(config.candidateLimit || 0)}`,
        `s=${Number(config.scoreThreshold || 0).toFixed(3)}`,
        `rr=${Number(config.rerankThreshold || 0).toFixed(3)}`,
        `xr=${getRerankProfile()}`,
        `emb=${getEmbeddingProfile(getSystemEmbeddingConfig())}`,
        `cc=${Number(config.citationConfidenceThreshold || 0).toFixed(3)}`,
        `rrf=${hybrid.rrfK}:${hybrid.wDense}:${hybrid.wFts}:${hybrid.wGraph}`,
        `mmr=${hybrid.mmrLambda}:${hybrid.ftsRankFloor}`,
        `scope=${scopeFilter.normalized.cacheKey}|role=${String(user?.role || '')}|unit=${String(user?.unit || '')}|shared=${user ? '1' : '0'}|super=${superAdmin ? '1' : '0'}`,
        `d=${Number(docs.doc_count || 0)}`,
        `h=${Number(docs.chunk_count || 0)}`,
        `dv=${docs.doc_version || ''}`,
        `ge=${docs.entity_version || ''}`,
        `gr=${docs.relation_version || ''}`,
        `gc=${docs.claim_version || ''}`,
        `fb=${docs.feedback_version || ''}`
    ].join('|');
}

function roundDebugScore(value) {
    const num = Number(value);
    return Number.isFinite(num) ? Number(num.toFixed(6)) : 0;
}

function normalizeRetrievalDebugMatch(match, scoreThreshold, rank = 0, selectedIds = new Set(), maxRankScore = null) {
    const denseScore = match.denseScore != null ? match.denseScore : match.score;
    const fusedScore = match.fused != null ? match.fused : denseScore;
    const selected = selectedIds.has(match.chunkId);
    const citationConfidence = match.citationConfidence ?? calculateCitationConfidence(match, scoreThreshold, maxRankScore);
    return {
        chunkId: match.chunkId,
        citationKey: String(match.citationKey || ''),
        source: match.source,
        documentName: match.documentName || match.source,
        chunkIndex: Number(match.chunkIndex || 0),
        charStart: match.charStart != null && Number.isInteger(Number(match.charStart)) ? Number(match.charStart) : null,
        charEnd: match.charEnd != null && Number.isInteger(Number(match.charEnd)) ? Number(match.charEnd) : null,
        score: roundDebugScore(denseScore),
        fusedScore: roundDebugScore(fusedScore),
        rankScore: roundDebugScore(match.rankScore ?? fusedScore),
        citationConfidence: roundDebugScore(citationConfidence),
        feedback: match.feedback ? {
            helpful: Number(match.feedback.helpful || 0),
            unhelpful: Number(match.feedback.unhelpful || 0),
            total: Number(match.feedback.total || 0),
            helpfulRate: roundDebugScore(match.feedback.helpfulRate || 0),
            scope: match.feedback.scope || 'query'
        } : null,
        matched: Number(denseScore || 0) > scoreThreshold,
        selected,
        rank: rank + 1,
        scores: {
            dense: roundDebugScore(denseScore),
            fused: roundDebugScore(fusedScore),
            rank: roundDebugScore(match.rankScore ?? fusedScore),
            denseRank: Number.isInteger(match.denseRank) ? match.denseRank + 1 : null,
            ftsRank: Number.isInteger(match.ftsRank) ? match.ftsRank + 1 : null,
            mmrSelected: selected
        },
        text: String(match.text || '').slice(0, 800)
    };
}

function buildKeywordCandidates(query, limit = 8) {
    return buildRagSearchTerms(query, limit);
}

function buildFtsOrQuery(keywords) {
    return keywords
        .map(term => `"${String(term).replace(/"/g, '""')}"`)
        .join(' OR ');
}

// PostgreSQL `simple` 分词器对中文不会自动分词。search_content 已在入库时
// 展开 CJK n-gram，因此查询端也用相同词元构造 to_tsquery 的 OR 表达式。
// 仅保留字母、数字和下划线，防止用户输入进入 tsquery 操作符语法。
function buildPostgresTsQuery(keywords = []) {
    return (Array.isArray(keywords) ? keywords : [])
        .map(term => {
            const raw = String(term || '').trim();
            // 由 buildSymbolicSearchTerms 生成的编码词元（形如 "error zsym2ez code"）
            // 仅含安全词元与空格，切分并用短语相邻算子 <-> 连接，与入库词位严格对齐。
            if (/^[\p{L}\p{N}_ ]+$/u.test(raw) && /\bzsym[0-9a-f]+z\b/.test(raw) && raw.includes(' ')) {
                const parts = raw.split(/\s+/).filter(Boolean).map(token => `'${token}'`);
                if (parts.length > 1) return `(${parts.join(' <-> ')})`;
            }
            const clean = raw
                .replace(/[^\p{L}\p{N}_]/gu, '')
                .trim();
            if (!clean) return '';
            return `'${clean.replace(/'/g, "''")}'`;
        })
        .filter(Boolean)
        .slice(0, 32)
        .join(' | ');
}

module.exports = {
    normalizeInjectedKnowledgeText,
    buildFtsOrQuery,
    buildKeywordCandidates,
    buildPostgresTsQuery,
    buildRagCacheScope,
    formatInjectedContext,
    loadRagFeedbackSignals,
    normalizeRetrievalDebugMatch
};
