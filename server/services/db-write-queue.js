/**
 * server/services/db-write-queue.js
 * 高频日志写入队列（PostgreSQL）
 *
 * 审计日志、API 调用日志、MCP 调用日志、模型用量事件都是「高频、可容忍毫秒级
 * 延迟、不可阻塞主链路」的写入。本模块把它们缓冲成批，攒批落库。
 */
const { logger } = require('../logger');
const { getBeijingTimestamp } = require('../time');
const crypto = require('node:crypto');
const criticalKinds = new Set(['auditLogs', 'modelUsageEvents']);
const criticalPending = new Map();
let criticalRecoveryRequired = false;
let criticalRecovery = null;
let usagePersistenceFailure = false;
const persistenceFailures = new Map();
const writing = new Map();
let criticalRecoveryRevision = 0;
const criticalInFlight = new Set();
const journal = () => require('./critical-write-journal');

// ──────────────────────────────────────────────────────────────────────────
// 队列定义
// ──────────────────────────────────────────────────────────────────────────

const QUEUE_SPECS = {
    auditLogs: {
        table: 'audit_logs',
        columns: ['user_id', 'action', 'details', 'ip_address', 'timestamp', 'delivery_id', 'audit_meta'],
        fields: ['userId', 'action', 'details', 'ipAddress', 'timestamp', 'deliveryId', 'auditMeta'],
    },
    apiCallLogs: {
        table: 'api_call_logs',
        columns: [
            'user_id', 'api_key_id', 'model_id', 'model_name', 'request_messages',
            'response_text', 'status', 'error_message', 'input_tokens', 'output_tokens',
            'total_tokens', 'stream', 'ip_address', 'created_at', 'audit_meta',
        ],
        fields: [
            'userId', 'apiKeyId', 'modelId', 'modelName', 'requestMessages',
            'responseText', 'status', 'errorMessage', 'inputTokens', 'outputTokens',
            'totalTokens', 'stream', 'ipAddress', 'createdAt', 'auditMeta',
        ],
    },
    mcpCallLogs: {
        table: 'mcp_call_logs',
        columns: [
            'user_id', 'server_id', 'tool_name', 'source', 'status',
            'duration_ms', 'input_preview', 'output_preview', 'error_message', 'created_at', 'audit_meta',
        ],
        fields: [
            'userId', 'serverId', 'toolName', 'source', 'status',
            'durationMs', 'inputPreview', 'outputPreview', 'errorMessage', 'createdAt', 'auditMeta',
        ],
    },
    modelUsageEvents: {
        table: 'model_usage_events',
        columns: ['user_id', 'model_id', 'source', 'token_count', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'cache_observed', 'created_at', 'delivery_id', 'audit_meta'],
        fields: ['userId', 'modelId', 'source', 'tokenCount', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'cacheObserved', 'createdAt', 'deliveryId', 'auditMeta'],
    },
};

const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_MAX_BATCH_SIZE = 100;
const DEFAULT_MAX_QUEUE_SIZE = 5000;
const QUEUE_HIGH_WATERMARK = 0.8;
const HIGH_WATERMARK_FLUSH_INTERVAL_MS = 50;
const QUEUE_DISABLED = /^(1|true|yes)$/i.test(String(process.env.PIVOT_DB_WRITE_QUEUE_DISABLED || ''));

const QUEUE_LIMITS = {
    auditLogs: Number.parseInt(process.env.PIVOT_DB_AUDIT_QUEUE_MAX, 10) || DEFAULT_MAX_QUEUE_SIZE,
    apiCallLogs: Number.parseInt(process.env.PIVOT_DB_API_LOG_QUEUE_MAX, 10) || DEFAULT_MAX_QUEUE_SIZE,
    mcpCallLogs: Number.parseInt(process.env.PIVOT_DB_MCP_LOG_QUEUE_MAX, 10) || DEFAULT_MAX_QUEUE_SIZE,
    modelUsageEvents: Number.parseInt(process.env.PIVOT_DB_USAGE_QUEUE_MAX, 10) || DEFAULT_MAX_QUEUE_SIZE,
};
for (const name of Object.keys(QUEUE_LIMITS)) QUEUE_LIMITS[name] = Math.max(1, Math.min(100000, QUEUE_LIMITS[name]));

const FLUSH_INTERVAL_MS = Number.parseInt(process.env.PIVOT_DB_WRITE_FLUSH_MS, 10) || DEFAULT_FLUSH_INTERVAL_MS;
const MAX_BATCH_SIZE = Number.parseInt(process.env.PIVOT_DB_WRITE_BATCH_SIZE, 10) || DEFAULT_MAX_BATCH_SIZE;
const MAX_BURST_BATCH_SIZE = Math.max(
    MAX_BATCH_SIZE,
    Math.min(60000, Number.parseInt(process.env.PIVOT_DB_WRITE_MAX_BATCH_SIZE, 10) || 1000)
);
// 写入队列不能依赖 PostgreSQL 永远及时返回：网络黑洞或半开连接不能把队列 worker
// 永久挂住。该超时只保护队列连接，业务请求不会等待它。
const WRITE_QUERY_TIMEOUT_MS = Math.max(
    10,
    Number.parseInt(process.env.PIVOT_DB_WRITE_QUERY_TIMEOUT_MS, 10) || 15000
);

