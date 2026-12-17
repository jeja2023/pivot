'use strict';

const database = require('../../db/client');
const { query, queryOne } = database;
const { mutateDocumentJob, resetApprovals, reviewCounts } = require('../../repositories/document-mutations');
const { getBeijingTimestamp } = require('../../time');

function reviewError(message, code = 'OCR_REVIEW_ASSIGNMENT_INVALID', status = 400) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    return error;
}

async function canAccessDocumentJob({ userId, jobId, sourceModule = '', db = database }) {
    const ownerJob = await db.queryOne(`
        SELECT j.*
        FROM document_jobs j
        WHERE j.id = ?
          AND (${sourceModule ? 'j.source_module = ? AND ' : ''}j.user_id = ?)
    `, sourceModule ? [Number(jobId), sourceModule, userId] : [Number(jobId), userId]);
    if (ownerJob) return ownerJob;

    try {
        const assignedJob = await db.queryOne(`
            SELECT j.*
            FROM document_jobs j
            WHERE j.id = ?
              AND (${sourceModule ? 'j.source_module = ? AND ' : ''}EXISTS (
                SELECT 1 FROM document_review_assignments a
                JOIN users reviewer ON reviewer.id = a.reviewer_user_id
                JOIN users owner ON owner.id = j.user_id AND owner.unit = reviewer.unit AND TRIM(owner.unit) <> ''
                WHERE a.job_id = j.id AND reviewer.deleted_at IS NULL AND reviewer.status = 'active' AND a.reviewer_user_id = ? AND a.status IN ('assigned', 'in_review')
              ))
        `, sourceModule ? [Number(jobId), sourceModule, userId] : [Number(jobId), userId]);
        return assignedJob || null;
    } catch (_error) {
        return null;
    }
}

async function assignReviewers({ ownerUserId, jobId, reviewerUserIds = [], note = '' }) {
    const job = await queryOne(`SELECT j.*, u.unit FROM document_jobs j JOIN users u ON u.id = j.user_id WHERE j.id = ? AND j.user_id = ? AND j.source_module = 'ocr_app'`, [Number(jobId), ownerUserId]);
    if (!job) return null;
    const ids = [...new Set((Array.isArray(reviewerUserIds) ? reviewerUserIds : [reviewerUserIds]).map(value => Number.parseInt(value, 10)).filter(value => Number.isSafeInteger(value) && value > 0 && value !== Number(ownerUserId)))];
    if (ids.length > 20) throw reviewError('每次最多分派 20 人。');
    if (!ids.length) throw reviewError('请至少选择一位其他用户作为复核人。', 'OCR_REVIEWER_REQUIRED');
    if (!String(job.unit || '').trim()) throw reviewError('任务所有者未设置单位，不能分派组织复核人。', 'OCR_REVIEWER_UNIT_REQUIRED');
    const reviewers = await query(`SELECT id FROM users WHERE id = ANY(?) AND deleted_at IS NULL AND COALESCE(status, 'active') != 'disabled' AND unit = ?`, [ids, job.unit]);
    if (reviewers.length !== ids.length) throw reviewError('存在不可用的复核用户。', 'OCR_REVIEWER_UNAVAILABLE');
    const now = getBeijingTimestamp();
    await mutateDocumentJob(job.id, async (trx, current) => {
        if (!['needs_review', 'succeeded'].includes(current.status) || !current.coverage_complete) {
            throw reviewError('请先完成全部计划页的识别，再分派复核。', 'OCR_REVIEW_NOT_READY', 409);
        }
        await trx.execute(`UPDATE document_review_assignments SET status = 'revoked', updated_at = ?
            WHERE job_id = ? AND NOT (reviewer_user_id = ANY(?))`, [now, job.id, ids]);
        await resetApprovals(trx, job.id, now);
        for (const reviewerId of ids) {
            await trx.execute(`INSERT INTO document_review_assignments (job_id, owner_user_id, reviewer_user_id, status, assigned_by, note, created_at, updated_at)
                VALUES (?, ?, ?, 'assigned', ?, ?, ?, ?)
                ON CONFLICT (job_id, reviewer_user_id) DO UPDATE SET status = 'assigned', assigned_by = EXCLUDED.assigned_by,
                note = EXCLUDED.note, updated_at = EXCLUDED.updated_at`,
            [job.id, ownerUserId, reviewerId, ownerUserId, String(note || '').slice(0, 1000), now, now]);
        }
        await trx.execute(`UPDATE document_jobs SET review_state = 'pending', status = 'needs_review', updated_at = ?,
            result_json = (result_json::jsonb || '{"reviewed":false}'::jsonb)::text WHERE id = ?`, [now, job.id]);
    });
    return listReviewAssignments({ userId: ownerUserId, jobId: job.id, ownerOnly: true });
}

