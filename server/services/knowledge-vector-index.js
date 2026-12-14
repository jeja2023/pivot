'use strict';

// PostgreSQL pgvector 的 ANN 索引按固定维度建立。embedding 列本身允许历史
// 数据混用维度，因此不能建立一个无条件 HNSW；每个已确认 profile/dimension
// 使用独立 partial index，检索 SQL 同时带 embedding_dimensions 条件。
const { query } = require('../db/client');
const { logger: defaultLogger } = require('../logger');
const crypto = require('crypto');

const MIN_INDEXABLE_DIMENSIONS = 1;
const MAX_HNSW_DIMENSIONS = 2000;
const MIN_ROWS_FOR_HNSW = 100;

function normalizeDimensions(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(parsed) || parsed < MIN_INDEXABLE_DIMENSIONS || parsed > MAX_HNSW_DIMENSIONS) return null;
    return parsed;
}

function indexNameForDimensions(dimensions) {
    const safe = normalizeDimensions(dimensions);
    if (!safe) return '';
    return `idx_knowledge_chunks_embedding_hnsw_${safe}`;
}

function normalizeEmbeddingProfile(value) {
    return String(value || '').trim().slice(0, 180);
}

function indexNameForProfile(dimensions, embeddingProfile = '') {
    const base = indexNameForDimensions(dimensions);
    const profile = normalizeEmbeddingProfile(embeddingProfile);
    if (!base || !profile) return base;
    return `${base}_${crypto.createHash('sha256').update(profile).digest('hex').slice(0, 12)}`;
}

function quoteSqlLiteral(value) {
    return `'${String(value || '').replace(/'/g, "''")}'`;
}

function buildHnswIndexSql(dimensions, embeddingProfile = '', { concurrently = true } = {}) {
    const safe = normalizeDimensions(dimensions);
    if (!safe) throw new Error('向量维度不支持 HNSW 索引');
    const profile = normalizeEmbeddingProfile(embeddingProfile);
    const indexName = indexNameForProfile(safe, profile);
    const profilePredicate = profile ? ` AND embedding_profile = ${quoteSqlLiteral(profile)}` : '';
    return `
        CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS ${indexName}
        ON knowledge_chunks USING hnsw ((embedding::vector(${safe})) vector_cosine_ops)
        WITH (m = 16, ef_construction = 64)
        WHERE embedding IS NOT NULL AND embedding_dimensions = ${safe}${profilePredicate}
    `;
}

const verifiedVectorIndexes = new Set();
const vectorIndexInFlight = new Map();

async function runWithVectorIndexLock(indexName, fn, customExecuteFn = null) {
    if (typeof customExecuteFn === 'function') {
        return await fn({
            execute: sql => customExecuteFn(sql),
            queryExisting: null
        });
    }
    const { getPgPool } = require('../db/pg-connection');
    const client = await getPgPool().connect();
    let locked = false;
    try {
        const lockResult = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [indexName]);
        locked = lockResult?.rows?.[0]?.locked === true;
        if (!locked) return { locked: false };
        await client.query('SET statement_timeout = 300000');
        return {
            locked: true,
            result: await fn({
                execute: sql => client.query(sql),
                queryExisting: async () => {
                    const res = await client.query(`
                        SELECT idx.indisvalid,
                               EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = cls.oid) AS build_in_progress
                        FROM pg_class cls
                        JOIN pg_index idx ON idx.indexrelid = cls.oid
                        WHERE cls.relname = $1 AND cls.relnamespace = ANY (current_schemas(false)::regnamespace[])
                        LIMIT 1
                    `, [indexName]);
                    return res?.rows?.[0] || null;
                }
            })
        };
    } finally {
        await client.query('RESET statement_timeout').catch(() => {});
        if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [indexName]).catch(() => {});
        client.release();
    }
}

