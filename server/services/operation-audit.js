'use strict';

const { randomUUID } = require('node:crypto');
const { getClientIp } = require('../http');
const { redactAuditDetails } = require('../security');
const { normalizeAuditAction } = require('../audit-actions');
const { earlyAuditRoute } = require('../audit-routes');
const { enqueueAuditLog } = require('./db-write-queue');
const { trackCriticalWrite } = require('./critical-write-response');
const { getRequestContext } = require('./request-context');
const { describeEvent } = require('./audit-catalog');
const { isAdmin } = require('../permissions');

const modules = [
    ['audit', /\/(?:logs|compliance|api-call-logs|observability)(?:\/|$)/],
    ['account', /\/(?:auth|users|keys|api-keys)(?:\/|$)/],
    ['knowledge', /\/(?:rag|knowledge|wiki)(?:\/|$)/],
    ['delivery', /\/(?:deliveries|local-devices|renditions)(?:\/|$)/],
    ['agent', /\/(?:agents|workflows|workflow-templates)(?:\/|$)/],
    ['chat', /\/(?:sessions|messages|chat|chat-shares|prompts)(?:\/|$)/],
    ['analysis', /\/(?:data-analysis|data-modeling)(?:\/|$)/],
    ['tool', /\/(?:mcp|tools|tool-library)(?:\/|$)|^\/api\/capabilities\/packages(?:\/|$)/],
    ['speech', /\/(?:transcription|speech)(?:\/|$)/],
    ['document', /\/(?:apps|attachments|uploads|upload)(?:\/|$)/],
    ['model', /\/(?:v1|models|stats)(?:\/|$)/],
    ['settings', /\/(?:admin|settings|announcements|memories)(?:\/|$)/]
];
const highFrequency = /\/(?:heartbeat|draft|presence|poll|progress|typing|refresh|renew|stream-tickets|claim|challenge|seen|read|dismiss|pin|shortcuts|next)$|\/apps\/official-writing\/documents\/:clientId$|^\/api\/agents\/local-devices\/:deviceId\/attest$/;
const significantRead = /\/(?:export|download|print|api-call-logs|logs|trace)(?:\/|$)|\/admin\/users\/:id\/(?:sessions|messages|attachments)|\/uploads\//;
const passiveEventStream = /^\/api\/(?:events(?:\/channels)?|streaming\/[^/]+\/stream|agent\/runs\/[^/]+\/stream)$/;
const methods = { POST: '提交', DELETE: '删除', PATCH: '调整', PUT: '更新', GET: '读取' };
const devicePollRoutes = new Set(['/api/agents/deliveries/claim', '/api/mcp/local-device/connector/heartbeat',
    '/api/mcp/local-device/connector/tasks/claim']);
const DISCONNECT_AUDIT_WAIT_MS = 5000;

function identifier(value) {
    return typeof value === 'string' || typeof value === 'number'
        ? (/^[\w.:-]{1,160}$/.test(String(value)) ? String(value) : undefined) : undefined;
}

