'use strict';

const { EventEmitter, once } = require('node:events');
const { getBeijingTimestamp } = require('../time');
const { escapeCsvCell } = require('../csv');
const { isSuperAdmin } = require('../permissions');
const { localizeAuditLogRow } = require('../audit-actions');
const { writeCsv } = require('./admin-user-records');
const { writeCompliancePackage } = require('./compliance-package');
const { auditQuery, listAuditRecords, readSnapshot, dates } = require('../repositories/audit-records');
const jobs = require('../repositories/audit-exports');
const { transaction } = require('../db/client');
const { logger } = require('../logger');

function exportOptions(user, input) {
    return { ...dates(input), includeDeleted: isSuperAdmin(user) && ['true', true].includes(input.includeDeleted) };
}

function packageOptions(filters) {
    return { filters, generatedAt: getBeijingTimestamp(), escapeCsvCell };
}

let active = null;
function processExports() {
    if (!active) active = (async () => {
        await jobs.expire();
        await jobs.processNext((trx, filters, consume) => writeCompliancePackage(trx, packageOptions(filters), consume));
    })().finally(() => { active = null; });
    return active;
}

async function requestExport(user, input) {
    const job = await jobs.enqueue(user.id, exportOptions(user, input));
    void processExports().catch(error => logger.error({ code: error.code }, '合规包生成失败，请查看任务状态'));
    return job;
}

async function auditCsv(user, filters, output) {
    const { sql, params } = auditQuery(user, filters);
    return writeCsv(output, '序号,时间,用户,显示名,IP,操作,详情,模块,来源,结果,请求编号,操作编号,任务编号,对象类型,对象编号,耗时毫秒,原因码,事件编号,操作码,执行者,部门,记录集,设置访问编号,配置变更,时间依据',
        consume => readSnapshot(sql, params, consume), (row, index) => {
            const l = localizeAuditLogRow(row), m = l.audit_meta || {};
            const username = l.username || (m.actorType === 'link' ? '受控链接' : m.actorType === 'anonymous' ? '未登录' : '系统');
            return [index,l.timestamp,username,l.nickname,l.ip_address,
                l.action,l.details,m.module,m.source,m.result || 'unknown',m.requestId,m.operationId,m.runId,m.objectType,
                m.objectId,m.durationMs,m.reason,l.id,m.code,m.actorType,m.unit || l.unit,l.dataset,
                m.visitId, m.changes ? JSON.stringify(m.changes) : '', m.timeSource || (l.timestamp ? '' : 'unknown')];
        });
}

function sink(output) {
    const flow = new EventEmitter(), stop = new AbortController();
    output.on('drain', () => flow.emit('drain'));
    output.once('close', () => stop.abort());
    return async chunk => {
        if (output.destroyed || stop.signal.aborted) throw new Error('导出请求已中断。');
        if (!output.write(chunk)) await once(flow, 'drain', { signal: AbortSignal.any([stop.signal,AbortSignal.timeout(30000)]) });
    };
}

async function sendExport(req, res, logAction, type, job) {
    const csv = type === 'csv';
    const action = csv ? '导出审计日志' : '导出合规审计包';
    const meta = { operationId: job?.id, objectId: job?.id, module: 'audit' };
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', csv ? 'text/csv; charset=utf-8' : 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename=' + (csv ? 'audit_logs.csv' : 'pivot_compliance_audit.zip'));
    try {
        let detail;
        if (csv) {
            const count = await auditCsv(req.user, req.query, res);
            detail = `完整写出 ${count} 条记录`;
        } else if (job) {
            await jobs.download(job, sink(res));
            detail = `已生成合规包，共 ${job.bytes} 字节`;
        } else {
            const filters = exportOptions(req.user, req.query);
            const manifest = await transaction(async trx => {
                await trx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
                return writeCompliancePackage(trx, packageOptions(filters), sink(res));
            });
            detail = `已生成 ${manifest.files.length} 份文件`;
        }
        logAction(req, action, detail, meta);
        res.end();
    } catch (error) {
        logAction(req, action, '导出未完成', { ...meta, result: res.destroyed ? 'interrupted' : 'failed' });
        if (res.headersSent) return res.destroy();
        res.removeHeader('Content-Disposition');
        res.removeHeader('Content-Type');
        throw error;
    }
}

async function list(user, filters) {
    const records = await listAuditRecords(user, filters);
    return { ...records, canExport: isSuperAdmin(user), asOf: getBeijingTimestamp(),
        health: isSuperAdmin(user) ? require('./audit-health').snapshot() : undefined };
}

module.exports = { list, sendExport, processExports, requestExport, getJob: jobs.getJob, deleteJob: jobs.remove };
