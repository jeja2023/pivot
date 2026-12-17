'use strict';

const { queryOne } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const { mutateDocumentJob, reviewCounts, resetApprovals } = require('../../repositories/document-mutations');
const { parseJson } = require('./files');
const { canAccessDocumentJob } = require('./review-assignments');

function conflict(message, code = 'REVIEW_NOT_READY') {
    return Object.assign(new Error(message), { status: 409, code });
}

function createPageReview({ getJobDetail, createCoverage, updateOcrBatchForJob }) {
    return async function savePageReview({ userId, pageId, revisedText, lowConfidenceConfirmed = false, expectedRevision, sourceModule = '' }) {
        const ref = await queryOne('SELECT job_id FROM document_pages WHERE id = ?', [Number(pageId)]);
        if (!ref) return null;
        const jobId = ref.job_id;
        const saved = await mutateDocumentJob(jobId, async (trx, job) => {
            if (!await canAccessDocumentJob({ userId, jobId, sourceModule, db: trx })) return false;
            if (!['succeeded', 'partial_success', 'needs_review', 'failed'].includes(job.status)) {
                throw conflict('请等待识别结束后再保存复核。');
            }
            const current = Number(job.content_revision || 1);
            const ocr = job.source_module === 'ocr_app';
            if ((ocr || expectedRevision != null) && Number(expectedRevision) !== current) {
                throw conflict('识别结果已更新，请刷新后核对修改再保存。', 'REVIEW_REVISION_CONFLICT');
            }
            const page = await trx.queryOne('SELECT * FROM document_pages WHERE id = ? AND job_id = ? FOR UPDATE', [pageId, jobId]);
            if (!page) return false;
            const manual = page.processing_state === 'failed';
            if (ocr && !manual && !['succeeded', 'text_extracted'].includes(page.processing_state)) throw conflict('本页尚未处理完成，请稍后重试。');
            if (typeof revisedText !== 'string' || revisedText.length > 1000000 || (ocr && !revisedText.trim())) {
                throw Object.assign(new Error('请输入有效的复核正文，长度不能超过一百万字。'), { status: 400 });
            }
            const details = parseJson(page.result_json, {});
            const config = parseJson(job.config_json, {});
            const threshold = Number(config.confidenceThreshold ?? 0.75);
            const requiresConfirmation = ocr && (manual || page.ocr_status === 'needs_review' ||
                (details.engine !== 'native' && page.confidence != null && Number(page.confidence) < threshold) ||
                (details.issues || []).some(issue => ['unknown_confidence', 'low_confidence'].includes(issue.type)));
            if (requiresConfirmation && lowConfidenceConfirmed !== true) throw conflict('请先核对本页原件并勾选低置信度确认。', 'REVIEW_CONFIRMATION_REQUIRED');
            const original = page.raw_text ?? page.text ?? '';
            const aligned = revisedText === original && !manual;
            const alignment = aligned ? 'aligned' : 'unaligned';
            const changed = revisedText !== page.text;
            const next = current + 1;
            const now = getBeijingTimestamp();
            const confirmed = lowConfidenceConfirmed ? 1 : 0;
            const existing = await trx.queryOne('SELECT id FROM document_reviews WHERE page_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', [page.id, userId]);
            if (existing) {
                await trx.execute(`UPDATE document_reviews SET review_status = 'reviewed', revised_text = ?, low_confidence_confirmed = ?, reviewed_at = ?, updated_at = ?
                    WHERE id = ? AND user_id = ?`, [revisedText, confirmed, now, now, existing.id, userId]);
            } else {
                await trx.execute(`INSERT INTO document_reviews (user_id, file_id, job_id, page_id, review_status, original_text, revised_text, low_confidence_confirmed, reviewed_at, created_at, updated_at)
                    VALUES (?, ?, ?, ?, 'reviewed', ?, ?, ?, ?, ?, ?)`, [userId, page.file_id, jobId, page.id, original, revisedText, confirmed, now, now, now]);
            }
            if (manual) {
                details.manualEntry = true;
                delete details.errorMessage;
                delete details.errorCode;
            }
            await trx.execute(`UPDATE document_pages SET text = ?, text_length = ?, ocr_status = 'reviewed', processing_state = 'succeeded',
                result_json = ?, content_revision = ?, alignment_status = ?, updated_at = ? WHERE id = ?`,
            [revisedText, revisedText.length, JSON.stringify({ ...details, reviewed: true, humanVerified: Boolean(confirmed) }), next, alignment, now, page.id]);
            await trx.execute(`INSERT INTO document_page_revisions (user_id, file_id, job_id, page_id, revision, base_revision, source_kind, raw_text,
                effective_text, alignment_status, review_status, low_confidence_confirmed, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'review', ?, ?, ?, 'reviewed', ?, ?)`,
            [userId, page.file_id, jobId, page.id, next, current, original, revisedText, alignment, confirmed, now]);
            await trx.execute(`UPDATE document_ocr_blocks SET effective_text = CASE WHEN ? THEN raw_text ELSE '' END,
                alignment_status = ?, result_revision = ?, updated_at = ? WHERE page_id = ? AND user_id = ?`,
            [aligned, alignment, next, now, page.id, page.user_id]);
            if (changed) await resetApprovals(trx, jobId, now);
            await trx.execute(`UPDATE document_review_assignments SET status = 'in_review', updated_at = ?
                WHERE job_id = ? AND reviewer_user_id = ? AND status = 'assigned'`, [now, jobId, userId]);
            const { required, approvals } = await reviewCounts(trx, jobId);
            const pages = await trx.query('SELECT page_number, ocr_status, processing_state, text_length FROM document_pages WHERE job_id = ? ORDER BY page_number', [jobId]);
            const nums = rows => rows.map(p => Number(p.page_number));
            const result = parseJson(job.result_json, {});
            const coverage = createCoverage({
                sourcePageCount: Number(job.source_page_count) || pages.length,
                plannedPages: result.coverage?.plannedPages?.length ? result.coverage.plannedPages : nums(pages),
                processedPages: nums(pages.filter(p => ['succeeded', 'text_extracted'].includes(p.processing_state))),
                failedPages: nums(pages.filter(p => p.processing_state === 'failed'))
            });
            const pending = pages.some(p => p.ocr_status === 'needs_review');
            const reviewed = coverage.coverageComplete && !pending && approvals >= required;
            const status = reviewed ? 'succeeded' : coverage.coverageComplete ? 'needs_review' : 'partial_success';
            Object.assign(result, { reviewed, contentRevision: next, coverage, failedPages: coverage.failedPages, lowConfidence: pending,
                textLength: pages.reduce((sum, p) => sum + Number(p.text_length), 0) });
            delete result.outputs;
            await trx.execute(`UPDATE document_jobs SET content_revision = ?, review_state = ?, result_json = ?, updated_at = ?,
                status = ?, processed_page_count = ?, failed_page_count = ?, coverage_complete = ?, source_page_count = ?, planned_page_count = ?,
                error_message = CASE WHEN ? THEN '' ELSE error_message END WHERE id = ? AND user_id = ? AND content_revision = ?`,
            [next, reviewed ? 'reviewed' : 'pending', JSON.stringify(result), now, status, coverage.processedPageCount, coverage.failedPageCount,
                coverage.coverageComplete ? 1 : 0, coverage.sourcePageCount, coverage.plannedPageCount, coverage.coverageComplete, jobId, job.user_id, current]);
            return true;
        });
        if (!saved) return null;
        await updateOcrBatchForJob(jobId).catch(() => {});
        return getJobDetail({ userId, jobId, sourceModule });
    };
}

module.exports = { createPageReview };
