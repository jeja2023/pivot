const { randomUUID } = require('crypto');
const { query, queryOne, execute } = require('../db/client');
const { logger } = require('../logger');
const { getBeijingTimestamp } = require('../time');
const { getRunnableModelForUserAsync } = require('./models');
const { resolveAgentWorkflowVersion, normalizeDagInputsPayload } = require('./agent-workflows');
const { resolveAgentWorkflowDependencyBindings } = require('./agent-workflow-dependencies');
const { assertPlanningModelAdmission, modelGateEnabled } = require('./model-capability-gates');
const { assertTemplateAccess } = require('./agent-templates');
const { computeNextCronDate } = require('./cron-expression');
const { enqueueAuditLog } = require('./db-write-queue');
const { getAgentSkillExecutionContext } = require('./agent-skills');
const { normalizeStrategy } = require('./model-router');
const { normalizeNetworkPolicy, validateNetworkPolicyUrl } = require('./agent-network-policy');
const { listDueScheduleOccurrences, claimScheduleOccurrence, finishScheduleOccurrence } = require('../repositories/agent-schedule-occurrences');
const {
    MAX_GOAL_LENGTH,
    parseJsonObject,
    normalizeOptionalMaxSteps,
    normalizeRunMode,
    normalizeToolPolicy,
    normalizeApprovalPolicy,
    normalizePositiveInt,
    SCHEDULE_FREQUENCIES,
    normalizeNewRunContextConfig,
    normalizeToolAllowlist
} = require('./agent-validators');

const MAX_AGENT_SCHEDULES_PER_USER = 100;
const MAX_DISPATCH_FAILURES = 5;
const DISPATCH_PAUSE_CODES = new Set([
    'SCHEDULE_WORKFLOW_RELEASE_REQUIRED', 'SCHEDULE_INPUT_INVALID', 'WORKFLOW_ROLLOUT_NOT_ASSIGNED', 'WORKFLOW_TOOL_RELEASE_STALE',
    'SKILL_REFERENCE_STALE', 'SKILL_RESOURCE_UNAVAILABLE', 'AGENT_SKILL_ROLLOUT_EXCLUDED',
    'AGENT_SKILL_SOURCE_REVOKED', 'AGENT_SKILL_FORBIDDEN', 'WORKFLOW_LOCAL_CONTEXT_REQUIRED'
]);
const MIN_SCHEDULE_INTERVAL_MINUTES = 5;
const MAX_SCHEDULE_INTERVAL_MINUTES = 24 * 60;

let createAgentRunCallback = null;
let createAgentNotificationCallback = () => null;
// 触发器轮询入口由运行时注入，避免计划服务和触发器服务互相引用
let pollingTriggerRunner = null;
let approvalTimeoutRunner = null;
let proactiveGoalRunner = null;
let channelDeliveryRunner = null;
let learningJobRunner = null;
let sloMonitorRunner = null;

function configureAgentSchedules({ createAgentRun, createAgentNotification, runPollingTriggers, runApprovalTimeouts, runProactiveGoals, runChannelDeliveries, runLearningJobs, runSloMonitor } = {}) {
    if (typeof createAgentRun === 'function') createAgentRunCallback = createAgentRun;
    if (typeof createAgentNotification === 'function') createAgentNotificationCallback = createAgentNotification;
    if (typeof runPollingTriggers === 'function') pollingTriggerRunner = runPollingTriggers;
    if (typeof runApprovalTimeouts === 'function') approvalTimeoutRunner = runApprovalTimeouts;
    if (typeof runProactiveGoals === 'function') proactiveGoalRunner = runProactiveGoals;
    if (typeof runChannelDeliveries === 'function') channelDeliveryRunner = runChannelDeliveries;
    if (typeof runLearningJobs === 'function') learningJobRunner = runLearningJobs;
    if (typeof runSloMonitor === 'function') sloMonitorRunner = runSloMonitor;
}

function normalizeMissedRunPolicy(policy) {
    const raw = String(policy || '').trim().toLowerCase();
    if (raw === 'skip_missed' || raw === 'skip') return 'skip_missed';
    return 'fire_once';
}

