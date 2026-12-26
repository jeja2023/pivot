const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('Agent 控制台提供档案、记忆、经验和技能日常入口，默认隐藏运维面板', () => {
    const partial = read('client/chat/partials/workspaces/agent.html');
    const script = read('client/chat/agent-harness.js');
    const profilePreferences = read('client/chat/agent-profile-preferences.js');
    const learning = read('client/chat/agent-learning.js');
    const runtimePacks = read('client/chat/agent-runtime-packs-console.js');
    const settings = read('client/chat/partials/settings/memories.html');
    const schedules = read('client/chat/partials/workspaces/agent-dag.html');
    assert.doesNotMatch(partial, /data-agent-cp-subview|智能体管理/);
    for (const pane of ['governance', 'inbox', 'goals', 'channels', 'quality']) {
        assert.ok(partial.includes('data-agent-cp-pane="' + pane + '"'));
    }
    assert.match(partial, /data-automation-jump="skills" data-automation-return="runs"/);
    assert.match(schedules, /data-automation-jump="skills" data-automation-return="workflows"/);
    assert.doesNotMatch(partial, /data-automation-return="task-editor"/);
    assert.match(settings, /data-automation-jump="profile" data-automation-return="memories">个人偏好与记忆<\/button>/);
    assert.doesNotMatch(settings, /data-automation-jump="(learning|memory)"/);
    assert.match(schedules, /data-automation-jump="goals"[\s\S]+data-automation-jump="channels"/);
    assert.match(partial, /data-agent-harness-nav="profile"[\s\S]*?>个人档案<\/button>/);
    assert.match(partial, /data-agent-harness-nav="memory"[\s\S]*?>记忆与隐私<\/button>/);
    assert.match(partial, /data-agent-harness-nav="learning"[\s\S]*?>经验沉淀<\/button>/);
    assert.match(partial, /data-agent-harness-nav="skills"/);
    assert.match(partial, /data-agent-harness-nav="residency"[^>]*hidden/);
    assert.doesNotMatch(partial, /data-agent-harness-nav="evolution"/);
    assert.match(partial, /data-agent-harness-section="profile"/);
    assert.match(partial, /data-agent-harness-section="memory"/);
    assert.match(partial, /data-agent-harness-section="learning"/);
    assert.match(partial, />记忆与隐私<\/strong>/);
    assert.doesNotMatch(partial, /id="agent-memory-console-title"|id="agent-memory-console-list"/);
    assert.doesNotMatch(partial, /<summary>高级记忆设置<\/summary>/);
    assert.match(partial, /class="agent-harness-form-actions agent-assistant-memory-actions"[\s\S]*?id="agent-memory-policy-save" class="btn-primary"/);
    assert.match(partial, /agent-harness-skill-manifest/);
    assert.match(partial, /data-agent-harness-nav="packs"[^>]*hidden/);
    assert.match(partial, /data-agent-harness-section="packs"[^>]*hidden/);
    assert.match(partial, /agent-harness-pack-sync/);
    assert.match(partial, /agent-harness-residency-list/);
    assert.match(partial, /agent-profile-preferences-editor/);
    assert.match(partial, /data-agent-profile-token-list="workHabits"/);
    assert.match(partial, /data-agent-profile-token-list="frequentTools"/);
    assert.match(partial, /data-agent-profile-token-list="commonTasks"/);
    assert.doesNotMatch(partial, /textarea id="agent-profile-work-habits"/);
    assert.match(script, /\/agents\/skills/);
    assert.match(script, /agent\.profilePreferences/);
    assert.match(profilePreferences, /\/api\/agents\/tools/);
    assert.match(profilePreferences, /LIST_LIMIT/);
    assert.match(profilePreferences, /data-agent-profile-remove/);
    assert.match(profilePreferences, /add\(field, rawValue\)/);
    assert.match(script, /agent\.runtimePacks/);
    assert.match(script, /target === 'memory'/);
    assert.match(script, /loadMemoryPolicy/);
    assert.match(script, /hiddenByDefaultNavs/);
    assert.match(learning, /\/memories\?status=active/);
    assert.match(learning, /\/memories\?status=disabled/);
    assert.match(learning, /data-agent-memory-action="edit"/);
    assert.match(learning, /pivot:memory-changed/);
    assert.match(runtimePacks, /\/agents\/runtime-packs/);
    assert.match(runtimePacks, /\/agents\/runtime-packs\/console/);
    assert.match(runtimePacks, /state\.available/);
    assert.match(script, /\/agents\/residencies/);
    const route = read('server/routes/agents.js');
    assert.match(route, /isRuntimePackConsoleEnabled/);
    assert.match(route, /isSuperAdmin\(req\.user\) && isRuntimePackConsoleEnabled\(\)/);
});

