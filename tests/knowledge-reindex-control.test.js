'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { transaction, execute, queryOne } = require('../server/db/client');
const { SUPER_ADMIN_USERNAME } = require('../server/permissions');
const { requestFullKnowledgeReindex, scheduleFullKnowledgeReindexBatch } = require('../server/services/knowledge-full-reindex');
const { enqueueKnowledgeReindexBatch, controlKnowledgeReindexRun, listKnowledgeReindexRuns, cancelAllKnowledgeReindexRuns } = require('../server/services/knowledge-reindex-runs');
const { createKnowledgeIngestionQueue, createKnowledgeIngestionWorker } = require('../server/services/knowledge-ingestion-jobs');
const { lockCurrentKnowledgeLease } = require('../server/repositories/knowledge-ingestion-lease');
const { extractPdfTextWithPageFallback } = require('../server/services/document-processing/text-extraction');
const { generateEmbeddingsAdaptive } = require('../server/services/rag-index');
const migration = require('../server/db/migrations/knowledge-reindex-control');
const { createKnowledgeIndexStage, swapKnowledgeIndexStage } = require('../server/services/rag-index-staging');

async function withDocuments(check) {
    const rollback = new Error('回滚重建测试');
    await assert.rejects(transaction(async trx => {
        const admin = await trx.queryOne('SELECT id, username, role FROM users WHERE username = ?', [SUPER_ADMIN_USERNAME]);
        const user = await trx.queryOne("INSERT INTO users (username, password_hash) VALUES ('reindex_user', 'fixture') RETURNING id");
        await trx.execute("UPDATE knowledge_docs SET source_path = '' WHERE source_path <> ''");
        await trx.execute("UPDATE knowledge_ingestion_jobs SET status = 'completed' WHERE status IN ('queued','running','retry_wait','paused')");
        const docs = await trx.query(`INSERT INTO knowledge_docs (user_id, name, status, source_path)
            SELECT ?, '重建控制 ' || n, 'ready', 'fixture.txt' FROM generate_series(1, 4) n RETURNING id`, [user.id]);
        const deps = { ...trx, transaction: fn => fn(trx) };
        const queue = createKnowledgeIngestionQueue(deps);
        const list = actor => listKnowledgeReindexRuns(actor, deps);
        const control = (actor, id, action) => controlKnowledgeReindexRun(actor, id, action, deps);
        await check({ trx, admin, user, ids: docs.map(row => Number(row.id)), deps, queue, control, list });
        throw rollback;
    }), error => error === rollback);
}

test('重建进度只统计当前执行的分块，暂停保留进度，重新领取后不计旧进度', async () => withDocuments(async ({
    user, ids, deps, queue, control, list
}) => {
    const { run } = await enqueueKnowledgeReindexBatch({ actor: user, ids: ids.slice(0, 2), kind: 'selected' }, deps);
    const take = () => queue.claimNext({ workerId: 'progress-test' });
    const first = await take();
    const second = await take();
    const report = (job, percent) => queue.renewLease(job.id, job.locked_by, job.attempts,
        JSON.stringify({ ...job.payload, reindexProgress: { attempt: job.attempts, percent } }));
    const progress = async () => (await list(user)).find(item => item.id === run.id).inProgressPercentSum;
    assert.equal(await report(first, 60), true);
    assert.equal(await report(second, 75), true);
    assert.equal(await progress(), 135);
    assert.equal((await control(user, run.id, 'pause')).inProgressPercentSum, 135);
    assert.equal(await report(first, 90), false);
    await control(user, run.id, 'resume');
    const current = await take();
    assert.equal(current.payload.force, true);
    assert.equal(await progress(), 0);
    assert.equal(await report(first, 99), false);
    assert.equal(await report(current, 35), true);
    assert.equal(await progress(), 35);
    await queue.complete(current.id, { workerId: current.locked_by, attempts: current.attempts });
    assert.equal(await progress(), 0);
}));

