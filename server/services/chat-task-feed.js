'use strict';

const repository = require('../repositories/chat-task-feed');
const { sanitizeUserVisibleText } = require('../llm');
const { resolveTenantContext } = require('./agent-tenant-context');
const { logger } = require('../logger');
const { taskDisplayTitle } = require('./task-display-title');
const { EVENT_TYPES, STATUS_LABELS, parseObject, safeTaskText, approvalSummary, presentTaskEvent, presentLegacyStep } = require('./chat-task-presentation');

const TERMINAL = new Set(['completed', 'completed_with_errors', 'partial', 'error', 'failed', 'cancelled', 'deleted']);
const WAITING = new Set(['needs_input', 'approval_required', 'waiting_approval', 'awaiting_approval', 'awaiting_commit']);

function cursorNumber(value, name, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result < 0) throw Object.assign(new Error(`${name}必须是非负整数。`), { status: 400, code: 'CHAT_TASK_CURSOR_INVALID' });
    return result;
}

function normalizeFeedOptions(options = {}) {
    const after = cursorNumber(options.after, '事件游标', undefined);
    const before = cursorNumber(options.before, '历史事件游标', undefined);
    const beforeStep = cursorNumber(options.beforeStep, '历史步骤游标', 0);
    const limit = cursorNumber(options.limit, '每页记录数', 40);
    if (after !== undefined && before !== undefined) throw Object.assign(new Error('增量游标与历史游标不能同时使用。'), { status: 400, code: 'CHAT_TASK_CURSOR_INVALID' });
    if (limit < 1 || limit > 100) throw Object.assign(new Error('每页记录数须在 1 到 100 之间。'), { status: 400, code: 'CHAT_TASK_LIMIT_INVALID' });
    if (after !== undefined && beforeStep) throw Object.assign(new Error('增量读取不能同时翻阅历史步骤。'), { status: 400, code: 'CHAT_TASK_CURSOR_INVALID' });
    return { after, before, beforeStep, limit };
}

function presentVerification(row) {
    const report = row.verification_status ? parseObject(row.verification_report) : parseObject(row.legacy_verification);
    if (!row.verification_status && !report.outcomeStatus) return { status: 'unknown', label: '暂无独立核验记录', missing: [] };
    const status = String(row.verification_status || report.outcomeStatus);
    const reason = String(report.semanticVerification?.reason || '');
    const reasons = { user_input_required: '需要补充业务信息', verifier_unavailable: '核验服务暂不可用，已有结果已保留',
        verifier_timeout: '核验等待超时，已有结果已保留', verifier_invalid_response: '未获得有效核验结论，已有结果已保留', verification_evidence_incomplete: '完整核验证据不可用，请重新读取资料后再核验', verification_context_limit: '核验材料超过模型上下文容量，已有结果已保留，请分批处理或选择更大上下文的模型',
        source_revoked: '资料来源已失效或无权访问', source_not_fully_read: '资料尚未读取完整',
        artifact_not_materialized: '尚未生成要求的文件', artifact_format_missing: '尚未生成全部要求的文件格式',
        artifact_integrity_failed: '文件未通过完整性检查', deliverables_missing: '交付内容仍有缺口', application_job_missing: '文档处理作业尚未提交',
        budget_exceeded: '已达到执行预算，请核对部分结果' };
    const missing = Array.isArray(report.semanticVerification?.missing) ? report.semanticVerification.missing : [];
    return { status, reason, label: status === 'verified' ? '结果已通过核验' : reasons[reason] || (status === 'partial' ? '结果部分通过核验' : '结果尚未通过完整核验'),
        needsBusinessInput: reason === 'user_input_required', checkedAt: report.verifiedAt || null,
        missing: missing.slice(0, 8).map(value => safeTaskText(value, 200)) };
}

function presentArtifact(row) {
    const expired = row.expires_at && Date.parse(row.expires_at) <= Date.now();
    const ready = Boolean(row.rendition_id) && row.rendition_status === 'ready' && !expired;
    return { id: String(row.id), title: safeTaskText(row.title || '任务结果', 160), type: String(row.type || ''),
        version: Number(row.version || 1), updatedAt: row.updated_at,
        ...(row.presentation_client_id ? { presentationId: String(row.presentation_client_id) } : {}),
        ...(row.official_client_id ? { officialDocumentId: String(row.official_client_id) } : {}),
        rendition: row.rendition_id ? { id: String(row.rendition_id), format: String(row.format),
            byteSize: Math.max(0, Number(row.byte_size || 0)), status: expired ? 'expired' : String(row.rendition_status), ready } : null,
        delivery: row.delivery_state ? { state: String(row.delivery_state), updatedAt: row.delivery_updated_at } : null };
}

