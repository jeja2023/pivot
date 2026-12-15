'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    aggregateEmbeddingLatencyBuckets,
    flushEmbeddingLatencyMetrics,
    getRagOperationsOverview,
    persistEmbeddingLatencyMetric,
    recordEmbeddingLatencyMetric
} = require('../server/services/rag-operations-observability');

test('embedding latency buckets aggregate duration, failures and request volume deterministically', () => {
    const rows = [
        { bucket_at: '2026-09-05 09:00:00', request_count: 2, error_count: 0, input_count: 4, input_tokens: 120, total_duration_ms: 600, max_duration_ms: 400 },
        { bucket_at: '2026-09-05 09:03:00', request_count: 1, error_count: 1, input_count: 1, input_tokens: 40, total_duration_ms: 900, max_duration_ms: 900 }
    ];
    const trend = aggregateEmbeddingLatencyBuckets(rows, 5);
    assert.equal(trend.length, 1);
    assert.equal(trend[0].requestCount, 3);
    assert.equal(trend[0].errorCount, 1);
    assert.equal(trend[0].inputTokens, 160);
    assert.equal(trend[0].averageDurationMs, 500);
    assert.equal(trend[0].maxDurationMs, 900);
    assert.equal(trend[0].errorRate, 1 / 3);
});

test('并发触发向量统计时串行刷盘，等待期间产生的数据只写一次', async () => {
    let active = 0;
    let peak = 0;
    const saved = [];
    const deps = {
        setTimeout: () => ({}), clearTimeout() {},
        async execute(sql, params) {
            active += 1;
            peak = Math.max(peak, active);
            saved.push(params[1]);
            if (saved.length === 2) recordEmbeddingLatencyMetric({ model: 'third' }, deps);
            await new Promise(resolve => setImmediate(resolve));
            active -= 1;
        }
    };
    recordEmbeddingLatencyMetric({ model: 'first' }, deps);
    const first = flushEmbeddingLatencyMetrics(deps);
    recordEmbeddingLatencyMetric({ model: 'second' }, deps);
    await Promise.all([first, flushEmbeddingLatencyMetrics(deps), flushEmbeddingLatencyMetrics(deps)]);
    assert.equal(peak, 1);
    assert.deepEqual(saved, ['first', 'second', 'third']);
});

test('embedding metric persistence uses a bounded minute bucket upsert without storing input text', async () => {
    const calls = [];
    await persistEmbeddingLatencyMetric({
        model: 'bge-m3',
        source: 'rag_index',
        status: 'success',
        durationMs: 123,
        inputs: ['不应写入指标表的原文'],
        now: Date.parse('2026-09-05T01:02:59Z')
    }, {
        execute: async (sql, params) => calls.push({ sql, params })
    });
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /ON CONFLICT/);
    assert.equal(calls[0].params.includes('不应写入指标表的原文'), false);
    assert.equal(calls[0].params[1], 'bge-m3');
    assert.equal(calls[0].params[2], 'rag_index');
});

test('RAG operations overview combines persisted embedding buckets and diagnostic aggregates for admins', async () => {
    const overview = await getRagOperationsOverview({ minutes: 60, cacheMs: 0 }, {
        query: async () => [{ bucket_at: '2026-09-05 09:00:00', request_count: 2, error_count: 0, input_count: 2, input_tokens: 80, total_duration_ms: 400, max_duration_ms: 250 }],
        queryOne: async () => ({ query_count: 3, average_elapsed_ms: 55, max_elapsed_ms: 99, average_candidates: 12, average_matches: 4 })
    });
    assert.equal(overview.embedding.summary.requestCount, 2);
    assert.equal(overview.embedding.summary.averageDurationMs, 200);
    assert.equal(overview.diagnostics.queryCount, 3);
    assert.equal(overview.diagnostics.averageMatches, 4);
});

test('高频 recordEmbeddingLatencyMetric 在内存合并同分钟桶后单批刷盘，并在超时失败后有限重试', async () => {
    await flushEmbeddingLatencyMetrics({ execute: async () => 0, disableRetrySchedule: true });
    let scheduledTimer = null;
    const calls = [];
    const warnings = [];
    const deps = {
        setTimeout(fn, delay) {
            scheduledTimer = { fn, delay, unref() {} };
            return scheduledTimer;
        },
        clearTimeout() {
            scheduledTimer = null;
        },
        logger: {
            warn(payload, message) {
                warnings.push({ payload, message });
            }
        },
        disableRetrySchedule: true,
        execute: async (sql, params) => {
            calls.push({ sql, params });
            if (calls.length === 1) {
                throw new Error('数据库语句执行超时');
            }
            return 1;
        }
    };

    const baseNow = Date.parse('2026-12-15T03:42:10Z');
    recordEmbeddingLatencyMetric({ model: 'text-embedding-v3', source: 'memory_embedding', status: 'success', durationMs: 120, inputCount: 1, inputTokens: 30, now: baseNow }, deps);
    recordEmbeddingLatencyMetric({ model: 'text-embedding-v3', source: 'memory_embedding', status: 'success', durationMs: 280, inputCount: 1, inputTokens: 50, now: baseNow + 1500 }, deps);
    recordEmbeddingLatencyMetric({ model: 'text-embedding-v3', source: 'rag_ingest_embedding', status: 'success', durationMs: 400, inputCount: 16, inputTokens: 1200, now: baseNow + 2000 }, deps);

    // 刷盘前不立即逐条撞击数据库，仅注册一个定时合并器
    assert.equal(calls.length, 0);
    assert.ok(scheduledTimer);

    // 第一次刷盘模拟 statement timeout：记录 1 条合并告警并保留待重试桶
    const firstFlushed = await flushEmbeddingLatencyMetrics(deps);
    assert.equal(firstFlushed, 0);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].payload.buckets, 2);

    // 第二次刷盘成功：2 个聚合桶在 1 条多行 UPSERT 中落库，且同桶计数与峰值准确合并
    const secondFlushed = await flushEmbeddingLatencyMetrics(deps);
    assert.equal(secondFlushed, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].params.length, 22);
    // 第 1 个桶（memory_embedding）：request_count=2, input_count=2, input_tokens=80, total_duration=400, max_duration=280
    assert.deepEqual(calls[1].params.slice(2, 10), ['memory_embedding', 'success', 2, 2, 80, 400, 280, 0]);
});
