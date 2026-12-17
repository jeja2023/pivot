'use strict';

const { transaction, queryOne, query } = require('../db/client');
const { mutateDocumentJob } = require('./document-mutations');

async function lockSources(trx, userId, ids) {
    return trx.query(`SELECT id, file_path, file_ext, original_name FROM document_files
        WHERE user_id = ? AND id = ANY(?) AND deleted_at IS NULL ORDER BY id FOR UPDATE`, [userId, ids]);
}

// 父任务行锁与删除互斥。重试创建独立版本，无需等待已取消的旧执行释放耗时操作。
function createPdfVersion(userId, jobId, sourceIds, insert) {
    return transaction(async trx => {
        const parent = await trx.queryOne(`SELECT id FROM document_jobs
            WHERE id = ? AND user_id = ? AND source_module = 'pdf_tools' FOR UPDATE`, [jobId, userId]);
        if (!parent) return null;
        const files = await lockSources(trx, userId, sourceIds);
        if (files.length !== sourceIds.length) throw Object.assign(new Error('原件已缺失，请重新上传全部输入文件。'), { status: 409 });
        return insert(trx, files);
    });
}

function deletePdfVersion(userId, jobId, sourceIds, getIds, now) {
    return mutateDocumentJob(jobId, async (trx, job) => {
        if (job.user_id !== userId || job.source_module !== 'pdf_tools') return null;
        const referenced = await trx.queryOne(`SELECT 1 FROM document_artifact_refs r
            JOIN document_outputs o ON o.id = r.output_id WHERE o.job_id = ? LIMIT 1`, [jobId]);
        if (referenced) throw Object.assign(new Error('已有业务引用，请先解除引用再删除。'), { status: 409, code: 'ARTIFACT_REFERENCED' });
        const sources = await lockSources(trx, userId, sourceIds);
        const others = await trx.query(`SELECT file_id, config_json FROM document_jobs
            WHERE user_id = ? AND id <> ? AND (file_id = ANY(?) OR source_module = 'pdf_tools')`, [userId, jobId, sourceIds]);
        const keep = new Set(others.flatMap(getIds));
        const unused = sources.filter(file => !keep.has(Number(file.id)));
        if (unused.length) await trx.execute('UPDATE document_files SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND id = ANY(?)',
            [now, now, userId, unused.map(file => file.id)]);
        const paths = await trx.query(`SELECT file_path FROM document_outputs WHERE job_id = ?
            UNION ALL SELECT image_path FROM document_pages WHERE job_id = ? AND image_path LIKE '%/pages/%'`, [jobId, jobId]);
        await trx.execute('DELETE FROM document_job_secrets WHERE job_id = ?', [jobId]);
        await trx.execute('DELETE FROM document_ocr_blocks WHERE job_id = ?', [jobId]);
        await trx.execute('DELETE FROM document_page_revisions WHERE job_id = ?', [jobId]);
        await trx.execute('DELETE FROM document_reviews WHERE job_id = ?', [jobId]);
        await trx.execute('DELETE FROM document_job_items WHERE job_id = ?', [jobId]);
        await trx.execute('DELETE FROM document_pages WHERE job_id = ?', [jobId]);
        await trx.execute('DELETE FROM document_outputs WHERE job_id = ?', [jobId]);
        await trx.execute('DELETE FROM document_jobs WHERE id = ? AND user_id = ?', [jobId, userId]);
        return [...paths, ...unused].map(file => file.file_path);
    });
}

// 发布与状态变更必须在持锁连接的一条语句内完成，失败文件留下的中间产物不进入下载列表。
async function publishPdfJob(job, outcome, now) {
    const ids = outcome.result.outputs.map(output => output.id);
    const row = await queryOne(`WITH finished AS (
        UPDATE document_jobs SET status = ?, progress = ?, result_json = ?, error_message = ?, updated_at = ?,
            completed_at = ?, locked_at = NULL, lease_until = NULL, lease_owner = '',
            review_state = CASE WHEN ? = 'needs_review' THEN 'pending' ELSE review_state END
        WHERE id = ? AND status = 'processing' AND cancelled_at IS NULL AND execution_epoch = ?
            AND (SELECT COUNT(*) FROM document_outputs WHERE job_id = ? AND id = ANY(?) AND status = 'staged') = ?
        RETURNING *
    ), published AS (
        UPDATE document_outputs SET status = 'ready' WHERE job_id IN (SELECT id FROM finished) AND id = ANY(?) RETURNING id
    ) SELECT * FROM finished`, [outcome.status, outcome.progress, JSON.stringify(outcome.result), outcome.errorMessage || '',
        now, now, outcome.status, job.id, job.execution_epoch, job.id, ids, ids.length, ids]);
    if (!row) throw new Error('任务已取消或输出不完整，请检查后重试。');
    return row;
}

function discardUnpublished(jobId) {
    return query("DELETE FROM document_outputs WHERE job_id = ? AND status = 'staged' RETURNING file_path", [jobId]);
}

module.exports = { createPdfVersion, deletePdfVersion, publishPdfJob, discardUnpublished };
