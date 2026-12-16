const fs = require('fs');
const crypto = require('crypto');
const { extractDocumentTextWithOcrFallback } = require('./document-processing/text-extraction');
const { getKnowledgeLimits } = require('./resource-limits');
const { query, queryOne, execute, transaction } = require('../db/client');
const { orderNocase } = require('../db/dialect');
const { logger } = require('../logger');
const { getBeijingTimestamp } = require('../time');
const { clearRagCacheForUser } = require('./rag-cache');
const { enqueueKnowledgeReindexBatch } = require('./knowledge-reindex-runs');
const { indexDocumentChunks } = require('./rag-index');
const { recoverKnowledgeChunkEmbeddings } = require('./knowledge-chunk-embeddings');
const { getRagConfigAsync, getSystemEmbeddingConfig, getEmbeddingProfile } = require('./rag-config');
const { getGraphSummary } = require('./knowledge-graph');
const { createKnowledgeIndexStage, discardKnowledgeIndexStage, swapKnowledgeIndexStage, recoverAbandonedKnowledgeStages } = require('./rag-index-staging');
const { getBackgroundRuntimeConfig } = require('./runtime-settings');
const knowledgeRepository = require('../repositories/knowledge');
const { limitKnowledgeLockWait } = require('../repositories/knowledge-ingestion-lease');
const { markKnowledgeDocumentError, markKnowledgeDocumentRebuildError, markSupersededSourceIndex } = require('../repositories/knowledge-index-status');
const knowledgeOcrPages = require('../repositories/knowledge-ocr-pages');
const { buildPdfPageSpans } = require('./knowledge-page-locator');
const { listDuplicateKnowledgeDocuments, buildKnowledgeQualitySignals } = require('./rag-document-quality');
const {
    buildDocumentAccessFilter,
    buildKnowledgeStatusCondition,
    normalizeKnowledgeStatusFilter,
    normalizeKnowledgeUser
} = require('./knowledge-access');
const { isSuperAdmin } = require('../permissions');
const { invalidateCollection: invalidateKnowledgeCatalogCollection } = require('./knowledge-catalog-index');
const { getRagFeedbackSummary, recordRagFeedback } = require('./rag-feedback');
const {
    getOrCreateProductDocumentForLegacy,
    publishLegacyDocumentProjection
} = require('./knowledge-content');
const {
    enqueueKnowledgeSourceLifecycleEvent,
    enqueueKnowledgeSourceLifecycleEventsBatch
} = require('./knowledge-source-lifecycle');
const {
    createKnowledgeIngestionQueue,
    createKnowledgeIngestionWorker
} = require('./knowledge-ingestion-jobs');
const {
    createKnowledgeEmbeddingRecoveryRunner: createEmbeddingRecoveryRunner,
    createEmbeddingProfileMismatchScheduler,
    createLexicalReadyScheduler
} = require('./knowledge-embedding-recovery');
const { getKnowledgeSourcePath, hashFileSha256, persistUploadedKnowledgeFile,
    discardUncommittedSourceUpload } = require('./knowledge-upload-storage');