// PG 单条语句绑定参数上限 65535，按列数换算每批安全行数
function safeBatchRows(columnCount, queueName) {
    const postgresSafeRows = Math.max(1, Math.floor(60000 / Math.max(1, columnCount)));
    const queue = queueName ? pgQueues[queueName] : null;
    const limit = QUEUE_LIMITS[queueName] || DEFAULT_MAX_QUEUE_SIZE;
    const pressure = queue ? Math.max(0, Math.min(1, queue.length / Math.max(1, limit))) : 0;
    // 队列越接近上限，批量越大；始终受 PostgreSQL 参数上限和 burst 上限约束。
    const target = pressure >= QUEUE_HIGH_WATERMARK
        ? Math.ceil(MAX_BATCH_SIZE + (MAX_BURST_BATCH_SIZE - MAX_BATCH_SIZE) * ((pressure - QUEUE_HIGH_WATERMARK) / (1 - QUEUE_HIGH_WATERMARK || 1)))
        : MAX_BATCH_SIZE;
    return Math.max(1, Math.min(postgresSafeRows, MAX_BURST_BATCH_SIZE, target));
}

// ──────────────────────────────────────────────────────────────────────────
// PostgreSQL 异步实现
// ──────────────────────────────────────────────────────────────────────────

const pgQueues = {
    auditLogs: [],
    apiCallLogs: [],
    mcpCallLogs: [],
    modelUsageEvents: [],
};
const pgQueueDropped = {
    auditLogs: 0,
    apiCallLogs: 0,
    mcpCallLogs: 0,
    modelUsageEvents: 0,
};
const pgQueueQuarantined = {
    auditLogs: 0,
    apiCallLogs: 0,
    mcpCallLogs: 0,
    modelUsageEvents: 0,
};
const CRITICAL_POISON_MAX_ATTEMPTS = 3;
const MAX_TRACKED_USER_REVISIONS = 50000;
const pgQueueLastError = {
    auditLogs: null,
    apiCallLogs: null,
    mcpCallLogs: null,
    modelUsageEvents: null,
};
const pgQueueLastSuccessAt = {
    auditLogs: null,
    apiCallLogs: null,
    mcpCallLogs: null,
    modelUsageEvents: null,
};

let pgFlushTimer = null;
let pgFlushTimerDelayMs = 0;
let pgFlushing = null;
let modelUsageRevision = 0, modelUsageWrite = null;
const modelUsageUserRevisions = new Map();
const modelUsageInFlightByUser = new Map();

function normalizeUsageUserId(userId) {
    const uid = Number(userId);
    return Number.isSafeInteger(uid) && uid > 0 ? uid : 0;
}

function getUserModelUsageRevision(userId) {
    const uid = normalizeUsageUserId(userId);
    if (!uid) return modelUsageRevision;
    return modelUsageUserRevisions.get(uid) || 0;
}

function bumpModelUsageRevision(userId) {
    modelUsageRevision += 1;
    const uid = normalizeUsageUserId(userId);
    if (!uid) return;
    if (modelUsageUserRevisions.size >= MAX_TRACKED_USER_REVISIONS && !modelUsageUserRevisions.has(uid)) {
        const oldestKey = modelUsageUserRevisions.keys().next().value;
        if (oldestKey !== undefined) modelUsageUserRevisions.delete(oldestKey);
    }
    modelUsageUserRevisions.set(uid, (modelUsageUserRevisions.get(uid) || 0) + 1);
}
const PG_BASE_RETRY_DELAY_MS = Math.max(FLUSH_INTERVAL_MS, 10);
const PG_MAX_RETRY_DELAY_MS = Math.max(PG_BASE_RETRY_DELAY_MS * 16, 1000);
let pgRetryDelayMs = PG_BASE_RETRY_DELAY_MS;
const pgQueueHighWaterAlerted = new Set();

function markQueueSuccess(queueName) {
    pgQueueLastError[queueName] = null;
    pgQueueLastSuccessAt[queueName] = new Date().toISOString();
}

function markQueueError(queueName, err) {
    pgQueueLastError[queueName] = {
        message: '数据库写入尚未确认',
        code: err?.code || null,
        at: new Date().toISOString()
    };
}

function pgSchedule(delayMs = FLUSH_INTERVAL_MS) {
    const nextDelay = Math.max(10, Number(delayMs) || FLUSH_INTERVAL_MS);
    if (pgFlushTimer && pgFlushTimerDelayMs <= nextDelay) return;
    if (pgFlushTimer) clearTimeout(pgFlushTimer);
    pgFlushTimer = setTimeout(() => {
        pgFlushTimer = null;
        pgFlushTimerDelayMs = 0;
        pgFlush().catch(err => {
            logger.warn({ code: err.code }, '数据库写入队列刷新异常');
        });
    }, nextDelay);
    pgFlushTimerDelayMs = nextDelay;
    pgFlushTimer.unref?.();
}

