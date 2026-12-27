'use strict';

const { randomUUID } = require('node:crypto');
const tasks = require('../tool-tasks');
const repository = require('../../repositories/presentation-outline-jobs').delivery;
const { assertTenantContext } = require('../agent-tenant-context');
const { canonicalJson } = require('../canonical-json');
const { sha256 } = require('./presentation-evidence');
const { presentationError } = require('./presentation-schema');
const { recordPresentationOutcome } = require('./presentation-metrics');
const service = require('./presentation-service');
const { logger } = require('../../logger');

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const validId = value => typeof value === 'string' && /^[\w-]{1,96}$/u.test(value);
const validVersion = value => Number.isSafeInteger(value) && value > 0;
const failure = error => ({ code: error.expose ? error.code : 'PRESENTATION_DELIVERY_FAILED',
    message: error.expose ? error.message.slice(0, 500) : '制作或导出失败，请稍后重试。' });

function normalizeRequest(input) {
    const { formats, planId, revision, digest, templateId, templateVersion, pagination,
        draftId, baseVersion, baseDigest, allowSensitiveExport } = input;
    if (!Array.isArray(formats) || formats.length > 3 || new Set(formats).size !== formats.length
        || formats.some(format => !['pptx', 'pdf', 'html'].includes(format))) throw presentationError('交付格式无效，请重新选择。');
    if (planId !== undefined) {
        if (!validId(planId) || !/^tooltask_[\w-]{32}$/u.test(planId) || revision !== 1 || !validHash(digest)
            || !validId(templateId) || !validVersion(templateVersion) || (pagination !== undefined && !validHash(pagination))) {
            throw presentationError('请确认大纲、模板和页序后重新提交。');
        }
        return { planId, revision, digest, templateId, templateVersion, ...(pagination ? { pagination } : {}), formats };
    }
    if (!formats.length || !validId(draftId) || !validVersion(baseVersion) || !validHash(baseDigest)
        || (allowSensitiveExport !== undefined && typeof allowSensitiveExport !== 'boolean')) throw presentationError('请先保存当前版本并选择交付格式。');
    return { draftId, baseVersion, baseDigest, formats, allowSensitiveExport: allowSensitiveExport === true };
}

async function access(user, request) {
    if (request.planId) await require('./outline/outline-plans').read(user, request.planId, 1, request.digest);
    if (request.draftId) {
        const row = await service.getPresentationRow(user, request.draftId, { includeContent: true });
        service.assertPresentationOwnerOrAdmin(user, row);
        return row.title;
    }
}

async function deliver(user, request, hooks) {
    const draft = request.planId ? await require('./presentation-native-production').produce(user, request, hooks)
        : { draftId: request.draftId, baseVersion: request.baseVersion, baseDigest: request.baseDigest, status: 'complete' };
    const files = [];
    if (draft.status !== 'complete') return { ...draft, files };
    for (const format of request.formats) {
        hooks.signal.throwIfAborted();
        let stage = 'validation';
        const phase = name => {
            stage = name;
            return hooks.progress({ phase: name, format, completed: files.length, total: request.formats.length });
        };
        await phase(stage);
        const started = Date.now();
        try {
            const result = await service.createPresentationExport(user, draft.draftId, format,
                { baseVersion: draft.baseVersion, baseDigest: draft.baseDigest, allowSensitiveExport: request.allowSensitiveExport },
                { signal: hooks.signal, guard: hooks.guard, phase });
            files.push({ format, status: 'ready', renditionId: Number(result.rendition.id), checks: result.exportChecks,
                checkedAt: new Date().toISOString(), reused: result.reused });
            recordPresentationOutcome('export', { format, durationMs: Date.now() - started, source: 'native' });
        } catch (error) {
            hooks.signal.throwIfAborted();
            files.push({ format, status: 'failed', stage, error: failure(error) });
            recordPresentationOutcome(stage, { format, outcome: 'failed', durationMs: Date.now() - started, source: 'native' });
        }
    }
    return { ...draft, files };
}

