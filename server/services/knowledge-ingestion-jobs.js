'use strict';

// 可恢复的知识库索引任务队列。
//
// 队列状态只存在数据库中，进程内 worker 只负责争抢带租约的任务。因此服务
// 重启和多实例部署不会丢失任务，也不会因为每个实例各自维护 Map/Set 而重复索引。
const crypto = require('crypto');
const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { logger: defaultLogger } = require('../logger');
const { getPgPoolSnapshot } = require('./runtime-diagnostics');
const { createDatabasePoll, connectionFailure } = require('./database-poll');

const ACTIVE_STATUSES = Object.freeze(['queued', 'running', 'retry_wait', 'paused']);
const CLAIMABLE_STATUSES = Object.freeze(['queued', 'retry_wait']);
const TERMINAL_STATUSES = Object.freeze(['completed', 'failed', 'cancelled']);

function normalizePositiveInt(value, fallback = null, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
    return Math.min(parsed, max);
}

function normalizePriority(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(-100, Math.min(parsed, 100));
}

function normalizeWorkerId(value) {
    const source = String(value || '').trim().replace(/[^A-Za-z0-9._:-]/g, '');
    return source.slice(0, 120) || `knowledge-worker-${process.pid}`;
}

function parseJson(value, fallback = {}) {
    if (value && typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(String(value || ''));
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (_) {
        return fallback;
    }
}

function normalizeJob(row) {
    if (!row) return null;
    return {
        ...row,
        id: Number(row.id),
        docId: Number(row.doc_id),
        userId: Number(row.user_id),
        reindexRunId: normalizePositiveInt(row.reindex_run_id),
        sourceId: normalizePositiveInt(row.source_id),
        documentId: normalizePositiveInt(row.document_id),
        versionId: normalizePositiveInt(row.version_id),
        priority: Number(row.priority || 0),
        attempts: Number(row.attempts || 0),
        maxAttempts: Number(row.max_attempts || 0),
        payload: parseJson(row.payload_json, {}),
        errorCode: String(row.error_code || ''),
        errorMessage: String(row.error_message || '')
    };
}

function retryDelayMs(attempts) {
    const exponential = Math.max(1, Math.pow(2, Math.max(0, Number(attempts || 1) - 1))) * 1000;
    // 最多 15 分钟，避免临时依赖故障导致高频重试和日志风暴。
    return Math.min(exponential, 15 * 60 * 1000);
}

function retryTimestamp(now, attempts) {
    // 兼容无时区后缀的北京时间字符串（如 '2026-12-10 19:44:13'），避免 TZ=UTC 环境产生 +8 小时偏移。
    let baseMs = Date.now();
    if (typeof now === 'number' && Number.isFinite(now)) {
        baseMs = now;
    } else if (now instanceof Date && !Number.isNaN(now.getTime())) {
        baseMs = now.getTime();
    } else if (typeof now === 'string' && now.trim()) {
        const text = now.trim();
        const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/i.test(text)
            ? `${text.replace(' ', 'T')}+08:00`
            : text;
        const parsed = new Date(normalized).getTime();
        if (Number.isFinite(parsed)) baseMs = parsed;
    }
    return getBeijingTimestamp(new Date(baseMs + retryDelayMs(attempts)));
}

function createKnowledgeIngestionQueue(deps = {}) {
    const queryFn = deps.query || query;
    const queryOneFn = deps.queryOne || queryOne;
    const executeFn = deps.execute || execute;
    const transactionFn = deps.transaction || transaction;
    const now = deps.now || getBeijingTimestamp;
    const randomUuid = deps.randomUUID || crypto.randomUUID;

    async function findActiveJob(docId, jobType = 'index') {
        const row = await queryOneFn(`
            SELECT *
            FROM knowledge_ingestion_jobs
            WHERE doc_id = ?
              AND job_type = ?
              AND status IN ('queued', 'running', 'retry_wait', 'paused')
            ORDER BY priority DESC, id ASC
            LIMIT 1
        `, [docId, jobType]);
        return normalizeJob(row);
    }

    async function enqueue({
        docId,
        userId,
        sourceId = null,
        documentId = null,
        versionId = null,
        reindexRunId = null,
        jobType = 'index',
        priority = 0,
        maxAttempts = 5,
        payload = {},
        force = false
    } = {}) {
        const normalizedDocId = normalizePositiveInt(docId);
        const normalizedUserId = normalizePositiveInt(userId);
        if (!normalizedDocId || !normalizedUserId) {
            return { started: false, reason: 'invalid_job_target', job: null };
        }
        const safeType = String(jobType || 'index').trim().slice(0, 40) || 'index';
        const safePriority = normalizePriority(priority);
        const serializedPayload = JSON.stringify(payload && typeof payload === 'object' ? payload : {});
        const active = await findActiveJob(normalizedDocId, safeType);
        if (active) {
            // 批次之间以及批次与上传、续处理之间不能接管对方的重试任务。
            if (force === true && active.status === 'retry_wait' && !active.reindexRunId && !reindexRunId) {
                const timestamp = now();
                const resetRow = await queryOneFn(`
                    UPDATE knowledge_ingestion_jobs
                    SET status = 'queued', stage = 'queued', next_retry_at = NULL,
                        attempts = 0, priority = ?, payload_json = ?,
                        error_code = '', error_message = '', updated_at = ?
                    WHERE id = ? AND status = 'retry_wait' AND reindex_run_id IS NULL
                    RETURNING *
                `, [safePriority, serializedPayload, timestamp, active.id]);
                if (resetRow) return { started: true, reason: 'requeued', job: normalizeJob(resetRow) };
            }
            return { started: false, reason: 'already_processing', job: active };
        }

        const timestamp = now();
        const key = `${safeType}:${normalizedDocId}:${randomUuid()}`;
        const row = await queryOneFn(`
            INSERT INTO knowledge_ingestion_jobs (
                doc_id, user_id, source_id, document_id, version_id, job_type, stage,
                status, priority, attempts, max_attempts, idempotency_key, payload_json,
                created_at, updated_at, reindex_run_id
            ) VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', ?, 0, ?, ?, ?, ?, ?, ?)
            ON CONFLICT DO NOTHING
            RETURNING *
        `, [
            normalizedDocId,
            normalizedUserId,
            normalizePositiveInt(sourceId),
            normalizePositiveInt(documentId),
            normalizePositiveInt(versionId),
            safeType,
            safePriority,
            normalizePositiveInt(maxAttempts, 5, 20),
            key,
            serializedPayload,
            timestamp,
            timestamp,
            normalizePositiveInt(reindexRunId)
        ]);
        if (row) return { started: true, reason: 'queued', job: normalizeJob(row) };

        // 并发请求可能在上方 active 查询后插入。唯一活动任务索引会挡住
        // 第二个插入，此时返回已有任务，保证 API 幂等。
        const concurrent = await findActiveJob(normalizedDocId, safeType);
        return { started: false, reason: concurrent ? 'already_processing' : 'enqueue_conflict', job: concurrent };
    }

    async function claimNext({ workerId, leaseSeconds = 120 } = {}) {
        const safeWorkerId = normalizeWorkerId(workerId);
        const safeLeaseSeconds = Math.max(15, Math.min(Number.parseInt(leaseSeconds, 10) || 120, 3600));
        return await transactionFn(async trx => {
            const currentTime = now();
            const row = await trx.queryOne(`
                SELECT *
                FROM knowledge_ingestion_jobs
                WHERE status IN ('queued', 'retry_wait')
                  AND (next_retry_at IS NULL OR next_retry_at <= ?)
                ORDER BY priority DESC, created_at ASC, id ASC
                FOR UPDATE SKIP LOCKED
                LIMIT 1
            `, [currentTime]);
            if (!row) return null;
            const job = normalizeJob(row);
            const changed = await trx.execute(`
                UPDATE knowledge_ingestion_jobs
                SET status = 'running', stage = CASE WHEN stage = 'queued' THEN 'claimed' ELSE stage END,
                    attempts = attempts + 1, locked_by = ?, locked_at = ?, updated_at = ?,
                    error_code = '', error_message = ''
                WHERE id = ? AND status IN ('queued', 'retry_wait')
            `, [safeWorkerId, currentTime, currentTime, job.id]);
            if (Number(changed || 0) !== 1) return null;
            return {
                ...job,
                status: 'running',
                stage: job.stage === 'queued' ? 'claimed' : job.stage,
                attempts: job.attempts + 1,
                locked_by: safeWorkerId,
                locked_at: currentTime,
                leaseSeconds: safeLeaseSeconds
            };
        });
    }

    async function updateStage(jobId, stage, { workerId, attempts } = {}) {
        const id = normalizePositiveInt(jobId);
        const safeStage = String(stage || '').trim().slice(0, 50);
        const attempt = normalizePositiveInt(attempts);
        if (!id || !safeStage || !workerId || !attempt) return false;
        const changed = await executeFn(`
            UPDATE knowledge_ingestion_jobs
            SET stage = ?, updated_at = ?
            WHERE id = ? AND status = 'running' AND locked_by = ? AND attempts = ?
        `, [safeStage, now(), id, normalizeWorkerId(workerId), attempt]);
        return Number(changed || 0) > 0;
    }

    async function renewLease(jobId, workerId, attempts, progressPayload = null) {
        const id = normalizePositiveInt(jobId);
        const safeWorkerId = normalizeWorkerId(workerId);
        const attempt = normalizePositiveInt(attempts);
        if (!id || !workerId || !attempt) return false;
        // 发布或撤销已锁住任务时不占用第二条连接等锁。只在可见的租约已失效时取消工作。
        const row = await queryOneFn(`
            WITH candidate AS (
                SELECT id FROM knowledge_ingestion_jobs
                WHERE id = ? AND status = 'running' AND locked_by = ? AND attempts = ?
                FOR UPDATE SKIP LOCKED
            ), renewed AS (
                UPDATE knowledge_ingestion_jobs j SET locked_at = ?, updated_at = ?,
                    payload_json = COALESCE(?, j.payload_json)
                FROM candidate WHERE j.id = candidate.id RETURNING j.id
            )
            SELECT EXISTS (SELECT 1 FROM renewed) OR EXISTS (
                SELECT 1 FROM knowledge_ingestion_jobs
                WHERE id = ? AND status = 'running' AND locked_by = ? AND attempts = ?
            ) AS held
        `, [id, safeWorkerId, attempt, now(), now(), progressPayload, id, safeWorkerId, attempt]);
        return row?.held === true;
    }

    async function complete(jobId, { stage = 'published', payload = null, workerId, attempts } = {}) {
        const id = normalizePositiveInt(jobId);
        const attempt = normalizePositiveInt(attempts);
        if (!id || !workerId || !attempt) return false;
        const timestamp = now();
        const changed = await executeFn(`
            UPDATE knowledge_ingestion_jobs
            SET status = 'completed', stage = ?, payload_json = COALESCE(?, payload_json),
                completed_at = ?, locked_by = '', locked_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'running' AND locked_by = ? AND attempts = ?
        `, [
            String(stage || 'published').slice(0, 50),
            payload && typeof payload === 'object' ? JSON.stringify(payload) : null,
            timestamp,
            timestamp,
            id, normalizeWorkerId(workerId), attempt
        ]);
        return Number(changed || 0) > 0;
    }

    async function fail(job, error, { retryable = true, stage = 'failed' } = {}) {
        const normalized = normalizeJob(job);
        if (!normalized?.id || !normalized.locked_by || !normalized.attempts) return { status: 'missing', retryAt: null };
        const timestamp = now();
        const code = String(error?.code || error?.name || 'KNOWLEDGE_INGESTION_FAILED').slice(0, 80);
        const message = String(error?.message || error || '知识库索引失败').slice(0, 1500);
        const willRetry = retryable && normalized.attempts < normalized.maxAttempts;
        const nextRetryAt = willRetry ? retryTimestamp(timestamp, normalized.attempts) : null;
        const status = willRetry ? 'retry_wait' : 'failed';
        const changed = await executeFn(`
            UPDATE knowledge_ingestion_jobs
            SET status = ?, stage = ?, next_retry_at = ?, locked_by = '', locked_at = NULL,
                error_code = ?, error_message = ?, updated_at = ?
            WHERE id = ? AND status = 'running' AND locked_by = ? AND attempts = ?
        `, [status, String(stage || 'failed').slice(0, 50), nextRetryAt, code, message, timestamp, normalized.id, normalizeWorkerId(normalized.locked_by), normalized.attempts]);
        return {
            status: Number(changed || 0) > 0 ? status : 'unchanged',
            retryAt: nextRetryAt,
            attempts: normalized.attempts,
            maxAttempts: normalized.maxAttempts
        };
    }

    async function recoverExpiredLeases({ leaseSeconds = 120, limit = 200 } = {}) {
        const safeLeaseSeconds = Math.max(15, Math.min(Number.parseInt(leaseSeconds, 10) || 120, 3600));
        const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 200, 2000));
        let requeued = 0;
        let failed = 0;
        const scanned = await transactionFn(async trx => {
            const rows = await trx.query(`
                SELECT id, attempts, max_attempts
                FROM knowledge_ingestion_jobs
                WHERE status = 'running'
                  AND locked_at < ((now() AT TIME ZONE 'Asia/Shanghai') - (?::text || ' seconds')::interval)
                ORDER BY locked_at ASC
                LIMIT ?
                FOR UPDATE SKIP LOCKED
            `, [safeLeaseSeconds, safeLimit]);
            for (const row of rows || []) {
                const attempts = Number(row.attempts || 0);
                const maxAttempts = Number(row.max_attempts || 0);
                const retry = attempts < maxAttempts;
                const status = retry ? 'retry_wait' : 'failed';
                const timestamp = now();
                const changed = await trx.execute(`
                    UPDATE knowledge_ingestion_jobs
                    SET status = ?, stage = ?, next_retry_at = ?, locked_by = '', locked_at = NULL,
                        error_code = 'KNOWLEDGE_JOB_LEASE_EXPIRED',
                        error_message = '索引 Worker 租约已过期，任务已由系统恢复。', updated_at = ?
                    WHERE id = ? AND status = 'running'
                `, [
                    status,
                    retry ? 'queued' : 'failed',
                    retry ? retryTimestamp(timestamp, attempts) : null,
                    timestamp,
                    row.id
                ]);
                if (Number(changed || 0) > 0) {
                    if (retry) requeued += 1;
                    else failed += 1;
                }
            }
            return (rows || []).length;
        });
        return { scanned, requeued, failed };
    }

    async function cancelQueuedForDocument(docId, userId = null, options = {}) {
        const normalizedDocId = normalizePositiveInt(docId);
        if (!normalizedDocId) return 0;
        const exec = typeof options.execute === 'function' ? options.execute : executeFn;
        const timestamp = now();
        const params = [timestamp, timestamp, normalizedDocId];
        let ownerSql = '';
        if (normalizePositiveInt(userId)) {
            ownerSql = ' AND user_id = ?';
            params.push(normalizePositiveInt(userId));
        }
        const changed = await exec(`
            UPDATE knowledge_ingestion_jobs
            SET status = 'cancelled', stage = 'cancelled', locked_by = '', locked_at = NULL,
                next_retry_at = NULL, completed_at = ?, updated_at = ?
            WHERE doc_id = ? AND status IN ('queued', 'running', 'retry_wait', 'paused')${ownerSql}
        `, params);
        return Number(changed || 0);
    }

    async function cancelQueuedForDocuments(docIds = [], options = {}) {
        const normalizedIds = [...new Set((Array.isArray(docIds) ? docIds : []).map(id => normalizePositiveInt(id)).filter(Boolean))];
        if (normalizedIds.length === 0) return 0;
        const exec = typeof options.execute === 'function' ? options.execute : executeFn;
        const timestamp = now();
        const changed = await exec(`
            UPDATE knowledge_ingestion_jobs
            SET status = 'cancelled', stage = 'cancelled', locked_by = '', locked_at = NULL,
                next_retry_at = NULL, completed_at = ?, updated_at = ?
            WHERE doc_id = ANY(?::bigint[]) AND status IN ('queued', 'running', 'retry_wait', 'paused')
        `, [timestamp, timestamp, normalizedIds]);
        return Number(changed || 0);
    }

    async function getStatus(userId = null, { activeOnly = false } = {}) {
        const normalizedUserId = normalizePositiveInt(userId);
        const params = normalizedUserId ? [normalizedUserId] : [];
        const filters = normalizedUserId ? ['user_id = ?'] : [];
        if (activeOnly) filters.push("status IN ('queued', 'running', 'retry_wait', 'paused')");
        const rows = await queryFn(`
            SELECT status, COUNT(*) AS count
            FROM knowledge_ingestion_jobs
            ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
            GROUP BY status
        `, params);
        const totals = Object.fromEntries((rows || []).map(row => [row.status, Number(row.count || 0)]));
        const active = ACTIVE_STATUSES.reduce((sum, status) => sum + Number(totals[status] || 0), 0);
        const queued = Number(totals.queued || 0) + Number(totals.retry_wait || 0);
        return {
            active,
            running: Number(totals.running || 0),
            pending: queued,
            retryWaiting: Number(totals.retry_wait || 0),
            ...(activeOnly ? {} : {
                completed: Number(totals.completed || 0),
                failed: Number(totals.failed || 0),
                cancelled: Number(totals.cancelled || 0)
            }),
            statuses: totals
        };
    }

    return {
        ACTIVE_STATUSES,
        CLAIMABLE_STATUSES,
        TERMINAL_STATUSES,
        cancelQueuedForDocument,
        cancelQueuedForDocuments,
        claimNext,
        complete,
        enqueue,
        fail,
        findActiveJob,
        getStatus,
        recoverExpiredLeases,
        renewLease,
        updateStage
    };
}

