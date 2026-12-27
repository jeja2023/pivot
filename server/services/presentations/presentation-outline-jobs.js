'use strict';

const { randomUUID, createHash } = require('node:crypto');
const repository = require('../../repositories/presentation-outline-jobs');
const tasks = require('../tool-tasks');
const { assertTenantContext } = require('../agent-tenant-context');
const { canonicalJson } = require('../canonical-json');
const { presentationError } = require('./presentation-schema');
const { outlineOutputTokens, generateOutline } = require('./presentation-outline-generation');
const { fromRequest } = require('./presentation-production-profile');
const { outlinePageCount } = require('./presentation-ai');
const { recordPresentationOutcome } = require('./presentation-metrics');
const { logger } = require('../../logger');

function outlineJobRequest(body) {
    const text = (value, max) => String(value ?? '').trim().slice(0, max);
    return {
        topic: text(body.topic, 300), title: text(body.title || body.topic, 300),
        audience: text(body.audience, 120), purpose: text(body.purpose, 300), duration: text(body.duration, 60),
        language: text(body.language, 40), style: text(body.style, 200), instruction: text(body.instruction, 2000),
        mustInclude: text(body.mustInclude, 1000), prohibitedContent: text(body.prohibitedContent, 1000),
        templateId: body.templateId, templateVersion: body.templateVersion,
        model: text(body.model, 160), aspectRatio: text(body.aspectRatio, 10),
        guidedOutline: body.guidedOutline === true, needsCharts: body.needsCharts === true, retainSourceRefs: body.retainSourceRefs !== false,
        pageCount: outlinePageCount(body), productionProfile: fromRequest(body), materials: body.materials,
        ...(body.existingTitles ? { existingTitles: body.existingTitles } : {})
    };
}

