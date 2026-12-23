'use strict';

const { randomUUID } = require('node:crypto');
const database = require('../db/client');
const { audit } = require('./modeling-3d-assets');

async function sweep(db, userId = null) {
    const changes = await db.query(`UPDATE modeling_3d_jobs SET
        status = CASE WHEN status = 'completed' THEN 'expired' ELSE 'failed' END,
        reason = CASE status WHEN 'running' THEN '租约中断，请重试' WHEN 'queued' THEN '排队超过一天，请检查设备后重试' END,
        result = NULL, lease = NULL, lease_until = NULL, stage = NULL, updated_at = NOW()
        WHERE (?::int IS NULL OR user_id = ?) AND ((status = 'running' AND lease_until <= NOW())
        OR (status = 'completed' AND expires_at <= NOW())
        OR (status = 'queued' AND updated_at <= NOW() - INTERVAL '1 day')) RETURNING id, user_id, status`, [userId, userId]);
    for (const row of changes) await audit(db, row.user_id, row.id, row.status === 'expired' ? '结果到期' : '任务超时');
    if (userId === null) await db.execute("DELETE FROM modeling_3d_workers WHERE heartbeat < NOW() - INTERVAL '1 day'");
}

function maintain() {
    return database.transaction(sweep);
}

async function online(db = database) {
    const workers = await db.query("SELECT caps FROM modeling_3d_workers WHERE heartbeat > NOW() - INTERVAL '45 seconds'");
    return workers.map(r => r.caps);
}

async function heartbeat(id, caps) {
    await database.execute(`INSERT INTO modeling_3d_workers(id, caps, heartbeat) VALUES (?, ?::jsonb, NOW())
        ON CONFLICT(id) DO UPDATE SET heartbeat = NOW(), caps = excluded.caps`, [id, JSON.stringify(caps)]);
}

function offline(id) {
    return database.execute('DELETE FROM modeling_3d_workers WHERE id = ?', [id]);
}

async function get(userId, id, db = database) {
    return db.queryOne(`SELECT id, project_id, user_id, revision, snapshot, settings, status, stage, attempts, reason, digest, expires_at
        FROM modeling_3d_jobs WHERE user_id = ? AND id = ?`, [userId, id]);
}

async function list(userId, projectId, offset) {
    await database.transaction(db => sweep(db, userId));
    return database.query(`SELECT id, revision, settings, status, stage, attempts, reason, digest, expires_at, snapshot FROM modeling_3d_jobs
        WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC, id LIMIT 11 OFFSET ?`, [userId, projectId, offset]);
}

function busy() {
    throw Object.assign(new Error('每账号最多保留 4 项待执行或运行中的任务，请稍后再试。'), { status: 429, expose: true });
}

function enqueue(userId, id, input, authorize) {
    return database.transaction(async db => {
        // 入队和重试串行核算账号额度，领取另用全局短锁保护总并发。
        await db.queryOne('SELECT pg_advisory_xact_lock(?, ?)', [348032, userId]);
        await sweep(db, userId);
        const old = await get(userId, id, db);
        if (input && old) {
            await authorize(db, null, old);
            return old;
        }
        if (!input && (!old || !['failed', 'cancelled'].includes(old.status) || old.attempts >= 3)) return null;
        const { projectId, revision, settings } = input || {
            projectId: old.project_id, revision: old.revision, settings: old.settings };
        const project = await db.queryOne('SELECT revision, versions_json -> -1 AS latest FROM modeling_3d_projects WHERE id = ? AND user_id = ? FOR SHARE', [projectId, userId]);
        if (!project) throw Object.assign(new Error('项目不存在或无权访问，请刷新项目列表。'), { status: 404, expose: true });
        if (input && revision !== project.revision) return null;
        const snapshot = await authorize(db, project, old);
        const count = await db.queryOne(`SELECT count(*) AS total FROM modeling_3d_jobs WHERE user_id = ? AND status IN ('queued','running')`, [userId]);
        if (Number(count.total) >= 4) busy();
        const changed = input ? await db.execute(`INSERT INTO modeling_3d_jobs(id, user_id, project_id, revision, snapshot, settings, status)
            VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb, 'queued') ON CONFLICT DO NOTHING`,
        [id, userId, projectId, revision, JSON.stringify(snapshot), JSON.stringify(settings)])
            : await db.execute(`UPDATE modeling_3d_jobs SET status = 'queued', reason = NULL, updated_at = NOW()
                WHERE id = ? AND user_id = ? AND status IN ('failed','cancelled') AND attempts < 3`, [id, userId]);
        if (!changed) return null;
        await audit(db, userId, id, input ? '提交渲染' : '重新排队');
        return get(userId, id, db);
    });
}

function cancel(userId, id) {
    return database.transaction(async db => {
        // 取消立即禁止续租和提交。旧进程退出前保留原槽位，即使用户已经点击重试。
        const row = await db.queryOne(`UPDATE modeling_3d_jobs SET status = 'cancelled', stage = NULL,
            updated_at = NOW() WHERE user_id = ? AND id = ? AND status IN ('queued','running') RETURNING *`, [userId, id]);
        if (row) await audit(db, userId, id, '取消渲染');
        return row;
    });
}

