const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { selectNextWatermark, scanFileBatch } = require('./automation-source-cursor');
const { query, queryOne, execute, transaction } = require('../db/client');
const { normalizeIpAddress } = require('../http');
const { getBeijingTimestamp } = require('../time');
const { getPrimaryTenantId } = require('./enterprise-access');
const { computeNextGoalRun } = require('./agent-goal-time');
const { goalDirectory, assertGoalSource, databaseTools } = require('./agent-goal-sources');
const { commitGoalRun, finishPoll } = require('../repositories/agent-goal-dispatch');
const { normalizeStrategy: normalizeModelRouterStrategy } = require('./model-router');
const { getRunnableModelForUserAsync } = require('./models');
const { PLANNING_CAPABILITIES, assertModelCapabilities } = require('./model-capability-gates');
const { enqueueChannelDelivery } = require('./agent-channel-adapters');
const {
    normalizeApprovalPolicy,
    normalizeAgentGoal,
    normalizePositiveInt,
    normalizeToolAllowlist,
    normalizeToolPolicy,
    normalizeOptionalMaxSteps,
    rejectRetiredProjectBinding
} = require('./agent-validators');

const GOAL_STATUSES = Object.freeze(['active', 'paused', 'suspended', 'completed', 'failed', 'deleted']);
const GOAL_TRIGGER_TYPES = Object.freeze(['manual', 'timer', 'webhook', 'file', 'database']);
const GOAL_KINDS = Object.freeze(['scheduled_job', 'monitor', 'goal']);
const MAX_GOALS_PER_USER = 100;
const MAX_FAILURES = 10;
const GOAL_CLAIM_LEASE_MS = Math.max(
    Number.parseInt(process.env.AGENT_GOAL_CLAIM_LEASE_MS || String(5 * 60 * 1000), 10) || 5 * 60 * 1000,
    30 * 1000
);
const GOAL_CLAIM_RENEW_INTERVAL_MS = Math.min(
    Math.max(Math.floor(GOAL_CLAIM_LEASE_MS / 3), 10 * 1000),
    60 * 1000
);

let createAgentRunCallback = null;
let createAgentNotificationCallback = () => null;
let goalDataRunner = require('./agent-goal-sources').runSourceQuery;
let resolveDatabaseTools = databaseTools;

function configureAgentGoals({ createAgentRun, createAgentNotification, executeReadOnlyQuery, resolveSourceTools } = {}) {
    if (typeof resolveSourceTools === 'function') resolveDatabaseTools = resolveSourceTools;
    if (typeof createAgentRun === 'function') createAgentRunCallback = createAgentRun;
    if (typeof createAgentNotification === 'function') createAgentNotificationCallback = createAgentNotification;
    if (typeof executeReadOnlyQuery === 'function') goalDataRunner = executeReadOnlyQuery;
}

function invalid(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    error.statusCode = status;
    error.code = 'AGENT_GOAL_INVALID';
    return error;
}

function parseJson(value, fallback = {}) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(String(value || '')); } catch (_) { return fallback; }
}

function normalizeTriggerSpec(raw = {}) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const type = String(input.type || input.triggerType || input.trigger_type || 'manual').trim().toLowerCase();
    if (!GOAL_TRIGGER_TYPES.includes(type)) throw invalid('持续目标事件源无效。');
    if (type === 'timer') {
        const frequency = String(input.frequency || 'daily').trim().toLowerCase();
        if (!['daily', 'weekly', 'weekdays', 'interval', 'cron'].includes(frequency)) throw invalid('持续目标定时周期无效。');
        const timeOfDay = String(input.timeOfDay || input.time_of_day || '09:00').trim();
        if (!/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) throw invalid('请填写有效的运行时分。');
        const interval = Number(input.intervalMinutes ?? input.interval_minutes ?? 60);
        const day = Number(input.dayOfWeek ?? input.day_of_week ?? 1);
        if (frequency === 'weekly' && (!Number.isInteger(day) || day < 0 || day > 6)) throw invalid('请选择每周执行的星期。');
        if (frequency === 'interval' && (!Number.isInteger(interval) || interval < 5 || interval > 1440)) throw invalid('执行间隔应为 5 至 1440 分钟。');
        const intervalMinutes = normalizePositiveInt(input.intervalMinutes ?? input.interval_minutes, 60, 5, 24 * 60);
        const cronExpression = String(input.cronExpression || input.cron_expression || '').trim().slice(0, 120);
        if (frequency === 'cron' && !cronExpression) throw invalid('Cron 定时目标必须填写 cronExpression。');
        return {
            type,
            frequency,
            timeOfDay: timeOfDay.padStart(5, '0'),
            dayOfWeek: normalizePositiveInt(input.dayOfWeek ?? input.day_of_week, 1, 0, 6),
            intervalMinutes,
            cronExpression
        };
    }
    if (type === 'webhook') {
        const token = String(input.token || '').trim();
        const tokenHash = String(input.tokenHash || input.token_hash || '').trim() || (token ? hashGoalToken(token) : '');
        if (!tokenHash) throw invalid('Webhook 持续目标需要访问令牌。');
        return {
            type,
            tokenHash,
            tokenHint: String(input.tokenHint || input.token_hint || token.slice(-6)).slice(-16),
            replayWindowSeconds: normalizePositiveInt(input.replayWindowSeconds ?? input.replay_window_seconds, 300, 30, 3600),
            requireSignature: input.requireSignature === true || input.require_signature === true,
            dedupePath: String(input.dedupePath || input.dedupe_path || '').trim().slice(0, 120),
            inputMapping: normalizeMapping(input.inputMapping || input.input_mapping),
            sourceAllowlist: normalizeStringList(input.sourceAllowlist || input.source_allowlist, 20, 120)
        };
    }
    if (type === 'file') {
        const directory = String(input.directory || '').trim();
        if (!directory) throw invalid('文件目标必须指定监听目录。');
        return { type, directory: directory.slice(0, 1000), inputName: String(input.inputName || input.input_name || 'filePath').slice(0, 80), extensions: normalizeStringList(input.extensions, 20, 16), stableSeconds: normalizePositiveInt(input.stableSeconds ?? input.stable_seconds, 5, 1, 3600), watermark: String(input.watermark || '').slice(0, 255) };
    }
    if (type === 'database') {
        const queryText = String(input.query || '').trim();
        if (!queryText || !/\{\{watermark\}\}/.test(queryText)) throw invalid('数据库目标必须包含 {{watermark}} 水位线查询。');
        if (/\b(insert|update|delete|drop|alter|create|truncate)\b/i.test(queryText)) throw invalid('数据库目标只允许只读查询。');
        return { type, connectionId: String(input.connectionId || input.connection_id || '').slice(0, 160), query: queryText.slice(0, 12000), watermarkField: String(input.watermarkField || input.watermark_field || 'updated_at').slice(0, 120), watermark: String(input.watermark || '').slice(0, 255), inputName: String(input.inputName || input.input_name || 'rows').slice(0, 80) };
    }
    return { type };
}

