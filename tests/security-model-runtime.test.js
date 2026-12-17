const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const vm = require('node:vm');

function loadModelRuntimeHarness({ pendingFirstRequest = false, defaultConcurrency = 1, modelMaxConcurrent = 1, models = null, useRealSemaphore = false, queueSize = 1, queueTimeoutMs = 1000 } = {}) {
    const filename = path.resolve(__dirname, '../server/services/model-runtime.js');
    const source = fs.readFileSync(filename, 'utf8');
    const module = { exports: {} };
    const localRequire = Module.createRequire(filename);
    const setTimeoutCalls = [];
    const setIntervalCalls = [];
    const semaphores = [];
    let axiosCalls = 0;
    let resolvePending = null;
    let currentTime = Date.now();

    const fakeDb = {
        prepare(sql) {
            if (sql.includes('FROM models')) {
                return {
                    all() {
                        return models || [{
                            id: 1,
                            name: 'Model A',
                            url: 'https://api.example/v1',
                            monitor_url: 'https://monitor.example/status',
                            max_concurrent: modelMaxConcurrent,
                            supports_vision: 0,
                            status: 'active'
                        }];
                    }
                };
            }
            return {
                all() { return []; },
                get() { return null; },
                run() { return { changes: 0 }; }
            };
        }
    };

    const axios = {
        get: async () => {
            axiosCalls += 1;
            if (pendingFirstRequest && axiosCalls === 1) {
                return await new Promise(resolve => {
                    resolvePending = resolve;
                });
            }
            return { status: 200, data: { status: 'ok', healthy: true } };
        }
    };

    const context = {
        module,
        exports: module.exports,
        require: (request) => {
            if (request === 'axios') return axios;
            if (request === '../db/client') {
                return {
                    query: async (sql) => fakeDb.prepare(sql).all(),
                    queryOne: async (sql) => fakeDb.prepare(sql).get(),
                    execute: async (sql) => fakeDb.prepare(sql).run().changes
                };
            }
            if (request === '../logger') return { logger: { info() {}, warn() {}, error() {} } };
            if (request === '../time') return { getBeijingTimestamp: () => '2026-06-26 00:00:00' };
            if (request === './model-adapter') {
                return {
                    assertSafeModelRuntimeUrl: async () => {},
                    createSafeModelHttpAgents: () => ({})
                };
            }
            if (request === './concurrency') {
                if (useRealSemaphore) {
                    const realConcurrency = localRequire('./concurrency');
                    class TrackedSemaphore extends realConcurrency.ConcurrencySemaphore {
                        constructor(options = {}) {
                            super(options);
                            semaphores.push(this);
                        }
                    }
                    return {
                        ConcurrencySemaphore: TrackedSemaphore,
                        ConcurrencyLimitError: realConcurrency.ConcurrencyLimitError
                    };
                }
                return {
                    ConcurrencySemaphore: class {
                        constructor(options = {}) {
                            this.maxConcurrent = options.maxConcurrent || 1;
                            this.maxQueueSize = options.maxQueueSize || 1;
                            this.queueTimeoutMs = options.queueTimeoutMs || 1000;
                            semaphores.push(this);
                        }
                        updateLimits(options = {}) {
                            if (Number.isFinite(Number(options.maxConcurrent)) && Number(options.maxConcurrent) > 0) {
                                this.maxConcurrent = Number(options.maxConcurrent);
                            }
                            if (Number.isFinite(Number(options.maxQueueSize)) && Number(options.maxQueueSize) >= 0) {
                                this.maxQueueSize = Number(options.maxQueueSize);
                            }
                            if (Number.isFinite(Number(options.queueTimeoutMs)) && Number(options.queueTimeoutMs) >= 1000) {
                                this.queueTimeoutMs = Number(options.queueTimeoutMs);
                            }
                        }
                        getStatus() {
                            return {
                                active: 0,
                                queued: 0,
                                max: this.maxConcurrent,
                                maxQueue: this.maxQueueSize,
                                queueTimeoutMs: this.queueTimeoutMs,
                                rejectingNewRequests: false,
                                rejectReason: '',
                                oldestQueuedMs: 0
                            };
                        }
                        release() {}
                        acquire() { return Promise.resolve(); }
                        rejectQueuedRequests() { return 0; }
                    },
                    ConcurrencyLimitError: class extends Error {
                        constructor(message, code) { super(message); this.name = 'ConcurrencyLimitError'; this.code = code; }
                    }
                };
            }
            if (request === './observability') return { recordSlowModelResponse() {} };
            if (request === './safe-http-client') return { safeJsonGet: async (url, options = {}) => axios.get(url, options) };
            if (request === '../number') return { parsePositiveInt: (value, fallback) => Number.parseInt(value, 10) || fallback };
            if (request === './runtime-settings') {
                return {
                    getModelEndpointRuntimeConfig: () => ({
                        defaultConcurrency,
                        queueSize,
                        queueTimeoutMs
                    })
                };
            }
            return localRequire(request);
        },
        console,
        process: { ...process, env: { ...process.env, MODEL_ENDPOINT_FAILURE_THRESHOLD: '3', MODEL_ENDPOINT_CIRCUIT_OPEN_MS: '60000' } },
        Date: class extends Date { static now() { return currentTime; } },
        Buffer,
        URL,
        setTimeout(fn, delay) {
            const timer = {
                fn,
                delay,
                unref() { return this; }
            };
            setTimeoutCalls.push(timer);
            return timer;
        },
        clearTimeout() {},
        setInterval(fn, delay) {
            const timer = {
                fn,
                delay,
                unref() { return this; }
            };
            setIntervalCalls.push(timer);
            return timer;
        },
        clearInterval() {}
    };

    vm.runInNewContext(source, context, { filename });

    return {
        runtime: module.exports,
        getAxiosCalls: () => axiosCalls,
        getPendingResolve: () => resolvePending,
        getSemaphores: () => semaphores,
        advanceTime: milliseconds => { currentTime += milliseconds; },
        setTimeoutCalls,
        setIntervalCalls
    };
}

