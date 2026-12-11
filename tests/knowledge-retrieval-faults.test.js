'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureKnowledgeVectorIndex } = require('../server/services/knowledge-vector-index');

test('向量索引维护按门槛扫描并重新建立无效索引', async () => {
    const writes = [];
    const result = await ensureKnowledgeVectorIndex(16, 'test-profile', {
        minRows: 10,
        logger: { warn() {} },
        async queryFn(sql, params) {
            if (sql.includes('indisvalid')) return [{ indisvalid: false }];
            assert.match(sql, /LIMIT \?\) eligible/);
            assert.deepEqual(params, [16, 'test-profile', 10]);
            return [{ count: 10 }];
        },
        async executeFn(sql) { writes.push(sql); }
    });
    assert.equal(result.created, true);
    assert.match(writes[0], /^DROP INDEX CONCURRENTLY IF EXISTS/);
    assert.match(writes[1].trimStart(), /^CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
});
const { assertLexicalFallbackAvailable, loadInitialCandidates } = require('../server/services/rag-index/initial-candidates');
const { retrieveChatKnowledgeQueries } = require('../server/services/chat-rag-context');

test('图谱失败不阻断词法召回，词法失败仍允许后续向量路径', async () => {
    const graphFailed = await loadInitialCandidates({ graph: async () => { throw new Error('图谱离线'); }, lexical: async () => [{ chunkId: 1 }], accessible: async () => true });
    assert.deepEqual(graphFailed.graphContext.chunkIds, []);
    assert.equal(graphFailed.lexicalCandidates.length, 1);
    assert.deepEqual(graphFailed.degradedPaths, ['graph']);
    const lexicalFailed = await loadInitialCandidates({ graph: async () => ({ chunkIds: [], context: '' }), lexical: async () => { throw new Error('词法离线'); }, accessible: async () => true });
    assert.deepEqual(lexicalFailed.degradedPaths, ['lexical']);
    assert.throws(() => assertLexicalFallbackAvailable(lexicalFailed.degradedPaths, new Error('向量离线')),
        { code: 'KNOWLEDGE_RETRIEVAL_UNAVAILABLE', status: 503 });
    assert.doesNotThrow(() => assertLexicalFallbackAvailable(graphFailed.degradedPaths, new Error('向量离线')));
    await assert.rejects(loadInitialCandidates({ graph: async () => ({}), lexical: async () => [{ chunkId: 1 }], accessible: async () => { throw new Error('权限读取失败'); } }), /权限读取失败/);
});

test('聊天部分查询无命中、另一条查询故障时保留故障语义，有可靠来源时继续回答', async () => {
    const queries = ['事实', '材料'];
    const offline = Object.assign(new Error('检索暂不可用'), { code: 'KNOWLEDGE_RETRIEVAL_UNAVAILABLE' });
    const retrieve = answer => async (_user, query) => {
        if (query === queries[1]) throw offline;
        return answer;
    };
    await assert.rejects(retrieveChatKnowledgeQueries({ queries, retrieve: retrieve('') }), { code: offline.code });
    assert.match(await retrieveChatKnowledgeQueries({
        queries, retrieve: retrieve('[引用 1 | 来源: 审批制度]: 审批需要复核。')
    }), /审批需要复核/);
    assert.equal(await retrieveChatKnowledgeQueries({ queries, retrieve: async () => '' }), '');
});
