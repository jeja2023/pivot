/**
 * server/repositories/knowledge.js
 * 知识库 PostgreSQL 数据访问层。
 *
 * 全部接口返回 Promise，方言差异统一由 db/dialect.js 抽象。
 */
const { query, queryOne, execute } = require('../db/client');
const { nowOffsetExpr, orderNocase } = require('../db/dialect');
const {
    buildCollectionAccessFilter,
    buildDocumentAccessFilter,
    buildKnowledgePartialCondition,
    buildKnowledgeStatusCondition,
    normalizeKnowledgeUser
} = require('../services/knowledge-access');

async function getCollectionForUser(collectionId, user) {
    const access = buildCollectionAccessFilter(user, 'c');
    const row = await queryOne(`
        SELECT c.*
        FROM knowledge_collections c
        WHERE c.id = ? AND c.deleted_at IS NULL AND ${access.sql}
    `, [collectionId, ...access.params]);
    return row || null;
}

function listCollections(user) {
    const normalized = normalizeKnowledgeUser(user);
    const access = buildCollectionAccessFilter(normalized, 'c');
    // is_enabled 以 BIGINT 0/1 存储，统一使用整数比较。
    const isEnabledCond = 'COALESCE(d.is_enabled, 1) != 0';
    return query(`
        SELECT
            c.id,
            c.user_id,
            c.name,
            c.description,
            c.scope,
            c.allowed_units,
            c.allowed_user_ids,
            c.created_at,
            c.updated_at,
            COUNT(d.id) AS doc_count,
            COALESCE(SUM(CASE WHEN d.status IN ('ready', 'lexical_ready') THEN 1 ELSE 0 END), 0) AS ready_count,
            COALESCE(SUM(CASE WHEN d.status IN ('ready', 'lexical_ready') AND ${isEnabledCond} THEN d.chunk_count ELSE 0 END), 0) AS chunk_count
        FROM knowledge_collections c
        LEFT JOIN knowledge_docs d
          ON d.collection_id = c.id
          AND d.user_id = c.user_id
          AND d.deleted_at IS NULL
          AND d.index_stage_of IS NULL
          AND d.status <> 'source_staging'
        WHERE c.deleted_at IS NULL AND ${access.sql}
        GROUP BY c.id
        ORDER BY c.updated_at DESC, c.created_at DESC, c.id DESC
    `, access.params);
}

async function findCollectionByName(userId, name) {
    const row = await queryOne(`
        SELECT *
        FROM knowledge_collections
        WHERE user_id = ? AND deleted_at IS NULL AND lower(name) = lower(?)
        ORDER BY updated_at DESC, id DESC
        LIMIT 1
    `, [userId, name]);
    return row || null;
}

async function upsertTags(userId, tags, now) {
    if (!Array.isArray(tags) || tags.length === 0) return [];
    for (const tag of tags) {
        await execute(`
            INSERT INTO knowledge_tags (user_id, tag, created_at, updated_at, deleted_at)
            VALUES (?, ?, ?, ?, NULL)
            ON CONFLICT(user_id, tag) DO UPDATE
                SET deleted_at = NULL, updated_at = excluded.updated_at
        `, [userId, tag, now, now]);
    }
    return tags;
}

function getDocumentForUser(docId, user, { includeDeleted = false } = {}) {
    const access = buildDocumentAccessFilter(user, 'd', 'c');
    return queryOne(`
        SELECT d.*, c.name AS collection_name, c.scope AS collection_scope,
               c.allowed_units AS collection_allowed_units,
               c.allowed_user_ids AS collection_allowed_user_ids
        FROM knowledge_docs d
        LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL
        WHERE d.id = ? ${includeDeleted ? '' : 'AND d.deleted_at IS NULL'}
          AND d.index_stage_of IS NULL AND d.status <> 'source_staging' AND ${access.sql}
    `, [docId, ...access.params]);
}

async function listAvailableKnowledgeDocumentIds(ids, user) {
    const access = buildDocumentAccessFilter(user, 'd');
    const rows = await query(`SELECT d.id FROM knowledge_docs d
        WHERE d.id = ANY(?::bigint[]) AND d.deleted_at IS NULL AND d.index_stage_of IS NULL
          AND d.status <> 'source_staging' AND COALESCE(d.is_enabled, 1) = 1
          AND COALESCE(d.lifecycle_status, 'published') NOT IN ('archived', 'expired') AND ${access.sql}`, [ids, ...access.params]);
    return rows.map(row => Number(row.id));
}

