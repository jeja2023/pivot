'use strict';

// 人工文章没有原始上传文件，不能复用文件解析 Worker。这里直接对它已经存在
// 的检索块补齐向量；失败时仍保留 lexical_ready，不让审核发布被外部模型阻塞。
const { query, execute } = require('../db/client');
const { getSystemEmbeddingConfig, getEmbeddingProfile } = require('./rag-config');
const { generateEmbeddingsAdaptive } = require('./rag-index/embedding-client');
const { ensureKnowledgeVectorIndex } = require('./knowledge-vector-index');
const { buildRagSearchContent } = require('./rag-tokenizer');
const { clearRagCacheForUser } = require('./rag-cache');
const {
    computeNextRetryAt,
    createEmbeddingProfileScan,
    isEmbeddingRecoveryPaused,
    noteEmbeddingRecoveryResult
} = require('./knowledge-embedding-recovery');
const { logger: defaultLogger } = require('../logger');

const MANUAL_RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
const MANUAL_RECOVERY_MAX_BACKOFF_MS = 60 * 60 * 1000;

function normalizeId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function hydrateManualKnowledgeArticleEmbeddings({ legacyDocId, userId, user = null, logger = defaultLogger } = {}) {
    const docId = normalizeId(legacyDocId);
    const ownerId = normalizeId(userId);
    if (!docId || !ownerId) return { indexed: 0, missing: 0, status: 'skipped', reason: 'invalid_document' };
    const chunks = await query(`
        SELECT id, content, heading_path
        FROM knowledge_chunks WHERE doc_id = ? ORDER BY chunk_index ASC, id ASC
    `, [docId]);
    if (!chunks.length) return { indexed: 0, missing: 0, status: 'skipped', reason: 'no_chunks' };
    const config = getSystemEmbeddingConfig();
    const endpoint = String(config?.http?.url || '').trim();
    if (!endpoint) {
        await execute(`
            UPDATE knowledge_docs
            SET status = CASE WHEN status = 'ready' THEN status ELSE 'lexical_ready' END,
                updated_at = now() AT TIME ZONE 'Asia/Shanghai'
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL
              AND COALESCE(lifecycle_status, 'published') = 'published'
        `, [docId, ownerId]);
        return { indexed: 0, missing: chunks.length, status: 'lexical_ready', reason: 'embedding_unconfigured' };
    }
    const profile = getEmbeddingProfile(config);
    const profileKey = `${endpoint}|${profile}`;
    if (isEmbeddingRecoveryPaused(profileKey)) {
        return { indexed: 0, missing: chunks.length, status: 'deferred', reason: 'embedding_recovery_paused' };
    }
    let vectors = [];
    try {
        vectors = await generateEmbeddingsAdaptive(chunks.map(chunk => `${chunk.heading_path || ''}\n${chunk.content || ''}`.trim()), config.mode, config.http, null, {
            user,
            usageUserId: ownerId,
            allowPartial: true,
            source: 'knowledge_manual_article_embedding'
        });
        noteEmbeddingRecoveryResult(profileKey, true);
    } catch (error) {
        noteEmbeddingRecoveryResult(profileKey, false);
        // 切换模型失败时保留既有 ready 状态并给出准确说明，避免误报“当前仅关键词检索”。
        const errText = String(error.message || error).slice(0, 800);
        await execute(`
            UPDATE knowledge_docs
            SET status = CASE WHEN status = 'ready' THEN status ELSE 'lexical_ready' END,
                error_message = CASE WHEN status = 'ready' THEN ? ELSE ? END,
                updated_at = now() AT TIME ZONE 'Asia/Shanghai'
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL
              AND COALESCE(lifecycle_status, 'published') = 'published'
        `, [`向量模型切换补齐失败，继续使用既有向量检索：${errText}`, `Embedding 补齐失败，当前仅关键词检索：${errText}`, docId, ownerId]);
        return { indexed: 0, missing: chunks.length, status: 'lexical_ready', reason: 'embedding_failed' };
    }
    let indexed = 0;
    let missing = 0;
    const dimensions = new Set();
    for (let index = 0; index < chunks.length; index += 1) {
        const vector = Array.isArray(vectors[index]) && vectors[index].length ? vectors[index] : null;
        if (!vector) {
            missing += 1;
            continue;
        }
        await execute(`
            UPDATE knowledge_chunks
            SET embedding = ?, embedding_profile = ?, embedding_dimensions = ?,
                search_content = COALESCE(NULLIF(search_content, ''), ?)
            WHERE id = ? AND doc_id = ?
        `, [JSON.stringify(vector), profile, vector.length, buildRagSearchContent(`${chunks[index].heading_path || ''}\n${chunks[index].content || ''}`), chunks[index].id, docId]);
        indexed += 1;
        dimensions.add(vector.length);
    }
    const status = missing > 0 ? 'lexical_ready' : 'ready';
    await execute(`
        UPDATE knowledge_docs SET status = ?, error_message = CASE WHEN ? = 'ready' THEN '' ELSE error_message END,
            updated_at = now() AT TIME ZONE 'Asia/Shanghai'
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, [status, status, docId, ownerId]);
    await execute(`
        UPDATE knowledge_document_versions version
        SET embedding_profile = ?, updated_at = now() AT TIME ZONE 'Asia/Shanghai'
        FROM knowledge_documents product
        WHERE product.id = version.document_id AND product.legacy_doc_id = ?
          AND product.owner_user_id = ? AND version.id = product.current_version_id
    `, [profile, docId, ownerId]);
    for (const dimension of dimensions) {
        await ensureKnowledgeVectorIndex(dimension, profile).catch(error => {
            logger.warn({ err: error.message, dimension, profile }, '人工文章 HNSW 索引检查失败');
        });
    }
    require('./rag-index/index').clearChunkEmbeddingCache?.();
    clearRagCacheForUser(ownerId);
    return { indexed, missing, status, embeddingProfile: profile };
}

const manualScan = createEmbeddingProfileScan({ query, manual: true });
let manualRecovery = null;

// 启动补齐可能仍在等待模型响应，定时巡检复用这一轮，避免同一篇文章重复写入。
function recoverManualKnowledgeArticleEmbeddings(options) {
    manualRecovery ||= recoverManualPage(options).finally(() => { manualRecovery = null; });
    return manualRecovery;
}

async function recoverManualPage({ limit = 50, logger = defaultLogger, nowFn = () => Date.now(), cooldownMs = MANUAL_RECOVERY_COOLDOWN_MS, maxBackoffMs = MANUAL_RECOVERY_MAX_BACKOFF_MS } = {}) {
    await require('./knowledge-article-index').upgradePublishedArticleIndexes();
    const config = getSystemEmbeddingConfig();
    const endpoint = String(config?.http?.url || '').trim();
    if (!endpoint) {
        return { scanned: 0, ready: 0, lexicalReady: 0, failed: 0, skippedBackoff: 0 };
    }
    const expectedProfile = getEmbeddingProfile(config);
    const profileKey = `${endpoint}|${expectedProfile}`;
    const now = nowFn();
    if (isEmbeddingRecoveryPaused(profileKey, now)) {
        return { scanned: 0, ready: 0, lexicalReady: 0, failed: 0, skippedBackoff: 0, paused: true };
    }
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 500));
    const rows = await manualScan.readProfilePage({ profileKey, expected: expectedProfile, limit: safeLimit, now });
    let ready = 0;
    let lexicalReady = 0;
    let failed = 0;
    let skippedBackoff = 0;
    for (const row of rows) {
        if (!row.needs_embedding) continue;
        if (isEmbeddingRecoveryPaused(profileKey, nowFn())) break;
        const docId = Number(row.id);
        const state = manualScan.backoff.get(docId);
        if (state && now < state.nextRetryAt) {
            skippedBackoff += 1;
            continue;
        }
        try {
            const result = await hydrateManualKnowledgeArticleEmbeddings({ legacyDocId: row.id, userId: row.user_id, logger });
            if (result.status === 'deferred') break;
            if (result.status === 'skipped') continue;
            if (result.status === 'ready') {
                manualScan.backoff.delete(docId);
                ready += 1;
            } else {
                const attempts = (state?.attempts || 0) + 1;
                manualScan.backoff.set(docId, {
                    attempts,
                    nextRetryAt: computeNextRetryAt(now, attempts, cooldownMs, maxBackoffMs)
                });
                lexicalReady += 1;
            }
        } catch (error) {
            const attempts = (state?.attempts || 0) + 1;
            manualScan.backoff.set(docId, {
                attempts,
                nextRetryAt: computeNextRetryAt(now, attempts, cooldownMs, maxBackoffMs)
            });
            failed += 1;
            logger.warn({ err: error.message, docId: row.id }, '人工文章向量补齐巡检失败');
        }
    }
    return { scanned: rows.length, ready, lexicalReady, failed, skippedBackoff };
}

module.exports = { hydrateManualKnowledgeArticleEmbeddings, recoverManualKnowledgeArticleEmbeddings };