async function ensureKnowledgeVectorIndex(dimensions, embeddingProfile = '', {
    queryFn = query,
    executeFn = null,
    minRows = MIN_ROWS_FOR_HNSW,
    logger = defaultLogger
} = {}) {
    const safe = normalizeDimensions(dimensions);
    if (!safe) {
        return { created: false, reason: 'unsupported_dimensions', dimensions: Number(dimensions) || 0 };
    }
    const threshold = Math.max(1, Number.parseInt(minRows, 10) || MIN_ROWS_FOR_HNSW);
    const profile = normalizeEmbeddingProfile(embeddingProfile);
    const indexName = indexNameForProfile(safe, profile);
    const useCache = queryFn === query && !executeFn;
    if (useCache && verifiedVectorIndexes.has(indexName)) {
        return { created: false, indexName, dimensions: safe, embeddingProfile: profile, reason: 'already_valid' };
    }
    if (vectorIndexInFlight.has(indexName)) {
        return await vectorIndexInFlight.get(indexName);
    }
    const work = (async () => {
        const existingRows = await queryFn(`
            SELECT idx.indisvalid,
                   EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = cls.oid) AS build_in_progress
            FROM pg_class cls
            JOIN pg_index idx ON idx.indexrelid = cls.oid
            WHERE cls.relname = ? AND cls.relnamespace = ANY (current_schemas(false)::regnamespace[])
            LIMIT 1
        `, [indexName]).catch(() => []);
        const existing = existingRows?.[0];
        if (existing?.indisvalid === true) {
            if (useCache) verifiedVectorIndexes.add(indexName);
            return { created: false, indexName, dimensions: safe, embeddingProfile: profile, reason: 'already_valid' };
        }
        if (existing?.build_in_progress === true) {
            return { created: false, indexName, dimensions: safe, embeddingProfile: profile, reason: 'build_in_progress' };
        }
        const countRow = await queryFn(`
            SELECT COUNT(*) AS count
            FROM (SELECT 1 FROM knowledge_chunks
                WHERE embedding IS NOT NULL AND embedding_dimensions = ? ${profile ? 'AND embedding_profile = ?' : ''}
                LIMIT ?) eligible
        `, profile ? [safe, profile, threshold] : [safe, threshold]);
        const count = Number(countRow?.[0]?.count || countRow?.count || 0);
        if (count < threshold) {
            return { created: false, reason: 'below_threshold', dimensions: safe, count, threshold };
        }
        try {
            const guarded = await runWithVectorIndexLock(indexName, async ({ execute, queryExisting }) => {
                const current = queryExisting ? await queryExisting().catch(() => existing) : existing;
                if (current?.indisvalid === true) {
                    if (useCache) verifiedVectorIndexes.add(indexName);
                    return { created: false, indexName, dimensions: safe, embeddingProfile: profile, reason: 'already_valid' };
                }
                if (current?.build_in_progress === true) {
                    return { created: false, indexName, dimensions: safe, embeddingProfile: profile, reason: 'build_in_progress' };
                }
                if (current && current.indisvalid === false) {
                    logger.warn({ dimensions: safe, indexName }, '检测到无效的知识库 HNSW 索引，先清理后重建');
                    await execute(`DROP INDEX CONCURRENTLY IF EXISTS ${indexName}`);
                }
                await execute(buildHnswIndexSql(safe, profile));
                if (useCache) verifiedVectorIndexes.add(indexName);
                return { created: true, indexName, dimensions: safe, embeddingProfile: profile, count };
            }, executeFn);
            if (typeof executeFn === 'function') return guarded;
            if (!guarded?.locked) {
                return { created: false, indexName, dimensions: safe, embeddingProfile: profile, reason: 'build_in_progress' };
            }
            return guarded.result;
        } catch (error) {
            // HNSW 建索引失败不允许影响写入路径：旧版 pgvector、维度超限或数据库
            // 权限不足都继续使用精确向量排序，并保留可观测日志。
            logger.warn({ err: error.message, dimensions: safe, indexName }, '知识库 HNSW 索引创建失败，继续使用精确向量检索');
            return { created: false, reason: 'create_failed', dimensions: safe, embeddingProfile: profile, count, error: error.message };
        }
    })().finally(() => {
        vectorIndexInFlight.delete(indexName);
    });
    vectorIndexInFlight.set(indexName, work);
    return await work;
}

module.exports = {
    buildHnswIndexSql,
    ensureKnowledgeVectorIndex,
    indexNameForProfile,
    normalizeDimensions
};