function normalizeStringList(value, maxItems, maxLength) {
    const values = Array.isArray(value) ? value : [];
    return [...new Set(values.map(item => String(item || '').trim().slice(0, maxLength)).filter(Boolean))].slice(0, maxItems);
}

function normalizeMapping(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, path]) => [
        String(key).slice(0, 80), String(path || '').trim().slice(0, 160)
    ]).filter(([, path]) => path));
}

function hashGoalToken(token) {
    return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function generateGoalToken() {
    return `agt_${crypto.randomBytes(30).toString('base64url')}`;
}

function normalizeGoalInput(body = {}, current = null) {
    const source = current ? { ...current, ...body } : body;
    const title = String(source.title || source.name || '').trim().slice(0, 160);
    const goal = normalizeAgentGoal(source.goal);
    if (!title) throw invalid('请填写持续目标标题。');
    const triggerSpec = normalizeTriggerSpec(source.triggerSpec || source.trigger_spec || {});
    const authorizationSpec = normalizeAuthorization(source.authorizationSpec || source.authorization_spec || {}, source);
    const budgetSpec = normalizeBudget(source.budgetSpec || source.budget_spec || {}, source);
    return {
        title,
        goal,
        kind: GOAL_KINDS.includes(String(source.kind || source.goalKind || source.goal_kind || ''))
            ? String(source.kind || source.goalKind || source.goal_kind)
            : 'scheduled_job',
        priority: Math.max(-100, Math.min(100, Number.parseInt(source.priority, 10) || 0)),
        status: source.status === 'paused' ? 'paused' : 'active',
        triggerSpec,
        authorizationSpec,
        budgetSpec,
        cooldownSeconds: normalizePositiveInt(source.cooldownSeconds ?? source.cooldown_seconds, 300, 0, 7 * 24 * 3600),
        maxFailures: normalizePositiveInt(source.maxFailures ?? source.max_failures, 5, 1, MAX_FAILURES)
    };
}

function normalizeAuthorization(raw = {}, source = {}) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const timezone = String(input.timezone || input.time_zone || source.timezone || source.time_zone || 'Asia/Shanghai').trim().slice(0, 80);
    try { Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch (_) { throw invalid('持续目标时区无效。'); }
    const rawModelId = input.modelId ?? input.model_id ?? source.modelId ?? source.model_id;
    const modelId = rawModelId === undefined || rawModelId === null || rawModelId === '' ? null : Number(rawModelId);
    if (modelId !== null && (!['string', 'number'].includes(typeof rawModelId) || !Number.isSafeInteger(modelId) || modelId <= 0)) throw invalid('持续目标的执行模型标识无效，请重新选择模型。');
    rejectRetiredProjectBinding(input.projectId ?? input.project_id);
    return {
        toolPolicy: normalizeToolPolicy(input.toolPolicy || input.tool_policy || source.toolPolicy || source.tool_policy),
        toolAllowlist: normalizeToolAllowlist(input.toolAllowlist || input.tool_allowlist || source.toolAllowlist || source.tool_allowlist),
        approvalPolicy: normalizeApprovalPolicy(input.approvalPolicy || input.approval_policy || source.approvalPolicy || source.approval_policy),
        networkPolicy: input.networkPolicy && typeof input.networkPolicy === 'object' ? input.networkPolicy : {},
        expiresAt: input.expiresAt || input.expires_at || null,
        modelId,
        modelRouter: normalizeModelRouterStrategy(input.modelRouter || input.model_router || source.modelRouter || source.model_router || 'fixed'),
        timezone,
        deliveryBindingIds: normalizeStringList(input.deliveryBindingIds || input.delivery_binding_ids || source.deliveryBindingIds || source.delivery_binding_ids, 10, 128),
        resultRetentionDays: normalizePositiveInt(input.resultRetentionDays ?? input.result_retention_days ?? source.resultRetentionDays ?? source.result_retention_days, 30, 1, 3650)
    };
}

function normalizeBudget(raw = {}, source = {}) {
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
        maxTokenBudget: normalizePositiveInt(input.maxTokenBudget ?? input.max_token_budget ?? source.maxTokenBudget ?? source.max_token_budget, 0, 0, 10000000),
        maxRunsPerWindow: normalizePositiveInt(input.maxRunsPerWindow ?? input.max_runs_per_window, 0, 0, 10000),
        windowSeconds: normalizePositiveInt(input.windowSeconds ?? input.window_seconds, 86400, 60, 31 * 86400),
        maxSteps: normalizeOptionalMaxSteps(input.maxSteps ?? input.max_steps ?? source.maxSteps ?? source.max_steps)
    };
}

function parseRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        userId: Number(row.user_id),
        tenantId: row.tenant_id ? Number(row.tenant_id) : null,
        title: row.title,
        goal: row.goal,
        kind: GOAL_KINDS.includes(String(row.goal_kind || '')) ? row.goal_kind : 'scheduled_job',
        priority: Number(row.priority || 0),
        status: row.status,
        triggerSpec: parseJson(row.trigger_spec, {}),
        authorizationSpec: parseJson(row.authorization_spec, {}),
        budgetSpec: parseJson(row.budget_spec, {}),
        cooldownSeconds: Number(row.cooldown_seconds || 0),
        maxFailures: Number(row.max_failures || 0),
        failureCount: Number(row.failure_count || 0),
        dispatchFailures: Number(row.dispatch_failures || 0),
        nextRunAt: row.next_run_at || null,
        lastRunId: row.last_run_id || null,
        lastTriggerKey: row.last_trigger_key || null,
        lastError: row.last_error || '',
        version: Number(row.version || 1),
        pausedAt: row.paused_at || null,
        endedAt: row.ended_at || null,
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null
    };
}