function describeOperationRoute(req) {
    const pattern = typeof req.route?.path === 'string' ? req.route.path : '';
    // 只用注册的路由模板，跳过实际路径、查询参数和请求体。
    const prefix = /^\/(?:api\/(?:apps\/(?:ocr|pdf-tools|transcription|regulations(?:\/reviews)?|document-processing|data-analysis|mindmaps|presentations|official-writing)|stats|rag|artifacts|orchestration|evaluation|tools|planning|streaming|workflow-templates|workflow-instances|mcp\/helper)|api|v1)(?=\/|$)/.exec(req.baseUrl || '')?.[0] || '/api';
    const early = !pattern && ['CSRF_INVALID', 'AUTH_ORIGIN_DENIED'].includes(req.operationAudit?.reason)
        ? earlyAuditRoute(req) : null;
    const route = early || (/^\/(?:api|v1|uploads)\//.test(pattern) ? pattern : prefix + pattern);
    const moduleName = modules.find(([, match]) => match.test(route))?.[0] || 'other';
    const params = req.params || {};
    const target = route.match(/\/([\w-]+)\/:([\w]+)(?:\/|$)/);
    const objectId = target && !/token|secret|key|path|name/i.test(target[2]) ? identifier(params[target[2]]) : undefined;
    return { route, module: moduleName, objectType: target?.[1] || moduleName, objectId, ...describeEvent(route, req.method),
        runId: identifier(params.runId || (target?.[1] === 'runs' ? objectId : undefined)) };
}

function resultFor(status, cancelled) {
    if (cancelled) return 'interrupted';
    if ([401, 403, 429].includes(status)) return 'denied';
    if (status >= 400) return 'failed';
    if (status === 202) return 'accepted';
    return 'success';
}

function buildAuditRecord(req, action, details, options = {}) {
    const route = describeOperationRoute(req);
    const context = req.operationAudit;
    const userId = req.user?.id || context?.verifiedDeviceUserId || getRequestContext().userId || null;
    const actorType = context?.verifiedDeviceUserId ? 'device' : userId ? 'user' : 'anonymous';
    const runId = identifier(options.runId) || route.runId || context?.runId;
    const requestId = identifier(req.id);
    const visitId = req.headers?.['x-pivot-settings-visit'];
    const source = req.isApiKey ? 'api' : req.headers?.['user-agent']?.includes('Electron/') ? 'desktop' : 'web';
    return {
        userId, action: normalizeAuditAction(action),
        details: redactAuditDetails(details).replace(/\u0000/g, '').slice(0, 2048),
        ipAddress: getClientIp(req), timestamp: new Date().toISOString(),
        auditMeta: {
            code: options.code || req.method + ' ' + route.route,
            feature: options.feature || route.feature,
            visitId: isAdmin(req.user) && typeof visitId === 'string' && /^[a-f0-9]{32}$/.test(visitId) ? visitId : undefined,
            changes: options.changes?.length ? options.changes : undefined,
            module: options.module || route.module, source, actorType: options.actorType || actorType,
            unit: String(req.user?.unit || '').slice(0, 96) || undefined,
            objectType: options.objectType || route.objectType,
            objectId: identifier(options.objectId) || route.objectId || context?.objectId,
            runId, requestId, operationId: identifier(options.operationId) || runId || context?.operationId || randomUUID(),
            result: options.result || 'unknown', reason: identifier(options.reason),
            durationMs: context ? Math.max(0, Date.now() - context.start) : undefined
        }
    };
}

function trackAuditWrite(req, record) {
    return trackCriticalWrite(req, enqueueAuditLog(record));
}

function logAction(req, action, details, options = {}) {
    const context = req.operationAudit;
    const record = buildAuditRecord(req, action, details, options);
    if (context) context.explicit = true;
    if (!context || context.closed || options.immediate) return trackAuditWrite(req, record);
    context.records.push(record);
}

// 已有业务事务的关键变更直接在同一事务内落库。失败响应仍单独记载。
logAction.inTransaction = async function (trx, req, action, details, options = {}) {
    const record = buildAuditRecord(req, action, details, { ...options, result: 'success' });
    await require('../repositories/audit-records').insertAudit(trx, record);
    if (req.operationAudit) req.operationAudit.committedAction = true;
};

function isExpectedSseDisconnect(req, res, aborted, status, route, context) {
    if (!aborted || context?.failed || req.method !== 'GET' || status >= 400) return false;
    const contentType = String(res.getHeader?.('content-type') || '').toLowerCase();
    return contentType.includes('text/event-stream') || passiveEventStream.test(route.route);
}

function finish(req, res, aborted) {
    const context = req.operationAudit;
    if (context.closed) return;
    context.closed = true;
    if (context.disconnectTimer) {
        clearTimeout(context.disconnectTimer);
        context.disconnectTimer = null;
    }
    const status = res.statusCode;
    const route = describeOperationRoute(req);
    // 仅服务端已确认无任务、无授权变化的成功轮询可以省略。未决、真实领取、拒绝与失败仍需审计。
    const idleDevicePoll = req.method === 'POST' && devicePollRoutes.has(route.route) && context.idlePoll
        && !context.grantsChanged && !context.explicit && !context.committedAction && !context.failed && !context.interrupted
        && status >= 200 && status < 300;
    const effectiveAborted = aborted && !idleDevicePoll && !isExpectedSseDisconnect(req, res, aborted, status, route, context);
    let outcome = resultFor(status, effectiveAborted);
    if (context.cancelled && status < 400) outcome = 'cancelled';
    else if (context.interrupted) outcome = 'interrupted';
    else if (context.failed && status < 400 && !effectiveAborted) outcome = 'failed';
    const needsOutcome = ['failed', 'denied', 'interrupted', 'cancelled'].includes(outcome);
    const method = methods[req.method];
    const download = Boolean(res.getHeader('content-disposition'));
    const auditedRead = significantRead.test(route.route) || route.auditRead ||
        (route.detailRead && req.headers?.['x-pivot-app-view'] === 'detail');
    const benignGetAbort = req.method === 'GET' && outcome === 'interrupted' && !context.failed && !context.interrupted
        && status < 400 && !download && !auditedRead;
    // 助手通道也承担授权、任务与撤销。仅服务端确认的空轮询及浏览器保活免写成功兜底记录。
    const idlePoll = outcome === 'success' && req.method === 'POST' && (
        route.route === '/api/mcp/helper/touch' || (route.route === '/api/mcp/helper/channel' && context.idlePoll));
    const fallback = !benignGetAbort && method && (req.route || req.user || [401, 403, 429].includes(status)) && (needsOutcome || download ||
        (req.method === 'GET' ? auditedRead : context.grantsChanged || route.auditWrite || (!idlePoll && !highFrequency.test(route.route))));
    if (!context.records.length && fallback && (!context.committedAction || needsOutcome) && (!context.explicit || needsOutcome)) {
        const label = route.action || (download ? '下载文件' : method + '业务请求');
        context.records.push(context.grantsChanged
            ? buildAuditRecord(req, '变更本机工具授权', route.route, { code: 'device.grants.changed' })
            : buildAuditRecord(req, label, route.route));
    }
    for (const record of context.records) {
        const meta = record.auditMeta;
        meta.durationMs = Math.max(0, Date.now() - context.start);
        meta.httpStatus = effectiveAborted || ((context.interrupted || context.cancelled) && (context.detached || res.destroyed)) ? 499 : status;
        meta.objectId ||= context.objectId;
        meta.runId ||= context.runId;
        if (meta.operationId === context.operationId) meta.operationId = meta.runId || context.jobId || context.operationId;
        if (needsOutcome || meta.result === 'unknown') {
            meta.result = context.queued && outcome === 'success' && req.method === 'POST' ? 'accepted' : outcome;
        }
        if (needsOutcome) meta.reason ||= identifier(context.reason) || (effectiveAborted ? 'CLIENT_CLOSED' : context.interrupted ? 'USER_STOPPED' : status < 400 ? 'OPERATION_FAILED' : 'HTTP_' + status);
        if (download) meta.phase = 'generated';
        trackAuditWrite(req, record);
    }
    context.records.length = 0;
}

function auditRequests(req, res, next) {
    const path = (req.originalUrl || '').split('?')[0];
    if (!/^\/(?:api|v1|uploads)\//.test(path)) return next();
    const context = req.operationAudit = {
        records: [],
        start: Date.now(),
        operationId: randomUUID(),
        settle(options = {}) {
            if (options.reason) context.reason = identifier(options.reason) || context.reason;
            if (options.interrupted) context.interrupted = true;
            if (options.failed) context.failed = true;
            finish(req, res, Boolean(options.aborted));
        }
    };
    Object.assign(getRequestContext(), { operationId: context.operationId });
    const json = res.json;
    res.json = function (body) {
        if (body && typeof body === 'object') {
            // 兜底中断已记账后才确认的授权和领取，仍按同一请求编号保留业务事实。
            if (context.closed && context.disconnected && !context.explicit && body.success === true) {
                const { route } = describeOperationRoute(req);
                if (route === '/api/mcp/local-device/connector/heartbeat' && context.grantsChanged) {
                    logAction(req, '变更本机工具授权', '授权已变更，未确认响应送达', { code: 'device.grants.changed', result: 'success' });
                } else if (route === '/api/mcp/local-device/connector/tasks/claim' && body.status === 'claimed' && body.task?.id) {
                    logAction(req, '领取本机连接器任务', '服务端已分配任务，未确认响应送达', {
                        objectType: 'connector_task', objectId: body.task.id, result: 'pending'
                    });
                }
            }
            context.reason = identifier(body.code) || context.reason;
            context.runId = identifier(body.run?.id ?? body.runId ?? body.intent?.run_id ?? body.job?.run_id);
            context.jobId = identifier(body.job?.id ?? body.jobId ?? body.intent?.id);
            context.queued = Boolean((body.job?.id || body.jobId) &&
                [undefined, 'queued', 'pending', 'processing', 'running'].includes(body.job?.status ?? body.status));
            context.objectId = identifier(body.id ?? body.attachmentId ?? body.artifact?.id ?? body.intent?.id ?? context.jobId ?? context.runId);
            if (body.success === false && res.statusCode < 400) context.failed = true;
        }
        return json.call(this, body);
    };
    const end = res.end;
    res.end = function (...args) {
        finish(req, res, context.disconnected && res.statusCode < 400 && !context.failed);
        return end.apply(this, args);
    };
    require('./http-response-lifecycle').onResponseSettled(res, complete => {
        if (!context.closed) {
            if (!complete && typeof context.deferOnDisconnect === 'function' && context.deferOnDisconnect()) {
                context.detached = true;
                return;
            }
            // 连接先断时，短暂等待登录或设备轮询给出业务结果，避免先记中断又补写未知结果。
            if (!complete && req.method === 'POST' && res.statusCode < 400 && !context.failed && !context.interrupted) {
                const { route } = describeOperationRoute(req);
                if (route === '/api/auth/login' || devicePollRoutes.has(route)) {
                    context.disconnected = true;
                    context.disconnectTimer = setTimeout(() => finish(req, res, true), DISCONNECT_AUDIT_WAIT_MS);
                    context.disconnectTimer.unref?.();
                    return;
                }
            }
            finish(req, res, !complete);
        } else if (!complete && res.getHeader('content-disposition')) {
            logAction(req, '文件传输中断', '未确认完整发送', { result: 'interrupted' });
        }
    });
    next();
}

module.exports = { auditRequests, logAction };
