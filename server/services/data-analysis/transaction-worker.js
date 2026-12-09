'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { config, indexed } = workerData;
try {
    if (indexed) {
        const explorer = require('./transaction-flows').createExplorer(workerData.rows, config);
        workerData.rows = null;
        parentPort.on('message', ({ id, kind, query }) => {
            try { parentPort.postMessage({ id, result: explorer[kind](query) }); }
            catch (error) { parentPort.postMessage({ id, error: error.expose ? error.message : '账户索引读取失败。' }); }
        });
        parentPort.postMessage({ ready: true });
    } else {
        const result = require('./transaction-engine').analyze(workerData.rows, config);
        parentPort.postMessage({ result });
    }
}
catch (error) { parentPort.postMessage({ error: error.expose ? error.message : '交易规则计算失败，请检查数据。', status: error.expose ? error.status : 500 }); }
