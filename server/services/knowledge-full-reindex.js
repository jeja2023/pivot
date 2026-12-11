'use strict';

const { queryOne, transaction } = require('../db/client');
const { isSuperAdmin } = require('../permissions');
const { createKnowledgeIngestionQueue } = require('./knowledge-ingestion-jobs');

const BATCH_SIZE = 40;
const MAX_ACTIVE_JOBS = 200;
const ACTIVE_RUN = "status IN ('queued', 'running')";
const ELIGIBLE_DOCUMENT = `deleted_at IS NULL AND index_stage_of IS NULL AND status <> 'source_staging'
    AND COALESCE(lifecycle_status, 'published') NOT IN ('archived', 'expired')
    AND source_path IS NOT NULL AND source_path <> ''`;

function presentRun(row) {
    if (!row) return null;
    return {
        id: Number(row.id), status: row.status, total: Number(row.total),
        scanned: Number(row.scanned), scheduled: Number(row.scheduled), alreadyProcessing: Number(row.already_processing),
        createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at || null
    };
}

async function getLatestFullKnowledgeReindex() {
    return presentRun(await queryOne('SELECT * FROM knowledge_full_reindex_runs ORDER BY id DESC LIMIT 1'));
}

async function requestFullKnowledgeReindex(actor, { transaction: transact = transaction } = {}) {
    if (!isSuperAdmin(actor) || !actor.id) throw Object.assign(new Error('只有系统管理员可重建全部知识库向量。'), { status: 403 });
    return transact(async trx => {
        const active = () => trx.queryOne(`SELECT * FROM knowledge_full_reindex_runs WHERE ${ACTIVE_RUN}`);
        const existing = await active();
        if (existing) return { run: presentRun(existing), deduplicated: true };
        const created = await trx.queryOne(`
            INSERT INTO knowledge_full_reindex_runs (requested_by, status, upper_doc_id, total)
            SELECT ?, 'queued', COALESCE(MAX(id), 0), COUNT(*) FROM knowledge_docs WHERE ${ELIGIBLE_DOCUMENT}
            ON CONFLICT DO NOTHING RETURNING *
        `, [actor.id]);
        const row = created || await active() || await trx.queryOne('SELECT * FROM knowledge_full_reindex_runs ORDER BY id DESC LIMIT 1');
        return { run: presentRun(row), deduplicated: !created };
    });
}

async function scheduleFullKnowledgeReindexBatch({ batchSize = BATCH_SIZE } = {}, { transaction: transact = transaction } = {}) {
    return transact(async trx => {
        const run = await trx.queryOne(`SELECT * FROM knowledge_full_reindex_runs WHERE ${ACTIVE_RUN} FOR UPDATE SKIP LOCKED`);
        if (!run) return null;
        const actor = await trx.queryOne("SELECT id, username, role FROM users WHERE id = ? AND deleted_at IS NULL AND status = 'active' FOR SHARE", [run.requested_by]);
        if (!isSuperAdmin(actor)) return presentRun(await trx.queryOne(`UPDATE knowledge_full_reindex_runs
            SET status = 'cancelled', completed_at = NOW(), updated_at = NOW() WHERE id = ? RETURNING *`, [run.id]));
        const active = await trx.queryOne(`SELECT COUNT(*) AS count FROM (
            SELECT id FROM knowledge_ingestion_jobs WHERE status IN ('queued', 'running', 'retry_wait') LIMIT ?
        ) pending`, [MAX_ACTIVE_JOBS]);
        const limit = Math.min(Math.max(1, Number.parseInt(batchSize, 10) || BATCH_SIZE), BATCH_SIZE, MAX_ACTIVE_JOBS - Number(active.count));
        if (limit <= 0) return presentRun(run);
        const rows = await trx.query(`SELECT id, user_id FROM knowledge_docs WHERE id > ? AND id <= ? AND ${ELIGIBLE_DOCUMENT}
            ORDER BY id LIMIT ? FOR SHARE`, [run.cursor_doc_id, run.upper_doc_id, limit + 1]);
        const batch = rows.slice(0, limit);
        // 任务入队与游标在同一事务提交，进程中断后由其他 Worker 继续领取。
        const queue = createKnowledgeIngestionQueue({ queryOne: trx.queryOne.bind(trx) });
        let scheduled = 0;
        let alreadyProcessing = 0;
        for (const doc of batch) {
            const result = await queue.enqueue({
                docId: doc.id, userId: doc.user_id, priority: -5, force: true,
                payload: { force: true, requestedBy: actor.id, fullReindexRunId: Number(run.id) }
            });
            if (result.started) scheduled += 1;
            else if (result.reason === 'already_processing') alreadyProcessing += 1;
            else throw new Error('全库重建文档尚未进入索引队列。');
        }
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
    let active = null;
    function tick() {
        if (active) return;
        active = scheduleFullKnowledgeReindexBatch()
            .catch(error => logger?.warn({ err: error.message }, '知识库全库重建调度暂未完成，将从上次进度继续'))
            .finally(() => { active = null; });
    }
    return {
        start() {
            if (timer) return;
            timer = setInterval(tick, 2000);
            timer.unref?.();
            tick();
        },
        async stop() {
            clearInterval(timer);
            timer = null;
            await active;
        }
    };
}

module.exports = { createFullKnowledgeReindexWorker, getLatestFullKnowledgeReindex, requestFullKnowledgeReindex, scheduleFullKnowledgeReindexBatch };
