'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { query, queryOne, execute, transaction } = require('../server/db/client');
const { createKnowledgeIngestionQueue, createKnowledgeIngestionWorker } = require('../server/services/knowledge-ingestion-jobs');
const { enqueueKnowledgeReindexBatch } = require('../server/services/knowledge-reindex-runs');
const { createKnowledgeIndexStage, swapKnowledgeIndexStage } = require('../server/services/rag-index-staging');
const { indexKnowledgeGraphForChunks } = require('../server/services/knowledge-graph');
const { publishLegacyDocumentProjection } = require('../server/services/knowledge-content');
const { recoverKnowledgeChunkEmbeddings } = require('../server/services/knowledge-chunk-embeddings');
const { getEmbeddingProfile } = require('../server/services/rag-config');
const { isEmbeddingRecoveryPaused, noteEmbeddingRecoveryResult, createLexicalReadyScheduler,
    createEmbeddingProfileMismatchScheduler } = require('../server/services/knowledge-embedding-recovery');

async function fixture(t) {
    const user = await queryOne("INSERT INTO users (username,password_hash) VALUES (?, 'fixture') RETURNING id",
        [`kb_writer_${process.pid}_${Date.now()}`]);
    t.after(async () => {
        await execute('DELETE FROM knowledge_ingestion_jobs WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM knowledge_full_reindex_runs WHERE requested_by = ?', [user.id]);
        await execute('DELETE FROM knowledge_docs WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    });
    return user;
}

async function runningUpload(doc) {
    const job = await queryOne(`INSERT INTO knowledge_ingestion_jobs
        (doc_id,user_id,status,locked_by,attempts,idempotency_key)
        VALUES (?,?,'running','worker',1,?) RETURNING id`, [doc.id, doc.user_id, 'running:' + doc.id]);
    return { jobId: job.id, workerId: 'worker', attempts: 1 };
}

test('发布锁住任务期间续租跳过等待，其他执行者与已撤销租约不能续租', { timeout: 6000 }, async t => {
    const user = await fixture(t);
    const doc = await queryOne("INSERT INTO knowledge_docs (user_id,name,status) VALUES (?, '材料', 'processing') RETURNING *", [user.id]);
    const lease = await runningUpload(doc);
    const queue = createKnowledgeIngestionQueue();
    const renew = () => queue.renewLease(lease.jobId, lease.workerId, lease.attempts);
    assert.equal(await renew(), true);
    assert.ok((await queryOne('SELECT locked_at FROM knowledge_ingestion_jobs WHERE id = ?', [lease.jobId])).locked_at);
    await transaction(async trx => {
        await trx.queryOne('SELECT id FROM knowledge_ingestion_jobs WHERE id = ? FOR UPDATE', [lease.jobId]);
        assert.equal(await renew(), true);
        assert.equal(await queue.renewLease(lease.jobId, 'other', lease.attempts), false);
        await trx.execute("UPDATE knowledge_ingestion_jobs SET status = 'cancelled' WHERE id = ?", [lease.jobId]);
    });
    assert.equal(await renew(), false);
});

test('连接池排队期间不再领取新任务，恢复后可以继续领取', async () => {
    let saturated = true;
    let claims = 0;
    const worker = createKnowledgeIngestionWorker({
        queue: {
            recoverExpiredLeases: async () => ({}),
            claimNext: async () => { claims += 1; return null; }
        },
        poolSnapshot: () => ({ saturated }),
        processJob: async () => {},
        setIntervalFn: () => ({}), clearIntervalFn() {}
    });
    await worker.start();
    assert.equal(claims, 0);
    saturated = false;
    await worker.kick();
    assert.equal(claims, 1);
    await worker.stop();
});

test('普通上传切换中仍可独立续租，租约失效回滚，且锁等待只受事务级短时限约束', async t => {
    const user = await fixture(t);
    const doc = await queryOne("INSERT INTO knowledge_docs (user_id,name,status) VALUES (?,'原文','processing') RETURNING *", [user.id]);
    const stage = await createKnowledgeIndexStage({ doc, userId: user.id });
    await execute("INSERT INTO knowledge_chunks (doc_id,content) VALUES (?, '待发布')", [stage.id]);
    const lease = await runningUpload(doc);
    let checked = false;
    const deps = { transaction: (fn, options) => transaction(trx => fn({
        ...trx,
        async execute(sql, params) {
            const changed = await trx.execute(sql, params);
            if (sql.startsWith('UPDATE knowledge_chunks SET doc_id')) {
                const setting = await trx.queryOne("SELECT setting FROM pg_settings WHERE name = 'lock_timeout'");
                assert.ok(Number(setting.setting) > 0 && Number(setting.setting) <= 2000);
                await transaction(async other => {
                    await other.queryOne('SELECT id FROM knowledge_ingestion_jobs WHERE id = ? FOR UPDATE NOWAIT', [lease.jobId]);
                    await other.execute("UPDATE knowledge_ingestion_jobs SET status = 'cancelled' WHERE id = ?", [lease.jobId]);
                });
                checked = true;
            }
            return changed;
        }
    }), options) };
    await assert.rejects(swapKnowledgeIndexStage({ docId: doc.id, userId: user.id, stageId: stage.id, chunkCount: 1, lease, deps }),
        { code: 'KNOWLEDGE_JOB_LEASE_LOST' });
    assert.equal(checked, true);
    assert.equal((await queryOne('SELECT COUNT(*) AS n FROM knowledge_chunks WHERE doc_id = ?', [stage.id])).n, 1);
});

test('普通上传失去租约后通知解析器停止，不继续写入下一批或完成任务', async () => {
    const timers = [];
    let signal, claimed = false, writes = 0;
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    const queue = {
        recoverExpiredLeases: async () => ({}),
        claimNext: async () => {
            if (claimed) return null;
            claimed = true;
            return { id: 1, attempts: 1 };
        },
        updateStage: async () => true,
        renewLease: async () => false,
        complete: async () => { writes += 1; },
        fail: async () => { writes += 1; }
    };
    const worker = createKnowledgeIngestionWorker({
        queue, setIntervalFn(callback) { timers.push(callback); return {}; }, clearIntervalFn() {},
        async processJob(job, options) {
            signal = options.signal;
            await waiting;
            signal?.throwIfAborted();
            writes += 1;
        }
    });
    await worker.start();
    timers[1]();
    await new Promise(resolve => setImmediate(resolve));
    release();
    await worker.stop();
    assert.equal(signal?.aborted, true);
    assert.equal(writes, 0);
});

test('暂存图谱每批不重算全量证据，独立建图仍立即刷新', async () => {
    let refreshes = 0;
    const deps = {
        getDocumentName: async () => ({ name: '材料.txt' }),
        execute: async sql => { if (sql.includes('WITH target_entities')) refreshes += 1; return 0; },
        query: async () => []
    };
    const payload = { docId: 1, userId: 1, chunks: [{ chunkId: 2, content: '材料' }], deps };
    for (let i = 0; i < 3; i++) await indexKnowledgeGraphForChunks({ ...payload, deferGraphRefresh: true });
    assert.equal(refreshes, 0);
    await indexKnowledgeGraphForChunks(payload);
    assert.equal(refreshes, 1);
});

test('百份资料一次批量入队，保留原顺序和独立任务，活动摘要不读历史', async t => {
    const user = await fixture(t);
    const docs = await query(`INSERT INTO knowledge_docs (user_id,name,status,source_path)
        SELECT ?, '资料' || n, 'ready', 'fixture.txt' FROM generate_series(1,100) n RETURNING id`, [user.id]);
    const ids = docs.map(row => row.id).reverse();
    const queue = createKnowledgeIngestionQueue();
    await queue.enqueue({ docId: ids[0], userId: user.id });
    await execute("UPDATE knowledge_ingestion_jobs SET status='completed' WHERE doc_id = ?", [ids[0]]);
    await queue.enqueue({ docId: ids[1], userId: user.id });
    const statements = [];
    const result = await enqueueKnowledgeReindexBatch({ actor: user, ids, kind: 'selected' }, {
        transaction: fn => transaction(trx => fn(Object.fromEntries(['query', 'queryOne', 'execute'].map(method =>
            [method, (sql, args) => { statements.push(sql); return trx[method](sql, args); }]))))
    });
    assert.equal(result.scheduled, 99);
    assert.equal(result.alreadyProcessing, 1);
    assert.deepEqual(result.items.map(item => item.docId), ids);
    assert.equal(result.items[1].reason, 'already_processing');
    assert.equal(statements.filter(sql => sql.includes('INSERT INTO knowledge_ingestion_jobs')).length, 1);
    assert.ok(statements.length <= 5);
    assert.equal((await queue.getStatus(user.id)).completed, 1);
    const active = await queue.getStatus(user.id, { activeOnly: true });
    assert.deepEqual(active.statuses, { queued: 100 });
    assert.equal(active.pending, 100);
});

test('向量补齐只处理缺失和旧模型，保留引用与版本，拒绝过期租约和已删除文档', async t => {
    const user = await fixture(t);
    const doc = await queryOne(`INSERT INTO knowledge_docs (user_id,name,status,chunk_count,source_hash)
        VALUES (?, '制度', 'lexical_ready', 3, 'original') RETURNING *`, [user.id]);
    const config = { mode: 'http', http: { model: 'embedding-new', url: 'http://example.invalid' } };
    const profile = getEmbeddingProfile(config);
    await execute(`INSERT INTO knowledge_chunks (doc_id,content,heading_path,chunk_index,embedding,embedding_profile)
        VALUES (?, '保留', '', 0, '[1,0]', ?), (?, '补齐', '标题', 1, NULL, ''), (?, '换模型', '', 2, '[1,0]', 'old')`,
    [doc.id, profile, doc.id, doc.id]);
    await publishLegacyDocumentProjection({ legacyDocId: doc.id, userId: user.id, indexStatus: doc.status });
    const snapshot = () => query('SELECT version_id, citation_key, legacy_chunk_id FROM knowledge_citations WHERE document_id = (SELECT id FROM knowledge_documents WHERE legacy_doc_id = ?) ORDER BY id', [doc.id]);
    const before = await snapshot();
    assert.equal(before.length, 3);
    const lease = await runningUpload(doc);
    const params = { doc, userId: user.id, config, lease };
    const deps = {
        generate: async inputs => {
            assert.deepEqual(inputs, ['标题\n补齐', '换模型']);
            return inputs.map(() => [0, 1]);
        },
        ensureIndex: async () => {}
    };
    const failed = await recoverKnowledgeChunkEmbeddings(params, { generate: async () => { throw new Error('模型离线'); } });
    assert.equal(failed.stage, 'embedding_deferred');
    assert.deepEqual(await snapshot(), before);
    await assert.rejects(recoverKnowledgeChunkEmbeddings({ ...params, lease: { ...lease, attempts: 2 } }, deps),
        { code: 'KNOWLEDGE_JOB_LEASE_LOST' });
    const result = await recoverKnowledgeChunkEmbeddings(params, deps);
    assert.equal(result.indexed, 2);
    assert.equal(result.indexStatus, 'ready');
    const chunks = await query('SELECT embedding::text AS vector,embedding_profile FROM knowledge_chunks WHERE doc_id = ? ORDER BY id', [doc.id]);
    assert.deepEqual(chunks.map(row => row.vector), ['[1,0]', '[0,1]', '[0,1]']);
    assert.ok(chunks.every(row => row.embedding_profile === profile));
    assert.deepEqual(await snapshot(), before);
    assert.equal((await queryOne('SELECT COUNT(*) AS n FROM knowledge_document_versions WHERE legacy_doc_id = ?', [doc.id])).n, 1);
    await execute('UPDATE knowledge_docs SET deleted_at = NOW() WHERE id = ?', [doc.id]);
    assert.equal((await recoverKnowledgeChunkEmbeddings(params, deps)).skipped, true);
});

test('向量巡检连续失败后短暂停止，配置切换或恢复成功时不阻挡补齐', () => {
    const key = 'fixture-profile';
    for (let n = 0; n < 3; n++) noteEmbeddingRecoveryResult(key, false, 1000);
    assert.equal(isEmbeddingRecoveryPaused(key, 1001), true);
    assert.equal(isEmbeddingRecoveryPaused('other', 1001), false);
    assert.equal(isEmbeddingRecoveryPaused(key, 301001), false);
    noteEmbeddingRecoveryResult(key, true, 301002);
    noteEmbeddingRecoveryResult(key, false, 301003);
    assert.equal(isEmbeddingRecoveryPaused(key, 301004), false);
});

test('向量巡检跳过冷却中的前页，轮到后续文档后仍保留前页退避记录', async () => {
    for (const factory of [createLexicalReadyScheduler, createEmbeddingProfileMismatchScheduler]) {
        const scheduled = [];
        const run = factory({
            nowFn: () => 1000,
            getSystemEmbeddingConfig: () => ({ http: { url: 'http://example.invalid' } }),
            getEmbeddingProfile: () => 'probe',
            query: async (sql, params) => {
                assert.match(sql, /id > \?\s+ORDER BY (?:d\.)?id LIMIT \?/);
                return [1, 2, 3].filter(id => id > params.at(-2)).slice(0, params.at(-1)).map(id => ({ id, user_id: 10 }));
            },
            scheduleKnowledgeDocumentIndexing: async job => { scheduled.push(job.docId); return { started: true }; }
        });
        await run({ limit: 2 });
        await run({ limit: 2 });
        assert.equal((await run({ limit: 2 })).skippedBackoff, 2);
        assert.deepEqual(scheduled, [1, 2, 3]);
    }
});

test('旧分块与暂存文档清理所需外键索引实际存在且有效', async () => {
    const indexes = await query(`SELECT relname FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
        WHERE c.relnamespace = current_schema()::regnamespace AND i.indisvalid AND i.indpred IS NULL
          AND c.relname = ANY(?::text[])`, [[
        'idx_knowledge_ingestion_jobs_doc', 'idx_kg_claim_evidence_chunk',
        'idx_knowledge_wiki_sources_chunk', 'idx_knowledge_wiki_inputs_chunk', 'idx_rag_feedback_chunk'
    ]]);
    assert.equal(indexes.length, 5);
});