function pgEnqueue(queueName, item) {
    if (QUEUE_DISABLED && !criticalKinds.has(queueName)) return;
    const queue = pgQueues[queueName];
    if (!queue) throw new Error(`未知数据库写入队列： ${queueName}`);
    if (queue.length >= QUEUE_LIMITS[queueName]) {
        if (criticalKinds.has(queueName)) {
            criticalRecoveryRequired = true;
            criticalRecoveryRevision++;
            pgSchedule();
            return;
        }
        queue.shift();
        pgQueueDropped[queueName] += 1;
        logger.warn({ queueName, max: QUEUE_LIMITS[queueName] }, '[PG] 写入队列溢出，已丢弃最早任务');
    }
    if (!criticalKinds.has(queueName)) {
        const context = require('./request-context').getRequestContext();
        item.auditMeta = { requestId: context.requestId || undefined, operationId: context.operationId,
            runId: context.runId, capture: item.capture === true };
    }
    item.enqueuedAt ||= Date.now();
    queue.push(item);
    if (queueName === 'modelUsageEvents') bumpModelUsageRevision(item.userId);
    const occupancy = queue.length / Math.max(1, QUEUE_LIMITS[queueName]);
    if (occupancy >= QUEUE_HIGH_WATERMARK) {
        if (!pgQueueHighWaterAlerted.has(queueName)) {
            pgQueueHighWaterAlerted.add(queueName);
            logger.warn({ queueName, pending: queue.length, max: QUEUE_LIMITS[queueName], threshold: QUEUE_HIGH_WATERMARK }, '[PG] 写入队列达到高水位，已启用快速刷新与批量扩展');
        }
        pgSchedule(Math.min(FLUSH_INTERVAL_MS, HIGH_WATERMARK_FLUSH_INTERVAL_MS));
    } else {
        pgQueueHighWaterAlerted.delete(queueName);
        pgSchedule();
    }
}

function enqueueCritical(queueName, item) {
    const deliveryId = crypto.randomUUID();
    const record = { ...item, deliveryId, enqueuedAt: Date.now() };
    // 先登记在途记录，额度读取不得落在磁盘写入与内存入队之间。
    const pending = journal().save(queueName, record).catch(cause => {
        throw Object.assign(new Error('关键记录持久保存失败，请检查存储后重试。'), { code: 'CRITICAL_WRITE_UNAVAILABLE', cause });
    }).then(saved => {
        criticalPending.delete(deliveryId);
        pgEnqueue(queueName, saved);
    });
    criticalPending.set(deliveryId, {
        queueName,
        userId: queueName === 'modelUsageEvents' ? normalizeUsageUserId(record.userId) : 0,
        pending,
        enqueuedAt: record.enqueuedAt
    });
    pending.catch(error => {
        if (queueName === 'modelUsageEvents') usagePersistenceFailure = true;
        criticalPending.delete(deliveryId); markQueueError(queueName, error);
        persistenceFailures.set(queueName, Date.now());
        logger.error({ queueName, code: error.code }, '关键日志持久化失败，请检查日志存储');
        void require('./audit-health').reportAuditAlert('persistence-' + queueName, '关键日志持久化失败，请立即检查存储', { queueName }, true);
    });
    return pending;
}

function restoreAuditTime(item) {
    if (item.timestamp) return item;
    const created = item.createdAt || item.created_at;
    const queued = Number(item.enqueuedAt);
    const queuedTime = Number.isSafeInteger(queued) && queued > 0 && queued <= 8640000000000000
        ? new Date(queued).toISOString() : null;
    // 在重新入队前区分原始入队时间与本轮恢复时间，缺失证据时保留空值。
    return { ...item, timestamp: created || queuedTime,
        auditMeta: { ...item.auditMeta, timeSource: created ? 'created' : queuedTime ? 'enqueued' : 'unknown' } };
}

async function recoverCriticalWrites() {
    if (criticalRecovery) return criticalRecovery;
    criticalRecoveryRequired = true;
    const revision = criticalRecoveryRevision;
    let recovered = 0;
    const queued = new Map();
    for (const kind of criticalKinds) queued.set(kind, new Set(pgQueues[kind].map(item => item.deliveryId)));
    criticalRecovery = journal().recover(async (name, items) => {
        const known = queued.get(name);
        const busy = id => known.has(id) || criticalPending.has(id) || criticalInFlight.has(id);
        const candidates = items.filter(item => !busy(item.deliveryId));
        if (!candidates.length) return true;
        const saved = await require('../repositories/critical-writes').existingIds(name, candidates.map(item => item.deliveryId));
        if (saved.size) {
            const result = await journal().removeBatch(name, [...saved]);
            if (result.failed) throw new Error('关键写入回执清理失败，将在恢复时复核。');
        }
        for (const item of candidates) {
            if (saved.has(item.deliveryId) || busy(item.deliveryId)) continue;
            if (pgQueues[name].length >= QUEUE_LIMITS[name]) return false;
            pgEnqueue(name, name === 'auditLogs' ? restoreAuditTime(item) : item);
            known.add(item.deliveryId);
            recovered++;
        }
        return true;
    }, { batchSize: 250 }).then(complete => {
        criticalRecoveryRequired = !complete || revision !== criticalRecoveryRevision;
        return recovered;
    }).finally(() => { criticalRecovery = null; });
    return criticalRecovery;
}