async function listRetryableFailedDocuments(user, {
    collectionId = null,
    tag = '',
    tagNames = [],
    uploaderId = null,
    mode = 'error',
    limit = 100
} = {}) {
    const normalized = normalizeKnowledgeUser(user);
    const access = buildDocumentAccessFilter(normalized, 'd', 'c');
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 200);
    const normalizedMode = mode === 'partial' || mode === 'all_incomplete' ? mode : 'error';
    const partialCondition = buildKnowledgePartialCondition('d');
    const statusClause = normalizedMode === 'partial'
        ? `(d.status IN ('ready', 'lexical_ready') AND ${partialCondition})`
        : normalizedMode === 'all_incomplete'
            ? `(d.status = 'error' OR (d.status IN ('ready', 'lexical_ready') AND ${partialCondition}))`
            : "d.status = 'error'";

    const filters = [
        access.sql,
        'd.deleted_at IS NULL',
        'd.index_stage_of IS NULL',
        "d.status <> 'source_staging'",
        "COALESCE(d.lifecycle_status, 'published') NOT IN ('archived', 'expired')",
        'd.source_path IS NOT NULL',
        "d.source_path <> ''",
        "COALESCE(d.error_message, '') NOT LIKE '原始文件不存在%'",
        statusClause
    ];
    const params = [...access.params];

    const parsedCollectionId = Number.parseInt(collectionId, 10);
    if (Number.isSafeInteger(parsedCollectionId) && parsedCollectionId > 0) {
        filters.push('d.collection_id = ?');
        params.push(parsedCollectionId);
    }
    const parsedUploaderId = normalized.isSuperAdmin ? Number.parseInt(uploaderId, 10) : NaN;
    if (normalized.isSuperAdmin && Number.isSafeInteger(parsedUploaderId) && parsedUploaderId > 0) {
        filters.push('d.user_id = ?');
        params.push(parsedUploaderId);
    }
    const rawTags = [];
    if (tag) rawTags.push(tag);
    if (Array.isArray(tagNames)) rawTags.push(...tagNames);
    else if (typeof tagNames === 'string' && tagNames.trim()) rawTags.push(...tagNames.split(','));
    const normalizedTags = [...new Set(
        rawTags.map(item => String(item || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 40)).filter(Boolean)
    )].slice(0, 20);
    if (normalizedTags.length) {
        filters.push(`EXISTS (
            SELECT 1 FROM knowledge_doc_tags ft
            WHERE ft.doc_id = d.id AND ft.user_id = d.user_id
              AND ft.tag IN (${normalizedTags.map(() => '?').join(',')})
        )`);
        params.push(...normalizedTags);
    }

    const fromSql = 'FROM knowledge_docs d LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL';
    const whereSql = filters.join(' AND ');
    const countRow = await queryOne(`SELECT COUNT(*) AS total ${fromSql} WHERE ${whereSql}`, params);
    const rows = await query(`
        SELECT d.id, d.user_id
        ${fromSql}
        WHERE ${whereSql}
        ORDER BY COALESCE(d.updated_at, d.processed_at, d.created_at) DESC, d.id DESC
        LIMIT ?
    `, [...params, safeLimit]);
    return {
        totalEligible: Number(countRow?.total || 0),
        rows: rows.map(row => ({ id: Number(row.id), userId: Number(row.user_id) }))
    };
}

async function listSelectableDocuments(user, {
    collectionId = null,
    tag = '',
    status = '',
    uploaderId = null,
    limit = 2000
} = {}) {
    const normalized = normalizeKnowledgeUser(user);
    const access = buildDocumentAccessFilter(normalized, 'd', 'c');
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 2000, 1), 2000);
    const parsedCollectionId = Number.parseInt(collectionId, 10);
    const parsedUploaderId = normalized.isSuperAdmin ? Number.parseInt(uploaderId, 10) : NaN;
    const normalizedTag = String(tag || '').trim().replace(/^#+/, '').slice(0, 40);
    const statusCondition = buildKnowledgeStatusCondition(status, 'd');

    const filters = [
        access.sql,
        'd.deleted_at IS NULL',
        'd.index_stage_of IS NULL',
        "d.status <> 'source_staging'"
    ];
    const params = [...access.params];
    if (Number.isSafeInteger(parsedCollectionId) && parsedCollectionId > 0) {
        filters.push('d.collection_id = ?');
        params.push(parsedCollectionId);
    }
    if (normalized.isSuperAdmin && Number.isSafeInteger(parsedUploaderId) && parsedUploaderId > 0) {
        filters.push('d.user_id = ?');
        params.push(parsedUploaderId);
    }
    if (statusCondition) {
        filters.push(statusCondition);
    }
    if (normalizedTag) {
        filters.push('EXISTS (SELECT 1 FROM knowledge_doc_tags ft WHERE ft.doc_id = d.id AND ft.user_id = d.user_id AND ft.tag = ?)');
        params.push(normalizedTag);
    }

    const fromSql = 'FROM knowledge_docs d LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL';
    const whereSql = filters.join(' AND ');
    const fetched = await query(`
        SELECT d.id, d.user_id, d.name
        ${fromSql}
        WHERE ${whereSql}
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT ?
    `, [...params, safeLimit + 1]);
    const truncated = fetched.length > safeLimit;
    const rows = truncated ? fetched.slice(0, safeLimit) : fetched;
    let total = rows.length;
    if (truncated) {
        const countRow = await queryOne(`SELECT COUNT(*) AS total ${fromSql} WHERE ${whereSql}`, params);
        total = Number(countRow?.total || rows.length);
    }
    const data = rows.map(row => {
        const ownerUserId = Number(row.user_id);
        return {
            id: Number(row.id),
            user_id: ownerUserId,
            name: String(row.name || ''),
            can_delete: ownerUserId === normalized.id || normalized.isSuperAdmin
        };
    });
    const otherOwnerCount = data.filter(item => item.user_id !== normalized.id).length;
    return {
        data,
        total,
        limit: safeLimit,
        truncated,
        otherOwnerCount
    };
}