test('个人档案偏好编辑器使用标签和主题变量，窄屏时收敛为单列', () => {
    const css = read('client/chat/styles/workspaces/agent/agent-harness.css');
    assert.match(css, /\.agent-profile-preference-grid/);
    assert.match(css, /\.agent-profile-token-list/);
    assert.match(css, /\.agent-profile-suggestions/);
    assert.match(css, /\.agent-profile-preference-grid[\s\S]*?grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
    assert.match(css, /@media \(max-width: 1100px\)[\s\S]*?\.agent-profile-preference-grid[\s\S]*?grid-template-columns: 1fr/);
});

test('质量面板区分验收通过率和执行终态率，空样本不展示为 100%', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.resolve(__dirname, '../client/chat/agent-quality-metrics.js'), 'utf8');
    assert.match(source, /验收通过率/);
    assert.match(source, /executionCompletionRate/);
    assert.match(source, /value === null \|\| value === undefined \? '—'/);
});

test('任务详情提供 Harness 运行诊断的四类面板', () => {
    const script = read('client/chat/agent-run-diagnostics.js');
    const detail = read('client/chat/agent-run-detail.js');
    assert.match(script, /data-agent-harness-diagnostic-tab="\$\{key\}"/);
    for (const tab of ['context', 'world', 'resources', 'control']) assert.match(script, new RegExp(`tab\\('${tab}'`));
    assert.match(script + detail, /renderAgentHarnessDiagnosticMarkup/);
    assert.match(script + detail, /bindAgentRunHarnessDiagnostics/);
});

test('任务详情刷新会按运行 ID 保留折叠面板状态', () => {
    const detail = read('client/chat/agent-run-detail.js');
    assert.match(detail, /agentRunDisclosureStates/);
    assert.match(detail, /captureAgentRunDisclosureState/);
    assert.match(detail, /restoreAgentRunDisclosureState/);
});

test('运行诊断刷新会保留当前子页面', () => {
    const harness = read('client/chat/agent-run-diagnostics.js');
    const css = read('client/chat/styles/workspaces/agent/agent-harness.css');
    assert.match(harness, /diagnostics\.get\(String\(runId\)\)/);
    assert.match(harness, /diagnostics\.set\(String\(runId\), active\)/);
    assert.match(harness, /data-agent-harness-active-tab/);
    assert.match(harness, /aria-selected/);
    assert.match(harness, /data-agent-harness-panel=/);
    assert.match(harness, /diagnosticCache/);
    assert.match(css, /\.agent-harness-diagnostic-panels/);
    assert.match(css, /\.agent-harness-diagnostic-panel\.hidden/);
});

