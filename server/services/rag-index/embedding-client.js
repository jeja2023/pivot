const crypto = require('crypto');
const { safeJsonPost } = require('../safe-http-client');
const { EMBEDDING_MODES, normalizeEmbeddingMode, getEmbeddingConfigAsync } = require('../rag-config');
const { getOrCreateEmbeddingUsageModel, recordModelTokenUsage } = require('../models');
const { estimateEmbeddingTokens } = require('../token-accounting');
const { estimateTokens } = require('../../llm');
const { logger } = require('../../logger');
const { redactSecrets } = require('../../security');
const { recordEmbeddingLatencyMetric } = require('../rag-operations-observability');

const DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_RAG_INDEX_EMBEDDING_TIMEOUT_MS = 120000;
const MAX_EMBEDDING_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const KEYWORD_FALLBACK_MIN_SCORE = 0.12;
const DEFAULT_EMBEDDING_BATCH_MAX_INPUTS = 16;
const DEFAULT_EMBEDDING_BATCH_MAX_TOKENS = 12000;
const DEFAULT_EMBEDDING_BATCH_MAX_BYTES = 512 * 1024;

let activeEmbeddingRequests = 0;
const embeddingRequestWaiters = [];
const queryEmbeddingCache = new Map();
const queryEmbeddingInFlight = new Map();
const QUERY_EMBEDDING_CACHE_TTL_MS = 30 * 1000;
const QUERY_EMBEDDING_CACHE_MAX = 256;
const DEFAULT_GTE_QWEN_LEGAL_QUERY_INSTRUCTION = 'Given a Chinese legal query, retrieve relevant legal provisions that directly answer the query.';

function queryEmbeddingCacheKey(text, userId, config, httpConfig, user) {
    return crypto.createHash('sha256').update(JSON.stringify({
        text: String(text || ''),
        userId: Number(userId || 0),
        url: httpConfig?.url || '',
        model: httpConfig?.model || '',
        key: httpConfig?.apiKey || '',
        instruction: process.env.RAG_EMBEDDING_QUERY_INSTRUCTION || '',
        guardRole: getEmbeddingRuntimeGuardUser(config, user).role || ''
    })).digest('hex');
}

function readCachedQueryEmbedding(key) {
    const cached = queryEmbeddingCache.get(key);
    if (!cached) return null;
    if (Date.now() - cached.at >= QUERY_EMBEDDING_CACHE_TTL_MS) {
        queryEmbeddingCache.delete(key);
        return null;
    }
    return cached.vector.slice();
}

function writeCachedQueryEmbedding(key, vector) {
    while (queryEmbeddingCache.size >= QUERY_EMBEDDING_CACHE_MAX) {
        queryEmbeddingCache.delete(queryEmbeddingCache.keys().next().value);
    }
    queryEmbeddingCache.set(key, { at: Date.now(), vector: vector.slice() });
}

function clampInteger(value, fallback, min, max) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
}

function getEmbeddingMaxConcurrency() {
    return clampInteger(process.env.RAG_EMBEDDING_MAX_CONCURRENCY, 2, 1, 16);
}

function isGteQwenInstructModel(model) {
    return /gte[-_]?qwen(?:2)?[a-z0-9._-]*-instruct(?:$|[/:])/i.test(String(model || '').trim());
}

function normalizeEmbeddingInstruction(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 500);
}

// GTE-Qwen Instruct 系列的查询与文档编码格式不同：文档保持原文，查询需要带
// Instruct 前缀。这里仅构造查询输入，不会污染入库的法规条文正文。
function formatEmbeddingQuery(text, embeddingConfig = {}, options = {}) {
    const query = String(text || '').trim();
    if (!query) return '';
    const http = embeddingConfig?.http || embeddingConfig?.cloud || embeddingConfig || {};
    const configuredInstruction = options.instruction === undefined
        ? process.env.RAG_EMBEDDING_QUERY_INSTRUCTION
        : options.instruction;
    const instruction = normalizeEmbeddingInstruction(configuredInstruction)
        || (isGteQwenInstructModel(http.model) ? DEFAULT_GTE_QWEN_LEGAL_QUERY_INSTRUCTION : '');
    return instruction ? `Instruct: ${instruction}\nQuery: ${query}` : query;
}

