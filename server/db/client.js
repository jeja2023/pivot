/**
 * server/db/client.js
 * 统一异步数据库查询接口（PostgreSQL）
 *
 * 用法：
 *   const { query, queryOne, execute, transaction } = require('./client');
 *
 *   const rows  = await query('SELECT * FROM users WHERE status = ?', ['active']);
 *   const row   = await queryOne('SELECT * FROM users WHERE id = ?', [id]);
 *   const count = await execute('UPDATE users SET status = ? WHERE id = ?', ['inactive', id]);
 *   await transaction(async trx => {
 *       await trx.execute('INSERT INTO sessions ...', [...]);
 *       await trx.execute('INSERT INTO messages ...', [...]);
 *   });
 *
 * 占位符兼容：? (参数占位符) 在发送给 PostgreSQL 时自动转换为 $1, $2, ...
 */
const { getPgPool } = require('./pg-connection');
const { getScopedSession } = require('./scoped-session');
const { LruCache } = require('../cache');
const { getRequestContext } = require('../request-context');

const dbHooks = {
    recordSlowSql: null,
    securityJournal: null
};

function registerDbHooks(hooks = {}) {
    if (typeof hooks.recordSlowSql === 'function') dbHooks.recordSlowSql = hooks.recordSlowSql;
    if (hooks.securityJournal && typeof hooks.securityJournal === 'object') {
        dbHooks.securityJournal = hooks.securityJournal;
    }
}

function securityWrite(sql) {
    return /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i.test(String(sql)) && /\b(?:users|analysis_datasets|analysis_data_models|analysis_field_governance|analysis_audit_events|analysis_saved_views|analysis_dashboards|analysis_metric_definitions)\b/i.test(String(sql));
}

const SLOW_SQL_THRESHOLD_MS = Math.max(Number.parseInt(process.env.PIVOT_SLOW_SQL_MS || '500', 10) || 500, 100);

function notifySlowSql(sql, durationMs, params) {
    if (durationMs < SLOW_SQL_THRESHOLD_MS || typeof dbHooks.recordSlowSql !== 'function') return;
    try {
        dbHooks.recordSlowSql(sql, durationMs, params);
    } catch (_) {}
}

async function handleSecurityPendingIn(client) {
    if (dbHooks.securityJournal?.pendingIn) return dbHooks.securityJournal.pendingIn(client);
    return require('../repositories/analysis-security-journal').pendingIn(client);
}

async function handleSecurityCommitted(transactionId) {
    if (dbHooks.securityJournal?.committed) return dbHooks.securityJournal.committed({ transactionId });
    const repo = require('../repositories/analysis-security-journal');
    const shouldEnforce = process.env.DATA_ANALYSIS_MODEL_ENABLED === 'true'
        || Boolean(process.env.DATA_ANALYSIS_SECURITY_JOURNAL_DIR)
        || await repo.enforcement();
    if (!shouldEnforce) return;
    const error = Object.assign(
        new Error('权限变更已在主库生效，权限已收紧，安全记录待持久确认；请勿当作回滚。'),
        { code: 'ANALYSIS_SECURITY_COMMITTED_PENDING', status: 503, applied: true, securityConfirmationPending: true, securityTransactionId: transactionId }
    );
    throw error;
}

async function handleSecurityFence(client, reason) {
    if (dbHooks.securityJournal?.recordFence) return dbHooks.securityJournal.recordFence(client, reason);
    return require('../repositories/analysis-security-journal').close(client, reason);
}

const sqlParamsCache = new LruCache({ max: 2048 });

function getPostgresSql(sql) {
    const raw = String(sql);
    let cached = sqlParamsCache.get(raw);
    if (cached !== undefined) return cached;
    cached = toPostgresParams(raw);
    sqlParamsCache.set(raw, cached);
    return cached;
}

/**
 * 将普通 SQL 语境中的 ? 占位符转换为 PostgreSQL 的 $1, $2, ... 格式。
 * 字符串、标识符、美元引用和注释中的问号必须原样保留。
 */