function parseBeijingDate(value) {
    if (value instanceof Date && Number.isFinite(value.getTime())) return new Date(value.getTime());
    const text = String(value || '').replace(' ', 'T');
    const date = text ? new Date(text) : new Date();
    return Number.isNaN(date.getTime()) ? new Date() : date;
}

function toBeijingTimestamp(date) {
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function computeNextScheduleRun(
    frequency,
    timeOfDay = '09:00',
    dayOfWeek = 1,
    from = getBeijingTimestamp(),
    cronExpression = '',
    intervalMinutes = 0
) {
    const normalized = String(frequency || 'manual').trim();
    if (normalized === 'manual') return null;
    const base = parseBeijingDate(from);
    if (normalized === 'interval') {
        const minutes = normalizePositiveInt(
            intervalMinutes,
            MIN_SCHEDULE_INTERVAL_MINUTES,
            MIN_SCHEDULE_INTERVAL_MINUTES,
            MAX_SCHEDULE_INTERVAL_MINUTES
        );
        return toBeijingTimestamp(new Date(base.getTime() + minutes * 60 * 1000));
    }
    // cron 计划走独立求值路径，支持分钟级和多时段
    if (normalized === 'cron') {
        const next = computeNextCronDate(cronExpression, base);
        return next ? toBeijingTimestamp(next) : null;
    }
    const match = String(timeOfDay || '09:00').match(/^(\d{1,2}):(\d{2})$/);
    const hour = Math.min(Number(match?.[1] || 9), 23);
    const minute = Math.min(Number(match?.[2] || 0), 59);
    const candidate = new Date(base);
    candidate.setHours(hour, minute, 0, 0);
    if (normalized === 'daily') {
        if (candidate <= base) candidate.setDate(candidate.getDate() + 1);
        return toBeijingTimestamp(candidate);
    }
    const parsedDay = Number.parseInt(dayOfWeek, 10);
    const targetDay = Number.isInteger(parsedDay) ? Math.max(0, Math.min(parsedDay, 6)) : 1;
    let diff = (targetDay - candidate.getDay() + 7) % 7;
    if (diff === 0 && candidate <= base) diff = 7;
    candidate.setDate(candidate.getDate() + diff);
    return toBeijingTimestamp(candidate);
}

function invalid(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    return err;
}

function scheduleReleaseRequired() {
    return Object.assign(invalid('请为计划选择已发布的工作流及其版本。', 409), { code: 'SCHEDULE_WORKFLOW_RELEASE_REQUIRED' });
}

function normalizeScheduleNetworkPolicy(value) {
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw invalid('计划任务的网络策略无效。');
    const { allowed_origins, allowed_ports, allowed_redirect_origins, max_download_size_bytes, max_upload_size_bytes } = normalizeNetworkPolicy(value);
    if (value.block_private_ranges === false || value.block_loopback === false || value.block_link_local === false
        || (value.allow_redirect === true && !allowed_redirect_origins.length)) {
        throw invalid('计划任务必须保留网络防护。启用跨来源跳转时，请指定跳转白名单。');
    }
    const policy = {
        allowed_origins, allowed_ports, allowed_redirect_origins,
        allow_redirect: value.allow_redirect === true && allowed_redirect_origins.length > 0,
        block_private_ranges: true, block_loopback: true, block_link_local: true,
        max_download_size_bytes: normalizePositiveInt(max_download_size_bytes, 52428800, 1, 52428800),
        max_upload_size_bytes
    };
    try {
        if (allowed_origins.length > 12 || allowed_redirect_origins.length > 12 || allowed_ports.length > 24) throw new Error();
        for (const origin of [...allowed_origins, ...allowed_redirect_origins]) {
            if (origin.length > 255) throw new Error();
            const url = new URL(origin);
            if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
            validateNetworkPolicyUrl(url.href, { ...policy, allowed_origins: [url.origin] }, { requireAllowlist: true });
        }
    } catch (_) {
        throw invalid('计划网络白名单必须使用允许端口的 HTTP 或 HTTPS Origin，请检查地址和端口。');
    }
    return policy;
}

async function validateScheduleRunConfig(cfg, user, expectedVersionId) {
    if (cfg.runMode === 'dag') {
        if (!cfg.workflowId) throw scheduleReleaseRequired();
        const version = cfg.workflowVersion || 'published';
        const resolved = await resolveAgentWorkflowVersion(cfg.workflowId, user, version === 'pin' ? 'published' : version, { publishedOnly: true });
        if (!resolved) throw scheduleReleaseRequired();
        if (expectedVersionId && Number(expectedVersionId) !== Number(resolved.version_id)) {
            throw Object.assign(invalid('发布版本已变化，请重新预检后保存计划。', 409), { code: 'WORKFLOW_RUN_VERSION_CHANGED' });
        }
        const bound = await resolveAgentWorkflowDependencyBindings(resolved, user);
        const { resolveScheduledInputs, assertWorkflowTabularSources } = require('./workflow-schedule-inputs');
        const inputs = await resolveScheduledInputs(bound.dagSpec, cfg.dagInputs, user, cfg.followDatasetInput);
        await assertWorkflowTabularSources(bound.dagSpec, inputs, user);
        cfg.workflowVersion = version === 'pin' ? String(resolved.version) : version;
    }
    if (cfg.skillId) {
        const expected = cfg.skillReference;
        const skill = await getAgentSkillExecutionContext(user, cfg.skillId, expected?.digest ? expected : null);
        if (expected && (String(skill.releaseId) !== String(expected.releaseId) || skill.skillVersion !== expected.version)) {
            throw Object.assign(invalid('技能发布版本已变化，请重新选择后保存计划。', 409), { code: 'SKILL_REFERENCE_STALE' });
        }
        cfg.skillReference = { releaseId: String(skill.releaseId), version: skill.skillVersion, digest: skill.skillDigest };
        cfg.skillInputs = require('./agent-skill-contract').validateSkillInputs(skill.inputSchema, cfg.skillInputs);
    } else if (cfg.skillReference) {
        throw invalid('请同时选择计划任务要使用的技能。');
    } else if (cfg.skillInputs !== undefined) require('./agent-skill-contract').validateSkillInputs(null, cfg.skillInputs);
}

function normalizeSchedulePayload(body = {}) {
    const name = String(body.name || '').trim().slice(0, 80);
    const goal = String(body.goal || '').trim();
    if (!name || goal.length < 4) {
        throw invalid('请填写计划名称和明确的任务目标。');
    }
    if (body.frequency !== undefined && !SCHEDULE_FREQUENCIES.has(body.frequency)) {
        throw invalid('计划周期无效。');
    }
    const frequency = body.frequency || 'daily';
    const rawInterval = body.intervalMinutes ?? body.interval_minutes;
    if (frequency === 'interval') {
        if (rawInterval !== undefined) {
            const num = Number(rawInterval);
            if (!Number.isInteger(num) || num < MIN_SCHEDULE_INTERVAL_MINUTES || num > MAX_SCHEDULE_INTERVAL_MINUTES) {
                throw invalid(`时间间隔必须在 ${MIN_SCHEDULE_INTERVAL_MINUTES} 到 ${MAX_SCHEDULE_INTERVAL_MINUTES} 分钟之间。`);
            }
        }
    }
    const intervalMinutes = normalizePositiveInt(
        rawInterval,
        60,
        MIN_SCHEDULE_INTERVAL_MINUTES,
        MAX_SCHEDULE_INTERVAL_MINUTES
    );
    const cronExpression = String(body.cronExpression || body.cron_expression || '').trim();
    if (frequency === 'cron') {
        const next = computeNextCronDate(cronExpression, new Date());
        if (!next) {
            throw invalid('Cron 表达式无效，请使用标准的 五段式 Cron 格式（如 0 9 * * 1-5）。');
        }
    }
    const timeOfDayRaw = body.timeOfDay ?? body.time_of_day;
    if (timeOfDayRaw !== undefined && timeOfDayRaw !== null && String(timeOfDayRaw).trim() !== '') {
        const timeOfDayStr = String(timeOfDayRaw).trim();
        const match = timeOfDayStr.match(/^(\d{1,2}):(\d{2})$/);
        if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
            throw invalid('执行时间必须是有效的 HH:MM 格式。');
        }
    }
    const timeOfDay = String(timeOfDayRaw || '09:00').trim();
    const dayOfWeek = normalizePositiveInt(body.dayOfWeek ?? body.day_of_week, 1, 0, 6);
    const status = body.status === 'paused' ? 'paused' : 'active';
    const templateId = body.templateId ? Number.parseInt(body.templateId, 10) || null : null;
    const modelId = body.modelId ? Number.parseInt(body.modelId, 10) || null : null;
    const runMode = normalizeRunMode(body.runMode || body.run_mode);
    const workflowId = runMode === 'dag' ? (Number.parseInt(body.workflowId || body.workflow_id, 10) || null) : null;
    const missedRunPolicy = normalizeMissedRunPolicy(body.missedRunPolicy || body.missed_run_policy);
    return {
        name,
        goal: goal.slice(0, MAX_GOAL_LENGTH),
        frequency,
        timeOfDay: /^(\d{1,2}):(\d{2})$/.test(timeOfDay) ? timeOfDay : '09:00',
        dayOfWeek,
        intervalMinutes,
        cronExpression,
        status,
        templateId,
        modelId,
        runConfig: {
            runMode,
            missedRunPolicy,
            maxSteps: normalizeOptionalMaxSteps(body.maxSteps ?? body.max_steps),
            toolPolicy: normalizeToolPolicy(body.toolPolicy || body.tool_policy),
            toolAllowlist: normalizeToolAllowlist(body.toolAllowlist || body.tool_allowlist),
            approvalPolicy: normalizeApprovalPolicy(body.approvalPolicy || body.approval_policy),
            retryLimit: normalizePositiveInt(body.retryLimit ?? body.retry_limit, 1, 0, 5),
            maxTokenBudget: normalizePositiveInt(body.maxTokenBudget || body.max_token_budget, 0, 0, 10000000),
            contextConfig: normalizeNewRunContextConfig(body.contextConfig || body.context_config),
            modelRouter: normalizeStrategy(body.modelRouter || body.model_router),
            networkPolicy: normalizeScheduleNetworkPolicy(body.networkPolicy ?? body.network_policy),
            skillId: String(body.skillId || body.skill_id || body.skillName || body.skill_name || '').trim().slice(0, 128),
            skillReference: body.skillReference ?? body.skill_reference ?? null,
            skillInputs: body.skillInputs,
            dagInputs: runMode === 'dag' ? normalizeDagInputsPayload(body.dagInputs || body.dag_inputs || {}) : {},
            ...(runMode === 'dag' && body.followDatasetInput ? { followDatasetInput: require('./workflow-schedule-inputs').normalizeFollowDatasetInput(body.followDatasetInput) } : {}),
            workflowId,
            workflowVersion: String(body.workflowVersion ?? body.workflow_version ?? '').trim() || null
        }
    };
}

