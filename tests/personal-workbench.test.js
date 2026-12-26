const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { formatArtifactTypeLabel, getPersonalWorkbench, normalizeShortcuts, sanitizeWorkbenchText, updatePersonalWorkbenchShortcuts } = require('../server/services/personal-workbench');
const { queryOne, execute } = require('../server/db/client');
const { createAgentWorkflow } = require('../server/services/agent-workflows');
const { publishWorkflowRelease } = require('../server/services/agent-releases');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('个人工作台仅保存受支持的常用入口，并为空配置回退默认入口', () => {
    assert.deepEqual(normalizeShortcuts(['workflows', 'unknown', 'ocr', 'mindmaps', 'workflows']), ['workflows', 'ocr', 'mindmaps']);
    const defaults = ['presentations', 'official-writing', 'data-analysis', 'ocr', 'pdf-tools', 'workflows'];
    assert.deepEqual(normalizeShortcuts(['knowledge', 'chat']), defaults);
    assert.deepEqual(
        normalizeShortcuts(['official-writing', 'data-analysis', 'regulations', 'ocr', 'pdf-tools', 'workflows']),
        ['official-writing', 'data-analysis', 'regulations', 'ocr', 'pdf-tools', 'workflows']
    );
    assert.deepEqual(normalizeShortcuts('[]'), defaults);
    assert.deepEqual(normalizeShortcuts('null'), defaults);
});

test('工作台页头按实际数据更新，切换账号时清除待办、姓名和统计', () => {
    const nodes = new Map();
    const document = { getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, { textContent: '' });
        return nodes.get(id);
    } };
    let header;
    const window = { Pivot: { exposeModule(name, api) {
        assert.equal(name, 'workspaces.personalHeader');
        header = api;
    } } };
    require('node:vm').runInNewContext(read('client/chat/personal-workbench-header.js'), { window, document });
    header.render({ inbox: [{}], automation: { workflows: [{}, {}], recentRuns: [{}, {}], plans: [{}] }, recentWork: [{}] }, { nickname: '测试账号' });
    assert.match(nodes.get('personal-hero-title').textContent, /测试账号/);
    assert.match(nodes.get('personal-hero-summary').textContent, /1 项待处理/);
    assert.match(nodes.get('personal-hero-summary').textContent, /1 个待执行计划/);
    assert.match(nodes.get('personal-hero-summary').textContent, /1 条工作可继续/);
    header.render({ inboxUnavailable: true, automation: { workflows: [{}, {}] }, recentWork: [{}] }, { nickname: '测试账号' });
    assert.match(nodes.get('personal-hero-summary').textContent, /暂不可用/);
    assert.match(nodes.get('personal-hero-summary').textContent, /2 个已发布工作流/);
    header.reset();
    assert.doesNotMatch(nodes.get('personal-hero-title').textContent, /测试账号/);
    assert.equal(nodes.get('personal-rail-user-initial').textContent, '我');
    assert.equal(nodes.get('personal-hero-summary').textContent, '常用应用、待处理事项与自动化工作流一屏总览');
    assert.equal(nodes.has('personal-kpi-attention'), false);
    assert.equal(nodes.has('personal-kpi-recent'), false);
    assert.equal(nodes.has('personal-kpi-workflows'), false);
    assert.equal(nodes.has('personal-kpi-runs'), false);
});