const UNRECOVERABLE_DB_ERRORS = /invalid input syntax|invalid byte sequence|character not in repertoire|violates foreign key constraint|violates not-null constraint|violates check constraint|value too long|cannot cast|integer out of range|numeric field overflow/i;
const UNRECOVERABLE_DB_CODES = new Set(['22001', '22003', '22021', '22P02', '23502', '23503', '23514', '42703', '42P01']);
function isUnrecoverableDbError(error) {
    return UNRECOVERABLE_DB_CODES.has(String(error?.code || '')) || UNRECOVERABLE_DB_ERRORS.test(String(error?.message || error || ''));
}

function isAuditUserForeignKeyError(queueName, error) {
    if (queueName !== 'auditLogs') return false;
    const code = String(error?.code || '');
    const constraint = String(error?.constraint || '');
    const message = String(error?.message || error || '');
    return code === '23503' && (constraint === 'audit_logs_user_id_fkey' || /audit_logs_user_id_fkey/i.test(message));
}

function withOrphanedAuditUser(item) {
    const baseMeta = item?.auditMeta && typeof item.auditMeta === 'object' && !Array.isArray(item.auditMeta)
        ? item.auditMeta
        : {};
    return {
        ...item,
        userId: null,
        auditMeta: { ...baseMeta, orphanedUserId: item.userId }
    };
}

/**
 * 使用独立 client 执行队列写入，以便超时后销毁坏连接。
 * 测试桩可能只提供 pool.query，此时退回普通调用。
 */
async function runPgWriteQuery(pool, sql, params) {
    if (!pool || typeof pool.connect !== 'function') return pool.query(sql, params);

    const client = await pool.connect();
    let released = false;
    let timer = null;
    let timedOut = false;
    const releaseClient = (err) => {
        if (released) return;
        released = true;
        try { client.release(err); } catch (_) { }
    };

    const queryPromise = Promise.resolve().then(() => client.query(sql, params));
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            timedOut = true;
            const error = new Error(`数据库写入超时（已等待 ${WRITE_QUERY_TIMEOUT_MS} 毫秒）`);
            error.code = 'PG_WRITE_QUEUE_QUERY_TIMEOUT';
            // releaseClient(error) 会让 pg-pool 移除连接；主动断开 socket 可避免半开连接继续占池。
            try { client.connection?.stream?.destroy(); } catch (_) { }
            releaseClient(error);
            reject(error);
        }, WRITE_QUERY_TIMEOUT_MS);
        timer.unref?.();
    });

    try {
        return await Promise.race([queryPromise, timeoutPromise]);
    } catch (err) {
        if (!timedOut) releaseClient();
        throw err;
    } finally {
        if (timer) clearTimeout(timer);
        if (!released) releaseClient();
    }
}

function sanitizeQueueValue(field, val) {
    if (field === 'deliveryId') return val || null;
    if (field === 'cacheReadTokens' || field === 'cacheCreationTokens') return Math.max(0, Math.floor(Number(val) || 0));
    if (field === 'cacheObserved') return val === true || val === 1 || val === '1' ? true : false;
    if (field === 'timestamp' && !val) return null;
    if (field === 'createdAt' && (val === undefined || val === null || val === '')) {
        return getBeijingTimestamp();
    }
    if (val === undefined || val === null) return null;
    // 整型与主外键列校验：严格防范 Object/Promise/NaN/无效字符传进 PostgreSQL BIGINT/INTEGER 列
    if (/Id|Tokens|Count|durationMs/i.test(field)) {
        if (typeof val === 'number') {
            return Number.isFinite(val) ? (field.endsWith('Id') ? (val > 0 ? Math.floor(val) : null) : Math.floor(val)) : null;
        }
        if (typeof val === 'string') {
            const parsed = parseInt(val, 10);
            return Number.isNaN(parsed) ? null : (field.endsWith('Id') ? (parsed > 0 ? parsed : null) : parsed);
        }
        return null;
    }
    if (field === 'action') {
        const str = String(val || '').trim();
        return str || '系统操作';
    }
    if (field === 'stream') {
        return val === true || val === 1 || val === '1' ? 1 : 0;
    }
    if (typeof val === 'object' && !(val instanceof Date)) {
        try { return JSON.stringify(val); } catch (_) { return String(val); }
    }
    return val;
}