async function assertScheduleTemplateAccess(templateId, user) {
    if (!templateId) return;
    const template = await queryOne('SELECT * FROM agent_templates WHERE id = ?', [templateId]);
    if (!assertTemplateAccess(template, user, false)) throw invalid('任务模板不存在或无权使用。', 403);
}

async function listAgentSchedules(user, { upcomingLimit = 0 } = {}) {
    const limit = Math.min(10, Math.max(0, Number.parseInt(upcomingLimit, 10) || 0));
    const columns = limit ? 's.id, s.name, s.last_run_id, COALESCE(s.dispatch_retry_at, s.next_run_at) AS next_run_at, r.status AS last_run_status'
        : 's.*, t.name AS template_name, m.name AS model_name';
    const joins = limit ? 'LEFT JOIN agent_runs r ON r.id = s.last_run_id AND r.user_id = s.user_id AND r.deleted_at IS NULL'
        : 'LEFT JOIN agent_templates t ON t.id = s.template_id LEFT JOIN models m ON m.id = s.model_id';
    return await query(`
        SELECT ${columns}
        FROM agent_schedules s
        ${joins}
        WHERE s.user_id = ? AND s.deleted_at IS NULL
        ${limit ? `AND s.status = 'active' AND COALESCE(s.dispatch_retry_at, s.next_run_at) IS NOT NULL
        AND (
            NULLIF(COALESCE(NULLIF(TRIM(s.run_config::text), ''), '{}')::jsonb->>'workflowId', '') IS NULL
            OR EXISTS (
                SELECT 1 FROM agent_workflows w
                WHERE w.id::text = NULLIF(COALESCE(NULLIF(TRIM(s.run_config::text), ''), '{}')::jsonb->>'workflowId', '') AND w.deleted_at IS NULL
            )
        )` : ''}
        ORDER BY s.status ASC, COALESCE(s.dispatch_retry_at, s.next_run_at) ASC, s.updated_at DESC, s.id DESC
        ${limit ? 'LIMIT ?' : ''}
    `, limit ? [user.id, limit] : [user.id]);
}

