/**
 * 持久化桌面连接器：为本机工具提供设备签名、显式设备绑定与任务租约。
 * 不保存本机绝对路径；实际路径始终只留在桌面端已有授权存储中。
 */
const crypto = require('crypto');
const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { createQueueRunner } = require('./queue-runner');
const { assertTenantContext } = require('./agent-tenant-context');
const { isDeviceOnline, loadActiveDevice, normalizeDeviceId } = require('./agent-local-devices');
const { getLocalDeviceMcpServerTypeForTool } = require('./local-device-mcp');
const { isLocalBrowserConnectorTool, normalizeLocalBrowserGrant, normalizeLocalBrowserTask } = require('./local-browser-connector-tools');
const { isLocalWorkspaceConnectorTool, normalizeWorkspaceGrant, normalizeWorkspaceTask, requiresWorkspaceGrant } = require('./local-workspace-connector-tools');
const { isLocalDesktopControlTool, normalizeDesktopControlGrant, normalizeDesktopControlTask } = require('./local-desktop-control-tools');
const { browserActions, requiresInteractiveGrant } = require('./local-interactive-tools');
const { blenderDefinitions, blenderGrant, normalizeBlenderTask } = require('./local-blender-tools');
const stillTasks = require('./blender-still-tasks');
const projects = require('./workspace-project-bindings');
const { verifyExecutionGrant } = require('./agent-execution-grant');
const { consumeExecutionGrant } = require('./agent-execution-grant-ledger');

const GRANT_TYPES = Object.freeze(['local_database', 'local_report_dir', 'local_browser', 'local_blender', 'local_workspace', 'local_desktop_control']);
const CONNECTOR_LEASE_SECONDS = 60;
const CONNECTOR_TASK_TTL_SECONDS = 120;
const LOCAL_BROWSER_TASK_TTL_SECONDS = 10 * 60;
const CONNECTOR_MAX_ATTEMPTS = 3;

function connectorError(message, code = 'LOCAL_CONNECTOR_INVALID', status = 400) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    error.statusCode = status;
    error.expose = true;
    return error;
}

