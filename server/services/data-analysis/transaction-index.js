'use strict';

const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { invalid } = require('./transaction-config');
const { ConcurrencySemaphore } = require('../concurrency');
const entries = new Map();
const maxIndexes = 2;
const idleMs = 60_000;
const workers = new ConcurrencySemaphore({ maxConcurrent: maxIndexes, maxQueueSize: maxIndexes, queueTimeoutMs: 5000 });

function evictTransactionIndex(id, userId) {
    const entry = entries.get(id);
    if (!entry || (userId != null && entry.userId !== String(userId))) return Promise.resolve();
    entries.delete(id);
    clearTimeout(entry.expiration);
    return entry.dispose?.() || Promise.resolve();
}

function open(rows, config, onFailure) {
    const worker = new Worker(path.join(__dirname, 'transaction-worker.js'), {
        workerData: { rows, config, indexed: true },
        resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 }
    });
    let last = 0;
    let failed = false;
    let ready;
    let rejectReady;
    const pending = new Map();
    const readyPromise = new Promise((resolve, reject) => { ready = resolve; rejectReady = reject; });
    const fail = () => {
        if (failed) return;
        failed = true;
        const error = Object.assign(invalid('账户索引已释放或资源不足，请重新查询。'), { status: 503 });
        rejectReady(error);
        for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
        pending.clear();
        onFailure();
        void worker.terminate();
    };
    const startup = setTimeout(fail, 55_000).unref();
    worker.on('message', ({ id, result, error, ready: initialized }) => {
        if (initialized) { clearTimeout(startup); ready(); worker.unref(); return; }
        if (!id) { fail(); return; }
        const request = pending.get(id);
        if (!request) return;
        pending.delete(id);
        clearTimeout(request.timer);
        if (!pending.size) worker.unref();
        if (error) request.reject(invalid(error));
        else request.resolve(result);
    });
    const stopped = new Promise(resolve => worker.once('exit', () => { workers.release(); resolve(); }));
    worker.on('exit', fail);
    worker.on('error', fail);
    const request = async (kind, query) => {
        await readyPromise;
        if (failed || pending.size >= 8) throw Object.assign(invalid('账户索引正在处理其他查询，请稍后再试。'), { status: 503 });
        return new Promise((resolve, reject) => {
            const id = ++last;
            worker.ref();
            pending.set(id, { resolve, reject, timer: setTimeout(fail, 30_000).unref() });
            worker.postMessage({ id, kind, query });
        });
    };
    return { ready: readyPromise, request, dispose: () => { clearTimeout(startup); fail(); return stopped; } };
}

async function queryTransactionIndex(job, load, kind, query) {
    let entry = entries.get(job.id);
    if (!entry) {
        if (entries.size >= maxIndexes) {
            const idle = [...entries].find(([, value]) => value.inUse === 0);
            if (!idle) throw Object.assign(invalid('账户索引正在建立，请稍后再试。'), { status: 503 });
            void evictTransactionIndex(idle[0]);
        }
        entry = { inUse: 0, userId: String(job.user_id) };
        entries.set(job.id, entry);
        const current = entry;
        entry.worker = Promise.resolve().then(() => load(async (rows, config) => {
            try { await workers.acquire(); }
            catch (_) { throw invalid('账户索引正在释放，请稍后再试。', 503); }
            let worker;
            try {
                if (entries.get(job.id) !== current) throw invalid('账户索引已失效，请重新查询。');
                worker = open(rows, config, () => { if (entries.get(job.id) === current) void evictTransactionIndex(job.id); });
            } catch (error) {
                workers.release();
                throw error;
            }
            current.dispose = worker.dispose;
            await worker.ready;
            return worker;
        })).catch(error => {
            if (entries.get(job.id) === current) void evictTransactionIndex(job.id);
            throw error;
        });
    }
    clearTimeout(entry.expiration);
    entry.inUse++;
    try { return await (await entry.worker).request(kind, query); }
    finally {
        entry.inUse--;
        if (!entry.inUse && entries.get(job.id) === entry) {
            const remaining = new Date(job.expires_at).getTime() - Date.now();
            entry.expiration = setTimeout(() => { void evictTransactionIndex(job.id); }, Math.max(0, Math.min(idleMs, remaining))).unref();
        }
    }
}

function clear() {
    return Promise.all([...entries.keys()].map(id => evictTransactionIndex(id)));
}

module.exports = { read: queryTransactionIndex, remove: evictTransactionIndex, clear };