async function createAgentSchedule(user, body = {}) {
    const data = normalizeSchedulePayload(body);
    const countRow = await queryOne('SELECT COUNT(*) AS count FROM agent_schedules WHERE user_id = ? AND deleted_at IS NULL', [user.id]);
    const count = Number(countRow?.count || 0);
    if (count >= MAX_AGENT_SCHEDULES_PER_USER) throw invalid(`每个账号最多创建 ${MAX_AGENT_SCHEDULES_PER_USER} 个自动化计划。`, 409);
    await assertScheduleTemplateAccess(data.templateId, user);
    const modelCfg = await getRunnableModelForUserAsync(data.modelId, user);
    await validateSchedulePlanningModel(data, modelCfg, user);
    await validateScheduleRunConfig(data.runConfig, user, body.workflowExpectedVersionId);
    const now = getBeijingTimestamp();
    const row = await queryOne(`
        INSERT INTO agent_schedules (
            user_id, template_id, model_id, name, goal, frequency, time_of_day, day_of_week,
            interval_minutes, cron_expression, status, run_config, next_run_at, dispatch_failures, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        RETURNING id
    `, [
        user.id, data.templateId, modelCfg?.id || null, data.name, data.goal, data.frequency,
        data.timeOfDay, data.dayOfWeek, data.intervalMinutes, data.cronExpression, data.status, JSON.stringify(data.runConfig),
        data.status === 'active'
            ? computeNextScheduleRun(data.frequency, data.timeOfDay, data.dayOfWeek, now, data.cronExpression, data.intervalMinutes)
            : null,
        now, now
    ]);
    return await queryOne('SELECT * FROM agent_schedules WHERE id = ?', [row?.id]);
}