async function pgFlushQueue(queueName) {
    const spec = QUEUE_SPECS[queueName];
    const queue = pgQueues[queueName];
    const batchRows = safeBatchRows(spec.columns.length, queueName);

    // 只取刷新开始时的一批。若生产者持续入队，新记录留给下一轮，保证 flush 本身会返回。
    const batch = queue.splice(0, Math.min(queue.length, batchRows));
    if (batch.length === 0) return 0;
    if (criticalKinds.has(queueName)) batch.forEach(item => criticalInFlight.add(item.deliveryId));
    writing.set(queueName, { count: batch.length, enqueuedAt: batch[0].enqueuedAt });
    const params = [];
    const rowPlaceholders = [];
    let paramIndex = 1;

    for (const item of batch) {
        const placeholders = spec.fields.map(() => `$${paramIndex++}`);
        rowPlaceholders.push(`(${placeholders.join(', ')})`);
        for (const field of spec.fields) {
            params.push(sanitizeQueueValue(field, item[field]));
        }
    }

    const conflict = criticalKinds.has(queueName) ? ' ON CONFLICT (delivery_id) DO NOTHING' : '';
    const sql = `INSERT INTO "${spec.table}" (${spec.columns.map(c => `"${c}"`).join(', ')}) VALUES ${rowPlaceholders.join(', ')}${conflict}`;
    const singleSql = `INSERT INTO "${spec.table}" (${spec.columns.map(c => `"${c}"`).join(', ')}) VALUES (${spec.fields.map((_, i) => `$${i + 1}`).join(', ')})${conflict}`;
    let pool = null;
    let finishUsageWrite;
    const batchUsageUserIds = new Set();
    let batchUsagePromise = null;
    if (queueName === 'modelUsageEvents') {
        modelUsageRevision++;
        for (const item of batch) {
            const uid = normalizeUsageUserId(item.userId);
            if (uid) {
                batchUsageUserIds.add(uid);
                bumpModelUsageRevision(uid);
            }
        }
        batchUsagePromise = new Promise(resolve => { finishUsageWrite = resolve; });
        modelUsageWrite = batchUsagePromise;
        for (const uid of batchUsageUserIds) {
            let set = modelUsageInFlightByUser.get(uid);
            if (!set) {
                set = new Set();
                modelUsageInFlightByUser.set(uid, set);
            }
            set.add(batchUsagePromise);
        }
    }

    try {
        const { getPgPool } = require('../db/pg-connection');
        pool = getPgPool();
        await runPgWriteQuery(pool, sql, params);
        if (criticalKinds.has(queueName)) {
            // 批量删除回执并对同一目录仅执行一次 syncDirectory，消除每批 100-1000 次串行目录 fsync。
            try {
                const cleanup = await journal().removeBatch(queueName, batch.map(item => item.deliveryId));
                if (cleanup.failed > 0) {
                    criticalRecoveryRequired = true;
                    criticalRecoveryRevision++;
                    logger.warn({ queueName, failed: cleanup.failed, removed: cleanup.removed }, '关键写入已提交，部分磁盘回执等待幂等恢复');
                }
            } catch (error) {
                criticalRecoveryRequired = true;
                criticalRecoveryRevision++;
                logger.warn({ code: error.code, queueName }, '关键写入已提交，磁盘回执等待幂等恢复');
            }
        }
        markQueueSuccess(queueName);
        return batch.length;
    } catch (err) {
        const isUnrecoverable = isUnrecoverableDbError(err);
        if (isAuditUserForeignKeyError(queueName, err)) {
            let flushedCount = 0;
            for (let index = 0; index < batch.length; index += 1) {
                const item = batch[index];
                try {
                    const singleParams = spec.fields.map(f => sanitizeQueueValue(f, item[f]));
                    await runPgWriteQuery(pool, singleSql, singleParams);
                } catch (singleErr) {
                    if (isAuditUserForeignKeyError(queueName, singleErr) && item.userId != null) {
                        try {
                            const preserved = withOrphanedAuditUser(item);
                            const fallbackParams = spec.fields.map(f => sanitizeQueueValue(f, preserved[f]));
                            await runPgWriteQuery(pool, singleSql, fallbackParams);
                            logger.warn({ code: singleErr.code, queueName }, '审计记录关联用户已不存在，已将 user_id 置空并保留记录');
                        } catch (fallbackErr) {
                            queue.unshift(item, ...batch.slice(index + 1));
                            markQueueError(queueName, fallbackErr);
                            throw fallbackErr;
                        }
                    } else {
                        queue.unshift(item, ...batch.slice(index + 1));
                        markQueueError(queueName, singleErr);
                        throw singleErr;
                    }
                }
                await journal().remove(queueName, item.deliveryId).catch(error => {
                    criticalRecoveryRequired = true;
                    criticalRecoveryRevision++;
                    logger.warn({ code: error.code, queueName }, '关键写入已提交，磁盘回执等待幂等恢复');
                });
                flushedCount += 1;
            }
            markQueueSuccess(queueName);
            return flushedCount;
        }
        if (criticalKinds.has(queueName)) {
            const alreadyRetriedPoison = isUnrecoverable && batch.some(item => Number(item._poisonAttempts || 0) >= 1);
            if (isUnrecoverable && alreadyRetriedPoison) {
                let flushedCount = 0;
                const retryLater = [];
                for (let index = 0; index < batch.length; index += 1) {
                    const item = batch[index];
                    try {
                        const singleParams = spec.fields.map(f => sanitizeQueueValue(f, item[f]));
                        await runPgWriteQuery(pool, singleSql, singleParams);
                        await journal().remove(queueName, item.deliveryId).catch(error => {
                            criticalRecoveryRequired = true;
                            criticalRecoveryRevision++;
                            logger.warn({ code: error.code, queueName }, '关键写入已提交，磁盘回执等待幂等恢复');
                        });
                        flushedCount += 1;
                    } catch (singleErr) {
                        if (isAuditUserForeignKeyError(queueName, singleErr) && item.userId != null) {
                            try {
                                const preserved = withOrphanedAuditUser(item);
                                const fallbackParams = spec.fields.map(f => sanitizeQueueValue(f, preserved[f]));
                                await runPgWriteQuery(pool, singleSql, fallbackParams);
                                await journal().remove(queueName, item.deliveryId).catch(() => {
                                    criticalRecoveryRequired = true;
                                    criticalRecoveryRevision++;
                                });
                                flushedCount += 1;
                                continue;
                            } catch (_) {
                                // 置空后仍失败，交由下方统一毒丸判定处理。
                            }
                        }
                        if (!isUnrecoverableDbError(singleErr)) {
                            queue.unshift(...retryLater, item, ...batch.slice(index + 1));
                            markQueueError(queueName, singleErr);
                            throw singleErr;
                        }
                        const attempts = Number(item._poisonAttempts || 0) + 1;
                        item._poisonAttempts = attempts;
                        if (attempts < CRITICAL_POISON_MAX_ATTEMPTS) {
                            retryLater.push(item);
                            continue;
                        }
                        // 连续多次触发不可恢复数据库错误：将毒丸记录加密移入死信区并告警，防止单条脏数据永久拖垮全站配额服务。
                        const activeJournal = journal();
                        if (typeof activeJournal.quarantine === 'function') {
                            await activeJournal.quarantine(queueName, item, singleErr).catch(qErr => {
                                logger.error({ code: qErr?.code, queueName, deliveryId: item.deliveryId }, '关键写入毒丸隔离落盘失败');
                            });
                        } else {
                            await activeJournal.remove(queueName, item.deliveryId).catch(() => {});
                        }
                        pgQueueQuarantined[queueName] += 1;
                        logger.error({ code: singleErr?.code, queueName, deliveryId: item.deliveryId }, '关键写入单条记录多次触发不可恢复数据错误，已隔离至加密死信区');
                        void require('./audit-health').reportAuditAlert(
                            `poison-${queueName}`,
                            '关键写入队列检测到不可恢复异常记录并已隔离至死信区，请运维核查',
                            { queueName, deliveryId: item.deliveryId, code: singleErr?.code || '' },
                            true
                        );
                    }
                }
                if (retryLater.length > 0) {
                    queue.unshift(...retryLater);
                    markQueueError(queueName, err);
                    throw err;
                }
                markQueueSuccess(queueName);
                return flushedCount;
            }
            if (isUnrecoverable) {
                for (const item of batch) {
                    item._poisonAttempts = Number(item._poisonAttempts || 0) + 1;
                }
            }
            queue.unshift(...batch);
            markQueueError(queueName, err);
            throw err;
        }
        // 网络/连接/超时错误不做逐条降级：逐条尝试只会把一次故障放大成
        // batch.length 次超时。整批回队首并走指数退避，保持故障恢复边界明确。
        if (!isUnrecoverable) {
            queue.unshift(...batch);
            markQueueError(queueName, err);
            throw err;
        }
        // 多行批量失败时逐条降级，避免一条脏数据阻塞整批正常日志。
        if (batch.length > 1) {
            for (let index = 0; index < batch.length; index += 1) {
                const item = batch[index];
                try {
                    const singleParams = spec.fields.map(f => sanitizeQueueValue(f, item[f]));
                    await runPgWriteQuery(pool, singleSql, singleParams);
                } catch (singleErr) {
                    const singleUnrecoverable = isUnrecoverableDbError(singleErr);
                    if (singleUnrecoverable) {
                        pgQueueDropped[queueName]++;
                        logger.warn({ code: singleErr.code, queueName }, '数据库诊断记录无法写入，已隔离单条');
                        continue;
                    }
                    // 当前失败项及其后续项都尚未尝试，必须完整放回队首，不能丢批次尾部数据。
                    queue.unshift(item, ...batch.slice(index + 1));
                    markQueueError(queueName, singleErr);
                    throw singleErr;
                }
            }
            markQueueSuccess(queueName);
            return batch.length;
        }

        pgQueueDropped[queueName]++;
        logger.warn({ code: err.code, queueName }, '数据库诊断记录无法写入，已计入丢弃统计');
        markQueueError(queueName, err);
    } finally {
        writing.delete(queueName);
        if (criticalKinds.has(queueName)) batch.forEach(item => criticalInFlight.delete(item.deliveryId));
        if (finishUsageWrite) {
            modelUsageRevision++;
            for (const uid of batchUsageUserIds) {
                bumpModelUsageRevision(uid);
                const set = modelUsageInFlightByUser.get(uid);
                if (set) {
                    set.delete(batchUsagePromise);
                    if (set.size === 0) modelUsageInFlightByUser.delete(uid);
                }
            }
            if (modelUsageWrite === batchUsagePromise) modelUsageWrite = null;
            finishUsageWrite();
        }
    }
}