const knowledgeIngestionQueue = createKnowledgeIngestionQueue();
let knowledgeIngestionWorker = null;
let knowledgeIngestionShuttingDown = false;
function invalidateKnowledgeCatalog(collectionId) {
    try { invalidateKnowledgeCatalogCollection(collectionId); } catch (_) {}
}
function getMaxConcurrentIndexes() {
    return getBackgroundRuntimeConfig().ragIndexMaxConcurrent;
}
function normalizeKnowledgeDocId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}
function normalizeKnowledgeCollectionName(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 80);
}
function normalizeKnowledgeCollectionDescription(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 300);
}
const { parseKnowledgeTags, readKnowledgeTagScope } = require('./knowledge-tags');
async function upsertKnowledgeTags(userId, tags, now = getBeijingTimestamp()) {
    const safeTags = parseKnowledgeTags(tags);
    if (!safeTags.length) return [];
    return await knowledgeRepository.upsertTags(userId, safeTags, now);
}
function normalizeKnowledgeCollectionId(value) {
    return normalizeKnowledgeDocId(value);
}
async function getKnowledgeCollectionForUser(collectionId, user) {
    const normalizedId = normalizeKnowledgeCollectionId(collectionId);
    if (!normalizedId) return null;
    return await knowledgeRepository.getCollectionForUser(normalizedId, user);
}
async function resolveKnowledgeCollectionId({ userId, user = null, collectionId = null, strict = false } = {}) {
    const normalizedId = normalizeKnowledgeCollectionId(collectionId);
    if (normalizedId) {
        const collection = await getKnowledgeCollectionForUser(normalizedId, user || userId);
        if (collection) return collection.id;
        if (strict) throw Object.assign(new Error('指定专题库不存在或无权访问'), { status: 404 });
        return null;
    }
    if (strict && collectionId !== null && collectionId !== undefined && String(collectionId).trim() !== '') {
        throw Object.assign(new Error('专题库标识无效'), { status: 400 });
    }
    return null;
}
async function listKnowledgeCollections(user) {
    const normalizedUser = normalizeKnowledgeUser(user);
    const rows = await knowledgeRepository.listCollections(normalizedUser);
    return (rows || []).map(row => ({
        ...row,
        doc_count: Number(row.doc_count || 0),
        ready_count: Number(row.ready_count || 0),
        chunk_count: Number(row.chunk_count || 0),
        is_owner: Number(row.user_id) === normalizedUser.id,
        can_edit: Number(row.user_id) === normalizedUser.id,
        read_only: Number(row.user_id) !== normalizedUser.id
    }));
}
async function createKnowledgeCollection({ userId, name, description = '' }) {
    const normalizedName = normalizeKnowledgeCollectionName(name);
    if (!normalizedName) return null;
    const existing = await knowledgeRepository.findCollectionByName(userId, normalizedName);
    if (existing) return existing;

    const now = getBeijingTimestamp();
    const row = await queryOne(`
        INSERT INTO knowledge_collections (user_id, name, description, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        RETURNING id
    `, [userId, normalizedName, normalizeKnowledgeCollectionDescription(description), now, now]);
    const collection = await getKnowledgeCollectionForUser(row?.id, userId);
    invalidateKnowledgeCatalog(collection?.id);
    return collection;
}
async function getKnowledgeCollectionShareOptions({ collectionId, user }) {
    if (!isSuperAdmin(user)) return null;
    const collection = await getKnowledgeCollectionForUser(collectionId, user);
    if (!collection) return null;
    return {
        collection: {
            id: collection.id,
            user_id: collection.user_id,
            name: collection.name,
            scope: collection.scope || 'personal',
            allowed_units: collection.allowed_units || '',
            allowed_user_ids: collection.allowed_user_ids || ''
        },
        users: [], units: [], sharingEnabled: false
    };
}
async function updateKnowledgeCollectionSharing({ collectionId, user, body = {} }) {
    const normalizedId = normalizeKnowledgeCollectionId(collectionId);
    if (!normalizedId || !isSuperAdmin(user)) return null;
    const current = await getKnowledgeCollectionForUser(normalizedId, user);
    if (!current) return null;
    const requestedScope = String(body?.scope || 'personal').trim().toLowerCase();
    if (requestedScope !== 'personal') {
        const error = new Error('当前版本知识库采用严格所有者隔离，暂不支持跨用户共享专题库。');
        error.status = 400;
        throw error;
    }
    const updated = await execute(`
        UPDATE knowledge_collections
        SET scope = 'personal', allowed_units = '', allowed_user_ids = '', updated_at = ?
        WHERE id = ? AND deleted_at IS NULL
    `, [getBeijingTimestamp(), normalizedId]);
    if (!updated) return null;
    clearRagCacheForUser(current.user_id);
    invalidateKnowledgeCatalog(normalizedId);
    return await getKnowledgeCollectionForUser(normalizedId, user);
}
async function createKnowledgeTag({ userId, tag }) {
    const safeTags = await upsertKnowledgeTags(userId, [tag]);
    if (!safeTags.length) return null;
    const allTags = await listKnowledgeTags(userId);
    return allTags.find(item => item.tag === safeTags[0]) || { tag: safeTags[0], doc_count: 0 };
}
async function filterExistingKnowledgeTags(userId, tags = []) {
    const safeTags = parseKnowledgeTags(tags);
    if (!safeTags.length) return [];
    const rows = await query(`
        SELECT tag
        FROM knowledge_tags
        WHERE user_id = ?
          AND deleted_at IS NULL
          AND tag IN (${safeTags.map(() => '?').join(',')})
    `, [userId, ...safeTags]);
    const existing = new Set(rows.map(row => row.tag));
    return safeTags.filter(tag => existing.has(tag));
}
async function setKnowledgeDocumentTags({ docId, userId, tags = [] }) {
    const normalizedDocId = normalizeKnowledgeDocId(docId);
    if (!normalizedDocId) return null;
    const doc = await getKnowledgeDocumentForUser(normalizedDocId, userId);
    if (!doc) return null;
    const safeTags = await filterExistingKnowledgeTags(userId, tags);
    const now = getBeijingTimestamp();
    await transaction(async (trx) => {
        await trx.execute('DELETE FROM knowledge_doc_tags WHERE doc_id = ? AND user_id = ?', [normalizedDocId, userId]);
        for (const tag of safeTags) {
            await trx.execute(`
                INSERT INTO knowledge_doc_tags (user_id, doc_id, tag, created_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT DO NOTHING
            `, [userId, normalizedDocId, tag, now]);
        }
        await trx.execute('UPDATE knowledge_docs SET updated_at = ? WHERE id = ? AND user_id = ?', [now, normalizedDocId, userId]);
    });
    clearRagCacheForUser(userId);
    invalidateKnowledgeCatalog(doc.collection_id);
    return safeTags;
}
async function getKnowledgeDocumentTags({ docId, userId }) {
    const normalizedDocId = normalizeKnowledgeDocId(docId);
    if (!normalizedDocId) return [];
    return await knowledgeRepository.listDocumentTags(normalizedDocId, userId);
}
function buildKnowledgeDocumentScopeFilter(scope = {}, docAlias = 'knowledge_docs') {
    const raw = scope && typeof scope === 'object' ? scope : {};
    const collectionId = normalizeKnowledgeCollectionId(raw.collectionId);
    const tagNames = readKnowledgeTagScope(raw);
    const statusCondition = buildKnowledgeStatusCondition(raw.status, docAlias);
    const uploaderId = Number.parseInt(raw.uploaderId, 10);
    const clauses = [];
    const params = [];
    if (collectionId) {
        clauses.push(`${docAlias}.collection_id = ?`);
        params.push(collectionId);
    }
    if (Number.isSafeInteger(uploaderId) && uploaderId > 0) {
        clauses.push(`${docAlias}.user_id = ?`);
        params.push(uploaderId);
    }
    if (statusCondition) {
        clauses.push(statusCondition);
    }
    if (tagNames.length) {
        clauses.push(`EXISTS (
            SELECT 1
            FROM knowledge_doc_tags tag_scope
            WHERE tag_scope.doc_id = ${docAlias}.id
              AND tag_scope.user_id = ${docAlias}.user_id
              AND tag_scope.tag IN (${tagNames.map(() => '?').join(',')})
        )`);
        params.push(...tagNames);
    }
    return {
        sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '',
        params
    };
}

async function listKnowledgeDocumentUploaders(user) {
    return await knowledgeRepository.listDocumentUploaders(user);
}

async function listKnowledgeTags(user, { collectionId = null } = {}) {
    const normalizedUser = normalizeKnowledgeUser(user);
    const normalizedCollectionId = normalizeKnowledgeCollectionId(collectionId);
    if (normalizedCollectionId) {
        const collection = await getKnowledgeCollectionForUser(normalizedCollectionId, normalizedUser);
        if (!collection) return [];
        const access = buildDocumentAccessFilter(normalizedUser, 'd', 'c');
        const rows = await query(`
            SELECT t.tag, COUNT(DISTINCT t.doc_id) AS doc_count
            FROM knowledge_doc_tags t
            JOIN knowledge_docs d ON d.id = t.doc_id AND d.user_id = t.user_id
            LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL
            WHERE d.deleted_at IS NULL AND d.index_stage_of IS NULL AND d.status <> 'source_staging' AND ${access.sql}
              AND d.collection_id = ?
            GROUP BY t.tag
            ORDER BY doc_count DESC, ${orderNocase('t.tag')} ASC
        `, [...access.params, normalizedCollectionId]);
        return rows.map(row => ({
            tag: row.tag,
            doc_count: Number(row.doc_count || 0)
        }));
    }

    const access = buildDocumentAccessFilter(normalizedUser, 'd', 'c');
    const rows = await query(`
        WITH tag_names AS (
            SELECT tag
            FROM knowledge_tags
            WHERE user_id = ? AND deleted_at IS NULL
            UNION
            SELECT t.tag
            FROM knowledge_doc_tags t
            JOIN knowledge_docs d ON d.id = t.doc_id AND d.user_id = t.user_id
            LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL
            WHERE d.deleted_at IS NULL AND d.index_stage_of IS NULL AND d.status <> 'source_staging' AND ${access.sql}
        ),
        tag_counts AS (
            SELECT t.tag, COUNT(DISTINCT t.doc_id) AS doc_count
            FROM knowledge_doc_tags t
            JOIN knowledge_docs d ON d.id = t.doc_id AND d.user_id = t.user_id
            LEFT JOIN knowledge_collections c ON c.id = d.collection_id AND c.deleted_at IS NULL
            WHERE d.deleted_at IS NULL AND d.index_stage_of IS NULL AND d.status <> 'source_staging' AND ${access.sql}
            GROUP BY t.tag
        )
        SELECT tag_names.tag, COALESCE(tag_counts.doc_count, 0) AS doc_count
        FROM tag_names
        LEFT JOIN tag_counts ON tag_counts.tag = tag_names.tag
        ORDER BY doc_count DESC, ${orderNocase('tag_names.tag')} ASC
    `, [normalizedUser.id, ...access.params, ...access.params]);
    return rows.map(row => ({
        tag: row.tag,
        doc_count: Number(row.doc_count || 0)
    }));
}

