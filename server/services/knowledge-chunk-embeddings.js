'use strict';

const { listMissingChunkEmbeddings, saveChunkEmbeddings } = require('../repositories/knowledge-chunk-embeddings');
const { getEmbeddingProfile } = require('./rag-config');
const { isEmbeddingRecoveryPaused, noteEmbeddingRecoveryResult } = require('./knowledge-embedding-recovery');
const { generateEmbeddingsAdaptive, getRagIndexEmbeddingTimeoutMs, getEmbeddingBatchConfig } = require('./rag-index/embedding-client');
const { clearChunkEmbeddingCache, buildEnrichedChunkText, DEFAULT_CHUNK_DB_WRITE_BATCH_SIZE } = require('./rag-index');
const { ensureKnowledgeVectorIndex } = require('./knowledge-vector-index');
const { clearRagCacheForUser } = require('./rag-cache');
const { logger } = require('../logger');

async function recoverKnowledgeChunkEmbeddings({ doc, userId, lease, signal, config }, {
    generate = generateEmbeddingsAdaptive, ensureIndex = ensureKnowledgeVectorIndex
} = {}) {
    const profile = getEmbeddingProfile(config);
    const endpoint = String(config?.http?.url || '').trim();
    const profileKey = `${endpoint}|${profile}`;
    const context = { doc, userId, lease, signal, profile };
    const deferred = { docId: doc.id, stage: 'embedding_deferred', indexStatus: doc.status, degraded: true };
    if (!endpoint || isEmbeddingRecoveryPaused(profileKey)) return deferred;
    const pageSize = getEmbeddingBatchConfig().maxInputs;
    const dimensions = new Set();
    let afterId = 0;
    let indexed = 0;
    try {
        while (true) {
            signal?.throwIfAborted();
            const chunks = await listMissingChunkEmbeddings(context, afterId, pageSize);
            if (!chunks.length) break;
            const inputs = chunks.map(chunk => buildEnrichedChunkText(chunk.content, chunk.heading_path));
            let vectors;
            try {
                vectors = await generate(inputs, config.mode, config.http, null, {
                    signal, usageUserId: userId, allowPartial: true, source: 'rag_ingest_embedding',
                    timeoutMs: getRagIndexEmbeddingTimeoutMs()
                });
                noteEmbeddingRecoveryResult(profileKey, true);
            } catch (error) {
                signal?.throwIfAborted();
                noteEmbeddingRecoveryResult(profileKey, false);
                logger.warn({ docId: doc.id, code: error.code, status: error.status }, '知识库向量补齐失败，保留原索引并等待下次巡检');
                return { ...deferred, indexed };
            }
            const updates = [];
            for (const [i, chunk] of chunks.entries()) {
                const vector = vectors[i];
                if (!Array.isArray(vector) || !vector.length) continue;
                updates.push({ id: chunk.id, embedding: JSON.stringify(vector), dimensions: vector.length });
                dimensions.add(vector.length);
            }
            for (let start = 0; start < updates.length; start += DEFAULT_CHUNK_DB_WRITE_BATCH_SIZE) {
                const batch = updates.slice(start, start + DEFAULT_CHUNK_DB_WRITE_BATCH_SIZE);
                const result = await saveChunkEmbeddings(context, batch, false);
                if (result.skipped) return { ...deferred, skipped: true };
                indexed += batch.length;
            }
            if (chunks.length < pageSize) break;
            afterId = chunks.at(-1).id;
        }
        const result = await saveChunkEmbeddings(context, [], true);
        if (result.skipped) return { ...deferred, skipped: true };
        for (const dimension of dimensions) {
            signal?.throwIfAborted();
            await ensureIndex(dimension, profile).catch(error => {
                logger.warn({ code: error.code, dimension }, '补齐向量后的索引检查失败，保留精确检索');
            });
        }
        return { ...result, docId: doc.id, indexed };
    } finally {
        if (indexed) {
            clearChunkEmbeddingCache();
            clearRagCacheForUser(userId);
        }
    }
}

module.exports = { recoverKnowledgeChunkEmbeddings };
