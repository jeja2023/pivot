const assert = require('node:assert/strict');
const test = require('node:test');

const {
    assertEmbeddingResponseOk,
    formatEmbeddingQuery,
    isGteQwenInstructModel,
    normalizeEmbeddingVectors
} = require('../server/services/rag-index/embedding-client');

test('DashScope 原生 embeddings 响应可被解析为按 text_index 排序的向量', () => {
    const vectors = normalizeEmbeddingVectors({
        output: {
            embeddings: [
                { text_index: 1, embedding: [3, 4] },
                { text_index: 0, embedding: [1, 2] }
            ]
        }
    });
    assert.deepEqual(vectors, [[1, 2], [3, 4]]);
});

test('Embedding 上游 HTTP 错误保留状态与错误码，而非伪装成向量格式错误', () => {
    assert.throws(
        () => assertEmbeddingResponseOk({
            status: 400,
            data: { error: { code: 'Arrearage', message: 'Access denied because the account is in arrears.' } }
        }),
        error => error.code === 'EMBEDDING_UPSTREAM_Arrearage'
            && error.status === 400
            && /HTTP 400/.test(error.message)
            && /Arrearage/.test(error.message)
    );
});

test('gte-Qwen2-Instruct 查询使用指令模板，法规正文模型不受影响', () => {
    const config = { http: { model: 'Alibaba-NLP/gte-Qwen2-1.5B-instruct' } };
    assert.equal(isGteQwenInstructModel(config.http.model), true);
    assert.match(formatEmbeddingQuery('劳动合同的试用期上限', config), /^Instruct: Given a Chinese legal query/);
    assert.match(formatEmbeddingQuery('劳动合同的试用期上限', config), /\nQuery: 劳动合同的试用期上限$/);
    assert.equal(formatEmbeddingQuery('普通检索', { http: { model: 'bge-m3' } }), '普通检索');
    assert.equal(
        formatEmbeddingQuery('普通检索', { http: { model: 'bge-m3' } }, { instruction: 'Retrieve relevant passages.' }),
        'Instruct: Retrieve relevant passages.\nQuery: 普通检索'
    );
});

test('取消同一查询的一个等待者，其他等待者仍得到同一个向量结果', async t => {
    const config = { url: 'https://embedding.example.test/v1/embeddings', model: 'embedding-fixture' };
    let requestCount = 0;
    let requestStarted;
    let finishRequest;
    const started = new Promise(resolve => { requestStarted = resolve; });
    const responseReady = new Promise(resolve => { finishRequest = resolve; });
    const request = t.mock.method(require('../server/services/safe-http-client'), 'safeJsonPost', async () => {
        requestCount++;
        requestStarted();
        await responseReady;
        return { status: 200, data: { data: [{ embedding: [1, 2, 3] }] } };
    });
    t.mock.method(require('../server/services/rag-config'), 'getEmbeddingConfigAsync', async () => ({ mode: 'http', http: config }));
    const fn = require.resolve('../server/services/rag-index/embedding-client');
    const original = require.cache[fn];
    delete require.cache[fn];
    t.after(() => {
        finishRequest();
        require.cache[fn] = original;
    });
    const { generateEmbedding } = require(fn);
    const controller = new AbortController();
    const invoke = (text, signal) => generateEmbedding(text, 'http', config, 1, { timeoutMs: 4000, user: { role: 'admin' }, signal });
    const first = invoke('需要检索的正向查询', controller.signal);
    const cancelled = assert.rejects(first, error => error.name === 'AbortError');
    await Promise.race([started, cancelled]);
    const second = invoke('需要检索的正向查询');
    controller.abort();
    await cancelled;
    finishRequest();
    assert.deepEqual(await second, [1, 2, 3]);
    assert.deepEqual(await invoke('不要检索的独立查询'), [1, 2, 3]);
    assert.equal(requestCount, 2);
    assert.equal(request.mock.callCount(), 2);
});