async function readKnowledgeDocumentFromPath(filePath, originalName = '', { onCoverage = null, cachedOcrPages = null, onOcrPage = null, maxIndexChars = null, refreshOcrPages = null, signal } = {}) {
    let pageCoverage = null;
    const text = await extractDocumentTextWithOcrFallback(filePath, '', originalName || filePath, { signal, maxOcrPages: 10, cachedOcrPages, refreshOcrPages, onOcrPage, onCoverage: result => { pageCoverage = result; } });
    const maxChars = Math.min(Math.max(Number(maxIndexChars) || getKnowledgeLimits().extractMaxChars, getKnowledgeLimits().extractMaxChars), 10000000);
    const truncated = text.length > maxChars;
    const pageSpans = buildPdfPageSpans(pageCoverage?.pages, maxChars);
    onCoverage?.({ sourcePageCount: pageCoverage?.sourcePageCount ?? null,
        processedPages: pageCoverage?.pages?.filter(page => page.source === 'native' || page.source === 'ocr').length ?? null,
        omittedPages: pageCoverage?.omittedPages || [],
        failedPages: pageCoverage?.pages?.filter(page => page.source === 'unavailable').map(page => page.pageNumber) || [],
        originalChars: text.length, indexedChars: Math.min(text.length, maxChars), truncated, pageSpans,
        complete: !truncated && (pageCoverage?.coverageComplete ?? true) });
    return text.slice(0, maxChars);
}

async function createKnowledgeDocumentFromUpload({ userId, file, collectionId = null, tags = [], prepareSourceImport = null }) {
    const now = getBeijingTimestamp();
    const resolvedCollectionId = await resolveKnowledgeCollectionId({ userId, collectionId, strict: !prepareSourceImport });
    const row = await queryOne(`
        INSERT INTO knowledge_docs (
            user_id, collection_id, name, status, chunk_count, indexed_chunks, progress, error_message, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING id
    `, [userId, resolvedCollectionId, file.originalname, prepareSourceImport ? 'source_staging' : 'processing', 0, 0, 0, '', now, now]);
    const docId = row?.id;
    const safeTags = parseKnowledgeTags(tags);
    const assignedTags = safeTags.length ? await setKnowledgeDocumentTags({ docId, userId, tags: safeTags }) : [];
    let savedFile = null;
    try {
        savedFile = await persistUploadedKnowledgeFile(file, userId, docId);
        const product = await transaction(async trx => {
            await trx.execute(`UPDATE knowledge_docs SET source_path = ?, source_size = ?, source_hash = ?, updated_at = ?
                WHERE id = ? AND user_id = ?`, [savedFile.sourcePath, savedFile.sourceSize, savedFile.sourceHash || '', getBeijingTimestamp(), docId, userId]);
            return prepareSourceImport ? prepareSourceImport(trx, { docId, collectionId: resolvedCollectionId, ...savedFile }) : null;
        });
        if (!prepareSourceImport) await getOrCreateProductDocumentForLegacy({ legacyDocId: docId, userId });
        clearRagCacheForUser(userId);
        invalidateKnowledgeCatalog(resolvedCollectionId);
        return { docId, collectionId: resolvedCollectionId, tags: assignedTags, ...savedFile, ...(product ? { product } : {}) };
    } catch (e) {
        if (savedFile?.sourcePath) await discardUncommittedSourceUpload(userId, docId, file.originalname);
        if (prepareSourceImport) {
            await queryOne("UPDATE knowledge_docs SET deleted_at = NOW() WHERE id = ? AND user_id = ? AND status = 'source_staging' RETURNING id", [docId, userId]);
        } else await markKnowledgeDocumentError({ docId, userId, error: e });
        throw e;
    }
}

async function getKnowledgeDocumentForUser(docId, user, { includeDeleted = false } = {}) {
    return await knowledgeRepository.getDocumentForUser(docId, user, { includeDeleted });
}