function drainEmbeddingRequestWaiters() {
    const maxConcurrent = getEmbeddingMaxConcurrency();
    while (activeEmbeddingRequests < maxConcurrent && embeddingRequestWaiters.length) {
        activeEmbeddingRequests += 1;
        const waiter = embeddingRequestWaiters.shift();
        waiter.grant();
    }
}

async function acquireEmbeddingRequestSlot(signal) {
    signal?.throwIfAborted();
    if (activeEmbeddingRequests >= getEmbeddingMaxConcurrency()) {
        await new Promise((resolve, reject) => {
            const abort = () => {
                const index = embeddingRequestWaiters.indexOf(waiter);
                if (index >= 0) embeddingRequestWaiters.splice(index, 1);
                reject(signal.reason);
            };
            const waiter = { grant() { signal?.removeEventListener('abort', abort); resolve(); } };
            embeddingRequestWaiters.push(waiter);
            signal?.addEventListener('abort', abort, { once: true });
        });
    } else {
        activeEmbeddingRequests += 1;
    }
    let released = false;
    return () => {
        if (released) return;
        released = true;
        activeEmbeddingRequests = Math.max(0, activeEmbeddingRequests - 1);
        drainEmbeddingRequestWaiters();
    };
}

async function withEmbeddingRequestSlot(operation, signal) {
    const releaseSlot = await acquireEmbeddingRequestSlot(signal);
    try {
        signal?.throwIfAborted();
        return await operation();
    } finally {
        releaseSlot();
    }
}

function waitForQueryEmbedding(request, options) {
    const timeout = options.timeoutMs == null ? null : AbortSignal.timeout(getEmbeddingRequestTimeoutMs(options.timeoutMs));
    const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : options.signal || timeout;
    if (!signal) return request.then(vector => vector.slice());
    return new Promise((resolve, reject) => {
        const abort = () => {
            signal.removeEventListener('abort', abort);
            reject(wrapEmbeddingRequestError(signal.reason, getEmbeddingRequestTimeoutMs(options.timeoutMs)));
        };
        signal.addEventListener('abort', abort, { once: true });
        request.then(vector => resolve(vector.slice()), reject).finally(() => signal.removeEventListener('abort', abort));
        if (signal.aborted) abort();
    });
}

function getEmbeddingBatchConfig(overrides = {}) {
    return {
        maxInputs: clampInteger(
            overrides.maxInputs ?? process.env.RAG_EMBEDDING_BATCH_MAX_INPUTS,
            DEFAULT_EMBEDDING_BATCH_MAX_INPUTS,
            1,
            128
        ),
        maxTokens: clampInteger(
            overrides.maxTokens ?? process.env.RAG_EMBEDDING_BATCH_MAX_TOKENS,
            DEFAULT_EMBEDDING_BATCH_MAX_TOKENS,
            256,
            1000000
        ),
        maxBytes: clampInteger(
            overrides.maxBytes ?? process.env.RAG_EMBEDDING_BATCH_MAX_BYTES,
            DEFAULT_EMBEDDING_BATCH_MAX_BYTES,
            4096,
            16 * 1024 * 1024
        )
    };
}

function buildEmbeddingInputBatches(inputs, overrides = {}) {
    const safeInputs = (Array.isArray(inputs) ? inputs : [inputs]).map(input => String(input ?? ''));
    const config = getEmbeddingBatchConfig(overrides);
    const batches = [];
    let current = [];
    let currentTokens = 0;
    let currentBytes = 0;

    for (const input of safeInputs) {
        const tokens = Math.max(1, estimateTokens(input));
        const bytes = Buffer.byteLength(input, 'utf8');
        const exceedsBudget = current.length > 0 && (
            current.length >= config.maxInputs
            || currentTokens + tokens > config.maxTokens
            || currentBytes + bytes > config.maxBytes
        );
        if (exceedsBudget) {
            batches.push(current);
            current = [];
            currentTokens = 0;
            currentBytes = 0;
        }
        current.push(input);
        currentTokens += tokens;
        currentBytes += bytes;
    }
    if (current.length) batches.push(current);
    return batches;
}

