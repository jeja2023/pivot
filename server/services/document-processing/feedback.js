'use strict';

const { query, queryOne } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');

function feedbackError(message, code = 'OCR_FEEDBACK_INVALID', status = 400) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    return error;
}

function createOcrFeedbackService({ canAccessDocumentJob }) {
    async function submitFeedback({ userId, pageId, correctedText, feedbackType = 'correction', consented = false }) {
        if (consented !== true) throw feedbackError('提交纠错反馈前需要明确授权该页文本用于改进评测。', 'OCR_FEEDBACK_CONSENT_REQUIRED');
        const page = await queryOne('SELECT * FROM document_pages WHERE id = ?', [Number(pageId)]);
        if (!page || !await canAccessDocumentJob({ userId, jobId: page.job_id, sourceModule: 'ocr_app' })) return null;
        const corrected = String(correctedText || '').slice(0, 1_000_000);
        if (!corrected.trim() || corrected === String(page.raw_text || page.text || '')) throw feedbackError('请先保存或输入与原始识别不同的修订文本，再提交纠错反馈。', 'OCR_FEEDBACK_NO_CHANGE');
        const now = getBeijingTimestamp();
        const row = await queryOne(`
            INSERT INTO document_ocr_feedback (user_id, job_id, page_id, content_revision, feedback_type, original_text, corrected_text, consented, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?) RETURNING *
        `, [userId, page.job_id, page.id, Math.max(Number(page.content_revision || 1), 1), String(feedbackType || 'correction').slice(0, 40), String(page.raw_text || page.text || ''), corrected, now, now]);
        return serializeFeedback(row);
    }

    async function listFeedback({ status = 'pending', limit = 50 }) {
        const normalized = ['pending', 'approved', 'rejected'].includes(String(status)) ? String(status) : 'pending';
        const rows = await query('SELECT * FROM document_ocr_feedback WHERE status = ? ORDER BY created_at ASC LIMIT ?', [normalized, Math.min(Math.max(Number(limit) || 50, 1), 200)]);
        return rows.map(serializeFeedback);
    }

    async function feedbackComparison(feedbackId) {
        const row = await queryOne("SELECT * FROM document_ocr_feedback WHERE id = ? AND consented = 1 AND status = 'pending'", [Number(feedbackId)]);
        if (!row) return null;
        // 仅返回发生修改的片段，不向审核页面发送整份原文。
        const mask = value => String(value).replace(/[\w.+-]+@[\w.-]+/gu, '【邮箱】')
            .replace(/\d[\d -]{5,}\d[Xx]?/gu, '【号码】')
            .replace(/(姓名|联系人|住址|地址)\s*[:：]?[^，。\s]+/gu, '$1【已隐藏】');
        const before = mask(row.original_text);
        const after = mask(row.corrected_text);
        let start = 0, tail = 0;
        const shorter = Math.min(before.length, after.length);
        while (start < shorter && before[start] === after[start]) start++;
        while (start + tail < shorter && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
        const clip = text => text.slice(Math.max(0, start - 8), Math.min(start + 200, text.length - tail + 8));
        return { ...serializeFeedback(row), before: clip(before), after: clip(after),
            incomplete: before === after || Math.max(before.length, after.length) - start - tail > 192 };
    }

    async function reviewFeedback({ reviewerUserId, feedbackId, status, reviewNote = '' }) {
        const normalized = ['approved', 'rejected'].includes(String(status)) ? String(status) : '';
        if (!normalized) throw feedbackError('反馈审核状态只能是通过或拒绝。', 'OCR_FEEDBACK_STATUS_INVALID');
        const row = await queryOne(`
            UPDATE document_ocr_feedback SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
            WHERE id = ? AND status = 'pending' RETURNING *
        `, [normalized, String(reviewNote || '').slice(0, 1000), reviewerUserId, getBeijingTimestamp(), getBeijingTimestamp(), Number(feedbackId)]);
        if (!row) throw feedbackError('反馈不存在或已审核。', 'OCR_FEEDBACK_NOT_PENDING', 409);
        return serializeFeedback(row);
    }

    function serializeFeedback(row) {
        return { id: row.id, jobId: row.job_id, pageId: row.page_id, contentRevision: Number(row.content_revision || 1), feedbackType: row.feedback_type, status: row.status, consented: Boolean(row.consented), reviewNote: row.review_note || '', createdAt: row.created_at, reviewedAt: row.reviewed_at || '' };
    }

    return { listFeedback, feedbackComparison, reviewFeedback, submitFeedback };
}

module.exports = { createOcrFeedbackService };