async function listDocumentUploaders(user) {
    const normalized = normalizeKnowledgeUser(user);
    if (!normalized.isSuperAdmin) return [];
    const rows = await query(`
        SELECT
            d.user_id AS id,
            COALESCE(u.username, '') AS username,
            COALESCE(u.nickname, '') AS nickname,
            COUNT(*) AS doc_count
        FROM knowledge_docs d
        LEFT JOIN users u ON u.id = d.user_id
        WHERE d.deleted_at IS NULL
          AND d.index_stage_of IS NULL
          AND d.status <> 'source_staging'
        GROUP BY d.user_id, u.username, u.nickname
        ORDER BY doc_count DESC, d.user_id ASC
    `);
    return rows.map(row => {
        const id = Number(row.id) || 0;
        const username = String(row.username || '').trim();
        const nickname = String(row.nickname || '').trim();
        return {
            id,
            username,
            nickname,
            displayName: nickname || username || (id ? `用户 #${id}` : '未知用户'),
            docCount: Number(row.doc_count || 0)
        };
    }).filter(item => item.id > 0);
}

async function listDocumentTags(docId, user) {
    const access = buildDocumentAccessFilter(user, 'd', 'c');
    const rows = await query(`
        SELECT t.tag
        FROM knowledge_doc_tags t
        JOIN knowledge_docs d ON d.id = t.doc_id AND d.user_id = t.user_id
        LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL
        WHERE t.doc_id = ? AND ${access.sql}
        ORDER BY ${orderNocase('t.tag')} ASC
    `, [docId, ...access.params]);
    return rows.map(row => row.tag);
}

function listCollectionResourceDocuments(collectionId, user, limit = 100) {
    const normalizedId = Number.parseInt(collectionId, 10);
    if (!Number.isSafeInteger(normalizedId) || normalizedId <= 0) return Promise.resolve([]);
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 100);
    const access = buildDocumentAccessFilter(user, 'd', 'c');
    return query(`
        SELECT d.id, d.name, d.status, d.chunk_count, d.updated_at
        FROM knowledge_docs d
        LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL
        WHERE d.collection_id = ?
          AND d.deleted_at IS NULL
          AND d.index_stage_of IS NULL
          AND d.status <> 'source_staging'
          AND ${access.sql}
        ORDER BY d.updated_at DESC, d.id DESC
        LIMIT ?
    `, [normalizedId, ...access.params, safeLimit]);
}

// 聊天目录与概览均复用检索范围和文档访问控制，不能因指定专题而扩大权限。
async function listCurrentCitationKeys(keys, user) {
    if (!keys.length) return [];
    const actor = await queryOne('SELECT id,username,role,unit,status FROM users WHERE id = ? AND deleted_at IS NULL', [user?.id]);
    if (!actor || actor.status === 'disabled') return [];
    const normalized = normalizeKnowledgeUser(actor);
    const rows = await query(`SELECT ci.citation_key FROM knowledge_citations ci
        JOIN knowledge_documents kd ON kd.id = ci.document_id
        WHERE ci.citation_key = ANY(?::text[]) AND kd.deleted_at IS NULL
          AND kd.current_version_id = ci.version_id AND kd.lifecycle_status NOT IN ('archived','expired')
          AND (kd.owner_user_id = ? OR ? = TRUE)
          AND EXISTS (SELECT 1 FROM knowledge_docs d WHERE d.id = kd.legacy_doc_id
              AND d.deleted_at IS NULL AND COALESCE(d.is_enabled,1) <> 0 AND d.status IN ('ready','lexical_ready'))
    `, [keys, normalized.id, normalized.isSuperAdmin]);
    return rows.map(row => row.citation_key);
}

async function validateCitationKeys(keys, user) {
    const unique = [...new Set(keys.map(String))].filter(Boolean);
    if (!unique.length) return true;
    return (await listCurrentCitationKeys(unique, user)).length === unique.length;
}