async function getKnowledgeDocumentAuditList({ limit = 100, offset = 0, includeActive = false } = {}) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 500);
    const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
    const deletedFilter = includeActive ? '' : 'WHERE d.deleted_at IS NOT NULL';
    const data = await query(`
        SELECT
            d.id,
            d.user_id,
            COALESCE(NULLIF(u.deleted_username, ''), u.username) AS username,
            u.nickname,
            d.name,
            d.status,
            d.is_enabled,
            d.chunk_count,
            d.indexed_chunks,
            d.progress,
            d.error_message,
            d.source_path,
            d.source_size,
            d.created_at,
            d.updated_at,
            d.processed_at,
            d.deleted_at,
            d.deleted_by_user,
            COALESCE(NULLIF(du.deleted_username, ''), du.username) AS deleted_by_username,
            du.nickname AS deleted_by_nickname
        FROM knowledge_docs d
        LEFT JOIN users u ON u.id = d.user_id
        LEFT JOIN users du ON du.id = d.deleted_by_user
        ${deletedFilter}
        ORDER BY COALESCE(d.deleted_at, d.updated_at, d.created_at) DESC
        LIMIT ? OFFSET ?
    `, [safeLimit, safeOffset]);
    const countRow = await queryOne(`SELECT COUNT(*) AS count FROM knowledge_docs d ${deletedFilter}`);
    const total = Number(countRow?.count || 0);
    return { data, total, limit: safeLimit, offset: safeOffset };
}
async function markKnowledgeDocumentProcessing({ docId, userId }) {
    const now = getBeijingTimestamp();
    const result = await execute(`
        UPDATE knowledge_docs
        SET status = ?, chunk_count = 0, indexed_chunks = 0, progress = 0, error_message = '', updated_at = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, ['processing', now, docId, userId]);
    return Number(result || 0) > 0;
}
async function markKnowledgeDocumentReady({ docId, userId, chunkCount }) {
    const now = getBeijingTimestamp();
    const result = await execute(`
        UPDATE knowledge_docs
        SET status = ?, chunk_count = ?, indexed_chunks = ?, progress = 100, error_message = '', processed_at = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, ['ready', chunkCount, chunkCount, now, now, docId, userId]);
    return Number(result || 0) > 0;
}
async function processKnowledgeDocument({ docId, userId, user = null, force = false, resumeCoverage = false, refreshOcrLocations = false, recoverEmbeddings = false, lease = null, signal, onIndexProgress }) {
    const normalizedDocId = normalizeKnowledgeDocId(docId);
    const doc = normalizedDocId ? await getKnowledgeDocumentForUser(normalizedDocId, userId) : null;
    if (!doc) throw Object.assign(new Error('未找到指定的知识库文档'), { statusCode: 404, retryable: false });
    const sourcePath = getKnowledgeSourcePath(doc.source_path);
    if (!sourcePath || !await fs.promises.access(sourcePath, fs.constants.R_OK).then(() => true).catch(() => false)) {
        const error = Object.assign(new Error('原始文件不存在，无法重新索引，请重新上传文档'), { retryable: false });
        await markKnowledgeDocumentError({ docId: normalizedDocId, userId, error, lease });
        throw error;
    }

    const ragConfig = await getRagConfigAsync({}, userId);
    const embeddingConfig = getSystemEmbeddingConfig();
    let previousCoverage = doc.extraction_coverage_json || {};
    if (typeof previousCoverage === 'string') { try { previousCoverage = JSON.parse(previousCoverage); } catch (_) { previousCoverage = {}; } }
    const defaultMaxChars = getKnowledgeLimits().extractMaxChars;
    const maxIndexChars = Math.min(10000000, Math.max(defaultMaxChars, Number(previousCoverage.indexedChars || 0) + (resumeCoverage && previousCoverage.truncated ? defaultMaxChars : 0)));
    const indexFingerprint = crypto.createHash('sha256').update(JSON.stringify({
        version: 3, parser: 'pdf-page-coverage-v2', chunker: 'structured-prose-v1', ocrPages: 10,
        extractMaxChars: maxIndexChars,
        chunkSize: ragConfig.chunkSize, chunkOverlap: ragConfig.chunkOverlap,
        embeddingProfile: getEmbeddingProfile(embeddingConfig), embeddingUrl: String(embeddingConfig?.http?.url || '').trim()
    })).digest('hex');
    let sourceHash = '';
    try {
        sourceHash = await hashFileSha256(sourcePath);
        if (!force && !recoverEmbeddings && indexFingerprint === doc.index_fingerprint && sourceHash === String(doc.source_hash || '').trim() && doc.status === 'ready' && Number(doc.chunk_count || 0) > 0) {
            return { docId: normalizedDocId, chunkCount: Number(doc.chunk_count), skipped: true };
        }
    } catch (error) {
        logger.warn({ err: error.message, docId: normalizedDocId }, '知识库重建时指纹计算失败');
        const failure = new Error('无法校验原文件指纹，请检查文件后重试。');
        failure.cause = error;
        throw failure;
    }

    signal?.throwIfAborted();
    if (recoverEmbeddings && lease && !force && !resumeCoverage && !refreshOcrLocations
        && ['ready', 'lexical_ready'].includes(doc.status) && Number(doc.chunk_count) > 0
        && sourceHash === doc.source_hash) {
        return recoverKnowledgeChunkEmbeddings({ doc, userId, lease, signal, config: embeddingConfig });
    }
    const stage = await createKnowledgeIndexStage({ doc, userId });
    const stageId = Number(stage?.id || 0);
    if (!stageId) throw new Error('无法创建知识库索引暂存记录');
    const keepOldIndex = ['ready', 'lexical_ready'].includes(doc.status) && Number(doc.chunk_count || 0) > 0;
    let indexPhase = 'extract';
    try {
        let extractionCoverage = null;
        const cachedOcrPages = await knowledgeOcrPages.loadPages(normalizedDocId, userId, sourceHash);
        const refreshOcrPages = refreshOcrLocations
            ? new Set(await knowledgeOcrPages.listPagesWithoutLocations(normalizedDocId, userId, sourceHash))
            : null;
        const text = await readKnowledgeDocumentFromPath(sourcePath, doc.name, {
            signal,
            cachedOcrPages,
            refreshOcrPages,
            maxIndexChars,
            onOcrPage: (pageNo, content, location) => knowledgeOcrPages.savePage(normalizedDocId, userId, sourceHash, pageNo, content, location),
            onCoverage: result => { extractionCoverage = result; }
        });
        signal?.throwIfAborted();
        if (!text.trim()) throw Object.assign(new Error('文档没有可索引的正文，请检查解析或 OCR 服务。'), { retryable: false });
        indexPhase = 'chunk_index';
        const chunkCount = await indexDocumentChunks(stageId, text, {
            deferGraphRefresh: true,
            signal,
            userId,
            user,
            onProgress: async ({ indexed, total }) => {
                const now = getBeijingTimestamp();
                const progress = total > 0 ? Math.min(Math.floor((indexed / total) * 100), 99) : 0;
                await execute(`
                    UPDATE knowledge_docs
                    SET indexed_chunks = ?, chunk_count = ?, progress = ?, updated_at = ?
                    WHERE id = ? AND user_id = ? AND deleted_at IS NULL
                `, [indexed, total, progress, now, stageId, userId]);
                onIndexProgress?.(progress);
            }
        });
        const coverage = await queryOne(`
            SELECT COUNT(*) AS total, SUM(CASE WHEN embedding IS NULL THEN 1 ELSE 0 END) AS missing
            FROM knowledge_chunks WHERE doc_id = ?
        `, [stageId]);
        const missingEmbeddings = Number(coverage?.missing || 0);
        const indexStatus = missingEmbeddings > 0 ? 'lexical_ready' : 'ready';
        const coverageWarning = extractionCoverage?.complete === false
            ? `正文未完整索引：已处理 ${extractionCoverage.processedPages ?? '-'} / ${extractionCoverage.sourcePageCount ?? '-'} 页，未处理页 ${extractionCoverage.omittedPages.join(',') || '无'}，失败页 ${extractionCoverage.failedPages.join(',') || '无'}${extractionCoverage.truncated ? '，正文超过字符上限' : ''}` : '';
        indexPhase = 'stage_swap';
        signal?.throwIfAborted();
        const result = { docId: normalizedDocId, chunkCount, indexStatus, missingEmbeddings, extractionCoverage,
            indexFingerprint, degraded: indexStatus === 'lexical_ready' };
        await swapKnowledgeIndexStage({ docId: normalizedDocId, stageId, userId, chunkCount, sourceHash, indexStatus, coverageWarning, extractionCoverage, indexFingerprint, lease, signal,
            enqueueLifecycle: async trx => {
                result.projection = await publishLegacyDocumentProjection({
                    legacyDocId: normalizedDocId, userId, indexStatus, trx,
                    embeddingProfile: getEmbeddingProfile(embeddingConfig),
                    enqueueLifecycle: (trx, product) => enqueueKnowledgeSourceLifecycleEvent({
                        userId, legacyDocId: normalizedDocId, documentId: product.documentId,
                        eventType: 'source_reindexed', payload: { sourceHash, versionId: product.versionId }
                    }, { trx })
                });
                if (!result.projection) throw new Error('索引已生成，无法发布对应的资料版本。');
                if (lease?.reindexRunId) {
                    // 发布和完成同一事务提交，避免已切换索引的文档被并发暂停或终止。
                    const queue = createKnowledgeIngestionQueue({ execute: trx.execute.bind(trx) });
                    const stage = result.degraded ? 'lexical_indexed' : 'published';
                    const completed = await queue.complete(lease.jobId, { ...lease, stage, payload: { ...result, stage } });
                    if (!completed) throw Object.assign(new Error('重建任务已停止。'), { code: 'KNOWLEDGE_JOB_LEASE_LOST' });
                    result.completedInTransaction = true;
                }
            }
        });
        await knowledgeOcrPages.clearOtherVersions(normalizedDocId, userId, sourceHash).catch(error => logger.warn({ err: error.message, docId: normalizedDocId }, '清理旧版 OCR 页面失败'));
        // Wiki 页只能综合当前原始版本；资料重建后立即使已发布综合页失效，
        // 重编译失败也不会影响原始资料索引与既有 RAG。
        clearRagCacheForUser(userId);
        invalidateKnowledgeCatalog(doc.collection_id);
        return result;
    } catch (e) {
        if (e && typeof e === 'object' && !e.indexPhase) e.indexPhase = indexPhase;
        await discardKnowledgeIndexStage(stageId).catch(cleanupError => logger.warn({ err: cleanupError.message, docId: normalizedDocId, stageId }, '清理知识库索引暂存记录失败'));
        if (e.code === 'KNOWLEDGE_SOURCE_REVISION_SUPERSEDED') {
            await markSupersededSourceIndex({ docId: normalizedDocId, userId, lease });
            return { docId: normalizedDocId, skipped: true };
        }
        if (e.code !== 'KNOWLEDGE_JOB_LEASE_LOST' && keepOldIndex) await markKnowledgeDocumentRebuildError({ docId: normalizedDocId, userId, error: e, lease });
        else if (e.code !== 'KNOWLEDGE_JOB_LEASE_LOST') await markKnowledgeDocumentError({ docId: normalizedDocId, userId, error: e, lease });
        throw e;
    }
}