function createKnowledgeIngestionWorker({
    queue = createKnowledgeIngestionQueue(),
    processJob,
    getConcurrency = () => 1,
    poolSnapshot = getPgPoolSnapshot,
    workerId = `knowledge-worker-${process.pid}`,
    pollIntervalMs = 1000,
    leaseSeconds = 120,
    logger = defaultLogger,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval
} = {}) {
    if (typeof processJob !== 'function') throw new TypeError('知识库索引 Worker 必须提供 processJob(job)');
    let started = false;
    let running = 0;
    let timer = null;
    let shutdownRequested = false;
    let startupTask = null;
    const inFlight = new Set();

    function track(promise) {
        inFlight.add(promise);
        promise.then(() => inFlight.delete(promise), () => inFlight.delete(promise));
        return promise;
    }

    const safePollMs = Math.max(250, Number(pollIntervalMs) || 1000);
    const recovery = createDatabasePoll(() => queue.recoverExpiredLeases({ leaseSeconds }),
        (error, info) => logger.warn({ err: error.message, ...info }, '知识库索引任务租约恢复失败'), poolSnapshot, {
            idleBackoff: { baseMs: Math.max(safePollMs * 2, 5000), maxMs: 30000, idleThreshold: 2, isIdle: res => !res || (typeof res === 'object' && !res.recovered && !res.length) }
        });
    const claims = createDatabasePoll(drainWork,
        (error, info) => logger.warn({ err: error.message, ...info }, '知识库索引 Worker 领取任务失败'), poolSnapshot, {
            idleBackoff: { baseMs: safePollMs, maxMs: 10000, idleThreshold: 2, isIdle: count => !count }
        });

    const maxConcurrency = () => Math.max(1, Math.min(Number.parseInt(getConcurrency(), 10) || 1, 64));

    async function runJob(job) {
        const controller = new AbortController();
        const signal = controller.signal;
        const heartbeatMs = job.reindexRunId ? 2000 : 5000;
        let renewing = false;
        // 进度随租约心跳持久化，普通上传和重建共享页数，保留原任务控制参数。
        let progressPayload = null;
        let ocrProgress;
        function report(percent) {
            progressPayload = JSON.stringify({
                ...job.payload, ocrProgress,
                ...(job.reindexRunId ? { reindexProgress: { attempt: job.attempts, percent } } : {})
            });
        }
        const onOcrProgress = ({ processed, total, retry }) => {
            ocrProgress = { attempt: job.attempts, processed, total, retry };
            report(Math.floor(70 * processed / total));
        };
        const onIndexProgress = percent => {
            if (ocrProgress) {
                ocrProgress.indexPercent = percent;
                report(70 + Math.floor(percent * 0.3));
            } else if (job.reindexRunId) report(percent);
        };
        const heartbeat = setIntervalFn(() => {
            if (renewing) return;
            renewing = true;
            void track(queue.renewLease(job.id, workerId, job.attempts, progressPayload).then(held => {
                if (!held) controller.abort(Object.assign(new Error('索引任务已停止。'), { code: 'KNOWLEDGE_JOB_LEASE_LOST' }));
            }).catch(error => logger.warn({ err: error.message, jobId: job.id, ...connectionFailure(error, poolSnapshot) }, '知识库索引任务租约续期失败'))
                .finally(() => { renewing = false; }));
        }, heartbeatMs);
        heartbeat?.unref?.();
        try {
            if (!await queue.updateStage(job.id, 'indexing', { workerId, attempts: job.attempts })) return;
            // 撤销租约后即使底层解析器不响应取消，也要让出并发名额。迟到写入仍须通过事务租约校验。
            if (signal.aborted) return;
            const stopped = new Promise(resolve => {
                signal.addEventListener('abort', () => resolve(null), { once: true });
            });
            const result = await Promise.race([processJob(job, { signal, onIndexProgress, onOcrProgress }), stopped]);
            if (signal.aborted || result?.completedInTransaction) return;
            await queue.complete(job.id, { stage: result?.stage || 'published', payload: result || {}, workerId, attempts: job.attempts });
        } catch (error) {
            if (signal.aborted || error?.code === 'KNOWLEDGE_JOB_LEASE_LOST') return;
            const failure = await queue.fail(job, error, { retryable: error?.retryable !== false });
            logger.warn({
                err: error?.message,
                code: error?.code,
                jobId: job.id,
                docId: job.docId,
                stageId: error?.stageId,
                phase: error?.indexPhase || '',
                step: error?.indexStep,
                chunkIndex: error?.chunkIndex,
                batchSize: error?.batchSize,
                attempts: failure.attempts,
                maxAttempts: failure.maxAttempts,
                status: failure.status,
                retryAt: failure.retryAt
            }, '知识库持久化索引任务执行失败');
        } finally {
            clearIntervalFn(heartbeat);
            running = Math.max(0, running - 1);
            kick().catch(error => logger.warn({ err: error.message, jobId: job.id }, '知识库索引任务后续调度失败'));
        }
    }

    async function drainWork() {
        let claimed = 0;
        while (started && running < maxConcurrency() && recovery.ready({ ignoreIdle: true })) {
            const job = await queue.claimNext({ workerId, leaseSeconds });
            if (!job) break;
            claimed += 1;
            running += 1;
            track(runJob(job).catch(error => logger.warn({ err: error.message, jobId: job.id }, '知识库索引任务执行出现未处理错误')));
        }
        return claimed;
    }

    async function kick() {
        claims.wake();
        if (started && recovery.ready({ ignoreIdle: true })) await claims.tick({ force: true });
    }

    function start() {
        if (started || shutdownRequested) return Promise.resolve(getRuntimeStatus());
        started = true;
        const task = (async () => {
            await recovery.tick({ startup: true });
            if (!started || shutdownRequested) return getRuntimeStatus();
            timer = setIntervalFn(() => {
                if (!started) return;
                void recovery.tick();
                void claims.tick();
            }, Math.max(250, Number(pollIntervalMs) || 1000));
            timer?.unref?.();
            await kick();
            return getRuntimeStatus();
        })().catch(error => { started = false; if (timer) clearIntervalFn(timer); timer = null; throw error; });
        startupTask = task;
        task.then(() => { if (startupTask === task) startupTask = null; }, () => { if (startupTask === task) startupTask = null; });
        return task;
    }

    async function stop() {
        started = false;
        if (timer) clearIntervalFn(timer);
        timer = null;
        await Promise.allSettled([startupTask, claims.pending(), recovery.pending()].filter(Boolean));
        while (inFlight.size) await Promise.allSettled([...inFlight]);
    }

    async function shutdown() { shutdownRequested = true; await stop(); }

    function getRuntimeStatus() {
        return { started, running, maxConcurrent: maxConcurrency(), workerId: normalizeWorkerId(workerId) };
    }

    return { getRuntimeStatus, kick, start, stop, shutdown };
}

module.exports = {
    ACTIVE_STATUSES,
    TERMINAL_STATUSES,
    createKnowledgeIngestionQueue,
    createKnowledgeIngestionWorker,
    retryDelayMs
};
