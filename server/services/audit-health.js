'use strict';

const { readTypedEnv } = require('../config/env-registry');
const { getLogFileStatus, logger } = require('../logger');

const alerts = new Map();
const drops = new Map();
const lastDrop = new Map();
let disk = null;

function auditHealthSnapshot() {
    const { getAuditLogRetentionDays, getApiCallLogRetentionDays, getMaintenanceStatus } = require('./maintenance');
    const queues = require('./db-write-queue').getQueueDiagnostics();
    const file = getLogFileStatus();
    const thresholdMs = readTypedEnv('AUDIT_QUEUE_WARN_SECONDS') * 1000;
    const maintenance = getMaintenanceStatus();
    const summary = Object.entries(queues).map(([name, status]) => ({
        name, pending: status.pending, oldestMs: status.oldestMs, dropped: status.dropped, durable: status.durable,
        lastSuccessAt: status.lastSuccessAt, lastFailureAt: status.lastError?.at || status.lastPersistenceFailureAt,
        recoveryPending: status.recoveryPending, persistenceFailed: status.persistenceFailed,
        unhealthy: Boolean(status.lastError || status.persistenceFailed || status.recoveryPending || status.oldestMs >= thresholdMs)
    }));
    return {
        queues: summary, file, disk, thresholdMs, paused: readTypedEnv('AUDIT_LOG_CLEANUP_PAUSED'),
        auditDays: getAuditLogRetentionDays(), apiDays: getApiCallLogRetentionDays(),
        mcpDays: readTypedEnv('MCP_LOG_RETENTION_DAYS'),
        cleanupFailed: Boolean(maintenance.auditCleanup.lastError || maintenance.apiCallLogCleanup.lastError),
        lastCleanup: maintenance.auditCleanup.lastSuccessAt,
        recentDrops: [...lastDrop.values()].some(at => Date.now() - at < 300000)
    };
}

async function reportAuditAlert(key, message, details, critical = false) {
    const now = Date.now();
    if (now - (alerts.get(key) || 0) < 300000) return;
    alerts.set(key, now);
    try {
        const event = await require('./observability').recordObservabilityEvent({
            type: 'system', source: 'audit.' + key, severity: critical ? 'critical' : 'warning', message, details
        });
        if (!event) logger.warn({ key }, '日志告警暂未写入监控，请检查本机运行日志');
    } catch (_) {
        logger.warn({ key }, '日志告警暂不可用，请检查本机运行日志');
    }
}

async function check() {
    const probe = await require('../logger').checkLogDisk();
    disk = { status: probe.status, freeBytes: probe.freeBytes, usedRatio: probe.usedRatio };
    if (disk.status !== 'ok') await reportAuditAlert('disk', '运行日志磁盘空间不足，请检查归档与可用容量', disk, disk.status === 'error');
    const health = auditHealthSnapshot();
    for (const queue of health.queues) {
        if (queue.unhealthy) await reportAuditAlert('queue-' + queue.name, '日志队列积压、恢复中或写入失败', queue, queue.durable);
    }
    for (const item of [...health.queues, { name: 'file', dropped: health.file.dropped }]) {
        const increase = item.dropped - (drops.get(item.name) || 0);
        drops.set(item.name, item.dropped);
        if (increase > 0) {
            lastDrop.set(item.name, Date.now());
            await reportAuditAlert('drop-' + item.name, '诊断日志发生丢弃，请检查写入负载', { count: increase, queue: item.name });
        }
    }
    if (!health.file.ready || health.file.lastError) await reportAuditAlert('file', '日志文件写入或轮转失败', { ready: health.file.ready }, true);
    if (health.cleanupFailed) await reportAuditAlert('cleanup', '日志保留清理失败', {});
}

module.exports = { snapshot: auditHealthSnapshot, check, reportAuditAlert };
