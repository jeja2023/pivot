'use strict';

const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const runtime = require('./runtime');
const { callModelJson, recordAgentModelUsage } = require('../../agent-model');
const { modelFailureKind } = require('../presentation-model-error');
const { normalizeChatError } = require('../../chat-errors');
const { estimateMessagesTokens } = require('../../context-budget');
const { estimateTokens } = require('../../../llm');
const { messagesForModel, markImagePageRead } = require('./model-input');
const { compactMessages, planRequest, requestLimits, usageRecord } = require('./context');
const { fitReferenceMessages, authoringContext } = require('./reference-context');
const { archiveOlderObservations } = require('./history');
const { phaseMessages } = require('./phase-context');
const { ensureModelQuota } = require('../../model-daily-quota');
const { getBeijingTimestamp } = require('../../../time');
const { recordTurnDiagnostic } = require('./observations');
const { assertWorkflowCapacity, recordWorkflowCall, compensateTransientRetry } = require('./workflow-progress');
const { countProjectRepairRound } = require('./project-preparation');
const { hostGuidance, currentHostPrompt } = require('./host-protocol');
const { preferPlanBatches } = require('./plan-batch-range');
const { citationId } = require('./citation-repair');
const MODEL_ADMISSION_ERRORS = new Set(['AI_QUEUE_FULL', 'AI_QUEUE_TIMEOUT', 'AI_ENDPOINT_CIRCUIT_OPEN', 'AI_OVERLOADED']);

function modelFailure(error) {
    if (error.code === 'MODEL_ADMIN_STOPPED') return error;
    const status = Number(error.response?.status || error.statusCode || error.status);
    const diagnosis = normalizeChatError({ error: error.message, detail: error.response?.data, statusCode: status,
        code: error.code === 'CONTEXT_LENGTH_EXCEEDED' ? error.code : undefined });
    if (diagnosis.code === 'CONTEXT_LENGTH_EXCEEDED') return runtime.error('模型服务拒绝了本轮上下文。请核对模型实际窗口和输入上限，或切换模型后从检查点继续。', 'PPT_MASTER_UPSTREAM_CONTEXT_LIMIT', 422);
    if (MODEL_ADMISSION_ERRORS.has(error.code)) return error;
    if (!error.response && error.code === 'INSUFFICIENT_QUOTA') return runtime.error(error.message, 'PPT_MASTER_QUOTA_EXCEEDED', 429);
    if (status === 402 || diagnosis.code === 'INSUFFICIENT_QUOTA') return runtime.error('模型服务额度不足，请核对供应商用量和余额后从检查点继续。', 'PPT_MASTER_MODEL_PROVIDER_QUOTA', 429);
    if (status === 429) return runtime.error('模型服务暂时限流，请稍后从检查点继续。', 'PPT_MASTER_MODEL_RATE_LIMIT', 429);
    const kind = modelFailureKind(error);
    if (kind === 'upstream_timeout') return Object.assign(runtime.error('上游模型网关返回 HTTP 504。检查点已保留。', 'PPT_MASTER_MODEL_TIMEOUT', 504),
        { modelFailureKind: kind });
    if (kind === 'local_timeout') {
        return Object.assign(runtime.error('模型连接超时，请检查模型服务和网关。检查点已保留。',
            'PPT_MASTER_MODEL_TIMEOUT', 504), { modelFailureKind: kind });
    }
    if (kind === 'transport_timeout') {
        return Object.assign(runtime.error('连接模型服务超时。请核对模型服务与网关的连通状态后从检查点继续。',
            'PPT_MASTER_MODEL_TIMEOUT', 504), { modelFailureKind: kind });
    }
    if (status === 401 || status === 403) return runtime.error('模型服务拒绝授权，请在模型管理中核对密钥与权限后继续。', 'PPT_MASTER_MODEL_AUTH', status);
    if (kind === 'connection_reset') {
        return Object.assign(runtime.error('模型服务连接提前关闭，Pivot 未收到完整回复。检查点已保留。', 'PPT_MASTER_MODEL_CONNECTION', 502),
            { modelFailureKind: kind });
    }
    if (status >= 500 || diagnosis.code === 'UPSTREAM_UNAVAILABLE' || ['EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND'].includes(error.code)) {
        return Object.assign(runtime.error('模型服务或上游网关暂不可用，检查点已保留。', 'PPT_MASTER_MODEL_CONNECTION', 502),
            kind ? { modelFailureKind: kind } : {});
    }
    if (status >= 400) return runtime.error(`模型服务拒绝请求（HTTP ${status}），请核对模型配置后从检查点继续。`, 'PPT_MASTER_MODEL_REQUEST_REJECTED', 422);
    return error;
}