function createOutlineJobs({ resolveTemplate, resolveModel, callModel }) {
    async function run(user, tenantId, id) {
        const lease = randomUUID();
        const row = await repository.claim(user, tenantId, id, lease);
        if (!row) return;
        const controller = tasks.beginExecution(id);
        const signal = controller.signal, segments = { ...row.result_json?.segments };
        const startedAt = Date.now();
        let stage = 'template', tokens = null;
        const trials = require('./presentation-production-trials');
        const save = async patch => {
            signal.throwIfAborted();
            if (!await repository.checkpoint(user, tenantId, id, lease, patch)) controller.abort();
            signal.throwIfAborted();
        };
        let renewing = false;
        const timer = setInterval(() => {
            if (renewing) return;
            renewing = true;
            save({}).catch(error => controller.abort(error)).finally(() => { renewing = false; });
        }, 10_000);
        timer.unref?.();
        try {
            const request = row.input_request.request;
            const body = await resolveTemplate(user, request);
            stage = 'model';
            const model = await resolveModel({ user, body });
            let jsonObject = true;
            const call = async (messages, options = {}) => {
                signal.throwIfAborted();
                stage = 'model';
                const result = await callModel({ req: { user, body }, logAction: () => {}, messages,
                    taskId: id, source: 'presentation_outline' + (options.sourceSuffix || ''),
                    maxTokens: options.maxTokens || outlineOutputTokens(body), signal, modelCfg: model, jsonObject });
                if (result.jsonObjectAccepted === false) jsonObject = false;
                if (Number.isFinite(result.usage?.totalTokens)) tokens = (tokens || 0) + result.usage.totalTokens;
                stage = 'outline';
                return result;
            };
            const result = await generateOutline(body, model, call, {
                segments,
                async saveSegment(key, excerpts, processed, total) {
                    segments[key] = excerpts;
                    await save({ segments, progress: { phase: 'materials', processed, total } });
                },
                generating: () => save({ progress: { phase: 'generating' } })
            });
            signal.throwIfAborted();
            const completed = await tasks.complete(id, user, result, { expectedLease: lease });
            if (completed?.status === 'completed') {
                await trials.outline(user, tenantId, row, 'outline', 'complete', tokens);
                recordPresentationOutcome('presentation_outline', { outcome: 'success', durationMs: Date.now() - startedAt, source: 'presentation_outline' });
            }
        } catch (error) {
            await trials.outline(user, tenantId, row, stage, signal.aborted ? 'cancelled' : /TIMEOUT/u.test(error.code) ? 'timeout' : 'failed', tokens);
            if (!signal.aborted) {
                await tasks.complete(id, user, {}, { failed: true, expectedLease: lease,
                    errorCode: error.code || 'PRESENTATION_OUTLINE_FAILED',
                    errorMessage: error.expose || (error.status >= 400 && error.status < 500)
                        ? error.message : '生成大纲失败，请重试或切换模型。' });
                recordPresentationOutcome('presentation_outline', { outcome: 'failed', durationMs: Date.now() - startedAt, source: 'presentation_outline' });
            }
        } finally {
            clearInterval(timer);
            tasks.endExecution(id, controller);
        }
    }

    function schedule(user, tenantId, row) {
        const nowEpoch = row.db_now_epoch !== undefined ? Number(row.db_now_epoch) : Date.now() / 1000;
        if (row.status === 'working' && Date.parse(row.expires_at) > nowEpoch * 1000
            && Number(row.lease_until) <= nowEpoch) {
            setImmediate(() => run(user, tenantId, row.id).catch(error =>
                logger.error({ taskId: row.id, code: error.code }, 'PPT 大纲后台任务执行失败')));
        }
    }

    async function describe(user, tenantId, row, { skipTemplateCheck = false } = {}) {
        if (!row) return null;
        const nowMs = row.db_now_epoch !== undefined ? Number(row.db_now_epoch) * 1000 : Date.now();
        const expired = Date.parse(row.expires_at) <= nowMs;
        const error = expired ? { code: 'PRESENTATION_OUTLINE_JOB_EXPIRED', message: '大纲任务已过期，请重新生成。' }
            : row.error_code ? { code: row.error_code, message: row.error_message } : undefined;
        if (row.request && !skipTemplateCheck) await resolveTemplate(user, row.request);
        if (!skipTemplateCheck) schedule(user, tenantId, row);
        return {
            id: row.id, topic: row.topic, guided: row.guided, status: expired ? 'expired' : row.status,
            pollAfterMs: row.poll_after_ms, progress: row.progress, error,
            modelQueueMessage: !expired && row.status === 'working' ? require('../model-request-monitor').taskQueueMessage(user, row.id) : '',
            ...(row.request ? { ...row.output, request: row.request } : {})
        };
    }

    async function start(user, body, requestKey) {
        const { tenantId } = await assertTenantContext(user);
        const request = outlineJobRequest(body), key = String(requestKey || '').trim().slice(0, 180);
        const digest = createHash('sha256').update(canonicalJson(request)).digest('hex');
        await resolveModel({ user, body: request });
        const row = await repository.admit(user, tenantId, key, trx => tasks.createToolTaskStore(trx).create({
            user, tenantId, toolName: repository.TOOL, inputRequest: { key, digest, request }, ttlMs: 24 * 60 * 60 * 1000,
            pollAfterMs: 1500
        }));
        if (row.digest !== digest) {
            throw presentationError('已有大纲任务正在生成，或请求标识对应的内容已变化。请查看最近任务后重试。', 409, 'PRESENTATION_OUTLINE_JOB_CONFLICT');
        }
        return describe(user, tenantId, await repository.read(user, tenantId, row.id));
    }

    async function get(user, id = '', guided = null) {
        const { tenantId } = await assertTenantContext(user);
        return describe(user, tenantId, await repository.read(user, tenantId, id, guided));
    }

    async function cancel(user, id) {
        if (!id) return null;
        const { tenantId } = await assertTenantContext(user);
        if (!await repository.read(user, tenantId, id)) return null;
        await tasks.requestCancel(id, user, { outlineTenantId: tenantId });
        return describe(user, tenantId, await repository.read(user, tenantId, id), { skipTemplateCheck: true });
    }

    return { start, get, cancel };
}

module.exports = { createOutlineJobs };
