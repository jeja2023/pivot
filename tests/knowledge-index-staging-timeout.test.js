'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    CHUNK_BATCH_SIZE,
    STAGE_STATEMENT_TIMEOUT_MS,
    swapKnowledgeIndexStage,
    discardKnowledgeIndexStage
} = require('../server/services/rag-index-staging');
const { clearKnowledgeGraphForDocument } = require('../server/services/knowledge-graph');
const { insertKnowledgeChunkSubBatches } = require('../server/services/rag-index');
const migrations = require('../server/db/migrations');

test('大文档索引切换按批删除旧分块并按批迁移暂存分块，同时提升事务级 statement_timeout', async () => {
    const oldChunkRows = Array.from({ length: 450 }, (_, idx) => ({ id: 1000 + idx }));
    const stageChunkRows = Array.from({ length: 520 }, (_, idx) => ({ id: 5000 + idx }));
    const executed = [];
    let receivedOptions = null;

    await swapKnowledgeIndexStage({
        docId: 1277,
        stageId: 90400,
        userId: 7,
        chunkCount: 520,
        sourceHash: 'abc123',
        indexFingerprint: 'fp-1',
        deps: {
            transaction: async (fn, options) => {
                receivedOptions = options;
                const trx = {
                    query: async (sql, params) => {
                        if (/FROM knowledge_docs/u.test(sql)) return [{ id: 1277 }];
                        if (/FROM knowledge_chunks/u.test(sql) && params[0] === 1277) return oldChunkRows;
                        if (/FROM knowledge_chunks/u.test(sql) && params[0] === 90400) return stageChunkRows;
                        return [];
                    },
                    execute: async (sql, params) => {
                        executed.push({ sql, params });
                        return 1;
                    }
                };
                return await fn(trx);
            }
        }
    });

    assert.equal(receivedOptions?.statementTimeoutMs, STAGE_STATEMENT_TIMEOUT_MS);
    const deleteChunkCalls = executed.filter(item => /^DELETE FROM knowledge_chunks WHERE id IN /u.test(item.sql));
    const updateChunkCalls = executed.filter(item => /^UPDATE knowledge_chunks SET doc_id = \? WHERE id IN /u.test(item.sql));
    const deleteRelCalls = executed.filter(item => /^DELETE FROM knowledge_relations WHERE source_chunk_id IN /u.test(item.sql));
    const deleteMentionCalls = executed.filter(item => /^DELETE FROM knowledge_entity_mentions WHERE chunk_id IN /u.test(item.sql));

    assert.equal(deleteChunkCalls.length, Math.ceil(oldChunkRows.length / CHUNK_BATCH_SIZE));
    assert.equal(deleteRelCalls.length, Math.ceil(oldChunkRows.length / CHUNK_BATCH_SIZE));
    assert.equal(deleteMentionCalls.length, Math.ceil(oldChunkRows.length / CHUNK_BATCH_SIZE));
    assert.equal(updateChunkCalls.length, Math.ceil(stageChunkRows.length / CHUNK_BATCH_SIZE));
    // 绝不再执行单条全量无边界 UPDATE/DELETE knowledge_chunks
    assert.equal(executed.some(item => item.sql === 'DELETE FROM knowledge_chunks WHERE doc_id = ?'), false);
    assert.equal(executed.some(item => item.sql === 'UPDATE knowledge_chunks SET doc_id = ? WHERE doc_id = ?'), false);
    assert.equal(updateChunkCalls.reduce((sum, item) => sum + item.params.length - 2, 0), stageChunkRows.length);
});

test('失败回滚清理暂存索引时先按批删分块再删暂存文档，避免级联删除触发 statement_timeout', async () => {
    const stageChunkRows = Array.from({ length: 420 }, (_, idx) => ({ id: 8000 + idx }));
    const executed = [];
    let receivedOptions = null;

    await discardKnowledgeIndexStage(90400, {
        transaction: async (fn, options) => {
            receivedOptions = options;
            const trx = {
                queryOne: async sql => {
                    assert.match(sql, /index_stage_of IS NOT NULL FOR UPDATE/);
                    return { id: 90400 };
                },
                query: async sql => /FROM knowledge_chunks/.test(sql) ? stageChunkRows : [],
                execute: async (sql, params) => {
                    executed.push({ sql, params });
                    return 1;
                }
            };
            return await fn(trx);
        }
    });

    assert.equal(receivedOptions?.statementTimeoutMs, STAGE_STATEMENT_TIMEOUT_MS);
    const deleteChunkCalls = executed.filter(item => /^DELETE FROM knowledge_chunks WHERE id IN /u.test(item.sql));
    assert.equal(deleteChunkCalls.length, Math.ceil(stageChunkRows.length / CHUNK_BATCH_SIZE));
    for (const table of ['knowledge_graph_claim_evidence', 'knowledge_relations', 'knowledge_entity_mentions']) {
        const deletes = executed.filter(item => item.sql.startsWith('DELETE FROM ' + table));
        assert.equal(deletes.length, deleteChunkCalls.length);
        assert.ok(deletes.every(item => item.params.length <= CHUNK_BATCH_SIZE + 1));
    }
    assert.equal(executed.some(item => /UPDATE knowledge_(?:entity_mentions|graph_claim_evidence)/.test(item.sql)), false);
    assert.equal(executed.at(-1).sql, 'DELETE FROM knowledge_docs WHERE id = ?');
});

