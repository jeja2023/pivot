const { modelQueueStage } = require('./model-request-monitor');
const { query } = require('../db/client');
const { logger } = require('../logger');
const { getBeijingTimestamp } = require('../time');
const { assertSafeModelRuntimeUrl, createSafeModelHttpAgents } = require('./model-adapter');
const { localModelTimeout } = require('./model-timeouts');
const { aiSemaphore, ConcurrencySemaphore, ConcurrencyLimitError } = require('./concurrency');
const { parsePositiveInt } = require('../number');
const { getModelEndpointRuntimeConfig } = require('./runtime-settings');
const { safeJsonGet } = require('./safe-http-client');

const FAILURE_THRESHOLD = parsePositiveInt(process.env.MODEL_ENDPOINT_FAILURE_THRESHOLD, 3);
const CIRCUIT_OPEN_MS = parsePositiveInt(process.env.MODEL_ENDPOINT_CIRCUIT_OPEN_MS, 60000);
const MONITOR_INTERVAL_MS = parsePositiveInt(process.env.MODEL_ENDPOINT_MONITOR_INTERVAL_MS, 30000);
const MONITOR_TIMEOUT_MS = parsePositiveInt(process.env.MODEL_ENDPOINT_MONITOR_TIMEOUT_MS, 5000);

const runtimes = new Map();
let monitorStarted = false;
let monitorRefreshPromise = null;
let monitorRefreshTimer = null;
let cachedActiveEndpointModels = [];

async function getActiveEndpointModelsAsync() {
    try {
        const rows = await query(`
            SELECT id, user_id, name, url, monitor_url, max_concurrent, supports_vision
            FROM models
            WHERE COALESCE(status, 'active') = 'active'
        `);
        cachedActiveEndpointModels = rows || [];
        return cachedActiveEndpointModels;
    } catch (e) {
        return cachedActiveEndpointModels;
    }
}

function getActiveEndpointModels() {
    return cachedActiveEndpointModels;
}

function normalizeEndpointKey(modelCfg) {
    const ownerId = modelCfg?.user_id;
    const scopePrefix = ownerId !== null && ownerId !== undefined && String(ownerId).trim() !== ''
        ? `user:${String(ownerId).trim()}:`
        : '';
    try {
        const parsed = new URL(String(modelCfg?.url || '').trim());
        return `${scopePrefix}${parsed.protocol}//${parsed.host}`.toLowerCase();
    } catch (e) {
        return `${scopePrefix}model:${modelCfg?.id || 'unknown'}`;
    }
}

function getActiveEndpointModelsForKey(endpointKey) {
    return getActiveEndpointModels().filter(model => normalizeEndpointKey(model) === endpointKey);
}

function normalizeMaxConcurrent(modelCfg, runtimeConfig = getModelEndpointRuntimeConfig()) {
    return parsePositiveInt(modelCfg?.max_concurrent, runtimeConfig.defaultConcurrency);
}

