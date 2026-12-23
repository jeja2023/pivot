'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const scene = require('../../client/common/sandbox-model-scene');

if (!isMainThread && workerData?.job === 'modeling-solids') {
    import('../../client/common/vendor/sandbox/model-codecs/solids.mjs').then(({ default: generate }) => {
        parentPort.postMessage(generate(workerData.items, null, false));
    }).catch(() => parentPort.postMessage(null));
}

let active = 0;
async function verifySolids(value, signal, resources = new Map()) {
    const stats = scene.inspect(value, resources);
    if (!stats.tools) return stats;
    if (active >= 4) throw Object.assign(new Error('布尔校验繁忙，请稍后重试。'), { status: 429, expose: true });
    signal?.throwIfAborted();
    const items = value.nodes.filter(item => item.cutters);
    const worker = new Worker(__filename, { workerData: { job: 'modeling-solids', items },
        resourceLimits: { maxOldGenerationSizeMb: 128 } });
    active++;
    try {
        const rows = await new Promise(resolve => {
            const finish = data => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', cancel);
                resolve(data);
            };
            const cancel = () => finish(null);
            const timer = setTimeout(cancel, 8000);
            signal?.addEventListener('abort', cancel, { once: true });
            worker.once('message', finish);
            worker.once('error', cancel);
            worker.once('exit', cancel);
        });
        signal?.throwIfAborted();
        scene.check(rows && rows.length === items.length, '布尔结果为空、超时或超出预算，请调整工具后重试。');
        return scene.inspect(value, new Map([...resources, ...rows.map(row => [row.id, row])]));
    } finally {
        await worker.terminate();
        active--;
    }
}

module.exports = { verifySolids };
