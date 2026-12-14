'use strict';

const { randomUUID } = require('node:crypto');
const { queryOne, execute, transaction } = require('../db/client');
const { isSuperAdmin } = require('../permissions');

async function enqueue(userId, filters) {
    const job = await queryOne(`INSERT INTO audit_export_jobs(id,user_id,filters,expires_at)
        VALUES (?::uuid,?,?::jsonb,now()+interval '1 hour')
        ON CONFLICT DO NOTHING RETURNING id,status,expires_at`, [randomUUID(), userId, JSON.stringify(filters)]);
    if (!job) throw Object.assign(new Error('已有合规包正在生成，请等待当前任务完成。'), { status: 409 });
    return job;
}

async function getJob(userId, id) {
    if (id !== undefined && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return null;
    return queryOne(`SELECT id,status,created_at,completed_at,expires_at,bytes,error_code,filters FROM audit_export_jobs
        WHERE user_id=? AND expires_at>clock_timestamp() AND (?::uuid IS NULL OR id=?::uuid)
        ORDER BY created_at DESC LIMIT 1`, [userId,id || null,id || null]);
}

// 任务行锁在事务退出时释放，崩溃后不会留下可下载的半包。共享 PostgreSQL 支持跨实例读取。
async function processNext(generate) {
    let selected;
    try {
        return await transaction(async trx => {
            await trx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
            const job = await trx.queryOne(`SELECT j.id,j.user_id,j.filters,u.role,u.username,u.status AS account_status,u.deleted_at
                FROM audit_export_jobs j JOIN users u ON u.id=j.user_id
                WHERE j.status='queued' AND j.expires_at>clock_timestamp()
                ORDER BY j.created_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED`);
            if (!job) return false;
            selected = job.id;
            if (job.deleted_at || job.account_status === 'disabled' || !isSuperAdmin(job)) throw new Error('导出权限已变更。');
            let index = 0, bytes = 0;
            await generate(trx, job.filters, async chunk => {
                bytes += chunk.length;
                if (bytes > 1024 ** 3) throw Object.assign(new Error('请缩短合规包日期范围。'), { code: 'EXPORT_TOO_LARGE' });
                for (let offset = 0; offset < chunk.length; offset += 512 * 1024) {
                    await trx.execute('INSERT INTO audit_export_parts(job_id,part,content) VALUES (?,?,?)',
                        [job.id, ++index, chunk.subarray(offset, offset + 512 * 1024)]);
                }
            });
            await trx.execute(`UPDATE audit_export_jobs SET status='ready',bytes=?,completed_at=clock_timestamp(),
                expires_at=clock_timestamp()+interval '1 hour' WHERE id=?`, [bytes,job.id]);
            return true;
        });
    } catch (error) {
        if (selected && error.code !== '40001') {
            await execute(`UPDATE audit_export_jobs SET status='failed',error_code=?,completed_at=now()
                WHERE id=? AND status='queued'`, [error.code === 'EXPORT_TOO_LARGE' ? error.code : 'EXPORT_FAILED', selected]);
        }
        throw error;
    }
}

async function download(job, consume) {
    return transaction(async trx => {
        await trx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        let bytes = 0, part = 0;
        for (;;) {
            const rows = await trx.query(`SELECT part,content FROM audit_export_parts WHERE job_id=? AND part>?
                ORDER BY part LIMIT 4`, [job.id, part]);
            if (!rows.length) break;
            for (const row of rows) {
                if (row.part !== ++part) throw new Error('导出分卷不完整。');
                bytes += row.content.length;
                await consume(row.content);
            }
        }
        if (bytes !== job.bytes) throw new Error('文件长度校验失败，请重新生成合规包。');
    });
}

function expire() {
    return execute(`DELETE FROM audit_export_jobs WHERE id IN (SELECT id FROM audit_export_jobs
        WHERE expires_at<=now() ORDER BY expires_at LIMIT 10 FOR UPDATE SKIP LOCKED)`);
}

async function remove(userId, id) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(String(id || ''))) return { status: 'not_found' };
    return transaction(async trx => {
        const deleted = await trx.queryOne(
            `DELETE FROM audit_export_jobs WHERE id=?::uuid AND user_id=? AND status<>'queued'
             RETURNING id,status,bytes`,
            [id, userId]
        );
        if (deleted) return { status: 'deleted', job: deleted };
        const existing = await trx.queryOne(
            `SELECT id,status FROM audit_export_jobs WHERE id=?::uuid AND user_id=?`,
            [id, userId]
        );
        if (existing && existing.status === 'queued') return { status: 'in_progress', job: existing };
        return { status: 'not_found' };
    });
}

module.exports = { enqueue, getJob, processNext, download, expire, remove };
