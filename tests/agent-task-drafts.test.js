'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    approveTaskDraft,
    buildTaskDraftPlan,
    createTaskDraft,
    startTaskDraft
} = require('../server/services/agent-task-drafts');

function createStore() {
    const drafts = new Map();
    const events = [];
    const user = { id: 91, username: 'draft-user', default_model_id: 'model-draft' };
    const now = () => new Date();

    const queryOne = async (sql, params = []) => {
        if (/UPDATE sessions SET workspace_project_binding/.test(sql)) {
            if (db.binding && db.binding !== params[0]) return null;
            db.binding = params[0];
            return { id: params[1] };
        }
        if (/SELECT id FROM sessions/i.test(sql)) return params[0] === 'chat-draft-session' ? { id: params[0] } : null;
        if (/INSERT INTO agent_task_drafts/i.test(sql)) {
            const [id, userId, sessionId, title, goal, status, revision, planJson, policyJson, planDigest, policyDigest] = params;
            const row = {
                id, user_id: userId, session_id: sessionId, title, goal, status, revision,
                plan_json: planJson, policy_snapshot: policyJson, plan_digest: planDigest, policy_digest: policyDigest,
                approved_at: null, run_id: null, expires_at: new Date(Date.now() + 86_400_000), created_at: now(), updated_at: now()
            };
            drafts.set(id, row);
            return row;
        }
        if (/SELECT \* FROM agent_task_drafts/i.test(sql)) {
            const row = drafts.get(params[0]) || null;
            return row && Number(row.user_id) === Number(params[1]) ? row : null;
        }
        if (/SET status = 'approved'/i.test(sql)) {
            const row = drafts.get(params[0]);
            row.status = 'approved'; row.approved_at = now(); row.updated_at = now();
            return row;
        }
        if (/SET status = 'starting'/i.test(sql)) {
            const row = drafts.get(params[0]);
            if (!row || row.status !== 'approved') return null;
            row.status = 'starting'; row.updated_at = now();
            return row;
        }
        if (/SET status = 'run_created'/i.test(sql)) {
            const row = drafts.get(params[1]);
            if (!row || row.status !== 'starting') return null;
            row.status = 'run_created'; row.run_id = params[0]; row.updated_at = now();
            return row;
        }
        if (/SET status = 'approved', updated_at/i.test(sql)) {
            const row = drafts.get(params[0]);
            if (row?.status === 'starting') row.status = 'approved';
            return row || null;
        }
        throw new Error(`未预期的 queryOne SQL 语句：${sql}`);
    };
    const execute = async (sql, params = []) => {
        if (/INSERT INTO agent_task_draft_events/i.test(sql)) {
            events.push({ id: params[0], draftId: params[1], revision: params[2], eventType: params[4], eventData: JSON.parse(params[5]) });
            return 1;
        }
        throw new Error(`未预期的 execute SQL 语句：${sql}`);
    };
    const db = {
        queryOne,
        execute,
        query: async sql => {
            if (/FROM messages/i.test(sql)) return [{ role: 'user', content: '此前的会话上下文' }];
            throw new Error(`未预期的 query SQL 语句：${sql}`);
        },
        transaction: async fn => await fn({ queryOne, execute }),
        activeTarget: async () => ({ deviceId: 'desktop', projectId: 'a'.repeat(32), label: '订单' }),
        resolveModel: async modelId => ({ id: modelId || 'model-draft', name: 'Draft Model' })
    };
    return { db, drafts, events, user };
}

test('task draft planner is deterministic, bounded, and declares no planning-time tool execution', () => {
    const plan = buildTaskDraftPlan({ goal: '梳理本周发布风险并给出可核验的修复建议', title: '发布风险梳理', modelId: 'model-1' });
    assert.equal(plan.planner.type, 'deterministic_safe_baseline');
    assert.equal(plan.resources.discovery.includes('本次规划未调用任何工具'), true);
    assert.equal(plan.budget.toolPolicy, 'builtin_only');
    assert.equal(plan.budget.timeoutMs, 0);
    assert.equal(plan.steps.length, 4);
    assert.ok(plan.budget.maxTokenBudget >= 500000);
    assert.equal(plan.clarification.required, false);

    const unclear = buildTaskDraftPlan({ goal: '看看', title: '看看', modelId: 'model-1' });
    assert.equal(unclear.clarification.required, true);
});