async function pgFlush() {
    if (pgFlushing) return pgFlushing;

    pgFlushing = (async () => {
        try {
            let hasError = false;
            let madeProgress = false;
            // 每个队列本轮最多一批，且并行隔离：审计写入异常不能阻塞 API/MCP/用量队列。
            await Promise.all(Object.keys(pgQueues).map(async queueName => {
                if (pgQueues[queueName].length === 0) return;
                try {
                    const flushed = await pgFlushQueue(queueName);
                    if (flushed > 0) madeProgress = true;
                } catch (err) {
                    hasError = true;
                    logger.warn(
                        { code: err.code, queueName, pending: pgQueues[queueName].length },
                        '[PG] 写入队列刷新失败，稍后重试'
                    );
                }
            }));
            if (criticalRecoveryRequired) {
                const recovered = await recoverCriticalWrites();
                if (recovered > 0) madeProgress = true;
            }
            if (hasError) {
                pgRetryDelayMs = Math.min(PG_MAX_RETRY_DELAY_MS, Math.max(PG_BASE_RETRY_DELAY_MS, pgRetryDelayMs * 2));
                pgSchedule(pgRetryDelayMs);
            } else {
                pgRetryDelayMs = PG_BASE_RETRY_DELAY_MS;
            }
            return { hasError, madeProgress };
        } finally {
            pgFlushing = null;
            const stillPending = Object.values(pgQueues).some(q => q.length > 0);
            if ((stillPending || criticalRecoveryRequired) && !pgFlushTimer) {
                pgSchedule();
            }
        }
    })();

    return pgFlushing;
}

