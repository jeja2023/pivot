'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const read = file => fs.readFileSync(file, 'utf8');

test('代码工作区作为独立应用复用项目登记和外部编辑器协作入口', () => {
    const core = read('client/chat/apps-workbench-core.js');
    const module = read('client/chat/apps-workbench-code-workspace.js');
    const shell = read('client/chat/partials/workspaces/apps.html');
    const status = read('client/chat/chat-workspace-status.js');
    assert.match(core, /id: 'code-workspace'/);
    assert.match(core, /showCodeWorkspaceAppFromRegistry/);
    assert.match(module, /mcp\.projects/);
    assert.match(module, /getLocalAuthorizationStatus\(\{ includeProjects: true \}\)/);
    assert.match(shell, /id="code-workspace-view"/);
    assert.match(status, /workspaceProjectAction/);
    assert.doesNotMatch(status, /worktrees\?\.\[0\]/);
});

test('代码工作区应用受全局应用开关控制', () => {
    const availability = read('server/services/app-availability.js');
    const routes = read('server/routes/apps/availability.js');
    assert.match(availability, /['"]code-workspace['"]:\s*\{/);
    assert.match(routes, /app\.id === 'code-workspace'/);
});