async function run(user, tenantId, id) {
    const lease = randomUUID();
    const row = await repository.claim(user, tenantId, id, lease);
    if (!row) return;
    const controller = tasks.beginExecution(id), { signal } = controller;
    let stage = 'outline';
    const save = async patch => {
        signal.throwIfAborted();
        if (!await repository.checkpoint(user, tenantId, id, lease, patch)) controller.abort();
        signal.throwIfAborted();
    };
    const guard = async executor => {
        const active = await executor.queryOne("SELECT id FROM tool_tasks WHERE id=? AND user_id=? AND tenant_id=? AND tool_name=? AND status='working' AND expires_at>NOW() AND result_json->>'_lease'=? AND (result_json->>'_leaseUntil')::numeric>extract(epoch from NOW()) FOR UPDATE",
            [id, user.id, tenantId, repository.TOOL, lease]);
        if (!active) controller.abort();
        signal.throwIfAborted();
    };
    let renewing = false;
    const timer = setInterval(() => {
        if (renewing) return;
        renewing = true;
        save({}).catch(error => controller.abort(error)).finally(() => { renewing = false; });
    }, 10000);
    timer.unref?.();
    const request = row.input_request.request;
    const stats = require('./presentation-production-trials');
    try {
        await access(user, request);
        await stats.delivery(user, tenantId, request, 'outline', 'working');
        const result = await deliver(user, request, { signal, guard, progress: progress => {
            stage = progress.phase;
            return save({ progress });
        } });
        signal.throwIfAborted();
        const done = await tasks.complete(id, user, result, { expectedLease: lease });
        if (done?.status === 'completed') {
            const failed = result.files.find(file => file.status === 'failed');
            await stats.delivery(user, tenantId, request, failed?.stage || stage, failed ? 'failed' : result.status, result);
        }
    } catch (error) {
        if (signal.aborted) return;
        const detail = failure(error);
        await tasks.complete(id, user, {}, { failed: true, expectedLease: lease, errorCode: detail.code, errorMessage: detail.message });
        recordPresentationOutcome(stage, { outcome: 'failed', source: 'native' });
        await stats.delivery(user, tenantId, request, stage, detail.code === 'PRESENTATION_NATIVE_TEMPLATE' ? 'unsupported' : /TIMEOUT/u.test(detail.code) ? 'timeout' : 'failed');
        logger.warn({ taskId: id, stage, code: error.code }, '演示制作任务中断，已保留已保存的页面和文件');
    } finally {
        clearInterval(timer);
        tasks.endExecution(id, controller);
    }
}

async function describe(user, tenantId, row) {
    if (!row) throw presentationError('制作任务不存在或无权查看。', 404, 'PRESENTATION_JOB_NOT_FOUND');
    const nowEpoch = row.db_now_epoch !== undefined ? Number(row.db_now_epoch) : Date.now() / 1000;
    if (Date.parse(row.expires_at) <= nowEpoch * 1000) return { id: row.id, status: 'expired' };
    const title = row.request && await access(user, { ...row.request, draftId: row.output?.draftId || row.request.draftId });
    if (row.status === 'working' && (row.lease_expired === true || Number(row.lease_until) <= nowEpoch)) {
        setImmediate(() => run(user, tenantId, row.id).catch(error => logger.error({ code: error.code }, '无法恢复演示交付任务')));
    }
    return { id: row.id, status: row.status, progress: row.progress, pollAfterMs: row.poll_after_ms,
        ...(row.error_code ? { error: { code: row.error_code, message: row.error_message } } : {}),
        ...(row.output ? { result: { ...row.output, ...(title ? { title } : {}) } } : {}) };
}

async function start(user, input) {
    const request = normalizeRequest(input);
    const { tenantId } = await assertTenantContext(user);
    await access(user, request);
    const digest = sha256(canonicalJson(request));
    const row = await repository.admit(user, tenantId, '', trx => tasks.createToolTaskStore(trx).create({
        user, tenantId, toolName: repository.TOOL, inputRequest: { digest, request }, ttlMs: 86400000, pollAfterMs: 1000
    }));
    if (row.digest !== digest) throw presentationError('有其他交付任务正在运行，请查看最近制作。', 409, 'PRESENTATION_JOB_BUSY');
    return describe(user, tenantId, await repository.read(user, tenantId, row.id));
}

async function get(user, id, cancel = false) {
    const { tenantId } = await assertTenantContext(user);
    if (id === 'latest' && !cancel) {
        const latest = await repository.read(user, tenantId);
        if (!latest) return null;
        id = latest.id;
    }
    if (!/^tooltask_[\w-]{32}$/u.test(id)) throw presentationError('制作任务标识无效。');
    if (cancel && await repository.read(user, tenantId, id)) {
        const task = await tasks.requestCancel(id, user, { outlineTenantId: tenantId });
        if (task?.status === 'cancelled') await require('./presentation-production-trials').cancel(user, tenantId, id);
    }
    return describe(user, tenantId, await repository.read(user, tenantId, id));
}

module.exports = { get, start, normalizeRequest, deliver };