async function getKnowledgeDocumentDetail({ docId, userId, user = null, limit = 20, offset = 0 }) {
    const normalizedDocId = normalizeKnowledgeDocId(docId);
    if (!normalizedDocId) return null;
    const accessUser = user || userId;
    const doc = await getKnowledgeDocumentForUser(normalizedDocId, accessUser);
    if (!doc) return null;
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
    const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
    const chunks = await knowledgeRepository.listDocumentChunks(normalizedDocId, safeLimit, safeOffset);
    const totalChunks = await knowledgeRepository.countDocumentChunks(normalizedDocId);
    const tags = await getKnowledgeDocumentTags({ docId: normalizedDocId, userId: accessUser });
    return { doc: { ...doc, tags }, chunks: chunks || [], totalChunks: totalChunks || 0, limit: safeLimit, offset: safeOffset };
}

async function setKnowledgeDocumentEnabled({ docId, userId, enabled }) {
    const normalizedDocId = normalizeKnowledgeDocId(docId);
    if (!normalizedDocId) return false;
    const doc = await getKnowledgeDocumentForUser(normalizedDocId, userId);
    if (!doc) return false;
    const changed = await transaction(async trx => {
        const result = await trx.execute(`
            UPDATE knowledge_docs
            SET is_enabled = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL
              AND (? = 0 OR COALESCE(lifecycle_status, 'published') NOT IN ('archived', 'expired'))
        `, [enabled ? 1 : 0, getBeijingTimestamp(), normalizedDocId, userId, enabled ? 1 : 0]);
        if (Number(result || 0) <= 0) return false;
        await enqueueKnowledgeSourceLifecycleEvent({
            userId, legacyDocId: normalizedDocId, documentId: doc.product_document_id,
            eventType: enabled ? 'source_enabled' : 'source_disabled'
        }, { trx });
        return true;
    });
    if (changed) clearRagCacheForUser(userId);
    if (changed) {
        invalidateKnowledgeCatalog(doc?.collection_id);
    }
    return changed;
}

const MAX_BATCH_REINDEX_DOCS = 100;
const MAX_BATCH_DELETE_DOCS = 500;
const MAX_SCOPE_SELECTION_DOCS = 2000;
const BATCH_DELETE_STATEMENT_TIMEOUT_MS = 60_000;

function parseUniqueDocIds(docIds) {
    if (!Array.isArray(docIds)) return [];
    return [...new Set(docIds.map(normalizeKnowledgeDocId).filter(Boolean))];
}

function normalizeDocIds(docIds, maxCount = MAX_BATCH_REINDEX_DOCS) {
    return parseUniqueDocIds(docIds).slice(0, maxCount);
}

async function listKnowledgeDocumentSelection(user, options = {}) {
    const requestedLimit = Number.parseInt(options.limit, 10);
    const safeLimit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, MAX_SCOPE_SELECTION_DOCS)
        : MAX_SCOPE_SELECTION_DOCS;
    return await knowledgeRepository.listSelectableDocuments(user, {
        ...options,
        limit: safeLimit
    });
}