function claim(workerId, slots, authorize) {
    return database.transaction(async db => {
        await db.queryOne('SELECT pg_advisory_xact_lock(?, ?)', [348032, 0]);
        await sweep(db);
        const worker = await db.queryOne(`SELECT caps FROM modeling_3d_workers WHERE id = ? AND heartbeat > NOW() - INTERVAL '45 seconds'`, [workerId]);
        if (!worker) return null;
        const active = await db.query(`SELECT user_id, worker_id FROM modeling_3d_jobs
            WHERE status = 'running' OR (status IN ('cancelled', 'queued') AND lease_until > clock_timestamp())`);
        if (active.length >= slots || active.some(r => r.worker_id === workerId)) return null;
        const row = await db.queryOne(`UPDATE modeling_3d_jobs SET status = 'running', stage = '准备场景', worker_id = ?, attempts = attempts + 1,
            lease = ?, lease_until = clock_timestamp() + INTERVAL '45 seconds', updated_at = NOW()
            WHERE id = (SELECT id FROM modeling_3d_jobs WHERE status = 'queued' AND user_id <> ALL(?::int[])
              AND CASE WHEN settings->'movie' IS NOT NULL THEN ?::boolean ELSE (settings->'still'->>'format' <> 'exr' OR ?::boolean) END
              AND (settings->>'high' <> 'true' OR ?::boolean)
              ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,
        [workerId, randomUUID(), active.map(r => r.user_id), worker.caps.movie === true, worker.caps.exr === true, worker.caps.high === true]);
        if (!row) return null;
        try { await authorize(row, db); }
        catch (error) {
            if (!error.expose || ![400, 403].includes(error.status)) throw error;
            // 账号、来源或档位在排队期间失效，不能将快照交给执行进程。
            const reason = '账号、资产授权或项目设置已变化，请核对后重试。';
            await db.execute(`UPDATE modeling_3d_jobs SET status = 'failed', stage = NULL, reason = ?,
                worker_id = NULL, lease = NULL, lease_until = NULL, attempts = attempts - 1, updated_at = NOW() WHERE id = ?`,
            [reason, row.id]);
            await audit(db, row.user_id, row.id, reason);
            return null;
        }
        await audit(db, row.user_id, row.id, '领取渲染');
        return row;
    });
}

function renew(job, stage = null) {
    return database.execute(`UPDATE modeling_3d_jobs SET lease_until = clock_timestamp() + INTERVAL '45 seconds', stage = COALESCE(?, stage)
        WHERE id = ? AND worker_id = ? AND lease = ? AND status = 'running' AND lease_until > clock_timestamp()`,
    [stage, job.id, job.worker_id, job.lease]);
}

function releaseStopped(job) {
    return database.execute(`UPDATE modeling_3d_jobs SET worker_id = NULL, lease = NULL, lease_until = NULL
        WHERE id = ? AND worker_id = ? AND lease = ? AND status IN ('cancelled', 'queued')`,
    [job.id, job.worker_id, job.lease]);
}

function finish(job, output, reason, authorize) {
    return database.transaction(async db => {
        if (output) await authorize(db);
        const changed = await db.execute(`UPDATE modeling_3d_jobs SET status = ?, stage = NULL, reason = ?, result = ?, digest = ?,
            expires_at = CASE WHEN ?::boolean THEN NOW() + INTERVAL '24 hours' END, updated_at = NOW(), lease = NULL, lease_until = NULL
            WHERE id = ? AND worker_id = ? AND lease = ? AND status = 'running' AND lease_until > clock_timestamp()`,
        [output ? 'completed' : 'failed', reason, output?.data || null, output?.digest || null, !!output, job.id, job.worker_id, job.lease]);
        if (changed) await audit(db, job.user_id, job.id, output ? '渲染完成' : reason);
        return !!changed;
    });
}

async function download(userId, id, authorize) {
    return database.transaction(async db => {
        const row = await db.queryOne(`SELECT j.snapshot, j.settings, j.result, j.digest FROM modeling_3d_jobs j
            JOIN users u ON j.user_id = u.id AND u.status = 'active'
            WHERE j.user_id = ? AND j.id = ? AND j.status = 'completed' AND j.expires_at > clock_timestamp()
            FOR SHARE OF j, u`, [userId, id]);
        if (!row) return null;
        await authorize(db, row);
        if (!await db.queryOne('SELECT id FROM modeling_3d_jobs WHERE id = ? AND expires_at > clock_timestamp()', [id])) return null;
        await audit(db, userId, id, '下载结果');
        return row;
    });
}

function activeOwner(job, db = database) {
    return db.queryOne(`SELECT u.id FROM users u JOIN modeling_3d_jobs j ON j.user_id = u.id
        WHERE u.id = ? AND u.status = 'active' AND j.id = ? AND j.lease = ? AND j.worker_id = ?
        AND j.status = 'running' AND j.lease_until > clock_timestamp()
        AND j.revision = ? AND j.project_id = ? AND j.snapshot = ?::jsonb AND j.settings = ?::jsonb FOR SHARE OF u`,
    [job.user_id, job.id, job.lease, job.worker_id, job.revision, job.project_id, JSON.stringify(job.snapshot), JSON.stringify(job.settings)]);
}

module.exports = { enqueue, cancel, online, list, heartbeat, offline, claim, renew, releaseStopped, finish, download, maintain, activeOwner };