async function readSourceChunks(chunkIds, user, scope = {}) {
    const ids = [...new Set(chunkIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, 100);
    if (!ids.length) return [];
    const actor = await queryOne('SELECT id,username,role,unit,status FROM users WHERE id = ? AND deleted_at IS NULL', [user?.id]);
    if (!actor || actor.status === 'disabled') return [];
    user = actor;
    const access = buildDocumentAccessFilter(user, 'd', 'c');
    const scoped = require('../services/rag-index/retrieval-scope-builder').buildRetrievalScopeSql(scope, 'd', user);
    return query(`SELECT ch.id AS chunk_id,ch.doc_id,ch.content,ch.heading_path,ch.chunk_index,ch.char_start,ch.char_end,d.name,d.collection_id,d.extraction_coverage_json,d.index_fingerprint,
        citation.citation_key,citation.document_id,citation.version_id,citation.block_id
        FROM knowledge_chunks ch JOIN knowledge_docs d ON d.id = ch.doc_id
        LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL
        ${scoped.accessJoin}
        LEFT JOIN LATERAL (SELECT citation_key,document_id,version_id,block_id FROM knowledge_citations WHERE legacy_chunk_id = ch.id ORDER BY id DESC LIMIT 1) citation ON TRUE
        WHERE ch.id IN (${ids.map(() => '?').join(',')}) AND d.deleted_at IS NULL
          AND d.status IN ('ready','lexical_ready') AND COALESCE(d.is_enabled,1) <> 0 AND ${access.sql} ${scoped.sql}
    `, [...ids, ...access.params, ...scoped.params]);
}

function listChatKnowledgeCatalog(user, scope = {}, limit = 101) {
    if (!normalizeKnowledgeUser(user).id) return Promise.resolve([]);
    const { buildRetrievalScopeSql } = require('../services/rag-index/retrieval-scope-builder');
    const filter = buildRetrievalScopeSql(scope, 'd', user);
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 101, 1), 101);
    return query(`
        SELECT d.id, d.name, d.status, d.is_enabled, c_access.name AS collection_name
        FROM knowledge_docs d
        ${filter.accessJoin}
        WHERE d.deleted_at IS NULL
          AND d.index_stage_of IS NULL
          AND d.status <> 'source_staging'
          AND COALESCE(d.lifecycle_status, 'published') <> 'archived'
          ${filter.accessSql} ${filter.sql}
        ORDER BY d.updated_at DESC, d.id DESC
        LIMIT ?
    `, [...filter.accessParams, ...filter.params, safeLimit]);
}

function listChatKnowledgeOverviewChunks(user, scope = {}, limit = 12) {
    if (!normalizeKnowledgeUser(user).id) return Promise.resolve([]);
    const { buildRetrievalScopeSql } = require('../services/rag-index/retrieval-scope-builder');
    const filter = buildRetrievalScopeSql(scope, 'd', user);
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 12, 1), 12);
    return query(`
        SELECT d.id AS doc_id, d.name, ch.id AS chunk_id, ch.content, ch.chunk_index, ch.heading_path, ch.char_start, ch.char_end
        FROM knowledge_docs d
        ${filter.accessJoin}
        JOIN LATERAL (
            SELECT id, content, chunk_index, heading_path, char_start, char_end
            FROM knowledge_chunks WHERE doc_id = d.id
            ORDER BY chunk_index ASC, id ASC LIMIT 2
        ) ch ON TRUE
        WHERE d.deleted_at IS NULL AND d.status IN ('ready', 'lexical_ready')
          AND COALESCE(d.is_enabled, 1) != 0 ${filter.accessSql} ${filter.sql}
        ORDER BY ch.chunk_index ASC, d.updated_at DESC, d.id DESC
        LIMIT ?
    `, [...filter.accessParams, ...filter.params, safeLimit]);
}

function listDocumentChunks(docId, limit, offset) {
    return query(`
        SELECT id, content, chunk_index, char_start, char_end, LENGTH(content) AS length
        FROM knowledge_chunks
        WHERE doc_id = ?
        ORDER BY id ASC
        LIMIT ? OFFSET ?
    `, [docId, limit, offset]);
}

async function countDocumentChunks(docId) {
    const row = await queryOne('SELECT COUNT(*) AS count FROM knowledge_chunks WHERE doc_id = ?', [docId]);
    return Number(row?.count || 0);
}

function listAllDocumentChunks(docId) {
    return query(
        'SELECT id AS "chunkId", content, heading_path AS "headingPath", char_start AS "charStart", char_end AS "charEnd", chunk_index AS "chunkIndex" FROM knowledge_chunks WHERE doc_id = ? ORDER BY id ASC',
        [docId]
    );
}

/**
 * 拉取可访问的分块向量集合。
 *
 * 调用方随后要在 JS 侧逐条计算余弦相似度，故统一返回数组。
 * 候选集规模由 scopeFilter 与 RAG_CANDIDATE_LIMIT 约束，不会无界膨胀。
 */
