'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { queryOne, transaction } = require('../server/db/client');
const { SUPER_ADMIN_USERNAME } = require('../server/permissions');
const { requestFullKnowledgeReindex, scheduleFullKnowledgeReindexBatch } = require('../server/services/knowledge-full-reindex');
const { createKnowledgeSourceLifecycleWorker, enqueueKnowledgeSourceLifecycleEvent,
    getKnowledgeSourceLifecycleMetrics } = require('../server/services/knowledge-source-lifecycle');
const { hydrateManualKnowledgeArticleEmbeddings } = require('../server/services/knowledge-manual-embeddings');
const { flushAllWrites } = require('../server/services/db-write-queue');

async function withRollback(callback) {
    const rollback = new Error('回滚测试夹具');
    await assert.rejects(transaction(async trx => {
        await callback(trx, { transaction: fn => fn(trx) });
        throw rollback;
    }, { statementTimeoutMs: 90000 }), error => error === rollback);
}

test('全库重建持久化范围和批次进度，覆盖第 2,000 条之后的资料', { timeout: 90000 }, async () => withRollback(async (trx, deps) => {
    const actor = await trx.queryOne("SELECT id, username, role FROM users WHERE username = ? AND role = 'admin'", [SUPER_ADMIN_USERNAME]);
    assert.ok(actor);
    await assert.rejects(requestFullKnowledgeReindex({ id: actor.id, username: 'manager', role: 'admin' }, deps), { status: 403 });
    await trx.execute("UPDATE knowledge_docs SET source_path = '' WHERE source_path <> ''");
    await trx.execute("UPDATE knowledge_ingestion_jobs SET status = 'completed' WHERE status IN ('queued','running','retry_wait')");
    await trx.execute(`INSERT INTO knowledge_docs (user_id, name, status, source_path, lifecycle_status)
        SELECT ?, '全库重建样例 ' || n, 'ready', 'fixture.txt',
            CASE n WHEN 2003 THEN 'archived' WHEN 2004 THEN 'expired' ELSE 'published' END
        FROM generate_series(1, 2004) n`, [actor.id]);
    const requested = await requestFullKnowledgeReindex(actor, deps);
    assert.equal(requested.run.total, 2002);
    assert.equal(requested.run.status, 'queued');
    assert.deepEqual(await requestFullKnowledgeReindex(actor, deps), { run: requested.run, deduplicated: true });
    const outside = await trx.queryOne(`INSERT INTO knowledge_docs (user_id, name, status, source_path)
        VALUES (?, '任务提交后才新增的文档', 'ready', 'fixture.txt') RETURNING id`, [actor.id]);

    const first = await scheduleFullKnowledgeReindexBatch({}, deps);
    assert.equal(first.scanned, 40);
    assert.equal(first.status, 'running');
    const interruption = new Error('调度事务提交前中断');
    const interrupted = { async transaction(fn) {
        await trx.execute('SAVEPOINT reindex_before_publish');
        try {
            return await fn({
                ...trx,
                async queryOne(sql, params) {
                    if (sql.includes('scanned = scanned +')) throw interruption;
                    return trx.queryOne(sql, params);
                }
            });
        } catch (error) {
            await trx.execute('ROLLBACK TO SAVEPOINT reindex_before_publish');
            throw error;
        }
    } };
    await assert.rejects(scheduleFullKnowledgeReindexBatch({}, interrupted), error => error === interruption);
    const resumed = await trx.queryOne('SELECT scanned FROM knowledge_full_reindex_runs WHERE id = ?', [first.id]);
    const queued = await trx.queryOne(`SELECT COUNT(*) AS count FROM knowledge_ingestion_jobs
        WHERE payload_json::jsonb->>'fullReindexRunId' = ?`, [String(first.id)]);
    assert.equal(Number(resumed.scanned), 40);
    assert.equal(Number(queued.count), 40);
    let progress = first;
    while (progress.status === 'running') {
        await trx.execute("UPDATE knowledge_ingestion_jobs SET status = 'completed' WHERE status = 'queued'");
        const next = await scheduleFullKnowledgeReindexBatch({}, deps);
        assert.ok(next.scanned > progress.scanned && next.scanned <= 2002);
        progress = next;
    }
    assert.equal(progress.status, 'completed');
    assert.equal(progress.scheduled, 2002);
    const jobs = await trx.queryOne(`SELECT COUNT(*) AS count, COUNT(DISTINCT job.doc_id) AS distinct_docs,
            BOOL_OR(job.doc_id = ?) AS outside_range
        FROM knowledge_ingestion_jobs job
        WHERE job.payload_json::jsonb->>'fullReindexRunId' = ?`, [outside.id, String(requested.run.id)]);
    assert.deepEqual([Number(jobs.count), Number(jobs.distinct_docs), jobs.outside_range], [2002, 2002, false]);
}));

