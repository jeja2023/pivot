'use strict';

const { insertProjectionRows } = require('../repositories/knowledge-index-projection-rows');

// 知识内容产品层：在不破坏既有 knowledge_docs / knowledge_chunks 的前提下，
// 为上传型 RAG 建立稳定文档、版本、块与引用投影。旧表继续服务现有聊天和
// 管理接口，新表为审核、来源、精确引用和后续局域网连接器提供统一模型。
const crypto = require('crypto');
const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { isSuperAdmin } = require('../permissions');
const { insertArticleIndex } = require('./knowledge-article-index');
const { decodeKnowledgeCursor, encodeKnowledgeCursor } = require('./knowledge-list-cursor');
const { hydrateManualKnowledgeArticleEmbeddings } = require('./knowledge-manual-embeddings');
const { enqueueKnowledgeSourceLifecycleEvent } = require('./knowledge-source-lifecycle');

const DOCUMENT_STATUSES = new Set(['draft', 'review', 'published', 'expired', 'archived']);
const PERMISSIONS = new Set(['owner', 'manager', 'editor', 'commenter', 'viewer']);
const VERIFIED_STATUSES = new Set(['verified', 'unverified', 'expired']);
const FRESHNESS_POLICIES = new Set(['manual', '30d', '90d', '180d', '365d']);
const COMMENT_KINDS = new Set(['comment', 'correction']);
const COMMENT_STATUSES = new Set(['open', 'resolved']);

function normalizeId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function normalizeText(value, max = 500) {
    return String(value || '').trim().replace(/\s+/g, ' ').slice(0, max);
}

function normalizeStatus(value, allowed, fallback) {
    const status = String(value || '').trim().toLowerCase();
    return allowed.has(status) ? status : fallback;
}

