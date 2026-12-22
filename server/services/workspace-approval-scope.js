'use strict';

const projects = require('./workspace-project-bindings');
const { eligible, matches } = require('./workspace-auto-authorization');

async function approvedScope(run, metadata, tool, input, expectedId) {
    const scope = metadata.workspaceTurn;
    if (!scope?.originId || scope.testsOnly && !scope.allowedPaths?.length || !eligible(run.user_id) || !/^mcp\.0\.workspace\.(patch|test)$/.test(tool)
        || !require('./workspace-turn-policy').permitted(metadata, tool, input)) return null;
    const target = metadata.workspaceTarget;
    const user = { id: run.user_id };
    const devices = await require('./agent-local-connector').listConnectorDevices(user);
    const live = devices.find(item => item.deviceId === target.deviceId)?.grants.local_workspace;
    if (live?.autoVersion !== 1 || live.activationId !== target.activationId || live.projectId !== target.projectId) return null;
    const grant = live.automaticAuthorization;
    const owner = projects.ownerKey(user, target.deviceId, { id: scope.originId }, {});
    if (!grant || expectedId && expectedId !== grant.id || !matches(grant, { ...target, owner, userId: Number(run.user_id),
        sessionId: run.session_id, worktreeName: scope.worktreeName }, tool, input)) return null;
    return await require('../repositories/workspace-authorizations').live(user, grant) ? grant : null;
}

module.exports = { approvedScope };