function toPostgresParams(sql) {
    const source = String(sql);
    let result = '';
    let parameterIndex = 0;
    let state = 'normal';
    let dollarTag = '';
    let blockCommentDepth = 0;

    for (let index = 0; index < source.length; index += 1) {
        const current = source[index];
        const next = source[index + 1];

        if (state === 'single-quote') {
            result += current;
            if (current === '\\' && next) {
                result += next;
                index += 1;
            } else if (current === "'" && next === "'") {
                result += next;
                index += 1;
            } else if (current === "'") {
                state = 'normal';
            }
            continue;
        }

        if (state === 'double-quote') {
            result += current;
            if (current === '"' && next === '"') {
                result += next;
                index += 1;
            } else if (current === '"') {
                state = 'normal';
            }
            continue;
        }

        if (state === 'line-comment') {
            result += current;
            if (current === '\n' || current === '\r') state = 'normal';
            continue;
        }

        if (state === 'block-comment') {
            if (current === '/' && next === '*') {
                result += '/*';
                blockCommentDepth += 1;
                index += 1;
            } else if (current === '*' && next === '/') {
                result += '*/';
                blockCommentDepth -= 1;
                index += 1;
                if (blockCommentDepth === 0) state = 'normal';
            } else {
                result += current;
            }
            continue;
        }

        if (state === 'dollar-quote') {
            if (source.startsWith(dollarTag, index)) {
                result += dollarTag;
                index += dollarTag.length - 1;
                state = 'normal';
                dollarTag = '';
            } else {
                result += current;
            }
            continue;
        }

        if (current === "'") {
            result += current;
            state = 'single-quote';
        } else if (current === '"') {
            result += current;
            state = 'double-quote';
        } else if (current === '-' && next === '-') {
            result += '--';
            state = 'line-comment';
            index += 1;
        } else if (current === '/' && next === '*') {
            result += '/*';
            state = 'block-comment';
            blockCommentDepth = 1;
            index += 1;
        } else if (current === '$') {
            const match = source.slice(index).match(/^(\$\$|\$[A-Za-z_][A-Za-z0-9_]*\$)/);
            if (match) {
                dollarTag = match[1];
                result += dollarTag;
                index += dollarTag.length - 1;
                state = 'dollar-quote';
            } else {
                result += current;
            }
        } else if (current === '?') {
            parameterIndex += 1;
            result += `$${parameterIndex}`;
        } else {
            result += current;
        }
    }

    return result;
}

/**
 * 查询多行
 * @param {string} sql   支持 ? 或 $N 占位符
 * @param {any[]}  params 参数数组
 * @returns {Promise<any[]>}
 */
async function query(sql, params = []) {
    if (!getScopedSession() && securityWrite(sql)) return transaction(trx => trx.query(sql, params));
    const startedAt = Date.now();
    const result = await (getScopedSession() || getPgPool()).query(getPostgresSql(sql), params);
    const duration = Date.now() - startedAt;
    if (duration >= SLOW_SQL_THRESHOLD_MS) {
        notifySlowSql(sql, duration, params);
    }
    return result.rows;
}

async function acquirePgClientWithin(pool, timeoutMs) {
    const safeTimeout = Math.max(1, Math.min(Number(timeoutMs) || 1, 60_000));
    let timer = null;
    let timedOut = false;
    const connection = pool.connect();
    // The connection promise can settle after the local deadline. Attach a
    // handler now so it is never an unhandled rejection, and release a late
    // client immediately rather than silently consuming a pool slot.
    connection.catch(() => {});
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
            timedOut = true;
            const error = new Error(`等待数据库连接超过 ${safeTimeout}ms。`);
            error.code = 'PG_POOL_ACQUIRE_TIMEOUT';
            reject(error);
        }, safeTimeout);
        timer.unref?.();
    });
    try {
        return await Promise.race([connection, deadline]);
    } catch (error) {
        if (timedOut) void connection.then(client => client.release()).catch(() => {});
        throw error;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function normalizeStatementTimeoutMs(timeoutMs) {
    const parsedTimeout = Number.parseInt(timeoutMs, 10);
    return Number.isSafeInteger(parsedTimeout) && parsedTimeout > 0
        ? Math.min(parsedTimeout, 600_000)
        : 0;
}

// PostgreSQL 的人工取消和语句超时共用 57014，只有明确超时才允许执行降级查询或缩批。
function isPgStatementTimeout(error) {
    return error?.code === '57014' && /statement timeout|语句(?:执行)?超时/i.test(error.message);
}

async function applyLocalStatementTimeout(client, safeTimeout) {
    if (safeTimeout <= 0) return;
    // safeTimeout 已归一化为有界正整数，SET LOCAL 仅作用于当前事务，归还连接后不会污染连接池。
    await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);
}