test('个人工作台接入主模板、当前用户聚合接口与持久化快捷入口', () => {
    const template = read('client/chat/partials/workspaces/personal.html');
    const workspace = read('client/chat/app-workspaces.js');
    const client = read('client/chat/personal-workbench.js');
    const routes = read('server/routes/agent-control-plane.js');

    assert.match(template, /id="personal-workbench-modal"/);
    assert.match(template, /class="personal-rail"/);
    assert.match(template, /id="personal-rail-user-initial"/);
    assert.doesNotMatch(template, /id="personal-header-user-initial"/);
    assert.match(template, /class="personal-hero"/);
    assert.match(template, /id="personal-shortcuts-modal"/);
    assert.match(template, /id="personal-user-modal"/);
    assert.match(template, /data-personal-action="open-user-profile"/);
    assert.match(template, /data-personal-action="open-automation"/);
    assert.match(template, /data-personal-action="open-manual"/);
    assert.doesNotMatch(template, /personal-top-icon/);
    assert.match(template, /class="personal-rail-bottom"[\s\S]*?data-personal-action="open-manual"/);
    assert.match(template, /class="[^"]*personal-mobile-nav"[\s\S]*?data-personal-action="open-manual"[\s\S]*?<\/details>/);
    assert.match(client, /openUserProfileModal/);
    assert.match(client, /action === 'open-automation'/);
    assert.match(client, /action === 'open-manual'/);
    assert.match(client, /action === 'open-completed-tasks'/);
    assert.match(client, /status: 'completed'/);
    assert.match(workspace, /personal: 'personal-workbench-modal'/);
    assert.match(workspace, /openManualWorkbench:\s*\(\)\s*=>\s*showMainWorkspace\('manual'\)/);
    assert.match(workspace, /RESTORABLE_WORKSPACES = new Set\(\['personal'/);
    assert.match(client, /\/user\/workbench-summary/);
    assert.match(client, /\/agents\/workbench\/shortcuts/);
    assert.match(routes, /router\.get\('\/user\/workbench-summary'/);
    assert.match(routes, /router\.get\('\/agents\/workbench'/);
    assert.match(routes, /router\.put\('\/agents\/workbench\/shortcuts'/);
});

test('个人工作台使用不重复的行动优先 Hero 和内容自适应卡片布局，桌面端不隐藏溢出内容', () => {
    const template = read('client/chat/partials/workspaces/personal.html');
    const client = read('client/chat/personal-workbench.js');
    const styles = read('client/chat/styles/workspaces/personal.css');

    assert.match(template, /id="personal-quick-task-form"/);
    assert.match(template, /class="personal-command-row"/);
    assert.match(template, /personal-command-submit/);
    assert.match(template, /id="personal-search-shortcut"/);
    assert.match(client, /function getSearchShortcutLabel\(\)/);
    assert.match(client, /Mac\|iPhone\|iPad\|iPod/);
    assert.match(template, /type="submit">开始对话<\/button>/);
    assert.match(client, /startConversation\(\)[\s\S]*?await openShortcut\('chat'\)/);
    assert.doesNotMatch(template, /personal-hero-pulse|personal-workbench-stats|personal-hero-kpis|personal-kpi-card/);
    assert.match(template, /class="personal-hero-ambient" aria-hidden="true"/);
    assert.match(styles, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.personal-hero-ambient \*/);
    assert.doesNotMatch(styles, /\.personal-top-icon|\.personal-hero-kpis|\.personal-kpi-card/);
    assert.doesNotMatch(client, /function renderStats|function renderHeroPulse|personal-stat-attention/);
    assert.match(styles, /grid-template-areas:\s*'shortcuts shortcuts shortcuts'\s*'attention recent automation'/);
    assert.doesNotMatch(template, /personal-card-assistant|personal-assistant-list|偏好与记忆/);
    assert.doesNotMatch(template, /personal-workbench-state/);
    assert.doesNotMatch(client, /personal-workbench-state/);
    assert.doesNotMatch(template, /→|link-arrow/);
    assert.doesNotMatch(template, /梳理今天的工作重点|整理今日重点/);
    assert.doesNotMatch(client, /personal-automation-footer|管理工作流/);
    assert.match(styles, /\.personal-workbench-scroll\s*\{[\s\S]*?overflow-y:\s*auto;/);
    assert.doesNotMatch(styles, /@media \(min-height: 650px\)[\s\S]*?overflow-y:\s*hidden/);
    assert.match(styles, /\.personal-command-row svg\s*\{[\s\S]*?display:\s*block;/);
    assert.match(styles, /\.personal-command-row input\s*\{[\s\S]*?margin:\s*0;/);
    assert.match(styles, /\.personal-command-row:hover input::placeholder/);
    assert.match(client, /personal-quick-task-form/);
    assert.match(client, /document\.getElementById\('user-input'\)/);
});

test('工作台作为系统主入口，关闭二级页面时回到来源工作区', () => {
    const workspace = read('client/chat/app-workspaces.js');
    const apps = read('client/chat/apps-workbench-rag.js');
    const auth = read('client/chat/auth.js');

    assert.match(workspace, /returnFromWorkspace/);
    assert.match(workspace, /pivot_return_workspace/);
    assert.match(apps, /returnFromWorkspace/);
    assert.match(auth, /showMainWorkspace(?:\?\.)?\('personal'\)/);
});

test('从个人工作台打开对话时，侧边栏会话列表默认保持展开状态', () => {
    const sidebar = read('client/chat/sidebar.js');
    const main = read('client/chat/app/main.js');
    const workspace = read('client/chat/app-workspaces.js');
    const personal = read('client/chat/personal-workbench.js');

    // 侧边栏与主流程在无本地缓存时默认展开
    assert.match(sidebar, /function readChatSidebarDrawerState\(\)\s*\{[\s\S]*?stored === null\)\s*return true;/);
    assert.match(main, /syncSidebarForViewport[\s\S]*?stored === null\)\s*return true;/);

    // 工作台切换到对话视图时同步侧边栏展开状态
    assert.match(workspace, /target === 'chat'[\s\S]*?readChatSidebarDrawerState/);
    assert.match(workspace, /setChatSidebarDrawerOpen\?\.\(shouldOpen/);

    // 个人工作台主要打开对话的动作确保侧边栏抽屉打开
    assert.match(personal, /openShortcut\(key\)[\s\S]*?key === 'chat'[\s\S]*?setChatSidebarDrawerOpen\?\.\(true\)/);
    assert.match(personal, /handleRecentWork[\s\S]*?kind === 'session'[\s\S]*?setChatSidebarDrawerOpen\?\.\(true\)/);
});

test('从个人工作台进入对话默认不创建或恢复会话记录', () => {
    const personal = read('client/chat/personal-workbench.js');
    const sessions = read('client/chat/engine-sessions.js');

    assert.match(personal, /key === 'chat'[\s\S]*?clearActiveChatSession/);
    assert.doesNotMatch(personal, /key === 'chat'[\s\S]*?createSession\?\.\('新对话'\)/);
    assert.doesNotMatch(personal, /action === 'open-chat'[\s\S]*?getStoredActiveChatSession/);
    assert.match(sessions, /function clearActiveChatSession\(\)/);
    assert.match(sessions, /persistActiveChatSession\?\.\(''\)/);
});

test('从个人工作台打开自动化时，默认跳转到工作流页面', () => {
    const personal = read('client/chat/personal-workbench.js');
    assert.match(personal, /action === 'open-automation'[\s\S]*?openAgentDagWorkbench\?\.\(\{\s*tab:\s*'workflows'\s*\}\)/);
});

test('首页使用本人发布的工作流、下一次计划时间和运行回执，待提交事项优先', async t => {
    const suffix = `${process.pid}-${Date.now()}`;
    const users = [];
    const workflows = [];
    t.after(async () => {
        for (const user of users) {
            await execute('DELETE FROM agent_runs WHERE user_id = ?', [user.id]);
            await execute('DELETE FROM agent_schedules WHERE user_id = ?', [user.id]);
        }
        for (const id of workflows) await execute('DELETE FROM agent_workflows WHERE id = ?', [id]);
        for (const user of users) await execute('DELETE FROM users WHERE id = ?', [user.id]);
    });
    for (const name of ['owner', 'other']) {
        const user = await queryOne("INSERT INTO users (username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role",
            [`workbench-${name}-${suffix}`]);
        users.push(user);
    }
    const [owner, other] = users;
    const workflowInput = { dagSpec: { nodes: [{ id: 'out', tool: 'workflow.output', input: { name: 'report', value: '结果' } }] } };
    for (const [user, name, published] of [[owner, '周报', true], [owner, '草稿', false], [other, '其它用户工作流', true]]) {
        const workflow = await createAgentWorkflow(user, { ...workflowInput, name });
        workflows.push(workflow.id);
        if (published) await publishWorkflowRelease(workflow.id, user, { version: 'current' });
    }
    const completedId = `home-completed-${suffix}`;
    const commitId = `home-commit-${suffix}`;
    const plan = await queryOne(`INSERT INTO agent_schedules (user_id,name,goal,status,next_run_at,last_run_id)
        VALUES (?,'周报计划','整理工作情况','active',NOW()+interval '1 hour',?) RETURNING id`, [owner.id, completedId]);
    await execute(`INSERT INTO agent_runs (id,user_id,title,goal,status,schedule_id)
        VALUES (?,?,'周报运行','整理工作情况','completed',?),(?,?,'等待提交','复核结果','awaiting_commit',NULL)`,
    [completedId, owner.id, plan.id, commitId, owner.id]);
    await execute(`INSERT INTO agent_schedules (user_id,name,goal,status,next_run_at)
        VALUES (?,'暂停的计划','整理工作情况','paused',NOW()),(?,'他人计划','整理工作情况','active',NOW())`, [owner.id, other.id]);
    await updatePersonalWorkbenchShortcuts(owner, ['ocr', 'regulations', 'presentations']);
    const result = await getPersonalWorkbench(owner, { includeLegacy: false });
    const { stats, goals, assistant, generatedAt: legacyTime, ...legacyVisible } = await getPersonalWorkbench(owner);
    const { generatedAt, ...visible } = result;
    assert.deepEqual(visible, legacyVisible);
    assert.ok(legacyTime && generatedAt);
    assert.ok(stats && goals && assistant);
    assert.equal('assistant' in result, false);
    assert.deepEqual(result.shortcuts, ['ocr', 'regulations', 'presentations']);
    assert.equal(result.shortcutOptions.some(item => item.id === 'modeling-3d'), false);
    assert.deepEqual(result.automation.workflows.map(item => [item.name, item.version]), [['周报', 1]]);
    assert.deepEqual(result.automation.plans.map(item => [item.name, item.lastRunId, item.lastRunStatus]), [['周报计划', completedId, '已完成']]);
    assert.equal(result.inbox[0]?.runId, commitId);
    assert.equal(result.inbox.some(item => item.runId === completedId), false);
    assert.equal(result.recentWork.find(item => item.id === completedId)?.meta, '计划任务 · 已完成');
});

test('任务状态全面中文化且需要我处理精准过滤非审批任务', () => {
    const { formatAgentStatus } = require('../server/services/agent-validators');
    assert.strictEqual(formatAgentStatus('running'), '运行中');
    assert.strictEqual(formatAgentStatus('completed'), '已完成');
    assert.strictEqual(formatAgentStatus('completed_with_errors'), '完成（含部分异常）');
    assert.strictEqual(formatAgentStatus('failed'), '已失败');
    assert.strictEqual(formatAgentStatus('error'), '运行异常');
    assert.strictEqual(formatAgentStatus('waiting_approval'), '待审批');
    assert.strictEqual(formatAgentStatus('awaiting_approval'), '等待审批');
    assert.strictEqual(formatAgentStatus('queued'), '排队中');
    assert.strictEqual(formatAgentStatus('active'), '运行中');
    assert.strictEqual(formatAgentStatus('paused'), '已暂停');

    const personalServer = read('server/services/personal-workbench.js');
    const personalClient = read('client/chat/personal-workbench.js');
    const harnessClient = read('client/chat/agent-harness.js');

    // 服务端最近工作与待办均中文化任务状态
    assert.match(personalServer, /formatAgentStatus\(record\.status\)/);
    assert.match(personalServer, /waiting_approval/);

    // 客户端待处理条目支持标记已读与属性挂载
    assert.match(personalClient, /personalItemId/);
    assert.match(personalClient, /personalAttentionDismiss/);
    assert.match(personalClient, /markAttentionItemRead/);

    // 待办中心详情按钮调用 openAgentRun
    assert.match(harnessClient, /openAgentRun.*returnTab:\s*'workbench'.*returnSubview:\s*'inbox'/);
});

test('用户个人信息弹窗支持展示真实注册时间，并在缺少时间时优雅回退系统初始用户', () => {
    const authServer = read('server/auth.js');
    const personalClient = read('client/chat/personal-workbench.js');

    assert.match(authServer, /SELECT id, username, nickname, unit, role, status, created_at, default_model_id/);
    assert.match(authServer, /created_at:\s*lockedUser\.created_at/);
    assert.match(personalClient, /personal-user-created-at/);
    assert.match(personalClient, /系统初始用户/);
});


test('需要我处理会规范化熔断消息并合并同一运行的重复失败通知', () => {
    const { normalizeCircuitNotificationBody, dedupeInboxNotifications } = require('../server/services/agent-inbox');
    const repeated = '模型端点暂时熔断，约 60 秒后可重试。模型端点暂时熔断，约 60 秒后可重试。';
    assert.equal(normalizeCircuitNotificationBody(repeated), '模型端点暂时熔断，约 60 秒后可重试。');
    assert.equal(
        normalizeCircuitNotificationBody('模型端点暂时熔断，约 60 秒后可重试。Request failed with status code 502'),
        '模型端点暂时熔断，约 60 秒后可重试。 上次错误：Request failed with status code 502'
    );
    const now = '2026-09-23 10:00:00';
    const items = dedupeInboxNotifications([
        { id: 'notification:1', sourceType: 'notification', sourceId: 1, runId: 'run_1', type: 'error', title: '智能体运行失败', body: repeated, createdAt: now },
        { id: 'notification:2', sourceType: 'notification', sourceId: 2, runId: 'run_2', type: 'error', title: '智能体运行失败', body: '模型端点暂时熔断，约 60 秒后可重试。Request failed with status code 502', createdAt: '2026-09-23 10:06:00' },
        { id: 'notification:3', sourceType: 'notification', sourceId: 3, runId: 'run_3', type: 'error', title: '智能体运行失败', body: '另一项任务失败', createdAt: now },
        { id: 'notification:4', sourceType: 'notification', sourceId: 4, runId: 'run_4', type: 'error', title: '智能体运行失败', body: '模型端点暂时熔断，约 60 秒后可重试。', createdAt: '2026-09-23 10:20:00' }
    ]);
    assert.equal(items.length, 3);
    const circuit = items.find(item => item.duplicateCount === 2);
    assert.match(circuit.body, /status code 502/);
    assert.deepEqual(circuit.relatedRunIds.sort(), ['run_1', 'run_2']);
    assert.deepEqual(circuit.relatedSourceIds.sort(), ['1', '2']);
    assert.ok(!circuit.body.includes('可重试。模型端点'));
});

test('需要我处理支持分类筛选、行内已读、全部已读、错误风险分级与英文标题中文化', () => {
    const template = read('client/chat/partials/workspaces/personal.html');
    const client = read('client/chat/personal-workbench.js');
    const server = read('server/services/personal-workbench.js');
    const inbox = read('server/services/agent-inbox.js');
    const styles = read('client/chat/styles/workspaces/personal.css');

    assert.match(template, /data-personal-attention-filter="all"/);
    assert.match(template, /data-personal-attention-filter="action"/);
    assert.match(template, /data-personal-attention-filter="notice"/);
    assert.match(template, /id="personal-attention-read-all"/);
    assert.match(client, /data-personal-attention-dismiss|personalAttentionDismiss/);
    assert.match(client, /markAllAttentionNoticesRead/);
    assert.match(client, /relatedSourceIds/);
    assert.match(server, /'dag run failed':\s*'工作流执行异常'/);
    assert.match(inbox, /function resolveNotificationRisk/);
    assert.match(inbox, /relatedSourceIds/);
    assert.match(styles, /\.personal-attention-item\s*\{/);
    assert.match(styles, /\.personal-attention-dismiss\s*\{/);
});

test('原文件、任务、计划或工作流删除后，需要我处理、继续工作与我的自动化同步移除对应条目', async t => {
    const { deleteOfficialWritingDocument } = require('../server/services/official-writing-documents');
    const { assertTenantContext } = require('../server/services/agent-tenant-context');
    const suffix = `${process.pid}-${Date.now()}`;
    const user = await queryOne(
        "INSERT INTO users (username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role,username",
        [`wb-del-${suffix}`]
    );
    const { tenantId } = await assertTenantContext(user);
    const deletedRunId = `wb-del-run-${suffix}`;
    const wfRunId = `wb-wf-run-${suffix}`;
    const liveRunId = `wb-live-run-${suffix}`;
    const masterTaskId = `tooltask_wb_${suffix.replace(/[^A-Za-z0-9]/g, '')}`;
    const nativeDocId = `nativedoc_${suffix.replace(/[^A-Za-z0-9]/g, '')}`;
    const officialClientId = `offdoc_${suffix.replace(/[^A-Za-z0-9]/g, '')}`;
    let workflowId = null;
    let scheduleId = null;
    const artifactIds = [];

    t.after(async () => {
        await execute('DELETE FROM agent_notifications WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM agent_approval_requests WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM agent_inbox_events WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM agent_artifact_versions WHERE artifact_id = ANY(?::bigint[])', [artifactIds]);
        await execute('DELETE FROM agent_artifacts WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM official_writing_documents WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM presentation_native_documents WHERE id = ?', [nativeDocId]);
        await execute('DELETE FROM tool_tasks WHERE id = ?', [masterTaskId]);
        await execute('DELETE FROM agent_runs WHERE user_id = ?', [user.id]);
        await execute('DELETE FROM agent_schedules WHERE user_id = ?', [user.id]);
        if (workflowId) await execute('DELETE FROM agent_workflows WHERE id = ?', [workflowId]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    });

    // 1. 工作流 + 计划 + 运行 + 通知/审批/事件
    const workflow = await createAgentWorkflow(user, {
        name: `待删除工作流-${suffix}`,
        dagSpec: { nodes: [{ id: 'out', tool: 'workflow.output', input: { name: 'r', value: 'ok' } }] }
    });
    workflowId = workflow.id;
    await publishWorkflowRelease(workflow.id, user, { version: 'current' });
    const plan = await queryOne(
        `INSERT INTO agent_schedules (user_id,name,goal,status,run_config,next_run_at)
         VALUES (?,'绑定工作流计划','定时运行','active',?,NOW()+interval '1 hour') RETURNING id`,
        [user.id, JSON.stringify({ runMode: 'dag', workflowId: workflow.id })]
    );
    scheduleId = plan.id;

    await execute(
        `INSERT INTO agent_runs (id,user_id,title,goal,status,schedule_id,metadata)
         VALUES (?,?,'已删除任务','测试','completed',NULL,'{}'::jsonb),
                (?,?,'工作流运行','测试','completed',?,?::jsonb),
                (?,?,'存活任务','测试','completed',NULL,'{}'::jsonb)`,
        [deletedRunId, user.id, wfRunId, user.id, scheduleId, JSON.stringify({ workflowId: workflow.id }), liveRunId, user.id]
    );
    await execute(
        `INSERT INTO agent_notifications (user_id,run_id,type,title,body,status)
         VALUES (?,?,'error','已删任务失败','异常','unread'),
                (?,?,'info','工作流完成通知','完成','unread'),
                (?,?,'info','存活任务通知','完成','unread')`,
        [user.id, deletedRunId, user.id, wfRunId, user.id, liveRunId]
    );
    await execute(
        `INSERT INTO agent_approval_requests (id,user_id,run_id,title,summary,status)
         VALUES (?,?,?,'已删任务审批','请审批','pending')`,
        [`appr_${suffix}`, user.id, deletedRunId]
    );
    await execute(
        `INSERT INTO agent_inbox_events (user_id,event_key,event_type,source_run_id,title,body,status)
         VALUES (?,?,'custom',?,'已删任务事件','事件正文','unread')`,
        [user.id, `ev:${deletedRunId}`, deletedRunId]
    );

    // 2. 公文 + PPT Master + PPT 原稿 + 关联已删任务的文档产物
    const offArt = await queryOne(
        `INSERT INTO agent_artifacts (user_id,type,title,content,status) VALUES (?,'official_writing','待删公文',?,'active') RETURNING id`,
        [user.id, JSON.stringify({ documentId: officialClientId })]
    );
    artifactIds.push(offArt.id);
    await execute(
        `INSERT INTO official_writing_documents (user_id,client_id,title,state,summary,artifact_id,version)
         VALUES (?,?,'待删公文','{"draft":"正文"}','{}'::jsonb,?,1)`,
        [user.id, officialClientId, offArt.id]
    );
    const masterArt = await queryOne(
        `INSERT INTO agent_artifacts (user_id,type,title,content,status) VALUES (?,'ppt_master','待归档PPT',?,'active') RETURNING id`,
        [user.id, JSON.stringify({ engine: 'ppt-master', taskId: masterTaskId })]
    );
    artifactIds.push(masterArt.id);
    await execute(
        `INSERT INTO tool_tasks (id,tenant_id,user_id,tool_name,status,input_request,result_json,expires_at)
         VALUES (?,?,?,'presentation.master','completed','{}'::jsonb,'{"library":{"archived":false}}'::jsonb,NOW()+interval '1 day')`,
        [masterTaskId, tenantId, user.id]
    );
    const nativeArt = await queryOne(
        `INSERT INTO agent_artifacts (user_id,type,title,content,status) VALUES (?,'presentation_native','待删原稿PPT',?,'active') RETURNING id`,
        [user.id, JSON.stringify({ documentId: nativeDocId, version: 1 })]
    );
    artifactIds.push(nativeArt.id);
    await execute(
        `INSERT INTO presentation_native_documents (id,tenant_id,owner_user_id,title,current_version)
         VALUES (?,?,?,'待删原稿PPT',1)`,
        [nativeDocId, tenantId, user.id]
    );
    const runDocArt = await queryOne(
        `INSERT INTO agent_artifacts (user_id,run_id,type,title,content,status) VALUES (?,?,'document','随任务删除的报告','正文','active') RETURNING id`,
        [user.id, deletedRunId]
    );
    artifactIds.push(runDocArt.id);

    // 删除前均可见
    const before = await getPersonalWorkbench(user, { includeLegacy: false });
    assert.ok(before.inbox.some(i => i.runId === deletedRunId));
    assert.ok(before.inbox.some(i => i.runId === wfRunId));
    assert.ok(before.recentWork.some(i => i.id === offArt.id));
    assert.ok(before.recentWork.some(i => i.id === masterArt.id));
    assert.ok(before.recentWork.some(i => i.id === nativeArt.id));
    assert.ok(before.recentWork.some(i => i.id === runDocArt.id));
    assert.ok(before.automation.plans.some(p => Number(p.id) === Number(scheduleId)));
    assert.ok(before.automation.recentRuns.some(r => r.id === wfRunId));

    // 执行各类原文件/任务/工作流删除
    await execute('UPDATE agent_runs SET deleted_at = NOW() WHERE id = ?', [deletedRunId]);
    await execute('UPDATE agent_workflows SET deleted_at = NOW() WHERE id = ?', [workflowId]);
    await deleteOfficialWritingDocument(user, officialClientId, 1);
    await execute(`UPDATE tool_tasks SET result_json = '{"library":{"archived":true}}'::jsonb WHERE id = ?`, [masterTaskId]);
    await execute('UPDATE presentation_native_documents SET deleted_at = NOW() WHERE id = ?', [nativeDocId]);

    // 删除后三个区域同步清除已删条目，仍保留存活条目
    const after = await getPersonalWorkbench(user, { includeLegacy: false });
    assert.equal(after.inbox.some(i => i.runId === deletedRunId), false, '需要我处理应移除已删除任务的通知、审批与事件');
    assert.equal(after.inbox.some(i => i.runId === wfRunId), false, '需要我处理应移除已删除工作流任务的通知');
    assert.equal(after.inbox.some(i => i.runId === liveRunId), true, '存活任务的未读通知应保留');

    assert.equal(after.recentWork.some(i => i.id === offArt.id), false, '继续工作应移除已删除公文');
    assert.equal(after.recentWork.some(i => i.id === masterArt.id), false, '继续工作应移除已归档删除的 PPT Master 文稿');
    assert.equal(after.recentWork.some(i => i.id === nativeArt.id), false, '继续工作应移除已删除原稿 PPT');
    assert.equal(after.recentWork.some(i => i.id === runDocArt.id), false, '继续工作应移除已删除任务产生的产物');
    assert.equal(after.recentWork.some(i => i.id === deletedRunId || i.id === wfRunId), false, '继续工作应移除已删除任务与已删工作流运行');
    assert.equal(after.recentWork.some(i => i.id === liveRunId), true, '存活任务运行记录应保留');

    assert.equal(after.automation.plans.some(p => Number(p.id) === Number(scheduleId)), false, '我的自动化应移除引用已删除工作流的计划');
    assert.equal(after.automation.workflows.some(w => Number(w.id) === Number(workflowId)), false, '我的自动化应移除已删除工作流');
    assert.equal(after.automation.recentRuns.some(r => r.id === deletedRunId || r.id === wfRunId), false, '我的自动化最近运行记录应移除已删除任务与已删工作流运行');
    assert.equal(after.automation.recentRuns.some(r => r.id === liveRunId), true, '存活运行记录应保留');
});

test('个人工作台净化附件裸路径、中文化 ppt_master 并自适应快捷入口列数与继续工作筛选', () => {
    assert.equal(
        sanitizeWorkbenchText('整理上传的文档内容 [附件: 7.docx](/uploads/1/7a46d84f-4146-41f4-8f02-19b4ce71.docx)'),
        '整理上传的文档内容（7.docx）'
    );
    assert.equal(
        sanitizeWorkbenchText('查看截图 ![首页](/uploads/1/abc.png)\n---\n【参考文档: a.txt】\n内部正文'),
        '查看截图（图片：首页）'
    );
    assert.equal(formatArtifactTypeLabel('ppt_master'), 'PPT 智能制作');
    assert.equal(formatArtifactTypeLabel('presentation'), 'PPT 演示文稿');
    assert.equal(formatArtifactTypeLabel('official_writing'), '公文写作');
    assert.equal(formatArtifactTypeLabel('mindmap'), '思维导图');

    const template = read('client/chat/partials/workspaces/personal.html');
    const client = read('client/chat/personal-workbench.js');
    const styles = read('client/chat/styles/workspaces/personal.css');
    assert.match(template, /personal-hero-subtitle/);
    assert.match(template, /data-personal-recent-filter="session"/);
    assert.match(template, /data-personal-recent-filter="artifact"/);
    assert.match(template, /id="personal-attention-count"/);
    assert.match(client, /--shortcut-cols/);
    assert.match(client, /ppt_master:\s*'PPT 智能制作'/);
    assert.match(client, /recentRuns/);
    assert.match(styles, /repeat\(var\(--shortcut-cols,\s*6\)/);
});

test('个人工作台首页展示更多条数且按内容自适应高度，避免底部大面积留白', () => {
    const server = read('server/services/personal-workbench.js');
    const client = read('client/chat/personal-workbench.js');
    const styles = read('client/chat/styles/workspaces/personal.css');

    assert.match(server, /attention:\s*8/);
    assert.match(server, /recentSource:\s*8/);
    assert.match(server, /recentWork:\s*24/);
    assert.match(server, /plans:\s*2/);
    assert.match(server, /workflows:\s*2/);
    assert.match(server, /recentRuns:\s*5/);
    assert.match(client, /automationPlans:\s*2/);
    assert.match(client, /automationWorkflows:\s*2/);
    assert.match(client, /automationTotalRows:\s*6/);
    assert.match(client, /filtered\.slice\(0,\s*DISPLAY_LIMITS\.recentWork\)/);
    assert.match(client, /recentRuns\.slice\(0,\s*maxRecentRuns\)/);
    assert.match(styles, /\.personal-row\.personal-automation-run-row\s*\{[\s\S]*?min-height:\s*44px;/);
    assert.match(styles, /\.personal-workbench-grid\s*\{[\s\S]*?flex:\s*0 0 auto;[\s\S]*?grid-template-rows:\s*auto auto;/);
});
