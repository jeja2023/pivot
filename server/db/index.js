/**
 * server/db/index.js
 * 数据库初始化入口（PostgreSQL）
 */
const { db, dataDir, dbPath } = require('./connection');
const { refreshUserSettingsCache } = require('../services/user-settings');

const stmts = {};

// 同步 facade 仅供 PostgreSQL 集成测试夹具使用；生产调用方一律使用 async
// client/repositories，不存在 SQLite 主库回退。
if (db?.prepare && process.env.PIVOT_TEST_PG_SYNC === 'true') {
    stmts.getMessages = db.prepare(`
        SELECT m.*, COALESCE(md.name, md.model_name, '') AS model_name, md.model_name AS model_api_name
        FROM messages m
        LEFT JOIN models md ON md.id = m.model_id
        WHERE m.session_id = ? AND m.user_id = ? AND m.deleted_at IS NULL
        ORDER BY m.id ASC
    `);
    stmts.getMessagesForContext = stmts.getMessages;
}

async function initializePostgresStructure({
    signal,
    initSchemaPg = require('./schema/pg').initSchemaPg,
    runMigrationsPg = require('./migrate').runMigrationsPg,
    applyPgSchemaComments = require('./schema/pg').applyPgSchemaComments
} = {}) {
    const { logger } = require('../logger');
    signal?.throwIfAborted();
    logger.info('[PG] 检查主库表结构与扩展...');
    await initSchemaPg({ signal });
    signal?.throwIfAborted();
    logger.info('[PG] 检查待执行的版本化迁移...');
    await runMigrationsPg({ signal });
    signal?.throwIfAborted();
    // CREATE TABLE IF NOT EXISTS 不会为历史表补列。注释必须在版本迁移后执行，
    // 否则升级旧库时会对尚未创建的新字段发出误导性告警。
    await applyPgSchemaComments({ signal });
    logger.info('[PG] 主库结构与版本迁移完成');
}

/**
 * PostgreSQL 模式异步初始化
 * 在应用启动时调用：await initPostgresDatabase()
 */
async function initPostgresDatabase({ signal } = {}) {
    const { runSeedsPg } = require('./seed');
    const { ensureAppSettingAsync } = require('../services/app-settings');
    const { RUNTIME_SETTING_DEFINITIONS, getRuntimeDefaultValue, normalizeRuntimeSettingValue } = require('../services/runtime-settings-defs');
    const { logger } = require('../logger');

    await require('./initialization-lock').withPgInitializationLock(async () => {
        await initializePostgresStructure({ signal });
        signal?.throwIfAborted();
        await runSeedsPg();
    }, { signal });
    signal?.throwIfAborted();
    await refreshUserSettingsCache();

    const ensureSetting = (key, value) => {
        signal?.throwIfAborted();
        return ensureAppSettingAsync(key, value);
    };
    await ensureSetting('rag_enabled', 'true');
    await ensureSetting('rag_score_threshold', process.env.RAG_SCORE_THRESHOLD || '0.4');
    await ensureSetting('rag_top_k', process.env.RAG_TOP_K || '3');
    await ensureSetting('rag_candidate_limit', process.env.RAG_CANDIDATE_LIMIT || '300');
    await ensureSetting('rag_chunk_size', process.env.RAG_CHUNK_SIZE || '500');
    await ensureSetting('rag_chunk_overlap', process.env.RAG_CHUNK_OVERLAP || '100');
    await ensureSetting('rag_embedding_mode', 'http');
    await ensureSetting('rag_embedding_api_url', process.env.EMBEDDING_API_URL || '');
    await ensureSetting('rag_embedding_model', process.env.EMBEDDING_MODEL || 'Alibaba-NLP/gte-Qwen2-1.5B-instruct');
    await ensureSetting('rag_rerank_enabled', process.env.RERANK_ENABLED || 'false');
    await ensureSetting('rag_rerank_api_url', process.env.RERANK_API_URL || '');
    await ensureSetting('rag_rerank_model', process.env.RERANK_MODEL || 'BAAI/bge-reranker-v2-m3');
    await ensureSetting('rag_rerank_protocol', process.env.RERANK_PROTOCOL || 'tei');
    await ensureSetting('rag_rerank_candidate_limit', process.env.RERANK_CANDIDATE_LIMIT || '20');
    await ensureSetting('rag_rerank_timeout_ms', process.env.RERANK_TIMEOUT_MS || '5000');
    await ensureSetting('allow_public_registration', process.env.ALLOW_PUBLIC_REGISTRATION === 'true' ? 'true' : 'false');
    await ensureSetting('api_access_enabled', process.env.API_ACCESS_ENABLED === 'false' ? 'false' : 'true');
    await ensureSetting('memory_threshold', process.env.MEMORY_THRESHOLD || '12000');
    for (const definition of RUNTIME_SETTING_DEFINITIONS) {
        const raw = getRuntimeDefaultValue(definition);
        const normalized = normalizeRuntimeSettingValue(definition.key, raw);
        if (normalized.error) {
            logger.warn({ key: definition.key, value: raw, error: normalized.error }, '运行时环境默认值越界，已回退到定义默认值');
        }
        await ensureSetting(definition.key, normalized.error ? definition.defaultValue : normalized.value);
    }
}

module.exports = { db, dataDir, dbPath, stmts, initializePostgresStructure, initPostgresDatabase };