async function batchDeleteKnowledgeDocuments({ userId, docIds, user = null }) {
    const ids = parseUniqueDocIds(docIds);
    if (ids.length > MAX_BATCH_DELETE_DOCS) {
        throw Object.assign(
            new Error(`单次批量删除最多支持 ${MAX_BATCH_DELETE_DOCS} 份文档，请分批处理`),
            { statusCode: 400 }
        );
    }
    const actor = normalizeKnowledgeUser(user || userId);
    if (ids.length === 0 || !actor.id) {
        return {
            requested: ids.length,
            deleted: 0,
            skipped: ids.length,
            deletedDocIds: [],
            deletedOwnerUserIds: []
        };
    }

    const now = getBeijingTimestamp();
    // 单事务集合化批量软删除、吊销在途入库租约并写入来源生命周期事件，
    // 消除逐文档串行开 N 个事务造成的数据库往返与行锁等待超时。
    const deletedRows = await transaction(async trx => {
        await limitKnowledgeLockWait(trx);
        const rows = await knowledgeRepository.batchSoftDeleteDocumentsForActor(trx, {
            docIds: ids,
            actorId: actor.id,
            isSuperAdmin: actor.isSuperAdmin,
            now
        });
        if (!rows.length) return [];
        const deletedIds = rows.map(row => Number(row.id)).filter(Boolean);
        await knowledgeIngestionQueue.cancelQueuedForDocuments(deletedIds, {
            execute: trx.execute.bind(trx)
        });
        await enqueueKnowledgeSourceLifecycleEventsBatch(rows.map(row => ({
            userId: Number(row.user_id),
            legacyDocId: Number(row.id),
            documentId: row.product_document_id,
            eventType: 'source_deleted'
        })), { trx });
        return rows;
    }, { statementTimeoutMs: BATCH_DELETE_STATEMENT_TIMEOUT_MS });

    const deletedDocIds = deletedRows.map(row => Number(row.id)).filter(Boolean);
    const deletedOwnerUserIds = [...new Set(deletedRows.map(row => Number(row.user_id)).filter(id => Number.isSafeInteger(id) && id > 0))];
    const affectedCollections = new Set(deletedRows.map(row => row.collection_id));
    if (deletedDocIds.length > 0) {
        for (const ownerId of deletedOwnerUserIds) {
            clearRagCacheForUser(ownerId);
        }
        if (!deletedOwnerUserIds.includes(actor.id)) {
            clearRagCacheForUser(actor.id);
        }
        for (const collectionId of affectedCollections) {
            invalidateKnowledgeCatalog(collectionId);
        }
    }

    return {
        requested: ids.length,
        deleted: deletedDocIds.length,
        skipped: ids.length - deletedDocIds.length,
        deletedDocIds,
        deletedOwnerUserIds
    };
}

async function batchReindexKnowledgeDocuments({ userId, docIds, user = null }) {
    const ids = normalizeDocIds(docIds);
    const { run, scheduled, alreadyProcessing, items } = await enqueueKnowledgeReindexBatch({ actor: user || userId, ids, kind: 'selected' });
    return { requested: ids.length, scheduled, skipped: ids.length - scheduled, alreadyProcessing, items, run };
}

async function setKnowledgeDocumentCollection({ docId, userId, collectionId = null }) {
    const normalizedDocId = normalizeKnowledgeDocId(docId);
    if (!normalizedDocId) return null;
    const doc = await getKnowledgeDocumentForUser(normalizedDocId, userId);
    if (!doc) return null;
    const hasExplicit = collectionId !== null && collectionId !== undefined && String(collectionId).trim() !== '';
    const resolvedCollectionId = await resolveKnowledgeCollectionId({ userId, collectionId });
    if (hasExplicit && !resolvedCollectionId) return null;
    const now = getBeijingTimestamp();
    const result = await transaction(async trx => {
        const moved = await trx.queryOne(`UPDATE knowledge_docs SET collection_id = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL RETURNING id, product_document_id`, [resolvedCollectionId, now, normalizedDocId, userId]);
        if (!moved) return 0;
        const product = await trx.queryOne(`UPDATE knowledge_documents SET collection_id = ?, updated_at = ?
            WHERE legacy_doc_id = ? AND owner_user_id = ? AND deleted_at IS NULL RETURNING id`, [resolvedCollectionId, now, normalizedDocId, userId]);
        if (product && Number(doc.collection_id || 0) !== Number(resolvedCollectionId || 0)) {
            await enqueueKnowledgeSourceLifecycleEvent({ userId, documentId: product.id, legacyDocId: normalizedDocId,
                eventType: 'source_scope_changed', payload: { fromCollectionId: doc.collection_id, collectionId: resolvedCollectionId, updatedAt: now } }, { trx });
        }
        if (resolvedCollectionId) await trx.execute('UPDATE knowledge_collections SET updated_at = ? WHERE id = ? AND user_id = ?', [now, resolvedCollectionId, userId]);
        return 1;
    });
    if (Number(result || 0) <= 0) return null;
    clearRagCacheForUser(userId);
    invalidateKnowledgeCatalog(doc.collection_id);
    invalidateKnowledgeCatalog(resolvedCollectionId);
    return await getKnowledgeDocumentForUser(normalizedDocId, userId);
}