async function updateAgentSchedule(scheduleId, user, body = {}) {
    if (body.status === 'paused' && Object.keys(body).length === 1) {
        return await queryOne(`
            UPDATE agent_schedules
            SET status = 'paused', next_run_at = NULL, dispatch_retry_at = NULL,
                claim_token = NULL, claim_expires_at = NULL, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL
            RETURNING *
        `, [getBeijingTimestamp(), scheduleId, user.id]);
    }
    const schedule = await queryOne('SELECT * FROM agent_schedules WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [scheduleId, user.id]);
    if (!schedule) return null;
    const data = normalizeSchedulePayload(body);
    await assertScheduleTemplateAccess(data.templateId, user);
    const modelCfg = await getRunnableModelForUserAsync(data.modelId, user);
    await validateSchedulePlanningModel(data, modelCfg, user);
    await validateScheduleRunConfig(data.runConfig, user, body.workflowExpectedVersionId);
    const now = getBeijingTimestamp();
    return await queryOne(`
        UPDATE agent_schedules
        SET template_id = ?, model_id = ?, name = ?, goal = ?, frequency = ?, time_of_day = ?,
            day_of_week = ?, interval_minutes = ?, cron_expression = ?, status = ?, run_config = ?, next_run_at = ?,
            dispatch_retry_at = NULL, dispatch_failures = 0, last_error = NULL,
            claim_token = NULL, claim_expires_at = NULL, updated_at = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
        RETURNING *
    `, [
        data.templateId, modelCfg?.id || null, data.name, data.goal, data.frequency, data.timeOfDay,
        data.dayOfWeek, data.intervalMinutes, data.cronExpression, data.status, JSON.stringify(data.runConfig),
        data.status === 'active'
            ? computeNextScheduleRun(data.frequency, data.timeOfDay, data.dayOfWeek, now, data.cronExpression, data.intervalMinutes)
            : null,
        now, scheduleId, user.id
    ]);
}

async function validateSchedulePlanningModel(data, model, user) {
    if (data.runConfig.runMode === 'dag') return;
    if (data.status === 'active' && modelGateEnabled('planning')) {
        await assertPlanningModelAdmission(user, model, data.runConfig.modelRouter, '计划的自主规划');
    } else if (!model) throw invalid('请选择当前账号可用的模型后再保存计划。');
}

async function deleteAgentSchedule(scheduleId, user) {
    const now = getBeijingTimestamp();
    return await queryOne(`
        UPDATE agent_schedules
        SET deleted_at = ?, next_run_at = NULL, claim_token = NULL, claim_expires_at = NULL, updated_at = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
        RETURNING *
    `, [now, now, scheduleId, user.id]);
}

function ensureCreateAgentRun() {
    if (typeof createAgentRunCallback !== 'function') throw new Error('智能体定时调度运行时未完成配置。');
    return createAgentRunCallback;
}

async function dispatchScheduleRun(schedule, user, { scheduledFor, idempotencyKey, commitScheduledOccurrence } = {}) {
    const cfg = parseJsonObject(schedule.run_config) || {};
    const isWorkflow = cfg.runMode === 'dag';
    if (isWorkflow && (!cfg.workflowId || cfg.workflowVersion === 'pin')) throw scheduleReleaseRequired();
    const createAgentRun = ensureCreateAgentRun();
    const dedupeKey = scheduledFor
        ? `schedule:${schedule.id}:${scheduledFor}`
        : (idempotencyKey ? `manual:${schedule.id}:${idempotencyKey}` : null);
    return await createAgentRun({
        user,
        goal: schedule.goal,
        modelId: schedule.model_id,
        title: schedule.name,
        maxSteps: cfg.maxSteps,
        runMode: cfg.runMode,
        toolPolicy: cfg.toolPolicy,
        toolAllowlist: cfg.toolAllowlist,
        approvalPolicy: cfg.approvalPolicy,
        retryLimit: cfg.retryLimit,
        maxTokenBudget: cfg.maxTokenBudget,
        templateId: schedule.template_id,
        scheduleId: schedule.id,
        contextConfig: cfg.contextConfig,
        dagInputs: cfg.dagInputs,
        followDatasetInput: isWorkflow ? cfg.followDatasetInput : undefined,
        workflowId: isWorkflow ? cfg.workflowId : null,
        workflowVersion: isWorkflow ? (cfg.workflowVersion || 'published') : null,
        skillId: cfg.skillId,
        skillReference: cfg.skillReference,
        skillInputs: cfg.skillInputs,
        modelRouter: cfg.modelRouter,
        networkPolicy: cfg.networkPolicy,
        priority: 0,
        dedupeKey,
        commitScheduledOccurrence,
        metadata: scheduledFor ? { scheduledFor } : {}
    });
}

async function runAgentScheduleNow(scheduleId, user, options = {}) {
    const schedule = await queryOne(`
        SELECT s.* FROM agent_schedules s JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.user_id = ? AND s.deleted_at IS NULL
          AND COALESCE(u.status, 'active') != 'disabled' AND u.deleted_at IS NULL
    `, [scheduleId, user.id]);
    if (!schedule) return null;
    const run = await dispatchScheduleRun(schedule, user, {
        idempotencyKey: String(options.idempotencyKey || '').trim().slice(0, 180)
    });
    const now = getBeijingTimestamp();
    await execute(`
        UPDATE agent_schedules SET last_run_at = ?, last_run_id = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND (last_run_at IS NULL OR last_run_at <= ?)
    `, [run.created_at || now, run.id, schedule.id, user.id, run.created_at || now]);
    return run;
}

async function completeScheduledOccurrence(schedule, runId = null, db) {
    const now = getBeijingTimestamp();
    const nextRunAt = computeNextScheduleRun(schedule.frequency, schedule.time_of_day, schedule.day_of_week, now, schedule.cron_expression, schedule.interval_minutes);
    return await finishScheduleOccurrence(schedule, { nextRunAt, runId, now }, db);
}

async function runDueAgentSchedules(limit = 20) {
    const due = await listDueScheduleOccurrences(normalizePositiveInt(limit, 20, 1, 100));
    const created = [];
    const JITTER_STEP_MS = 250;
    let scheduleIndex = 0;
    for (const candidate of due) {
        if (scheduleIndex > 0) {
            await new Promise(r => setTimeout(r, Math.min(scheduleIndex * JITTER_STEP_MS, 2000)));
        }
        scheduleIndex += 1;
        const claimToken = randomUUID();
        let schedule;
        let user;
        try {
            schedule = await claimScheduleOccurrence(candidate, claimToken);
            if (!schedule) continue;
            user = { id: schedule.user_id, username: schedule.username, nickname: schedule.nickname, unit: schedule.unit, role: schedule.role };

            const cfg = parseJsonObject(schedule.run_config) || {};
            const scheduledForDate = new Date(schedule.occurrence);
            const isSeverelyOverdue = Date.now() - scheduledForDate.getTime() > 15 * 60 * 1000;

            if (cfg.missedRunPolicy === 'skip_missed' && isSeverelyOverdue) {
                if (await completeScheduledOccurrence(schedule)) {
                    await enqueueAuditLog({
                        userId: user.id,
                        action: '计划任务错失跳过',
                        auditMeta: { source: 'worker', module: 'agent', actorType: 'system', code: 'schedule.skipped',
                            objectType: 'schedules', objectId: String(schedule.id), result: 'skipped' },
                        details: `计划ID: ${schedule.id}，名称: ${schedule.name}，原计划时间: ${schedule.next_run_at}，已按策略跳过并对齐未来周期`,
                        ipAddress: '127.0.0.1',
                        timestamp: getBeijingTimestamp()
                    });
                }
                continue;
            }

            const run = await dispatchScheduleRun(schedule, user, {
                scheduledFor: schedule.next_run_at,
                commitScheduledOccurrence: async (trx, runId) => {
                    if (!await completeScheduledOccurrence(schedule, runId, trx)) {
                        // 与运行写入共用事务。计划改期、停用或租约失效时回滚接纳。
                        throw Object.assign(new Error('计划执行周期已经变化。'), { code: 'SCHEDULE_OCCURRENCE_CHANGED' });
                    }
                }
            });
            try {
                await createAgentNotificationCallback(user.id, run.id, 'schedule', '计划任务已入队', schedule.name);
            } catch (notificationError) {
                logger.warn({ err: notificationError.message, scheduleId: schedule.id }, '计划通知写入失败');
            }
            try {
                const isWorkflow = cfg.runMode === 'dag' || Boolean(cfg.workflowId);
                await enqueueAuditLog({
                    userId: user.id,
                    action: isWorkflow ? '工作流计划执行' : '计划任务执行',
                    auditMeta: { source: 'worker', module: 'agent', actorType: 'system', result: 'accepted', code: 'schedule.dispatch',
                        objectType: 'schedules', objectId: String(schedule.id), runId: run.id, operationId: run.id },
                    details: `任务ID: ${run.id}，计划ID: ${schedule.id}，名称: ${schedule.name}${cfg.workflowId ? `，工作流ID: ${cfg.workflowId}` : ''}`,
                    ipAddress: '127.0.0.1',
                    timestamp: getBeijingTimestamp()
                });
            } catch (auditError) {
                logger.warn({ err: auditError.message, scheduleId: schedule.id }, '计划审计日志写入失败');
            }
            created.push(run);
        } catch (e) {
            if (e.code === 'SCHEDULE_OCCURRENCE_CHANGED') continue;
            logger.error({ err: e.message, scheduleId: candidate.id }, '智能体计划调度失败');
            if (!schedule) continue;
            const failures = Number(schedule.dispatch_failures || 0) + 1;
            const paused = failures >= MAX_DISPATCH_FAILURES || DISPATCH_PAUSE_CODES.has(e.code);
            const retryDelay = Math.min(60 * 60 * 1000, 5 * 60 * 1000 * (2 ** Math.min(failures - 1, 4)));
            const updated = await execute(`
                UPDATE agent_schedules
                SET status = ?, dispatch_failures = ?, last_error = ?, dispatch_retry_at = ?,
                    claim_token = NULL, claim_expires_at = NULL,
                    next_run_at = CASE WHEN ? = 1 THEN NULL ELSE next_run_at END, updated_at = ?
                WHERE id = ? AND claim_token = ? AND claim_expires_at > clock_timestamp()
            `, [
                paused ? 'paused' : 'active', failures, String(e.message || '计划调度失败').slice(0, 1000),
                paused ? null : getBeijingTimestamp(new Date(Date.now() + retryDelay)), paused ? 1 : 0,
                getBeijingTimestamp(), schedule.id, claimToken
            ]);
            if (!updated) continue;
            await enqueueAuditLog({
                userId: user.id, action: paused ? '计划调度失败并暂停' : '计划调度失败等待重试',
                details: `计划ID: ${schedule.id}，连续失败 ${failures} 次`,
                auditMeta: { source: 'worker', module: 'agent', actorType: 'system', code: 'schedule.failed',
                    result: 'failed', objectType: 'schedules', objectId: String(schedule.id), attempt: failures }
            }).catch(() => logger.error({ scheduleId: schedule.id }, '计划失败审计待核对'));
            try {
                await createAgentNotificationCallback(user.id, null, paused ? 'error' : 'warning', paused ? '计划任务已暂停' : '计划任务将自动重试', `${schedule.name}: ${e.message}`);
            } catch (notificationError) {
                logger.warn({ err: notificationError.message, scheduleId: schedule.id }, '计划错误通知写入失败');
            }
        }
    }
    return created;
}

function startAgentScheduleRunner() {
    const runner = require('./periodic-runner').createPeriodicRunner({ intervalMs: 60 * 1000, initialDelayMs: 5000,
        async run() {
            const jobs = [
                ['智能体计划调度失败', () => runDueAgentSchedules()],
                ['触发器轮询执行失败', () => pollingTriggerRunner?.()],
                ['审批超时处理执行失败', () => approvalTimeoutRunner?.()],
                ['持续目标调度执行失败', () => proactiveGoalRunner?.()],
                ['渠道投递执行失败', () => channelDeliveryRunner?.()]
                ,['个人学习任务执行失败', () => learningJobRunner?.()]
                ,['运行 SLO 监视执行失败', () => sloMonitorRunner?.()]
            ];
            const results = await Promise.allSettled(jobs.map(([, job]) => Promise.resolve().then(job)));
            results.forEach((result, index) => {
                if (result.status === 'rejected') {
                    logger.error({ err: result.reason?.message || String(result.reason) }, jobs[index][0]);
                }
            });
        }
    });
    runner.start();
    return runner;
}

module.exports = {
    configureAgentSchedules,
    computeNextScheduleRun,
    createAgentSchedule,
    deleteAgentSchedule,
    listAgentSchedules,
    runAgentScheduleNow,
    runDueAgentSchedules,
    startAgentScheduleRunner,
    updateAgentSchedule,
    normalizeMissedRunPolicy
};
