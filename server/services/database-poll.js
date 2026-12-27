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
function createDatabasePoll(run, onError, poolSnapshot = getPgPoolSnapshot, options = {}) {
    let active = null, failures = 0, nextAt = 0;
    let consecutiveIdle = 0, nextIdleAt = 0;
    const idleCfg = options && typeof options === 'object' ? options.idleBackoff : null;
    const idleEnabled = Boolean(idleCfg && typeof idleCfg === 'object');
    const idleBaseMs = idleEnabled ? Math.max(250, Number(idleCfg.baseMs) || 1000) : 0;
    const idleMaxMs = idleEnabled ? Math.max(idleBaseMs, Number(idleCfg.maxMs) || 15000) : 0;
    const idleThreshold = idleEnabled ? Math.max(1, Number.parseInt(idleCfg.idleThreshold, 10) || 2) : 0;
    const isIdle = idleEnabled && typeof idleCfg.isIdle === 'function' ? idleCfg.isIdle : result => !result;

    function ready({ ignoreIdle = false } = {}) {
        const now = Date.now();
        if (now < nextAt || poolBusy(poolSnapshot)) return false;
        if (!ignoreIdle && now < nextIdleAt) return false;
        return true;
    }
    function wake() {
        consecutiveIdle = 0;
        nextIdleAt = 0;
    }
    function tick({ startup = false, force = false } = {}) {
        if (active || !ready({ ignoreIdle: startup || force })) return active;
        // 一次执行只绑定一次错误处理，后续定时器复用同一结果。
        active = Promise.resolve().then(run).then(result => {
            failures = 0;
            nextAt = 0;
            if (idleEnabled) {
                if (isIdle(result)) {
                    consecutiveIdle = Math.min(consecutiveIdle + 1, 16);
                    if (consecutiveIdle >= idleThreshold) {
                        const exponent = Math.min(consecutiveIdle - idleThreshold, 8);
                        const delay = Math.min(idleMaxMs, idleBaseMs * (2 ** exponent));
                        nextIdleAt = Date.now() + delay;
                    } else {
                        nextIdleAt = 0;
                    }
                } else {
                    consecutiveIdle = 0;
                    nextIdleAt = 0;
                }
            }
            return result;
        }, error => {
            consecutiveIdle = 0;
            nextIdleAt = 0;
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
    return { tick, ready, wake, pending: () => active };
}

module.exports = { connectionFailure, createDatabasePoll, poolBusy };