test('生命周期领取超时达到上限后终止，长期未处理的事件计入运维指标', async () => withRollback(async (trx, deps) => {
    const user = await trx.queryOne(`INSERT INTO users (username, password_hash, role, status)
        VALUES ('lifecycle-retry-fixture', 'fixture', 'user', 'active') RETURNING id`);
    const document = await trx.queryOne(`INSERT INTO knowledge_docs (user_id, name, status)
        VALUES (?, '来源停用测试', 'ready') RETURNING id`, [user.id]);
    const event = await enqueueKnowledgeSourceLifecycleEvent({ userId: user.id, legacyDocId: document.id, eventType: 'source_disabled' }, { trx });
    await trx.execute(`UPDATE knowledge_source_lifecycle_outbox SET status = 'claimed', attempts = 10,
        locked_at = NOW() - INTERVAL '1 day' WHERE id = ?`, [event.id]);
    const queued = await enqueueKnowledgeSourceLifecycleEvent({ userId: user.id, legacyDocId: document.id, eventType: 'source_expired' }, { trx });
    await trx.execute('UPDATE knowledge_source_lifecycle_outbox SET attempts = 10 WHERE id = ?', [queued.id]);
    const worker = createKnowledgeSourceLifecycleWorker({
        workerId: 'recovery-test',
        deps: { ...deps, execute: trx.execute.bind(trx), clearRagCacheForUser: () => {},
            graph: { invalidateKnowledgeGraphSources: async () => ({}) },
            wiki: { markWikiPagesStaleForDocument: async () => ({}) },
            memory: { markMemoriesForChangedSource: async () => ({}), sourceFingerprint: () => '',
                revokeMemoriesForSourceReference: async () => ({}), markMemoriesForSourceReview: async () => ({}) } }
    });
    await worker.runOnce();
    const stored = await trx.queryOne('SELECT status, attempts, last_error FROM knowledge_source_lifecycle_outbox WHERE id = ?', [event.id]);
    assert.equal(stored.status, 'failed');
    assert.equal(Number(stored.attempts), 10);
    assert.match(stored.last_error, /重试上限/);
    assert.equal((await trx.queryOne('SELECT status FROM knowledge_source_lifecycle_outbox WHERE id = ?', [queued.id])).status, 'failed');
    const metrics = await getKnowledgeSourceLifecycleMetrics(user.id, {}, { queryOne: trx.queryOne.bind(trx) });
    assert.equal(metrics.failed, 2);
    assert.equal(metrics.slo.met, false);
}));

test('人工文档向量补齐使用系统模型，用量计入资料所有者', async t => {
    const owner = await queryOne(`INSERT INTO users (username, password_hash, role, status)
        VALUES ('manual-embedding-owner', 'fixture', 'user', 'active') RETURNING id`);
    const actor = await queryOne('SELECT id, username, role FROM users WHERE username = ?', [SUPER_ADMIN_USERNAME]);
    const document = await queryOne(`INSERT INTO knowledge_docs (user_id, name, status)
        VALUES (?, '人工文章向量统计', 'lexical_ready') RETURNING id`, [owner.id]);
    await queryOne(`INSERT INTO knowledge_chunks (doc_id, content, chunk_index)
        VALUES (?, '审批规则必须复核。', 0) RETURNING id`, [document.id]);
    t.mock.method(require('axios'), 'post', async (url, { input, model }) => {
        assert.equal(url, 'https://192.0.2.17/v1/embeddings');
        assert.equal(model, 'manual-embedding-usage-fixture');
        const entries = Array.isArray(input) ? input : [input];
        return { status: 200, data: { data: entries.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) } };
    });
    const originalUrl = process.env.EMBEDDING_API_URL;
    const originalModel = process.env.EMBEDDING_MODEL;
    try {
        process.env.EMBEDDING_API_URL = 'https://192.0.2.17/v1/embeddings';
        process.env.EMBEDDING_MODEL = 'manual-embedding-usage-fixture';
        const result = await hydrateManualKnowledgeArticleEmbeddings({ legacyDocId: document.id, userId: owner.id, user: actor });
        assert.equal(result.status, 'ready');
        let usage;
        for (let i = 0; i < 30 && !usage; i += 1) {
            await flushAllWrites();
            usage = await queryOne(`SELECT usage.user_id, usage.token_count FROM model_usage_events usage
                JOIN models model ON model.id = usage.model_id
                WHERE usage.source = 'knowledge_manual_article_embedding' AND model.model_name = ?`, [process.env.EMBEDDING_MODEL]);
            if (!usage) await delay(100);
        }
        assert.equal(Number(usage?.user_id), Number(owner.id));
        assert.ok(Number(usage?.token_count) > 0);
    } finally {
        if (originalUrl === undefined) delete process.env.EMBEDDING_API_URL;
        else process.env.EMBEDDING_API_URL = originalUrl;
        if (originalModel === undefined) delete process.env.EMBEDDING_MODEL;
        else process.env.EMBEDDING_MODEL = originalModel;
    }
});