async function listAccessibleChunkEmbeddings({ userId, scopeFilter, user = null, queryVector = null, embeddingProfile = '', limit = null }, deps = {}) {
    const runQuery = deps.query || query;
    const ownerFilter = user ? '' : 'AND d.user_id = ?';
    const accessParams = user
        ? [...scopeFilter.params, ...scopeFilter.accessParams]
        : [userId, ...scopeFilter.params];
    // is_enabled 以 BIGINT 0/1 存储，统一使用整数比较。
    const isEnabledCond = 'COALESCE(d.is_enabled, 1) != 0';
    const vector = Array.isArray(queryVector) && queryVector.length
        ? queryVector.map(value => Number(value)).every(Number.isFinite) ? queryVector : null
        : null;
    const profile = String(embeddingProfile || '').trim().slice(0, 180);
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 0, 1), 5000);
    // pgvector 只允许同维度向量参与距离计算。已迁移的新 chunk 用固定维度
    // 谓词查询，能实际命中该维度对应的 HNSW partial index；历史的 NULL/0
    // 维度 chunk 单独以小候选集回退，避免 OR 条件破坏 ANN 查询计划。
    const supportsHnswExpression = vector && Number.isSafeInteger(vector.length) && vector.length > 0 && vector.length <= 2000;
    // 与 partial HNSW 索引的表达式保持字面一致；否则 PostgreSQL 会退化成
    // 精确扫描。profile 也必须相同，不能让同维度的不同 embedding 模型混检。
    const indexedDistanceExpression = supportsHnswExpression
        ? `(c.embedding::vector(${vector.length})) <=> ?::vector`
        : 'c.embedding::vector <=> ?::vector';
    // 旧库的 embedding 可能仍是 TEXT。CASE 保证只有看起来像 pgvector
    // 文本格式的值才会被转换，避免单条坏历史数据中断整次检索。
    const safeEmbeddingDimensions = `CASE
        WHEN trim(c.embedding::text) ~ '^\\s*\\[\\s*-?[0-9]' THEN vector_dims(c.embedding::vector)
        ELSE 0
    END`;
    const selectedColumns = vector
        ? `c.id, c.content, c.heading_path, c.chunk_index, c.char_start, c.char_end, d.name, (1 - (${indexedDistanceExpression})) AS dense_score`
        : 'c.id, c.content, c.embedding, c.heading_path, c.chunk_index, c.char_start, c.char_end, d.name';
    const baseSql = (vectorFilter, orderBy = vector ? `${indexedDistanceExpression} ASC, c.id ASC` : '') => `
        SELECT ${selectedColumns}
        FROM knowledge_chunks c
        JOIN knowledge_docs d ON c.doc_id = d.id
        ${scopeFilter.accessJoin}
        WHERE c.embedding IS NOT NULL
          ${ownerFilter}
          AND d.status IN ('ready', 'lexical_ready')
          AND d.deleted_at IS NULL
          AND ${isEnabledCond}
          ${scopeFilter.sql}
          ${scopeFilter.accessSql}
          ${vectorFilter}
          ${orderBy ? `ORDER BY ${orderBy}` : ''}
          LIMIT ?
    `;
    if (!vector) {
        return await runQuery(baseSql(profile ? 'AND c.embedding_profile = ?' : ''), [
            ...accessParams,
            ...(profile ? [profile] : []),
            safeLimit
        ]);
    }

    const vectorPayload = JSON.stringify(vector);
    const indexedFilter = `AND c.embedding_dimensions = ?${profile ? ' AND c.embedding_profile = ?' : ''}`;
    // HNSW 只提供向量距离顺序。先在授权范围内按距离截取候选，避免 PostgreSQL 16
    // 因第二排序键改走全量排序，再对已截取的候选按分数及编号排序。
    const indexedSql = supportsHnswExpression
        ? `SELECT * FROM (${baseSql(indexedFilter, `${indexedDistanceExpression} ASC`)}) nearest ORDER BY dense_score DESC, id ASC`
        : baseSql(indexedFilter);
    const indexedRows = await runQuery(indexedSql, [
        vectorPayload,
        ...accessParams,
        vector.length,
        ...(profile ? [profile] : []),
        vectorPayload,
        safeLimit
    ]);
    if (indexedRows.length >= safeLimit) return indexedRows;

    const legacyCheck = await queryOne(
        'SELECT 1 AS has_legacy FROM knowledge_chunks WHERE COALESCE(embedding_dimensions, 0) = 0 AND embedding IS NOT NULL LIMIT 1'
    );
    if (!legacyCheck) return indexedRows;

    // 只为升级期间尚未补齐 profile 的旧记录保留有限回退，避免全库精确扫描。
    const remaining = Math.min(Math.max(safeLimit - indexedRows.length, 1), 200);
    // 空 profile 只可能来自升级前的历史投影；它们不会进入 HNSW 主查询，
    // 仅在剩余 200 条的兼容池中参与，避免旧库升级后语义召回完全消失。
    const legacyRows = await runQuery(baseSql(`AND COALESCE(c.embedding_dimensions, 0) = 0 AND (${safeEmbeddingDimensions}) = ?`), [
        vectorPayload,
        ...accessParams,
        vector.length,
        vectorPayload,
        remaining
    ]);
    return indexedRows.concat(legacyRows).slice(0, safeLimit);
}

function listCitationKeysByChunkIds(ids = []) {
    const safeIds = [...new Set(ids.map(value => Number.parseInt(value, 10)).filter(value => Number.isSafeInteger(value) && value > 0))].slice(0, 500);
    if (!safeIds.length) return Promise.resolve([]);
    return query(`
        SELECT legacy_chunk_id, citation_key
        FROM knowledge_citations
        WHERE legacy_chunk_id IN (${safeIds.map(() => '?').join(',')})
        ORDER BY id DESC
    `, safeIds);
}

async function getDocumentName(docId) {
    const row = await queryOne('SELECT name FROM knowledge_docs WHERE id = ?', [docId]);
    return row || {};
}

