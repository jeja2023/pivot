'use strict';

const { execute, query, queryOne, transaction } = require('../db/client');

const activeLease = `j.status='processing' AND j.lease=? AND j.lease_until>NOW() AND j.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM users u WHERE u.id=j.user_id AND u.status='active' AND u.deleted_at IS NULL)`;
const counts = `LEFT JOIN LATERAL (SELECT count(*)::int AS total,
    count(*) FILTER (WHERE state<>'pending')::int AS processed,
    count(*) FILTER (WHERE state='failed')::int AS failed,
    count(*) FILTER (WHERE state='ready' AND text<>'')::int AS ready,
    count(*) FILTER (WHERE state='ready' AND review_needed)::int AS review
    FROM transcription_segments WHERE job_id=j.id) coverage ON TRUE`;

async function lockOwner(trx, userId) {
    await trx.queryOne('SELECT pg_advisory_xact_lock(hashtext(?))', [`transcription-owner:${userId}`]);
}

async function canQueue(trx, userId) {
    const usage = await trx.queryOne(`SELECT count(*)::int AS active FROM transcription_jobs
        WHERE user_id=? AND deleted_at IS NULL AND status IN ('queued','processing')`, [userId]);
    return usage.active < 5;
}

function admit(job) {
    return transaction(async trx => {
        await lockOwner(trx, job.userId);
        if (job.requestId) {
            const existing = await trx.queryOne(`SELECT * FROM transcription_jobs WHERE user_id=? AND request_id=? AND deleted_at IS NULL`, [job.userId, job.requestId]);
            if (existing) return existing;
        }
        if (!await canQueue(trx, job.userId)) return null;
        const usage = await trx.queryOne(`SELECT count(*) AS total, COALESCE(sum(bytes),0) AS bytes
            FROM transcription_jobs WHERE user_id=? AND deleted_at IS NULL`, [job.userId]);
        if (Number(usage.total) >= 50 || Number(usage.bytes) + job.bytes > 2 * 1024 ** 3) return null;
        return trx.queryOne(`INSERT INTO transcription_jobs(id,user_id,filename,extension,bytes,language,project,request_id,source_sha256)
            VALUES (?,?,?,?,?,?,?,?,?) RETURNING *`, [job.id, job.userId, job.filename, job.extension, job.bytes, job.language,
            job.project, job.requestId || null, job.digest || '']);
    });
}

function list(userId, { search, status, offset, limit }) {
    return transaction(async trx => {
        const filter = `j.user_id=? AND j.deleted_at IS NULL AND (?='' OR j.status=?)
            AND (?='' OR strpos(lower(j.filename),lower(?))>0 OR strpos(lower(j.project),lower(?))>0)`;
        const params = [userId, status, status, search, search, search];
        const total = await trx.queryOne(`SELECT count(*)::int AS n FROM transcription_jobs j WHERE ${filter}`, params);
        const rows = await trx.query(`SELECT j.*,coverage.* FROM (SELECT j.* FROM transcription_jobs j WHERE ${filter}
            ORDER BY j.created_at DESC,j.id DESC LIMIT ? OFFSET ?) j ${counts} ORDER BY j.created_at DESC,j.id DESC`,
        [...params, limit, offset]);
        return { rows, total: total.n };
    });
}

function get(userId, id, db = { queryOne }) {
    return db.queryOne(`SELECT j.*,coverage.* FROM transcription_jobs j ${counts}
        WHERE j.id=? AND j.user_id=? AND j.deleted_at IS NULL`, [id, userId]);
}

