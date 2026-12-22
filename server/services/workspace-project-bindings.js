'use strict';

const { workspaceError } = require('./local-workspace-connector-tools');

function changed() {
    return workspaceError('项目授权与原任务不一致，请切回原项目并等待设备同步，或新建对话。', 'LOCAL_WORKSPACE_PROJECT_CHANGED', 409);
}

function targetKey(target) {
    return target?.projectId && target?.deviceId ? target.deviceId + ':' + target.projectId : '';
}

async function workspaceEnabled() {
    return (await require('./app-availability').getAppAvailability()).some(app => app.id === 'code-workspace' && app.enabled);
}

async function assertEnabled() {
    if (!await workspaceEnabled()) throw workspaceError('代码工作区已停用，请联系系统管理员。', 'APP_DISABLED', 403);
}

function ownerKey(user, deviceId, row, metadata) {
    const scope = metadata.goalKind === 'goal' && metadata.goalId && metadata.goalVersion
        ? ['goal', metadata.goalId, metadata.goalVersion] : ['run', row.id];
    return require('node:crypto').createHash('sha256').update(JSON.stringify([String(user.id), deviceId, scope])).digest('hex');
}

function workspaceInterrupted(error) {
    return ['APP_DISABLED', 'LOCAL_WORKSPACE_PROJECT_REQUIRED', 'LOCAL_WORKSPACE_PROJECT_CHANGED',
        'LOCAL_CONNECTOR_DEVICE_OFFLINE', 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN', 'LOCAL_CONNECTOR_STOPPED',
        'LOCAL_CONNECTOR_TIMEOUT', 'LOCAL_CONNECTOR_GRANT_REQUIRED', 'LOCAL_CONNECTOR_RUN_STOPPED'].includes(error?.code);
}

async function requireTarget(user, target) {
    const current = await activeTarget(user, target.projectId, target.deviceId);
    if (!targetKey(target) || targetKey(current) !== targetKey(target)
        || target.turnVersion === 1 && target.activationId !== current.activationId) throw changed();
    if (target.turnVersion === 1) {
        if (!require('./chat-route-config').getChatExecutionPolicy().agentExecutionEnabled) {
            throw workspaceError('自动化执行已停用，请联系管理员。', 'APP_DISABLED', 403);
        }
        current.turnVersion = 1;
    }
    return current;
}

async function activeTarget(user, requestedId, requestedDeviceId = '') {
    await assertEnabled();
    const devices = await require('./agent-local-connector').listConnectorDevices(user);
    const choices = devices.filter(({ deviceId, grants }) => grants.local_workspace?.projectId
        && (!requestedId || requestedId === grants.local_workspace.projectId)
        && (!requestedDeviceId || requestedDeviceId === deviceId));
    if (choices.length !== 1) throw workspaceError('请在完整桌面端选择当前项目并同步授权，多个设备在线时请从目标桌面端发起。', 'LOCAL_WORKSPACE_PROJECT_REQUIRED', 409);
    const { deviceId, grants } = choices[0];
    return { deviceId, projectId: grants.local_workspace.projectId, label: grants.local_workspace.label, activationId: grants.local_workspace.activationId };
}

async function sessionBinding(user, projectId) {
    if (projectId === undefined) return null;
    if (typeof projectId !== 'string' || !/^[a-f0-9]{32}$/.test(projectId)) {
        throw workspaceError('请选择有效的本机编程项目。', 'LOCAL_WORKSPACE_PROJECT_INVALID', 400);
    }
    return targetKey(await activeTarget(user, projectId));
}

async function bindDraft(trx, db, user, sessionId, plan, requestedId) {
    if (!plan.budget.toolAllowlist?.some(name => /^mcp\.0\.workspace\./.test(name))) return;
    const target = await db.activeTarget(user, requestedId);
    const key = targetKey(target);
    // 同时创建的两份草案只能绑定一个项目。事务失败时连同草案一起回滚。
    if (!key || !await trx.queryOne(
        'UPDATE sessions SET workspace_project_binding = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND (workspace_project_binding IS NULL OR workspace_project_binding = ?) RETURNING id',
        [key, sessionId, user.id, key])) throw changed();
    plan.workspaceTarget = target;
    plan.resources.externalTools = '目标项目「' + target.label + '」 (' + target.projectId.slice(0, 8) + ')。' + plan.resources.externalTools;
}

async function bindRun(row, metadata, user, deviceId, projectId, queryOne) {
    const expected = targetKey(metadata.workspaceTarget);
    const key = targetKey({ deviceId, projectId });
    if (expected && expected !== key || row.workspace_project_binding && row.workspace_project_binding !== key) throw changed();
    if (!key || row.workspace_project_binding === key) return;
    if (!await queryOne(
        'UPDATE agent_runs SET workspace_project_binding = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND (workspace_project_binding IS NULL OR workspace_project_binding = ?) RETURNING id',
        [key, row.id, user.id, key])) throw changed();
}

function checkProjectResult(current, input, result) {
    if ((current.projectId || '') !== (input.workspaceProjectId || '') || (current.activationId || '') !== (input.workspaceActivationId || '')
        || (result?.workspaceActivationId && result.workspaceActivationId !== current.activationId)
        || (current.projectId || '') !== (result?.workspaceProjectId || '')) throw changed();
}

module.exports = { workspaceInterrupted, workspaceEnabled, assertEnabled, requireTarget, ownerKey, activeTarget, sessionBinding, bindDraft, bindRun, changed, checkProjectResult, targetKey };