async function getAgentGoal(id, user) {
    const row = await queryOne('SELECT * FROM agent_goals WHERE id = ? AND user_id = ?', [String(id || ''), user.id]);
    return parseRow(row);
}

async function listAgentGoals(user, options = {}) {
    const tenantId = options.tenantId || user.tenant_id || await getPrimaryTenantId(user.id);
    const params = [user.id, tenantId];
    const where = ['user_id = ?', '(tenant_id IS NULL OR tenant_id = ?)'];
    const status = String(options.status || '').trim();
    if (GOAL_STATUSES.includes(status)) {
        where.push('status = ?');
        params.push(status);
    } else if (options.includeDeleted !== true && status !== 'all' && status !== 'deleted') {
        where.push("status != 'deleted'");
    }
    const rows = await query(`SELECT * FROM agent_goals WHERE ${where.join(' AND ')} ORDER BY status, priority DESC, updated_at DESC LIMIT ?`, [...params, Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 100, 200))]);
    return rows.map(parseRow);
}

async function createAgentGoal(user, body = {}, options = {}) {
    const count = await queryOne('SELECT COUNT(*) AS count FROM agent_goals WHERE user_id = ? AND status != \'deleted\'', [user.id]);
    if (Number(count?.count || 0) >= MAX_GOALS_PER_USER) throw invalid(`每个账号最多创建 ${MAX_GOALS_PER_USER} 个持续目标。`, 409);
    const bodyTrigger = body.triggerSpec || body.trigger_spec || {};
    const token = bodyTrigger.type === 'webhook' && !bodyTrigger.token && !bodyTrigger.tokenHash && !bodyTrigger.token_hash ? generateGoalToken() : null;
    const data = normalizeGoalInput(token ? { ...body, triggerSpec: { ...bodyTrigger, token } } : body);
    await assertGoalModel(user, data.authorizationSpec, { execute: data.status === 'active' });
    await assertGoalSource(data.triggerSpec, user, resolveDatabaseTools);
    await assertGoalDeliveryBindings(user, data.authorizationSpec.deliveryBindingIds);
    const tenantId = options.tenantId || user.tenant_id || await getPrimaryTenantId(user.id);
    const now = getBeijingTimestamp();
    const id = `goal_${crypto.randomUUID()}`;
    const next = computeNextGoalRun(data.triggerSpec, now, data.authorizationSpec.timezone);
    const nextRunAt = data.status === 'active' ? next : null;
    await execute(`
        INSERT INTO agent_goals (id, user_id, tenant_id, title, goal, goal_kind, priority, status, trigger_spec, authorization_spec, budget_spec, cooldown_seconds, max_failures, next_run_at, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, 1, ?::timestamptz, ?::timestamptz)
    `, [id, user.id, tenantId, data.title, data.goal, data.kind, data.priority, data.status, JSON.stringify(data.triggerSpec), JSON.stringify(data.authorizationSpec), JSON.stringify(data.budgetSpec), data.cooldownSeconds, data.maxFailures, nextRunAt, now, now]);
    return { goal: parseRow(await queryOne('SELECT * FROM agent_goals WHERE id = ?', [id])), token };
}

async function updateAgentGoal(id, user, body = {}, { onWebhookCreated } = {}) {
    const current = await queryOne('SELECT * FROM agent_goals WHERE id = ? AND user_id = ? AND status != \'deleted\'', [String(id || ''), user.id]);
    if (!current) return null;
    const previousTrigger = parseJson(current.trigger_spec, {});
    const triggerPatch = body.triggerSpec || body.trigger_spec || {};
    const type = triggerPatch.type || previousTrigger.type;
    const triggerSpec = { ...(type === previousTrigger.type ? previousTrigger : {}), ...triggerPatch, type };
    const token = type === 'webhook' && type !== previousTrigger.type && !triggerSpec.token && !triggerSpec.tokenHash && !triggerSpec.token_hash
        ? generateGoalToken() : null;
    if (token) triggerSpec.token = token;
    if (type === 'database' && previousTrigger.type === type && !Object.hasOwn(triggerPatch, 'watermark')
        && (triggerSpec.query !== previousTrigger.query || triggerSpec.connectionId !== previousTrigger.connectionId
            || triggerSpec.watermarkField !== previousTrigger.watermarkField)) {
        throw invalid('数据库来源已变化，请明确填写新的起始水位。');
    }
    if (type === 'file' && triggerSpec.directory !== previousTrigger.directory) triggerSpec.watermark = '';
    if (body.version != null && Number(body.version) !== Number(current.version)) throw invalid('目标已在其他页面修改，请刷新后重试。', 409);
    const authorizationPatch = body.authorizationSpec || body.authorization_spec || {};
    // 局部编辑保留原授权；先统一字段别名，避免旧字段覆盖新选择的模型。
    const authorizationOverrides = Object.fromEntries(Object.entries(authorizationPatch).map(([key, value]) => [key === 'time_zone' ? 'timezone' : key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), value]));
    const data = normalizeGoalInput({
        ...parseRow(current),
        ...body,
        triggerSpec,
        authorizationSpec: { ...parseJson(current.authorization_spec, {}), ...authorizationOverrides },
        budgetSpec: body.budgetSpec || body.budget_spec || parseJson(current.budget_spec, {})
    });
    if (current.status === 'completed' && body.status == null) data.status = 'completed';
    await assertGoalModel(user, data.authorizationSpec, { execute: data.status === 'active' });
    await assertGoalSource(data.triggerSpec, user, resolveDatabaseTools);
    await assertGoalDeliveryBindings(user, data.authorizationSpec.deliveryBindingIds);
    const now = getBeijingTimestamp();
    const next = computeNextGoalRun(data.triggerSpec, now, data.authorizationSpec.timezone);
    const nextRunAt = data.status === 'active' ? next : null;
    const updated = await queryOne(`UPDATE agent_goals SET title = ?, goal = ?, goal_kind = ?, priority = ?, status = ?, trigger_spec = ?, authorization_spec = ?, budget_spec = ?, cooldown_seconds = ?, max_failures = ?, next_run_at = ?::timestamptz, failure_count = 0, dispatch_failures = 0, last_error = '', last_result_digest = '',
        claim_token = NULL, claim_expires_at = NULL, version = version + 1, paused_at = CASE WHEN ? = 'paused' THEN ?::timestamptz ELSE NULL END, updated_at = ?::timestamptz WHERE id = ? AND user_id = ? AND version = ? AND status = ?
        AND trigger_spec = ?::jsonb RETURNING *`, [data.title, data.goal, data.kind, data.priority, data.status, JSON.stringify(data.triggerSpec), JSON.stringify(data.authorizationSpec), JSON.stringify(data.budgetSpec), data.cooldownSeconds, data.maxFailures, nextRunAt, data.status, data.status === 'paused' ? now : null, now, current.id, user.id, current.version, current.status, JSON.stringify(previousTrigger)]);
    if (!updated) throw invalid('目标或来源进度已变化，请刷新后重试。', 409);
    if (token) onWebhookCreated?.(token);
    return parseRow(updated);
}