function claim(lease) {
    return transaction(async trx => {
        await trx.queryOne('SELECT pg_advisory_xact_lock(hashtext(?))', ['transcription-dispatch']);
        return trx.queryOne(`UPDATE transcription_jobs j SET status='processing',lease=?,lease_until=NOW()+interval '45 seconds',
            retry_after=NULL,error_message='',updated_at=NOW()
            WHERE j.id=(SELECT candidate.id FROM transcription_jobs candidate
                JOIN users u ON u.id=candidate.user_id AND u.status='active' AND u.deleted_at IS NULL
                WHERE candidate.deleted_at IS NULL AND ((candidate.status='queued' AND
                    (candidate.retry_after IS NULL OR candidate.retry_after<=NOW())) OR
                    (candidate.status='processing' AND candidate.lease_until<=NOW()))
                AND NOT EXISTS (SELECT 1 FROM transcription_jobs running WHERE running.lease_until>NOW())
                ORDER BY (candidate.status='processing') DESC,candidate.updated_at,candidate.id
                LIMIT 1 FOR UPDATE OF candidate SKIP LOCKED) RETURNING j.*`, [lease]);
    });
}

function heartbeat(id, lease) {
    return execute(`UPDATE transcription_jobs j SET lease_until=NOW()+interval '45 seconds'
        WHERE j.id=? AND ${activeLease}`, [id, lease]);
}

function setPlan(id, lease, duration, plan) {
    return transaction(async trx => {
        const job = await trx.queryOne(`SELECT duration_ms FROM transcription_jobs j WHERE j.id=? AND ${activeLease} FOR UPDATE`, [id, lease]);
        if (!job) return false;
        if (job.duration_ms > 0) return job.duration_ms === duration;
        await trx.execute(`INSERT INTO transcription_segments(job_id,ordinal,start_ms,end_ms)
            SELECT ?,ordinal,start_ms,end_ms FROM jsonb_to_recordset(?::jsonb) AS p(ordinal int,start_ms int,end_ms int)`,
        [id, JSON.stringify(plan)]);
        await trx.execute('UPDATE transcription_jobs SET duration_ms=?,updated_at=NOW() WHERE id=?', [duration, id]);
        return true;
    });
}

function segments(id, { state = '', db = { query } } = {}) {
    return db.query(`SELECT * FROM transcription_segments WHERE job_id=? AND (?='' OR state=?) ORDER BY ordinal`, [id, state, state]);
}

async function segmentPage(userId, id, { offset, limit, search, review }) {
    const filter = `FROM transcription_segments s JOIN transcription_jobs j ON j.id=s.job_id
        WHERE j.id=? AND j.user_id=? AND j.deleted_at IS NULL AND s.state<>'silence'
        AND (NOT ?::boolean OR (s.state='ready' AND s.review_needed) OR s.state='failed')
        AND (?='' OR strpos(lower(s.text),lower(?))>0 OR strpos(lower(s.original_text),lower(?))>0)`;
    const params = [id, userId, review, search, search, search];
    return transaction(async trx => {
        // 最后一段和终态可能在两次查询间提交，分页与状态必须来自同一快照。
        await trx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const job = await get(userId, id, trx);
        if (!job) return null;
        const total = await trx.queryOne(`SELECT count(*)::int AS n ${filter}`, params);
        const rows = await trx.query(`SELECT s.* ${filter} ORDER BY s.ordinal LIMIT ? OFFSET ?`, [...params, limit, offset]);
        return { job, rows, total: total.n };
    });
}

function saveResult(id, lease, ordinal, result) {
    return transaction(async trx => {
        const job = await trx.queryOne(`SELECT id FROM transcription_jobs j WHERE j.id=? AND ${activeLease} FOR UPDATE`, [id, lease]);
        if (!job) return false;
        const changed = await trx.execute(`UPDATE transcription_segments SET state=?,original_text=?,text=?,review_needed=?,error_message=?
            WHERE job_id=? AND ordinal=? AND state='pending'`,
        [result.state, result.text, result.text, result.review, result.error, id, ordinal]);
        if (changed) await trx.execute('UPDATE transcription_jobs SET defer_count=0,updated_at=NOW() WHERE id=?', [id]);
        return Boolean(changed);
    });
}

