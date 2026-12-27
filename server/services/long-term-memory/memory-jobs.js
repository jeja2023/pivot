const { randomUUID } = require('node:crypto');
const { logger } = require('../../logger');
const { query, queryOne, execute, transaction } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const { KeyedConcurrencyGuard } = require('../concurrency');
const { getAccessibleModelAsync } = require('../models');
const {
    MEMORY_JOB_STATUS,
    DEFAULT_MEMORY_JOB_MAX_ATTEMPTS,
    MEMORY_JOB_STALE_LOCK_MINUTES,
    DEFAULT_COMPLETED_JOB_RETENTION_DAYS,
    normalizeScopeReference,
    normalizeSourceMessageIds,
    parseJsonArray
} = require('./memory-utils');
const { serializeMemoryJob, buildMemoryJobDedupeKey } = require('./memory-serialization');
const { assertMemoryWriteGate, lockMemoryGateState } = require('./memory-gate');
const { getMemoryPolicy } = require('../memory-governance');

const extractionGuard = new KeyedConcurrencyGuard({
    maxConcurrent: Math.max(1, Number.parseInt(process.env.LONG_TERM_MEMORY_EXTRACTION_MAX_CONCURRENT, 10) || 2)
});

let runMemoryExtractionHandler = null;

function setRunMemoryExtractionHandler(handler) {
    runMemoryExtractionHandler = handler;
}

async function cancelMemoryExtractionJobs(userId, options = {}, deps = {}) {
    const now = getBeijingTimestamp();
    const where = ['user_id = ?', 'status = ?'];
    const params = [Number(userId), MEMORY_JOB_STATUS.queued];
    const sessionId = normalizeScopeReference(options.sessionId || options.session_id);
    const messageIds = normalizeSourceMessageIds(options.messageIds || options.message_ids, Infinity);
    if (sessionId) {
        where.push('session_id = ?');
        params.push(sessionId);
    }
    if (messageIds.length) {
        where.push(`EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(
                CASE
                    WHEN message_ids IS NULL THEN '[]'::jsonb
                    WHEN message_ids::text = '' THEN '[]'::jsonb
                    ELSE message_ids::jsonb
                END
            ) AS source_message(message_id)
            WHERE source_message.message_id = ANY(?::text[])
        )`);
        params.push(messageIds.map(String));
    }
    const changes = await (deps.execute || execute)(`
        UPDATE memory_extraction_jobs
        SET status = ?, locked_at = NULL, last_error = ?, completed_at = ?, updated_at = ?
        WHERE ${where.join(' AND ')}
    `, [MEMORY_JOB_STATUS.skipped, String(options.reason || 'MEMORY_REVOKED').slice(0, 100), now, now, ...params]);
    return { cancelled: changes };
}

async function enqueueMemoryExtractionJob({ userId, sessionId, projectId = '', messageIds = [], modelId = null } = {}) {
    const normalizedUser = Number(userId);
    if (!Number.isSafeInteger(normalizedUser) || normalizedUser <= 0) {
        return { queued: false, reason: 'missing_context' };
    }
    const gate = await assertMemoryWriteGate(normalizedUser);
    if (!gate.allowed) {
        return { queued: false, reason: gate.reason || 'disabled' };
    }
    const normalizedSessionId = normalizeScopeReference(sessionId);
    const normalizedIds = normalizeSourceMessageIds(messageIds);
    if (normalizedIds.length === 0) {
        return { queued: false, reason: 'missing_context' };
    }
    const dedupeKey = buildMemoryJobDedupeKey(normalizedUser, normalizedSessionId, normalizedIds);
    return transaction(async trx => {
        const current = await lockMemoryGateState(normalizedUser, trx);
        if (!current.enabled || current.revision !== gate.gate.revision) return { queued: false, reason: 'memory_revision_changed' };
        const existing = await trx.queryOne(`
            SELECT *
            FROM memory_extraction_jobs
            WHERE user_id = ? AND dedupe_key = ? AND memory_revision = ?
              AND status IN (?, ?)
            ORDER BY id DESC
            LIMIT 1
        `, [normalizedUser, dedupeKey, current.revision, MEMORY_JOB_STATUS.queued, MEMORY_JOB_STATUS.running]);
        if (existing) {
            return {
                queued: true,
                deduped: true,
                job: serializeMemoryJob(existing),
                messageIds: normalizedIds
            };
        }
        const now = getBeijingTimestamp();
        const payload = JSON.stringify(normalizedIds);
        const model = modelId ? String(modelId).slice(0, 80) : null;
        const inserted = await trx.queryOne(`
            INSERT INTO memory_extraction_jobs (
                user_id, session_id, project_id, message_ids, dedupe_key, model_id, memory_revision, status, attempts, max_attempts, next_run_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
            RETURNING *
        `, [
            normalizedUser,
            normalizedSessionId,
            normalizeScopeReference(projectId),
            payload,
            dedupeKey,
            model,
            gate.gate.revision,
            MEMORY_JOB_STATUS.queued,
            DEFAULT_MEMORY_JOB_MAX_ATTEMPTS,
            now,
            now,
            now
        ]);
        return {
            queued: true,
            job: serializeMemoryJob(inserted),
            messageIds: normalizedIds
        };
    });
}