async function assertGoalModel(user, authorization = {}, { execute = false } = {}) {
    if (!authorization.modelId) throw invalid('请选择持续目标的执行模型后重试。');
    const model = await getRunnableModelForUserAsync(authorization.modelId, user);
    if (!model) throw invalid('持续目标的执行模型不可用或无权使用，请重新选择模型。');
    if (execute) assertModelCapabilities('planning', model, PLANNING_CAPABILITIES, '持续目标');
}

async function assertGoalDeliveryBindings(user, bindingIds = []) {
    const ids = normalizeStringList(bindingIds, 10, 128);
    if (!ids.length) return;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await query(`SELECT id FROM agent_channel_bindings WHERE user_id = ? AND status = 'active' AND id IN (${placeholders})`, [user.id, ...ids]);
    if (rows.length !== ids.length) throw invalid('结果渠道包含不存在、已停用或无权使用的绑定。', 403);
}

async function setAgentGoalStatus(id, user, status) {
    if (!['active', 'paused', 'completed', 'deleted'].includes(status)) throw invalid('持续目标状态不允许切换。');
    const current = await queryOne('SELECT * FROM agent_goals WHERE id = ? AND user_id = ? AND status != \'deleted\'', [String(id || ''), user.id]);
    if (!current) return null;
    const now = getBeijingTimestamp();
    const auth = parseJson(current.authorization_spec, {});
    const trigger = parseJson(current.trigger_spec, {});
    if (status === 'active') {
        normalizeAgentGoal(current.goal);
        await assertGoalModel(user, auth, { execute: true });
        await assertGoalSource(trigger, user, resolveDatabaseTools);
        await assertGoalDeliveryBindings(user, auth.deliveryBindingIds);
    }
    const next = status === 'active' ? computeNextGoalRun(trigger, now, auth.timezone) : null;
    const updated = await queryOne(`UPDATE agent_goals SET status = ?, next_run_at = ?::timestamptz,
        paused_at = CASE WHEN ? = 'paused' THEN ?::timestamptz ELSE NULL END,
        ended_at = CASE WHEN ? IN ('completed','deleted') THEN ?::timestamptz ELSE NULL END,
        claim_token = NULL, claim_expires_at = NULL, updated_at = ?::timestamptz, version = version + 1,
        failure_count = CASE WHEN ? = 'active' THEN 0 ELSE failure_count END,
        dispatch_failures = 0, last_error = CASE WHEN ? = 'active' THEN '' ELSE last_error END
        WHERE id = ? AND user_id = ? AND version = ? AND status <> 'deleted' RETURNING *`,
    [status, next, status, now, status, now, now, status, status, current.id, user.id, current.version]);
    if (!updated) throw invalid('目标已变化，请刷新后重试。', 409);
    return parseRow(updated);
}

function ensureCreateRun() {
    if (typeof createAgentRunCallback !== 'function') throw invalid('持续目标运行时尚未初始化。', 503);
    return createAgentRunCallback;
}

function readByPath(payload, pathText) {
    return String(pathText || '').split('.').filter(Boolean).reduce((value, key) => value == null ? undefined : value[key], payload);
}

function startGoalClaimRenewal(goalId, claimToken) {
    let running = false;
    const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
            await execute(`
                UPDATE agent_goals
                SET claim_expires_at = ?, updated_at = ?::timestamptz
                WHERE id = ? AND status = 'active' AND claim_token = ? AND claim_expires_at > clock_timestamp()
            `, [getBeijingTimestamp(new Date(Date.now() + GOAL_CLAIM_LEASE_MS)), getBeijingTimestamp(), goalId, claimToken]);
        } catch (error) {
            // 续租失败不放宽权限；当前处理完成后仍会用 token 条件释放/提交，
            // 让其它实例可以在租约真正到期后接管。
        } finally {
            running = false;
        }
    }, GOAL_CLAIM_RENEW_INTERVAL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
}

async function claimAgentGoal(goalId, claimToken = crypto.randomUUID(), version = null, scheduledAt = null) {
    const token = String(claimToken || '').trim().slice(0, 128);
    if (!token) return false;
    const changes = await execute(`
        UPDATE agent_goals
        SET claim_token = ?, claim_expires_at = ?, updated_at = ?::timestamptz
        WHERE id = ? AND version = COALESCE(?::integer, version) AND status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= NOW()
          AND next_run_at = COALESCE(?::timestamptz, next_run_at)
          AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= NOW())
    `, [token, getBeijingTimestamp(new Date(Date.now() + GOAL_CLAIM_LEASE_MS)), getBeijingTimestamp(), goalId, version, scheduledAt]);
    return changes === 1 ? token : false;
}