function parseExplicitModelMaxConcurrent(modelCfg) {
    const parsed = Number.parseInt(modelCfg?.max_concurrent, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function normalizeModelRuntimeKey(modelCfg, fallbackIndex = null) {
    if (modelCfg?.id !== null && modelCfg?.id !== undefined && String(modelCfg.id).trim() !== '') {
        return String(modelCfg.id);
    }
    const inlineName = String(modelCfg?.model_name || modelCfg?.name || '').trim();
    if (inlineName) return `inline:${inlineName}`;
    return fallbackIndex !== null ? String(fallbackIndex) : 'inline:default';
}

function isSemaphoreIdle(semaphore) {
    if (!semaphore || typeof semaphore.getStatus !== 'function') return true;
    const status = semaphore.getStatus();
    return (Number(status?.active) || 0) <= 0 && (Number(status?.queued) || 0) <= 0;
}

function retireModelSemaphore(runtime, modelKey, fallbackLimit = 1) {
    const entry = runtime?.modelSemaphores?.get(modelKey);
    if (!entry) return;
    entry.retired = true;
    const releaseLimit = Math.max(1, Number.parseInt(fallbackLimit, 10) || 1, Number(entry.configuredMaxConcurrent) || 1);
    entry.semaphore.updateLimits({ maxConcurrent: releaseLimit });
    if (isSemaphoreIdle(entry.semaphore)) {
        runtime.modelSemaphores.delete(modelKey);
    }
}

function cleanupRetiredModelSemaphore(runtime, modelKey, entry) {
    if (!entry?.retired || !runtime?.modelSemaphores) return;
    if (runtime.modelSemaphores.get(modelKey) === entry && isSemaphoreIdle(entry.semaphore)) {
        runtime.modelSemaphores.delete(modelKey);
    }
}

function syncModelSemaphore(runtime, modelCfg, runtimeConfig) {
    const modelKey = normalizeModelRuntimeKey(modelCfg, runtime.models.size);
    const explicitMax = parseExplicitModelMaxConcurrent(modelCfg);
    if (explicitMax <= 0) {
        retireModelSemaphore(runtime, modelKey, runtime.configuredMaxConcurrent);
        return null;
    }

    let entry = runtime.modelSemaphores.get(modelKey);
    if (!entry) {
        entry = {
            key: modelKey,
            retired: false,
            configuredMaxConcurrent: explicitMax,
            semaphore: new ConcurrencySemaphore({
                maxConcurrent: explicitMax,
                maxQueueSize: runtimeConfig.queueSize,
                queueTimeoutMs: runtimeConfig.queueTimeoutMs
            })
        };
        runtime.modelSemaphores.set(modelKey, entry);
    } else {
        entry.retired = false;
        entry.configuredMaxConcurrent = explicitMax;
        entry.semaphore.updateLimits({
            maxConcurrent: explicitMax,
            maxQueueSize: runtimeConfig.queueSize,
            queueTimeoutMs: runtimeConfig.queueTimeoutMs
        });
    }
    return entry;
}

function resolveEndpointMaxConcurrent(models = [], runtimeConfig = getModelEndpointRuntimeConfig()) {
    const defaultConcurrency = parsePositiveInt(runtimeConfig.defaultConcurrency, 1);
    const modelLimits = models.map(model => normalizeMaxConcurrent(model, runtimeConfig));
    return modelLimits.length ? Math.max(...modelLimits) : defaultConcurrency;
}

function getRuntimeModelsForKey(endpointKey, modelCfg) {
    const existing = runtimes.get(endpointKey);
    const existingModels = existing ? Array.from(existing.models.values()) : [];
    const candidates = getActiveEndpointModelsForKey(endpointKey).concat(existingModels, modelCfg).filter(Boolean);
    const byId = new Map();
    candidates.forEach((model, index) => {
        const id = model?.id === null || model?.id === undefined ? `inline:${index}` : String(model.id);
        byId.set(id, model);
    });
    return Array.from(byId.values());
}

function ensureRuntime(modelCfg, options = {}) {
    const key = normalizeEndpointKey(modelCfg);
    const runtimeConfig = options.runtimeConfig || getModelEndpointRuntimeConfig();
    const optionMax = Number.parseInt(options.maxConcurrent, 10);
    const maxConcurrent = Number.isFinite(optionMax) && optionMax > 0
        ? optionMax
        : resolveEndpointMaxConcurrent(getRuntimeModelsForKey(key, modelCfg), runtimeConfig);
    let runtime = runtimes.get(key);
    if (!runtime) {
        runtime = {
            key,
            name: modelCfg?.name || key,
            host: '',
            models: new Map(),
            modelSemaphores: new Map(),
            semaphore: new ConcurrencySemaphore({
                maxConcurrent,
                maxQueueSize: runtimeConfig.queueSize,
                queueTimeoutMs: runtimeConfig.queueTimeoutMs
            }),
            configuredMaxConcurrent: maxConcurrent,
            consecutiveFailures: 0,
            circuitOpenUntil: 0,
            lastError: '',
            lastLatencyMs: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            requestCount: 0,
            errorCount: 0,
            monitor: {
                configured: false,
                url: '',
                status: 'unknown',
                updatedAt: null,
                latencyMs: null,
                error: '',
                payload: null
            }
        };
        try {
            runtime.host = new URL(String(modelCfg?.url || '').trim()).host;
        } catch (e) {
            runtime.host = key;
        }
        runtimes.set(key, runtime);
    }

    runtime.name = modelCfg?.name || runtime.name;
    runtime.configuredMaxConcurrent = maxConcurrent;
    runtime.semaphore.updateLimits({
        maxConcurrent,
        maxQueueSize: runtimeConfig.queueSize,
        queueTimeoutMs: runtimeConfig.queueTimeoutMs
    });
    const modelKey = normalizeModelRuntimeKey(modelCfg, runtime.models.size);
    runtime.models.set(modelKey, {
        id: modelCfg?.id,
        user_id: modelCfg?.user_id ?? null,
        name: modelCfg?.name || '',
        monitor_url: modelCfg?.monitor_url || '',
        max_concurrent: modelCfg?.max_concurrent || 0,
        supports_vision: modelCfg?.supports_vision || 0
    });
    syncModelSemaphore(runtime, modelCfg, runtimeConfig);
    return runtime;
}

function syncConfiguredRuntimes(models = getActiveEndpointModels()) {
    const activeModelIdsByKey = new Map();
    const modelsByKey = new Map();

    models.forEach(model => {
        const key = normalizeEndpointKey(model);
        if (!activeModelIdsByKey.has(key)) {
            activeModelIdsByKey.set(key, new Set());
            modelsByKey.set(key, []);
        }
        activeModelIdsByKey.get(key).add(String(model.id));
        modelsByKey.get(key).push(model);
    });

    const runtimeConfig = getModelEndpointRuntimeConfig();
    for (const endpointModels of modelsByKey.values()) {
        const maxConcurrent = resolveEndpointMaxConcurrent(endpointModels, runtimeConfig);
        endpointModels.forEach(model => ensureRuntime(model, { runtimeConfig, maxConcurrent }));
    }

    for (const [key, runtime] of runtimes.entries()) {
        const activeModelIds = activeModelIdsByKey.get(key);
        if (!activeModelIds) {
            for (const modelKey of Array.from(runtime.modelSemaphores.keys())) {
                retireModelSemaphore(runtime, modelKey, runtime.configuredMaxConcurrent);
            }
            runtimes.delete(key);
            continue;
        }

        for (const modelId of runtime.models.keys()) {
            if (!activeModelIds.has(modelId)) {
                runtime.models.delete(modelId);
                retireModelSemaphore(runtime, modelId, runtime.configuredMaxConcurrent);
            }
        }

        if (runtime.models.size === 0) {
            runtimes.delete(key);
        }
    }
}
function normalizeCircuitErrorDetail(value) {
    let detail = String(value || '')
        .replace(/模型端点暂时熔断[，,]?\s*约?\s*\d+\s*秒后可重试[。.]?/g, ' ')
        .replace(/AI_ENDPOINT_CIRCUIT_OPEN/gi, ' ')
        .replace(/(?:上次错误\s*[:：]\s*)+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (detail.length > 800) detail = detail.slice(0, 800) + '…';
    return detail;
}

function buildCircuitOpenMessage(retrySeconds, lastError = '') {
    const retry = Math.max(1, Number.parseInt(retrySeconds, 10) || 1);
    const base = '模型端点暂时熔断，约 ' + retry + ' 秒后可重试。';
    const detail = normalizeCircuitErrorDetail(lastError);
    return detail ? base + ' 上次错误：' + detail : base;
}

function assertEndpointCircuitClosed(runtime) {
    const now = Date.now();
    if (runtime.circuitOpenUntil > now) {
        const retrySeconds = Math.ceil((runtime.circuitOpenUntil - now) / 1000);
        throw new ConcurrencyLimitError(
            buildCircuitOpenMessage(retrySeconds, runtime.lastError),
            'AI_ENDPOINT_CIRCUIT_OPEN'
        );
    }
}

async function acquireModelSlot(modelCfg, options = {}) {
    modelQueueStage(options.signal, 'endpoint');
    const runtime = ensureRuntime(modelCfg);
    assertEndpointCircuitClosed(runtime);
    // 共享端点等待与单模型等待共用一段排队时限，避免分层后成倍累加。
    if (!options.waitForSignal || !options.signal) {
        const deadline = Math.min(options.deadline ?? Infinity, Date.now() + runtime.semaphore.queueTimeoutMs);
        if (Number.isFinite(deadline)) options = { ...options, deadline };
    }

    const modelKey = normalizeModelRuntimeKey(modelCfg);
    const candidateModelEntry = runtime.modelSemaphores.get(modelKey);
    const modelEntry = candidateModelEntry && !candidateModelEntry.retired ? candidateModelEntry : null;

    // 固定按“模型级 -> 端点级”顺序申请、逆序释放：既避免共享端点下单个低并发模型把整条端点压低，
    // 又保证单模型显式配置的上限严格生效，且不会在两层信号量间产生死锁。
    if (modelEntry) {
        await modelEntry.semaphore.acquire(options);
        try {
            assertEndpointCircuitClosed(runtime);
            await runtime.semaphore.acquire(options);
        } catch (err) {
            modelEntry.semaphore.release(options.yieldController);
            cleanupRetiredModelSemaphore(runtime, modelKey, modelEntry);
            throw err;
        }
    } else {
        await runtime.semaphore.acquire(options);
    }

    modelQueueStage(options.signal, 'preparing');
    runtime.requestCount += 1;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        runtime.semaphore.release(options.yieldController);
        if (modelEntry) {
            modelEntry.semaphore.release(options.yieldController);
            cleanupRetiredModelSemaphore(runtime, modelKey, modelEntry);
        }
    };
}

function recordModelSuccess(modelCfg, latencyMs) {
    const runtime = ensureRuntime(modelCfg);
    runtime.consecutiveFailures = 0;
    runtime.circuitOpenUntil = 0;
    runtime.lastError = '';
    runtime.lastLatencyMs = Number.isFinite(latencyMs) ? latencyMs : runtime.lastLatencyMs;
    runtime.lastSuccessAt = getBeijingTimestamp();
}

// 交互请求的总排队预算从第一次申请全局名额开始，切换队列时不重新计时。
async function acquireModelCapacity(modelCfg, { signal, timeoutMs, queueClass = 'interactive', onQueued, yieldController, interactiveDependency } = {}) {
    const waitForSignal = Boolean(signal) && (queueClass === 'background' || queueClass === 'auxiliary');
    const budget = Math.min(waitForSignal ? Infinity : aiSemaphore.queueTimeoutMs, timeoutMs > 0 ? timeoutMs : Infinity);
    const options = { signal, waitForSignal, queueClass, yieldController, interactiveDependency, deadline: Number.isFinite(budget) ? Date.now() + budget : null };
    let globalAcquired = false, releaseEndpoint;
    const releaseGlobal = () => {
        if (!globalAcquired) return;
        globalAcquired = false;
        aiSemaphore.release(yieldController);
    };
    const releaseCapacity = () => {
        releaseEndpoint?.();
        releaseEndpoint = null;
        releaseGlobal();
    };
    const acquireGlobal = async () => {
        modelQueueStage(signal, 'global');
        await aiSemaphore.acquire({ ...options, onQueued: info => onQueued?.('global', info) });
        globalAcquired = true;
        signal?.throwIfAborted();
    };
    try {
        await acquireGlobal();
        releaseEndpoint = await acquireModelSlot(modelCfg, { ...options, onQueued(info) {
            // 慢端点可能需要长期等待。排队时归还全局名额，让其他端点仍能接纳请求。
            releaseGlobal();
            onQueued?.('endpoint', info);
        } });
        if (!globalAcquired) {
            await acquireGlobal();
            assertEndpointCircuitClosed(ensureRuntime(modelCfg));
            modelQueueStage(signal, 'preparing');
        }
        signal?.throwIfAborted();
        return releaseCapacity;
    } catch (error) {
        releaseCapacity();
        throw error;
    }
}

function recordModelFailure(modelCfg, err, { signal = null, callerTimeoutMs = null } = {}) {
    // 用户取消、调用方短时限和本地准入失败都没有证明上游模型不可用。
    // 熔断拒绝也不能反过来计为故障，否则会不断重开熔断并嵌套错误文案。
    if (signal?.aborted || (callerTimeoutMs > 0 && localModelTimeout(err, callerTimeoutMs))) return;
    const status = Number(err?.response?.status);
    if (status >= 400 && status < 500 && ![408, 429].includes(status)) return;
    const code = String(err?.code || '');
    if (['MODEL_ADMIN_STOPPED', 'ERR_CANCELED', 'ABORT_ERR', 'REQUEST_ABORTED', 'AI_ENDPOINT_CIRCUIT_OPEN', 'AI_QUEUE_FULL', 'AI_QUEUE_TIMEOUT',
        'AI_OVERLOADED', 'CHAT_INTENT_TIMEOUT', 'CONTEXT_LENGTH_EXCEEDED', 'AGENT_BUDGET_EXCEEDED',
        'AGENT_RUN_CANCELLED', 'AGENT_RUN_PAUSED', 'INSUFFICIENT_QUOTA', 'QUOTA_EXCEEDED',
        'MODEL_USAGE_RECOVERING', 'MODEL_USAGE_SNAPSHOT_BUSY', 'CRITICAL_WRITE_UNAVAILABLE'].includes(code)) return;
    if (['AbortError', 'CanceledError', 'CancellationError', 'ConcurrencyLimitError'].includes(err?.name) || err?.__CANCEL__ === true) return;
    if (!code && !err?.response && /^(?:cancell?ed|aborted|the operation was aborted\.?|this operation was aborted\.?)$/i.test(String(err?.message || '').trim())) return;
    const runtime = ensureRuntime(modelCfg);
    runtime.consecutiveFailures += 1;
    runtime.errorCount += 1;
    runtime.lastError = normalizeCircuitErrorDetail(err?.response?.data?.error?.message || err?.message || String(err || '模型请求失败'));
    runtime.lastFailureAt = getBeijingTimestamp();
    if (runtime.consecutiveFailures >= FAILURE_THRESHOLD && runtime.circuitOpenUntil <= Date.now()) {
        runtime.circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
        const circuitReason = `模型端点连续失败，已熔断 ${Math.round(CIRCUIT_OPEN_MS / 1000)} 秒`;
        runtime.semaphore.rejectQueuedRequests(circuitReason, 'AI_ENDPOINT_CIRCUIT_OPEN');
        for (const entry of runtime.modelSemaphores.values()) {
            entry.semaphore.rejectQueuedRequests(circuitReason, 'AI_ENDPOINT_CIRCUIT_OPEN');
        }
        logger.warn({
            endpoint: runtime.key,
            failures: runtime.consecutiveFailures,
            error: runtime.lastError
        }, '模型端点已触发熔断保护');
    }
}

function compactPayload(data) {
    if (!data || typeof data !== 'object') return null;
    const payload = {};
    ['status', 'state', 'healthy', 'message', 'gpu', 'gpus', 'memory', 'vram', 'queue', 'concurrency'].forEach(key => {
        if (Object.prototype.hasOwnProperty.call(data, key)) payload[key] = data[key];
    });
    return Object.keys(payload).length ? payload : null;
}

async function refreshEndpointMonitor(runtime) {
    // 后台全局端点健康巡检仅允许使用全局模型（user_id 为空），防止普通用户通过个人模型的 monitor_url 借用管理员出站权限或污染全局监控状态。
    const model = Array.from(runtime.models.values()).find(item => item.monitor_url && !item.user_id);
    runtime.monitor.configured = Boolean(model?.monitor_url);
    runtime.monitor.url = model?.monitor_url || '';
    if (!runtime.monitor.url) return runtime.monitor;

    const start = Date.now();
    try {
        const response = await safeJsonGet(runtime.monitor.url, {
            assertUrl: (url) => assertSafeModelRuntimeUrl(model, url),
            createAgents: () => createSafeModelHttpAgents(model),
            timeout: MONITOR_TIMEOUT_MS,
            validateStatus: status => status < 500
        });
        runtime.monitor.updatedAt = getBeijingTimestamp();
        runtime.monitor.latencyMs = Date.now() - start;
        runtime.monitor.error = '';
        runtime.monitor.payload = compactPayload(response.data);
        const rawStatus = response.data?.status || response.data?.state;
        const healthy = response.data?.healthy;
        runtime.monitor.status = response.status >= 400
            ? 'degraded'
            : (healthy === false ? 'degraded' : (rawStatus ? String(rawStatus) : 'ok'));
    } catch (e) {
        runtime.monitor.updatedAt = getBeijingTimestamp();
        runtime.monitor.latencyMs = Date.now() - start;
        runtime.monitor.status = 'unreachable';
        runtime.monitor.error = e.message || '监控请求失败';
        runtime.monitor.payload = null;
    }
    return runtime.monitor;
}

async function syncActiveEndpointModelsAsync() {
    const models = await getActiveEndpointModelsAsync();
    syncConfiguredRuntimes(models);
    return models;
}

async function refreshAllEndpointMonitorsCore() {
    await syncActiveEndpointModelsAsync();
    const jobs = Array.from(runtimes.values()).map(refreshEndpointMonitor);
    await Promise.allSettled(jobs);
}

function scheduleNextMonitorRefresh(delayMs = MONITOR_INTERVAL_MS) {
    if (!monitorStarted || monitorRefreshTimer) return;
    monitorRefreshTimer = setTimeout(() => {
        monitorRefreshTimer = null;
        if (!monitorStarted) return;
        runMonitorRefresh()
            .catch(err => {
                logger.warn({ err: err.message }, '模型端点刷新失败，已在下一轮重试');
            })
            .finally(() => {
                scheduleNextMonitorRefresh(MONITOR_INTERVAL_MS);
            });
    }, delayMs);
    monitorRefreshTimer.unref();
}

function runMonitorRefresh() {
    if (monitorRefreshPromise) return monitorRefreshPromise;
    monitorRefreshPromise = refreshAllEndpointMonitorsCore().finally(() => {
        monitorRefreshPromise = null;
    });
    return monitorRefreshPromise;
}

async function refreshAllEndpointMonitors() {
    return runMonitorRefresh();
}

async function startModelEndpointMonitor() {
    if (monitorStarted) return { stop: stopModelEndpointMonitor };
    monitorStarted = true;
    logger.info({ intervalMs: MONITOR_INTERVAL_MS }, '模型端点监控已启动');
    try { await runMonitorRefresh(); }
    catch (error) { monitorStarted = false; throw error; }
    scheduleNextMonitorRefresh();
    return { stop: stopModelEndpointMonitor };
}

async function stopModelEndpointMonitor() {
    monitorStarted = false;
    if (monitorRefreshTimer) clearTimeout(monitorRefreshTimer);
    monitorRefreshTimer = null;
    if (monitorRefreshPromise) await monitorRefreshPromise.catch(() => {});
}

function getModelEndpointRuntimeStatus(models) {
    if (Array.isArray(models)) {
        cachedActiveEndpointModels = models;
    }
    syncConfiguredRuntimes(models || getActiveEndpointModels());
    return Array.from(runtimes.values()).map(runtime => {
        const status = runtime.semaphore.getStatus();
        const circuitOpenMs = Math.max(0, runtime.circuitOpenUntil - Date.now());
        return {
            key: runtime.key,
            host: runtime.host,
            name: runtime.name,
            models: Array.from(runtime.models.entries()).map(([modelKey, item]) => {
                const modelEntry = runtime.modelSemaphores.get(modelKey);
                const modelConcurrency = modelEntry && !modelEntry.retired
                    ? modelEntry.semaphore.getStatus()
                    : null;
                return modelConcurrency
                    ? { ...item, concurrency: modelConcurrency }
                    : { ...item };
            }),
            concurrency: status,
            configuredMaxConcurrent: runtime.configuredMaxConcurrent,
            consecutiveFailures: runtime.consecutiveFailures,
            circuitOpenMs,
            lastError: runtime.lastError,
            lastLatencyMs: runtime.lastLatencyMs,
            lastSuccessAt: runtime.lastSuccessAt,
            lastFailureAt: runtime.lastFailureAt,
            requestCount: runtime.requestCount,
            errorCount: runtime.errorCount,
            monitor: { ...runtime.monitor }
        };
    });
}

module.exports = {
    normalizeEndpointKey,
    acquireModelSlot,
    recordModelSuccess,
    recordModelFailure,
    acquireModelCapacity,
    refreshAllEndpointMonitors,
    startModelEndpointMonitor,
    getModelEndpointRuntimeStatus,
    syncConfiguredRuntimes,
    syncActiveEndpointModelsAsync,
    buildCircuitOpenMessage,
    normalizeCircuitErrorDetail
};