async function waitForFirstAxiosCall(getAxiosCalls, attempts = 5) {
    for (let i = 0; i < attempts && getAxiosCalls() === 0; i += 1) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

test('model runtime coalesces overlapping refreshes into one request', async () => {
    const { runtime, getAxiosCalls, getPendingResolve } = loadModelRuntimeHarness({ pendingFirstRequest: true });
    const first = runtime.refreshAllEndpointMonitors();
    const second = runtime.refreshAllEndpointMonitors();
    await waitForFirstAxiosCall(getAxiosCalls);
    assert.equal(getAxiosCalls(), 1);
    const pending = getPendingResolve();
    assert.equal(typeof pending, 'function');
    pending({ status: 200, data: { status: 'ok', healthy: true } });
    await Promise.all([first, second]);
    assert.equal(getAxiosCalls(), 1);
});

test('model runtime starts monitor loop with setTimeout only', async () => {
    const { runtime, setTimeoutCalls, setIntervalCalls } = loadModelRuntimeHarness();
    const monitor = await runtime.startModelEndpointMonitor();
    assert.equal(setIntervalCalls.length, 0);
    assert.equal(setTimeoutCalls.length, 1);
    await monitor.stop();
    setTimeoutCalls[0].fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(setTimeoutCalls.length, 1, '停止后已排队的回调不能重新调度');
});

test('model runtime uses runtime default concurrency when model endpoint does not override it', async () => {
    const { runtime } = loadModelRuntimeHarness({ defaultConcurrency: 2, modelMaxConcurrent: 0 });
    await runtime.refreshAllEndpointMonitors();
    const status = runtime.getModelEndpointRuntimeStatus();
    assert.equal(status.length, 1);
    assert.equal(status[0].configuredMaxConcurrent, 2);
    assert.equal(status[0].concurrency.max, 2);
});

test('model runtime keeps shared endpoint at saved runtime concurrency when one model has a lower override', async () => {
    const { runtime } = loadModelRuntimeHarness({
        defaultConcurrency: 2,
        models: [
            {
                id: 1,
                name: 'Model A',
                url: 'https://api.example/v1',
                monitor_url: 'https://monitor.example/status',
                max_concurrent: 0,
                supports_vision: 0,
                status: 'active'
            },
            {
                id: 2,
                name: 'Model B',
                url: 'https://api.example/v1',
                monitor_url: '',
                max_concurrent: 1,
                supports_vision: 0,
                status: 'active'
            }
        ]
    });
    await runtime.refreshAllEndpointMonitors();
    const status = runtime.getModelEndpointRuntimeStatus();
    assert.equal(status.length, 1);
    assert.equal(status[0].models.length, 2);
    assert.equal(status[0].configuredMaxConcurrent, 2);
    assert.equal(status[0].concurrency.max, 2);
});

test('model runtime request path preserves shared endpoint max while active rows are briefly incomplete', async () => {
    const highModel = {
        id: 1,
        name: 'Model A',
        url: 'https://api.example/v1',
        monitor_url: 'https://monitor.example/status',
        max_concurrent: 0,
        supports_vision: 0,
        status: 'active'
    };
    const lowModel = {
        id: 2,
        name: 'Model B',
        url: 'https://api.example/v1',
        monitor_url: '',
        max_concurrent: 1,
        supports_vision: 0,
        status: 'active'
    };
    const activeModels = [highModel, lowModel];
    const { runtime, getSemaphores } = loadModelRuntimeHarness({
        defaultConcurrency: 2,
        models: activeModels
    });

    await runtime.refreshAllEndpointMonitors();
    const initialStatus = runtime.getModelEndpointRuntimeStatus();
    assert.equal(initialStatus[0].concurrency.max, 2);
    assert.equal(getSemaphores()[0].maxConcurrent, 2);

    activeModels.splice(0, activeModels.length, lowModel);
    const release = await runtime.acquireModelSlot(lowModel);
    release();

    assert.equal(getSemaphores()[0].maxConcurrent, 2);
});

test('getModelEndpointRuntimeStatus accepts direct model rows and immediately syncs endpoints', async () => {
    const { runtime } = loadModelRuntimeHarness({ defaultConcurrency: 3, models: [] });
    const directModels = [
        {
            id: 10,
            name: 'Direct Model',
            url: 'https://direct.example/v1',
            monitor_url: '',
            max_concurrent: 4,
            supports_vision: 0,
            status: 'active'
        }
    ];
    const status = runtime.getModelEndpointRuntimeStatus(directModels);
    assert.equal(status.length, 1);
    assert.equal(status[0].host, 'direct.example');
    assert.equal(status[0].configuredMaxConcurrent, 4);
    assert.equal(status[0].concurrency.max, 4);
});


test('熔断提示不会重复拼接同一段模型端点错误', () => {
    const { runtime } = loadModelRuntimeHarness();
    const repeated = '模型端点暂时熔断，约 60 秒后可重试。模型端点暂时熔断，约 60 秒后可重试。';
    assert.equal(runtime.buildCircuitOpenMessage(60, repeated), '模型端点暂时熔断，约 60 秒后可重试。');
    assert.equal(runtime.buildCircuitOpenMessage(59, 'Request failed with status code 502'), '模型端点暂时熔断，约 59 秒后可重试。 上次错误：Request failed with status code 502');
    assert.equal(runtime.normalizeCircuitErrorDetail('AI_ENDPOINT_CIRCUIT_OPEN'), '');
    assert.equal(runtime.buildCircuitOpenMessage(60, '上次错误：上次错误：上次错误：canceled'), '模型端点暂时熔断，约 60 秒后可重试。 上次错误：canceled');
    assert.equal(runtime.buildCircuitOpenMessage(59, '模型端点暂时熔断，约 60 秒后可重试。 上次错误：上次错误：连接失败'), '模型端点暂时熔断，约 59 秒后可重试。 上次错误：连接失败');
});

test('取消、短时限和本地排队拒绝不累计为端点失败', async () => {
    const { runtime } = loadModelRuntimeHarness();
    const model = { id: 1, url: 'https://cancel.example/v1', name: '取消测试' };
    runtime.getModelEndpointRuntimeStatus([model]);
    for (const error of [
        Object.assign(new Error('canceled'), { code: 'ERR_CANCELED', name: 'CanceledError' }),
        Object.assign(new Error('操作已中止'), { name: 'AbortError' }),
        new Error('canceled'), new Error('cancelled'), new Error('aborted'),
        ...['REQUEST_ABORTED', 'AI_ENDPOINT_CIRCUIT_OPEN', 'AI_QUEUE_FULL', 'AI_QUEUE_TIMEOUT', 'AI_OVERLOADED', 'INSUFFICIENT_QUOTA', 'QUOTA_EXCEEDED', 'MODEL_USAGE_RECOVERING', 'MODEL_USAGE_SNAPSHOT_BUSY', 'CRITICAL_WRITE_UNAVAILABLE',
            'CHAT_INTENT_TIMEOUT', 'CONTEXT_LENGTH_EXCEEDED', 'AGENT_BUDGET_EXCEEDED'].map(code => Object.assign(new Error('本地请求结束'), { code }))
    ]) runtime.recordModelFailure(model, error);
    const controller = new AbortController(); controller.abort(new Error('调用方限制已到期'));
    runtime.recordModelFailure(model, new Error('没有取消错误码的流中断'), { signal: controller.signal });
    const status = runtime.getModelEndpointRuntimeStatus([model])[0];
    assert.equal(status.consecutiveFailures, 0);
    assert.equal(status.errorCount, 0);
    assert.equal(status.circuitOpenMs, 0);
    assert.equal(status.lastError, '');
    const release = await runtime.acquireModelSlot(model); release();
});

test('只排除与调用方时限匹配的本地超时，连接超时、网关故障和端点超时仍计数', () => {
    const { runtime } = loadModelRuntimeHarness();
    const model = { id: 1, url: 'https://deadline.example/v1' };
    const limit = { callerTimeoutMs: 150000 };
    const local = { code: 'ECONNABORTED', message: 'timeout of 150000ms exceeded' };
    for (let i = 0; i < 3; i++) runtime.recordModelFailure(model, local, limit);
    assert.equal(runtime.getModelEndpointRuntimeStatus([model])[0].errorCount, 0);
    runtime.recordModelFailure(model, { ...local, syscall: 'connect', code: 'ETIMEDOUT' }, limit);
    runtime.recordModelFailure(model, { ...local, response: { status: 504 } }, limit);
    runtime.recordModelFailure(model, { ...local, message: 'timeout of 600000ms exceeded' }, limit);
    const [status] = runtime.getModelEndpointRuntimeStatus([model]);
    assert.equal(status.errorCount, 3);
    assert.equal(status.circuitOpenMs, 60000);
});

test('真实故障仍触发熔断，熔断拒绝不会续期或覆盖根因，成功后恢复', async () => {
    const { runtime, advanceTime } = loadModelRuntimeHarness();
    const model = { id: 1, name: '故障测试', url: 'https://failure.example/v1' };
    runtime.recordModelFailure(model, Object.assign(new Error('连接超时'), { code: 'ETIMEDOUT' }));
    runtime.recordModelFailure(model, Object.assign(new Error('请求超时'), { code: 'ECONNABORTED' }));
    runtime.recordModelFailure(model, { response: { status: 502, data: { error: { message: '网关不可用' } } } });
    const first = runtime.getModelEndpointRuntimeStatus([model])[0];
    assert.equal(first.consecutiveFailures, 3);
    assert.equal(first.circuitOpenMs, 60000);
    advanceTime(10000);
    for (let index = 0; index < 8; index++) {
        await assert.rejects(() => runtime.acquireModelSlot(model), error => {
            assert.equal(error.code, 'AI_ENDPOINT_CIRCUIT_OPEN');
            assert.equal((error.message.match(/上次错误/g) || []).length, 1);
            runtime.recordModelFailure(model, error);
            return true;
        });
    }
    const after = runtime.getModelEndpointRuntimeStatus([model])[0];
    assert.equal(after.consecutiveFailures, 3);
    assert.equal(after.errorCount, 3);
    assert.equal(after.circuitOpenMs, 50000);
    assert.equal(after.lastError, '网关不可用');
    runtime.recordModelFailure(model, new Error('另一在途请求失败'));
    assert.equal(runtime.getModelEndpointRuntimeStatus([model])[0].circuitOpenMs, 50000);
    advanceTime(50001);
    const release = await runtime.acquireModelSlot(model); release();
    runtime.recordModelSuccess(model, 120);
    const recovered = runtime.getModelEndpointRuntimeStatus([model])[0];
    assert.equal(recovered.circuitOpenMs, 0);
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(recovered.lastError, '');
});

test('上游真实断流即使消息为 aborted，仍计为模型故障', () => {
    const { runtime } = loadModelRuntimeHarness();
    const model = { id: 1, name: '上游断流', url: 'https://reset.example/v1' };
    runtime.recordModelFailure(model, Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
    const status = runtime.getModelEndpointRuntimeStatus([model])[0];
    assert.equal(status.errorCount, 1);
    assert.equal(status.lastError, 'aborted');
});

test('共享端点默认并发为 2 时，单模型单独配置为 1 严格生效且不压低同端点默认模型', async () => {
    const sharedDefaultModel = {
        id: 1,
        name: 'Model Default',
        url: 'https://shared.example/v1',
        monitor_url: '',
        max_concurrent: 0,
        supports_vision: 0,
        status: 'active'
    };
    const singleModel = {
        id: 2,
        name: 'Model Single',
        url: 'https://shared.example/v1',
        monitor_url: '',
        max_concurrent: 1,
        supports_vision: 0,
        status: 'active'
    };
    const activeModels = [sharedDefaultModel, singleModel];
    const { runtime } = loadModelRuntimeHarness({
        defaultConcurrency: 2,
        queueSize: 4,
        queueTimeoutMs: 60000,
        models: activeModels,
        useRealSemaphore: true
    });

    await runtime.refreshAllEndpointMonitors();

    // 1. 单模型设为 1 时，同一模型的第 2 个请求必须等待第 1 个释放
    const releaseSingle1 = await runtime.acquireModelSlot(singleModel);
    let single2Acquired = false;
    const single2Promise = runtime.acquireModelSlot(singleModel).then(release => {
        single2Acquired = true;
        return release;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(single2Acquired, false, '单独配置并发为 1 的模型不能同时放行第 2 个请求');

    // 同时，同端点沿用默认并发 2 的另一模型仍可占用剩余 1 个共享端点槽位
    const releaseDefault1 = await runtime.acquireModelSlot(sharedDefaultModel);
    const statusDuringBusy = runtime.getModelEndpointRuntimeStatus()[0];
    assert.equal(statusDuringBusy.concurrency.active, 2);
    assert.equal(statusDuringBusy.concurrency.max, 2);
    const singleStatus = statusDuringBusy.models.find(item => item.id === 2);
    assert.equal(singleStatus.concurrency.active, 1);
    assert.equal(singleStatus.concurrency.queued, 1);
    assert.equal(singleStatus.concurrency.max, 1);

    // 释放 single1 后，single2 立即接替执行
    releaseSingle1();
    const releaseSingle2 = await single2Promise;
    assert.equal(single2Acquired, true);

    releaseSingle2();
    releaseDefault1();

    // 2. 同端点默认模型本身仍支持并发 2
    const releaseA1 = await runtime.acquireModelSlot(sharedDefaultModel);
    const releaseA2 = await runtime.acquireModelSlot(sharedDefaultModel);

    // 3. 共享端点已满载时，单模型拿到自身槽位但在端点层排队被取消时，必须释放自身模型槽位不泄漏
    const cancelController = new AbortController();
    const cancelledSinglePromise = runtime.acquireModelSlot(singleModel, { signal: cancelController.signal });
    await new Promise(resolve => setImmediate(resolve));
    cancelController.abort();
    await assert.rejects(cancelledSinglePromise, err => err.code === 'REQUEST_ABORTED');

    const statusAfterCancel = runtime.getModelEndpointRuntimeStatus()[0];
    assert.equal(statusAfterCancel.models.find(item => item.id === 2).concurrency.active, 0, '端点层排队取消后必须释放已占用的模型级槽位');

    releaseA1();
    releaseA2();

    // 4. 将单模型配置改回 0 后，正在模型级排队的请求应立即被放行，且不再保留单模型限流
    const releaseHold = await runtime.acquireModelSlot(singleModel);
    let waitingReleased = false;
    const waitingPromise = runtime.acquireModelSlot(singleModel).then(release => {
        waitingReleased = true;
        return release;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(waitingReleased, false);

    singleModel.max_concurrent = 0;
    runtime.syncConfiguredRuntimes(activeModels);
    const releaseWaiting = await waitingPromise;
    assert.equal(waitingReleased, true);
    releaseHold();
    releaseWaiting();

    const statusAfterReset = runtime.getModelEndpointRuntimeStatus()[0];
    assert.equal(statusAfterReset.models.find(item => item.id === 2).concurrency, undefined);
});

test('端点熔断时同步清空该端点下模型级队列中的等待请求', async () => {
    const singleModel = {
        id: 2,
        name: 'Model Circuit',
        url: 'https://circuit-model.example/v1',
        monitor_url: '',
        max_concurrent: 1,
        supports_vision: 0,
        status: 'active'
    };
    const { runtime } = loadModelRuntimeHarness({
        defaultConcurrency: 2,
        queueSize: 4,
        queueTimeoutMs: 60000,
        models: [singleModel],
        useRealSemaphore: true
    });

    await runtime.refreshAllEndpointMonitors();
    const release1 = await runtime.acquireModelSlot(singleModel);
    const queuedPromise = runtime.acquireModelSlot(singleModel);
    await new Promise(resolve => setImmediate(resolve));

    runtime.recordModelFailure(singleModel, { code: 'ETIMEDOUT', message: 'timeout 1' });
    runtime.recordModelFailure(singleModel, { code: 'ETIMEDOUT', message: 'timeout 2' });
    runtime.recordModelFailure(singleModel, { code: 'ETIMEDOUT', message: 'timeout 3' });

    await assert.rejects(queuedPromise, err => err.code === 'AI_ENDPOINT_CIRCUIT_OPEN');
    release1();
});