async function runAgentGoalNow(goal, user, options = {}) {
    const auth = parseJson(goal.authorization_spec ?? goal.authorizationSpec, {});
    const run = ensureCreateRun();
    const budget = parseJson(goal.budget_spec ?? goal.budgetSpec, {});
    if (auth.expiresAt && new Date(auth.expiresAt).getTime() <= Date.now()) throw invalid('持续目标授权已过期。', 403);
    const triggerKey = String(options.triggerKey || `goal:${goal.id}:${options.scheduledFor || Date.now()}`).slice(0, 240);
    const existing = await queryOne('SELECT id, status, metadata FROM agent_runs WHERE user_id = ? AND dedupe_key = ? AND (deleted_at IS NULL OR goal_retention_days IS NOT NULL)', [user.id, triggerKey]);
    if (existing) {
        const metadata = parseJson(existing.metadata, {});
        if (options.triggerType === 'database') {
            const canonicalJson = require('./canonical-json').canonicalJson;
            const currentInputs = JSON.parse(JSON.stringify(options.metadata || {}));
            if (String(metadata.goalId) !== String(goal.id) || Number(metadata.goalVersion) !== Number(goal.version)
                || canonicalJson(metadata.triggerInputs || {}) !== canonicalJson(currentInputs)) {
                throw invalid('已接纳批次与当前目标版本或来源内容不一致，请检查来源水位后重试。', 409);
            }
        }
        return { id: existing.id, deduped: true, status: existing.status };
    }
    const goalContinuation = await require('./agent-goal-context').selectGoalContinuation(goal, user);
    const maxRuns = Number(budget.maxRunsPerWindow || budget.max_runs_per_window || 0);
    if (maxRuns > 0) {
        const windowSeconds = Number(budget.windowSeconds || budget.window_seconds || 86400);
        const windowStart = new Date(Date.now() - windowSeconds * 1000).toISOString();
        const count = await queryOne("SELECT COUNT(*) AS count FROM agent_runs WHERE user_id = ? AND created_at >= ? AND metadata->>'goalId' = ? AND deleted_at IS NULL", [user.id, windowStart, goal.id]);
        if (Number(count?.count || 0) >= maxRuns) throw invalid('持续目标已达到运行窗口配额。', 429);
    }
    const triggerSpec = parseJson(goal.trigger_spec ?? goal.triggerSpec, {});
    const manual = !options.triggerType || options.triggerType === 'manual';
    const lastRunId = goal.last_run_id || goal.lastRunId;
    const cooldown = goal.cooldown_seconds ?? goal.cooldownSeconds;
    if (manual && triggerSpec.type === 'timer' && lastRunId && cooldown) {
        const recent = await queryOne('SELECT created_at FROM agent_runs WHERE id = ? AND created_at >= ?', [lastRunId, new Date(Date.now() - Number(cooldown) * 1000).toISOString()]);
        if (recent) throw invalid('持续目标仍在冷却时间内。', 429);
    }
    await assertGoalModel(user, auth, { execute: true });
    const occurrence = { claimToken: options.claimToken || null, nextRunAt: options.nextRunAt || null, triggerKey, manual };
    const created = await run({
        commitGoalOccurrence: (trx, id) => commitGoalRun(trx, id, goal, user, occurrence),
        user,
        goal: goal.goal,
        title: goal.title,
        modelId: auth.modelId || null,
        modelRouter: auth.modelRouter || 'fixed',
        runMode: options.runMode || 'standard',
        toolPolicy: auth.toolPolicy,
        toolAllowlist: auth.toolAllowlist,
        approvalPolicy: auth.approvalPolicy,
        networkPolicy: auth.networkPolicy,
        maxSteps: budget.maxSteps,
        maxTokenBudget: budget.maxTokenBudget,
        dedupeKey: triggerKey,
        metadata: {
            source: 'goal',
            goalId: goal.id,
            goalKind: GOAL_KINDS.includes(String(goal.goal_kind || goal.goalKind || goal.kind || '')) ? (goal.goal_kind || goal.goalKind || goal.kind) : 'scheduled_job',
            goalVersion: goal.version,
            ...(goalContinuation ? { goalContinuation } : {}),
            goalSnapshot: {
                modelId: auth.modelId || null,
                modelRouter: auth.modelRouter || 'fixed',
                toolPolicy: auth.toolPolicy,
                toolAllowlist: auth.toolAllowlist || [],
                timezone: auth.timezone || 'Asia/Shanghai',
                resultRetentionDays: auth.resultRetentionDays || 30,
                expiresAt: auth.expiresAt || null
            },
            goalDeliveryPending: (auth.deliveryBindingIds || []).length > 0,
            goalDelivery: {
                bindingIds: auth.deliveryBindingIds || [],
                timezone: auth.timezone || 'Asia/Shanghai',
                resultRetentionDays: auth.resultRetentionDays || 30
            },
            triggerType: options.triggerType || triggerSpec.type || 'manual',
            triggerKey,
            triggerInputs: options.metadata || {}
        }
    });
    if (created.deduplicated) return { ...created, deduped: true };
    if (String(goal.goal_kind || goal.goalKind || goal.kind || 'scheduled_job') !== 'monitor') {
        try { await createAgentNotificationCallback(user.id, created.id, 'goal', '持续目标已启动', goal.title); } catch (_) {}
    }
    return created;
}

