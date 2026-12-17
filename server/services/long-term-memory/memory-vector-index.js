'use strict';

const { queryOne } = require('../../db/client');
const { logger: defaultLogger } = require('../../logger');
const { getPgPool } = require('../../db/pg-connection');

const MIN_DIMENSIONS = 1;
const MAX_DIMENSIONS = 2000;
const MIN_ROWS_FOR_HNSW = 100;
const INDEX_BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const INDEX_MAINTENANCE_WORK_MEM = '256MB';
const READY_CACHE_TTL_MS = 30 * 60 * 1000;
const FAILURE_COOLDOWN_BASE_MS = 15 * 60 * 1000;
const FAILURE_COOLDOWN_MAX_MS = 60 * 60 * 1000;
const LONG_TX_BLOCK_THRESHOLD_SECONDS = 60;

// 按向量维度缓存索引就绪态与失败冷却期，避免每次写入记忆都反复查库或占用连接池等待超时。
const indexStateCache = new Map();

function resetMemoryVectorIndexCache() {
    indexStateCache.clear();
}

function recordIndexCacheState(dimensions, status, now) {
    if (status === 'ready') {
        indexStateCache.set(dimensions, { status: 'ready', expiresAt: now + READY_CACHE_TTL_MS, failures: 0 });
        return;
    }
    const prev = indexStateCache.get(dimensions);
    const failures = prev?.status === 'failed' ? prev.failures + 1 : 1;
    const cooldownMs = Math.min(FAILURE_COOLDOWN_BASE_MS * (2 ** (failures - 1)), FAILURE_COOLDOWN_MAX_MS);
    indexStateCache.set(dimensions, { status: 'failed', expiresAt: now + cooldownMs, failures });
}

function normalizeDimensions(value) {
    const dimensions = Number.parseInt(value, 10);
    return Number.isSafeInteger(dimensions) && dimensions >= MIN_DIMENSIONS && dimensions <= MAX_DIMENSIONS
        ? dimensions : null;
}

function indexNameForDimensions(dimensions) {
    const safe = normalizeDimensions(dimensions);
    return safe ? `idx_memories_embedding_hnsw_${safe}` : '';
}

function buildMemoryHnswIndexSql(dimensions) {
    const safe = normalizeDimensions(dimensions);
    if (!safe) throw new Error('长期记忆向量维度不支持 HNSW 索引');
    return `
        CREATE INDEX CONCURRENTLY IF NOT EXISTS ${indexNameForDimensions(safe)}
        ON memories USING hnsw ((embedding::vector(${safe})) vector_cosine_ops)
        WITH (m = 16, ef_construction = 64)
        WHERE embedding IS NOT NULL AND embedding_dimensions = ${safe} AND status = 'active'
    `;
}