test('Residency 管理 API 保留用户隔离并提供管理员范围控制', () => {
    const route = read('server/routes/agents.js');
    assert.match(route, /router\.get\('\/agents\/residencies'/);
    assert.match(route, /isSuperAdmin\(req\.user\)/);
    assert.match(route, /router\.post\('\/agents\/residencies\/sweep'/);
    assert.match(route, /router\.post\('\/agents\/residencies\/:residentId\/evict'/);
});

test('组织协作角色策略提供读取与管理员写入入口', () => {
    const route = read('server/routes/agents.js');
    const policy = read('server/services/agent-delegation-role-policies.js');
    const harness = read('client/chat/agent-delegation-role-policies-ui.js');
    const template = read('client/chat/partials/workspaces/agent.html');
    assert.match(route, /\/agents\/delegation\/role-policies/);
    assert.match(route, /saveDelegationRolePolicies/);
    assert.match(policy, /agent_delegation_role_policies/);
    assert.match(policy, /AGENT_DELEGATION_ROLE_POLICY_ADMIN_REQUIRED/);
    assert.match(policy, /toolPolicy !== 'builtin_only'/);
    assert.match(policy, /approvalPolicy !== 'approve_all_mcp'/);
    assert.match(harness, /loadDelegationRolePolicies/);
    assert.match(harness, /saveDelegationRolePolicies/);
    assert.match(template, /data-agent-harness-nav="delegation-policies"/);
    assert.match(template, /id="agent-delegation-policy-save"/);
});

test('受管生命周期 Hook 包提供管理员可见的签名状态与独立导入 API', () => {
    const routes = read('server/routes/agent-lifecycle-hook-routes.js');
    const packages = read('server/services/agent-lifecycle-hook-packages.js');
    const harness = read('client/chat/agent-harness.js');
    const packageUi = read('client/chat/agent-lifecycle-hook-packages-ui.js');
    const template = read('client/chat/partials/workspaces/agent.html');
    assert.match(routes, /\/agents\/lifecycle-hook-packages/);
    assert.match(routes, /lifecycle-hook-packages\/import/);
    assert.match(routes, /lifecycle-hook-packages\/:packageId\/:packageVersion\/status/);
    assert.match(packages, /AGENT_HOOK_PACKAGE_ADMIN_REQUIRED/);
    assert.match(packages, /verifyEnvelopeSignature/);
    assert.match(harness, /agent\.lifecycleHookPackages/);
    assert.match(packageUi, /canManage/);
    assert.match(packageUi, /\/agents\/lifecycle-hook-packages\?limit=100/);
    assert.match(packageUi, /lifecycle-hook-packages\/import/);
    assert.match(packageUi, /data-agent-hook-package-status/);
    assert.match(template, /id="agent-lifecycle-hook-packages"/);
    assert.match(template, /id="agent-lifecycle-hook-package-import-submit"/);
});

test('已批准但仍排队的工具授权可被安全撤销', () => {
    const routes = read('server/routes/agent-run-controls.js');
    assert.match(read('server/routes/agents.js'), /registerAgentRunControlRoutes\(router/);
    const revocation = read('server/services/agent-runtime/approval-revocation.js');
    const detail = read('client/chat/agent-run-detail.js');
    const actions = read('client/chat/agent-run-actions.js');
    assert.match(routes, /\/agents\/runs\/:id\/approval\/revoke/);
    assert.match(routes, /revokeApprovedAgentTool/);
    assert.match(revocation, /AGENT_APPROVAL_REVOCATION_TOO_LATE/);
    assert.match(revocation, /updateRunCas\(runId, \['queued'\]/);
    assert.match(revocation, /approval\.revoked/);
    assert.match(detail, /data-agent-revoke-approval/);
    assert.match(actions, /revokeAgentApproval/);
});

test('运行质量面板展示五分验收台账就绪度而不自动评分', () => {
    const harness = read('client/chat/agent-harness.js');
    const workspace = read('client/chat/app-workspaces.js');
    const routes = read('server/routes/agents.js');
    const css = read('client/chat/styles/workspaces/agent/agent-harness.css');
    assert.match(routes, /\/agents\/acceptance-evidence/);
    assert.match(routes, /acceptance-evidence\/committee-members/);
    assert.match(routes, /committee-attestations/);
    assert.match(harness, /acceptanceEvidence/);
    assert.match(harness, /committeeMembers/);
    assert.match(harness, /data-agent-committee-member/);
    assert.match(harness, /data-agent-committee-attest/);
    assert.match(harness, /五分验收台账/);
    assert.match(harness, /ready_for_committee_score/);
    assert.match(harness, /data-agent-acceptance-submit/);
    assert.match(harness, /data-agent-acceptance-verify/);
    assert.match(harness, /data-agent-acceptance-template/);
    assert.match(workspace, /agent-acceptance-evidence-ui\.js/);
    assert.match(harness, /提交五分验收证据/);
    assert.match(css, /\.agent-quality-acceptance/);
});