async function pgFlushAll() {
    for (let i = 0; i < 10000; i += 1) {
        if (criticalPending.size > 0) {
            await Promise.all([...criticalPending.values()].map(entry => entry.pending.catch(() => { })));
        }
        if (pgFlushTimer) {
            clearTimeout(pgFlushTimer);
            pgFlushTimer = null;
            pgFlushTimerDelayMs = 0;
        }
        while (pgFlushing) {
            await pgFlushing;
        }
        const remaining = Object.values(pgQueues).reduce((sum, q) => sum + q.length, 0);
        if (remaining === 0 && !criticalRecoveryRequired && criticalPending.size === 0) return;
        const result = await pgFlush();
        while (pgFlushing) {
            await pgFlushing;
        }
        const after = Object.values(pgQueues).reduce((sum, q) => sum + q.length, 0);
        if (after === 0 && !criticalRecoveryRequired && criticalPending.size === 0) return;
        // 若本轮既没有批次成功落库或恢复回补、待写总数又未下降（如数据库不可用），停止自旋防止死循环。
        if (!result?.madeProgress && after >= remaining) return;
    }
}

function pgPendingModelUsageTotal(userId, modelId, datePrefix) {
    const uid = Number(userId);
    const mid = Number(modelId);
    if (!uid || !mid) return 0;
    return pgQueues.modelUsageEvents.reduce((sum, item) => {
        if (Number(item.userId) !== uid || Number(item.modelId) !== mid) return sum;
        if (datePrefix && !String(item.createdAt || '').startsWith(datePrefix)) return sum;
        return sum + Number(item.tokenCount || 0);
    }, 0);
}

function pgQueueStatus() {
    return Object.fromEntries(Object.entries(pgQueues).map(([name, queue]) => [name, queue.length]));
}