test('清理文档图谱按 200 条分批删除关系与提及，且补充缺失索引迁移已注册', async () => {
    const chunkRows = Array.from({ length: 430 }, (_, idx) => ({ id: 10 + idx }));
    const executed = [];
    await clearKnowledgeGraphForDocument(1277, {
        query: async sql => (/FROM knowledge_chunks/u.test(sql) ? chunkRows : []),
        execute: async (sql, params) => {
            executed.push({ sql, params });
            return 1;
        }
    });
    const relDeletes = executed.filter(item => /^DELETE FROM knowledge_relations WHERE source_chunk_id IN /u.test(item.sql));
    const mentionDeletes = executed.filter(item => /^DELETE FROM knowledge_entity_mentions WHERE chunk_id IN /u.test(item.sql));
    assert.equal(relDeletes.length, 3);
    assert.equal(mentionDeletes.length, 3);

    const migration = migrations.find(item => item.id === '202612040001_knowledge_index_swap_indexes');
    assert.ok(migration, '应已注册知识库索引切换补索引迁移');
    const ddls = [];
    await migration.upPg({ query: async sql => { ddls.push(sql); } });
    assert.equal(ddls.length, 4);
    assert.ok(ddls.some(sql => sql.includes('idx_kg_relations_source_doc') && sql.includes('knowledge_relations(source_doc_id)')));
    assert.ok(ddls.some(sql => sql.includes('idx_knowledge_entities_source_doc') && sql.includes('knowledge_entities(source_doc_id)')));
    assert.ok(ddls.some(sql => sql.includes('idx_knowledge_citations_version') && sql.includes('knowledge_citations(version_id)')));
    assert.ok(ddls.some(sql => sql.includes('idx_kg_mentions_entity_state') && sql.includes('knowledge_entity_mentions(entity_id, source_state)')));
});

test('chunk_index 写入按 4 条子批次拆分子事务并设置 120s 事务级 statement_timeout', async () => {
    const results = Array.from({ length: 10 }, (_, idx) => ({
        content: `分片内容 ${idx}`,
        headingPath: '第一章',
        chunkIndex: idx,
        charStart: idx * 10,
        charEnd: idx * 10 + 8,
        enriched: `第一章\n分片内容 ${idx}`,
        vector: [0.1, 0.2],
        embeddingProfile: 'http:bge-m3'
    }));
    const batches = [];
    const timeouts = [];
    let nextId = 500;

    const inserted = await insertKnowledgeChunkSubBatches(90401, results, {
        transactionFn: async (fn, options) => {
            timeouts.push(options?.statementTimeoutMs);
            return await fn({
                query: async (sql, params) => {
                    assert.match(sql, /INSERT INTO knowledge_chunks/u);
                    const rowCount = params.length / 10;
                    batches.push(rowCount);
                    return Array.from({ length: rowCount }, (_, offset) => ({
                        id: nextId++,
                        content: params[offset * 10 + 1],
                        heading_path: params[offset * 10 + 3],
                        chunk_index: params[offset * 10 + 4],
                        char_start: params[offset * 10 + 5],
                        char_end: params[offset * 10 + 6]
                    }));
                }
            });
        }
    });

    assert.deepEqual(batches, [4, 4, 2]);
    assert.deepEqual(timeouts, [120_000, 120_000, 120_000]);
    assert.equal(inserted.length, 10);
    assert.equal(inserted[0].id, 500);
    assert.equal(inserted[9].id, 509);
});

test('数据库明确回滚第二批时首批只写一次，后续分块逐条保序', async () => {
    const chunks = Array.from({ length: 9 }, (_, chunkIndex) => ({ chunkIndex, content: '正文' }));
    const calls = [];
    const rows = await insertKnowledgeChunkSubBatches(1, chunks, {
        transactionFn: async fn => fn({
            async query(sql, values) {
                const batch = values.filter((_, i) => i % 10 === 4);
                calls.push(batch);
                if (calls.length === 2) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
                return batch.map(chunk_index => ({ chunk_index }));
            }
        })
    });
    assert.deepEqual(calls, [[0, 1, 2, 3], [4, 5, 6, 7], [4], [5], [6], [7], [8]]);
    assert.deepEqual(rows.map(row => row.chunk_index), chunks.map(row => row.chunkIndex));
});

test('仅语句超时缩批，人工取消、失去租约、单行失败和提交异常不在原地重放', async () => {
    const chunks = [7, 8].map(chunkIndex => ({ chunkIndex, content: '分块正文' }));
    const timeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    for (const mode of ['cancel', 'abort', 'single', 'commit', 'timeout']) {
        const controller = new AbortController();
        let calls = 0;
        const insert = insertKnowledgeChunkSubBatches(99, chunks, {
            signal: controller.signal,
            writeBatchSize: mode === 'single' ? 1 : 2,
            transactionFn: async fn => {
                calls += 1;
                await fn({ query: async () => {
                    if (mode === 'cancel') throw Object.assign(new Error('canceling statement due to user request'), { code: '57014' });
                    if (mode === 'abort') controller.abort(Object.assign(new Error('任务已停止'), { code: 'KNOWLEDGE_JOB_LEASE_LOST' }));
                    if (mode === 'commit') return [{ id: 1 }, { id: 2 }];
                    throw timeout();
                } });
                throw timeout();
            }
        });
        await assert.rejects(insert, mode === 'abort' ? { code: 'KNOWLEDGE_JOB_LEASE_LOST' } : {
            code: '57014', indexStep: 'chunk_write', chunkIndex: 7, batchSize: ['single', 'timeout'].includes(mode) ? 1 : 2
        });
        assert.equal(calls, mode === 'timeout' ? 2 : 1);
    }
});