test('全库重建暂停冻结游标，入队结束后仍可控制，终止后可重新发起', async () => withDocuments(async ({
    admin, user, deps, queue, control, list
}) => {
    const { run } = await requestFullKnowledgeReindex(admin, deps);
    const tick = () => scheduleFullKnowledgeReindexBatch({ batchSize: 2 }, deps);
    await assert.rejects(control(user, run.id, 'pause'), { status: 403 });
    assert.deepEqual(await list(user), []);
    assert.equal((await tick()).scanned, 2);
    assert.equal((await control(admin, run.id, 'pause')).status, 'paused');
    assert.equal(await tick(), null);
    assert.equal(await queue.claimNext(), null);
    const duplicate = await requestFullKnowledgeReindex(admin, deps);
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.run.status, 'paused');
    assert.equal((await control(admin, run.id, 'resume')).scanned, 2);
    await tick();
    const active = (await list(admin)).find(item => item.id === run.id);
    assert.deepEqual([active.status, active.scanned, active.unfinished], ['indexing', 4, 4]);
    assert.equal((await requestFullKnowledgeReindex(admin, deps)).deduplicated, true);
    const first = await queue.claimNext({ workerId: 'control' });
    await queue.complete(first.id, { workerId: first.locked_by, attempts: first.attempts, payload: { stage: 'published' } });
    const paused = await control(admin, run.id, 'pause');
    assert.equal(paused.succeeded, 1);
    assert.equal(paused.unfinished, 3);
    const cancelled = await control(admin, run.id, 'cancel');
    assert.deepEqual([cancelled.status, cancelled.succeeded, cancelled.cancelled], ['cancelled', 1, 3]);
    await assert.rejects(control(admin, run.id, 'resume'), { status: 409 });
    assert.equal((await requestFullKnowledgeReindex(admin, deps)).deduplicated, false);
}));

test('批量暂停撤销执行租约，继续后旧执行不能写入，终止不接管同一文档的独立重试', async () => withDocuments(async ({
    trx, user, ids, deps, queue, control, list
}) => {
    const other = { id: Number(user.id) + 1, username: 'manager', role: 'admin' };
    await queue.enqueue({ docId: ids[0], userId: user.id });
    const upload = await queue.claimNext({ workerId: 'upload' });
    await queue.fail(upload, new Error('上传等待重试'));
    await trx.execute("UPDATE knowledge_ingestion_jobs SET next_retry_at = NOW() + INTERVAL '1 hour' WHERE id = ?", [upload.id]);
    const batch = await enqueueKnowledgeReindexBatch({ actor: user, ids: ids.slice(0, 3), kind: 'error' }, deps);
    const partial = await enqueueKnowledgeReindexBatch({ actor: user, ids: [ids[3]], kind: 'partial' }, deps);
    assert.equal(batch.alreadyProcessing, 1);
    assert.equal(batch.scheduled, 2);
    const id = batch.run.id;
    assert.deepEqual((await list(user)).map(item => item.id), [partial.run.id, id]);
    assert.deepEqual(await list(other), []);
    await assert.rejects(control(other, id, 'cancel'), { status: 403 });
    await assert.rejects(control(user, id, 'invalid'), { status: 400 });
    await assert.rejects(control(user, id + 'x', 'pause'), { status: 400 });
    await assert.rejects(control(user, id + 1000, 'cancel'), { status: 404 });
    const take = () => queue.claimNext({ workerId: 'same-worker' });
    const old = await take();
    assert.equal(old.reindexRunId, id);
    await control(user, id, 'pause');
    await assert.rejects(control(user, id, 'pause'), { status: 409 });
    assert.equal((await queue.enqueue({ docId: old.docId, userId: user.id, force: true })).reason, 'already_processing');
    assert.equal((await take()).reindexRunId, partial.run.id);
    assert.equal(await take(), null);
    await control(user, id, 'resume');
    const current = await take();
    assert.equal(current.id, old.id);
    assert.equal(current.attempts, old.attempts + 1);
    const lease = job => ({ jobId: job.id, workerId: job.locked_by, attempts: job.attempts, docId: job.docId, userId: job.userId });
    assert.equal(await lockCurrentKnowledgeLease(trx, lease(old)), null);
    assert.equal(await queue.complete(old.id, lease(old)), false);
    assert.ok(await lockCurrentKnowledgeLease(trx, lease(current)));
    assert.equal((await control(user, id, 'cancel')).cancelled, 2);
    assert.equal(await lockCurrentKnowledgeLease(trx, lease(current)), null);
    assert.equal((await queue.fail(current, new Error('迟到失败'))).status, 'unchanged');
    assert.equal((await queue.findActiveJob(ids[0])).status, 'retry_wait');
    assert.equal((await queue.findActiveJob(ids[3])).status, 'running');
    assert.equal((await enqueueKnowledgeReindexBatch({ actor: user, ids: [old.docId], kind: 'selected' }, deps)).scheduled, 1);
}));

