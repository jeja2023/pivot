'use strict';

const { getScopedSession } = require('../db/scoped-session');
const { transaction, queryOne, execute } = require('../db/client');

// 与识别、重试和删除使用同一把作业锁，事务结束时自动释放。
function mutateDocumentJob(jobId, action) {
    return transaction(async trx => {
        const lock = await trx.queryOne("SELECT pg_try_advisory_xact_lock(hashtext('pivot_document_job'), hashtext(?::text)) AS acquired", [String(jobId)]);
        if (!lock?.acquired) throw Object.assign(new Error('任务正在更新，请刷新后核对内容再试。'), { status: 409, code: 'DOCUMENT_JOB_BUSY' });
        const job = await trx.queryOne('SELECT * FROM document_jobs WHERE id = ? FOR UPDATE', [jobId]);
        return job ? action(trx, job) : null;
    });
}

async function resetApprovals(trx, jobId, now) {
    await trx.execute(`UPDATE document_review_assignments SET status = 'assigned', updated_at = ?
        WHERE job_id = ? AND status IN ('approved', 'in_review')`, [now, jobId]);
}

async function reviewCounts(trx, jobId) {
    const row = await trx.queryOne(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'approved') AS approved
        FROM document_review_assignments WHERE job_id = ? AND status IN ('assigned', 'in_review', 'approved')`, [jobId]);
    return { required: Math.min(2, Number(row.total)), approvals: Number(row.approved) };
}

// 在持有作业锁的同一连接中提交页面和全部文字块，断线时回滚整页。
async function commitRecognizedPage(job, page, write) {
    const client = getScopedSession();
    if (!client) throw new Error('识别作业已失去执行连接。');
    await client.query('BEGIN');
    try {
        const current = await queryOne(`SELECT id FROM document_jobs WHERE id = ? AND user_id = ? AND execution_epoch = ?
            AND status = 'processing' AND cancelled_at IS NULL FOR UPDATE`, [job.id, job.user_id, job.execution_epoch]);
        if (!current) throw new Error('识别任务已取消或已由其他执行器接管。');
        await execute('DELETE FROM document_ocr_blocks WHERE page_id = ? AND job_id = ? AND user_id = ?', [page.id, job.id, job.user_id]);
        const result = await write();
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    }
}

module.exports = { mutateDocumentJob, reviewCounts, resetApprovals, commitRecognizedPage };