async function getDocumentStatusSummary(user, scopeFilter) {
    const access = buildDocumentAccessFilter(user, 'd');
    const where = `${access.sql} AND d.deleted_at IS NULL AND d.index_stage_of IS NULL
        AND d.status <> 'source_staging' ${scopeFilter.sql}`;
    const params = [...access.params, ...scopeFilter.params];
    const ready = "d.status IN ('ready', 'lexical_ready')";
    const counts = await queryOne(`
        SELECT COUNT(*) AS total,
               COUNT(*) FILTER (WHERE ${ready}) AS ready,
               COUNT(*) FILTER (WHERE ${ready} AND ${buildKnowledgePartialCondition('d')}) AS partial,
               COUNT(*) FILTER (WHERE ${ready} AND COALESCE(d.is_enabled, 1) != 0) AS "readyEnabled",
               COUNT(*) FILTER (WHERE d.status = 'processing') AS processing,
               COUNT(*) FILTER (WHERE d.status = 'error') AS error,
               COUNT(*) FILTER (WHERE d.status = 'error' AND d.source_path IS NOT NULL AND d.source_path != ''
                   AND COALESCE(d.error_message, '') NOT LIKE '原始文件不存在%') AS "retryableErrors",
               COALESCE(SUM(d.chunk_count), 0) AS chunks,
               COALESCE(SUM(d.source_size), 0) AS "sourceSize"
        FROM knowledge_docs d WHERE ${where}
    `, params);
    const lastError = counts.error > 0 ? await queryOne(`
        SELECT d.id, d.name, d.error_message, d.updated_at
        FROM knowledge_docs d WHERE ${where}
          AND d.status = 'error' AND d.error_message IS NOT NULL AND d.error_message != ''
        ORDER BY COALESCE(d.updated_at, d.processed_at, d.created_at) DESC
        LIMIT 1
    `, params) : null;
    return { ...counts, ready: counts.ready - counts.partial, lastError };
}

function getGraphSummaryCounts({
    entityAccess, entityScope, relationAccess, relationScope, mentionAccess, mentionScope,
    documentReadySql, entityEvidenceSql, lowConfidenceThreshold
}) {
    // 一次筛出范围内的关系。失效来源只计入缺来源统计，不算作实体连接。
    // 两端合并去重后再关联实体，避免逐个实体用 OR 反查关系和文档。
    return queryOne(`
        WITH scoped_relations AS (
            SELECT r.source_entity_id, r.target_entity_id, r.status, r.confidence, d.id IS NOT NULL AS ready
            FROM knowledge_relations r
            LEFT JOIN knowledge_docs d ON d.id = r.source_doc_id
                AND COALESCE(r.source_state, 'active') = 'active' AND ${documentReadySql}
            WHERE ${relationAccess.sql} AND r.status IN ('active', 'pending') ${relationScope.sql}
        ), connected AS (
            SELECT source_entity_id AS entity_id FROM scoped_relations WHERE ready
            UNION
            SELECT target_entity_id FROM scoped_relations WHERE ready
        ), entity_types AS (
            SELECT e.type, COUNT(*) AS count, COUNT(*) FILTER (WHERE c.entity_id IS NULL) AS orphans
            FROM knowledge_entities e
            LEFT JOIN connected c ON c.entity_id = e.id
            WHERE ${entityAccess.sql} AND e.deleted_at IS NULL AND ${entityEvidenceSql} ${entityScope.sql}
            GROUP BY e.type
        )
        SELECT COUNT(*) FILTER (WHERE ready AND status = 'active') AS relations,
               COUNT(*) FILTER (WHERE ready AND status = 'pending') AS pending,
               COUNT(*) FILTER (WHERE ready AND confidence < ?) AS low_confidence,
               COUNT(*) FILTER (WHERE NOT ready) AS source_less,
               (SELECT SUM(count) FROM entity_types) AS entities,
               (SELECT SUM(orphans) FROM entity_types) AS orphans,
               (SELECT json_agg(t) FROM (
                    SELECT type, count FROM entity_types ORDER BY count DESC, type ASC LIMIT 12
               ) t) AS top_types,
               (SELECT COUNT(*) FROM knowledge_entity_mentions m
                JOIN knowledge_docs d ON d.id = m.doc_id AND ${documentReadySql}
                WHERE ${mentionAccess.sql} AND (m.source_state = 'active' OR m.source_state IS NULL)
                    ${mentionScope.sql}) AS mentions
        FROM scoped_relations
    `, [
        ...relationAccess.params, ...relationScope.params, ...entityAccess.params, ...entityScope.params,
        lowConfidenceThreshold, ...mentionAccess.params, ...mentionScope.params
    ]);
}

function getDocumentQualityOverview(userId) {
    // is_enabled 以 BIGINT 0/1 存储，统一使用整数比较。
    const isEnabledTrue = 'COALESCE(is_enabled, 1) != 0';
    const isEnabledFalse = 'COALESCE(is_enabled, 1) = 0';
    return queryOne(`
        SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN status IN ('ready', 'lexical_ready') THEN 1 ELSE 0 END) AS ready,
            SUM(CASE WHEN status IN ('ready', 'lexical_ready') AND ${isEnabledTrue} THEN 1 ELSE 0 END) AS "readyEnabled",
            SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing,
            SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error,
            SUM(CASE WHEN ${isEnabledFalse} THEN 1 ELSE 0 END) AS disabled,
            SUM(CASE WHEN status IN ('ready', 'lexical_ready') AND COALESCE(chunk_count, 0) = 0 THEN 1 ELSE 0 END) AS "emptyReady",
            SUM(CASE WHEN status IN ('ready', 'lexical_ready') AND COALESCE(updated_at, processed_at, created_at) < ${nowOffsetExpr('-180 days')} THEN 1 ELSE 0 END) AS "staleReady",
            COALESCE(SUM(chunk_count), 0) AS chunks,
            COALESCE(SUM(source_size), 0) AS "sourceSize"
        FROM knowledge_docs
        WHERE user_id = ? AND deleted_at IS NULL AND index_stage_of IS NULL AND status <> 'source_staging'
    `, [userId]);
}