test('升级关联旧全库任务，旧版手动重建按文档控制，上传和 OCR 续处理保持独立', async () => withDocuments(async ({
    admin, user, ids, queue, trx, deps, list, control
}) => {
    const { run } = await requestFullKnowledgeReindex(admin, deps);
    const payload = { requestedBy: Number(user.id), force: true, resumeCoverage: false, refreshOcrLocations: false };
    await queue.enqueue({ docId: ids[0], userId: user.id, payload: { force: true, requestedBy: admin.id, fullReindexRunId: run.id } });
    await queue.enqueue({ docId: ids[1], userId: user.id, payload });
    await queue.enqueue({ docId: ids[2], userId: user.id, payload: { ...payload, force: false } });
    await queue.enqueue({ docId: ids[3], userId: user.id, payload: { ...payload, resumeCoverage: true } });
    await migration.downPg(trx);
    await migration.upPg(trx);
    const visible = await list(user);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].docId, ids[1]);
    assert.equal((await control(user, visible[0].id, 'pause')).status, 'paused');
    assert.equal((await queue.findActiveJob(ids[0])).reindexRunId, run.id);
    assert.equal((await queue.findActiveJob(ids[2])).reindexRunId, null);
    assert.equal((await queue.findActiveJob(ids[3])).reindexRunId, null);
    await migration.downPg(trx);
    assert.equal((await queue.findActiveJob(ids[1])).status, 'queued');
}));