async function resolveMemoryJobUser(row) {
    if (!row?.user_id) return null;
    return (await queryOne('SELECT id, username, nickname, unit, role FROM users WHERE id = ?', [row.user_id])) || { id: row.user_id };
}

async function resolveMemoryJobModel(row, user) {
    if (!user?.id) return null;
    try {
        return await getAccessibleModelAsync(user, row.model_id || null);
    } catch (_) {
        return null;
    }
}

function triggerMemoryExtractionWorker() {
    setImmediate(() => {
        processMemoryExtractionJobs()
            .catch(error => logger.warn({ code: error.code }, '记忆抽取队列暂不可用，稍后重试'));
    });
}

async function scheduleMemoryExtraction({ userId, sessionId, projectId = '', messageIds = [], user = null, modelCfg = null, triggerWorker = true } = {}) {
    const policy = await getMemoryPolicy(user?.id || userId);
    if (!policy.autoCapture) return { scheduled: false, queued: false, reason: 'auto_capture_disabled' };
    const queued = await enqueueMemoryExtractionJob({
        userId: user?.id || userId,
        sessionId,
        projectId,
        messageIds,
        modelId: modelCfg?.id || null
    });
    if (!queued.queued) {
        return { scheduled: false, queued: false, reason: queued.reason };
    }
    if (triggerWorker) triggerMemoryExtractionWorker();
    return {
        scheduled: true,
        queued: true,
        deduped: queued.deduped === true,
        job: queued.job,
        jobId: queued.job?.id || null,
        messageIds: queued.messageIds
    };
}

// 先取得本进程执行名额，再领取一条。不同进程通过数据库租约区分执行代次。
async function claimNext(userId) {
    const now = getBeijingTimestamp();
    const stale = getBeijingTimestamp(new Date(Date.now() - MEMORY_JOB_STALE_LOCK_MINUTES * 60000));
    return queryOne(`WITH candidate AS (
        SELECT id FROM memory_extraction_jobs
        WHERE ((status='queued' AND (next_run_at IS NULL OR next_run_at <= ?))
            OR (status='running' AND (locked_at IS NULL OR locked_at < ?)))
            ${userId == null ? '' : 'AND user_id = ?'}
        ORDER BY next_run_at ASC, id ASC LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE memory_extraction_jobs j SET status='running', locked_at=?, lease_token=?,
        attempts=j.attempts+1, updated_at=?
    FROM candidate c WHERE j.id=c.id RETURNING j.*`,
    [now, stale, ...(userId == null ? [] : [userId]), now, randomUUID(), now]);
}

async function assertJobLease(trx, lease) {
    if (!lease) return;
    const held = await trx.queryOne(`SELECT id FROM memory_extraction_jobs
        WHERE id=? AND user_id=? AND status='running' AND lease_token=? FOR UPDATE`,
    [lease.id, lease.userId, lease.token]);
    if (!held) throw Object.assign(new Error('记忆抽取租约已失效。'), { code: 'MEMORY_LEASE_LOST' });
}

function nextMemoryJobRunAt(attempts) {
    const backoffSeconds = Math.min(300, Math.max(15, (2 ** Math.max(1, Number(attempts || 1))) * 10));
    return getBeijingTimestamp(new Date(Date.now() + backoffSeconds * 1000));
}

async function finishMemoryExtractionJob(row, status, fields = {}) {
    const now = getBeijingTimestamp();
    const changed = await execute(`
        UPDATE memory_extraction_jobs
        SET status = ?,
            locked_at = NULL, lease_token = NULL,
            last_error = ?,
            result = ?,
            next_run_at = ?,
            completed_at = ?,
            updated_at = ?
        WHERE id = ? AND lease_token = ? AND status = 'running'
    `, [
        status,
        fields.lastError ? String(fields.lastError).slice(0, 1000) : null,
        fields.result ? JSON.stringify(fields.result) : null,
        fields.nextRunAt || null,
        [MEMORY_JOB_STATUS.succeeded, MEMORY_JOB_STATUS.failed, MEMORY_JOB_STATUS.skipped].includes(status) ? now : null,
        now,
        row.id, row.lease_token
    ]);
    if (!changed) throw Object.assign(new Error('记忆抽取租约已失效。'), { code: 'MEMORY_LEASE_LOST' });
    require('./memory-quality').invalidateMemoryQualityCache(row.user_id);
}

