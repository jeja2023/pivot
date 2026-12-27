'use strict';

const { transaction } = require('../db/client');
const { isSuperAdmin } = require('../permissions');
const { createDatabasePoll } = require('./database-poll');
const { limitKnowledgeLockWait } = require('../repositories/knowledge-ingestion-lease');
const { insertKnowledgeReindexJobs, lockProcessingDocumentsForCancellation } = require('../repositories/knowledge-reindex-jobs');
const { presentRun, latestFullRun, cancelReindexRun } = require('./knowledge-reindex-runs');

const BATCH_SIZE = 40;
const MAX_ACTIVE_JOBS = 200;
const ACTIVE_RUN = "kind = 'full' AND status IN ('queued', 'running') AND paused_at IS NULL";
const ELIGIBLE_DOCUMENT = `deleted_at IS NULL AND index_stage_of IS NULL AND status NOT IN ('source_staging', 'draft')
    AND COALESCE(lifecycle_status, 'published') NOT IN ('archived', 'expired')
    AND source_path IS NOT NULL AND source_path <> ''`;

let activeReindexPoll = null;

async function requestFullKnowledgeReindex(actor, { transaction: transact = transaction } = {}) {
    if (!isSuperAdmin(actor) || !actor.id) throw Object.assign(new Error('只有系统管理员可重建全部知识库向量。'), { status: 403 });
    const result = await transact(async trx => {
        const existing = await latestFullRun(trx);
        if (existing && !['completed', 'cancelled'].includes(existing.status)) return { run: existing, deduplicated: true };
        const created = await trx.queryOne(`
            INSERT INTO knowledge_full_reindex_runs (requested_by, status, upper_doc_id, total)
            SELECT ?, 'queued', COALESCE(MAX(id), 0), COUNT(*) FROM knowledge_docs WHERE ${ELIGIBLE_DOCUMENT}
            ON CONFLICT DO NOTHING RETURNING *
        `, [actor.id]);
        return { run: created ? presentRun(created) : await latestFullRun(trx), deduplicated: !created };
    });
    activeReindexPoll?.wake();
    return result;
}

async function scheduleFullKnowledgeReindexBatch({ batchSize = BATCH_SIZE } = {}, { transaction: transact = transaction } = {}) {
    return transact(async trx => {
        const run = await trx.queryOne(`SELECT * FROM knowledge_full_reindex_runs WHERE ${ACTIVE_RUN} FOR UPDATE SKIP LOCKED`);
        if (!run) return null;
        await limitKnowledgeLockWait(trx);
        const actor = await trx.queryOne("SELECT id, username, role FROM users WHERE id = ? AND deleted_at IS NULL AND status = 'active' FOR SHARE", [run.requested_by]);
        if (!isSuperAdmin(actor)) {
            await lockProcessingDocumentsForCancellation(trx, [run.id]);
            await cancelReindexRun(trx, run.id);
            return latestFullRun(trx);
        }
        const active = await trx.queryOne(`SELECT COUNT(*) AS count FROM (
            SELECT id FROM knowledge_ingestion_jobs WHERE status IN ('queued', 'running', 'retry_wait') LIMIT ?
        ) pending`, [MAX_ACTIVE_JOBS]);
        const limit = Math.min(Math.max(1, Number.parseInt(batchSize, 10) || BATCH_SIZE), BATCH_SIZE, MAX_ACTIVE_JOBS - Number(active.count));
        if (limit <= 0) return presentRun(run);
        const rows = await trx.query(`SELECT id, user_id FROM knowledge_docs WHERE id > ? AND id <= ? AND ${ELIGIBLE_DOCUMENT}
            ORDER BY id LIMIT ? FOR SHARE`, [run.cursor_doc_id, run.upper_doc_id, limit + 1]);
        const batch = rows.slice(0, limit);
        // 任务入队与游标在同一事务提交，进程中断后由其他 Worker 继续领取。
        const inserted = await insertKnowledgeReindexJobs(trx, batch, { runId: run.id, requestedBy: actor.id, full: true });
        const scheduled = inserted.size;
        const alreadyProcessing = batch.length - scheduled;
        const remaining = rows.length > batch.length;
        return presentRun(await trx.queryOne(`UPDATE knowledge_full_reindex_runs
            SET status = ?, cursor_doc_id = ?, scanned = scanned + ?, scheduled = scheduled + ?,
                already_processing = already_processing + ?, updated_at = NOW(),
                completed_at = CASE WHEN ? THEN NULL ELSE NOW() END
            WHERE id = ? RETURNING *`, [remaining ? 'running' : 'completed', batch.at(-1)?.id ?? run.cursor_doc_id,
            batch.length, scheduled, alreadyProcessing, remaining, run.id]));
    });
}

function createFullKnowledgeReindexWorker({ logger } = {}) {
    let timer = null;
    const poll = createDatabasePoll(() => scheduleFullKnowledgeReindexBatch(),
        (error, info) => logger?.warn({ err: error.message, ...info }, '知识库全库重建调度暂未完成，将从上次进度继续'),
        undefined,
        { idleBackoff: { baseMs: 2000, maxMs: 30000, idleThreshold: 2, isIdle: result => !result } });
    return {
        start() {
            if (timer) return;
            activeReindexPoll = poll;
            timer = setInterval(poll.tick, 2000);
            timer.unref?.();
            void poll.tick();
        },
        async stop() {
            clearInterval(timer);
            timer = null;
            if (activeReindexPoll === poll) activeReindexPoll = null;
            await poll.pending();
        }
    };
}

module.exports = { createFullKnowledgeReindexWorker, requestFullKnowledgeReindex, scheduleFullKnowledgeReindexBatch };
