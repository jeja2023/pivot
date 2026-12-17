'use strict';

const { query } = require('../db/client');

async function list(userId, runId, { requestKey = '' } = {}) {
    return query(`SELECT j.id, j.source_module, j.status, j.progress, j.error_message, f.original_name,
            j.source_page_count, j.processed_page_count, j.failed_page_count, j.omitted_pages_json,
            j.config_json::jsonb->>'operation' AS operation,
            COALESCE(outputs.files, '[]'::jsonb) AS files
        FROM document_jobs j JOIN document_files f ON f.id = j.file_id AND f.user_id = j.user_id
        LEFT JOIN LATERAL (SELECT jsonb_agg(to_jsonb(item) ORDER BY item.id) AS files FROM (
            SELECT id, file_name FROM document_outputs WHERE job_id = j.id AND user_id = j.user_id AND status = 'ready' AND (expires_at IS NULL OR expires_at > NOW())
                AND (j.source_module <> 'ocr_app' OR COALESCE(NULLIF(quality_json, '')::jsonb->>'contentRevision', '1') = j.content_revision::text)
            ORDER BY id DESC LIMIT 30) item) outputs ON TRUE
        WHERE j.user_id = ? AND j.chat_run_id = ? AND (? = '' OR j.idempotency_key = ?) AND f.deleted_at IS NULL
            AND j.source_module IN ('ocr_app', 'pdf_tools') ORDER BY j.id DESC LIMIT 20`, [userId, runId, requestKey, requestKey]);
}

async function getOrCreate(userId, runId, requestKey, create) {
    const [existing] = await list(userId, runId, { requestKey });
    if (existing) return existing;
    try {
        return await create();
    } catch (error) {
        // 由作业唯一索引仲裁并发提交，复用已入库的作业。创建流程会回收本次上传的副本。
        if (error?.code !== '23505' || error.constraint !== 'idx_document_jobs_chat_request') throw error;
        const [recorded] = await list(userId, runId, { requestKey });
        if (!recorded) throw error;
        return recorded;
    }
}

module.exports = { list, getOrCreate };