/**
 * Execute one read query with a transaction-local PostgreSQL statement limit.
 *
 * Pool-wide `statement_timeout` protects the database, but optional UI
 * enhancements (such as semantic recall) need a much shorter deadline so
 * their ordinary fallback can still complete before the HTTP watchdog fires.
 * SET LOCAL is scoped to this transaction and cannot leak to another pooled
 * request after the client is released.
 */
async function queryWithStatementTimeout(sql, params = [], timeoutMs = 0) {
    const safeTimeout = normalizeStatementTimeoutMs(timeoutMs);
    if (!safeTimeout) return await query(sql, params);
    if (getScopedSession()) throw new Error('持锁任务不支持独立超时查询。');

    const startedAt = Date.now();
    // Optional UI enrichment must not queue behind a saturated pool for the
    // same duration as its query budget. Leave the request enough time to run
    // its safe fallback and return a normal response.
    const client = await acquirePgClientWithin(getPgPool(), Math.min(safeTimeout, 1_000));
    let transactionOpen = false;
    let releaseError = null;
    try {
        await client.query('BEGIN');
        transactionOpen = true;
        // 连接池等待和开启事务已消耗本次读取的预算。
        const remaining = safeTimeout - (Date.now() - startedAt);
        if (remaining <= 0) throw Object.assign(new Error('数据库读取等待超时，请稍后重试。'), { code: 'PG_POOL_ACQUIRE_TIMEOUT' });
        await applyLocalStatementTimeout(client, remaining);
        const result = await client.query(getPostgresSql(sql), params);
        await client.query('COMMIT');
        transactionOpen = false;
        return result.rows;
    } catch (error) {
        if (transactionOpen) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                releaseError = rollbackError;
            }
        }
        throw error;
    } finally {
        const duration = Date.now() - startedAt;
        if (duration >= SLOW_SQL_THRESHOLD_MS) notifySlowSql(sql, duration, params);
        // Do not allow a client with a failed rollback to contaminate the pool.
        client.release(releaseError || undefined);
    }
}

/**
 * 查询单行（无结果返回 null）
 * @param {string} sql
 * @param {any[]}  params
 * @returns {Promise<any|null>}
 */
async function queryOne(sql, params = []) {
    const rows = await query(sql, params);
    return rows[0] ?? null;
}

/**
 * 执行写操作（INSERT / UPDATE / DELETE），返回影响行数
 * @param {string} sql
 * @param {any[]}  params
 * @returns {Promise<number>}
 */
async function execute(sql, params = []) {
    if (!getScopedSession() && securityWrite(sql)) return transaction(trx => trx.execute(sql, params));
    const startedAt = Date.now();
    const result = await (getScopedSession() || getPgPool()).query(getPostgresSql(sql), params);
    const duration = Date.now() - startedAt;
    if (duration >= SLOW_SQL_THRESHOLD_MS) {
        notifySlowSql(sql, duration, params);
    }
    return result.rowCount ?? 0;
}

/**
 * 事务执行
 * @param {(trx: {query, queryOne, execute}) => Promise<any>} fn
 * @param {{ statementTimeoutMs?: number }} [options] 事务级选项（可覆盖当前事务 statement_timeout）
 * @returns {Promise<any>}
 */
