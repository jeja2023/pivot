'use strict';

const { randomUUID } = require('node:crypto');
const { transaction, execute } = require('../db/client');
const { getBeijingTimestamp } = require('../time');

async function claimJob(staleMinutes) {
    return transaction(async trx => {
        const now = getBeijingTimestamp();
        const stale = getBeijingTimestamp(new Date(Date.now() - staleMinutes * 60000));
        const row = await trx.queryOne(`SELECT * FROM analysis_semantic_jobs
            WHERE (status='queued' AND COALESCE(next_run_at, created_at) <= NOW())
                OR (status='running' AND locked_at < ?)
            ORDER BY COALESCE(next_run_at, created_at), created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, [stale]);
        if (!row) return null;
        // 每次领取更换执行标识，手动重试清零 attempts 后，旧执行者仍不能回写。
        const options = { ...JSON.parse(row.options_json || '{}'), executionId: randomUUID() };
        await trx.execute(`UPDATE analysis_semantic_batches SET status=CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
            locked_at=NULL, updated_at=? WHERE job_id=? AND status='running'`, [now, row.id]);
        return trx.queryOne(`UPDATE analysis_semantic_jobs SET status='running', locked_at=?, attempts=attempts+1,
            options_json=?, started_at=COALESCE(started_at,?), updated_at=? WHERE id=? RETURNING *`,
        [now, JSON.stringify(options), now, now, row.id]);
    });
}

async function lockRun(trx, job) {
    return trx.queryOne(`SELECT id FROM analysis_semantic_jobs WHERE id=? AND status='running' AND options_json=? FOR UPDATE`,
        [job.id, job.options_json]);
}

async function claimBatch(job, excludeIds) {
    return transaction(async trx => {
        if (!await lockRun(trx, job)) return null;
        const exclude = excludeIds.length ? `AND id NOT IN (${excludeIds.map(() => '?').join(',')})` : '';
        const now = getBeijingTimestamp();
        return trx.queryOne(`UPDATE analysis_semantic_batches SET status='running', locked_at=?, attempts=attempts+1,
            started_at=COALESCE(started_at,?), updated_at=?
            WHERE id=(SELECT id FROM analysis_semantic_batches WHERE job_id=? AND status='queued' AND attempts < max_attempts
                ${exclude} ORDER BY batch_index LIMIT 1 FOR UPDATE) RETURNING *`, [now, now, now, job.id, ...excludeIds]);
    });
}

// 分块连续排列。相邻未完成批次至多重叠一行，跨批长文本只有所有分块都完成才算一行。
async function updateProgress(trx, jobId) {
    await trx.execute(`WITH unfinished AS (
        SELECT row_start, row_end, LAG(row_end) OVER (ORDER BY batch_index) AS previous_end
        FROM analysis_semantic_batches WHERE job_id=? AND status <> 'succeeded'
    ), stats AS (
        SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status='succeeded') AS done,
            COUNT(*) FILTER (WHERE status='failed') AS failed FROM analysis_semantic_batches WHERE job_id=?
    )
    UPDATE analysis_semantic_jobs SET total_batches=stats.total, completed_batches=stats.done,
        succeeded_batches=stats.done, failed_batches=stats.failed,
        analyzed_rows=CASE WHEN stats.total=0 THEN 0 ELSE GREATEST(0,total_rows-COALESCE((
            SELECT SUM(row_end-row_start+CASE WHEN previous_end=row_start THEN 0 ELSE 1 END) FROM unfinished
        ),0)) END,
        locked_at=CASE WHEN status='running' THEN NOW() ELSE NULL END, updated_at=NOW()
    FROM stats WHERE id=?`, [jobId, jobId, jobId]);
}

async function finishBatch(job, batch, status, fields = {}) {
    return transaction(async trx => {
        if (!await lockRun(trx, job)) return false;
        const changed = await trx.execute(`UPDATE analysis_semantic_batches
            SET status=?,locked_at=NULL,last_error=?,result_text=?,result_json=?,completed_at=?,updated_at=NOW()
            WHERE id=? AND job_id=? AND status='running' AND attempts=?`,
        [status, fields.error || '', fields.resultText || '', JSON.stringify(fields.result || {}),
            status === 'queued' ? null : getBeijingTimestamp(), batch.id, job.id, batch.attempts]);
        if (changed) await updateProgress(trx, job.id);
        return Boolean(changed);
    });
}

async function retryJob(userId, jobId) {
    await transaction(async trx => {
        const updated = await trx.execute(`UPDATE analysis_semantic_jobs SET status='queued',attempts=0,last_error='',locked_at=NULL,
            next_run_at=NOW(),completed_at=NULL,updated_at=NOW(),report_text='',result_json='{}'
            WHERE id=? AND user_id=? AND status IN ('failed','cancelled')`, [jobId, userId]);
        if (!updated) throw Object.assign(new Error('只有失败或已取消的任务可以重试。'), { status: 409 });
        await trx.execute(`UPDATE analysis_semantic_batches SET status='queued',attempts=0,last_error='',locked_at=NULL,
            result_text='',result_json='{}',started_at=NULL,completed_at=NULL,updated_at=NOW()
            WHERE job_id=? AND status <> 'succeeded'`, [jobId]);
        await updateProgress(trx, jobId);
    });
}

async function cancelJob(userId, jobId) {
    return transaction(async trx => {
        const updated = await trx.execute(`UPDATE analysis_semantic_jobs SET status='cancelled',locked_at=NULL,
            completed_at=NOW(),updated_at=NOW() WHERE id=? AND user_id=? AND status IN ('queued','running')`, [jobId, userId]);
        if (updated) {
            await trx.execute(`UPDATE analysis_semantic_batches SET status='cancelled',locked_at=NULL,updated_at=NOW()
                WHERE job_id=? AND status IN ('queued','running')`, [jobId]);
            await updateProgress(trx, jobId);
        }
        return Boolean(updated);
    });
}

async function failJob(job, message, retry, maxAttempts) {
    const attempts = Number(job.attempts || 1);
    const shouldRetry = retry && attempts < Number(job.max_attempts || maxAttempts);
    const next = shouldRetry ? getBeijingTimestamp(new Date(Date.now() + Math.min(3600, 15 * 2 ** (attempts - 1)) * 1000)) : null;
    const changed = await execute(`UPDATE analysis_semantic_jobs SET status=?,locked_at=NULL,last_error=?,next_run_at=?,
        completed_at=?,updated_at=NOW() WHERE id=? AND status='running' AND options_json=?`,
    [shouldRetry ? 'queued' : 'failed', String(message).slice(0, 1000), next, shouldRetry ? null : getBeijingTimestamp(), job.id, job.options_json]);
    return Boolean(changed && shouldRetry);
}

module.exports = { claimJob, claimBatch, finishBatch, retryJob, cancelJob, failJob, updateProgress };