function listProblemDocuments(userId) {
    // is_enabled / helpful 以 BIGINT 0/1 存储，统一使用整数比较。
    const isEnabledFalse = 'COALESCE(d.is_enabled, 1) = 0';
    const isHelpfulFalse = 'f.helpful = 0';
    const isHelpfulTrue = 'f.helpful = 1';
    return query(`
        SELECT d.id, d.name, d.status, d.is_enabled, d.chunk_count, d.indexed_chunks,
               d.progress, d.error_message, d.updated_at,
               COALESCE(SUM(CASE WHEN ${isHelpfulFalse} THEN 1 ELSE 0 END), 0) AS unhelpful,
               COALESCE(SUM(CASE WHEN ${isHelpfulTrue} THEN 1 ELSE 0 END), 0) AS helpful
        FROM knowledge_docs d
        LEFT JOIN rag_feedback f ON f.user_id = d.user_id AND f.doc_name = d.name
        WHERE d.user_id = ? AND d.deleted_at IS NULL AND d.index_stage_of IS NULL AND d.status <> 'source_staging'
        GROUP BY d.id, d.name, d.status, d.is_enabled, d.chunk_count, d.indexed_chunks,
                 d.progress, d.error_message, d.updated_at, d.created_at
        HAVING d.status = 'error'
            OR ${isEnabledFalse}
            OR (d.status IN ('ready', 'lexical_ready') AND COALESCE(d.chunk_count, 0) = 0)
            OR COALESCE(SUM(CASE WHEN ${isHelpfulFalse} THEN 1 ELSE 0 END), 0)
             > COALESCE(SUM(CASE WHEN ${isHelpfulTrue} THEN 1 ELSE 0 END), 0)
        ORDER BY
            CASE
                WHEN d.status = 'error' THEN 0
                WHEN ${isEnabledFalse} THEN 1
                WHEN COALESCE(d.chunk_count, 0) = 0 THEN 2
                ELSE 3
            END,
            COALESCE(d.updated_at, d.created_at) DESC
        LIMIT 12
    `, [userId]);
}

async function softDeleteProductDocumentForLegacy(trx, { legacyDocId, userId, productDocumentId = null, now }) {
    const product = await trx.queryOne(`
        SELECT id FROM knowledge_documents
        WHERE owner_user_id = ? AND deleted_at IS NULL
          AND (legacy_doc_id = ? OR (?::bigint IS NOT NULL AND id = ?))
        FOR UPDATE
    `, [userId, legacyDocId, productDocumentId, productDocumentId]);
    if (!product) return false;
    const remaining = await trx.queryOne(`
        SELECT 1 AS has_other FROM knowledge_docs
        WHERE product_document_id = ? AND id <> ? AND deleted_at IS NULL AND index_stage_of IS NULL AND status <> 'source_staging'
        LIMIT 1
    `, [product.id, legacyDocId]);
    if (remaining) return false;
    await trx.execute(`
        UPDATE knowledge_documents
        SET deleted_at = ?, lifecycle_status = 'archived', updated_at = ?
        WHERE id = ? AND owner_user_id = ? AND deleted_at IS NULL
    `, [now, now, product.id, userId]);
    await trx.execute(`
        UPDATE knowledge_document_versions
        SET status = 'archived', updated_at = ?
        WHERE document_id = ? AND status <> 'archived'
    `, [now, product.id]);
    return true;
}