async function deliverGoalRunResult(runId, status = '') {
    return await transaction(async trx => {
        const run = await trx.queryOne('SELECT id, user_id, tenant_id, title, final_answer, error_message, status, metadata FROM agent_runs WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [String(runId || '')]);
        const metadata = parseJson(run?.metadata, {});
        if (!run || metadata.source !== 'goal' || metadata.goalDeliveryPending === false) return [];
        const finalStatus = status || run.status;
        const goal = await trx.queryOne('SELECT id, status, version, goal_kind, last_result_digest, authorization_spec FROM agent_goals WHERE id = ? AND user_id = ? FOR UPDATE', [metadata.goalId, run.user_id]);
        if (!goal || goal.status === 'deleted' || (metadata.goalVersion && Number(goal.version) !== Number(metadata.goalVersion))) {
            await trx.execute(`UPDATE agent_runs SET metadata = metadata || '{"goalDeliveryPending":false}'::jsonb WHERE id = ?`, [run.id]);
            return [];
        }
        const monitor = goal.goal_kind === 'monitor';
        const body = String(run.final_answer || '').trim() || (finalStatus === 'cancelled'
            ? '持续目标本次运行已停止。'
            : '持续目标运行失败：' + String(run.error_message || '未生成可用结果。').slice(0, 1600));
        const digest = monitor ? crypto.createHash('sha256').update(finalStatus + '\n' + body).digest('hex') : '';
        const deliveries = [];
        if (!monitor || String(goal.last_result_digest || '').trim() !== digest) {
            const user = { id: run.user_id, tenant_id: run.tenant_id || null };
            for (const bindingId of normalizeStringList(metadata.goalDelivery?.bindingIds, 10, 128)) {
                if (!(goal.authorization_spec.deliveryBindingIds || []).includes(bindingId)) continue;
                const delivery = await enqueueChannelDelivery(user, {
                    bindingId, eventType: 'goal.result', runId: run.id, sourceId: run.id,
                    idempotencyKey: 'goal-run:' + run.id + ':' + bindingId,
                    subject: String(run.title || '持续目标结果').slice(0, 255), body,
                    interaction: { source: 'agent_goal', runStatus: finalStatus }
                }, trx);
                if (delivery) deliveries.push(delivery);
            }
            if (monitor && deliveries.length) {
                await trx.execute('UPDATE agent_goals SET last_result_digest = ?, updated_at = ? WHERE id = ?', [digest, getBeijingTimestamp(), goal.id]);
            }
        }
        await trx.execute(`UPDATE agent_runs SET metadata = metadata || '{"goalDeliveryPending":false}'::jsonb WHERE id = ?`, [run.id]);
        return deliveries;
    });
}

async function recoverGoalRunDeliveries(limit = 20) {
    const terminal = [...require('./agent-runtime/state-machine').TERMINAL_STATUSES].filter(status => status !== 'deleted');
    const pending = await query(`SELECT id, status FROM agent_runs WHERE deleted_at IS NULL AND status = ANY(?::text[])
        AND metadata->>'source' = 'goal' AND metadata->>'goalDeliveryPending' = 'true' ORDER BY updated_at, id LIMIT ?`, [terminal, limit]);
    for (const run of pending) {
        try { await deliverGoalRunResult(run.id, run.status); }
        catch (error) { require('../logger').logger.warn({ runId: run.id, code: error.code }, '持续目标交付仍待补发'); }
    }
}

/**
 * 预览只创建一次受治理的普通 Run，不写入 agent_goals，也不领取/推进触发器水位线。
 * 用户可先审阅真实工具、审批和结果，再决定是否保存为持续目标。
 */
async function previewAgentGoal(user, body = {}) {
    const trigger = body.triggerSpec || body.trigger_spec || {};
    const data = normalizeGoalInput({ ...body, status: 'paused', triggerSpec: trigger.type === 'webhook'
        ? { ...trigger, token: generateGoalToken() } : trigger });
    if (data.triggerSpec.type === 'timer') computeNextGoalRun(data.triggerSpec, new Date(), data.authorizationSpec.timezone);
    await assertGoalSource(data.triggerSpec, user, resolveDatabaseTools);
    const run = ensureCreateRun();
    const auth = data.authorizationSpec;
    await assertGoalModel(user, auth, { execute: true });
    const budget = data.budgetSpec;
    const previewId = `goal_preview_${crypto.randomUUID()}`;
    return await run({
        user,
        goal: data.goal,
        title: `预览：${data.title}`.slice(0, 160),
        modelId: auth.modelId || body.modelId || body.model_id || null,
        modelRouter: auth.modelRouter || 'fixed',
        runMode: 'standard',
        toolPolicy: auth.toolPolicy,
        toolAllowlist: auth.toolAllowlist,
        approvalPolicy: auth.approvalPolicy,
        networkPolicy: auth.networkPolicy,
        maxSteps: budget.maxSteps,
        maxTokenBudget: budget.maxTokenBudget,
        dedupeKey: `goal-preview:${user.id}:${previewId}`,
        metadata: {
            source: 'goal_preview',
            goalPreview: {
                id: previewId,
                triggerSpec: data.triggerSpec,
                authorizationSpec: auth,
                budgetSpec: budget,
                cooldownSeconds: data.cooldownSeconds,
                maxFailures: data.maxFailures
            }
        },
        contextConfig: { mode: 'none', notes: '这是持续目标的单次预览；不会创建、启用或修改任何调度。' }
    });
}

async function pollFileGoal(row, user) {
    const trigger = parseJson(row.trigger_spec, {});
    const directory = await goalDirectory(trigger.directory, user);
    const entries = await scanFileBatch(directory, { cursor: trigger.watermark, extensions: trigger.extensions, limit: 100 });
    const created = [];
    let cursor = '';
    try {
        for (const entry of entries) {
            cursor = entry.name;
            const filePath = path.join(directory, entry.name);
            let stat;
            try { stat = await fs.promises.stat(filePath); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
            if (Date.now() - stat.mtimeMs < Number(trigger.stableSeconds || 5) * 1000) continue;
            const fingerprint = `${entry.name}:${stat.size}:${stat.mtimeMs}`;
            const key = `goal:${row.id}:file:${crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 32)}`;
            const run = await runAgentGoalNow(row, user, { triggerType: 'file', claimToken: row.claim_token, triggerKey: key, metadata: { [trigger.inputName || 'filePath']: filePath, fileName: entry.name, fileSize: stat.size, modifiedAt: getBeijingTimestamp(new Date(stat.mtimeMs)) } });
            if (!run?.deduped) {
                created.push(run);
                if (row.goal_kind === 'goal') break;
            }
        }
    } finally {
        if (cursor) await execute("UPDATE agent_goals SET trigger_spec = jsonb_set(trigger_spec, '{watermark}', to_jsonb(?::text)), updated_at = ?::timestamptz WHERE id = ? AND claim_token = ? AND version = ? AND status = 'active' AND claim_expires_at > clock_timestamp()", [cursor, getBeijingTimestamp(), row.id, row.claim_token, row.version]);
    }
    return created;
}

async function pollDatabaseGoal(row, user) {
    if (typeof goalDataRunner !== 'function') throw invalid('数据库查询服务不可用，请稍后重试。', 503);
    const trigger = parseJson(row.trigger_spec, {});
    const watermark = String(trigger.watermark || '');
    const { renderWatermarkSql } = require('./database-mcp/sql-governance');
    const sql = renderWatermarkSql(trigger.query, watermark);
    const result = await goalDataRunner(trigger.connectionId, sql, user);
    const rows = Array.isArray(result?.rows) ? result.rows : Array.isArray(result) ? result : Array.isArray(result?.structuredContent?.rows) ? result.structuredContent.rows : [];
    if (!rows.length) return [];
    if (rows.some(item => !String(item?.[trigger.watermarkField] ?? '').trim())) throw invalid('查询结果缺少有效水位字段，请检查增量查询。');
    if (Buffer.byteLength(JSON.stringify(rows)) > 63 * 1024) throw invalid('本次监控数据超过容量，请缩小查询批次。');
    const nextWatermark = selectNextWatermark(rows.map(item => item?.[trigger.watermarkField]), watermark);
    const key = `goal:${row.id}:database:${crypto.createHash('sha256').update(`${nextWatermark}:${rows.length}`).digest('hex').slice(0, 32)}`;
    const run = await runAgentGoalNow(row, user, { triggerType: 'database', claimToken: row.claim_token, triggerKey: key, metadata: { [trigger.inputName || 'rows']: rows, watermark: nextWatermark, rowCount: rows.length } });
    if (!run?.id) throw invalid('来源批次尚未接纳，请稍后重试。', 409);
    trigger.watermark = nextWatermark;
    const changed = await execute('UPDATE agent_goals SET trigger_spec = ?, updated_at = ?::timestamptz WHERE id = ? AND claim_token = ? AND version = ? AND claim_expires_at > NOW()', [JSON.stringify(trigger), getBeijingTimestamp(), row.id, row.claim_token || null, row.version]);
    if (changed !== 1) throw invalid('来源批次已接纳，但水位提交未确认，请稍后重试。', 409);
    return run.deduped ? [] : [run];
}

async function runDueAgentGoals(limit = 20) {
    const due = await query(`
        SELECT g.*, u.username, u.nickname, u.unit, u.role, g.next_run_at::text AS scheduled_at
        FROM agent_goals g JOIN users u ON u.id = g.user_id
        WHERE g.status = 'active' AND g.next_run_at IS NOT NULL AND g.next_run_at <= NOW()
          AND u.deleted_at IS NULL AND COALESCE(u.status, 'active') != 'disabled'
          AND (g.claim_token IS NULL OR g.claim_expires_at IS NULL OR g.claim_expires_at <= NOW())
        ORDER BY g.next_run_at ASC LIMIT ?
    `, [Math.max(1, Math.min(Number.parseInt(limit, 10) || 20, 100))]);
    const created = [];
    for (const row of due) {
        const claimToken = crypto.randomUUID();
        if (!(await claimAgentGoal(row.id, claimToken, row.version, row.scheduled_at))) continue;

        // 只有拿到 claim_token 的实例可以推进水位线、下次执行时间和失败熔断状态。
        // Agent Run 的 dedupe key 仍保留，作为第二道幂等保护。
        const claimedRow = { ...row, claim_token: claimToken };
        const stopClaimRenewal = startGoalClaimRenewal(row.id, claimToken);
        const trigger = parseJson(row.trigger_spec, {});
        const user = { id: row.user_id, username: row.username, nickname: row.nickname, unit: row.unit, role: row.role, tenant_id: row.tenant_id };
        const scheduledFor = String(row.next_run_at || '');
        try {
            const triggerType = trigger.type || 'timer';
            if (triggerType === 'file' || triggerType === 'database') {
                const poll = triggerType === 'file' ? pollFileGoal : pollDatabaseGoal;
                created.push(...await poll(claimedRow, user));
                await finishPoll(claimedRow, computeNextGoalRun(trigger));
                continue;
            }
            const nextRunAt = computeNextGoalRun(trigger, new Date(), row.authorization_spec?.timezone);
            const run = await runAgentGoalNow(claimedRow, user, { triggerType: 'timer', scheduledFor, claimToken,
                triggerKey: `goal:${row.id}:${scheduledFor}`, nextRunAt });
            if (run.deduped) await finishPoll(claimedRow, nextRunAt);
            else created.push(run);
        } catch (error) {
            if (error.code === 'GOAL_OCCURRENCE_CHANGED') continue;
            if (error.code === 'AGENT_GOAL_ALREADY_RUNNING') {
                await finishPoll(claimedRow, getBeijingTimestamp(new Date(Date.now() + 60000)));
                continue;
            }
            const failureCount = Number(row.dispatch_failures || 0) + 1;
            const paused = failureCount >= Number(row.max_failures || 5);
            const changed = await execute(`UPDATE agent_goals SET dispatch_failures = ?, status = CASE WHEN ? THEN 'paused' ELSE status END,
                next_run_at = CASE WHEN ? THEN NULL ELSE clock_timestamp() + INTERVAL '1 minute' END,
                paused_at = CASE WHEN ? THEN clock_timestamp() ELSE paused_at END, last_error = ?, updated_at = clock_timestamp()
                WHERE id = ? AND claim_token = ? AND version = ? AND status = 'active' AND claim_expires_at > clock_timestamp()
                  AND next_run_at = ?::timestamptz`,
            [failureCount, paused, paused, paused, String(error.message || '目标调度失败').slice(0, 1000), row.id, claimToken, row.version, row.scheduled_at]);
            if (changed) {
                try { await createAgentNotificationCallback(row.user_id, null, paused ? 'error' : 'warning',
                    paused ? '持续目标已暂停' : '持续目标调度失败', row.title + '，' + error.message, { inboxOnly: true }); } catch (_) {}
            }
        } finally {
            stopClaimRenewal();
            await execute('UPDATE agent_goals SET claim_token = NULL, claim_expires_at = NULL, updated_at = ?::timestamptz WHERE id = ? AND claim_token = ?', [getBeijingTimestamp(), row.id, claimToken]);
        }
    }
    return created;
}

const recentGoalWebhookSignatures = new Map();
const MAX_GOAL_WEBHOOK_REPLAY_ENTRIES = 2000;

function parseGoalWebhookTimestampMs(rawTimestamp) {
    const text = String(rawTimestamp ?? '').trim();
    if (!text) return Number.NaN;
    if (/^\d+$/.test(text)) {
        const numeric = Number(text);
        if (!Number.isFinite(numeric)) return Number.NaN;
        // 与工作流触发器对齐：10 位秒级时间戳转毫秒，13 位毫秒级时间戳直接使用。
        return numeric < 1e12 ? numeric * 1000 : numeric;
    }
    return Date.parse(text);
}

function recordGoalWebhookSignatureOnce(key, ttlMs, now) {
    for (const [entryKey, expiresAt] of recentGoalWebhookSignatures) {
        if (expiresAt <= now) recentGoalWebhookSignatures.delete(entryKey);
    }
    if (recentGoalWebhookSignatures.has(key)) return false;
    while (recentGoalWebhookSignatures.size >= MAX_GOAL_WEBHOOK_REPLAY_ENTRIES) {
        const oldestKey = recentGoalWebhookSignatures.keys().next().value;
        if (oldestKey === undefined) break;
        recentGoalWebhookSignatures.delete(oldestKey);
    }
    recentGoalWebhookSignatures.set(key, now + Math.max(1000, ttlMs));
    return true;
}

async function dispatchAgentGoalWebhook(token, payload = {}, meta = {}) {
    const tokenHash = hashGoalToken(token);
    const row = await queryOne("SELECT * FROM agent_goals WHERE status = 'active' AND trigger_spec->>'type' = 'webhook' AND trigger_spec->>'tokenHash' = ?", [tokenHash]);
    if (!row) return null;
    const trigger = parseJson(row.trigger_spec, {});
    const now = Date.now();
    const windowMs = Math.max(1, Number(trigger.replayWindowSeconds || 300)) * 1000;
    if (Array.isArray(trigger.sourceAllowlist) && trigger.sourceAllowlist.length > 0) {
        const normalizedSourceIp = normalizeIpAddress(meta.sourceIp || '');
        const allowedIps = new Set(trigger.sourceAllowlist.map(item => normalizeIpAddress(item)).filter(Boolean));
        if (!normalizedSourceIp || !allowedIps.has(normalizedSourceIp)) return null;
    }
    const rawTimestamp = String(meta.timestamp ?? '').trim();
    if (trigger.requireSignature && !rawTimestamp) return null;
    if (rawTimestamp) {
        const eventTime = parseGoalWebhookTimestampMs(rawTimestamp);
        if (!Number.isFinite(eventTime) || Math.abs(now - eventTime) > windowMs) return null;
    }
    if (trigger.requireSignature) {
        const provided = String(meta.signature || '').trim().replace(/^sha256=/i, '');
        if (!/^[0-9a-f]{64}$/i.test(provided)) return null;
        const expected = crypto.createHmac('sha256', String(token)).update(`${rawTimestamp}.${JSON.stringify(payload)}`).digest('hex');
        if (!crypto.timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'))) return null;
        const replayKey = `${row.id}:${rawTimestamp}:${provided.toLowerCase()}`;
        if (!recordGoalWebhookSignatureOnce(replayKey, windowMs, now)) return null;
    }
    const dedupeValue = trigger.dedupePath ? readByPath(payload, trigger.dedupePath) : meta.idempotencyKey;
    const triggerKey = dedupeValue ? `goal:${row.id}:webhook:${String(dedupeValue).slice(0, 160)}` : `goal:${row.id}:webhook:${crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32)}`;
    const user = await queryOne("SELECT id, username, nickname, unit, role FROM users WHERE id = ? AND deleted_at IS NULL AND COALESCE(status, 'active') != 'disabled'", [row.user_id]);
    if (!user) return null;
    const inputs = {};
    Object.entries(trigger.inputMapping || {}).forEach(([key, pathText]) => {
        const value = readByPath(payload, pathText);
        if (value !== undefined) inputs[key] = value;
    });
    if (!Object.keys(inputs).length) inputs.payload = payload;
    const run = await runAgentGoalNow(row, user, { triggerType: 'webhook', triggerKey, metadata: inputs });
    return { runId: run.id, goalId: row.id, goalTitle: row.title };
}

async function recordAgentGoalRunOutcome(runId, outcome) {
    return await transaction(async trx => {
        const run = await trx.queryOne("SELECT id, user_id, status, error_message, metadata FROM agent_runs WHERE id = ? AND metadata->>'goalId' IS NOT NULL FOR UPDATE", [String(runId || '')]);
        if (!run) return null;
        const metadata = parseJson(run.metadata, {});
        const goal = await trx.queryOne('SELECT * FROM agent_goals WHERE id = ? AND user_id = ? FOR UPDATE', [metadata.goalId, run.user_id]);
        // 旧版本、已暂停目标和重复回执不得完成新目标或重复增加失败次数。
        if (!goal || goal.status !== 'active' || Number(metadata.goalVersion) !== Number(goal.version)
            || !['completed', 'completed_with_errors', 'partial', 'failed', 'error', 'cancelled'].includes(run.status) || metadata.goalOutcomeRecorded === true) return { stale: true, goalId: metadata.goalId };
        const verification = await trx.queryOne('SELECT outcome_status FROM agent_verifications WHERE run_id = ? AND user_id = ?', [run.id, run.user_id]);
        const success = String(outcome || '') === 'success' && run.status === 'completed' && verification?.outcome_status === 'verified';
        const failures = success ? 0 : Number(goal.failure_count || 0) + 1;
        const paused = !success && failures >= Number(goal.max_failures || 5);
        const completedGoal = success && String(goal.goal_kind || '') === 'goal';
        const now = getBeijingTimestamp();
        await trx.execute(`UPDATE agent_goals SET failure_count = ?,
            status = CASE WHEN ? THEN 'completed' WHEN ? THEN 'paused' ELSE status END,
            next_run_at = CASE WHEN ? THEN NULL ELSE next_run_at END,
            ended_at = CASE WHEN ? THEN ?::timestamptz ELSE ended_at END,
            paused_at = CASE WHEN ? THEN ?::timestamptz ELSE paused_at END,
            last_error = ?, updated_at = ?::timestamptz WHERE id = ?`,
        [failures, completedGoal, paused, completedGoal || paused, completedGoal, now, paused, now,
            success ? '' : String(run.error_message || '本次运行未通过验收，请查看运行记录。').slice(0, 1000), now, goal.id]);
        await trx.execute("UPDATE agent_runs SET metadata = COALESCE(metadata, '{}'::jsonb) || ?::jsonb WHERE id = ?", [JSON.stringify({ goalOutcomeRecorded: true }), run.id]);
        return { goalId: goal.id, failureCount: failures, paused };
    });
}

module.exports = {
    GOAL_STATUSES,
    GOAL_TRIGGER_TYPES,
    claimAgentGoal,
    configureAgentGoals,
    createAgentGoal,
    deliverGoalRunResult,
    recoverGoalRunDeliveries,
    dispatchAgentGoalWebhook,
    generateGoalToken,
    getAgentGoal,
    hashGoalToken,
    listAgentGoals,
    normalizeGoalInput,
    normalizeTriggerSpec,
    previewAgentGoal,
    recordAgentGoalRunOutcome,
    runAgentGoalNow,
    runDueAgentGoals,
    setAgentGoalStatus,
    updateAgentGoal
};
