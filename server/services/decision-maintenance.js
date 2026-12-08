'use strict';

const { execute } = require('../db/client');
const { readTypedEnv } = require('../config/env-registry');
const { logger } = require('../logger');

function getDecisionMaintenanceConfig(env = process.env) {
    return {
        enabled: readTypedEnv('PIVOT_DECISION_MAINTENANCE_ENABLED', env),
        intervalMs: readTypedEnv('PIVOT_DECISION_MAINTENANCE_INTERVAL_MS', env),
        retentionDays: readTypedEnv('PIVOT_DECISION_RECORD_RETENTION_DAYS', env)
    };
}
const CLEANUP_EXPIRED_DECISIONS_SQL = "DELETE FROM decision_records WHERE created_at < CURRENT_TIMESTAMP - (?::integer * INTERVAL '1 day')";

async function cleanupExpiredDecisionRecords({ retentionDays } = {}, deps = {}) {
    const safeRetentionDays = Math.max(1, Math.min(Number.parseInt(retentionDays, 10) || 180, 3650));
    const deleted = await (deps.execute || execute)(CLEANUP_EXPIRED_DECISIONS_SQL, [safeRetentionDays]);
    // decision_outcomes 通过外键 ON DELETE CASCADE 清除；模型制品与冻结评测审计永不在此任务中删除。
    return { retentionDays: safeRetentionDays, deletedRecords: Math.max(0, Number(deleted) || 0) };
}


function startDecisionRetentionRunner(options = {}) {
    const config = { ...getDecisionMaintenanceConfig(options.env), ...options };
    if (config.enabled !== true) return null;
    const log = options.logger || logger;
    const runner = require('./periodic-runner').createPeriodicRunner({
        intervalMs: Math.max(60000, Number(config.intervalMs) || 6 * 60 * 60 * 1000), initialDelayMs: 15000, async run() {
        try {
            const cleanup = await (options.cleanupExpiredDecisionRecords || cleanupExpiredDecisionRecords)({
                retentionDays: config.retentionDays
            }, options);
            if (cleanup.deletedRecords > 0) log.info({ cleanup }, '已清理超过保留期的决策记录');
        } catch (error) {
            log.warn({ err: error.message }, '决策记录维护失败');
        }
    } });
    runner.start();
    return runner;
}

module.exports = {
    cleanupExpiredDecisionRecords,
    startDecisionRetentionRunner
};