function isEmbeddingCapacityError(error) {
    const status = Number(error?.response?.status || error?.cause?.response?.status || 0);
    const code = String(error?.code || error?.cause?.code || '');
    const message = String(error?.message || error?.cause?.message || '');
    return [413, 422, 429, 500, 503].includes(status)
        || code === 'EMBEDDING_TIMEOUT'
        || /out of memory|\boom\b|cuda|batch|payload|too large|context length|向量数量不匹配/i.test(message);
}

function normalizeTimeoutMs(value, fallback, min = 1000, max = MAX_EMBEDDING_REQUEST_TIMEOUT_MS) {
    const parsed = Number.parseInt(value, 10);
    const safeFallback = Math.min(Math.max(Number.parseInt(fallback, 10) || min, min), max);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return safeFallback;
    return Math.min(Math.max(parsed, min), max);
}

function getEmbeddingRequestTimeoutMs(timeoutMs = null) {
    return normalizeTimeoutMs(
        timeoutMs ?? process.env.EMBEDDING_REQUEST_TIMEOUT_MS,
        DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS
    );
}

function getRagIndexEmbeddingTimeoutMs(timeoutMs = null) {
    return normalizeTimeoutMs(
        timeoutMs ?? process.env.RAG_INDEX_EMBEDDING_TIMEOUT_MS ?? process.env.EMBEDDING_REQUEST_TIMEOUT_MS,
        DEFAULT_RAG_INDEX_EMBEDDING_TIMEOUT_MS
    );
}