async function processMemoryExtractionJob(row, options = {}) {
    if (!(await getMemoryPolicy(row.user_id)).autoCapture) {
        const result = { skipped: true, reason: 'auto_capture_disabled' };
        await finishMemoryExtractionJob(row, MEMORY_JOB_STATUS.skipped, { result });
        return result;
    }
    const runExtraction = options.runMemoryExtraction || runMemoryExtractionHandler;
    if (typeof runExtraction !== 'function') throw new Error('长期记忆抽取处理器尚未配置。');
    const user = await resolveMemoryJobUser(row);
    const modelCfg = await resolveMemoryJobModel(row, user);
    const result = await runExtraction({
        projectId: row.project_id || '',
        userId: row.user_id,
        sessionId: row.session_id,
        messageIds: parseJsonArray(row.message_ids),
        user,
        modelCfg,
        lease: { id: row.id, userId: row.user_id, token: row.lease_token },
        memoryRevision: Number(row.memory_revision || 0)
    });
    const retryModel = ['timeout', 'error', 'cooldown', 'invalid_response'].includes(result.modelFallbackReason)
        && Number(row.attempts || 1) < Number(row.max_attempts || DEFAULT_MEMORY_JOB_MAX_ATTEMPTS);
    if (retryModel) {
        // 兜底内容可立即使用；模型暂时不可用时在后台重新提炼，无需用户手动重试。
        await finishMemoryExtractionJob(row, MEMORY_JOB_STATUS.queued, {
            result, lastError: `MODEL_EXTRACTION_${result.modelFallbackReason.toUpperCase()}`,
            nextRunAt: getBeijingTimestamp(new Date(Date.now() + 180000))
        });
        return { ...result, backgroundRetry: true };
    }
    const finalStatus = jobSkipped(result) ? MEMORY_JOB_STATUS.skipped : MEMORY_JOB_STATUS.succeeded;
    await finishMemoryExtractionJob(row, finalStatus, { result });
    return result;
}

function jobSkipped(result) {
    return result.skipped === true || (result.candidates > 0 && result.skippedCount === result.candidates);
}

async function handleNextJob(options) {
    const row = await claimNext(options.userId);
    if (!row) return null;
    let renewing = false;
    const heartbeat = setInterval(() => {
        if (renewing) return;
        renewing = true;
        execute("UPDATE memory_extraction_jobs SET locked_at=? WHERE id=? AND status='running' AND lease_token=?",
            [getBeijingTimestamp(), row.id, row.lease_token]).catch(error =>
            logger.warn({ id: row.id, code: error.code }, '记忆抽取续租暂未完成')).finally(() => { renewing = false; });
    }, MEMORY_JOB_STALE_LOCK_MINUTES * 20000);
    heartbeat.unref?.();
    try {
        const result = await processMemoryExtractionJob(row, options);
        return { id: row.id, ok: true, result };
    } catch (err) {
        if (err.code === 'MEMORY_LEASE_LOST') return { id: row.id, ok: false, leaseLost: true };
        const exhausted = Number(row.attempts) >= Number(row.max_attempts || DEFAULT_MEMORY_JOB_MAX_ATTEMPTS);
        try {
            await finishMemoryExtractionJob(row, exhausted ? MEMORY_JOB_STATUS.failed : MEMORY_JOB_STATUS.queued, {
                lastError: String(err.message || err).slice(0, 1000),
                nextRunAt: exhausted ? null : nextMemoryJobRunAt(row.attempts)
            });
        } catch (error) {
            if (error.code === 'MEMORY_LEASE_LOST') return { id: row.id, ok: false, leaseLost: true };
            throw error;
        }
        return { id: row.id, ok: false, error: err.message || String(err), retry: !exhausted };
    } finally { clearInterval(heartbeat); }
}