async function getChatTaskFeed(runId, user, options = {}, dependencies = {}) {
    if (typeof runId !== 'string' || !runId.trim() || runId.length > 160) throw Object.assign(new Error('任务标识无效。'), { status: 400, code: 'CHAT_TASK_ID_INVALID' });
    const normalized = normalizeFeedOptions(options);
    const store = dependencies.repository || repository;
    const row = await store.getTaskSnapshot(runId, user?.id);
    if (!row) return null;
    const access = await (dependencies.inspectRunKnowledgeAccess || require('./knowledge-run-access').inspectRunKnowledgeAccess)(runId, user);
    if (!access.current) return { version: 1, run: { id: runId, status: row.status, title: '资料来源不可用的任务', final_answer: access.message, error_message: access.message },
        events: [], artifacts: [], knowledgeAccess: access, cursor: { after: Number(row.event_seq || 0), hasMore: false } };
    const highWater = Math.max(0, Number(row.event_seq || 0));
    if (normalized.after > highWater) throw Object.assign(new Error('任务记录已变化，请重新加载执行过程。'), { status: 409, code: 'CHAT_TASK_CURSOR_AHEAD' });
    const tenant = await (dependencies.resolveTenantContext || resolveTenantContext)(user);
    const status = String(row.status || 'queued');
    const stillProgress = tenant.resolvable && row.chat_application === 'blender' && row.modeling_still
        ? await require('./blender-still-tasks').progress(user.id, tenant.tenantId, runId, status) : null;
    const stillStatus = stillProgress && (status === 'executing' || ['uncertain', 'failed', 'cancelled'].includes(stillProgress.stage))
        ? stillProgress.message : '';
    const recovery = require('./agent-verification-policy').recoveryView(status, row.recovery && parseObject(row.recovery), row.transaction_status);
    const verification = presentVerification(row);
    if (recovery && status === 'needs_input') {
        verification.needsBusinessInput = recovery.action === 'supplement';
        if (recovery.message) verification.label = recovery.message;
        if (recovery.action === 'reverify') {
            verification.status = 'unavailable';
            const files = parseObject(row.verification_report).semanticVerification?.verifiedArtifacts;
            verification.label = (files?.length ? '文件已生成，尚未通过核验。' : '已有结果尚未通过核验。') + recovery.message;
        }
    } else if (row.semantic_required === 'false' && verification.status === 'verified') {
        verification.label = '程序检查已通过，无需独立语义核验';
    }
    const includeActive = normalized.before === undefined && !normalized.beforeStep && (normalized.after === undefined || normalized.after < highWater)
        && !TERMINAL.has(status);
    let artifactReadFailed = false;
    const [eventRows, legacyRows, artifactRows, activeRows, applicationJobs] = await Promise.all([
        store.listTaskEvents(runId, user.id, { ...normalized, highWater, types: EVENT_TYPES }),
        (row.has_events || row.has_tool_events || Number(row.event_seq || 0) > 0) ? [] : store.listLegacySteps(runId, normalized),
        tenant.resolvable ? store.listTaskArtifacts(runId, user.id, tenant.tenantId).catch(error => {
            artifactReadFailed = true;
            logger.warn({ runId, code: error.code || 'ARTIFACT_READ_FAILED' }, '对话任务文件列表暂不可用，保留执行进度与控制能力');
            return [];
        }) : [],
        includeActive && highWater > 0 && row.has_tool_events ? store.listActiveTaskOperations(runId, user.id, highWater) : [],
        ['ocr', 'pdf-tools'].includes(row.chat_application) ? require('./chat-document-apps').listChatDocumentJobs(runId, user.id) : []
    ]);
    let workspaceProgress, workspaceAction, turnChanges, workspaceTiming, workspaceIncomplete = false;
    if (row.workspace_turn) {
        const turns = require('../repositories/workspace-turns');
        const [items, { row: source, view }, incomplete] = await Promise.all([
            turns.receipts(user.id, row.session_id, row.workspace_project_binding, row.workspace_activation, runId),
            require('./workspace-actions').state(user.id, row.session_id, row.workspace_project_binding, row.workspace_activation, runId),
            status === 'completed' && turns.hasIncompleteOperations(user.id, runId)
        ]);
        workspaceIncomplete = incomplete;
        workspaceAction = view;
        const duration = value => value == null || !Number.isFinite(Number(value)) ? null : Math.max(0, Math.round(Number(value)));
        workspaceTiming = {
            queue: row.started_at && row.created_at ? duration(Date.parse(row.started_at) - Date.parse(row.created_at)) : null,
            planning: duration(source?.planning_ms), local: duration(source?.local_ms), approval: duration(source?.approval_ms)
        };
        turnChanges = require('./workspace-progress').changeSummary(source?.changes, runId);
        workspaceProgress = require('./workspace-turns').summarizeReceipts(items).slice(0, 6);
        if (workspaceIncomplete) {
            verification.status = 'partial';
            verification.label = '已答复，部分检查未完成';
        } else if (status === 'completed') verification.label = row.workspace_turn.check ? '本轮检查完成，交付前需复核版本和讨论'
            : row.workspace_turn.mode === 'plan' ? '已提供计划，本轮只读' : '已答复，本轮只读';
    }
    const forward = normalized.after !== undefined;
    const hasExtra = eventRows.length > normalized.limit;
    const selected = eventRows.slice(0, normalized.limit);
    if (!forward) selected.reverse();
    // 隐藏的模型增量也占事件序号；页面读尽时推进至快照水位，不能停在最后一条公开事件。
    const nextAfter = forward && hasExtra ? Number(selected[selected.length - 1].event_seq) : highWater;
    const legacy = legacyRows.slice(0, normalized.limit).reverse();
    return {
        version: 1,
        progress: require('./agent-round-progress').buildRunProgress(row),
        run: {
            ...(stillProgress ? { stillProgress } : {}),
            ...(row.workspace_turn ? { workspaceMode: row.workspace_turn.mode, workspaceIncomplete, workspaceProgress, workspaceAction, turnChanges, workspaceTiming, workspaceSource: row.workspace_turn.sourceRunId,
                workspaceImages: row.workspace_turn.attachments?.filter(ref => ref.image).map(ref => ref.id) } : {}),
            modelQueueMessage: TERMINAL.has(status) || WAITING.has(status) ? '' : require('./model-request-monitor').taskQueueMessage(user, row.id),
            id: String(row.id), run_mode: row.run_mode || 'standard', session_id: row.session_id || null, conversationTaskId: row.conversation_task_id || String(row.id),
            ...(row.presentation_task || row.chat_application ? { application: row.chat_application || 'presentations' } : {}),
            ...(row.chat_application === 'blender' && status === 'completed'
                && parseObject(row.verification_report || row.legacy_verification).semanticVerification?.verifier === 'blender_receipts'
                && ['cube', 'sphere', 'cylinder'].includes(row.modeling_shape) ? { modelingScene: true } : {}),
            title: safeTaskText(taskDisplayTitle(row.title), 160), status, ...(recovery ? { recovery } : {}),
            statusText: stillStatus || recovery?.label || (workspaceIncomplete ? verification.label : status === 'completed' && applicationJobs.length
                ? '已提交应用处理' : STATUS_LABELS[status] || '正在确认任务状态'),
            final_answer: recovery && status === 'awaiting_commit' ? '' : sanitizeUserVisibleText(row.final_answer || ''), error_message: safeTaskText(row.error_message, 500),
            created_at: row.created_at, updated_at: row.updated_at, started_at: row.started_at, completed_at: row.completed_at,
            last_heartbeat_at: row.last_heartbeat_at, model_name: safeTaskText(row.model_name, 80),
            input_tokens: Math.max(0, Number(row.input_tokens || 0)), output_tokens: Math.max(0, Number(row.output_tokens || 0)),
            total_tokens: Math.max(0, Number(row.total_tokens || 0)), messageId: Number(row.message_id || 0) || null,
            userMessageId: Number(row.user_message_id || 0) || null,
            terminal: TERMINAL.has(status), waiting: WAITING.has(status)
        },
        approval: status === 'approval_required' ? approvalSummary(row.pending_approval) : null,
        verification, artifacts: artifactRows.map(presentArtifact),
        applicationJobs,
        warnings: artifactReadFailed ? [{ code: 'ARTIFACTS_UNAVAILABLE', message: '结果文件暂时无法读取，执行记录和任务控制仍可使用。' }] : [],
        events: selected.map(presentTaskEvent).filter(Boolean), legacySteps: legacy.map(presentLegacyStep),
        ...(includeActive ? { activeOperations: activeRows.reverse().map(presentTaskEvent).filter(Boolean) } : {}),
        cursor: { eventSeq: highWater }, nextAfter, hasMore: forward && hasExtra,
        older: { before: selected[0] ? Number(selected[0].event_seq) : normalized.before || 0,
            beforeStep: legacy[0] ? Number(legacy[0].id) : normalized.beforeStep,
            hasMore: !forward && (hasExtra || legacyRows.length > normalized.limit) },
        pollAfterMs: TERMINAL.has(status) || WAITING.has(status) ? null : 4000
    };
}

module.exports = { getChatTaskFeed, normalizeFeedOptions };