test('浏览器仅从明确草案启用，启动后保留审批范围', async () => {
    const { db, user } = createStore();
    const goal = '@browser https://oa.example.internal:9443/form 填写申请';
    const draft = await createTaskDraft(user, { goal, sessionId: 'chat-draft-session', modelId: 'model-draft' }, db);
    const binding = { revision: draft.revision, planDigest: draft.planDigest };
    await approveTaskDraft(user, draft.id, binding, db);
    let run;
    await startTaskDraft(user, draft.id, binding, { ...db, createAgentRun: async input => {
        run = input;
        return { id: 'adapter-draft', status: 'queued' };
    } });
    assert.equal(run.metadata.workspaceTarget, undefined);
    assert.equal(run.metadata.taskDraft.browserOrigin, 'https://oa.example.internal:9443');
    assert.ok(run.toolAllowlist.length > 0 && run.toolAllowlist.every(name => name.startsWith('mcp.0.browser.')));
    assert.equal(run.approvalPolicy, 'safe_mcp_auto');
    assert.deepEqual(run.metadata.chatBridge.mcpToolAllowlist, run.toolAllowlist);
});

test('审批续跑只接受原任务的未消费参数，按当前本机浏览器权限重新取得工具引用', async () => {
    const { approvedWorkspacePlan } = require('../server/services/agent-runtime/workspace-approval');
    const { approvalInputHash } = require('../server/services/agent-approval-grants');
    const name = 'mcp.0.browser.click';
    const input = { deviceId: 'dev-1', browserId: 'edge', url: 'https://oa.example.internal', sessionId: 'a'.repeat(32), tabId: 'b'.repeat(32), target: { selector: '#save' } };
    const grant = { key: 'key', tool: name, inputHash: approvalInputHash(input), binding: { actorId: 7, runId: 'run' } };
    const resume = { sourceRunId: 'run', approvedTool: name, approvedApprovalKey: grant.key, approvedWorkspaceInput: input, previousStatus: 'approval_required' };
    const options = { user: { id: 7 }, run: { id: 'run', metadata: { approvalGrants: [grant] } }, resume,
        toolList: [{ name, localBrowserConnector: true }] };
    const toolRef = { toolName: name, definitionDigest: 'a'.repeat(64) };
    let calls = 0;
    const deps = { describe: async () => { calls++; return [{ toolRef }]; } };
    const plan = await approvedWorkspacePlan(options, deps);
    assert.equal(plan.tool, 'tools.execute');
    assert.deepEqual(plan.input, { toolRef, input });
    const { assertDescribed, createToolDiscoveryState } = require('../server/services/agent-tool-progressive-discovery');
    const other = { name: 'mcp.0.browser.tabs', localBrowserConnector: true, version: '1' };
    const ref = require('../server/services/tool-discovery').toolRef(other);
    let now = Date.now();
    const state = createToolDiscoveryState({ now: () => now, ttlMs: 10000 });
    const entry = { tool: 'tools.describe', resumedFromCheckpointId: 'checkpoint', describedAt: new Date(now - 8000).toISOString(),
        output: { type: 'tools_descriptions', descriptions: [{ toolRef: ref }] } };
    const restore = current => approvedWorkspacePlan({ ...options, state, toolList: [...options.toolList, current],
        resume: { ...resume, observations: [entry] } }, deps);
    await restore({ ...other, version: '2' });
    assert.throws(() => assertDescribed(state, ref), { code: 'TOOL_DISCOVERY_SEARCH_REQUIRED' });
    await restore(other);
    assert.doesNotThrow(() => assertDescribed(state, ref));
    now += 2100;
    assert.throws(() => assertDescribed(state, ref), { code: 'TOOL_DISCOVERY_SEARCH_EXPIRED' });
    await restore(other);
    assert.throws(() => assertDescribed(state, ref), { code: 'TOOL_DISCOVERY_SEARCH_REQUIRED' });
    for (const patch of [{ sourceRunId: 'other' }, { approvedApprovalKey: 'wrong' }, { approvedWorkspaceInput: { ...input, target: { selector: '#delete' } } }]) {
        assert.equal(await approvedWorkspacePlan({ ...options, resume: { ...resume, ...patch } }, deps), null);
    }
    assert.equal(await approvedWorkspacePlan({ ...options, toolList: [] }, deps), null);
    grant.consumedAt = new Date().toISOString();
    assert.equal(await approvedWorkspacePlan(options, deps), null);
    assert.equal(calls, 4);
});