function normalizeJson(value, fallback = {}) {
    if (value && typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(String(value || ''));
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (_) {
        return fallback;
    }
}

function normalizeDate(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : getBeijingTimestamp(date);
}

function dueAtForPolicy(policy, now = new Date()) {
    const normalized = FRESHNESS_POLICIES.has(policy) ? policy : 'manual';
    const days = Number.parseInt(normalized, 10);
    if (!Number.isFinite(days) || days <= 0) return null;
    return getBeijingTimestamp(new Date(now.getTime() + days * 24 * 60 * 60 * 1000));
}

function nextVerifiedReviewDueAt(policy, previousDueAt, now) {
    const scheduled = dueAtForPolicy(policy, now);
    if (scheduled) return scheduled;
    return previousDueAt && new Date(previousDueAt).getTime() > now.getTime() ? previousDueAt : null;
}

function diffText(previous = '', next = '') {
    const before = String(previous || '').split(/\r?\n/);
    const after = String(next || '').split(/\r?\n/);
    const max = Math.max(before.length, after.length);
    const changes = [];
    for (let index = 0; index < max; index += 1) {
        if (before[index] === after[index]) continue;
        if (before[index] !== undefined) changes.push({ type: 'removed', line: index + 1, text: before[index] });
        if (after[index] !== undefined) changes.push({ type: 'added', line: index + 1, text: after[index] });
        if (changes.length >= 400) break;
    }
    return { changed: changes.length, truncated: changes.length >= 400, changes };
}

async function getOrCreateManualSource(userId, collectionId = null) {
    const safeUserId = normalizeId(userId);
    const safeCollectionId = normalizeId(collectionId);
    const existing = await queryOne(`
        SELECT * FROM knowledge_sources
        WHERE user_id = ? AND kind = 'manual' AND deleted_at IS NULL
          AND collection_id IS NOT DISTINCT FROM ?
        ORDER BY id ASC LIMIT 1
    `, [safeUserId, safeCollectionId]);
    if (existing) return existing;
    const timestamp = getBeijingTimestamp();
    return await queryOne(`
        INSERT INTO knowledge_sources (user_id, collection_id, name, kind, config_json, sync_mode, status, created_at, updated_at)
        VALUES (?, ?, '人工知识文章', 'manual', '{}', 'manual', 'active', ?, ?) RETURNING *
    `, [safeUserId, safeCollectionId, timestamp, timestamp]);
}

async function createKnowledgeArticle({ user, title, content, collectionId = null, summary = '' }) {
    const ownerUserId = normalizeId(user?.id);
    const safeTitle = normalizeText(title, 255);
    const safeContent = String(content || '').replace(/\r\n?/g, '\n').trim().slice(0, 2_000_000);
    if (!ownerUserId || !safeTitle || !safeContent) return null;
    const safeCollectionId = normalizeId(collectionId);
    if (safeCollectionId && !await require('../repositories/knowledge').getCollectionForUser(safeCollectionId, user)) {
        throw Object.assign(new Error('专题库不存在或无权使用。'), { status: 403 });
    }
    const source = await getOrCreateManualSource(ownerUserId, safeCollectionId);
    const timestamp = getBeijingTimestamp();
    return await transaction(async trx => {
        const document = await trx.queryOne(`
            INSERT INTO knowledge_documents (
                source_id, collection_id, owner_user_id, title, canonical_uri, mime_type,
                visibility_status, lifecycle_status, content_owner_user_id, verified_status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, '', 'text/markdown', 'personal', 'draft', ?, 'unverified', ?, ?) RETURNING *
        `, [source.id, safeCollectionId, ownerUserId, safeTitle, ownerUserId, timestamp, timestamp]);
        const version = await insertManualVersion(trx, document.id, 1, safeTitle, safeContent, summary, timestamp);
        await trx.execute(`INSERT INTO knowledge_permissions
            (resource_type, resource_id, principal_type, principal_id, permission, inherited, created_by, created_at, updated_at)
            VALUES ('document', ?, 'user', ?, 'owner', 0, ?, ?, ?)`, [document.id, String(ownerUserId), ownerUserId, timestamp, timestamp]);
        const index = await insertArticleIndex(trx, { document, version, title: safeTitle, content: safeContent, timestamp });
        await trx.execute('UPDATE knowledge_documents SET current_version_id = ?, legacy_doc_id = ? WHERE id = ?', [version.id, index.legacyId, document.id]);
        return { document: { ...document, legacy_doc_id: index.legacyId }, version: { ...version, legacy_doc_id: index.legacyId },
            block: index.block, chunk: index.chunk, citationKey: index.citationKey };
    });
}
async function getVersionForUser(versionId, user) {
    const id = normalizeId(versionId);
    if (!id) return null;
    const row = await queryOne(`
        SELECT version_id, document_id FROM (
            SELECT kv.id AS version_id, kv.document_id FROM knowledge_document_versions kv WHERE kv.id = ?
        ) version_ref
    `, [id]);
    if (!row) return null;
    const document = await getProductDocumentForUser(row.document_id, user);
    if (!document) return null;
    const version = await queryOne('SELECT * FROM knowledge_document_versions WHERE id = ?', [id]);
    return { document, version };
}
function canEditDocument(document, user) {
    return Boolean(document && user && (isSuperAdmin(user)
        || Number(document.owner_user_id) === Number(user.id)
        || Number(document.content_owner_user_id) === Number(user.id)));
}

async function submitDocumentVersionForReview({ versionId, actor, reviewerUserId, note = '' }) {
    const detail = await getVersionForUser(versionId, actor);
    const reviewer = normalizeId(reviewerUserId);
    if (!detail || !reviewer || !canEditDocument(detail.document, actor) || detail.version.status !== 'draft') return null;
    if (reviewer !== Number(detail.document.owner_user_id)) {
        const reviewerUser = await queryOne('SELECT id, username, role FROM users WHERE id = ? AND deleted_at IS NULL', [reviewer]);
        if (!isSuperAdmin(reviewerUser)) return null;
    }
    const timestamp = getBeijingTimestamp();
    return transaction(async trx => {
        const changed = await trx.execute(`
            UPDATE knowledge_document_versions SET status = 'review', submitted_at = ?, updated_at = ? WHERE id = ? AND status = 'draft'
        `, [timestamp, timestamp, detail.version.id]);
        if (!changed) return null;
        await trx.execute(`
            INSERT INTO knowledge_reviews (version_id, reviewer_user_id, status, note, created_at, updated_at)
            VALUES (?, ?, 'pending', ?, ?, ?)
        `, [detail.version.id, reviewer, normalizeText(note, 2000), timestamp, timestamp]);
        return { versionId: Number(detail.version.id), status: 'review', reviewerUserId: reviewer };
    });
}

async function reviewDocumentVersion({ versionId, actor, approved, note = '' }) {
    const safeVersionId = normalizeId(versionId);
    if (!safeVersionId || !actor?.id) return null;
    // 严格所有者隔离下，审核动作也只能由所有者或系统管理员执行。
    const version = await queryOne('SELECT * FROM knowledge_document_versions WHERE id = ?', [safeVersionId]);
    if (!version || version.status !== 'review') return null;
    const review = await queryOne(`
        SELECT * FROM knowledge_reviews
        WHERE version_id = ? AND reviewer_user_id = ? AND status = 'pending'
        ORDER BY id DESC LIMIT 1
    `, [version.id, actor.id]);
    if (!review && !isSuperAdmin(actor)) return null;
    const document = await queryOne('SELECT * FROM knowledge_documents WHERE id = ? AND deleted_at IS NULL', [version.document_id]);
    if (!document || (!isSuperAdmin(actor) && Number(document.owner_user_id) !== Number(actor.id))) return null;
    const timestamp = getBeijingTimestamp();
    return transaction(async trx => {
        const changed = await trx.execute(`UPDATE knowledge_document_versions SET status = 'draft', reviewed_at = ?, reviewed_by = ?, updated_at = ?
            WHERE id = ? AND status = 'review'`, [timestamp, actor.id, timestamp, version.id]);
        if (!changed) return null;
        const verdict = approved === true ? 'approved' : 'rejected';
        await trx.execute(`UPDATE knowledge_reviews SET status = ?, reviewer_user_id = ?, note = ?, updated_at = ?
            WHERE version_id = ? AND status = 'pending'`, [verdict, actor.id, normalizeText(note, 2000), timestamp, version.id]);
        return { documentId: Number(document.id), versionId: Number(version.id), status: 'draft', approved: approved === true };
    });
}

async function publishDocumentVersion({ versionId, actor }) {
    const detail = await getVersionForUser(versionId, actor);
    if (!detail?.version || !canEditDocument(detail.document, actor)) return null;
    const nextLegacyDocId = normalizeId(detail.version.legacy_doc_id);
    if (!nextLegacyDocId) return null;
    const timestamp = getBeijingTimestamp();
    const result = await transaction(async trx => {
        const document = await trx.queryOne('SELECT * FROM knowledge_documents WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [detail.document.id]);
        if (!canEditDocument(document, actor)) return null;
        const version = await trx.queryOne('SELECT * FROM knowledge_document_versions WHERE id = ? AND document_id = ? FOR UPDATE', [detail.version.id, document.id]);
        if (version?.status === 'published' && Number(document.current_version_id) === Number(version.id)) return { changed: false, document, version };
        if (version?.status !== 'draft') return null;
        const latestReview = await trx.queryOne('SELECT status FROM knowledge_reviews WHERE version_id = ? ORDER BY id DESC LIMIT 1', [version.id]);
        if (latestReview?.status !== 'approved') return null;
        const current = await trx.queryOne('SELECT version_no FROM knowledge_document_versions WHERE id = ?', [document.current_version_id]);
        if (Number(current?.version_no || 0) > Number(version.version_no)) {
            throw Object.assign(new Error('已有更新的发布版本。请基于当前版本创建新草稿并重新提交审核。'), { status: 409, code: 'KNOWLEDGE_VERSION_SUPERSEDED' });
        }
        const next = await trx.queryOne('SELECT name FROM knowledge_docs WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [nextLegacyDocId, document.owner_user_id]);
        if (!next) return null;
        const previousLegacyDocId = normalizeId(document.legacy_doc_id);
        if (previousLegacyDocId && previousLegacyDocId !== nextLegacyDocId) {
            await trx.execute(`
                UPDATE knowledge_docs SET is_enabled = 0, lifecycle_status = 'archived', updated_at = ?
                WHERE id = ? AND user_id = ?
            `, [timestamp, previousLegacyDocId, detail.document.owner_user_id]);
            await enqueueKnowledgeSourceLifecycleEvent({
                userId: detail.document.owner_user_id, documentId: null, legacyDocId: previousLegacyDocId,
                eventType: 'source_archived', payload: { supersededByLegacyDocId: nextLegacyDocId, reason: 'version_replaced' }
            }, { trx });
        }
        await trx.execute(`
            UPDATE knowledge_document_versions
            SET status = 'published', published_at = ?, published_by = ?, updated_at = ? WHERE id = ?
        `, [timestamp, actor.id, timestamp, detail.version.id]);
        await trx.execute(`
            UPDATE knowledge_documents
            SET current_version_id = ?, legacy_doc_id = ?, title = ?, lifecycle_status = 'published', updated_at = ? WHERE id = ?
        `, [version.id, nextLegacyDocId, version.title_snapshot || next.name, timestamp, document.id]);
        await trx.execute(`
            UPDATE knowledge_docs
            SET product_document_id = ?, collection_id = ?, status = 'lexical_ready', lifecycle_status = 'published', is_enabled = 1,
                processed_at = ?, updated_at = ? WHERE id = ? AND user_id = ?
        `, [document.id, document.collection_id, timestamp, timestamp, nextLegacyDocId, document.owner_user_id]);
        await enqueueKnowledgeSourceLifecycleEvent({
            userId: detail.document.owner_user_id, documentId: detail.document.id, legacyDocId: nextLegacyDocId,
            eventType: 'manual_version_published', payload: { versionId: detail.version.id, sourceHash: detail.version.source_hash }
        }, { trx });
        return { changed: true, document, version };
    });
    if (!result) return null;
    // 发布事务先把文章安全地切到关键词可检索，再异步补齐向量；模型不可用时
    // 不阻塞审核发布，恢复巡检会继续处理。
    if (result.changed) void hydrateManualKnowledgeArticleEmbeddings({
        legacyDocId: nextLegacyDocId,
        userId: detail.document.owner_user_id,
        user: actor
    }).catch(() => {});
    return { documentId: Number(detail.document.id), versionId: Number(detail.version.id), status: 'published', indexStatus: 'lexical_ready' };
}
function insertManualVersion(trx, documentId, number, title, content, summary, timestamp) {
    return trx.queryOne(`INSERT INTO knowledge_document_versions
        (document_id, version_no, source_hash, source_size, parser_version, chunker_version,
         embedding_profile, status, content_path, change_summary, title_snapshot, article_markdown, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'manual-v1', 'manual-block-v2', '', 'draft', '', ?, ?, ?, ?, ?)
        RETURNING id, document_id, version_no, source_hash, source_size, parser_version, chunker_version, embedding_profile,
            status, content_path, change_summary, title_snapshot, created_at, updated_at`,
    [documentId, number, crypto.createHash('sha256').update(content).digest('hex'), Buffer.byteLength(content),
        normalizeText(summary, 1000), title, content, timestamp, timestamp]);
}

async function createArticleDraftVersion({ documentId, actor, title, content, summary = '' }) {
    const document = await getProductDocumentForUser(documentId, actor);
    const safeTitle = normalizeText(title, 255);
    const safeContent = String(content || '').replace(/\r\n?/g, '\n').trim().slice(0, 2_000_000);
    if (!document || !canEditDocument(document, actor) || !safeTitle || !safeContent) return null;
    const timestamp = getBeijingTimestamp();
    return transaction(async trx => {
        const current = await trx.queryOne('SELECT * FROM knowledge_documents WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [document.id]);
        if (!canEditDocument(current, actor)) return null;
        const max = await trx.queryOne('SELECT COALESCE(MAX(version_no), 0) AS version_no FROM knowledge_document_versions WHERE document_id = ?', [document.id]);
        const version = await insertManualVersion(trx, document.id, Number(max?.version_no || 0) + 1, safeTitle, safeContent, summary, timestamp);
        const index = await insertArticleIndex(trx, { document: current, version, title: safeTitle, content: safeContent, timestamp });
        return { documentId: Number(document.id), version: { ...version, legacy_doc_id: index.legacyId },
            block: index.block, chunk: index.chunk, citationKey: index.citationKey };
    });
}

async function archiveDocument({ documentId, actor }) {
    const document = await getProductDocumentForUser(documentId, actor);
    if (!document || !canEditDocument(document, actor)) return null;
    const timestamp = getBeijingTimestamp();
    return transaction(async trx => {
        const current = await trx.queryOne(`UPDATE knowledge_documents SET lifecycle_status = 'archived', updated_at = ?
            WHERE id = ? AND deleted_at IS NULL RETURNING id, legacy_doc_id, owner_user_id`, [timestamp, document.id]);
        if (!current) return null;
        await trx.execute(`UPDATE knowledge_docs SET is_enabled = 0, lifecycle_status = 'archived', updated_at = ?
            WHERE (id = ? OR product_document_id = ?) AND user_id = ? AND deleted_at IS NULL`,
        [timestamp, current.legacy_doc_id, current.id, current.owner_user_id]);
        await enqueueKnowledgeSourceLifecycleEvent({
            userId: current.owner_user_id, documentId: current.id, legacyDocId: current.legacy_doc_id, eventType: 'source_archived'
        }, { trx });
        return { documentId: Number(current.id), status: 'archived' };
    });
}

async function getOrCreateUploadSource({ userId, collectionId = null }) {
    const safeUserId = normalizeId(userId);
    const safeCollectionId = normalizeId(collectionId);
    if (!safeUserId) throw new Error('知识库来源缺少有效用户');
    const existing = await queryOne(`
        SELECT * FROM knowledge_sources
        WHERE user_id = ? AND kind = 'upload' AND deleted_at IS NULL
          AND collection_id IS NOT DISTINCT FROM ?
        ORDER BY id ASC
        LIMIT 1
    `, [safeUserId, safeCollectionId]);
    if (existing) return existing;
    const timestamp = getBeijingTimestamp();
    return await queryOne(`
        INSERT INTO knowledge_sources (
            user_id, collection_id, name, kind, config_json, sync_mode, status, created_at, updated_at
        ) VALUES (?, ?, '本地上传', 'upload', '{}', 'manual', 'active', ?, ?)
        RETURNING *
    `, [safeUserId, safeCollectionId, timestamp, timestamp]);
}

async function getLegacyDocument(legacyDocId, userId = null) {
    const id = normalizeId(legacyDocId);
    if (!id) return null;
    const ownerClause = normalizeId(userId) ? ' AND user_id = ?' : '';
    const params = normalizeId(userId) ? [id, normalizeId(userId)] : [id];
    return await queryOne(`
        SELECT * FROM knowledge_docs WHERE id = ?${ownerClause} AND deleted_at IS NULL
    `, params);
}
async function getOrCreateProductDocumentForLegacy({ legacyDocId, userId, sourceId = null }) {
    const safeLegacyId = normalizeId(legacyDocId);
    const legacy = await getLegacyDocument(safeLegacyId, userId);
    if (!legacy) return null;
    const existing = await queryOne(`
        SELECT * FROM knowledge_documents WHERE legacy_doc_id = ? AND deleted_at IS NULL
    `, [safeLegacyId]);
    if (existing) return existing;
    if (normalizeId(legacy.product_document_id)) {
        const attached = await queryOne('SELECT * FROM knowledge_documents WHERE id = ? AND deleted_at IS NULL', [legacy.product_document_id]);
        if (attached) return attached;
    }

    const source = normalizeId(sourceId)
        ? await queryOne('SELECT id FROM knowledge_sources WHERE id = ? AND deleted_at IS NULL', [normalizeId(sourceId)])
        : await getOrCreateUploadSource({ userId: legacy.user_id, collectionId: legacy.collection_id });
    const timestamp = getBeijingTimestamp();
    const lifecycle = legacy.status === 'ready' || legacy.status === 'lexical_ready' ? 'published' : 'draft';
    const doc = await queryOne(`
        INSERT INTO knowledge_documents (
            legacy_doc_id, source_id, collection_id, owner_user_id, title, canonical_uri, mime_type,
            visibility_status, lifecycle_status, content_owner_user_id, verified_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '', 'personal', ?, ?, 'unverified', ?, ?)
        RETURNING *
    `, [
        safeLegacyId,
        source?.id || null,
        legacy.collection_id || null,
        legacy.user_id,
        normalizeText(legacy.name, 255) || `知识文档 ${safeLegacyId}`,
        String(legacy.source_path || ''),
        lifecycle,
        legacy.user_id,
        timestamp,
        timestamp
    ]);
    await execute(`
        INSERT INTO knowledge_permissions (
            resource_type, resource_id, principal_type, principal_id, permission, inherited, created_by, created_at, updated_at
        ) VALUES ('document', ?, 'user', ?, 'owner', 0, ?, ?, ?)
        ON CONFLICT(resource_type, resource_id, principal_type, principal_id, permission) DO NOTHING
    `, [doc.id, String(legacy.user_id), legacy.user_id, timestamp, timestamp]);
    await execute(`
        UPDATE knowledge_docs
        SET source_id = ?, product_document_id = ?, lifecycle_status = ?, updated_at = ?
        WHERE id = ? AND user_id = ?
    `, [source?.id || null, doc.id, lifecycle, timestamp, safeLegacyId, legacy.user_id]);
    return doc;
}

async function publishLegacyDocumentProjection({ legacyDocId, userId, indexStatus = 'ready', embeddingProfile = '', enqueueLifecycle = null, trx = null }) {
    const persistLegacyProjection = async trx => {
        const legacy = await trx.queryOne('SELECT * FROM knowledge_docs WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE', [legacyDocId, userId]);
        if (!legacy) return null;
        if (legacy.lifecycle_status === 'archived') throw Object.assign(new Error('资料已归档，请先确认要处理的版本。'), { code: 'KNOWLEDGE_SOURCE_REVISION_SUPERSEDED' });
        let product = await trx.queryOne(`
            SELECT * FROM knowledge_documents WHERE legacy_doc_id = ? AND deleted_at IS NULL FOR UPDATE
        `, [legacy.id]);
        if (!product && normalizeId(legacy.product_document_id)) {
            product = await trx.queryOne(`
                SELECT * FROM knowledge_documents WHERE id = ? AND deleted_at IS NULL FOR UPDATE
            `, [legacy.product_document_id]);
        }
        if (!product) {
            // 事务内补齐历史上传文档。此分支不复用外层 helper，避免在事务外产生竞态。
            let source = await trx.queryOne(`
                SELECT * FROM knowledge_sources
                WHERE user_id = ? AND kind = 'upload' AND deleted_at IS NULL
                  AND collection_id IS NOT DISTINCT FROM ?
                ORDER BY id ASC LIMIT 1
            `, [legacy.user_id, legacy.collection_id || null]);
            const timestamp = getBeijingTimestamp();
            if (!source) {
                source = await trx.queryOne(`
                    INSERT INTO knowledge_sources (user_id, collection_id, name, kind, config_json, sync_mode, status, created_at, updated_at)
                    VALUES (?, ?, '本地上传', 'upload', '{}', 'manual', 'active', ?, ?) RETURNING *
                `, [legacy.user_id, legacy.collection_id || null, timestamp, timestamp]);
            }
            product = await trx.queryOne(`
                INSERT INTO knowledge_documents (
                    legacy_doc_id, source_id, collection_id, owner_user_id, title, canonical_uri,
                    visibility_status, lifecycle_status, content_owner_user_id, verified_status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'personal', 'draft', ?, 'unverified', ?, ?) RETURNING *
            `, [legacy.id, source.id, legacy.collection_id || null, legacy.user_id, normalizeText(legacy.name, 255), String(legacy.source_path || ''), legacy.user_id, timestamp, timestamp]);
            await trx.execute(`
                INSERT INTO knowledge_permissions (resource_type, resource_id, principal_type, principal_id, permission, inherited, created_by, created_at, updated_at)
                VALUES ('document', ?, 'user', ?, 'owner', 0, ?, ?, ?)
                ON CONFLICT(resource_type, resource_id, principal_type, principal_id, permission) DO NOTHING
            `, [product.id, String(legacy.user_id), legacy.user_id, timestamp, timestamp]);
        }
        if (legacy.source_item_revision) {
            const latest = await trx.queryOne(`SELECT id FROM knowledge_docs
                WHERE product_document_id = ? AND source_item_revision <> '' AND deleted_at IS NULL
                ORDER BY id DESC LIMIT 1`, [product.id]);
            if (Number(latest?.id) !== Number(legacy.id)) throw Object.assign(new Error('来源已有更新的同步版本。'), { code: 'KNOWLEDGE_SOURCE_REVISION_SUPERSEDED' });
        }

        let version = product.current_version_id
            ? await trx.queryOne('SELECT * FROM knowledge_document_versions WHERE id = ?', [product.current_version_id])
            : null;
        const chunks = await trx.query(`
            SELECT id, content, heading_path, chunk_index, char_start, char_end
            FROM knowledge_chunks WHERE doc_id = ? ORDER BY chunk_index ASC, id ASC
        `, [legacy.id]);
        const currentCount = version && await trx.queryOne(`
            SELECT COUNT(*) AS count FROM knowledge_citations citation
            JOIN knowledge_chunks chunk ON chunk.id = citation.legacy_chunk_id AND chunk.block_id = citation.block_id
            WHERE citation.version_id = ? AND chunk.doc_id = ?
        `, [version.id, legacy.id]);
        if (version?.status === 'published' && Number(version.legacy_doc_id) === Number(legacy.id)
            && Number(currentCount?.count) === chunks.length && chunks.length > 0) {
            return { documentId: Number(product.id), versionId: Number(version.id), citations: chunks.length, status: indexStatus };
        }
        const timestamp = getBeijingTimestamp();
        const max = await trx.queryOne('SELECT COALESCE(MAX(version_no), 0) AS version_no FROM knowledge_document_versions WHERE document_id = ?', [product.id]);
        version = await trx.queryOne(`
            INSERT INTO knowledge_document_versions (
                document_id, legacy_doc_id, version_no, source_hash, source_size, source_updated_at, parser_version,
                chunker_version, embedding_profile, status, content_path, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'document-text-v1', 'structure-aware-v1', ?, 'draft', ?, ?, ?) RETURNING *
        `, [product.id, legacy.id, Number(max?.version_no || 0) + 1, legacy.source_hash || '', Number(legacy.source_size || 0), legacy.updated_at || null, normalizeText(embeddingProfile, 180), legacy.source_path || '', timestamp, timestamp]);
        const pageSpans = normalizeJson(legacy.extraction_coverage_json, {}).pageSpans || [];
        await insertProjectionRows(trx, { chunks, versionId: version.id, documentId: product.id, legacyDocId: legacy.id,
            title: normalizeText(legacy.name, 255), pageSpans, timestamp });
        const isExpiredProduct = product.lifecycle_status === 'expired';
        const lifecycle = isExpiredProduct ? 'expired' : 'published';
        const effectiveIndexStatus = isExpiredProduct ? indexStatus : indexStatus;
        const previousLegacyDocId = normalizeId(product.legacy_doc_id);
        if (previousLegacyDocId && previousLegacyDocId !== Number(legacy.id)) {
            await trx.execute(`
                UPDATE knowledge_docs
                SET is_enabled = 0, lifecycle_status = 'archived', updated_at = ?
                WHERE id = ? AND user_id = ? AND deleted_at IS NULL
            `, [timestamp, previousLegacyDocId, legacy.user_id]);
            await enqueueKnowledgeSourceLifecycleEvent({
                userId: legacy.user_id, documentId: null, legacyDocId: previousLegacyDocId,
                eventType: 'source_archived', payload: { supersededByLegacyDocId: Number(legacy.id), reason: 'version_replaced' }
            }, { trx });
        }
        await trx.execute(`
            UPDATE knowledge_document_versions
            SET status = 'published', embedding_profile = ?, published_at = COALESCE(published_at, ?),
                published_by = COALESCE(published_by, ?), updated_at = ?
            WHERE id = ?
        `, [normalizeText(embeddingProfile, 180), timestamp, legacy.user_id, timestamp, version.id]);
        await trx.execute(`
            UPDATE knowledge_documents
            SET current_version_id = ?, legacy_doc_id = ?, lifecycle_status = ?, title = ?, updated_at = ?
            WHERE id = ?
        `, [version.id, legacy.id, lifecycle, normalizeText(legacy.name, 255), timestamp, product.id]);
        await trx.execute(`
            UPDATE knowledge_docs
            SET product_document_id = ?, lifecycle_status = ?, is_enabled = CASE WHEN ? = 'expired' THEN 0 ELSE is_enabled END, updated_at = ?
            WHERE id = ? AND user_id = ?
        `, [product.id, lifecycle, lifecycle, timestamp, legacy.id, legacy.user_id]);
        const projection = {
            documentId: Number(product.id),
            versionId: Number(version.id),
            citations: chunks.length,
            status: effectiveIndexStatus
        };
        if (typeof enqueueLifecycle === 'function') await enqueueLifecycle(trx, projection);
        return projection;
    };
    return trx ? persistLegacyProjection(trx) : transaction(persistLegacyProjection, { statementTimeoutMs: 120_000 });
}

async function getProductDocumentForUser(documentId, user) {
    const id = normalizeId(documentId);
    if (!id || !user?.id) return null;
    const row = await queryOne(`
        SELECT kd.*, kc.scope AS collection_scope, kc.allowed_units AS collection_allowed_units,
               kc.allowed_user_ids AS collection_allowed_user_ids
        FROM knowledge_documents kd
        LEFT JOIN knowledge_collections kc ON kc.id = kd.collection_id AND kc.deleted_at IS NULL
        WHERE kd.id = ? AND kd.deleted_at IS NULL
    `, [id]);
    return row && (isSuperAdmin(user) || Number(row.owner_user_id) === Number(user.id)) ? row : null;
}

async function getCitationForUser(citationKey, user) {
    const safeKey = String(citationKey || '').trim().slice(0, 180);
    if (!safeKey) return null;
    const citation = await queryOne(`
        SELECT * FROM knowledge_citations WHERE citation_key = ?
    `, [safeKey]);
    if (!citation) return null;
    const document = await getProductDocumentForUser(citation.document_id, user);
    if (!document) return null;
    return {
        id: Number(citation.id),
        citationKey: citation.citation_key,
        chunkId: normalizeId(citation.legacy_chunk_id),
        document: {
            id: Number(document.id),
            title: document.title,
            versionId: normalizeId(citation.version_id),
            isCurrentVersion: Number(document.current_version_id) === Number(citation.version_id),
            lifecycleStatus: document.lifecycle_status,
            verifiedStatus: document.verified_status
        },
        locator: normalizeJson(citation.locator_json, {}),
        quotedText: citation.quoted_text,
        openUrl: citation.block_id
            ? `/api/knowledge/documents/${document.id}/versions/${citation.version_id}/blocks/${citation.block_id}`
            : null,
        createdAt: citation.created_at
    };
}

async function getKnowledgeBlockForUser({ documentId, versionId, blockId, user }) {
    const document = await getProductDocumentForUser(documentId, user);
    const safeVersionId = normalizeId(versionId);
    const safeBlockId = normalizeId(blockId);
    if (!document || !safeVersionId || !safeBlockId) return null;
    const block = await queryOne(`
        SELECT block.*, version.version_no, version.status AS version_status
        FROM knowledge_blocks block
        JOIN knowledge_document_versions version ON version.id = block.version_id
        WHERE block.id = ? AND block.version_id = ? AND version.document_id = ?
    `, [safeBlockId, safeVersionId, document.id]);
    if (!block) return null;
    return {
        id: Number(block.id),
        documentId: Number(document.id),
        versionId: Number(block.version_id),
        versionNo: Number(block.version_no),
        versionStatus: block.version_status,
        type: block.block_type,
        order: Number(block.block_order || 0),
        headingPath: block.heading_path || '',
        content: block.content || '',
        pageNo: normalizeId(block.page_no),
        sheetName: block.sheet_name || '',
        slideNo: normalizeId(block.slide_no),
        charStart: block.char_start == null ? null : Number(block.char_start),
        charEnd: block.char_end == null ? null : Number(block.char_end),
        locator: normalizeJson(block.source_locator_json, {}),
        sourceUrl: `/api/knowledge/documents/${document.id}/source`
    };
}

async function recordCitationEvent({ citationKey, user, eventType, detail = '' }) {
    const safeKey = String(citationKey || '').trim().slice(0, 180);
    const type = ['open', 'helpful', 'unhelpful', 'incorrect'].includes(String(eventType || '')) ? String(eventType) : '';
    if (!safeKey || !type || !user?.id) return null;
    const citation = await queryOne('SELECT * FROM knowledge_citations WHERE citation_key = ?', [safeKey]);
    if (!citation || !await getProductDocumentForUser(citation.document_id, user)) return null;
    const row = await queryOne(`
        INSERT INTO knowledge_citation_events (citation_id, user_id, event_type, detail, created_at)
        VALUES (?, ?, ?, ?, ?) RETURNING *
    `, [citation.id, user.id, type, String(detail || '').trim().slice(0, 1000), getBeijingTimestamp()]);
    return { id: Number(row.id), citationKey: safeKey, eventType: type, createdAt: row.created_at };
}

async function getKnowledgeCitationSummary(userId = null) {
    const user = normalizeId(userId);
    const rows = await query(`
        SELECT event_type, COUNT(*) AS count
        FROM knowledge_citation_events
        ${user ? 'WHERE user_id = ?' : ''}
        GROUP BY event_type
    `, user ? [user] : []);
    const counts = Object.fromEntries(rows.map(row => [row.event_type, Number(row.count || 0)]));
    const feedbackTotal = Number(counts.helpful || 0) + Number(counts.unhelpful || 0) + Number(counts.incorrect || 0);
    return {
        opens: Number(counts.open || 0),
        helpful: Number(counts.helpful || 0),
        unhelpful: Number(counts.unhelpful || 0),
        incorrect: Number(counts.incorrect || 0),
        feedbackTotal,
        helpfulRate: feedbackTotal ? Number((Number(counts.helpful || 0) / feedbackTotal).toFixed(4)) : null
    };
}

async function getCitationForChunkForUser(chunkId, user) {
    const safeChunkId = normalizeId(chunkId);
    if (!safeChunkId) return null;
    const citation = await queryOne(`
        SELECT citation_key FROM knowledge_citations
        WHERE legacy_chunk_id = ? ORDER BY id DESC LIMIT 1
    `, [safeChunkId]);
    return citation?.citation_key ? await getCitationForUser(citation.citation_key, user) : null;
}

async function listProductDocumentVersions(documentId, user) {
    const document = await getProductDocumentForUser(documentId, user);
    if (!document) return null;
    const rows = await query(`
        SELECT v.id, v.version_no, v.source_hash, v.source_size, v.embedding_profile, v.status, v.change_summary,
               v.submitted_at, v.reviewed_at, v.reviewed_by, v.published_at, v.published_by, v.created_at, v.updated_at,
               lr.status AS latest_review_status
        FROM knowledge_document_versions v
        LEFT JOIN LATERAL (
            SELECT status FROM knowledge_reviews r
            WHERE r.version_id = v.id
            ORDER BY r.id DESC
            LIMIT 1
        ) lr ON TRUE
        WHERE v.document_id = ? ORDER BY v.version_no DESC
    `, [document.id]);
    return { document, versions: rows };
}

async function assertDocumentCanVerify(trx, document) {
    if (!document || ['draft', 'archived'].includes(String(document.lifecycle_status || '').toLowerCase())) {
        throw Object.assign(new Error('草稿或已归档文档需先完成审核发布流程后方可标记为已验证。'), { status: 409 });
    }
    const currentVersion = document.current_version_id
        ? await trx.queryOne('SELECT id, status FROM knowledge_document_versions WHERE id = ? AND document_id = ?', [document.current_version_id, document.id])
        : null;
    if (!currentVersion || currentVersion.status !== 'published') {
        throw Object.assign(new Error('文档尚未具备已发布版本，无法标记为已验证。'), { status: 409 });
    }
    const legacyDocId = normalizeId(document.legacy_doc_id);
    if (!legacyDocId) {
        throw Object.assign(new Error('文档缺少已索引版本，无法标记为已验证。'), { status: 409 });
    }
    const legacy = await trx.queryOne('SELECT id, status FROM knowledge_docs WHERE id = ? AND deleted_at IS NULL', [legacyDocId]);
    if (!legacy || !['ready', 'lexical_ready'].includes(String(legacy.status || ''))) {
        throw Object.assign(new Error('文档索引尚未就绪或处于失败状态，请先完成索引后再验证。'), { status: 409 });
    }
    const coverage = await trx.queryOne(`
        SELECT COUNT(*) AS total, SUM(CASE WHEN embedding IS NULL THEN 1 ELSE 0 END) AS missing
        FROM knowledge_chunks WHERE doc_id = ?
    `, [legacyDocId]);
    if (Number(coverage?.total || 0) <= 0) {
        throw Object.assign(new Error('文档缺少可用检索分段，无法标记为已验证。'), { status: 409 });
    }
    return {
        legacyDocId,
        indexStatus: Number(coverage?.missing || 0) > 0 ? 'lexical_ready' : 'ready'
    };
}

async function updateDocumentGovernance({ documentId, actor, contentOwnerUserId, verifierUserId, verifiedStatus, reviewDueAt, freshnessPolicy }) {
    const document = await getProductDocumentForUser(documentId, actor);
    if (!document || !canEditDocument(document, actor)) return null;
    const contentOwner = contentOwnerUserId === undefined ? normalizeId(document.content_owner_user_id) : normalizeId(contentOwnerUserId);
    const verifier = verifierUserId === undefined ? normalizeId(document.verifier_user_id) : normalizeId(verifierUserId);
    let contentOwnerUnit = String(document.content_owner_unit || '');
    for (const candidate of [contentOwnerUserId === undefined ? null : contentOwner, verifierUserId === undefined ? null : verifier]) {
        if (!candidate) continue;
        const target = await queryOne('SELECT id, username, role, unit FROM users WHERE id = ? AND deleted_at IS NULL', [candidate]);
        if (!target) return null;
        if (candidate === contentOwner && contentOwnerUserId !== undefined) contentOwnerUnit = String(target.unit || '');
        if (candidate !== Number(document.owner_user_id) && !isSuperAdmin(target)) return null;
    }
    await transaction(async trx => {
        const locked = await trx.queryOne('SELECT * FROM knowledge_documents WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [document.id]);
        if (!locked) return;
        const now = new Date();
        const timestamp = getBeijingTimestamp(now);
        const policy = normalizeStatus(freshnessPolicy ?? locked.freshness_policy, FRESHNESS_POLICIES, 'manual');
        const status = normalizeStatus(verifiedStatus ?? locked.verified_status, VERIFIED_STATUSES, 'unverified');
        const verify = verifiedStatus !== undefined && status === 'verified';
        const expire = verifiedStatus !== undefined && status === 'expired';
        if (expire && ['draft', 'archived'].includes(locked.lifecycle_status)) {
            throw Object.assign(new Error('草稿或已归档文档不能直接置为已过期。'), { status: 409 });
        }
        let dueAt = locked.review_due_at;
        if (reviewDueAt !== undefined) dueAt = normalizeDate(reviewDueAt);
        else if (verify) dueAt = nextVerifiedReviewDueAt(policy, freshnessPolicy === undefined ? dueAt : null, now);
        else if (freshnessPolicy !== undefined) dueAt = dueAtForPolicy(policy, now);
        let verifiedReady = null;
        if (verify) {
            verifiedReady = await assertDocumentCanVerify(trx, locked);
        }
        await trx.execute(`
            UPDATE knowledge_documents
            SET content_owner_user_id = ?, content_owner_unit = ?, verifier_user_id = ?,
                verified_status = ?, verified_at = CASE WHEN ? THEN ? ELSE verified_at END,
                lifecycle_status = CASE WHEN ? THEN 'expired' WHEN ? THEN 'published' ELSE lifecycle_status END,
                review_due_at = ?, freshness_policy = ?, updated_at = ?
            WHERE id = ?
        `, [contentOwner, contentOwnerUnit, verifier, status, verify, timestamp, expire, verify, dueAt, policy, timestamp, locked.id]);
        if (verifiedReady && normalizeId(locked.legacy_doc_id)) {
            await trx.execute(`
                UPDATE knowledge_docs
                SET status = ?, is_enabled = 1, lifecycle_status = 'published', updated_at = ?
                WHERE id = ? AND user_id = ?
            `, [verifiedReady.indexStatus, timestamp, verifiedReady.legacyDocId, locked.owner_user_id]);
        }
        if (expire) {
            if (normalizeId(locked.legacy_doc_id)) await trx.execute(`
                UPDATE knowledge_docs SET is_enabled = 0, lifecycle_status = 'expired', updated_at = ? WHERE id = ?
            `, [timestamp, locked.legacy_doc_id]);
            await enqueueKnowledgeSourceLifecycleEvent({
                userId: locked.owner_user_id, documentId: locked.id, legacyDocId: locked.legacy_doc_id, eventType: 'source_expired'
            }, { trx });
        }
        if (verify && verifiedReady) await enqueueKnowledgeSourceLifecycleEvent({
            userId: locked.owner_user_id, documentId: locked.id, legacyDocId: verifiedReady.legacyDocId, eventType: 'source_enabled'
        }, { trx });
    });
    return await getProductDocumentForUser(document.id, actor);
}

async function verifyKnowledgeDocument({ documentId, actor, status = 'verified' }) {
    const id = normalizeId(documentId);
    if (!id || !actor?.id) return null;
    const nextStatus = normalizeStatus(status, VERIFIED_STATUSES, 'verified');
    return await transaction(async trx => {
        const document = await trx.queryOne('SELECT * FROM knowledge_documents WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [id]);
        if (!document || (!isSuperAdmin(actor) && Number(document.owner_user_id) !== Number(actor.id))) return null;
        if (['draft', 'archived'].includes(String(document.lifecycle_status || '').toLowerCase())) {
            throw Object.assign(new Error('草稿或已归档文档不能直接修改验证状态。'), { status: 409 });
        }
        const now = new Date();
        const timestamp = getBeijingTimestamp(now);
        const dueAt = nextStatus === 'verified' ? nextVerifiedReviewDueAt(document.freshness_policy, document.review_due_at, now) : document.review_due_at;
        const legacyDocId = normalizeId(document.legacy_doc_id);
        let indexStatus = 'ready';
        if (nextStatus === 'verified') {
            indexStatus = (await assertDocumentCanVerify(trx, document)).indexStatus;
        } else if (legacyDocId) {
            const coverage = await trx.queryOne(`
                SELECT COUNT(*) AS total, SUM(CASE WHEN embedding IS NULL THEN 1 ELSE 0 END) AS missing
                FROM knowledge_chunks WHERE doc_id = ?
            `, [legacyDocId]);
            if (Number(coverage?.total || 0) > 0 && Number(coverage?.missing || 0) > 0) indexStatus = 'lexical_ready';
        }
        await trx.execute(`
            UPDATE knowledge_documents
            SET verified_status = ?, verified_at = ?, review_due_at = ?,
                lifecycle_status = CASE WHEN ? = 'verified' THEN 'published' WHEN ? = 'expired' THEN 'expired' ELSE lifecycle_status END,
                updated_at = ?
            WHERE id = ?
        `, [nextStatus, timestamp, dueAt, nextStatus, nextStatus, timestamp, document.id]);
        if (legacyDocId && nextStatus === 'verified') {
            await trx.execute(`
                UPDATE knowledge_docs
                SET status = ?, is_enabled = 1, lifecycle_status = 'published', updated_at = ?
                WHERE id = ? AND user_id = ?
            `, [indexStatus, timestamp, legacyDocId, document.owner_user_id]);
        }
        if (legacyDocId && nextStatus !== 'verified') {
            await trx.execute(`
                UPDATE knowledge_docs SET is_enabled = 0, lifecycle_status = CASE WHEN ? = 'expired' THEN 'expired' ELSE lifecycle_status END, updated_at = ?
                WHERE id = ? AND user_id = ?
            `, [nextStatus, timestamp, legacyDocId, document.owner_user_id]);
        }
        await enqueueKnowledgeSourceLifecycleEvent({
            userId: document.owner_user_id, documentId: document.id, legacyDocId,
            eventType: nextStatus === 'verified' ? 'source_enabled' : (nextStatus === 'expired' ? 'source_expired' : 'source_disabled')
        }, { trx });
        return { documentId: Number(document.id), verifiedStatus: nextStatus, indexStatus, verifiedAt: timestamp, reviewDueAt: dueAt };
    });
}

async function refreshKnowledgeFreshness({ limit = 500 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 500, 5000));
    const timestamp = getBeijingTimestamp();
    const rows = await query(`
        SELECT id
        FROM knowledge_documents
        WHERE lifecycle_status = 'published' AND deleted_at IS NULL
          AND review_due_at IS NOT NULL AND review_due_at <= ?
        ORDER BY review_due_at ASC LIMIT ?
    `, [timestamp, safeLimit]);
    let expired = 0;
    for (const row of rows) {
        const changed = await transaction(async trx => {
            const current = await trx.queryOne(`
                UPDATE knowledge_documents
                SET lifecycle_status = 'expired', verified_status = 'expired', updated_at = ?
                WHERE id = ? AND lifecycle_status = 'published'
                  AND deleted_at IS NULL AND review_due_at IS NOT NULL AND review_due_at <= ?
                RETURNING id, legacy_doc_id, owner_user_id
            `, [timestamp, row.id, timestamp]);
            if (!current) return 0;
            if (normalizeId(current.legacy_doc_id)) {
                await trx.execute(`
                    UPDATE knowledge_docs SET is_enabled = 0, lifecycle_status = 'expired', updated_at = ?
                    WHERE id = ?
                `, [timestamp, current.legacy_doc_id]);
            }
            await enqueueKnowledgeSourceLifecycleEvent({
                userId: current.owner_user_id, documentId: current.id, legacyDocId: current.legacy_doc_id, eventType: 'source_expired'
            }, { trx });
            return 1;
        });
        if (Number(changed || 0) > 0) {
            expired += 1;
        }
    }
    return { scanned: rows.length, expired };
}

async function backfillKnowledgeProductProjections({ limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 100, 1000));
    const rows = await query(`
        SELECT d.id, d.user_id, d.status
        FROM knowledge_docs d
        LEFT JOIN knowledge_documents product ON product.id = d.product_document_id AND product.deleted_at IS NULL
        WHERE d.deleted_at IS NULL
          AND d.index_stage_of IS NULL
          AND d.status IN ('ready', 'lexical_ready')
          AND COALESCE(d.lifecycle_status, 'published') <> 'archived'
          AND COALESCE(d.chunk_count, 0) > 0
          AND product.id IS NULL
        ORDER BY d.id ASC
        LIMIT ?
    `, [safeLimit]);
    let projected = 0;
    let failed = 0;
    for (const row of rows) {
        try {
            const result = await publishLegacyDocumentProjection({
                legacyDocId: row.id,
                userId: row.user_id,
                indexStatus: row.status
            });
            if (result) projected += 1;
        } catch (_) {
            failed += 1;
        }
    }
    return { scanned: rows.length, projected, failed };
}

async function getDocumentVersionDiff({ documentId, fromVersionId, toVersionId, user }) {
    const document = await getProductDocumentForUser(documentId, user);
    const fromId = normalizeId(fromVersionId);
    const toId = normalizeId(toVersionId);
    if (!document || !fromId || !toId) return null;
    if (fromId === toId) {
        const single = await queryOne(`
            SELECT id FROM knowledge_document_versions
            WHERE document_id = ? AND id = ?
        `, [document.id, fromId]);
        if (!single) return null;
        return {
            documentId: Number(document.id),
            fromVersionId: fromId,
            toVersionId: toId,
            changed: 0,
            truncated: false,
            changes: []
        };
    }
    const versions = await query(`
        SELECT id, version_no, article_markdown FROM knowledge_document_versions
        WHERE document_id = ? AND id IN (?, ?)
    `, [document.id, fromId, toId]);
    if (versions.length !== 2) return null;
    const blocks = await query(`
        SELECT version_id, content FROM knowledge_blocks
        WHERE version_id IN (?, ?) ORDER BY version_id, block_order, id
    `, [fromId, toId]);
    const legacyContent = new Map();
    for (const block of blocks) {
        const id = Number(block.version_id);
        if (!legacyContent.has(id)) legacyContent.set(id, []);
        legacyContent.get(id).push(block.content || '');
    }
    const contentByVersion = new Map(versions.map(version => [Number(version.id), version.article_markdown ?? (legacyContent.get(Number(version.id)) || []).join('\n')]));
    return {
        documentId: Number(document.id),
        fromVersionId: fromId,
        toVersionId: toId,
        ...diffText(contentByVersion.get(fromId), contentByVersion.get(toId))
    };
}

async function createKnowledgeComment({ documentId, versionId = null, blockId = null, user, kind = 'comment', content }) {
    const document = await getProductDocumentForUser(documentId, user);
    const safeContent = String(content || '').trim().slice(0, 4000);
    const safeKind = normalizeStatus(kind, COMMENT_KINDS, 'comment');
    if (!document || !safeContent) return null;
    const safeVersionId = versionId == null || versionId === '' ? null : normalizeId(versionId);
    const safeBlockId = blockId == null || blockId === '' ? null : normalizeId(blockId);
    if (versionId != null && versionId !== '' && !safeVersionId) return null;
    if (blockId != null && blockId !== '' && !safeBlockId) return null;
    if (safeVersionId) {
        const version = await queryOne('SELECT id FROM knowledge_document_versions WHERE id = ? AND document_id = ?', [safeVersionId, document.id]);
        if (!version) return null;
    }
    if (safeBlockId) {
        const block = await queryOne(`
            SELECT block.id FROM knowledge_blocks block
            JOIN knowledge_document_versions version ON version.id = block.version_id
            WHERE block.id = ? AND version.document_id = ? ${safeVersionId ? 'AND block.version_id = ?' : ''}
        `, safeVersionId ? [safeBlockId, document.id, safeVersionId] : [safeBlockId, document.id]);
        if (!block) return null;
    }
    const timestamp = getBeijingTimestamp();
    const row = await queryOne(`
        INSERT INTO knowledge_comments (
            document_id, version_id, block_id, user_id, kind, status, content, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?) RETURNING *
    `, [document.id, safeVersionId, safeBlockId, user.id, safeKind, safeContent, timestamp, timestamp]);
    return row;
}

async function listKnowledgeComments({ documentId, user, status = '' }) {
    const document = await getProductDocumentForUser(documentId, user);
    if (!document) return null;
    const safeStatus = normalizeStatus(status, COMMENT_STATUSES, '');
    return await query(`
        SELECT kc.*, COALESCE(NULLIF(member.nickname, ''), member.username) AS user_name
        FROM knowledge_comments kc
        JOIN users member ON member.id = kc.user_id
        WHERE kc.document_id = ? ${safeStatus ? 'AND kc.status = ?' : ''}
        ORDER BY kc.created_at DESC, kc.id DESC
    `, safeStatus ? [document.id, safeStatus] : [document.id]);
}

async function resolveKnowledgeComment({ commentId, actor }) {
    const id = normalizeId(commentId);
    const comment = id ? await queryOne('SELECT * FROM knowledge_comments WHERE id = ?', [id]) : null;
    const document = comment ? await getProductDocumentForUser(comment.document_id, actor) : null;
    if (!comment || !document || !canEditDocument(document, actor)) return null;
    const timestamp = getBeijingTimestamp();
    await execute(`
        UPDATE knowledge_comments SET status = 'resolved', resolved_by = ?, resolved_at = ?, updated_at = ?
        WHERE id = ? AND status = 'open'
    `, [actor.id, timestamp, timestamp, id]);
    return { id, status: 'resolved' };
}

async function listProductDocumentsForUser(user, { limit = 100, lifecycleStatus = '', search = '', cursor = '' } = {}) {
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 100, 200));
    const status = normalizeStatus(lifecycleStatus, DOCUMENT_STATUSES, '');
    const after = decodeKnowledgeCursor(cursor);
    const term = normalizeText(search, 120).replace(/[\\%_]/g, '\\$&');
    const rows = await query(`
        SELECT kd.*, kd.updated_at::text AS cursor_updated_at, kc.name AS collection_name,
            kc.scope AS collection_scope, kc.allowed_units AS collection_allowed_units, kc.allowed_user_ids AS collection_allowed_user_ids
        FROM knowledge_documents kd LEFT JOIN knowledge_collections kc ON kc.id = kd.collection_id AND kc.deleted_at IS NULL
        WHERE kd.deleted_at IS NULL
          ${isSuperAdmin(user) ? '' : 'AND kd.owner_user_id = ?'}
          ${status ? 'AND kd.lifecycle_status = ?' : ''}
          ${term ? 'AND kd.title ILIKE ?' : ''}
          ${after ? 'AND (kd.updated_at, kd.id) < (?::timestamptz, ?)' : ''}
        ORDER BY kd.updated_at DESC, kd.id DESC
        LIMIT ?
    `, [
        ...(isSuperAdmin(user) ? [] : [user.id]),
        ...(status ? [status] : []),
        ...(term ? [`%${term}%`] : []), ...(after || []), safeLimit + 1
    ]);
    const visible = rows.slice(0, safeLimit);
    return { data: visible, nextCursor: rows.length > safeLimit ? encodeKnowledgeCursor(visible.at(-1)) : null };
}

async function setProductDocumentPermission({ documentId, actor, principalType, principalId, permission = 'viewer', expiresAt = null }) {
    const document = await getProductDocumentForUser(documentId, actor);
    if (!document || (Number(document.owner_user_id) !== Number(actor?.id) && !isSuperAdmin(actor))) return null;
    const type = ['user', 'unit', 'role', 'group'].includes(String(principalType || '')) ? String(principalType) : '';
    const subject = normalizeText(principalId, 180);
    if (type !== 'user' || subject !== String(document.owner_user_id)) return null;
    const level = normalizeStatus(permission, PERMISSIONS, 'viewer');
    if (!type || !subject) return null;
    let safeExpiresAt = null;
    if (expiresAt !== undefined && expiresAt !== null && String(expiresAt).trim() !== '') {
        safeExpiresAt = normalizeDate(expiresAt);
        if (!safeExpiresAt) {
            throw Object.assign(new Error('权限过期时间格式无效。'), { status: 400 });
        }
    }
    const timestamp = getBeijingTimestamp();
    await execute(`
        INSERT INTO knowledge_permissions (
            resource_type, resource_id, principal_type, principal_id, permission, inherited, expires_at, created_by, created_at, updated_at
        ) VALUES ('document', ?, ?, ?, ?, 0, ?, ?, ?, ?)
        ON CONFLICT(resource_type, resource_id, principal_type, principal_id, permission)
        DO UPDATE SET expires_at = excluded.expires_at, created_by = excluded.created_by, updated_at = excluded.updated_at
    `, [document.id, type, subject, level, safeExpiresAt, actor.id, timestamp, timestamp]);
    return { documentId: Number(document.id), principalType: type, principalId: subject, permission: level, expiresAt: safeExpiresAt };
}

module.exports = {
    archiveDocument,
    backfillKnowledgeProductProjections,
    createKnowledgeArticle,
    createArticleDraftVersion,
    createKnowledgeComment,
    getCitationForChunkForUser,
    getCitationForUser,
    getKnowledgeCitationSummary,
    getKnowledgeBlockForUser,
    getOrCreateProductDocumentForLegacy,
    getProductDocumentForUser,
    getDocumentVersionDiff,
    listProductDocumentVersions,
    listProductDocumentsForUser,
    listKnowledgeComments,
    publishDocumentVersion,
    publishLegacyDocumentProjection,
    reviewDocumentVersion,
    refreshKnowledgeFreshness,
    recordCitationEvent,
    resolveKnowledgeComment,
    setProductDocumentPermission,
    submitDocumentVersionForReview,
    updateDocumentGovernance,
    verifyKnowledgeDocument
};
