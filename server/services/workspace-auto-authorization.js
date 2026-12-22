'use strict';

const { normalizeCheckCommand } = require('./workspace-check-commands');

function eligible(id) {
    const ids = String(process.env.PIVOT_WORKSPACE_AUTO_AUTH_TRIAL_USERS || '').trim();
    return /^[1-9]\d*(?:\s*,\s*[1-9]\d*)*$/.test(ids) && ids.split(/\s*,\s*/).includes(String(id));
}

// 授权由主进程在原生确认后生成，通过已配对设备的心跳登记。只允许精确文件和完整命令。
function normalizeGrant(value, now = Date.now()) {
    if (!value || value.version !== 1 || !Number.isSafeInteger(value.userId) || value.userId < 1 ||
        !['deviceId','sessionId','worktreeName','id'].every(k => typeof value[k] === 'string' && /^[\w.-]{1,128}$/.test(value[k])) ||
        ![value.projectId, value.activationId, value.id].every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) ||
        !/^[a-f0-9]{64}$/.test(value.owner) || !Number.isSafeInteger(value.expires) || value.expires <= now || value.expires > now + 3600000 ||
        !Array.isArray(value.paths) || value.paths.length > 32 || !Array.isArray(value.commands) || value.commands.length > 12 ||
        !(value.paths.length || value.commands.length) || typeof value.create !== 'boolean') return null;
    try {
        const { safeRelativePath } = require('./local-workspace-connector-tools');
        if (value.paths.some(p => typeof p !== 'string' || safeRelativePath(p) !== p)) return null;
        const { id, userId, deviceId, sessionId, projectId, activationId, worktreeName, owner, paths, create, expires } = value;
        if (value.epoch != null && (!Number.isSafeInteger(value.epoch) || value.epoch < 0)) return null;
        return { version: 1, epoch: value.epoch ?? 0, id, userId, deviceId, sessionId, projectId, activationId, worktreeName, owner, paths, create, expires,
            commands: value.commands.map(cmd => normalizeCheckCommand('workspace.test', cmd)) };
    } catch (_) { return null; }
}

function matches(value, scope, tool, input) {
    const grant = normalizeGrant(value);
    if (!grant || !['userId','deviceId','sessionId','projectId','activationId','owner','worktreeName'].every(key => grant[key] === scope[key])) return false;
    try {
        const task = require('./local-workspace-connector-tools').normalizeWorkspaceTask(tool.replace(/^mcp\.0\./, ''), input);
        if (task.worktreeName !== grant.worktreeName) return false;
        if (task.action === 'workspace.patch') return task.changes.length > 0 && task.changes.every(c => grant.paths.includes(c.path) &&
            (c.op === 'create' ? grant.create : ['replace','write'].includes(c.op) && /^[a-f0-9]{64}$/.test(c.expectedDigest)));
        if (task.action !== 'workspace.test') return false;
        const check = normalizeCheckCommand(task.action, task);
        return grant.commands.some(cmd => JSON.stringify(cmd) === JSON.stringify(check));
    } catch (_) { return false; }
}

module.exports = { eligible, normalizeGrant, matches };