function pgQueueDiagnostics() {
    const now = Date.now();
    const pendingByKind = {};
    for (const entry of criticalPending.values()) {
        const group = pendingByKind[entry.queueName] ||= { count: 0, oldest: now };
        group.count++;
        group.oldest = Math.min(group.oldest, entry.enqueuedAt);
    }
    return Object.fromEntries(Object.entries(pgQueues).map(([name, queue]) => {
        const pending = pendingByKind[name], batch = writing.get(name);
        const oldest = Math.min(pending?.oldest ?? now, batch?.enqueuedAt ?? now, queue[0]?.enqueuedAt ?? now);
        const lastFailure = persistenceFailures.get(name);
        return [name, {
            pending: queue.length + (pending?.count || 0) + (batch?.count || 0),
            oldestMs: Math.max(0, now - oldest), dropped: pgQueueDropped[name] || 0, quarantined: pgQueueQuarantined[name] || 0, max: QUEUE_LIMITS[name],
            lastError: pgQueueLastError[name], lastSuccessAt: pgQueueLastSuccessAt[name],
            durable: criticalKinds.has(name), recoveryPending: criticalKinds.has(name) && criticalRecoveryRequired,
            persistenceFailed: name === 'modelUsageEvents' ? usagePersistenceFailure : Boolean(lastFailure && lastFailure >= (Date.parse(pgQueueLastSuccessAt[name]) || 0)),
            lastPersistenceFailureAt: lastFailure ? new Date(lastFailure).toISOString() : null
        }];
    }));
}

// ──────────────────────────────────────────────────────────────────────────
function enqueueAuditLog(item) {
    if (!item || typeof item !== 'object') return;
    const normalized = {
        ...item,
        ipAddress: item.ipAddress || item.ip || item.clientIp || null,
        timestamp: item.timestamp || item.createdAt || item.created_at || getBeijingTimestamp()
    };
    return enqueueCritical('auditLogs', normalized);
}

function enqueueApiCallLog(item) {
    if (!item || typeof item !== 'object') return;
    const normalized = {
        ...item,
        ipAddress: item.ipAddress || item.ip || item.clientIp || null,
        createdAt: item.createdAt || item.timestamp || getBeijingTimestamp()
    };
    return pgEnqueue('apiCallLogs', normalized);
}

function enqueueMcpCallLog(item) {
    return pgEnqueue('mcpCallLogs', item);
}

function enqueueModelUsageEvent(item) {
    const context = require('./request-context').getRequestContext();
    return enqueueCritical('modelUsageEvents', { ...item, auditMeta: { requestId: context.requestId || undefined,
        operationId: context.operationId, runId: context.runId } });
}

/**
 * 触发一次刷新（不保证刷完）
 */
function flushWriteQueue() {
    return pgFlush();
}

/**
 * 刷空全部队列。
 * 返回 Promise —— 需要确保落库的调用方应 await。
 */
function flushAllWrites() {
    return pgFlushAll();
}

function getPendingModelUsageTotal(userId, modelId, datePrefix) {
    return pgPendingModelUsageTotal(userId, modelId, datePrefix);
}

async function readModelUsageSnapshot(readUsage, options = {}) {
    const uid = normalizeUsageUserId(options?.userId);
    for (let attempt = 0; attempt < 8; attempt++) {
        const pendingForScope = [...criticalPending.values()]
            .filter(entry => entry.queueName === 'modelUsageEvents' && (!uid || !entry.userId || entry.userId === uid))
            .map(entry => entry.pending);
        if (pendingForScope.length > 0) await Promise.all(pendingForScope);
        if (criticalRecoveryRequired || usagePersistenceFailure) throw Object.assign(new Error('消费记录尚未确认，请联系管理员检查存储并恢复记录。'), { code: 'MODEL_USAGE_RECOVERING', status: 503 });
        // 当提供 userId 时只等待该用户的在途用量写入并比对用户级版本号，避免高并发下其他用户持续写用量导致自旋 503。
        if (uid) {
            const inFlight = modelUsageInFlightByUser.get(uid);
            if (inFlight && inFlight.size > 0) await Promise.all([...inFlight]);
            const revision = getUserModelUsageRevision(uid);
            const usage = await readUsage();
            const activeAfter = modelUsageInFlightByUser.get(uid);
            if (revision === getUserModelUsageRevision(uid) && (!activeAfter || activeAfter.size === 0)) return usage;
            continue;
        }
        if (modelUsageWrite) await modelUsageWrite;
        const revision = modelUsageRevision;
        const usage = await readUsage();
        if (revision === modelUsageRevision && !modelUsageWrite) return usage;
    }
    throw Object.assign(new Error('模型用量正在持续更新，请稍后重试。'), { code: 'MODEL_USAGE_SNAPSHOT_BUSY', status: 503 });
}

function getQueueStatus() {
    return pgQueueStatus();
}

function getQueueDiagnostics() {
    return pgQueueDiagnostics();
}

module.exports = {
    recoverCriticalWrites,
    enqueueAuditLog,
    enqueueApiCallLog,
    enqueueMcpCallLog,
    enqueueModelUsageEvent,
    flushAllWrites,
    flushWriteQueue,
    getPendingModelUsageTotal,
    readModelUsageSnapshot,
    getQueueStatus,
    getQueueDiagnostics,
};

// 退出前落库
process.once('beforeExit', () => {
    pgFlushAll().catch(err => {
        logger.warn({ err: err.message }, '[PG] 退出时写入队列刷新失败');
    });
});
