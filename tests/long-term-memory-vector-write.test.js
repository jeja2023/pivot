'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const rag = require('../server/services/rag-index');
let generate;
test.mock.method(rag, 'generateEmbedding', (...args) => generate(...args));
const memory = require('../server/services/long-term-memory');
const { updateMemoryPolicy } = require('../server/services/memory-governance');
const { embeddingDimensions, recoverMemoryEmbeddings } = require('../server/services/long-term-memory/memory-maintenance');

async function newUser() {
    const row = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'test','user','active') RETURNING id", [randomUUID()]);
    return row.id;
}

test('向量服务返回数组时可写入、纠正、合并并补算真实向量列', async () => {
    const uid = await newUser();
    const vector = [0.1,0.2,0.3];
    generate = async () => vector;
    assert.equal(embeddingDimensions(vector), 3);
    assert.equal(embeddingDimensions([1,NaN,2]), 0);
    const a = await memory.upsertMemory(uid, { type: 'fact', content: '山岭仓库使用月度盘点。' });
    const b = await memory.upsertMemory(uid, { type: 'fact', content: '山岭仓库每周四核对。' });
    const revised = await memory.updateMemory(uid, a.id, { content: '山岭仓库使用季度盘点。' });
    const result = await memory.mergeMemories(uid, revised.id, b.id);
    assert.equal(result.target.embeddingDimensions, 3);
    assert.equal((await memory.retrieveLongTermMemories(uid, '完全不同的查询'))[0].id, revised.id);
    await execute("UPDATE memories SET embedding=NULL, embedding_dimensions=0, embedding_status='lexical_ready' WHERE id=?", [revised.id]);
    await recoverMemoryEmbeddings({ limit: 500 });
    const row = await queryOne('SELECT embedding::text AS vector,embedding_dimensions FROM memories WHERE id=?', [revised.id]);
    assert.deepEqual(JSON.parse(row.vector), vector);
    assert.equal(Number(row.embedding_dimensions), 3);
});

test('向量生成期间收紧策略，旧门禁拒绝在途写入并保留策略版本', async () => {
    const uid = await newUser();
    generate = async () => {
        await updateMemoryPolicy(uid, { requireConfirmation: true });
        return [1,0,0];
    };
    const result = await memory.upsertMemory(uid, { type: 'fact', content: '各部门月末上报采购情况。' });
    assert.equal(result.reason, 'memory_revision_changed');
    assert.equal((await memory.listMemories(uid)).total, 0);
    assert.equal((await require('../server/services/memory-governance').listMemoryPolicyVersions(uid))[0].policy.requireConfirmation, true);
});
