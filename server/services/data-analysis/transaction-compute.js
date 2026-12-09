'use strict';
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { ConcurrencySemaphore } = require('../concurrency');
const { invalid } = require('./transaction-config');
const capacity = new ConcurrencySemaphore({ maxConcurrent: 1, maxQueueSize: 2, queueTimeoutMs: 10_000 });

function calculateInWorker(rows, config) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(path.join(__dirname, 'transaction-worker.js'), { workerData: { rows, config }, resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 } });
        let settled = false;
        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            void worker.terminate().then(() => { if (error) reject(error); else resolve(result); }, reject);
        };
        const timeout = setTimeout(() => finish(Object.assign(new Error('交易规则计算超时，请缩小数据范围。'), { expose: true, status: 408 })), 60000).unref();
        worker.on('message', message => finish(message.error ? invalid(message.error, message.status) : null, message.result));
        worker.on('error', () => finish(Object.assign(new Error('交易计算工作进程不可用或资源不足，请缩小数据范围。'), { expose: true, status: 503 })));
        worker.on('exit', () => { if (!settled) finish(new Error('交易计算工作进程提前退出。')); });
    });
}
async function compute(load, config, finalize) {
    try { await capacity.acquire(); }
    catch (_) { throw invalid('资金分析计算队列繁忙，请稍后重试。', 503); }
    try {
        const { rows, dataset } = await load();
        const result = await calculateInWorker(rows, config);
        return await finalize({ dataset }, result);
    } finally { capacity.release(); }
}
module.exports = { compute };