async function createMemoryIndexSafely(dimensions, pool = getPgPool(), options = {}) {
    const indexName = indexNameForDimensions(dimensions);
    const client = await pool.connect();
    let locked = false;
    let releaseError = null;
    let previousTimeout = null;
    let previousWorkMem = null;
    try {
        const timeout = await client.query("SELECT current_setting('statement_timeout') AS timeout, current_setting('maintenance_work_mem') AS work_mem");
        previousTimeout = timeout.rows[0]?.timeout || '0';
        const currentWorkMem = String(timeout.rows[0]?.work_mem || '').trim();
        if (currentWorkMem) previousWorkMem = currentWorkMem;
        await client.query(
            "SELECT set_config('statement_timeout', $1, false), CASE WHEN $2 <> '' THEN set_config('maintenance_work_mem', $2, false) END",
            [String(INDEX_BUILD_TIMEOUT_MS), previousWorkMem ? INDEX_MAINTENANCE_WORK_MEM : '']
        );
        const lock = await client.query("SELECT pg_try_advisory_lock(hashtext('pivot:memory-hnsw'), hashtext(current_schema() || ':' || $1)) AS acquired", [indexName]);
        locked = lock.rows[0]?.acquired === true;
        if (!locked) return { created: false, reason: 'build_in_progress' };
        const blockThreshold = Math.max(1, Number.parseInt(options.longTxBlockSeconds, 10) || LONG_TX_BLOCK_THRESHOLD_SECONDS);
        const state = await client.query(`
            WITH blockers AS (
                SELECT COUNT(*)::int AS blocking_count,
                       COALESCE(MAX(EXTRACT(EPOCH FROM (now() - xact_start)))::int, 0) AS max_age_seconds
                FROM pg_stat_activity
                WHERE datname = current_database()
                  AND pid <> pg_backend_pid()
                  AND xact_start IS NOT NULL
                  AND now() - xact_start > ($2 * interval '1 second')
            ),
            idx AS (
                SELECT n.nspname AS schema_name, i.indisvalid AS valid,
                       pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS can_inspect_builders,
                       pg_has_role(current_user, c.relowner, 'USAGE') AS owns_index,
                       t.relname AS table_name,
                       EXISTS (SELECT 1 FROM pg_locks l WHERE l.relation = c.oid AND l.pid IS DISTINCT FROM pg_backend_pid()) AS index_in_use,
                       EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = c.oid) AS building
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                JOIN pg_index i ON i.indexrelid = c.oid
                JOIN pg_class t ON t.oid = i.indrelid
                WHERE n.nspname = current_schema() AND c.relname = $1
            )
            SELECT idx.*, blockers.blocking_count, blockers.max_age_seconds
            FROM blockers LEFT JOIN idx ON TRUE
        `, [indexName, blockThreshold]);
        const row = state.rows[0] || {};
        const existing = row.table_name ? row : null;
        if (existing && existing.table_name !== 'memories') return { created: false, reason: 'index_definition_conflict' };
        if (existing?.valid) return { created: false, reason: 'already_exists' };
        if (existing?.building || existing?.index_in_use) return { created: false, reason: 'build_in_progress' };
        // 所有者可修复自己的无效索引，无需提升为统计管理员；pg_locks 对所有
        // 会话可见，仍会保留被其它会话占用或正在构建的索引。
        if (existing && !existing.can_inspect_builders && !existing.owns_index) return { created: false, reason: 'invalid_index_requires_admin' };
        const blockingCount = Number(row.blocking_count || 0);
        if (blockingCount > 0) {
            return {
                created: false,
                reason: 'blocked_by_long_transaction',
                blockingCount,
                maxAgeSeconds: Number(row.max_age_seconds || 0)
            };
        }
        if (existing) {
            const quote = value => `"${String(value).replace(/"/g, '""')}"`;
            await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quote(existing.schema_name)}.${quote(indexName)}`);
        }
        await client.query(buildMemoryHnswIndexSql(dimensions));
        return { created: true };
    } finally {
        if (locked) {
            try { await client.query("SELECT pg_advisory_unlock(hashtext('pivot:memory-hnsw'), hashtext(current_schema() || ':' || $1))", [indexName]); }
            catch (error) { releaseError = error; }
        }
        if (previousTimeout !== null || previousWorkMem !== null) {
            try {
                await client.query(
                    "SELECT set_config('statement_timeout', $1, false), CASE WHEN $2 <> '' THEN set_config('maintenance_work_mem', $2, false) END",
                    [previousTimeout || '0', previousWorkMem || '']
                );
            } catch (error) { releaseError = releaseError || error; }
        }
        client.release(releaseError || undefined);
        if (releaseError) throw releaseError;
    }
}

async function ensureMemoryVectorIndex(dimensions, options = {}) {
    const safe = normalizeDimensions(dimensions);
    if (!safe) return { created: false, reason: 'unsupported_dimensions' };
    const useCache = options.useCache !== undefined ? Boolean(options.useCache) : (!options.pool && !options.execute);
    const now = typeof options.now === 'function' ? options.now() : Date.now();
    if (useCache) {
        const cached = indexStateCache.get(safe);
        if (cached && now < cached.expiresAt) {
            if (cached.status === 'ready') return { created: false, reason: 'cached_ready', dimensions: safe };
            return { created: false, reason: 'cooldown', dimensions: safe, retryAfterMs: cached.expiresAt - now };
        }
    }
    const minRows = Math.max(1, Number.parseInt(options.minRows, 10) || MIN_ROWS_FOR_HNSW);
    const countRow = await (options.queryOne || queryOne)(`
        SELECT COUNT(*) AS count FROM memories
        WHERE status = 'active' AND embedding IS NOT NULL AND embedding_dimensions = ?
    `, [safe]);
    const count = Number(countRow?.count || 0);
    if (count < minRows) return { created: false, reason: 'below_threshold', dimensions: safe, count, minRows };
    try {
        const result = options.execute
            ? (await options.execute(buildMemoryHnswIndexSql(safe)), { created: true })
            : await createMemoryIndexSafely(safe, options.pool, options);
        if (useCache) {
            if (result.created || result.reason === 'already_exists') recordIndexCacheState(safe, 'ready', now);
            else if (result.reason === 'blocked_by_long_transaction') recordIndexCacheState(safe, 'failed', now);
        }
        if (result.reason === 'blocked_by_long_transaction') {
            (options.logger || defaultLogger).warn(
                { dimensions: safe, blockingCount: result.blockingCount, maxAgeSeconds: result.maxAgeSeconds },
                '检测到长事务可能阻塞长期记忆 HNSW 索引构建，已延后重试并继续精确向量检索'
            );
        }
        return { ...result, dimensions: safe, count, indexName: indexNameForDimensions(safe) };
    } catch (error) {
        if (useCache) recordIndexCacheState(safe, 'failed', now);
        (options.logger || defaultLogger).warn({ err: error.message, dimensions: safe }, '长期记忆 HNSW 索引创建失败，继续精确向量检索');
        return { created: false, reason: 'create_failed', dimensions: safe, count, error: error.message };
    }
}

module.exports = {
    buildMemoryHnswIndexSql,
    ensureMemoryVectorIndex,
    indexNameForDimensions,
    normalizeDimensions,
    resetMemoryVectorIndexCache
};