async function processMemoryExtractionJobs(options = {}) {
    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 5, 20));
    const results = [];
    for (let i = 0; i < limit; i++) {
        const attempt = await extractionGuard.run(randomUUID(), () => handleNextJob(options));
        if (attempt.skipped || !attempt.value) break;
        results.push(attempt.value);
    }
    return {
        claimed: results.length,
        succeeded: results.filter(item => item.ok && !item.result.backgroundRetry && !jobSkipped(item.result)).length,
        skipped: results.filter(item => item.ok && !item.result.backgroundRetry && jobSkipped(item.result)).length,
        failed: results.filter(item => !item.ok && !item.retry && !item.leaseLost).length,
        retried: results.filter(item => item.retry || item.result?.backgroundRetry).length,
        leaseLost: results.filter(item => item.leaseLost).length,
        results
    };
}

function startMemoryJobRunner() {
    const runner = require('../periodic-runner').createPeriodicRunner({
        initialDelayMs: 0, intervalMs: 15000,
        async run() {
            try { await processMemoryExtractionJobs(); }
            catch (error) { logger.warn({ code: error.code }, '记忆抽取队列巡检失败，稍后重试'); }
        }
    });
    runner.start();
    return runner;
}

async function listMemoryExtractionJobs(userId, options = {}) {
    const status = options.status ? String(options.status) : '';
    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 20, 100));
    const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
    const where = ['user_id = ?'];
    const params = [userId];
    if (status && status !== 'all') {
        where.push('status = ?');
        params.push(status);
    }
    const rows = await query(`
        SELECT *
        FROM memory_extraction_jobs
        WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
    `, [...params, limit, offset]);
    const totalRow = await queryOne(`SELECT COUNT(*) AS count FROM memory_extraction_jobs WHERE ${where.join(' AND ')}`, params);
    return {
        total: Number(totalRow?.count || 0),
        jobs: rows.map(serializeMemoryJob)
    };
}

async function retryFailedMemoryExtractionJobs(userId, jobIds = [], options = {}) {
    const ids = [...new Set((Array.isArray(jobIds) ? jobIds : [])
        .map(id => Number.parseInt(id, 10))
        .filter(id => Number.isSafeInteger(id) && id > 0))]
        .slice(0, 100);
    const now = getBeijingTimestamp();
    const where = ['user_id = ?', 'status = ?'];
    const params = [userId, MEMORY_JOB_STATUS.failed];
    if (ids.length > 0) {
        where.push(`id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
    }
    const changes = await execute(`
        UPDATE memory_extraction_jobs
        SET status = ?,
            -- 人工重试应开始新的执行周期，不能继承已耗尽的自动重试次数。
            attempts = 0,
            locked_at = NULL,
            last_error = NULL,
            result = NULL,
            next_run_at = ?,
            completed_at = NULL,
            updated_at = ?
        WHERE ${where.join(' AND ')}
    `, [MEMORY_JOB_STATUS.queued, now, now, ...params]);
    if (changes > 0 && options.triggerWorker !== false) triggerMemoryExtractionWorker();
    return { queued: changes };
}

async function cleanupMemoryExtractionJobs(userId, options = {}) {
    const retentionDays = Math.max(1, Math.min(Number.parseInt(options.retentionDays, 10) || DEFAULT_COMPLETED_JOB_RETENTION_DAYS, 365));
    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 1000, 5000));
    const cutoff = getBeijingTimestamp(new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000));
    const rows = await query(`
        SELECT id
        FROM memory_extraction_jobs
        WHERE user_id = ?
          AND status IN (?, ?, ?)
          AND COALESCE(completed_at, updated_at, created_at) < ?
        ORDER BY COALESCE(completed_at, updated_at, created_at) ASC, id ASC
        LIMIT ?
    `, [
        userId,
        MEMORY_JOB_STATUS.succeeded,
        MEMORY_JOB_STATUS.failed,
        MEMORY_JOB_STATUS.skipped,
        cutoff,
        limit
    ]);
    if (rows.length === 0) return { deleted: 0, cutoff, retentionDays };
    const ids = rows.map(row => row.id);
    const changes = await execute(`
        DELETE FROM memory_extraction_jobs
        WHERE user_id = ?
          AND id IN (${ids.map(() => '?').join(',')})
    `, [userId, ...ids]);
    return { deleted: changes, cutoff, retentionDays };
}

module.exports = {
    assertJobLease,
    startMemoryJobRunner,
    setRunMemoryExtractionHandler,
    cancelMemoryExtractionJobs,
    enqueueMemoryExtractionJob,
    scheduleMemoryExtraction,
    processMemoryExtractionJobs,
    listMemoryExtractionJobs,
    retryFailedMemoryExtractionJobs,
    cleanupMemoryExtractionJobs
};