async function runModelTurn(user, id, state, model, hooks, deps, progressGuidance, citationIssues, bodyRepair) {
    const limits = requestLimits(model);
    const makeView = async () => {
        const original = await (deps.messagesForModel || messagesForModel)(user, id, state, model);
        const compacted = compactMessages(original, { forModel: true });
        const { messages: prepared, ranges, phase } = phaseMessages(compacted.messages, state);
        // 清单阶段使用宿主协议、所选模板和材料。绘制指引在制稿阶段恢复。
        const planning = state.request.draftFirst && state.managedProject && state.review?.approvals && !state.review.approvals.design;
        const batching = preferPlanBatches(state);
        const visible = (planning || citationIssues?.length || batching) ? prepared.filter(message => !(message.role === 'user'
            && typeof message.content === 'string' && (
                (planning || citationIssues?.length) && /^\{"runtimeDocument":"(?:SKILL\.md|workflows\/[^"]+)",/u.test(message.content)
                || message.content.startsWith('宿主中断后从已保存检查点继续。')
                    && (message.content.includes('repairCitations') || batching && message.content.includes('需要重提方案时，提交完整清单'))
            ))) : prepared;
        if (visible[0]?.role === 'system' && typeof visible[0].content === 'string') {
            visible[0] = { ...visible[0], content: [currentHostPrompt(visible[0].content, state), hostGuidance(state), progressGuidance].filter(Boolean).join('\n') };
        }
        if (bodyRepair) {
            const pages = (bodyRepair.turn.planPages || bodyRepair.turn.requestInput.plan).pages;
            const bodyRepairPages = bodyRepair.missingBody.map(page => {
                const source = pages[page - bodyRepair.pageOffset - 1];
                const points = source.keyPoints ?? source.points;
                return { page, title: source.title, ...(Array.isArray(points) ? { keyPoints: points.slice(0, 6)
                    .map(point => typeof point === 'string' ? point.slice(0, 160) : '') } : {}) };
            });
            visible.push({ role: 'user', content: JSON.stringify({ bodyRepairPages }) });
        }
        if (citationIssues?.length) {
            visible.push({ role: 'user', content: JSON.stringify({
                citationRepairEvidence: citationIssues.map(issue => ({ ...issue, ...(!issue.missing && !issue.titleClaim ? { id: citationId(issue) } : {}) })),
                ...(state.citationDraft?.plan ? { savedCitationPlan: state.citationDraft.plan } : {})
            }) });
        }
        const validation = state.projectPreparation?.validation;
        const needsTrim = validation && validation.exitCode !== 0 && estimateMessagesTokens(visible) > limits.archiveAt;
        const drawing = Boolean(state.authoringPages?.proofs && phase === 'validated_project');
        const focusPreparation = drawing || phase === 'managed_authoring' && (state.focusModelHistory || needsTrim);
        const messages = fitReferenceMessages(authoringContext(visible, state), limits.fullOutputInputBudget, ranges, focusPreparation);
        return { original, messages, compactedWrites: compacted.compactedWrites, inputEstimate: estimateMessagesTokens(messages) };
    };
    const archive = async options => {
        try {
            if (!await archiveOlderObservations(state, options)) return false;
        } catch (error) {
            // 达到归档容量时仍可发送已符合单轮预算的请求。
            if (error.code === 'PPT_MASTER_HISTORY_LIMIT') return false;
            throw error;
        }
        await hooks.checkpoint(state, { phase: 'authoring', message: '已归档较早的工具结果，正在继续制作。' });
        return true;
    };
    let view = await makeView();
    const original = view.original;
    if (state.focusModelHistory) {
        if (await archive({ force: true, recentTurns: 1, preserveActive: true })) view = await makeView();
        if (view.inputEstimate > limits.archiveAt && await archive({ force: true, recentTurns: 1 })) view = await makeView();
    } else if (await archive({ force: view.inputEstimate > limits.archiveAt, preserveActive: true })) view = await makeView();
    if (view.inputEstimate > limits.fullOutputInputBudget && await archive({ force: true, recentTurns: 1 })) view = await makeView();

    const attempt = async (withJsonFormat, onFailure) => {
        assertWorkflowCapacity(state);
        const remaining = state.request.tokenBudget === 0 ? Infinity : state.request.tokenBudget - state.usedTokens;
        const plan = planRequest(view.messages, original, model, remaining, limits);
        state.modelRequest = { contextWindow: limits.contextWindow, configuredInputLimit: limits.configuredInputLimit,
            inputEstimate: plan.inputEstimate, outputLimit: plan.maxTokens };
        const readResultBudget = Math.max(1000, Math.floor((limits.fullOutputInputBudget - plan.breakdown.initial) / 2));
        await hooks.ensureCurrent();
        const usageRef = {};
        let releaseQuota = () => {}, counted = false;
        const beforeProviderRequest = () => {
            if (counted) return;
            counted = true;
            recordWorkflowCall(state);
        };
        if (!deps.callModel) {
            try { releaseQuota = await ensureModelQuota(user, model, view.messages, plan.maxTokens, { signal: hooks.signal, inputEstimate: plan.inputEstimate }); }
            catch (failure) { throw modelFailure(failure); }
        }
        const startedAt = getBeijingTimestamp(), start = performance.now();
        const timing = () => {
            const durationMs = Math.round(performance.now() - start);
            const key = state.pageRepair ? 'repairModelMs' : !state.review?.approvals?.design ? 'planModelMs' : 'authorModelMs';
            const totals = state.phaseTimings ||= {};
            totals[key] = (totals[key] || 0) + durationMs;
            return { startedAt, durationMs };
        };
        try {
            let output;
            try {
                if (deps.callModel) beforeProviderRequest();
                output = await (deps.callModel || callModelJson)(model, view.messages, {
                    user, signal: hooks.signal, taskId: id, monitorSource: 'ppt_master_engine', maxTokens: plan.maxTokens,
                    temperature: 0.2, usageRef, quotaManaged: true, enableThinking: false, budget: deps.budget, beforeProviderRequest,
                    ...(withJsonFormat ? { responseFormat: { type: 'json_object' } } : {})
                });
            } catch (error) {
                hooks.signal?.throwIfAborted();
                const failure = modelFailure(error);
                usageRecord(state, plan, usageRef, undefined, view.compactedWrites, estimateTokens, { ...timing(), failed: true });
                recordTurnDiagnostic(state, { outcome: 'model_failed', errorCode: failure.code, modelFailureKind: failure.modelFailureKind });
                const last = state.usageDiagnostics.at(-1);
                if (!deps.callModel && (last.inputTokens || last.outputTokens || last.reportedTotal)) {
                    await recordAgentModelUsage(user, model, view.messages, '', 'ppt_master_engine', state.request.runId || '', {
                        usageRef, budget: deps.budget, estimatedUsage: { inputTokens: 0, outputTokens: 0 }
                    });
                }
                if (failure.code === 'PPT_MASTER_MODEL_TIMEOUT' || failure.code === 'PPT_MASTER_MODEL_CONNECTION') state.focusModelHistory = true;
                onFailure(error, failure);
                throw failure;
            }
            const estimatedUsage = usageRecord(state, plan, usageRef, output, view.compactedWrites, estimateTokens, timing());
            delete state.focusModelHistory;
            markImagePageRead(state, view.messages);
            if (!deps.callModel) await recordAgentModelUsage(user, model, view.messages, output, 'ppt_master_engine', state.request.runId || '', {
                usageRef, budget: deps.budget, estimatedUsage
            });
            return { output, usageRef, readResultBudget };
        } finally { releaseQuota(); }
    };
    const send = async () => {
        assertWorkflowCapacity(state);
        countProjectRepairRound(state);
        let json = !state.disableJsonResponseFormat, retries = 0;
        // 每次真正重发都重新检查额度、租约和阶段上限。失败用量与下一次成功响应分开。
        for (;;) {
            let retry = '';
            try {
                return await attempt(json, (error, failure) => {
                    const status = Number(error.response?.status || error.statusCode || error.status);
                    // 本地熔断和队列拒绝也带 503，不能按网关临时故障立刻重发。
                    if (failure.code === 'PPT_MASTER_UPSTREAM_CONTEXT_LIMIT' || MODEL_ADMISSION_ERRORS.has(failure.code)) return;
                    if (json && [400, 422, 500].includes(status)) {
                        if (status !== 500) state.disableJsonResponseFormat = true;
                        retry = 'format';
                    } else if ((!deps.callModel || deps.retryTransient === true) && retries < 2
                        && ([429, 502, 503, 504].includes(status) || ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code))) {
                        retry = 'transport';
                    }
                });
            } catch (error) {
                if (!retry || hooks.signal?.aborted) throw error;
                compensateTransientRetry(state);
                const format = retry === 'format';
                await hooks.checkpoint(state, { phase: 'authoring', message: format ? '正在调整模型的结构化输出方式。' : '模型服务暂时繁忙，即将重试。' });
                if (format) json = false;
                else await delay(++retries * 1500, undefined, { signal: hooks.signal });
            }
        }
    };
    try {
        return await send();
    } catch (error) {
        if (error.code !== 'PPT_MASTER_UPSTREAM_CONTEXT_LIMIT' || !await archive({ force: true, recentTurns: 1 })) throw error;
        const reduced = await makeView();
        if (reduced.inputEstimate >= view.inputEstimate) throw error;
        view = reduced;
        return send();
    }
}

module.exports = { runModelTurn };