async function batchSoftDeleteDocumentsForActor(trx, { docIds = [], actorId, isSuperAdmin = false, now }) {
    const safeIds = [...new Set((Array.isArray(docIds) ? docIds : []).map(id => Number.parseInt(id, 10)).filter(id => Number.isSafeInteger(id) && id > 0))];
    const safeActorId = Number.parseInt(actorId, 10);
    if (safeIds.length === 0 || !Number.isSafeInteger(safeActorId) || safeActorId <= 0) return [];

    const deletedDocs = await trx.query(`
        WITH targets AS (
            SELECT id FROM knowledge_docs
            WHERE id = ANY(?::bigint[]) AND deleted_at IS NULL AND index_stage_of IS NULL
              AND status <> 'source_staging' AND (? = 1 OR user_id = ?)
            ORDER BY id FOR UPDATE
        )
        UPDATE knowledge_docs d
        SET deleted_at = ?, deleted_by_user = ?, is_enabled = 0, updated_at = ?
        FROM targets WHERE d.id = targets.id
        RETURNING d.id, d.user_id, d.collection_id, d.product_document_id
    `, [safeIds, isSuperAdmin ? 1 : 0, safeActorId, now, safeActorId, now]);

    if (!Array.isArray(deletedDocs) || deletedDocs.length === 0) return [];

    const deletedLegacyIds = deletedDocs.map(row => Number(row.id)).filter(Boolean);
    const productDocIds = [...new Set(deletedDocs.map(row => Number(row.product_document_id)).filter(id => Number.isSafeInteger(id) && id > 0))];
    const archivedProducts = await trx.query(`
        UPDATE knowledge_documents kd
        SET deleted_at = ?, lifecycle_status = 'archived', updated_at = ?
        WHERE kd.deleted_at IS NULL
          AND (kd.legacy_doc_id = ANY(?::bigint[]) OR kd.id = ANY(?::bigint[]))
          AND NOT EXISTS (
              SELECT 1 FROM knowledge_docs d
              WHERE d.product_document_id = kd.id
                AND d.deleted_at IS NULL
                AND d.index_stage_of IS NULL
                AND d.status <> 'source_staging'
          )
        RETURNING kd.id
    `, [now, now, deletedLegacyIds, productDocIds]);

    const archivedProductIds = (archivedProducts || []).map(row => Number(row.id)).filter(Boolean);
    if (archivedProductIds.length > 0) {
        await trx.execute(`
            UPDATE knowledge_document_versions
            SET status = 'archived', updated_at = ?
            WHERE document_id = ANY(?::bigint[]) AND status <> 'archived'
        `, [now, archivedProductIds]);
    }
    return deletedDocs;
}

const GRAPH_LIST_TOTAL_CAP = 10000;

async function countGraphRowsBounded(fromWhereSql, params = [], cap = GRAPH_LIST_TOTAL_CAP) {
    const row = await queryOne(`SELECT COUNT(*) AS count FROM (SELECT 1 ${fromWhereSql} LIMIT ?) bounded`, [...params, cap + 1]);
    const count = Number(row?.count || 0);
    return { total: Math.min(count, cap), totalCapped: count > cap };
}

async function listGraphEntityCandidates({
    whereSql, params = [], candidateLimit, degreeCap,
    mentionScope, relationAccess1, relationScope1, relationAccess2, relationScope2, relationEvidenceReady1, relationEvidenceReady2
}) {
    return await query(`
        WITH candidates AS (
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
    ]);
}

async function insertKnowledgeChunkSubBatches(docId, results, {
    writeBatchSize = 4,
    statementTimeoutMs = 120_000,
    signal,
    transactionFn = null
} = {}) {
    if (!Array.isArray(results) || results.length === 0) return [];
    const runTransaction = transactionFn || require('../db/client').transaction;
    const parsedBatchSize = Number.parseInt(writeBatchSize, 10);
    const safeBatchSize = Number.isSafeInteger(parsedBatchSize) && parsedBatchSize > 0 ? Math.min(parsedBatchSize, 32) : 4;
    const insertedRows = [];
    for (let offset = 0; offset < results.length; offset += safeBatchSize) {
        signal?.throwIfAborted();
        const subBatch = results.slice(offset, offset + safeBatchSize);
        const rows = await runTransaction(async trx => await trx.query(`
            INSERT INTO knowledge_chunks (doc_id, content, search_content, heading_path, chunk_index, char_start, char_end, embedding, embedding_profile, embedding_dimensions)
            VALUES ${subBatch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
            RETURNING id, content, heading_path, char_start, char_end, chunk_index
        `, subBatch.flatMap(item => [
            docId, item.content, item.searchContent ?? '', item.headingPath || null,
            item.chunkIndex, item.charStart, item.charEnd,
            Array.isArray(item.vector) ? JSON.stringify(item.vector) : null,
            Array.isArray(item.vector) ? item.embeddingProfile : '',
            Array.isArray(item.vector) ? item.vector.length : 0
        ])), { statementTimeoutMs });
        if (Array.isArray(rows) && rows.length) insertedRows.push(...rows);
    }
    return insertedRows;
}

module.exports = {
    validateCitationKeys,
    listCurrentCitationKeys,
    readSourceChunks,
    getCollectionForUser,
    listCollections,
    findCollectionByName,
    upsertTags,
    getDocumentForUser,
    listAvailableKnowledgeDocumentIds,
    listRetryableFailedDocuments,
    listSelectableDocuments,
    listDocumentUploaders,
    listDocumentTags,
    listCollectionResourceDocuments,
    listChatKnowledgeCatalog,
    listChatKnowledgeOverviewChunks,
    listDocumentChunks,
    countDocumentChunks,
    listAllDocumentChunks,
    listAccessibleChunkEmbeddings,
    listCitationKeysByChunkIds,
    iterateAccessibleChunkEmbeddings: listAccessibleChunkEmbeddings,
    getDocumentName,
    getDocumentStatusSummary,
    getGraphSummaryCounts,
    countGraphRowsBounded,
    listGraphEntityCandidates,
    insertKnowledgeChunkSubBatches,
    getDocumentQualityOverview,
    listProblemDocuments,
    softDeleteProductDocumentForLegacy,
    batchSoftDeleteDocumentsForActor
};