test('大文档切换分块期间仍能终止，提交前复核租约并回滚旧索引的修改', { timeout: 10000 }, async () => {
    const user = await queryOne("INSERT INTO users (username, password_hash) VALUES ('reindex_swap', 'fixture') RETURNING id");
    let run;
    try {
        const doc = await queryOne(`INSERT INTO knowledge_docs (user_id, name, status, source_path)
            VALUES (?, '切换中止', 'ready', 'fixture.txt') RETURNING *`, [user.id]);
        const stage = await createKnowledgeIndexStage({ doc, userId: user.id });
        await execute("INSERT INTO knowledge_chunks (doc_id, content) VALUES (?, '旧索引'), (?, '新索引')", [doc.id, stage.id]);
        ({ run } = await enqueueKnowledgeReindexBatch({ actor: user, ids: [Number(doc.id)], kind: 'selected' }));
        const job = await queryOne(`UPDATE knowledge_ingestion_jobs SET status = 'running', attempts = 1, locked_by = 'swap'
            WHERE reindex_run_id = ? RETURNING id`, [run.id]);
        const lease = { jobId: job.id, reindexRunId: run.id, attempts: 1, workerId: 'swap' };
        const deps = { transaction: fn => transaction(trx => fn({
            ...trx,
            async execute(sql, params) {
                const changed = await trx.execute(sql, params);
                if (sql.startsWith('UPDATE knowledge_chunks SET doc_id')) {
                    await controlKnowledgeReindexRun(user, run.id, 'cancel');
                }
                return changed;
            }
        })) };
        await assert.rejects(swapKnowledgeIndexStage({ docId: doc.id, stageId: stage.id, userId: user.id, chunkCount: 1, lease, deps }),
            { code: 'KNOWLEDGE_JOB_LEASE_LOST' });
        assert.equal((await queryOne('SELECT content FROM knowledge_chunks WHERE doc_id = ?', [doc.id])).content, '旧索引');
        assert.equal((await queryOne('SELECT status FROM knowledge_ingestion_jobs WHERE id = ?', [job.id])).status, 'cancelled');
    } finally {
        await execute('DELETE FROM knowledge_ingestion_jobs WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM knowledge_docs WHERE user_id = ?', [user.id]);
        if (run) await execute('DELETE FROM knowledge_full_reindex_runs WHERE id = ?', [run.id]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    }
});

test('卡住的重建丢失租约后释放并发名额，迟到的返回不会完成任务', { timeout: 3000 }, async () => {
    const timers = [];
    let release, notify;
    const blocked = new Promise(resolve => { release = resolve; });
    const next = new Promise(resolve => { notify = resolve; });
    let claimed = 0;
    let signal;
    const completed = [];
    const queue = {
        recoverExpiredLeases: async () => ({}),
        claimNext: async () => claimed >= 2 ? null : { id: ++claimed, reindexRunId: 42, attempts: 1 },
        updateStage: async () => true,
        renewLease: async () => false,
        complete: async id => { completed.push(id); notify(); }
    };
    const worker = createKnowledgeIngestionWorker({
        queue, setIntervalFn(callback) { timers.push(callback); return {}; }, clearIntervalFn() {},
        processJob(job, options) {
            if (job.id === 2) return Promise.resolve({});
            signal = options.signal;
            return blocked;
        }
    });
    await worker.start();
    timers[1]();
    await next;
    assert.ok(signal.aborted);
    release({});
    await worker.shutdown();
    assert.deepEqual(completed, [2]);
});

test('重建取消传到 OCR 与向量分批请求，取消不能降级为不完整结果', async () => {
    const controller = new AbortController();
    const reason = new Error('已终止重建');
    let called = 0;
    await assert.rejects(extractPdfTextWithPageFallback('fixture.pdf', {
        signal: controller.signal,
        extractPdfTextByPage: async () => [{ pageNumber: 1 }, { pageNumber: 2 }],
        renderPdfPages: async () => [{ data: Buffer.from('fixture') }],
        ocrImageFile: async (_path, options) => {
            assert.equal(options.signal, controller.signal);
            called += 1;
            controller.abort(reason);
            throw reason;
        }
    }), error => error === reason);
    assert.equal(called, 1);
    await assert.rejects(generateEmbeddingsAdaptive(['样例一', '样例二'], null, null, null,
        { signal: controller.signal, allowPartial: true }), error => error === reason);
});

test('一键终止全部活动重建任务遵循权限隔离、释放队列且不影响独立上传任务', async () => withDocuments(async ({
    admin, user, ids, deps, queue, control, list
}) => {
    // 独立上传任务（无 reindex_run_id）必须保持不受一键终止影响
    await queue.enqueue({ docId: ids[0], userId: user.id });
    const full = await requestFullKnowledgeReindex(admin, deps);
    const singleA = await enqueueKnowledgeReindexBatch({ actor: user, ids: [ids[1]], kind: 'single' }, deps);
    const singleB = await enqueueKnowledgeReindexBatch({ actor: user, ids: [ids[2]], kind: 'single' }, deps);
    await control(user, singleB.run.id, 'pause');

    // 普通用户一键终止仅取消本人的个人重建任务，不触碰管理员全库任务或独立上传任务
    const userResult = await cancelAllKnowledgeReindexRuns(user, deps);
    assert.equal(userResult.cancelledRuns, 2);
    assert.equal(userResult.cancelledJobs, 2);
    assert.deepEqual(userResult.runIds, [singleA.run.id, singleB.run.id]);
    assert.equal((await queue.findActiveJob(ids[0])).status, 'queued');
    assert.equal(await queue.findActiveJob(ids[1]), null);
    assert.equal(await queue.findActiveJob(ids[2]), null);
    assert.ok((await list(admin)).some(item => item.id === full.run.id && item.status === 'queued'));

    // 终止后被阻塞文档可立即重新发起重建
    const reEnqueued = await enqueueKnowledgeReindexBatch({ actor: user, ids: [ids[1], ids[2]], kind: 'error' }, deps);
    assert.equal(reEnqueued.scheduled, 2);

    // 系统管理员一键终止可一次性清理全库任务与遗留批量/单文档任务，释放全部队列
    const adminResult = await cancelAllKnowledgeReindexRuns(admin, deps);
    assert.equal(adminResult.cancelledRuns, 2);
    assert.equal(adminResult.cancelledJobs, 2);
    assert.equal((await queue.findActiveJob(ids[0])).status, 'queued');
    assert.equal((await requestFullKnowledgeReindex(admin, deps)).deduplicated, false);
    const idleResult = await cancelAllKnowledgeReindexRuns(user, deps);
    assert.deepEqual(idleResult, { cancelledRuns: 0, cancelledJobs: 0, runIds: [] });
}));
