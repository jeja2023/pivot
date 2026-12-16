'use strict';

const { getPgPoolSnapshot } = require('./runtime-diagnostics');
const { calculateAgentRetryDelayMs } = require('./agent-runtime/retry-policy');

function connectionFailure(error, poolSnapshot = getPgPoolSnapshot) {
    let pgPhase;
    if (error?.code === 'PG_POOL_ACQUIRE_TIMEOUT' || error?.message === 'timeout exceeded when trying to connect') {
        pgPhase = 'acquire';
    } else if (error?.message === 'Connection terminated due to connection timeout') {
        pgPhase = 'connect';
    } else if (['53300', '57P03', '57P01', '08001', '08006'].includes(error?.code)) {
        pgPhase = 'unavailable';
    } else return null;
    const { max, total, idle, busy, waiting } = poolSnapshot();
    return { pgPhase, pgPool: { max, total, idle, busy, waiting } };
}

function poolBusy(poolSnapshot = getPgPoolSnapshot) {
    const pool = poolSnapshot();
    return pool.saturated || (pool.max > 0 && pool.total >= pool.max && pool.idle === 0);
}

// 只用于可延后、可从持久队列恢复的轮询。续租、提交和用户请求不经过此处。
function createDatabasePoll(run, onError, poolSnapshot = getPgPoolSnapshot) {
    let active = null, failures = 0, nextAt = 0;
    function ready() {
        return Date.now() >= nextAt && !poolBusy(poolSnapshot);
    }
    function tick({ startup = false } = {}) {
        if (active || !ready()) return active;
        // 一次执行只绑定一次错误处理，后续定时器复用同一结果。
        active = Promise.resolve().then(run).then(result => {
            failures = 0;
            nextAt = 0;
            return result;
        }, error => {
            const info = connectionFailure(error, poolSnapshot);
            if (!info && startup) throw error;
            if (info) {
                info.retryAfterMs = calculateAgentRetryDelayMs(++failures);
                nextAt = Date.now() + info.retryAfterMs;
            }
            onError(error, info || {});
            return null;
        }).finally(() => { active = null; });
        return active;
    }
    return { tick, ready, pending: () => active };
}

module.exports = { connectionFailure, createDatabasePoll, poolBusy };
