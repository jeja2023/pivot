'use strict';

const { query, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { isSuperAdmin } = require('../permissions');
const { limitKnowledgeLockWait } = require('../repositories/knowledge-ingestion-lease');
const { insertKnowledgeReindexJobs, lockProcessingDocumentsForCancellation } = require('../repositories/knowledge-reindex-jobs');
const { buildDocumentAccessFilter, normalizeKnowledgeUser } = require('./knowledge-access');
const { clearRagCacheForUser } = require('./rag-cache');

const UNFINISHED = "status IN ('queued', 'running', 'retry_wait', 'paused')";
const RUN_PROGRESS = `
    SELECT r.*, counts.*
    FROM knowledge_full_reindex_runs r
    CROSS JOIN LATERAL (
        SELECT COUNT(*) FILTER (WHERE ${UNFINISHED}) AS unfinished,
               COUNT(*) FILTER (WHERE status = 'running') AS running,
               COUNT(*) FILTER (WHERE status = 'completed') AS succeeded,
               COUNT(*) FILTER (WHERE status = 'completed' AND stage = 'lexical_indexed') AS lexical_only,
               COUNT(*) AS tracked,
               COUNT(*) FILTER (WHERE status = 'failed') AS failed,
               COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled,
               JSON_AGG(JSON_BUILD_ARRAY(attempts, payload_json)) FILTER (
                   WHERE status IN ('running', 'paused') AND attempts > 0 AND payload_json LIKE '%"reindexProgress"%'
               ) AS partial_jobs,
               MAX(completed_at) AS last_completion
        FROM knowledge_ingestion_jobs WHERE reindex_run_id = r.id
    ) counts`;

// 暂停保留最后一次进度，任务重新领取时不能沿用旧执行的分块进度。
function sumPartialProgress(jobs) {
    let sum = 0;
    for (const [attempt, payload] of jobs || []) {
        let progress;
        try { progress = JSON.parse(payload)?.reindexProgress; } catch { continue; }
        if (progress?.attempt === attempt && Number.isInteger(progress.percent) && progress.percent > 0 && progress.percent < 100) {
            sum += progress.percent;
        }
    }
    return sum;
}

// 旧表的 completed 只代表入队完毕，最后一份资料结束之前仍然可以控制。
function presentRun(row) {
    if (!row) return null;
    const unfinished = Number(row.unfinished || 0);
    let status = row.status;
    if (status === 'completed' && unfinished) status = 'indexing';
    if (row.paused_at && !['completed', 'cancelled'].includes(status)) status = 'paused';
    return {
        id: Number(row.id), kind: row.kind, status, total: Number(row.total),
        ...(row.kind === 'single' ? { docId: Number(row.upper_doc_id) } : {}),
        requestedBy: Number(row.requested_by) || null,
        scanned: Number(row.scanned), scheduled: Number(row.scheduled), alreadyProcessing: Number(row.already_processing),
        unfinished, running: Number(row.running || 0), succeeded: Number(row.succeeded || 0),
        inProgressPercentSum: sumPartialProgress(row.partial_jobs),
        lexicalOnly: Number(row.lexical_only || 0), untracked: Math.max(0, Number(row.scheduled) - Number(row.tracked ?? row.scheduled)),
        failed: Number(row.failed || 0), cancelled: Number(row.cancelled || 0),
        createdAt: row.created_at, updatedAt: row.updated_at,
        completedAt: status === 'completed' ? row.last_completion || row.completed_at : status === 'cancelled' ? row.completed_at : null
    };
}

async function latestFullRun(trx) {
    return presentRun(await trx.queryOne(`${RUN_PROGRESS}
        WHERE r.id = (SELECT id FROM knowledge_full_reindex_runs WHERE kind = 'full' ORDER BY id DESC LIMIT 1)`));
}

async function listKnowledgeReindexRuns(actor, { query: read = query } = {}) {
    const admin = isSuperAdmin(actor);
    const rows = await read(`${RUN_PROGRESS}
        WHERE r.id IN (
            SELECT reindex_run_id FROM knowledge_ingestion_jobs WHERE reindex_run_id IS NOT NULL AND ${UNFINISHED}
            UNION (SELECT id FROM knowledge_full_reindex_runs WHERE requested_by = ? AND kind <> 'full' ORDER BY id DESC LIMIT 1)
            ${admin ? `UNION SELECT id FROM knowledge_full_reindex_runs WHERE status IN ('queued', 'running')
                UNION (SELECT id FROM knowledge_full_reindex_runs WHERE kind = 'full' ORDER BY id DESC LIMIT 1)` : ''}
        )
        ${admin ? '' : `AND r.kind <> 'full' AND r.requested_by = ?
            AND NOT EXISTS (SELECT 1 FROM knowledge_ingestion_jobs j WHERE j.reindex_run_id = r.id AND j.user_id <> ?)`}
        ORDER BY r.id DESC`, admin ? [actor.id] : [actor.id, actor.id, actor.id]);
    return rows.map(presentRun);
}

async function enqueueKnowledgeReindexBatch({ actor, ids, kind }, { transaction: transact = transaction } = {}) {
    const user = normalizeKnowledgeUser(actor);
    const access = buildDocumentAccessFilter(user, 'd');
    const affected = new Set();
    const items = [];
    let scheduled = 0;
    let alreadyProcessing = 0;
    const run = ids.length ? await transact(async trx => {
        await limitKnowledgeLockWait(trx);
        const docs = await trx.query(`SELECT d.id, d.user_id FROM knowledge_docs d
            WHERE d.id = ANY(?::bigint[]) AND d.deleted_at IS NULL AND d.index_stage_of IS NULL
              AND d.status NOT IN ('source_staging', 'draft') AND COALESCE(d.lifecycle_status, 'published') NOT IN ('archived', 'expired')
              AND d.source_path <> '' AND ${access.sql}
            ORDER BY d.id FOR SHARE`, [ids, ...access.params]);
        const owners = new Map(docs.map(doc => [Number(doc.id), Number(doc.user_id)]));
        const batch = await trx.queryOne(`INSERT INTO knowledge_full_reindex_runs
            (kind, requested_by, status, upper_doc_id, total, scanned, completed_at)
            VALUES (?, ?, 'completed', ?, ?, ?, NOW()) RETURNING id`, [kind, user.id, kind === 'single' ? ids[0] : 0, ids.length, ids.length]);
        const inserted = await insertKnowledgeReindexJobs(trx, docs, { runId: batch.id, requestedBy: user.id });
        for (const docId of ids) {
            const userId = owners.get(docId);
            if (inserted.has(docId)) {
                scheduled += 1;
                affected.add(userId);
                items.push({ docId, status: 'queued' });
            } else {
                if (userId) alreadyProcessing += 1;
                items.push({ docId, status: 'skipped', reason: userId ? 'already_processing' : 'source_missing' });
            }
        }
        if (!scheduled) {
            await trx.execute('DELETE FROM knowledge_full_reindex_runs WHERE id = ?', [batch.id]);
            return null;
        }
        const row = await trx.queryOne(`UPDATE knowledge_full_reindex_runs
            SET scheduled = ?, already_processing = ? WHERE id = ? RETURNING *`, [scheduled, alreadyProcessing, batch.id]);
        return presentRun({ ...row, unfinished: scheduled });
    }) : null;
    for (const owner of affected) clearRagCacheForUser(owner);
    return { run, scheduled, alreadyProcessing, items, affectedUsers: affected.size };
}

async function settleCancelledProcessingDocs(trx, docIds) {
    const uniqueDocIds = [...new Set((docIds || []).map(id => Number(id)).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!uniqueDocIds.length) return;
    await trx.execute(`UPDATE knowledge_docs
        SET status = 'error', error_message = '重建任务已终止，可重新发起重建', progress = 0, updated_at = ?
        WHERE id = ANY(?::bigint[]) AND status = 'processing' AND COALESCE(chunk_count, 0) = 0 AND deleted_at IS NULL
          AND NOT EXISTS (
              SELECT 1 FROM knowledge_ingestion_jobs j
              WHERE j.doc_id = knowledge_docs.id AND j.${UNFINISHED}
          )`, [getBeijingTimestamp(), uniqueDocIds]);
}

async function cancelReindexRun(trx, id) {
    const cancelled = await trx.query(`UPDATE knowledge_ingestion_jobs SET status = 'cancelled', stage = 'cancelled',
        locked_by = '', locked_at = NULL, next_retry_at = NULL, completed_at = NOW(), updated_at = NOW()
        WHERE reindex_run_id = ? AND ${UNFINISHED} RETURNING doc_id`, [id]);
    await settleCancelledProcessingDocs(trx, cancelled.map(row => row.doc_id));
    await trx.execute(`UPDATE knowledge_full_reindex_runs SET status = 'cancelled', paused_at = NULL,
        completed_at = NOW(), updated_at = NOW() WHERE id = ?`, [id]);
}

async function controlKnowledgeReindexRun(actor, id, action, { transaction: transact = transaction } = {}) {
    if (!/^[1-9]\d{0,15}$/.test(String(id)) || !Number.isSafeInteger(Number(id)) || !['pause', 'resume', 'cancel'].includes(action)) {
        throw Object.assign(new Error('重建任务或操作无效，请刷新后重试。'), { status: 400 });
    }
    return transact(async trx => {
        await limitKnowledgeLockWait(trx);
        const row = await trx.queryOne('SELECT * FROM knowledge_full_reindex_runs WHERE id = ? FOR UPDATE', [id]);
        if (!row) throw Object.assign(new Error('找不到重建任务，请刷新。'), { status: 404 });
        if (!isSuperAdmin(actor) && (row.kind === 'full' || Number(row.requested_by) !== Number(actor.id)
            || await trx.queryOne('SELECT id FROM knowledge_ingestion_jobs WHERE reindex_run_id = ? AND user_id <> ? LIMIT 1', [id, actor.id]))) {
            throw Object.assign(new Error('只能控制本人发起的个人资料重建任务。'), { status: 403 });
        }
        if (action === 'cancel') await lockProcessingDocumentsForCancellation(trx, [id]);
        // 与调度游标串行。锁定未结束的任务后再判断，已经发布的索引不能被追记为终止。
        const jobs = await trx.query(`SELECT id FROM knowledge_ingestion_jobs WHERE reindex_run_id = ? AND ${UNFINISHED} ORDER BY id FOR UPDATE`, [id]);
        if (row.status === 'cancelled' || (row.status === 'completed' && !jobs.length)
            || (action === 'resume' && !row.paused_at) || (action === 'pause' && row.paused_at)) {
            throw Object.assign(new Error('重建任务状态已变化，请刷新后重试。'), { status: 409 });
        }
        if (action === 'cancel') {
            await cancelReindexRun(trx, id);
        } else {
            if (action === 'pause') {
                // 保留 attempts 作为旧租约的代次，补回中断的尝试次数，继续时不消耗重试额度。
                await trx.execute(`UPDATE knowledge_ingestion_jobs SET status = 'paused', stage = 'paused',
                    max_attempts = max_attempts + CASE WHEN status = 'running' THEN 1 ELSE 0 END,
                    locked_by = '', locked_at = NULL, updated_at = NOW()
                    WHERE reindex_run_id = ? AND status IN ('queued', 'running', 'retry_wait')`, [id]);
            } else {
                await trx.execute(`UPDATE knowledge_ingestion_jobs SET status = 'queued', stage = 'queued',
                    next_retry_at = NULL, updated_at = NOW() WHERE reindex_run_id = ? AND status = 'paused'`, [id]);
            }
            await trx.execute(`UPDATE knowledge_full_reindex_runs SET paused_at = CASE WHEN ? THEN NOW() ELSE NULL END,
                updated_at = NOW() WHERE id = ?`, [action === 'pause', id]);
        }
        return presentRun(await trx.queryOne(`${RUN_PROGRESS} WHERE r.id = ?`, [id]));
    });
}

async function cancelAllKnowledgeReindexRuns(actor, { transaction: transact = transaction } = {}) {
    const admin = isSuperAdmin(actor);
    return transact(async trx => {
        await limitKnowledgeLockWait(trx);
        const rows = await trx.query(`SELECT r.id FROM knowledge_full_reindex_runs r
            WHERE r.status <> 'cancelled'
              AND (r.status IN ('queued', 'running')
                OR EXISTS (SELECT 1 FROM knowledge_ingestion_jobs j WHERE j.reindex_run_id = r.id AND j.${UNFINISHED}))
              ${admin ? '' : `AND r.kind <> 'full' AND r.requested_by = ?
                AND NOT EXISTS (SELECT 1 FROM knowledge_ingestion_jobs j WHERE j.reindex_run_id = r.id AND j.user_id <> ?)`}
            ORDER BY r.id FOR UPDATE`, admin ? [] : [actor.id, actor.id]);
        const runIds = rows.map(row => Number(row.id));
        if (!runIds.length) return { cancelledRuns: 0, cancelledJobs: 0, runIds: [] };
        await lockProcessingDocumentsForCancellation(trx, runIds);
        await trx.query(`SELECT id FROM knowledge_ingestion_jobs
            WHERE reindex_run_id = ANY(?::bigint[]) AND ${UNFINISHED} ORDER BY id FOR UPDATE`, [runIds]);
        const cancelled = await trx.query(`UPDATE knowledge_ingestion_jobs
            SET status = 'cancelled', stage = 'cancelled',
                locked_by = '', locked_at = NULL, next_retry_at = NULL, completed_at = NOW(), updated_at = NOW()
            WHERE reindex_run_id = ANY(?::bigint[]) AND ${UNFINISHED} RETURNING doc_id`, [runIds]);
        await settleCancelledProcessingDocs(trx, cancelled.map(row => row.doc_id));
        await trx.execute(`UPDATE knowledge_full_reindex_runs
            SET status = 'cancelled', paused_at = NULL, completed_at = NOW(), updated_at = NOW()
            WHERE id = ANY(?::bigint[])`, [runIds]);
        return { cancelledRuns: runIds.length, cancelledJobs: cancelled.length, runIds };
    });
}

module.exports = {
    presentRun,
    latestFullRun,
    listKnowledgeReindexRuns,
    enqueueKnowledgeReindexBatch,
    controlKnowledgeReindexRun,
    cancelReindexRun,
    cancelAllKnowledgeReindexRuns
};