async function getKnowledgeQualityReport(userId, { includeGraph = true, activeQueueOnly = false } = {}) {
    const normalized = normalizeKnowledgeUser(userId);
    const overview = (await knowledgeRepository.getDocumentQualityOverview(normalized.id)) || {};
    const problemDocs = (await knowledgeRepository.listProblemDocuments(normalized.id)) || [];
    const feedback = await getRagFeedbackSummary(normalized.id);
    let graph = null;
    if (includeGraph) {
        try {
            graph = await getGraphSummary(userId);
        } catch (error) {
            logger.warn({ err: error.message, userId: normalized.id }, '知识库质量报告的图谱摘要读取失败，已省略图谱指标');
        }
    }
    const duplicates = await listDuplicateKnowledgeDocuments(normalized.id);
    const signals = buildKnowledgeQualitySignals({ overview, feedback, graph, duplicates });
    const recommendations = [];
    if (Number(overview.total || 0) === 0) recommendations.push('先上传一批高频业务资料，再用召回测试验证真实问题能否命中。');
    if (Number(overview.error || 0) > 0) recommendations.push('存在索引失败文档，建议先使用“重试失败”恢复可用资料。');
    if (Number(overview.disabled || 0) > 0) recommendations.push('存在停用文档，确认是否需要重新启用或移出知识库。');
    if (Number(overview.emptyReady || 0) > 0) recommendations.push('存在已就绪但无分块文档，建议重新上传或重建索引。');
    if (Number(overview.staleReady || 0) > 0) recommendations.push('部分就绪资料超过 180 天未更新，建议确认时效性后重建索引。');
    if (signals.helpfulRate !== null && signals.helpfulRate < 50) recommendations.push('召回反馈的有用率偏低，建议优先检查问题样本、文档命名和分块质量。');
    if (signals.graphEntities === 0 && Number(overview.ready || 0) > 0) recommendations.push('知识图谱尚未形成有效实体，可对关键文档重建图谱以增强关系召回。');
    if (problemDocs.some(doc => Number(doc.unhelpful || 0) > Number(doc.helpful || 0))) {
        recommendations.push('部分文档收到较多负反馈，建议检查内容时效性、命名和切片质量。');
    }
    if (duplicates.groups.length > 0) recommendations.push(`发现 ${duplicates.groups.length} 组内容完全相同的文档，建议保留权威版本并停用重复版本。`);
    if (duplicates.unhashedReady > 0) recommendations.push(`${duplicates.unhashedReady} 个历史文档尚未生成重复检测指纹，可执行批量重建索引补齐。`);
    if (recommendations.length === 0) recommendations.push('知识库质量状态正常，可以通过召回测试持续观察命中效果。');
    return {
        overview: {
            total: Number(overview.total || 0), ready: Number(overview.ready || 0), processing: Number(overview.processing || 0),
            error: Number(overview.error || 0), disabled: Number(overview.disabled || 0), emptyReady: Number(overview.emptyReady || 0),
            readyEnabled: Number(overview.readyEnabled || 0), staleReady: Number(overview.staleReady || 0),
            chunks: Number(overview.chunks || 0), sourceSize: Number(overview.sourceSize || 0)
        },
        signals, feedback, graph, duplicates, problemDocs, recommendations,
        queue: await getKnowledgeIndexQueueStatus(normalized.id, { activeOnly: activeQueueOnly })
    };
}

function getKnowledgeIngestionWorker() {
    if (knowledgeIngestionWorker) return knowledgeIngestionWorker;
    knowledgeIngestionWorker = createKnowledgeIngestionWorker({
        queue: knowledgeIngestionQueue,
        getConcurrency: getMaxConcurrentIndexes,
        logger,
        processJob: async (job, { signal, onIndexProgress }) => {
            const result = await processKnowledgeDocument({
                docId: job.docId, userId: job.userId, force: job.payload?.force === true, signal, onIndexProgress,
                recoverEmbeddings: job.payload?.recoverEmbeddings === true,
                resumeCoverage: job.payload?.resumeCoverage === true, refreshOcrLocations: job.payload?.refreshOcrLocations === true,
                lease: { jobId: job.id, workerId: job.locked_by, attempts: job.attempts, reindexRunId: job.reindexRunId }
            });
            return { ...result, stage: result?.stage || (result?.indexStatus === 'lexical_ready' ? 'lexical_indexed' : 'published') };
        }
    });
    return knowledgeIngestionWorker;
}

async function startKnowledgeIngestionWorker() {
    if (knowledgeIngestionShuttingDown) return { started: false, running: 0 };
    return await getKnowledgeIngestionWorker().start();
}

async function stopKnowledgeIngestionWorker() {
    if (knowledgeIngestionWorker) await knowledgeIngestionWorker.stop();
}

async function shutdownKnowledgeIngestionWorker() {
    knowledgeIngestionShuttingDown = true;
    if (knowledgeIngestionWorker) await knowledgeIngestionWorker.shutdown();
}

async function scheduleKnowledgeDocumentIndexing({ docId, userId, user = null, priority = 0, force = false, resumeCoverage = false, refreshOcrLocations = false, recoverEmbeddings = false }) {
    const normalizedDocId = normalizeKnowledgeDocId(docId);
    if (!normalizedDocId) return { started: false, reason: 'invalid_doc_id' };
    const result = await knowledgeIngestionQueue.enqueue({
        docId: normalizedDocId, userId, priority, force: force === true,
        payload: {
            // 不持久化完整用户对象；任务执行时按 user_id 读取当前 Embedding 配置。
            requestedBy: normalizeKnowledgeUser(user || userId).id || Number(userId) || null,
            ...(recoverEmbeddings ? { recoverEmbeddings: true } : {}),
            force: force === true, resumeCoverage: resumeCoverage === true, refreshOcrLocations: refreshOcrLocations === true
        }
    });
    if (result.started) {
        await startKnowledgeIngestionWorker();
        await getKnowledgeIngestionWorker().kick();
    }
    return result;
}

async function syncKnowledgeDocumentIndexConcurrency() {
    await getKnowledgeIngestionWorker().kick();
    return await getKnowledgeIndexQueueStatus();
}

async function getKnowledgeIndexQueueStatus(userId = null, options = {}) {
    const status = await knowledgeIngestionQueue.getStatus(userId, options);
    return {
        ...status,
        maxConcurrent: getMaxConcurrentIndexes(),
        saturated: status.running >= getMaxConcurrentIndexes(),
        userPending: Number(status.pending || 0),
        userActive: Number(status.running || 0),
        userPendingDocIds: []
    };
}

async function getKnowledgeDocumentSummaryForUser(userId, scope = {}) {
    const normalized = normalizeKnowledgeUser(userId);
    const effectiveScope = scope && typeof scope === 'object'
        ? { ...scope, uploaderId: normalized.isSuperAdmin ? scope.uploaderId : null }
        : {};
    const scopeFilter = buildKnowledgeDocumentScopeFilter(effectiveScope, 'd');
    const summary = await knowledgeRepository.getDocumentStatusSummary(normalized, scopeFilter);
    return {
        ...summary,
        config: await getRagConfigAsync({}, normalized.id),
        queue: await getKnowledgeIndexQueueStatus(normalized.id, { activeOnly: effectiveScope.activeQueueOnly === true })
    };
}

async function scheduleFailedKnowledgeDocumentsForUser({ userId, limit = 20, user = null }) {
    const rows = await query(`
        SELECT id
        FROM knowledge_docs
        WHERE user_id = ?
          AND deleted_at IS NULL
          AND status = 'error'
          AND source_path IS NOT NULL
          AND source_path != ''
          AND COALESCE(error_message, '') NOT LIKE '原始文件不存在%'
        ORDER BY COALESCE(updated_at, processed_at, created_at) DESC
        LIMIT ?
    `, [userId, Math.max(Number.parseInt(limit, 10) || 20, 1)]);

    let scheduled = 0;
    let alreadyProcessing = 0;
    for (const row of rows) {
        const result = await scheduleKnowledgeDocumentIndexing({ docId: row.id, userId, user, force: true });
        if (result.started) scheduled += 1;
        if (result.reason === 'already_processing') alreadyProcessing += 1;
    }

    return {
        total: rows.length,
        scheduled,
        alreadyProcessing
    };
}