function formatDurationMs(ms) {
    if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000} 秒`;
    if (ms >= 1000) return `${(ms / 1000).toFixed(1)} 秒`;
    return `${ms}ms`;
}

function wrapEmbeddingRequestError(error, timeoutMs) {
    const message = String(error?.message || '');
    const code = String(error?.code || '');
    if (code === 'ECONNABORTED' || /timeout|timed\s*out/i.test(message)) {
        const wrapped = new Error(`向量服务请求超时（已等待 ${formatDurationMs(timeoutMs)}）。请检查检索配置中的向量服务地址、模型名称和服务负载后重试。`);
        wrapped.code = 'EMBEDDING_TIMEOUT';
        wrapped.cause = error;
        return wrapped;
    }
    return error;
}

function normalizeVectorValues(vector) {
    if (!Array.isArray(vector) || vector.length === 0) {
        return null;
    }
    const normalized = vector.map(Number);
    if (normalized.some(value => !Number.isFinite(value))) {
        return null;
    }
    return normalized;
}

function normalizeEmbeddingVectors(data) {
    if (Array.isArray(data?.data)) {
        const vectors = data.data
            .slice()
            .sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0))
            .map(item => normalizeVectorValues(item?.embedding))
            .filter(Boolean);
        if (vectors.length > 0) return vectors;
    }

    if (Array.isArray(data?.embeddings)) {
        const embeddings = data.embeddings;
        const vectors = Array.isArray(embeddings[0])
            ? embeddings.map(normalizeVectorValues).filter(Boolean)
            : [normalizeVectorValues(embeddings)].filter(Boolean);
        if (vectors.length > 0) return vectors;
    }

    // DashScope 原生 embeddings 接口将向量置于 output.embeddings，而非
    // OpenAI 兼容接口的 data[].embedding。两种格式都不应被误判为无向量。
    if (Array.isArray(data?.output?.embeddings)) {
        const vectors = data.output.embeddings
            .slice()
            .sort((a, b) => (a?.text_index ?? a?.index ?? 0) - (b?.text_index ?? b?.index ?? 0))
            .map(item => normalizeVectorValues(item?.embedding))
            .filter(Boolean);
        if (vectors.length > 0) return vectors;
    }

    const vector = data?.data?.[0]?.embedding
        || data?.embedding
        || data?.response?.embedding;
    const normalized = normalizeVectorValues(vector);
    if (normalized) return [normalized];

    throw new Error('Embedding 服务响应中未找到有效向量');
}

function embeddingResponseError(response = {}) {
    const status = Number(response?.status || 0) || 0;
    const data = response?.data && typeof response.data === 'object' ? response.data : {};
    const upstreamError = data.error && typeof data.error === 'object' ? data.error : data;
    const upstreamCode = String(upstreamError.code || data.code || '').trim();
    const rawMessage = String(upstreamError.message || data.message || '').trim();
    const message = String(redactSecrets(rawMessage)).replace(/\s+/g, ' ').slice(0, 500);
    const suffix = [
        upstreamCode ? `错误码 ${upstreamCode}` : '',
        message
    ].filter(Boolean).join('：');
    const error = new Error(`Embedding 服务请求失败（HTTP ${status || '未知'}）${suffix ? `：${suffix}` : ''}`);
    error.code = upstreamCode ? `EMBEDDING_UPSTREAM_${upstreamCode}` : 'EMBEDDING_HTTP_ERROR';
    error.status = status || 502;
    error.statusCode = error.status;
    return error;
}

function assertEmbeddingResponseOk(response) {
    const status = Number(response?.status || 0) || 0;
    if (status >= 200 && status < 300) return response;
    throw embeddingResponseError(response);
}

function normalizeEmbeddingVector(data) {
    const vectors = normalizeEmbeddingVectors(data);
    if (!vectors[0]) {
        throw new Error('Embedding 服务响应中未找到有效向量');
    }
    return vectors[0];
}

function resolveEmbeddingUrl(url) {
    const rawUrl = String(url || '').trim();
    const lowerUrl = rawUrl.toLowerCase();
    if (!rawUrl) return '';
    if (
        lowerUrl.endsWith('/embeddings') ||
        lowerUrl.endsWith('/api/embed') ||
        lowerUrl.endsWith('/api/embeddings')
    ) {
        return rawUrl;
    }
    if (lowerUrl.endsWith('/v1')) {
        return `${rawUrl.replace(/\/+$/, '')}/embeddings`;
    }
    return `${rawUrl.replace(/\/+$/, '')}/v1/embeddings`;
}

function buildEmbeddingPayload(text, model, mode, url) {
    const endpoint = String(url || '').toLowerCase();
    if (endpoint.includes('/api/embeddings')) {
        return { model, prompt: text };
    }
    if (endpoint.includes('/api/embed')) {
        return { model, input: text };
    }
    return { input: text, model };
}

function usesUserEmbeddingConfig(config = {}) {
    const source = config.source || {};
    return source.url === 'user' || source.model === 'user' || source.apiKey === 'user';
}

function getEmbeddingRuntimeGuardUser(config = null, user = null) {
    if (config && !usesUserEmbeddingConfig(config)) return { role: 'admin' };
    return user || {};
}

async function requestEmbedding(text, httpConfig, options = {}) {
    const { url, apiKey, model } = httpConfig;
    if (!url) {
        throw new Error('未配置 Embedding HTTP 服务地址');
    }
    const targetUrl = resolveEmbeddingUrl(url);
    const timeoutMs = getEmbeddingRequestTimeoutMs(options.timeoutMs);
    try {
            const res = await withEmbeddingRequestSlot(() => safeJsonPost(targetUrl, buildEmbeddingPayload(text, model || 'Alibaba-NLP/gte-Qwen2-1.5B-instruct', EMBEDDING_MODES.http, targetUrl), {
            user: options.user || {},
            headers: {
                Authorization: apiKey ? `Bearer ${apiKey}` : undefined,
                'Content-Type': 'application/json'
            },
            timeout: timeoutMs,
            signal: options.signal || null
        }), options.signal);
        return normalizeEmbeddingVector(assertEmbeddingResponseOk(res).data);
    } catch (e) {
        throw wrapEmbeddingRequestError(e, timeoutMs);
    }
}

async function requestEmbeddings(inputs, httpConfig, options = {}) {
    const safeInputs = Array.isArray(inputs) ? inputs : [inputs];
    const { url, apiKey } = httpConfig;
    const model = options.model || httpConfig.model;
    if (!url) {
        throw new Error('未配置 Embedding HTTP 服务地址');
    }
    const targetUrl = resolveEmbeddingUrl(url);
    const endpoint = targetUrl.toLowerCase();
    const timeoutMs = getEmbeddingRequestTimeoutMs(options.timeoutMs);
    const requestOne = async (input) => {
        try {
            const res = await withEmbeddingRequestSlot(() => safeJsonPost(targetUrl, buildEmbeddingPayload(input, model || 'Alibaba-NLP/gte-Qwen2-1.5B-instruct', EMBEDDING_MODES.http, targetUrl), {
                user: options.user || {},
                headers: {
                    Authorization: apiKey ? `Bearer ${apiKey}` : undefined,
                    'Content-Type': 'application/json'
                },
                timeout: timeoutMs,
                signal: options.signal || null
            }), options.signal);
            return normalizeEmbeddingVector(assertEmbeddingResponseOk(res).data);
        } catch (e) {
            throw wrapEmbeddingRequestError(e, timeoutMs);
        }
    };

    if (safeInputs.length === 1 || endpoint.includes('/api/embeddings')) {
        const vectors = [];
        for (const input of safeInputs) {
            vectors.push(await requestOne(input));
        }
        return vectors;
    }

    let res;
    try {
        res = await withEmbeddingRequestSlot(() => safeJsonPost(targetUrl, buildEmbeddingPayload(safeInputs, model || 'Alibaba-NLP/gte-Qwen2-1.5B-instruct', EMBEDDING_MODES.http, targetUrl), {
            user: options.user || {},
            headers: {
                Authorization: apiKey ? `Bearer ${apiKey}` : undefined,
                'Content-Type': 'application/json'
            },
            timeout: timeoutMs,
            signal: options.signal || null
        }), options.signal);
    } catch (e) {
        throw wrapEmbeddingRequestError(e, timeoutMs);
    }
    const vectors = normalizeEmbeddingVectors(assertEmbeddingResponseOk(res).data);
    if (vectors.length !== safeInputs.length) {
        throw new Error(`Embedding 服务返回向量数量不匹配: expected ${safeInputs.length}, got ${vectors.length}`);
    }
    return vectors;
}

async function recordEmbeddingUsage({ userId, config, httpConfig, inputs, source }) {
    if (!userId) return;
    try {
        const model = String(httpConfig?.model || config?.http?.model || '').trim() || 'embedding';
        const url = String(httpConfig?.url || config?.http?.url || '').trim();
        const usageModelId = await getOrCreateEmbeddingUsageModel({
            userId: config?.source?.url === 'user' || config?.source?.model === 'user' || config?.source?.apiKey === 'user' ? userId : null,
            url,
            model
        });
        const inputTokens = estimateEmbeddingTokens(inputs, estimateTokens);
        await recordModelTokenUsage(userId, usageModelId, inputTokens, source, inputTokens, 0);
    } catch (e) {
        logger.warn({ err: e.message }, '向量模型用量统计写入失败');
        throw e;
    }
}

async function generateEmbedding(text, mode = null, embeddingConfig = null, userId = null, options = {}) {
    options.signal?.throwIfAborted();
    const config = await getEmbeddingConfigAsync(userId);
    options.signal?.throwIfAborted();
    const targetMode = normalizeEmbeddingMode(mode || config.mode);

    if (targetMode === EMBEDDING_MODES.http) {
        const targetHttpConfig = embeddingConfig || config.http || config.cloud;
        const cacheKey = queryEmbeddingCacheKey(text, userId, config, targetHttpConfig, options.user);
        const cached = readCachedQueryEmbedding(cacheKey);
        if (cached) return cached;
        const inFlight = queryEmbeddingInFlight.get(cacheKey);
        if (inFlight) return await waitForQueryEmbedding(inFlight, options);
        const request = (async () => {
            const startedAt = Date.now();
            try {
                // 共享去重请求统一采用默认请求超时，调用方的短超时仅通过 waitForQueryEmbedding 单独生效，
                // 防止短超时调用取消掉共用的长超时请求。
                const sharedTimeoutMs = getEmbeddingRequestTimeoutMs();
                const vector = await requestEmbedding(text, targetHttpConfig, {
                    timeoutMs: sharedTimeoutMs,
                    signal: AbortSignal.timeout(sharedTimeoutMs),
                    user: getEmbeddingRuntimeGuardUser(config, options.user)
                });
                writeCachedQueryEmbedding(cacheKey, vector);
                recordEmbeddingLatencyMetric({
                    model: targetHttpConfig?.model,
                    source: options.source || 'rag_embedding',
                    status: 'success',
                    durationMs: Date.now() - startedAt,
                    inputs: [text],
                    inputCount: 1,
                    vectorDimensions: vector.length
                });
                recordEmbeddingUsage({ userId: options.usageUserId ?? userId, config, httpConfig: targetHttpConfig, inputs: [text], source: options.source || 'rag_embedding' })
                    .catch(err => logger.warn({ err: err.message }, '异步记录 Embedding 用量异常'));
                return vector;
            } catch (error) {
                recordEmbeddingLatencyMetric({
                    model: targetHttpConfig?.model,
                    source: options.source || 'rag_embedding',
                    status: error?.code === 'EMBEDDING_TIMEOUT' ? 'timeout' : 'error',
                    durationMs: Date.now() - startedAt,
                    inputs: [text],
                    inputCount: 1
                });
                throw error;
            } finally {
                queryEmbeddingInFlight.delete(cacheKey);
            }
        })();
        queryEmbeddingInFlight.set(cacheKey, request);
        return await waitForQueryEmbedding(request, options);
    }

    throw new Error(`不支持的 Embedding 模式: ${targetMode}`);
}

async function generateEmbeddings(inputs, mode = null, embeddingConfig = null, userId = null, options = {}) {
    const safeInputs = Array.isArray(inputs) ? inputs : [inputs];
    const config = await getEmbeddingConfigAsync(userId);
    const targetMode = normalizeEmbeddingMode(mode || config.mode);

    if (targetMode === EMBEDDING_MODES.http) {
        const targetHttpConfig = embeddingConfig || config.http || config.cloud;
        const startedAt = Date.now();
        let vectors;
        try {
            vectors = await requestEmbeddings(safeInputs, targetHttpConfig, {
                signal: options.signal,
                timeoutMs: options.timeoutMs,
                user: getEmbeddingRuntimeGuardUser(config, options.user)
            });
            recordEmbeddingLatencyMetric({
                model: targetHttpConfig?.model,
                source: options.source || 'rag_embedding',
                status: 'success',
                durationMs: Date.now() - startedAt,
                inputs: safeInputs,
                inputCount: safeInputs.length,
                vectorDimensions: vectors[0]?.length || 0
            });
        } catch (error) {
            recordEmbeddingLatencyMetric({
                model: targetHttpConfig?.model,
                source: options.source || 'rag_embedding',
                status: error?.code === 'EMBEDDING_TIMEOUT' ? 'timeout' : 'error',
                durationMs: Date.now() - startedAt,
                inputs: safeInputs,
                inputCount: safeInputs.length
            });
            throw error;
        }
        recordEmbeddingUsage({
            userId: options.usageUserId ?? userId,
            config,
            httpConfig: targetHttpConfig,
            inputs: safeInputs,
            source: options.source || 'rag_embedding'
        }).catch(err => logger.warn({ err: err.message }, '异步记录 Embedding 用量异常'));
        return vectors;
    }

    throw new Error(`不支持的 Embedding 模式: ${targetMode}`);
}

async function generateEmbeddingsAdaptive(inputs, mode = null, embeddingConfig = null, userId = null, options = {}) {
    const safeInputs = (Array.isArray(inputs) ? inputs : [inputs]).map(input => String(input ?? ''));
    const configuredBatches = buildEmbeddingInputBatches(safeInputs, options.batch || {});
    const results = [];

    const generateBatch = async batch => {
        options.signal?.throwIfAborted();
        try {
            return await generateEmbeddings(batch, mode, embeddingConfig, userId, options);
        } catch (error) {
            options.signal?.throwIfAborted();
            if (batch.length <= 1 || !isEmbeddingCapacityError(error)) {
                if (batch.length === 1 && options.allowPartial === true && isEmbeddingCapacityError(error)) {
                    logger.warn({ err: error.message }, '单个向量输入仍超出服务容量，已降级为关键词索引');
                    return [null];
                }
                throw error;
            }
            const middle = Math.ceil(batch.length / 2);
            logger.warn({ err: error.message, batchSize: batch.length }, 'Embedding 批次超出服务容量，正在自动拆分重试');
            const left = await generateBatch(batch.slice(0, middle));
            const right = await generateBatch(batch.slice(middle));
            return left.concat(right);
        }
    };

    for (const batch of configuredBatches) {
        results.push(...await generateBatch(batch));
    }
    return results;
}
function cosineSimilarity(vecA, vecB) {
    if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length !== vecB.length) return 0;
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i += 1) {
        if (!Number.isFinite(vecA[i]) || !Number.isFinite(vecB[i])) return 0;
        dotProduct += vecA[i] * vecB[i];
        normA += vecA[i] * vecA[i];
        normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}


async function testEmbeddingConnection(config = {}, user = null) {
    const startedAt = Date.now();
    try {
        const httpConfig = {
            url: config.apiUrl || '',
            model: config.model || '',
            apiKey: config.apiKey || ''
        };
        const vector = await requestEmbedding('测试向量生成 (智枢 Test Connection)', httpConfig, { user });

        if (!Array.isArray(vector) || vector.length === 0) {
            throw new Error('生成的向量数据无效');
        }

        return {
            success: true,
            dimension: vector.length,
            durationMs: Date.now() - startedAt
        };
    } catch (e) {
        logger.error({ err: e.message, config: { ...config, apiKey: config.apiKey ? '***' : '' } }, '向量模型连接测试失败');
        return {
            success: false,
            error: e.message,
            durationMs: Date.now() - startedAt
        };
    }
}

module.exports = {
    testEmbeddingConnection,
    DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS,
    DEFAULT_RAG_INDEX_EMBEDDING_TIMEOUT_MS,
    MAX_EMBEDDING_REQUEST_TIMEOUT_MS,
    KEYWORD_FALLBACK_MIN_SCORE,
    normalizeTimeoutMs,
    getEmbeddingRequestTimeoutMs,
    formatEmbeddingQuery,
    getRagIndexEmbeddingTimeoutMs,
    formatDurationMs,
    wrapEmbeddingRequestError,
    normalizeVectorValues,
    normalizeEmbeddingVectors,
    isGteQwenInstructModel,
    normalizeEmbeddingVector,
    embeddingResponseError,
    assertEmbeddingResponseOk,
    resolveEmbeddingUrl,
    buildEmbeddingPayload,
    usesUserEmbeddingConfig,
    getEmbeddingRuntimeGuardUser,
    requestEmbedding,
    requestEmbeddings,
    generateEmbedding,
    generateEmbeddings,
    generateEmbeddingsAdaptive,
    buildEmbeddingInputBatches,
    getEmbeddingBatchConfig,
    getEmbeddingMaxConcurrency,
    isEmbeddingCapacityError,
    cosineSimilarity,
    recordEmbeddingUsage
};