function finish(id, lease, failure = '') {
    return execute(`UPDATE transcription_jobs j SET status=CASE
          WHEN ?<>'' OR EXISTS (SELECT 1 FROM transcription_segments s WHERE s.job_id=j.id AND s.state='pending')
            THEN CASE WHEN EXISTS (SELECT 1 FROM transcription_segments s WHERE s.job_id=j.id AND s.state='ready') THEN 'partial' ELSE 'failed' END
          WHEN EXISTS (SELECT 1 FROM transcription_segments s WHERE s.job_id=j.id AND s.state='failed')
            THEN CASE WHEN EXISTS (SELECT 1 FROM transcription_segments s WHERE s.job_id=j.id AND s.state='ready') THEN 'partial' ELSE 'failed' END
          ELSE 'completed' END, lease=NULL,lease_until=NULL,error_message=?,updated_at=NOW()
        WHERE j.id=? AND ${activeLease}`, [failure, failure, id, lease]);
}

function release(id, lease) {
    return execute(`UPDATE transcription_jobs j SET status='queued',lease=NULL,lease_until=NULL
        WHERE j.id=? AND ${activeLease}`, [id, lease]);
}

async function defer(id, lease, reason) {
    // 仅统计无进展的连续等待。退避总时长超过内置模型最长预热预算，期间释放全局执行权。
    const changed = await execute(`UPDATE transcription_jobs j SET status='queued',lease=NULL,lease_until=NULL,
        retry_after=NOW()+LEAST(30,3*power(2,defer_count))*interval '1 second',defer_count=defer_count+1,
        error_message=?,updated_at=NOW() WHERE j.id=? AND ${activeLease} AND defer_count<16`, [reason, id, lease]);
    if (!changed) await finish(id, lease, '语音服务长时间未就绪或繁忙，请检查服务后重试。');
}

function retry(userId, id) {
    return transaction(async trx => {
        await lockOwner(trx, userId);
        if (!await canQueue(trx, userId)) return { full: true };
        const changed = await trx.queryOne(`UPDATE transcription_jobs SET status='queued',error_message='',updated_at=NOW(),retry_after=NULL,defer_count=0
            WHERE id=? AND user_id=? AND deleted_at IS NULL AND status IN ('failed','partial','cancelled') AND lease_until IS NULL RETURNING id`,
        [id, userId]);
        if (!changed) return false;
        await trx.execute(`UPDATE transcription_segments SET state='pending',review_needed=FALSE,error_message='' WHERE job_id=? AND state='failed'`, [id]);
        return true;
    });
}

function cancel(userId, id) {
    return execute(`UPDATE transcription_jobs SET status='cancelled',lease=NULL,lease_until=NULL,updated_at=NOW(),retry_after=NULL,error_message=''
        WHERE id=? AND user_id=? AND deleted_at IS NULL AND status IN ('queued','processing')`, [id, userId]);
}

function markDeleted(userId, id) {
    return execute(`UPDATE transcription_jobs SET deleted_at=NOW(),lease=NULL,lease_until=NULL
        WHERE id=? AND user_id=? AND deleted_at IS NULL AND status NOT IN ('queued','processing')`, [id, userId]);
}

function markExpired() {
    return execute(`UPDATE transcription_jobs SET deleted_at=NOW(),lease=NULL,lease_until=NULL
        WHERE deleted_at IS NULL AND updated_at<NOW()-interval '30 days' AND (lease_until IS NULL OR lease_until<=NOW())`);
}

function findExpired(skip) {
    return query(`SELECT id,extension FROM transcription_jobs WHERE deleted_at IS NOT NULL
        AND id<>ALL(?::uuid[]) ORDER BY deleted_at,id LIMIT 100`, [skip]);
}

function cleanupBacklog() {
    return queryOne(`SELECT count(*)::int AS remaining, min(deleted_at) AS oldest
        FROM transcription_jobs WHERE deleted_at IS NOT NULL`);
}

function purge(id) {
    return execute('DELETE FROM transcription_jobs WHERE id=? AND deleted_at IS NOT NULL', [id]);
}

function fileKnown(id) {
    return queryOne('SELECT id FROM transcription_jobs WHERE id=?', [id]);
}

module.exports = { admit, list, get, claim, heartbeat, setPlan, segments, segmentPage, saveResult, finish, release, defer,
    retry, cancel, markDeleted, markExpired, findExpired, cleanupBacklog, purge, fileKnown };