async function listReviewAssignments({ userId, jobId, ownerOnly = false }) {
    const job = ownerOnly
        ? await queryOne('SELECT * FROM document_jobs WHERE id = ? AND user_id = ?', [Number(jobId), userId])
        : await canAccessDocumentJob({ userId, jobId, sourceModule: 'ocr_app' });
    if (!job) return null;
    const rows = await query(`
        SELECT a.*, u.username, u.nickname, u.unit
        FROM document_review_assignments a
        JOIN users u ON u.id = a.reviewer_user_id
        WHERE a.job_id = ? AND a.status <> 'revoked' ORDER BY a.updated_at DESC, a.id DESC
    `, [job.id]);
    return rows.map(row => ({ id: row.id, reviewerUserId: row.reviewer_user_id, username: row.username, nickname: row.nickname || '', unit: row.unit || '', status: row.status, note: row.note || '', assignedAt: row.created_at, updatedAt: row.updated_at }));
}

async function listReviewCandidates({ ownerUserId, jobId }) {
    const job = await queryOne('SELECT j.*, u.unit FROM document_jobs j JOIN users u ON u.id = j.user_id WHERE j.id = ? AND j.user_id = ? AND j.source_module = ?', [Number(jobId), ownerUserId, 'ocr_app']);
    if (!job) return null;
    const ownerUnit = String(job.unit || '').trim();
    if (!ownerUnit) {
        const empty = [];
        empty.ownerUnit = '';
        empty.reason = 'NO_OWNER_UNIT';
        return empty;
    }
    const rows = await query(`
        SELECT id, username, nickname, unit
        FROM users
        WHERE id <> ? AND deleted_at IS NULL AND COALESCE(status, 'active') != 'disabled'
          AND unit = ?
        ORDER BY username ASC LIMIT 100
    `, [ownerUserId, ownerUnit]);
    const candidates = rows.map(row => ({ id: row.id, username: row.username, nickname: row.nickname || '', unit: row.unit || '' }));
    candidates.ownerUnit = ownerUnit;
    candidates.reason = rows.length ? '' : 'NO_COLLEAGUES';
    return candidates;
}

async function completeReview({ userId, jobId, expectedRevision }) {
    const result = await mutateDocumentJob(Number(jobId), async (trx, job) => {
        if (Number(userId) === Number(job.user_id) || !await canAccessDocumentJob({ userId, jobId, sourceModule: 'ocr_app', db: trx })) return null;
        if (expectedRevision != null && Number(expectedRevision) !== Number(job.content_revision)) {
            throw reviewError('内容已变化，请重新核对。', 'REVIEW_REVISION_CONFLICT', 409);
        }
        const unresolved = await trx.queryOne(`SELECT COUNT(*) AS total, COUNT(*) FILTER (
            WHERE processing_state NOT IN ('succeeded','text_extracted') OR ocr_status IN ('failed','needs_review','pending')
        ) AS pending FROM document_pages WHERE job_id = ?`, [job.id]);
        if (job.status !== 'needs_review' || !job.coverage_complete || !Number(unresolved.total) || Number(unresolved.pending)) {
            throw reviewError('仍有失败或待复核的页面，请逐页核对后再确认。', 'OCR_REVIEW_INCOMPLETE', 409);
        }
        const now = getBeijingTimestamp();
        const accepted = await trx.execute(`UPDATE document_review_assignments SET status = 'approved', updated_at = ?
            WHERE job_id = ? AND reviewer_user_id = ? AND status = 'in_review'`, [now, job.id, userId]);
        if (!accepted) throw reviewError('请先核对并保存当前版本的复核内容。', 'OCR_REVIEW_NO_PAGE_CHANGES');
        const { approvals, required } = await reviewCounts(trx, job.id);
        const done = approvals >= required;
        if (done) {
            await trx.execute(`UPDATE document_jobs SET review_state = 'reviewed', status = 'succeeded', completed_at = ?, updated_at = ?,
                result_json = (result_json::jsonb || '{"reviewed":true}'::jsonb)::text WHERE id = ?`, [now, now, job.id]);
            await trx.execute(`UPDATE document_review_assignments SET status = 'closed', updated_at = ?
                WHERE job_id = ? AND status IN ('assigned', 'in_review')`, [now, job.id]);
        }
        return { approvals, required, doubleConfirmed: approvals >= 2, status: done ? 'reviewed' : 'awaiting_second_reviewer' };
    });
    if (!result) throw reviewError('当前用户没有可完成的复核分派。', 'OCR_REVIEW_ASSIGNMENT_REQUIRED', 403);
    return result;
}

module.exports = { assignReviewers, canAccessDocumentJob, completeReview, listReviewAssignments, listReviewCandidates };