async function transaction(fn, options = {}) {
    if (getScopedSession()) throw new Error('持锁任务不支持独立数据库事务。');
    const safeTimeout = normalizeStatementTimeoutMs(options?.statementTimeoutMs);
    const client = await getPgPool().connect();
    let releaseError = null;
    let committed = false, securityChanged = false, securityActorSet = false;
    const markSecurityWrite = async sql => {
        if (!securityWrite(sql)) return;
        securityChanged = true;
        if (securityActorSet) return;
        const context = getRequestContext();
        await client.query("SELECT set_config('pivot.actor_id',$1,true),set_config('pivot.request_id',$2,true)", [String(context.userId || ''), String(context.requestId || '').slice(0, 200)]);
        securityActorSet = true;
    };
    // 事务期间连接仍由调用方持有，断连事件不能交给空闲池监听器处理，否则会成为未捕获异常。
    const connectionError = error => { releaseError = error; };
    client.on('error', connectionError);
    try {
        await client.query('BEGIN');
        await applyLocalStatementTimeout(client, safeTimeout);
        const trx = {
            query: async (sql, params = []) => {
                await markSecurityWrite(sql);
                const startedAt = Date.now();
                const result = await client.query(getPostgresSql(sql), params);
                const duration = Date.now() - startedAt;
                if (duration >= SLOW_SQL_THRESHOLD_MS) {
                    notifySlowSql(sql, duration, params);
                }
                return result.rows;
            },
            queryOne: async (sql, params = []) => {
                await markSecurityWrite(sql);
                const startedAt = Date.now();
                const result = await client.query(getPostgresSql(sql), params);
                const duration = Date.now() - startedAt;
                if (duration >= SLOW_SQL_THRESHOLD_MS) {
                    notifySlowSql(sql, duration, params);
                }
                return result.rows[0] ?? null;
            },
            execute: async (sql, params = []) => {
                await markSecurityWrite(sql);
                const startedAt = Date.now();
                const result = await client.query(getPostgresSql(sql), params);
                const duration = Date.now() - startedAt;
                if (duration >= SLOW_SQL_THRESHOLD_MS) {
                    notifySlowSql(sql, duration, params);
                }
                return result.rowCount ?? 0;
            },
        };
        const result = await fn(trx);
        if (securityChanged) securityChanged = await handleSecurityPendingIn(client);
        await client.query('COMMIT');
        committed = true;
        // 在确认独立副本前释放连接；已提交的主库变更绝不能因为副本错误而回滚。

        client.release(releaseError || undefined);
        client.removeListener('error', connectionError);
        if (securityChanged) await handleSecurityCommitted(securityChanged);
        return result;
    } catch (err) {
        // 回滚本身可能再次失败（连接已断、statement_timeout 触发、事务已中断）。
        // 此时连接可能仍停在未结束的事务里：若无参数 release()，pg-pool 会把它放回
        // 空闲池（pg-pool/index.js:392 仅在传入 err 时才 _remove），后续使用者都会拿到
        // "current transaction is aborted"，坏连接逐个累积直到池被占满——表现为全站
        // 接口不可用且只有重启进程才能恢复。所以回滚失败必须让连接池销毁该连接。
        if (!committed) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                releaseError = rollbackError;
            }
            if (err.securityFenceReason && !releaseError) await handleSecurityFence(client, err.securityFenceReason);
        }
        throw err;
    } finally {
        // 传入错误 => pg-pool 销毁连接；无错误 => 正常归还。
        if (!committed) {
            client.release(releaseError || undefined);
            client.removeListener('error', connectionError);
        }
    }
}

module.exports = {
    query,
    isPgStatementTimeout,
    queryWithStatementTimeout,
    queryOne,
    execute,
    transaction,
    toPostgresParams,
    registerDbHooks,
    // 向后兼容导出
    pgQuery: query,
    pgQueryOne: queryOne,
    pgExecute: execute,
    pgTransaction: transaction
};