async function recoverStaleKnowledgeDocumentIndexes({ limit = 50 } = {}) {
    const leaseRecovery = await knowledgeIngestionQueue.recoverExpiredLeases({ limit });
    await recoverAbandonedKnowledgeStages();
    const rows = await query(`
        SELECT id, user_id, source_path
        FROM knowledge_docs
        WHERE status = 'processing'
          AND deleted_at IS NULL
          AND index_stage_of IS NULL
        ORDER BY COALESCE(updated_at, created_at) ASC
        LIMIT ?
    `, [Math.max(Number.parseInt(limit, 10) || 50, 1)]);
    let scheduled = 0;
    let failed = 0;

    for (const row of rows) {
        if (!row.source_path) {
            await markKnowledgeDocumentError({
                docId: row.id,
                userId: row.user_id,
                error: new Error('索引任务中断，原始文件缺失，请重新上传文档')
            });
            failed += 1;
            continue;
        }
        const result = await scheduleKnowledgeDocumentIndexing({ docId: row.id, userId: row.user_id });
        if (result.started) scheduled += 1;
    }

    if (rows.length > 0) {
        logger.info({ total: rows.length, scheduled, failed }, 'RAG 索引恢复扫描完成');
    }
    return { total: rows.length, scheduled, failed, leaseRecovery };
}

const scheduleLexicalReadyKnowledgeDocuments = createLexicalReadyScheduler({
    query,
    scheduleKnowledgeDocumentIndexing,
    getSystemEmbeddingConfig,
    getEmbeddingProfile
});
const scheduleEmbeddingProfileMismatchedDocuments = createEmbeddingProfileMismatchScheduler({
    query,
    scheduleKnowledgeDocumentIndexing,
    getSystemEmbeddingConfig,
    getEmbeddingProfile
});

function createKnowledgeEmbeddingRecoveryRunner(options = {}) {
    return createEmbeddingRecoveryRunner({
        ...options,
        recover: options.recover || scheduleLexicalReadyKnowledgeDocuments,
        logger: options.logger || logger
    });
}

async function deleteKnowledgeDocumentDetailed({ docId, userId, user = null }) {
    const normalizedDocId = normalizeKnowledgeDocId(docId);
    const actor = normalizeKnowledgeUser(user || userId);
    if (!normalizedDocId || !actor.id) {
        return { deleted: false, docId: normalizedDocId, ownerUserId: null, deletedByUserId: actor.id || null };
    }
    const doc = await getKnowledgeDocumentForUser(normalizedDocId, actor);
    if (!doc) {
        return { deleted: false, docId: normalizedDocId, ownerUserId: null, deletedByUserId: actor.id };
    }
    const ownerUserId = Number(doc.user_id);
    if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0) {
        return { deleted: false, docId: normalizedDocId, ownerUserId: null, deletedByUserId: actor.id };
    }
    if (!actor.isSuperAdmin && ownerUserId !== actor.id) {
        return { deleted: false, docId: normalizedDocId, ownerUserId, deletedByUserId: actor.id };
    }

    const now = getBeijingTimestamp();
    const changed = await transaction(async trx => {
        await limitKnowledgeLockWait(trx);
        const result = await trx.execute(`
            UPDATE knowledge_docs
            SET deleted_at = ?, deleted_by_user = ?, is_enabled = 0, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL
        `, [now, actor.id, now, normalizedDocId, ownerUserId]);
        if (Number(result || 0) <= 0) return false;
        // 在同一事务中同步吊销排队与运行中的入库任务租约，避免删除后正在运行的 worker 回写状态或分块。
        await knowledgeIngestionQueue.cancelQueuedForDocument(normalizedDocId, ownerUserId, {
            execute: trx.execute.bind(trx)
        });
        await knowledgeRepository.softDeleteProductDocumentForLegacy(trx, {
            legacyDocId: normalizedDocId, userId: ownerUserId, productDocumentId: doc.product_document_id, now
        });
        await enqueueKnowledgeSourceLifecycleEvent({
            userId: ownerUserId, legacyDocId: normalizedDocId, documentId: doc.product_document_id, eventType: 'source_deleted'
        }, { trx });
        return true;
    });
    if (changed) {
        clearRagCacheForUser(ownerUserId);
        if (actor.id !== ownerUserId) clearRagCacheForUser(actor.id);
        invalidateKnowledgeCatalog(doc.collection_id);
    }
    return {
        deleted: changed,
        docId: normalizedDocId,
        ownerUserId,
        deletedByUserId: actor.id
    };
}

async function deleteKnowledgeDocument({ docId, userId, user = null }) {
    const result = await deleteKnowledgeDocumentDetailed({ docId, userId, user });
    return result.deleted;
}

module.exports = {
    createKnowledgeCollection, getKnowledgeCollectionShareOptions, updateKnowledgeCollectionSharing, createKnowledgeTag,
    createKnowledgeDocumentFromUpload, deleteKnowledgeDocument, deleteKnowledgeDocumentDetailed, getKnowledgeCollectionForUser,
    getKnowledgeDocumentAuditList, getKnowledgeDocumentForUser, getKnowledgeDocumentDetail, getKnowledgeDocumentTags,
    getKnowledgeSourcePath, getKnowledgeDocumentSummaryForUser, getKnowledgeIndexQueueStatus, getKnowledgeQualityReport,
    getRagFeedbackSummary, listDuplicateKnowledgeDocuments, buildKnowledgeStatusCondition, normalizeKnowledgeStatusFilter,
    listKnowledgeCollections, listKnowledgeDocumentSelection, listKnowledgeDocumentUploaders, listKnowledgeTags,
    markKnowledgeDocumentError, markKnowledgeDocumentProcessing, markKnowledgeDocumentReady, processKnowledgeDocument,
    readKnowledgeDocumentFromPath, recoverStaleKnowledgeDocumentIndexes, scheduleEmbeddingProfileMismatchedDocuments,
    scheduleLexicalReadyKnowledgeDocuments, createKnowledgeEmbeddingRecoveryRunner, batchDeleteKnowledgeDocuments,
    batchReindexKnowledgeDocuments, recordRagFeedback, scheduleFailedKnowledgeDocumentsForUser, setKnowledgeDocumentCollection,
    setKnowledgeDocumentTags, setKnowledgeDocumentEnabled, scheduleKnowledgeDocumentIndexing, startKnowledgeIngestionWorker,
    stopKnowledgeIngestionWorker, shutdownKnowledgeIngestionWorker, syncKnowledgeDocumentIndexConcurrency
};