test('本机浏览器操作工具通过统一调用入口后仍匹配目录中的审批契约', async () => {
    const { createToolPolicyEngine } = require('../server/services/tool-policy-engine');
    const { captureToolApprovalBinding } = require('../server/services/tool-approval-binding');
    const name = 'mcp.0.browser.click', actor = { id: 7 }, run = { id: 'run', user_id: 7, metadata: {} };
    const input_schema = { type: 'object', properties: {}, additionalProperties: false };
    const catalog = { name, input_schema, version: '1.0.0', side_effect: true, approval_required: true, risk_level: 4, localBrowserConnector: true };
    const binding = await captureToolApprovalBinding(run, catalog, {}, actor);
    run.metadata.approvalGrants = [{ tool: name, key: 'key', binding, inputHash: binding.inputHash, hashVersion: 2 }];
    const engine = createToolPolicyEngine({
        formatToolList: async () => [catalog],
        listCachedMcpTools: async () => [{ name: 'browser.click', fullName: name, input_schema, localBrowserConnector: true,
            side_effect: true, requiresApproval: true, risk: 'high' }],
        getCapabilityToolGovernance: async () => ({ enabled: true }),
        buildToolExecutionPlan: async () => ({ policy: { decision: 'allow' }, approval: { required: true } }),
        recordToolInvocationEvent: async () => {}
    });
    const result = await engine.evaluateToolInvocation({ actor, run, toolName: name, options: { approvalKey: 'key', approvalGranted: true } });
    assert.equal(result.tool.approval_required, true);
});

test('task draft requires explicit review confirmation before it creates exactly one controlled chat Agent Run', async () => {
    const { db, events, user } = createStore();
    const draft = await createTaskDraft(user, {
        sessionId: 'chat-draft-session',
        title: '发布风险梳理',
        goal: '梳理本周发布风险并给出可核验的修复建议',
        modelId: 'model-draft'
    }, db);
    assert.equal(draft.status, 'ready_for_review');
    assert.equal(events.map(event => event.eventType).join(','), 'created');

    await assert.rejects(
        () => startTaskDraft(user, draft.id, { revision: draft.revision, planDigest: draft.planDigest }, { ...db, createAgentRun: async () => ({ id: 'must-not-run' }) }),
        error => error.code === 'AGENT_TASK_DRAFT_APPROVAL_REQUIRED'
    );

    const approved = await approveTaskDraft(user, draft.id, { revision: draft.revision, planDigest: draft.planDigest }, db);
    assert.equal(approved.status, 'approved');
    const createdRuns = [];
    const started = await startTaskDraft(user, approved.id, { revision: approved.revision, planDigest: approved.planDigest }, {
        ...db,
        createAgentRun: async input => {
            createdRuns.push(input);
            return { id: 'task-draft-run-1', title: input.title, status: 'queued' };
        }
    });
    assert.equal(started.status, 'run_created');
    assert.equal(started.runId, 'task-draft-run-1');
    assert.equal(createdRuns.length, 1);
    assert.equal(createdRuns[0].toolPolicy, 'builtin_only');
    assert.equal(createdRuns[0].maxTokenBudget, approved.policySnapshot.maxTokenBudget);
    assert.equal(createdRuns[0].timeoutMs, approved.policySnapshot.timeoutMs);
    assert.equal(createdRuns[0].metadata.taskDraft.planDigest, approved.planDigest);
    assert.equal(createdRuns[0].metadata.chatBridge.source, 'chat_task_draft');
    assert.equal(createdRuns[0].metadata.chatBridge.mcpEnabled, false);
    assert.deepEqual(events.map(event => event.eventType), ['created', 'approved', 'starting', 'run_created']);

    const idempotent = await startTaskDraft(user, approved.id, { revision: approved.revision, planDigest: approved.planDigest }, { ...db, createAgentRun: async () => ({ id: 'second-run' }) });
    assert.equal(idempotent.runId, 'task-draft-run-1');
});
