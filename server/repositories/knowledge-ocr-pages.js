'use strict';

const { query, execute } = require('../db/client');

async function attachOcrProgress(docs, userId) {
    const owned = new Map(docs.filter(doc => Number(doc.user_id) === Number(userId) && /\.pdf$/i.test(doc.name))
        .map(doc => [Number(doc.id), doc]));
    if (!owned.size) return;
    const jobs = await query(`
        SELECT doc_id, attempts, status, payload_json FROM knowledge_ingestion_jobs
        WHERE user_id = ? AND doc_id = ANY(?::bigint[]) AND job_type = 'index'
          AND status IN ('queued', 'running', 'retry_wait', 'paused')
    `, [userId, [...owned.keys()]]);
    for (const job of jobs) {
        const doc = owned.get(Number(job.doc_id));
        if (!doc) continue;
        doc.index_job_status = job.status;
        if (!['running', 'paused'].includes(job.status)) continue;
        let progress;
        try { progress = JSON.parse(job.payload_json)?.ocrProgress; } catch { continue; }
        // 仅暴露本次执行的数字进度，旧租约的记录和内部任务参数不得返回前端。
        if (progress?.attempt !== Number(job.attempts)) continue;
        const { processed, total, retry, indexPercent } = progress;
        if (![processed, total, retry].every(Number.isSafeInteger) || processed < 0 || total < 1 || processed > total || retry < 0) continue;
        doc.ocr_progress = { processed, total, retry };
        if (Number.isSafeInteger(indexPercent)) doc.ocr_progress.indexPercent = indexPercent;
    }
}

async function loadPages(docId, userId, sourceHash) {
    if (!/^[a-f0-9]{64}$/i.test(String(sourceHash || ''))) return new Map();
    const rows = await query(`
        SELECT p.page_no, p.content FROM knowledge_pdf_ocr_pages p
        JOIN knowledge_docs d ON d.id = p.doc_id
        WHERE d.id = ? AND d.user_id = ? AND d.deleted_at IS NULL AND p.source_hash = ?
        ORDER BY p.page_no
    `, [docId, userId, sourceHash]);
    return new Map(rows.map(row => [Number(row.page_no), String(row.content || '')]));
}

async function savePage(docId, userId, sourceHash, pageNo, content, location = null, lease = null) {
    if (!/^[a-f0-9]{64}$/i.test(String(sourceHash || '')) || !Number.isSafeInteger(pageNo) || pageNo < 1 || !String(content || '').trim()) return;
    // 先锁定原件再复核执行租约，避免取消与迟到的页面写入交错。
    const changed = await execute(`
        WITH target AS MATERIALIZED (
            SELECT id, user_id FROM knowledge_docs
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR KEY SHARE
        )
        INSERT INTO knowledge_pdf_ocr_pages (doc_id, source_hash, page_no, content, location_json, updated_at)
        SELECT d.id, ?, ?, ?, ?::jsonb, NOW() FROM target d
        WHERE ?::boolean OR EXISTS (
            SELECT 1 FROM knowledge_ingestion_jobs j WHERE j.id = ? AND j.doc_id = d.id AND j.user_id = d.user_id
              AND j.status = 'running' AND j.locked_by = ? AND j.attempts = ? FOR SHARE
        )
        ON CONFLICT (doc_id, source_hash, page_no) DO UPDATE SET content = EXCLUDED.content, location_json = EXCLUDED.location_json, updated_at = EXCLUDED.updated_at
    `, [docId, userId, sourceHash, pageNo, String(content).slice(0, 500000), JSON.stringify(location || {}),
        !lease, lease?.jobId ?? null, lease?.workerId ?? null, lease?.attempts ?? null]);
    if (lease && !changed) throw Object.assign(new Error('知识库索引任务已停止，未写入扫描页。'), { code: 'KNOWLEDGE_JOB_LEASE_LOST' });
}

async function loadLocation(docId, userId, sourceHash, pageNo) {
    if (!/^[a-f0-9]{64}$/i.test(String(sourceHash || ''))) return null;
    const rows = await query(`SELECT p.location_json FROM knowledge_pdf_ocr_pages p JOIN knowledge_docs d ON d.id = p.doc_id
        WHERE d.id = ? AND d.user_id = ? AND d.deleted_at IS NULL AND p.source_hash = ? AND p.page_no = ?`, [docId, userId, sourceHash, pageNo]);
    return rows[0]?.location_json || null;
}

async function listPagesWithoutLocations(docId, userId, sourceHash) {
    if (!/^[a-f0-9]{64}$/i.test(String(sourceHash || ''))) return [];
    const rows = await query(`
        SELECT p.page_no FROM knowledge_pdf_ocr_pages p
        JOIN knowledge_docs d ON d.id = p.doc_id
        WHERE d.id = ? AND d.user_id = ? AND d.deleted_at IS NULL AND p.source_hash = ?
          AND (jsonb_typeof(p.location_json->'blocks') IS DISTINCT FROM 'array'
               OR CASE WHEN jsonb_typeof(p.location_json->'blocks') = 'array'
                  THEN jsonb_array_length(p.location_json->'blocks') = 0 ELSE true END)
        ORDER BY p.page_no
    `, [docId, userId, sourceHash]);
    return rows.map(row => Number(row.page_no));
}

async function clearOtherVersions(docId, userId, sourceHash) {
    if (!/^[a-f0-9]{64}$/i.test(String(sourceHash || ''))) return;
    await execute(`
        DELETE FROM knowledge_pdf_ocr_pages p USING knowledge_docs d
        WHERE p.doc_id = d.id AND d.id = ? AND d.user_id = ? AND p.source_hash <> ?
    `, [docId, userId, sourceHash]);
}

module.exports = { attachOcrProgress, loadPages, savePage, loadLocation, listPagesWithoutLocations, clearOtherVersions };