function hash(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function parseJson(value, fallback = {}) { try { return typeof value === 'object' ? value : JSON.parse(String(value || '')); } catch (_) { return fallback; } }
function grantTypeForTool(toolName) {
    if (blenderDefinitions().some(item => item.name === toolName)) return 'local_blender';
    if (isLocalBrowserConnectorTool(toolName)) return 'local_browser';
    if (isLocalWorkspaceConnectorTool(toolName)) return 'local_workspace';
    if (isLocalDesktopControlTool(toolName)) return 'local_desktop_control';
    const serverType = getLocalDeviceMcpServerTypeForTool(toolName);
    return serverType === 'database' ? 'local_database' : serverType === 'reports' ? 'local_report_dir' : '';
}
function normalizeConnectorGrants(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    return GRANT_TYPES.map(grantType => {
        const item = source[grantType] && typeof source[grantType] === 'object' ? source[grantType] : {};
        const browser = grantType === 'local_browser' ? normalizeLocalBrowserGrant(item) : null;
        const blender = grantType === 'local_blender' ? blenderGrant(item) : null;
        const workspace = grantType === 'local_workspace' ? normalizeWorkspaceGrant(item) : null;
        const desktopControl = grantType === 'local_desktop_control' ? normalizeDesktopControlGrant(item) : null;
        return {
            grantType,
            authorized: item.authorized === true && (grantType !== 'local_blender' || !!blender) && (grantType !== 'local_browser' || browser.browsers.length > 0),
            pathHint: String(item.pathHint || '').slice(0, 255),
            label: String(item.label || '').slice(0, 255),
            metadata: blender || browser || workspace || desktopControl || {}
        };
    });
}
function connectorHeartbeatPayload({ nonce, deviceId, grants }) {
    const timed = grants?.local_workspace?.automaticAuthorization;
    const caps = grants?.local_blender?.renderCaps;
    return `connector:${nonce}:${deviceId}` + (timed ? ':' + JSON.stringify(timed) : '') + (caps ? ':' + JSON.stringify(caps) : '');
}
function connectorClaimPayload({ nonce, deviceId, browserRuns }) {
    const base = 'connector-claim:' + nonce + ':' + deviceId;
    if (browserRuns === undefined) return base;
    if (!Array.isArray(browserRuns) || browserRuns.length > 4 ||
        !browserRuns.every(id => typeof id === 'string' && /^[\w.-]{1,160}$/.test(id))) {
        throw connectorError('请刷新本机浏览器任务。');
    }
    return base + ':' + JSON.stringify(browserRuns);
}
function connectorResultPayload({ nonce, deviceId, taskId, claimToken, renderStage, result }) {
    const suffix = result?.renderParameterDigest ? ':' + require('./agent-approval-grants').approvalInputHash(result)
        : renderStage ? ':' + renderStage : '';
    return `connector-result:${nonce}:${deviceId}:${taskId}:${claimToken}` + suffix;
}

async function heartbeatConnector(user, input = {}) {
    const tenant = await assertTenantContext(user);
    const deviceId = normalizeDeviceId(input.deviceId);
    await loadActiveDevice(user.id, deviceId);
    const now = getBeijingTimestamp();
    const grants = normalizeConnectorGrants(input.grants);
    const workspace = grants.find(item => item.grantType === 'local_workspace');
    const timed = workspace?.authorized && workspace.metadata.automaticAuthorization;
    let automaticAccepted = false;
    if (timed || require('./workspace-auto-authorization').eligible(user.id)) {
        automaticAccepted = await require('../repositories/workspace-authorizations').synchronize(user, deviceId, timed || null);
        if (!automaticAccepted) delete workspace.metadata.automaticAuthorization;
    }
    let grantsChanged = false;
    for (const grant of grants) {
        if (grant.authorized) {
            // 同一条语句内区分续期与实际授权变更。重复心跳仍刷新在线时间。
            const metadata = JSON.stringify(grant.metadata || {});
            const changed = await execute(`
                WITH renewed AS (
                    UPDATE agent_local_connector_grants SET last_attested_at = ?, updated_at = ?
                    WHERE device_id = ? AND grant_type = ? AND tenant_id = ? AND user_id = ?
                      AND revoked_at IS NULL AND path_hint = ? AND label = ? AND metadata_json = ?::jsonb
                    RETURNING id
                )
                INSERT INTO agent_local_connector_grants (id, device_id, tenant_id, user_id, grant_type, path_hint, label, metadata_json, revoked_at, last_attested_at, created_at, updated_at)
                SELECT ?, ?, ?, ?, ?, ?, ?, ?::jsonb, NULL, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM renewed)
                ON CONFLICT(device_id, grant_type) DO UPDATE SET
                    tenant_id = EXCLUDED.tenant_id, user_id = EXCLUDED.user_id, path_hint = EXCLUDED.path_hint,
                    label = EXCLUDED.label, metadata_json = EXCLUDED.metadata_json, revoked_at = NULL,
                    last_attested_at = EXCLUDED.last_attested_at, updated_at = EXCLUDED.updated_at
            `, [now, now, deviceId, grant.grantType, tenant.tenantId, user.id, grant.pathHint, grant.label, metadata,
                crypto.randomBytes(20).toString('hex'), deviceId, tenant.tenantId, user.id, grant.grantType, grant.pathHint, grant.label, metadata, now, now, now]);
            if (changed) grantsChanged = true;
        } else {
            const revoked = await execute(`UPDATE agent_local_connector_grants SET revoked_at = ?, updated_at = ? WHERE device_id = ? AND grant_type = ? AND revoked_at IS NULL`, [now, now, deviceId, grant.grantType]);
            if (revoked) grantsChanged = true;
        }
    }
    return { deviceId, grantsChanged, ...(timed ? { automaticAccepted } : {}), grants: grants.filter(item => item.authorized).map(item => ({ type: item.grantType, pathHint: item.pathHint, label: item.label })) };
}

async function listConnectorDevices(user) {
    const tenant = await assertTenantContext(user);
    const rows = await query(`
        SELECT d.device_id, d.device_name, d.provider, d.status, d.revoked_at, d.last_seen_at, g.grant_type, g.path_hint, g.label, g.metadata_json
        FROM agent_local_devices d
        JOIN agent_local_connector_grants g ON g.device_id = d.device_id
        WHERE d.user_id = ? AND d.tenant_id = ? AND d.status = 'active' AND d.revoked_at IS NULL
          AND g.tenant_id = ? AND g.revoked_at IS NULL
        ORDER BY d.last_seen_at DESC
    `, [user.id, tenant.tenantId, tenant.tenantId]);
    const grouped = new Map();
    const browserKey = require('./request-context').getRequestContext().helperBrowserKey || '';
    const helperDevices = new Set((await require('../repositories/web-local-helper').visible(user.id,browserKey)).map(pair => pair.device_id));
    rows.forEach(row => {
        if (!isDeviceOnline(row)) return;
        if (row.provider === 'web-helper' && !helperDevices.has(row.device_id)) return;
        if (!grouped.has(row.device_id)) grouped.set(row.device_id, { deviceId: row.device_id, deviceName: row.device_name, provider: row.provider, lastSeenAt: row.last_seen_at, grants: {} });
        const grant = { authorized: true, pathHint: row.path_hint, label: row.label };
        if (row.grant_type === 'local_browser') Object.assign(grant, normalizeLocalBrowserGrant(parseJson(row.metadata_json, {})));
        if (row.grant_type === 'local_blender') Object.assign(grant, blenderGrant(parseJson(row.metadata_json, {})));
        if (row.grant_type === 'local_workspace') Object.assign(grant, normalizeWorkspaceGrant(parseJson(row.metadata_json, {})));
        if (row.grant_type === 'local_desktop_control') Object.assign(grant, normalizeDesktopControlGrant(parseJson(row.metadata_json, {})));
        grouped.get(row.device_id).grants[row.grant_type] = grant;
    });
    return [...grouped.values()];
}

async function getConnectorGrant(user, deviceId, grantType, executor = { queryOne }) {
    const tenant = await assertTenantContext(user);
    return await executor.queryOne(`
        SELECT * FROM agent_local_connector_grants
        WHERE device_id = ? AND tenant_id = ? AND user_id = ? AND grant_type = ? AND revoked_at IS NULL FOR SHARE
    `, [deviceId, tenant.tenantId, user.id, grantType]);
}

async function resolveConnectorDeviceId(user, requestedDeviceId, grantType) {
    const rawDeviceId = String(requestedDeviceId || '').trim();
    const explicit = rawDeviceId ? normalizeDeviceId(rawDeviceId) : '';
    if (explicit) return explicit;
    const candidates = (await listConnectorDevices(user))
        .filter(device => device?.grants?.[grantType]?.authorized === true)
        .map(device => String(device.deviceId || ''))
        .filter(Boolean);
    if (candidates.length === 1) return candidates[0];
    if (!candidates.length) throw connectorError('当前没有在线且已授权的本机设备。', 'LOCAL_CONNECTOR_GRANT_REQUIRED', 403);
    throw connectorError('存在多个本机设备，请在工具调用中明确选择 deviceId。', 'LOCAL_CONNECTOR_DEVICE_REQUIRED', 409);
}

async function resolveConnectorDeviceForTool(user, toolName, input = {}, grantType) {
    if (grantType !== 'local_browser') return resolveConnectorDeviceId(user, input.deviceId || input.device_id, grantType);
    const rawDeviceId = String(input.deviceId || input.device_id || '').trim();
    const explicit = rawDeviceId ? normalizeDeviceId(rawDeviceId) : '';
    if (explicit) return explicit;
    const browserId = String(input.browserId || input.browser_id || '').trim();
    if (browserId) {
        const candidates = (await listConnectorDevices(user))
            .filter(device => device?.grants?.local_browser?.authorized === true)
            .filter(device => (device.grants.local_browser?.browsers || []).some(browser => String(browser?.id || '') === browserId));
        if (candidates.length === 1) return String(candidates[0].deviceId);
        if (candidates.length > 1) throw connectorError('该浏览器标识对应多个本机设备，请明确选择 deviceId。', 'LOCAL_CONNECTOR_DEVICE_REQUIRED', 409);
    }
    return resolveConnectorDeviceId(user, '', grantType);
}

function requiresConnectorExecutionGrant(toolName) {
    return requiresWorkspaceGrant(toolName) || requiresInteractiveGrant(toolName);
}

async function consumeConnectorExecutionGrant(toolName, input, user, options = {}, deps = {}) {
    if (!requiresConnectorExecutionGrant(toolName)) return null;
    const token = String(options.executionGrant || '').trim();
    if (!token) throw connectorError('本机写操作缺少一次性执行授权，请通过任务审批后继续。', 'AGENT_EXECUTION_GRANT_REQUIRED', 403);
    const expected = options.executionGrantExpected && typeof options.executionGrantExpected === 'object' ? options.executionGrantExpected : {};
    const verifyGrant = deps.verifyExecutionGrant || verifyExecutionGrant;
    const consumeGrant = deps.consumeExecutionGrant || consumeExecutionGrant;
    let verified;
    try {
        verified = verifyGrant(token, { ...expected,
            ...(requiresInteractiveGrant(toolName) ? { runId: options.workspaceRunId } : {}), tool: 'mcp.0.' + toolName, userId: user?.id, input });
    } catch (error) {
        throw connectorError(error.message || '本机操作的执行授权无效。', error.code || 'AGENT_EXECUTION_GRANT_INVALID', error.status || 403);
    }
    try {
        await consumeGrant({
            token,
            payload: verified.payload,
            consumer: `local-connector:${process.pid}`
        });
    } catch (error) {
        throw connectorError(error.message || '本机执行授权账本校验失败。', error.code || 'AGENT_EXECUTION_GRANT_UNAVAILABLE', error.status || 403);
    }
    return verified.payload.approvalKey ? { ...verified.summary, approvalKey: verified.payload.approvalKey } : verified.summary;
}

// 只沿同账号的真实续跑关系回溯，避免普通重跑、子任务或模型传入的标识继承写权限。
async function workspaceOwner(user, deviceId, runId, projectId, task, approvalKey) {
    if (!runId) return '';
    const { getRunForUser } = require('../repositories/agent-runs');
    const seen = new Set();
    while (seen.size < 128 && !seen.has(runId)) {
        seen.add(runId);
        const row = await getRunForUser(runId, user.id);
        if (!row) break;
        const metadata = parseJson(row.metadata) || {};
        await projects.bindRun(row, metadata, user, deviceId, projectId, queryOne);
        if (metadata.workspaceTurn) {
            const target = metadata.workspaceTarget;
            await projects.requireTarget(user, target);
            if (target.activationId !== task.workspaceActivationId || !require('./workspace-turn-policy').permitted(metadata, 'mcp.0.' + task.action, { ...task, deviceId })) throw projects.changed();
            task.workspaceTurnRevision = metadata.taskContract.revision;
            task.workspaceSession = row.session_id;
            task.workspaceActor = Number(user.id);
            task.workspaceDevice = deviceId;
            if (task.action === 'workspace.patch') {
                const { testsOnly, testSubject, allowedPaths, deniedPaths } = metadata.workspaceTurn;
                task.workspacePaths = { testsOnly, testSubject, allowedPaths, deniedPaths };
            }
            const timed = metadata.approvalGrants?.find(item => item.source === 'workspace_timed' && item.key === approvalKey);
            if (timed) {
                if (timed.consumedAt || timed.revision !== task.workspaceTurnRevision || !await require('./workspace-approval-scope')
                    .approvedScope(row, metadata, 'mcp.0.' + task.action, task, timed.authorizationId)) throw projects.changed();
                task.automaticId = timed.authorizationId;
            }
            const scope = metadata.workspaceTurn;
            if (scope.originId) {
                const origin = await require('./workspace-turns').resolveOrigin(user, row.session_id, target, scope.worktreeName);
                if (origin !== scope.originId) throw projects.changed();
                return projects.ownerKey(user, deviceId, { id: origin }, {});
            }
        }
        if (row.parent_run_id && row.parent_run_id === metadata.resumedFromRunId && row.parent_run_id === metadata.resumeContext?.sourceRunId) {
            runId = row.parent_run_id;
            continue;
        }
        return projects.ownerKey(user, deviceId, row, metadata);
    }
    throw connectorError('任务不存在或续跑关系不可用，请重新核对授权。', 'LOCAL_WORKSPACE_RUN_REQUIRED', 403);
}

async function createConnectorTask(toolName, input = {}, user, options = {}) {
    const grantType = grantTypeForTool(toolName);
    if (!grantType) throw connectorError('不支持的本机连接器工具。', 'LOCAL_CONNECTOR_TOOL_INVALID');
    if (grantType === 'local_workspace') await projects.assertEnabled();
    const deviceId = await resolveConnectorDeviceForTool(user, toolName, input, grantType);
    const device = await loadActiveDevice(user.id, deviceId);
    if (device.provider === 'web-helper' && !await require('../repositories/web-local-helper').activeDevice(user.id,require('./request-context').getRequestContext().helperBrowserKey || '',deviceId)) throw connectorError('当前浏览器没有绑定此本机助手，请重新配对。','LOCAL_HELPER_BINDING_REQUIRED',403);
    if (!isDeviceOnline(device)) throw connectorError('目标本机设备已离线，请在当前电脑启动助手后重试。', 'LOCAL_CONNECTOR_DEVICE_OFFLINE', 409);
    const grant = await getConnectorGrant(user, deviceId, grantType);
    if (!grant) throw connectorError('指定设备未授权该本机资源。', 'LOCAL_CONNECTOR_GRANT_REQUIRED', 403);
    const tenant = await assertTenantContext(user);
    const interactive = grantType === 'local_blender' || grantType === 'local_browser'
        && (browserActions.includes(toolName) || input.sessionId !== undefined || input.tabId !== undefined || requiresInteractiveGrant(toolName));
    if (interactive && (!input.deviceId || !options.workspaceRunId || grantType === 'local_browser' && !input.browserId)) {
        throw connectorError('请通过显式任务选择已授权设备及应用。', 'LOCAL_INTERACTIVE_TASK_REQUIRED', 403);
    }
    const safeInput = grantType === 'local_blender'
        ? normalizeBlenderTask(toolName, input, parseJson(grant.metadata_json, {}))
        : grantType === 'local_browser'
        ? await normalizeLocalBrowserTask(toolName, input, parseJson(grant.metadata_json, {}))
        : grantType === 'local_workspace'
            ? normalizeWorkspaceTask(toolName, input, parseJson(grant.metadata_json, {}))
            : grantType === 'local_desktop_control'
                ? normalizeDesktopControlTask(toolName, input, parseJson(grant.metadata_json, {}))
            : { ...(input || {}) };
    if (interactive) {
        if (!safeInput.activationId) throw connectorError('请升级桌面客户端并重新同步授权。', 'LOCAL_INTERACTIVE_VERSION_REQUIRED', 409);
        // 实时目录校验与设备入队之间也可能发生撤权和重新授权。
        if (options.localActivations !== undefined && (!Array.isArray(options.localActivations)
            || !options.localActivations.some(item => Array.isArray(item) && item[0] === deviceId && item[1] === safeInput.activationId))) {
            throw connectorError('本机授权已变化，请刷新设备并重新确认操作。', 'AGENT_APPROVAL_STALE', 409);
        }
        safeInput.runId = options.workspaceRunId;
        safeInput.sessionOwner = hash(JSON.stringify([tenant.tenantId, user.id, deviceId, options.workspaceRunId, safeInput.activationId]));
    } else if (grantType === 'local_desktop_control') {
        const desktopMeta = normalizeDesktopControlGrant(parseJson(grant.metadata_json, {}));
        if (desktopMeta.activationId) {
            if (options.localActivations !== undefined && (!Array.isArray(options.localActivations)
                || !options.localActivations.some(item => Array.isArray(item) && item[0] === deviceId && item[1] === desktopMeta.activationId))) {
                throw connectorError('本机授权已变化，请刷新设备并重新确认操作。', 'AGENT_APPROVAL_STALE', 409);
            }
            safeInput.activationId = desktopMeta.activationId;
        }
        if (options.workspaceRunId) safeInput.runId = options.workspaceRunId;
    }
    delete safeInput.deviceId;
    delete safeInput.device_id;
    // 旧桌面会把不含 content 的增量指令当作空文件写入。
    if (toolName === 'workspace.patch' && (!safeInput.worktreeName || parseJson(grant.metadata_json, {}).editVersion !== 2)) {
        throw connectorError('请升级桌面客户端并在 Pivot 创建的隔离工作树内修改代码。', 'LOCAL_WORKSPACE_EDIT_VERSION_REQUIRED', 409);
    }
    if (['workspace.test', 'workspace.install'].includes(toolName) && parseJson(grant.metadata_json, {}).checkVersion !== 2) {
        throw connectorError('请升级完整桌面客户端，配置离线开发镜像并等待设备同步。', 'LOCAL_WORKSPACE_CHECK_VERSION_REQUIRED', 409);
    }
    const executionGrant = await consumeConnectorExecutionGrant(toolName, input, user, options);
    if (grantType === 'local_workspace') {
        if (toolName === 'workspace.inspect' && options.revisionOnly === true) safeInput.revisionOnly = true;
        const workspace = normalizeWorkspaceGrant(parseJson(grant.metadata_json, {}));
        if (executionGrant?.runId || options.workspaceRunId) safeInput.runId = executionGrant?.runId || options.workspaceRunId;
        if (workspace.projectId) {
            safeInput.workspaceProjectId = workspace.projectId;
            safeInput.workspaceActivationId = workspace.activationId;
        }
        const project = workspace.projectVersion === 3;
        if (!project && (['workspace.analyze', 'workspace.git_conflicts', 'workspace.git_sync', 'workspace.git_resolve'].includes(toolName)
            || executionGrant && toolName !== 'workspace.restore_snapshot')) {
            throw connectorError('请升级完整桌面客户端并等待设备同步工程协议。', 'LOCAL_WORKSPACE_PROJECT_VERSION_REQUIRED', 409);
        }
        if (workspace.projectId || safeInput.worktreeName || safeInput.name || toolName === 'workspace.git_merge' || options.workspaceRunId) {
            safeInput.workspaceOwner = await workspaceOwner(user, deviceId, executionGrant?.runId || options.workspaceRunId, workspace.projectId, safeInput, executionGrant?.approvalKey);
        }
        if (toolName === 'workspace.git_merge' || workspace.projectId && ['workspace.git_pr', 'workspace.git_push'].includes(toolName)) {
            if (!options.workspaceDelivery || options.workspaceDelivery.device !== deviceId
                || (options.workspaceDelivery.projectId || '') !== (workspace.projectId || '')
                || (options.workspaceDelivery.activationId || '') !== (workspace.activationId || '') || !safeInput.workspaceOwner
                || (toolName === 'workspace.git_merge' ? safeInput.worktreeName : options.workspaceDelivery.worktreeName !== safeInput.worktreeName)) {
                throw connectorError('只能合并已经独立审查并由用户确认的任务提交。', 'LOCAL_WORKSPACE_DELIVERY_REQUIRED', 403);
            }
            safeInput.delivery = options.workspaceDelivery;
        }
    }
    if (['workspace.test', 'workspace.install'].includes(toolName)) safeInput.resources = executionGrant.resources;
    const id = crypto.randomUUID();
    if (safeInput.workspaceTurnRevision) {
        safeInput.workspaceOperation = id;
        if (options.workspaceCheckpoint) safeInput.workspaceCheckpoint = String(options.workspaceCheckpoint).slice(0, 255);
    }
    const inputJson = JSON.stringify(safeInput);
    const now = getBeijingTimestamp();
    const ttlSeconds = ['local_browser', 'local_blender', 'local_workspace', 'local_desktop_control'].includes(grantType) ? LOCAL_BROWSER_TASK_TTL_SECONDS : CONNECTOR_TASK_TTL_SECONDS;
    const expiresAt = getBeijingTimestamp(new Date(Date.now() + ttlSeconds * 1000));
    if (grantType === 'local_blender' && safeInput.still) {
        await stillTasks.enqueue({ tenantId: tenant.tenantId, userId: user.id, deviceId, toolName, id, inputJson,
            runId: safeInput.runId, digest: hash(inputJson), expiresAt, now }, safeInput, user);
    } else await execute(`
        INSERT INTO agent_local_connector_tasks (id, tenant_id, user_id, device_id, grant_type, tool_name, input_json, input_digest, state, expires_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?, 'pending', ?, ?, ?)
    `, [id, tenant.tenantId, user.id, deviceId, grantType, String(toolName), inputJson, hash(inputJson), expiresAt, now, now]);
    const task = await queryOne('SELECT * FROM agent_local_connector_tasks WHERE id = ?', [id]);
    return task ? { ...task, execution_grant: executionGrant } : null;
}

async function reclaimConnectorTasks() {
    const now = getBeijingTimestamp();
    // 前台操作已被领取后可能已经生效，租约或任务超时不能证明本机动作未执行。
    await execute(`UPDATE agent_local_connector_tasks SET state = 'failed', failure_code = 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN', failure_reason = '本机桌面操作的执行结果无法确认，请先检查目标应用，再决定是否重新操作。', claim_token_hash = NULL, lease_expires_at = NULL, updated_at = ? WHERE state = 'claimed' AND grant_type IN ('local_desktop_control', 'local_browser', 'local_blender', 'local_workspace') AND (lease_expires_at <= ? OR expires_at <= ?)`, [now, now, now]);
    await execute(`UPDATE agent_local_connector_tasks SET state = 'expired', updated_at = ? WHERE state IN ('pending', 'claimed') AND expires_at <= ?`, [now, now]);
    await execute(`UPDATE agent_local_connector_tasks SET state = CASE WHEN attempt_count >= ? THEN 'failed' ELSE 'pending' END, claim_token_hash = NULL, lease_expires_at = NULL, updated_at = ? WHERE state = 'claimed' AND lease_expires_at <= ?`, [CONNECTOR_MAX_ATTEMPTS, now, now]);
}

// 只复用正在执行的全局租约回收。设备校验和领取查询仍按每个请求独立执行。
const connectorRecovery = createQueueRunner(reclaimConnectorTasks);

async function claimConnectorTask(user, input = {}) {
    connectorClaimPayload(input);
    if (!input.browserRuns?.length) return claimNextTask(user, input);
    await loadActiveDevice(user.id, normalizeDeviceId(input.deviceId));
    // 空闲会话与本次领取分开核对。任务进入终态或账号切换后，不再保留原窗口。
    const rows = await query(`
        SELECT id FROM agent_runs WHERE id = ANY(?::text[]) AND user_id = ? AND deleted_at IS NULL
        AND status IN ('queued', 'running', 'planning', 'executing', 'replanning', 'verifying', 'approval_required',
                       'paused', 'needs_input', 'resuming', 'awaiting_commit', 'waiting_approval')
    `, [input.browserRuns, user.id]);
    return { ...await claimNextTask(user, input), liveBrowserRuns: rows.map(row => row.id) };
}

async function claimNextTask(user, input) {
    const tenant = await assertTenantContext(user);
    const deviceId = normalizeDeviceId(input.deviceId);
    await loadActiveDevice(user.id, deviceId);
    await connectorRecovery.drain();
    const now = getBeijingTimestamp();
    const skipChecksSql = input.skipWorkspaceChecks === true
        ? " AND NOT (grant_type = 'local_workspace' AND tool_name IN ('workspace.install', 'workspace.test'))"
        : '';
    const candidate = await queryOne(`
        SELECT * FROM agent_local_connector_tasks
        WHERE tenant_id = ? AND user_id = ? AND device_id = ? AND state = 'pending' AND expires_at > ?${skipChecksSql}
        ORDER BY created_at ASC LIMIT 1
    `, [tenant.tenantId, user.id, deviceId, now]);
    if (!candidate) return { status: 'idle', task: null };
    if (candidate.grant_type === 'local_workspace' && !await projects.workspaceEnabled()) {
        await execute("UPDATE agent_local_connector_tasks SET state = 'failed', failure_code = 'APP_DISABLED', failure_reason = '代码工作区已停用', updated_at = ? WHERE id = ? AND state = 'pending'", [now, candidate.id]);
        return { status: 'idle', task: null };
    }
    if (candidate.grant_type === 'local_workspace' && parseJson(candidate.input_json).workspaceTurnRevision) {
        try { await assertProjectOperation(candidate, user); }
        catch (error) {
            if (!error.status && !error.statusCode) throw error;
            await execute("UPDATE agent_local_connector_tasks SET state = 'failed', failure_code = 'LOCAL_CONNECTOR_RUN_STOPPED', failure_reason = '项目授权或任务要求已变化，请核对后继续。', updated_at = ? WHERE id = ? AND state = 'pending'", [now, candidate.id]);
            return { status: 'idle', task: null };
        }
    }
    const token = crypto.randomBytes(32).toString('hex');
    // 本机浏览器可能需要用户在可见窗口完成登录；使用与任务同级的长租约，
    // 避免登录尚未完成时被 60 秒通用租约错误回收。
    const leaseSeconds = candidate.grant_type === 'local_blender' && parseJson(candidate.input_json).still ? 45
        : ['local_browser', 'local_blender', 'local_workspace', 'local_desktop_control'].includes(candidate.grant_type) ? LOCAL_BROWSER_TASK_TTL_SECONDS : CONNECTOR_LEASE_SECONDS;
    const lease = getBeijingTimestamp(new Date(Date.now() + leaseSeconds * 1000));
    const rows = await query(`
        UPDATE agent_local_connector_tasks
        SET state = 'claimed', attempt_count = attempt_count + 1, claim_token_hash = ?, lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND state = 'pending'
        RETURNING *
    `, [hash(token), lease, now, candidate.id]);
    if (!rows.length) return { status: 'raced', task: null };
    const task = rows[0];
    return { status: 'claimed', claimToken: token, leaseExpiresAt: lease, task: { id: task.id, toolName: task.tool_name, input: parseJson(task.input_json), inputDigest: task.input_digest } };
}

async function assertProjectOperation(task, user) {
    const saved = parseJson(task.input_json);
    const fresh = await require('../repositories/chat-conversation-turns').currentExecutionScope(saved.runId, user.id);
    const metadata = parseJson(fresh?.metadata, {});
    const target = metadata.workspaceTarget;
    if (!fresh?.source_active || fresh.pending_control || !['running', 'executing', 'verifying'].includes(fresh.status)
        || !metadata.workspaceTurn || metadata.taskContract?.revision !== saved.workspaceTurnRevision
        || target?.deviceId !== task.device_id || target.activationId !== saved.workspaceActivationId
        || target.projectId !== saved.workspaceProjectId || fresh.status === 'verifying' && task.tool_name !== 'workspace.git_diff'
        || !require('./workspace-turn-policy').permitted(metadata, 'mcp.0.' + task.tool_name, saved)) throw projects.changed();
    await projects.requireTarget(user, target);
    if (metadata.workspaceTurn?.attachments?.length) await require('./workspace-attachments').assertCurrent({ metadata, model_id: metadata.workspaceTurn.modelId, session_id: saved.workspaceSession }, user);
    if (saved.automaticId && !await require('./workspace-approval-scope').approvedScope({ user_id: user.id, session_id: saved.workspaceSession },
        metadata, 'mcp.0.' + saved.action, saved, saved.automaticId)) throw projects.changed();
}

async function assertInteractiveCurrent(task, user, executor) {
    const saved = parseJson(task.input_json);
    const current = await getConnectorGrant(user, task.device_id, task.grant_type, executor);
    const metadata = parseJson(current?.metadata_json, {});
    if (!current || ((task.grant_type !== 'local_desktop_control' || saved.activationId) && saved.activationId !== metadata.activationId)) {
        throw connectorError('本机授权已撤销或变更，请重新确认。', 'LOCAL_CONNECTOR_GRANT_REQUIRED', 403);
    }
    if (task.grant_type === 'local_browser') await normalizeLocalBrowserTask(task.tool_name, saved, metadata);
    if (saved.runId) {
        const run = await require('../repositories/agent-runs').getRunForUser(saved.runId, user.id);
        if (task.grant_type === 'local_blender' && run?.metadata?.chatBridge?.modelingScene) {
            await require('./modeling-3d').assertEnabled();
        }
        if (task.grant_type === 'local_blender' && saved.still) stillTasks.assertCurrent(run, task, saved, metadata);
        if (!run || !['running', 'executing'].includes(run.status)) {
            throw connectorError('任务不在执行中，本机操作已停止。', 'LOCAL_CONNECTOR_RUN_STOPPED', 409);
        }
    }
}

async function checkConnectorTask(user, taskId, input) {
    const deviceId = normalizeDeviceId(input.deviceId);
    await loadActiveDevice(user.id, deviceId);
    const tenant = await assertTenantContext(user);
    const task = await queryOne(`
        SELECT * FROM agent_local_connector_tasks WHERE id = ? AND device_id = ? AND user_id = ? AND tenant_id = ?
          AND state = 'claimed' AND claim_token_hash = ? AND expires_at > NOW() AND lease_expires_at > NOW()
    `, [taskId, deviceId, user.id, tenant.tenantId, hash(input.claimToken || '')]);
    if (task?.grant_type === 'local_workspace') {
        await projects.assertEnabled();
        const grant = await getConnectorGrant(user, deviceId, 'local_workspace');
        const current = normalizeWorkspaceGrant(parseJson(grant?.metadata_json));
        const saved = parseJson(task.input_json);
        if (!current.projectId || current.projectId !== saved.workspaceProjectId || current.activationId !== saved.workspaceActivationId) throw projects.changed();
        if (saved.workspaceTurnRevision) return assertProjectOperation(task, user);
        if (saved.runId) {
            const row = await require('../repositories/agent-runs').getRunForUser(saved.runId, user.id);
            if (!row || !['running', 'executing', 'observing', 'awaiting_commit', 'verifying'].includes(row.status)) {
                throw connectorError('任务已暂停或结束，请核对工作树。', 'LOCAL_CONNECTOR_RUN_STOPPED', 409);
            }
        }
        return;
    }
    if (!task || !['local_browser', 'local_blender', 'local_desktop_control'].includes(task.grant_type)) {
        throw connectorError('执行租约已变化，请重新核对任务。', 'LOCAL_CONNECTOR_CLAIM_INVALID', 403);
    }
    await assertInteractiveCurrent(task, user);
    if (task.grant_type === 'local_blender' && parseJson(task.input_json).still) {
        await stillTasks.renew(task, hash(input.claimToken), input.renderStage);
    }
}

async function completeConnectorTask(user, taskId, input = {}) {
    const tenant = await assertTenantContext(user);
    const deviceId = normalizeDeviceId(input.deviceId);
    const now = getBeijingTimestamp();
    if (input.success === false) {
        const failure = await stillTasks.sanitizeStillFailure(taskId, tenant.tenantId, user.id, input.error);
        const updated = await execute(`
            UPDATE agent_local_connector_tasks SET state = 'failed', failure_code = ?, failure_reason = ?, claim_token_hash = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE id = ? AND tenant_id = ? AND user_id = ? AND device_id = ? AND state = 'claimed' AND claim_token_hash = ?
              AND (grant_type NOT IN ('local_desktop_control', 'local_browser', 'local_blender', 'local_workspace') OR (lease_expires_at > ? AND expires_at > ?))
        `, [String(failure?.code || 'device_failed').slice(0, 80), String(failure?.message || '桌面端执行失败。').slice(0, 2000), now, taskId, tenant.tenantId, user.id, deviceId, hash(input.claimToken || ''), now, now]);
        if (updated !== 1) throw connectorError('连接器任务凭据无效或已被重新领取。', 'LOCAL_CONNECTOR_CLAIM_INVALID', 403);
        return { success: false };
    }
    await transaction(async trx => {
        const task = await trx.queryOne(`
            SELECT *, lease_expires_at > ? AND expires_at > ? AS lease_is_current FROM agent_local_connector_tasks
            WHERE id = ? AND tenant_id = ? AND user_id = ? FOR UPDATE
        `, [now, now, taskId, tenant.tenantId, user.id]);
        if (!task) throw connectorError('本机连接器任务不存在。', 'LOCAL_CONNECTOR_TASK_NOT_FOUND', 404);
        if (task.device_id !== deviceId || task.state !== 'claimed' || task.claim_token_hash !== hash(input.claimToken || '') || (['local_desktop_control', 'local_browser', 'local_blender', 'local_workspace'].includes(task.grant_type) && task.lease_is_current !== true)) {
            throw connectorError('连接器任务凭据无效或已被重新领取。', 'LOCAL_CONNECTOR_CLAIM_INVALID', 403);
        }
        if (['local_browser', 'local_blender', 'local_desktop_control'].includes(task.grant_type)) await assertInteractiveCurrent(task, user, trx);
        let result = input.result ?? null;
        if (task.grant_type === 'local_blender' && parseJson(task.input_json).still) {
            result = stillTasks.receipt(task, parseJson(task.input_json), result);
        }
        if (task.grant_type === 'local_workspace') {
            const current = await getConnectorGrant(user, deviceId, 'local_workspace', trx);
            if (!current) throw connectorError('工作区授权已撤销，请重新授权后检查。', 'LOCAL_CONNECTOR_GRANT_REQUIRED', 403);
            const grant = normalizeWorkspaceGrant(parseJson(current.metadata_json, {}));
            projects.checkProjectResult(grant, parseJson(task.input_json), result);
            result = { ...result, workspaceDeviceId: deviceId,
                ...(task.tool_name === 'workspace.test' ? { workspaceOperation: task.id } : {}),
                ...(grant.activationId ? { workspaceActivationId: grant.activationId } : {}) };
        }
        const { workspaceEventForConnectorTask, enqueueWorkspaceMemorySourceEvent } = require('./workspace-memory-source-lifecycle');
        const workspaceEvent = workspaceEventForConnectorTask(task, result || {});
        await trx.execute(`
            UPDATE agent_local_connector_tasks
            SET state = 'completed', result_json = ?::jsonb, claim_token_hash = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE id = ?
        `, [JSON.stringify(result), now, task.id]);
        if (task.grant_type === 'local_workspace' && result) await require('./workspace-progress').recordReceipt(trx, task, parseJson(task.input_json), result);
        if (workspaceEvent) {
            await enqueueWorkspaceMemorySourceEvent({
                userId: user.id, deviceId: task.device_id, sourceRef: workspaceEvent.sourceRef,
                eventType: workspaceEvent.eventType, sourceRevision: workspaceEvent.sourceRevision
            }, { trx });
        }
    });
    return { success: true };
}

async function waitForConnectorTask(taskId, user, timeoutMs = LOCAL_BROWSER_TASK_TTL_SECONDS * 1000) {
    const deadline = Date.now() + Math.min(Math.max(Number(timeoutMs) || 0, 1000), LOCAL_BROWSER_TASK_TTL_SECONDS * 1000);
    while (Date.now() < deadline) {
        const task = await queryOne('SELECT * FROM agent_local_connector_tasks WHERE id = ? AND user_id = ?', [taskId, user.id]);
        if (!task) throw connectorError('本机连接器任务不存在。', 'LOCAL_CONNECTOR_TASK_NOT_FOUND', 404);
        if (task.state === 'completed') return parseJson(task.result_json, null);
        if (task.state === 'failed') throw connectorError(task.failure_reason || '桌面端执行失败。', task.failure_code || 'LOCAL_CONNECTOR_FAILED', 502);
        if (task.state === 'expired') throw connectorError('本机连接器任务已过期。', 'LOCAL_CONNECTOR_TIMEOUT', 504);
        const still = task.grant_type === 'local_blender' && parseJson(task.input_json).still;
        if (still && ((task.state === 'claimed' && new Date(task.lease_expires_at).getTime() <= Date.now())
            || new Date(task.expires_at).getTime() <= Date.now())) {
            await connectorRecovery.drain();
            throw connectorError('本机静帧心跳超时，请核对本机文件。', 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN', 504);
        }
        await new Promise(resolve => setTimeout(resolve, still ? 1000 : 250));
    }
    throw connectorError('等待桌面连接器响应超时。', 'LOCAL_CONNECTOR_TIMEOUT', 504);
}

async function executeConnectorTool(toolName, input, user, options = {}) {
    const task = await createConnectorTask(toolName, input, user, options);
    const stop = () => execute("UPDATE agent_local_connector_tasks SET state = 'expired', claim_token_hash = NULL WHERE id = ? AND user_id = ? AND tenant_id = ? AND state IN ('pending','claimed')", [task.id, user.id, task.tenant_id]).catch(() => {});
    if (!['local_browser', 'local_blender', 'local_workspace', 'local_desktop_control'].includes(task.grant_type)) return waitForConnectorTask(task.id, user);
    options.signal?.addEventListener('abort', stop, { once: true });
    try {
        if (options.signal?.aborted) { await stop(); options.signal.throwIfAborted(); }
        return await waitForConnectorTask(task.id, user);
    } finally { options.signal?.removeEventListener('abort', stop); }
}

module.exports = {
    checkConnectorTask, claimConnectorTask, completeConnectorTask, connectorClaimPayload, connectorHeartbeatPayload, connectorResultPayload,
    consumeConnectorExecutionGrant, createConnectorTask, executeConnectorTool, heartbeatConnector, listConnectorDevices,
    reclaimConnectorTasks, requiresConnectorExecutionGrant, resolveConnectorDeviceForTool, resolveConnectorDeviceId, waitForConnectorTask
};
