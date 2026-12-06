/* global window, document, Event, EventSource, currentAbortController, getComputedStyle -- Playwright 浏览器端执行上下文 */
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { PDFDocument } = require('pdf-lib');
const { test, expect } = require('@playwright/test');
const { execute, queryOne } = require('../../server/db/client');
const { createToolOrchestrator } = require('../../server/services/agent-tool-orchestrator');
const { saveAssistantMessage } = require('../../server/services/chat-messages');
const { writeSnapshot } = require('../../server/services/realtime-stream-snapshot');
const { enqueueChannelDelivery } = require('../../server/services/agent-channel-adapters');
const { recordAgentEvent } = require('../../server/services/agent-event-log');

async function loginAndSession(page, title) {
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
    const headers = { 'x-csrf-token': csrf };
    const created = await page.request.post('/api/sessions', { headers, data: { title } });
    expect(created.ok()).toBeTruthy();
    return { session: await created.json(), headers };
}

async function openSession(page, id) {
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app')).toBeVisible({ timeout: 20000 });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('chat.tasks')?.attach));
    await page.evaluate(sessionId => window.Pivot.legacy.selectSession(sessionId), id);
}

async function refreshTask(page, runId) {
    await page.evaluate(async id => {
        const element = [...document.querySelectorAll('[data-chat-agent-run-id]')].find(node => node.dataset.chatAgentRunId === id);
        const api = window.Pivot.moduleApi('chat.tasks');
        await api.refresh(api.attach(element, id));
    }, runId);
}

test('跨节点流式快照通过授权接口在任务详情恢复', async ({ page }) => {
    test.setTimeout(60_000);
    const { session } = await loginAndSession(page, '实时快照恢复');
    const user = await queryOne("SELECT id FROM users WHERE username = 'admin'");
    const runId = `snapshot-e2e-${crypto.randomUUID()}`;
    await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata,locked_by,realtime_lease_epoch,lock_expires_at,last_heartbeat_at) VALUES (?,?,?,'实时任务','验证快照','planning',?,'snapshot-e2e',1,NOW()+INTERVAL '5 minutes',NOW())", [runId, user.id, session.id, JSON.stringify({ chatBridge: { version: 1, sessionId: session.id } })]);
    try {
        assertSnapshot(await writeSnapshot({ runId, userId: user.id, leaseOwner: 'snapshot-e2e', leaseEpoch: '1', step: 1,
            snapshot: { runId, step: 1, content: '跨节点恢复的完整正文', partialToolCalls: [] } }));
        await openSession(page, session.id);
        await page.evaluate(async () => { await window.Pivot.legacy.ensureWorkspaceScripts('agent'); });
        await page.evaluate(async id => { await window.Pivot.legacy.openAgentRun(id); }, runId);
        await expect(page.locator('#agent-run-detail-modal')).toBeVisible();
        await page.evaluate(id => window.Pivot.moduleApi('agent.streamingRecovery').refreshAgentStreamingSnapshot(id), runId);
        await expect(page.locator('#agent-run-detail .agent-streaming-panel')).toContainText('跨节点恢复的完整正文');
        await page.reload();
        await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.ensureWorkspaceScripts));
        await page.evaluate(async () => { await window.Pivot.legacy.ensureWorkspaceScripts('agent'); });
        await page.evaluate(async id => { await window.Pivot.legacy.openAgentRun(id); }, runId);
        await page.evaluate(id => window.Pivot.moduleApi('agent.streamingRecovery').refreshAgentStreamingSnapshot(id), runId);
        await expect(page.locator('#agent-run-detail .agent-streaming-panel')).toContainText('跨节点恢复的完整正文');
    } finally { await execute('DELETE FROM agent_runs WHERE id = ?', [runId]); }
});

function assertSnapshot(value) { expect(value).toBe(true); }

test('Web 渠道消息在新连接中按独立游标逐条恢复', async ({ page }) => {
    test.setTimeout(60_000);
    const { session } = await loginAndSession(page, '渠道重放');
    const user = await queryOne("SELECT id, username, nickname, unit, role FROM users WHERE username = 'admin'");
    const binding = `channel-e2e-${crypto.randomUUID()}`;
    await execute("INSERT INTO agent_channel_bindings (id,user_id,channel_type,channel_key,credential_ref,config,notification_policy,status,created_at,updated_at) VALUES (?,?,'web','test','','{}'::jsonb,'{}'::jsonb,'active',NOW(),NOW())", [binding, user.id]);
    try {
        const delivery = await enqueueChannelDelivery(user, { bindingId: binding, idempotencyKey: binding, eventType: 'test', subject: '渠道测试', body: '逐条恢复内容' });
        await openSession(page, session.id);
        const received = await page.evaluate(async () => await new Promise((resolve, reject) => {
            const source = new EventSource('/api/events/channels?after=0', { withCredentials: true });
            const timeout = setTimeout(() => { source.close(); reject(new Error('渠道重放超时')); }, 10000);
            source.addEventListener('agent.channel', event => {
                const data = JSON.parse(event.data);
                if (data.body !== '逐条恢复内容') return;
                clearTimeout(timeout); source.close(); resolve({ id: event.lastEventId, data });
            });
            source.onerror = () => { clearTimeout(timeout); source.close(); reject(new Error('渠道连接失败')); };
        }));
        expect(received.data.deliveryId).toBe(String(delivery.id));
        expect(received.id).toMatch(/^\d+$/);
    } finally {
        await execute('DELETE FROM agent_channel_deliveries WHERE binding_id = ?', [binding]);
        await execute('DELETE FROM agent_channel_bindings WHERE id = ?', [binding]);
    }
});

test('真实持久事件驱动工具执行、完成回看与受控文件下载', async ({ page }) => {
    const { session, headers } = await loginAndSession(page, '执行过程与文件交付');
    const user = await queryOne("SELECT * FROM users WHERE username = 'admin'");
    const runId = `browser-${crypto.randomUUID()}`;
    const run = { id: runId, user_id: user.id, session_id: session.id, status: 'running' };
    await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata,input_tokens,output_tokens,total_tokens,last_heartbeat_at) VALUES (?,?,?,'整理数据并生成结果','生成可下载结果','running',?,200,60,260,NOW())", [runId, user.id, session.id, JSON.stringify({ chatBridge: { version: 1, sessionId: session.id } })]);
    let release;
    let ready;
    const entered = new Promise(resolve => { ready = resolve; });
    const barrier = new Promise(resolve => { release = resolve; });
    const orchestrator = createToolOrchestrator({ enforceToolPolicy: ({ input }) => ({ input, decision: 'allow' }),
        issueToolExecutionGrant: () => null, stageDeferredToolEffect: async () => null });
    const operation = orchestrator.execute({ run, user, tool: { name: 'db.read', idempotent: true },
        context: { stepId: 'query-one' }, execute: async () => { ready(); await barrier; return { rows: [{ value: 1 }, { value: 2 }] }; } });
    await entered;
    try {
        await openSession(page, session.id);
        const card = page.locator(`[data-chat-agent-run-id="${runId}"]`);
        await expect(card).toHaveCount(1);
        await expect(card).toContainText('查询业务数据');
        await expect(card.locator('.chat-task-recent .chat-task-record-meta')).toContainText('执行中');
        await expect(card.locator('.chat-task-record')).toHaveCount(0);
        await expect(card.locator('.message-stats')).not.toContainText('0.0s');
        await page.evaluate(id => window.Pivot.legacy.handleChatAgentStreamingEvent({ runId: id, completed: true, partialToolCalls: [{ name: 'db.read' }] }), runId);
        await expect(card.locator('.chat-task-record-meta')).toContainText('执行中');
        await page.screenshot({ path: path.resolve(__dirname, '../../.tmp/chat-task-running.png') });
        release();
        await operation;
        await refreshTask(page, runId);
        await expect(card.locator('.chat-task-record-meta')).toContainText('完成');
        await expect(card.locator('.chat-task-recent-record')).toHaveCount(1);
        const content = '已整理两条记录，合计为 3。';
        const currentCsrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const generated = await page.request.post('/api/agents/code-renditions', { headers: { ...headers, 'x-csrf-token': currentCsrf }, data: { filename: '执行结果.txt', language: 'txt', content } });
        expect(generated.ok(), `创建文件返回 ${generated.status()}：${generated.ok() ? '' : await generated.text()}`).toBeTruthy();
        const artifact = await generated.json();
        await execute('UPDATE agent_artifacts SET run_id = ? WHERE id = ?', [runId, artifact.artifact.id]);
        await execute('UPDATE agent_artifact_renditions SET run_id = ? WHERE id = ?', [runId, artifact.rendition.id]);
        const answer = '已完成数据整理，结果文件已生成，可以下载。';
        const saved = await saveAssistantMessage({ sessionId: session.id, userId: user.id, content: answer, agentRunId: runId });
        await execute("UPDATE agent_runs SET status = 'completed', final_answer = ?, completed_at = NOW(), updated_at = NOW(), metadata = jsonb_set(metadata, '{chatBridge,messageId}', ?::jsonb) WHERE id = ?", [answer, String(saved.lastInsertRowid), runId]);
        await refreshTask(page, runId);
        await expect(card).toContainText(answer);
        await expect(card).toContainText('执行结果.txt');
        await expect(card.locator('.text-body + .chat-task-artifacts')).toHaveCount(1);
        await expect(card.locator('.chat-task-process')).not.toHaveAttribute('open');
        await expect(card.locator('.chat-task-verification')).toHaveCount(0);
        await expect(card.locator('.chat-task-recent')).toHaveCount(0);
        const [download] = await Promise.all([page.waitForEvent('download'), card.getByRole('button', { name: '下载已生成的结果文件', exact: true }).click()]);
        expect(download.suggestedFilename()).toBe('执行结果.txt');
        expect(fs.readFileSync(await download.path(), 'utf8')).toBe(content);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.selectSession));
        await page.evaluate(id => window.Pivot.legacy.selectSession(id), session.id);
        const restored = page.locator(`[data-chat-agent-run-id="${runId}"]`);
        await expect(restored).toHaveCount(1);
        await expect(restored).toContainText('执行结果.txt');
        await restored.locator('.chat-task-process > summary').click();
        await expect(restored.locator('.chat-task-record')).toHaveCount(1);
        await expect(restored).toContainText('暂无独立核验记录');
        await page.evaluate(() => { document.getElementById('message-container').scrollTop = 0; });
        await page.screenshot({ path: path.resolve(__dirname, '../../.tmp/chat-task-completed-desktop.png'), fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.locator('.sidebar')).toHaveClass(/collapsed/);
        await expect.poll(() => page.locator('.sidebar').evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(1);
        await expect(restored.getByRole('button', { name: '下载已生成的结果文件', exact: true })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
        await page.screenshot({ path: path.resolve(__dirname, '../../.tmp/chat-task-completed-mobile.png'), fullPage: true });
    } finally {
        release();
        await operation.catch(() => {});
        await execute('DELETE FROM agent_artifacts WHERE run_id = ?', [runId]);
        await execute('DELETE FROM agent_runs WHERE id = ?', [runId]);
    }
});

test('对话菜单可发起 PPT 任务，完成后可打开对应的应用源稿', async ({ page }) => {
    test.setTimeout(90000);
    const { session, headers } = await loginAndSession(page, '对话发起 PPT');
    const title = '项目例会汇报';
    const documentResponse = await page.request.post('/api/apps/presentations', { headers, data: { title, templateId: 'executive-clean' } });
    expect(documentResponse.ok()).toBeTruthy();
    const { presentation } = await documentResponse.json();
    const modelName = `对话 PPT 测试模型 ${crypto.randomUUID()}`;
    expect((await page.request.post('/api/models', { headers, data: { name: modelName, url: process.env.E2E_MODEL_URL, model_name: 'chat-ppt-test' } })).ok()).toBeTruthy();
    const { data: models } = await (await page.request.get('/api/models?limit=100')).json();
    await page.request.put('/api/settings/default-model', { headers, data: { default_model_id: models.find(model => model.name === modelName).id } });

    const runId = 'browser-ppt-result';
    const run = { id: runId, session_id: session.id, title, status: 'completed', terminal: true, messageId: 1000, application: 'presentations',
        started_at: '2026-12-05T10:00:00Z', completed_at: '2026-12-05T10:01:00Z', final_answer: '演示文稿已生成。' };
    let request;
    await page.route('**/api/chat', route => {
        request = route.request().postDataJSON();
        return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'agent_handoff', runId, status: 'queued', automatic: true })}\n\ndata: [DONE]\n\n` });
    });
    await page.route(`**/api/agents/runs/${runId}/chat-feed?*`, route => route.fulfill({ json: {
        run, cursor: { eventSeq: 1 }, nextAfter: 1,
        events: [{ id: 'event:1', seq: 1, kind: 'tool', operationId: 'ppt', title: '生成完整 PPTX 演示文稿', status: 'completed', location: '服务器' }],
        artifacts: [{ id: 'ppt-file', presentationId: presentation.id, title, version: 1, rendition: { id: '101', format: 'pptx', ready: true } }]
    } }));
    const retryKeys = [];
    const retryRun = { id: 'browser-ppt-retry', session_id: session.id, title: '重新制作项目例会汇报', status: 'running', statusText: '正在制作新稿' };
    await page.route(`**/api/agents/runs/${runId}/rerun`, route => {
        retryKeys.push(route.request().headers()['idempotency-key']);
        return retryKeys.length === 1 ? route.fulfill({ status: 503, json: { error: '重跑状态暂不可用，请重试。' } }) : route.fulfill({ status: 202, json: { run: retryRun } });
    });
    await page.route(`**/api/agents/runs/${retryRun.id}/chat-feed?*`, route => route.fulfill({ json: { run: retryRun,
        events: [], artifacts: [], cursor: { eventSeq: 1 }, nextAfter: 1 } }));
    await openSession(page, session.id);
    await page.waitForFunction(() => Boolean(document.getElementById('model-selector')?.value));
    await page.locator('#chat-tools-menu-btn').click();
    const [fileChooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('menuitem', { name: '选择文件', exact: true }).click()]);
    const notes = await PDFDocument.create();
    notes.addPage().drawText('Budget confirmation is pending.');
    notes.addPage().drawText('The review is scheduled for Friday.');
    await fileChooser.setFiles({ name: '例会纪要.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await notes.save()) });
    await expect(page.locator('#attachment-preview')).toContainText('例会纪要.pdf');
    await page.locator('#user-input').fill('根据已经录入的会议纪要制作项目例会汇报');
    await page.locator('#chat-tools-menu-btn').click();
    await page.getByRole('menuitem', { name: '制作 PPT' }).click();
    await expect(page.locator('#chat-selected-app-pill')).toBeVisible();
    await expect(page.locator('#chat-selected-app-pill-label')).toHaveText('制作 PPT');
    await expect(page.locator('#user-input')).toHaveValue('根据已经录入的会议纪要制作项目例会汇报');
    await page.locator('#user-input').press('Enter');

    const card = page.locator(`[data-chat-agent-run-id="${runId}"]`);
    await expect(card.locator('.text-body')).toContainText(run.final_answer);
    expect(request.chatMode).toBe('presentation');
    expect(request.content).toMatch(/^根据已经录入的会议纪要制作项目例会汇报/);
    expect(request.content).toContain('The review is scheduled for Friday.');
    await expect(card.locator('.chat-task-process > summary')).toContainText('用时 1.0 分钟');
    await expect(card.locator('.chat-task-process')).not.toHaveAttribute('open');
    await card.screenshot({ path: path.resolve(__dirname, '../../.tmp/chat-ppt-result-desktop.png'), animations: 'disabled' });
    await card.locator('.chat-task-process > summary').press('Enter');
    await expect(card.locator('.chat-task-record')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.locator('.sidebar').evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(1);
    const result = card.locator('.text-body + .chat-task-artifacts');
    await expect(result.getByRole('button', { name: '下载已生成的结果文件' })).toBeVisible();
    await expect(card.locator('[data-message-action="regenerate"]')).toHaveCount(0);
    const retry = result.getByRole('button', { name: '重新制作 PPT，保留本次结果' });
    await retry.click();
    await expect(card.locator('.chat-task-feedback')).toContainText('重跑状态暂不可用');
    await expect(card.locator('.text-body')).toContainText(run.final_answer);
    await retry.click();
    await expect(page.locator(`[data-chat-agent-run-id="${retryRun.id}"] .chat-task-status-summary`)).toHaveText(retryRun.statusText);
    expect(retryKeys).toEqual([expect.any(String), retryKeys[0]]);
    await expect(result.getByRole('button', { name: '下载已生成的结果文件' })).toBeVisible();
    expect(await result.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBeTruthy();
    await card.screenshot({ path: path.resolve(__dirname, '../../.tmp/chat-ppt-result-mobile.png'), animations: 'disabled' });
    await result.getByRole('button', { name: '在 PPT 应用中打开源稿' }).click();
    await expect(page.locator('#presentation-title-input')).toHaveValue(title, { timeout: 15000 });
});

test('聊天应用菜单可选择 PDF 工具，后台作业完成后在原消息下载或打开任务', async ({ page }) => {
    test.setTimeout(90000);
    const { session, headers } = await loginAndSession(page, '聊天的 PDF 作业');
    const model = await page.request.post('/api/models', { headers, data: { name: '对话应用模型', url: process.env.E2E_MODEL_URL, model_name: 'chat-apps-test' } });
    expect(model.ok()).toBeTruthy();
    const runId = 'browser-chat-pdf';
    let sent;
    let reads = 0;
    await page.route('**/api/chat', route => {
        sent = route.request().postDataJSON();
        return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'agent_handoff', runId, status: 'queued', automatic: true })}\n\ndata: [DONE]\n\n` });
    });
    await page.route(`**/api/agents/runs/${runId}/chat-feed?*`, route => {
        const done = ++reads > 1;
        return route.fulfill({ json: { run: { id: runId, session_id: session.id, status: 'completed', terminal: true, messageId: 10, final_answer: '文件已提交处理。' },
            cursor: { eventSeq: 1 }, nextAfter: 1, events: [], artifacts: [], applicationJobs: [{ id: '29', application: 'pdf-tools', operation: 'searchable_pdf', title: '会议资料.pdf',
                status: done ? 'succeeded' : 'processing', progress: done ? 100 : 48, sourcePages: 2, processedPages: done ? 2 : 1,
                files: done ? [{ id: '30', title: '可搜索资料.pdf' }] : [] }, { id: '28', application: 'pdf-tools', operation: 'merge', title: '旧会议资料.pdf',
                status: 'succeeded', progress: 100, files: [{ id: '27', title: '旧合并稿.pdf' }] }] } });
    });
    await page.route('**/api/apps/pdf-tools/outputs/30/download', route => route.fulfill({ body: 'test-pdf', headers: { 'Content-Disposition': 'attachment; filename=result.pdf' } }));
    await page.route('**/api/apps/pdf-tools/jobs/29', route => route.fulfill({ json: {
        job: { id: 29, status: 'succeeded', progress: 100, config: { operation: 'searchable_pdf' } }, file: { originalName: '会议资料.pdf' }, outputs: []
    } }));
    await openSession(page, session.id);
    await page.waitForFunction(() => Boolean(document.getElementById('model-selector')?.value));
    await page.locator('#chat-tools-menu-btn').click();
    for (const label of ['制作 PPT', '思维导图', '文字识别', '公文写作']) await expect(page.getByRole('menuitem', { name: label, exact: true })).toBeVisible();
    await page.getByRole('menuitem', { name: 'PDF 工具', exact: true }).click();
    await expect(page.locator('#chat-selected-app-pill')).toBeVisible();
    await expect(page.locator('#chat-selected-app-pill-label')).toHaveText('PDF 工具');
    await expect(page.locator('#user-input')).toHaveValue('');
    await page.locator('#user-input').fill('生成可搜索 PDF');
    await page.locator('#user-input').press('Enter');
    const card = page.locator(`[data-chat-agent-run-id="${runId}"]`);
    const revisedJob = card.locator('.chat-task-app-job').filter({ hasText: '生成可搜索 PDF' });
    await expect(revisedJob).toContainText('处理完成 · 已处理 2/2 页', { timeout: 12000 });
    await expect(card.getByRole('button', { name: '下载 旧合并稿.pdf' })).toBeVisible();
    expect(sent.chatMode).toBe('pdf-tools');
    const download = page.waitForEvent('download');
    await revisedJob.getByRole('button', { name: '下载 可搜索资料.pdf' }).click();
    expect((await download).suggestedFilename()).toBe('可搜索资料.pdf');
    await revisedJob.getByRole('button', { name: '在应用工作台中打开处理任务' }).click();
    await expect(page.locator('#pdf-detail-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#pdf-detail-title')).toHaveText('会议资料.pdf');
});

test('审批卡不被模型流覆盖，明确绑定决定并在断线时保留最后确认状态', async ({ page }) => {
    const { session } = await loginAndSession(page, '审批与连接状态');
    let stage = 'approval_required';
    let unavailable = false;
    let decision;
    const binding = { inputHash: 'a'.repeat(64), key: 'operation-one', requestedAt: '2026-10-20T08:00:00+08:00' };
    const run = () => ({ id: 'browser-approval', session_id: session.id, status: stage, title: '更新指定文件',
        waiting: stage === 'approval_required', terminal: false, updated_at: '2026-10-20T08:01:00+08:00' });
    await page.route(/\/api\/agents\/runs\/chat-active(?:\?.*)?$/, route => route.fulfill({ json: { runs: [run(), run()] } }));
    await page.route('**/api/agents/runs/browser-approval/chat-feed?*', route => unavailable ? route.fulfill({ status: 503, json: { error: '暂不可用' } }) : route.fulfill({ json: {
        run: run(), events: [], legacySteps: [], artifacts: [], verification: stage === 'verifying' ? { status: 'verified', label: '结果已通过核验' } : { status: 'unknown' }, older: { hasMore: false },
        cursor: { eventSeq: stage === 'approval_required' ? 2 : 3 }, nextAfter: stage === 'approval_required' ? 2 : 3,
        approval: stage === 'approval_required' ? { title: '修改指定文件', location: '我的电脑', binding, expiresAt: '2099-01-01T08:00:00+08:00', fields: [{ label: '文件范围', value: '已授权工作目录' }] } : null,
        pollAfterMs: stage === 'approval_required' ? null : 4000
    } }));
    await page.route('**/api/agents/runs/browser-approval/approval', route => {
        decision = route.request().postDataJSON();
        stage = 'running';
        return route.fulfill({ json: { success: true, run: run() } });
    });
    await openSession(page, session.id);
    const card = page.locator('[data-chat-agent-run-id="browser-approval"]');
    await expect(card).toHaveCount(1);
    await expect(card.locator('.chat-task-process')).not.toHaveAttribute('open');
    await expect(card).toContainText('已授权工作目录');
    await page.evaluate(() => window.Pivot.legacy.handleChatAgentStreamingEvent({ runId: 'browser-approval', completed: true, partialToolCalls: [{ name: 'workspace.patch' }] }));
    await expect(card.getByRole('button', { name: '允许当前操作并继续任务', exact: true })).toBeVisible();
    await card.getByRole('button', { name: '允许当前操作并继续任务', exact: true }).click();
    await expect(card.locator('.chat-task-approval')).toHaveCount(0);
    expect(decision).toEqual({ approve: true, ...binding });
    unavailable = true;
    await refreshTask(page, 'browser-approval');
    await expect(card).toContainText('暂时无法确认最新状态');
    await expect(card).toContainText('上次状态 正在处理任务');
    const reconnect = page.waitForRequest(request => request.url().includes('/agents/runs/browser-approval/chat-feed?'));
    await card.getByRole('button', { name: '重新获取任务最新状态', exact: true }).click();
    await reconnect;
    unavailable = false;
    await refreshTask(page, 'browser-approval');
    await expect(card).not.toContainText('暂时无法确认最新状态');
    stage = 'verifying';
    await refreshTask(page, 'browser-approval');
    await expect(card).toContainText('正在核验结果');
    await expect(card).not.toContainText('结果已通过核验');
});

test('实时连接持续不可用时，已成功刷新过的待审批任务仍通过轮询恢复', async ({ page }) => {
    const { session } = await loginAndSession(page, '断线时的审批恢复');
    const runId = 'approval-poll-fallback';
    let reads = 0;
    const run = (status = 'approval_required') => ({ id: runId, session_id: session.id, status, title: '等待资料更新授权', terminal: status === 'completed' });
    await page.addInitScript(() => {
        const NativeEventSource = window.EventSource;
        window.EventSource = class extends NativeEventSource {
            constructor(url, options) {
                super(url, options);
                if (String(url).endsWith('/events?channels=1')) this.addEventListener('error', () => this.close(), { once: true });
            }
        };
    });
    await page.route(/\/api\/events\?channels=1$/, route => route.abort());
    await page.route(/\/api\/agents\/runs\/chat-active(?:\?.*)?$/, route => route.fulfill({ json: { runs: [run()] } }));
    await page.route(`**/api/agents/runs/${runId}/chat-feed?*`, route => {
        reads += 1;
        const complete = reads >= 3;
        return route.fulfill({ json: { run: { ...run(complete ? 'completed' : 'approval_required'), messageId: complete ? 1 : null,
            final_answer: complete ? '授权完成，已更新资料。' : '' },
        cursor: { eventSeq: reads }, nextAfter: reads, pollAfterMs: null, artifacts: [], events: [],
        approval: complete ? null : { title: '更新资料', location: '服务器', binding: { inputHash: 'a'.repeat(64) } } } });
    });
    await openSession(page, session.id);
    const card = page.locator(`[data-chat-agent-run-id="${runId}"]`);
    await expect(card.locator('.chat-task-approval')).toBeVisible();
    await expect(card.locator('.chat-task-status-summary')).toHaveText('等待操作授权');
    await expect(card.locator('.text-body')).toHaveText('授权完成，已更新资料。', { timeout: 22000 });
    await expect(card.locator('.chat-task-approval')).toHaveCount(0);
    expect(reads).toBeGreaterThanOrEqual(3);
});

test('等待输入与核验故障显示具体缺口，部分完成不显示为完整成功', async ({ page }) => {
    const { session } = await loginAndSession(page, '汇报交付待处理');
    let status = 'needs_input';
    let verification = { status: 'needs_input', label: '需要补充业务信息', needsBusinessInput: true, missing: ['请确认汇报统计期间'] };
    const run = () => ({ id: 'waiting-report', session_id: session.id, status, title: '数据汇报', updated_at: new Date().toISOString(), terminal: status === 'partial' });
    await page.route(/\/api\/agents\/runs\/chat-active(?:\?.*)?$/, route => route.fulfill({ json: { runs: [run()] } }));
    await page.route('**/api/agents/runs/waiting-report/chat-feed?*', route => route.fulfill({ json: {
        run: run(), verification, artifacts: [], events: [], cursor: { eventSeq: 1 }, nextAfter: 1, pollAfterMs: null
    } }));
    await openSession(page, session.id);
    const card = page.locator('[data-chat-agent-run-id="waiting-report"]');
    await expect(card.locator('.chat-task-verification')).toContainText('请补充：请确认汇报统计期间');
    verification = { status: 'needs_input', label: '核验等待超时，已有结果已保留', missing: [], needsBusinessInput: false };
    await refreshTask(page, 'waiting-report');
    await expect(card.locator('.chat-task-verification')).toContainText('核验等待超时');
    await expect(card.locator('.chat-task-verification')).not.toContainText('请补充');
    status = 'partial';
    await refreshTask(page, 'waiting-report');
    await expect(card.locator('.chat-task-panel')).toHaveAttribute('data-task-completed', 'false');
    await expect(card.locator('.chat-task-panel')).toHaveAttribute('data-tone', 'warning');
});

test('认证刷新暂不可用保留当前任务界面，恢复后继续使用原会话', async ({ page }) => {
    const { session } = await loginAndSession(page, '服务恢复');
    await openSession(page, session.id);
    let unavailable = true;
    await page.route('**/api/sessions?auth-recovery-test=1', route => route.fulfill({ status: 401, json: { code: 'TOKEN_EXPIRED' } }));
    await page.route('**/api/auth/me', route => unavailable ? route.fulfill({ json: { authenticated: false, code: 'TOKEN_EXPIRED' } }) : route.continue());
    await page.route('**/api/auth/refresh', route => unavailable ? route.fulfill({ status: 503, json: { code: 'AUTH_SERVICE_UNAVAILABLE' } }) : route.continue());
    const message = await page.evaluate(async () => {
        try { await window.Pivot.api.fetch('/api/sessions?auth-recovery-test=1'); } catch (error) { return error.message; }
    });
    expect(message).toContain('认证服务暂时不可用');
    await expect(page.locator('#app')).toBeVisible();
    expect(await page.evaluate(() => Boolean(window.Pivot.legacy.currentUser?.id))).toBe(true);
    unavailable = false;
    await page.evaluate(() => window.Pivot.api.refreshAccessToken());
    await expect(page.locator('#app')).toBeVisible();
    expect((await page.request.get('/api/sessions')).ok()).toBeTruthy();
});

test('多任务卡补充与暂停绑定指定任务，历史翻页和迟到响应不串会话', async ({ page }) => {
    const { session, headers } = await loginAndSession(page, '多任务与执行历史');
    const created = await page.request.post('/api/sessions', { headers, data: { title: '另一会话' } });
    expect(created.ok()).toBeTruthy();
    const other = await created.json();
    const statuses = { 'browser-task-a': 'needs_input', 'browser-task-b': 'running' };
    const operations = [];
    let hold = false;
    let releaseHeld;
    let held;
    const holding = new Promise(resolve => { held = resolve; });
    const run = id => ({ id, session_id: session.id, status: statuses[id], title: id.endsWith('a') ? '资料检查' : '订单报告',
        updated_at: '2026-10-20T08:02:00+08:00', waiting: statuses[id] === 'needs_input', terminal: false,
        final_answer: id.endsWith('a') ? '已保留资料检查结果。' : '' });
    await page.route(/\/api\/agents\/runs\/chat-active(?:\?.*)?$/, route => route.fulfill({ json: {
        runs: new URL(route.request().url()).searchParams.get('sessionId') === String(session.id) ? [run('browser-task-a'), run('browser-task-b')] : []
    } }));
    await page.route(/\/api\/agents\/runs\/browser-task-[ab]\/chat-feed\?/, async route => {
        const url = new URL(route.request().url());
        const id = url.pathname.split('/')[4];
        if (hold && id === 'browser-task-b') {
            held();
            await new Promise(resolve => { releaseHeld = resolve; });
        }
        const old = url.searchParams.has('before');
        const delta = url.searchParams.has('after');
        const records = !delta && id.endsWith('b') ? Array.from({ length: old ? 3 : 30 }, (_, index) => {
            const seq = old ? index + 1 : index + 4;
            return { id: `event:${seq}`, seq, kind: 'tool', operationId: `op-${seq}`, status: 'completed', title: `读取第 ${seq} 份资料`, at: '2026-10-20T08:00:00+08:00' };
        }) : [];
        return route.fulfill({ json: { run: run(id), events: records, legacySteps: [], artifacts: [], verification: { status: 'unknown' },
            cursor: { eventSeq: 34 }, nextAfter: 34, older: { hasMore: !old && id.endsWith('b'), before: old ? 1 : 4 },
            pollAfterMs: statuses[id] === 'running' ? 4000 : null } });
    });
    await page.route(/\/api\/agents\/runs\/browser-task-[ab]\/(?:pause|control-messages)$/, route => {
        const parts = new URL(route.request().url()).pathname.split('/');
        const id = parts[4];
        operations.push({ id, action: parts[5], body: route.request().postDataJSON() });
        if (parts[5] === 'pause') statuses[id] = 'needs_input';
        return route.fulfill({ json: { success: true, run: run(id) } });
    });
    await openSession(page, session.id);
    const card = page.locator('[data-chat-agent-run-id="browser-task-b"]');
    const disclosure = card.locator('.chat-task-process > summary');
    await expect(card.locator('.chat-task-recent-record')).toHaveCount(3);
    await expect(card.locator('.chat-task-record')).toHaveCount(0);
    await expect(disclosure).toContainText('已加载 30 项操作');
    await expect(card.getByRole('button', { name: '为当前任务补充要求' })).toHaveCount(0);
    await disclosure.press('Enter');
    await expect(disclosure).toBeFocused();
    await expect(card.locator('.chat-task-record')).toHaveCount(30);
    await card.getByRole('button', { name: '加载更早的执行记录', exact: true }).click();
    await expect(card.locator('.chat-task-record')).toHaveCount(33);
    await expect(card.locator('.chat-task-record').first()).toContainText('第 1 份资料');
    await disclosure.press('Enter');
    await expect(card.locator('.chat-task-record')).toHaveCount(0);
    await refreshTask(page, 'browser-task-b');
    await expect(card.locator('.chat-task-process')).not.toHaveAttribute('open');
    await expect(card.locator('.chat-task-recent-record')).toHaveCount(3);
    await disclosure.press('Enter');
    await expect(card.locator('.chat-task-record')).toHaveCount(33);
    const stoppedText = await page.evaluate(async () => {
        let aborted = false;
        currentAbortController = { pivotAgentRunId: 'browser-task-b', abort() { aborted = true; } };
        await window.Pivot.legacy.cancelCurrentChatAgent();
        const interrupted = aborted && currentAbortController.pivotSupersededBySend === true;
        currentAbortController = null;
        return interrupted;
    });
    expect(stoppedText).toBe(true);
    expect(operations).toHaveLength(0);
    await expect(page.locator('#chat-task-composer-bar')).toHaveCount(0);
    await expect(page.locator('.input-area [data-task-action]')).toHaveCount(0);
    await page.evaluate(() => { window.Pivot.legacy.showInputPrompt = async () => '只处理已付款订单，保留异常依据。'; });
    await card.getByRole('button', { name: '为当前任务补充要求', exact: true }).click();
    await expect.poll(() => operations.length).toBe(1);
    expect(operations[0]).toMatchObject({ id: 'browser-task-b', action: 'control-messages', body: { type: 'steer', payload: { instruction: '只处理已付款订单，保留异常依据。' } } });
    await card.getByRole('button', { name: '暂停当前任务，可随后继续', exact: true }).click();
    await expect(card).toContainText('任务有待处理事项');
    expect(operations[1].id).toBe('browser-task-b');
    await expect(page.locator('[data-chat-agent-run-id="browser-task-a"]')).toContainText('已保留资料检查结果');
    hold = true;
    await page.evaluate(() => {
        const element = document.querySelector('[data-chat-agent-run-id="browser-task-b"]');
        const tasks = window.Pivot.moduleApi('chat.tasks');
        void tasks.refresh(tasks.attach(element, 'browser-task-b'));
    });
    await holding;
    await page.evaluate(id => window.Pivot.legacy.selectSession(id), other.id);
    releaseHeld();
    await page.waitForTimeout(150);
    await expect(page.locator('#message-container [data-chat-agent-run-id]')).toHaveCount(0);
    await expect(page.locator('#chat-task-composer-bar')).toHaveCount(0);
});

test('任务长文本、审批和文件卡适配深浅主题与桌面及窄屏', async ({ page }) => {
    const { session } = await loginAndSession(page, '任务主题与窄屏');
    const run = { id: 'browser-layout', session_id: session.id, status: 'approval_required', title: '核对指定资料并生成部门异常汇总报告', waiting: true, terminal: false };
    await page.route(/\/api\/agents\/runs\/chat-active(?:\?.*)?$/, route => route.fulfill({ json: { runs: [run] } }));
    await page.route('**/api/agents/runs/browser-layout/chat-feed?*', route => route.fulfill({ json: {
        run, events: [
            { id: 'event:1', seq: 1, kind: 'tool', operationId: 'long-operation', title: '查询已授权业务数据并核对异常来源', status: 'failed',
                location: '外部服务', detail: '外部数据源暂时无法连接，请检查已授权连接状态。'.repeat(4), durationMs: 1200 },
            { id: 'event:2', seq: 2, kind: 'tool', operationId: 'tool-discovery', title: '搜索可用工具', status: 'completed', location: '服务器' }
        ], legacySteps: [],
        cursor: { eventSeq: 2 }, nextAfter: 2, older: { hasMore: false }, pollAfterMs: null, verification: { status: 'unknown' },
        approval: { title: '更新指定结果文件', location: '隔离执行环境', fields: [{ label: '文件范围', value: '授权工作区内的结果目录，完整范围可在任务详情中核对。' }],
            binding: { inputHash: 'a'.repeat(64), key: 'layout', requestedAt: '2026-10-20T08:00:00+08:00' }, expiresAt: '2099-01-01T08:00:00+08:00' },
        artifacts: [{ id: 'result', title: '部门异常统计与整改建议报告及来源明细.xlsx', version: 2, rendition: { id: 'rendition', format: 'xlsx', byteSize: 10240, status: 'ready', ready: true } }]
    } }));
    await openSession(page, session.id);
    const card = page.locator('[data-chat-agent-run-id="browser-layout"]');
    await expect(card.locator('.chat-task-approval')).toBeVisible();
    await expect(card.locator('.chat-task-record')).toHaveCount(0);
    await card.locator('.chat-task-process > summary').click();
    await expect(card.locator('.chat-task-record')).toHaveCount(2);
    for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        for (const width of [1280, 390, 320]) {
            await page.setViewportSize({ width, height: 1000 });
            if (width < 720) await expect.poll(() => page.locator('.sidebar').evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(1);
            const metrics = await card.evaluate(node => {
                const panel = node.querySelector('.chat-task-panel');
                const style = getComputedStyle(node);
                const input = document.querySelector('.input-area');
                const artifact = node.querySelector('.chat-task-artifacts');
                return { pageOverflow: document.documentElement.scrollWidth > window.innerWidth, panelOverflow: panel.scrollWidth > panel.clientWidth + 1,
                    inputOverflow: input.scrollWidth > input.clientWidth + 1, foreground: style.color, background: style.backgroundColor,
                    artifactText: getComputedStyle(artifact.querySelector('.chat-task-artifact-title')).color, artifactBackground: getComputedStyle(artifact).backgroundColor };
            });
            expect(metrics.pageOverflow, `${colorScheme} ${width} 页面`).toBe(false);
            expect(metrics.panelOverflow, `${colorScheme} ${width} 任务`).toBe(false);
            expect(metrics.inputOverflow, `${colorScheme} ${width} 输入区`).toBe(false);
            const titleLines = await card.locator('[data-task-operation="long-operation"] .chat-task-record-title-text').evaluate(node =>
                Math.ceil(node.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(node).lineHeight)));
            expect(titleLines, `${colorScheme} ${width} 长步骤标题`).toBeLessThanOrEqual(3);
            const discoveryRow = card.locator('.chat-task-record').filter({ hasText: '搜索可用工具' });
            const titleAndLocation = await discoveryRow.evaluate(node => {
                const title = node.querySelector('.chat-task-record-title-text').getBoundingClientRect();
                const location = node.querySelector('.chat-task-record-location').getBoundingClientRect();
                return Math.abs(title.top - location.top);
            });
            expect(titleAndLocation, `${colorScheme} ${width} 步骤名称与位置`).toBeLessThan(3);
            await expect(page.locator('#chat-task-composer-bar')).toHaveCount(0);
            const luminance = rgb => {
                const channels = rgb.match(/[\d.]+/g).slice(0, 3).map(value => Number(value) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
                return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
            };
            const foreground = luminance(metrics.foreground);
            const background = luminance(metrics.background);
            expect((Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05), `${colorScheme} ${width} 正文对比度`).toBeGreaterThanOrEqual(4.5);
            const artifactText = luminance(metrics.artifactText);
            const artifactBackground = luminance(metrics.artifactBackground);
            expect((Math.max(artifactText, artifactBackground) + 0.05) / (Math.min(artifactText, artifactBackground) + 0.05), `${colorScheme} ${width} 文件标题对比度`).toBeGreaterThanOrEqual(4.5);
        }
    }
    await page.screenshot({ path: path.resolve(__dirname, '../../.tmp/chat-task-dark-mobile.png'), animations: 'disabled' });
});

test('任务卡保留过程展开与控制，停止任务在进度接口失败时仍立即生效', async ({ page }) => {
    const { session } = await loginAndSession(page, '任务卡过程与控制');
    const user = await queryOne("SELECT id FROM users WHERE username = 'admin'");
    const runId = `controls-${crypto.randomUUID()}`;
    await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata,last_heartbeat_at) VALUES (?,?,?,'核对订单并生成汇总','核对订单','running',?,NOW())", [runId, user.id, session.id, JSON.stringify({ chatBridge: { version: 1, sessionId: session.id } })]);
    await page.route(`**/api/agents/runs/${runId}/chat-feed?*`, route => route.fulfill({ status: 503, json: { error: '模拟进度暂时不可用' } }));
    try {
        await openSession(page, session.id);
        const card = page.locator(`[data-chat-agent-run-id="${runId}"]`);
        await expect(card).toContainText('任务进度暂时无法读取');
        await expect(card).toContainText('核对订单并生成汇总');
        await expect(card.locator('.chat-task-process')).not.toHaveAttribute('open');
        await card.locator('.chat-task-process > summary').click();
        await expect(card.locator('.chat-task-process')).toHaveAttribute('open');
        await card.locator('.chat-task-process > summary').click();
        await expect(card.locator('.chat-task-process')).not.toHaveAttribute('open');
        await expect(page.locator('#chat-task-composer-bar')).toHaveCount(0);
        await page.screenshot({ path: path.resolve(__dirname, '../../.tmp/task-card-only-desktop.png') });
        const cancelled = page.waitForResponse(response => response.url().endsWith(`/agents/runs/${runId}/cancel`));
        await card.getByRole('button', { name: '停止当前任务的后续处理', exact: true }).click();
        expect((await cancelled).ok()).toBeTruthy();
        await expect(card).toContainText('任务已停止');
        await expect(card).toContainText('已停止后续处理，已完成操作保留记录');
        await expect(card.getByRole('button', { name: '停止当前任务的后续处理', exact: true })).toHaveCount(0);
        await expect(page.locator('#chat-task-composer-bar')).toHaveCount(0);
        expect((await queryOne('SELECT status FROM agent_runs WHERE id = ?', [runId])).status).toBe('cancelled');
        await page.screenshot({ path: path.resolve(__dirname, '../../.tmp/task-controls-stopped-desktop.png') });
    } finally { await execute('DELETE FROM agent_runs WHERE id = ?', [runId]); }
});

test('停止确认不被迟到的运行快照覆盖，操作按钮有处理中反馈', async ({ page }) => {
    const { session } = await loginAndSession(page, '停止确认竞争');
    const id = 'stop-race';
    let cancelled = false;
    let hold = false;
    let releaseOld;
    let entered;
    const barrier = new Promise(resolve => { entered = resolve; });
    const run = () => ({ id, session_id: session.id, title: '生成业务报告', status: cancelled ? 'cancelled' : 'running', terminal: cancelled, waiting: false });
    await page.route(/\/api\/agents\/runs\/chat-active(?:\?.*)?$/, route => route.fulfill({ json: { runs: [run()] } }));
    await page.route(`**/api/agents/runs/${id}/chat-feed?*`, async route => {
        const stale = run();
        if (hold && !cancelled) { entered(); await new Promise(resolve => { releaseOld = resolve; }); }
        if (cancelled) return route.fulfill({ status: 503, json: { error: '停止后记录读取异常' } }).catch(() => {});
        return route.fulfill({ json: { run: stale, events: [], artifacts: [], legacySteps: [], cursor: { eventSeq: 1 }, nextAfter: 1, older: { hasMore: false }, pollAfterMs: 4000 } }).catch(() => {});
    });
    await page.route(`**/api/agents/runs/${id}/cancel`, async route => {
        await new Promise(resolve => setTimeout(resolve, 350));
        cancelled = true;
        return route.fulfill({ json: { success: true, run: run() } });
    });
    await openSession(page, session.id);
    const card = page.locator(`[data-chat-agent-run-id="${id}"]`);
    await expect(card).toContainText('正在处理任务');
    hold = true;
    await page.evaluate(() => {
        const tasks = window.Pivot.moduleApi('chat.tasks');
        void tasks.refresh(tasks.attach(document.querySelector('[data-chat-agent-run-id="stop-race"]'), 'stop-race'));
    });
    await barrier;
    await card.getByRole('button', { name: '停止当前任务的后续处理', exact: true }).click();
    await expect(card).toContainText('正在停止…');
    await expect(card).toContainText('任务已停止');
    releaseOld();
    await page.waitForTimeout(200);
    await expect(card.locator('.chat-task-status-summary')).toHaveText('任务已停止');
    await expect(page.locator('#chat-task-composer-bar')).toHaveCount(0);
});

test('历史任务首次拒绝访问或分页期间撤权时清除正文和缓存，迟到的历史不会重新出现', async ({ page }) => {
    const { session } = await loginAndSession(page, '历史任务访问变化');
    const user = await queryOne("SELECT id FROM users WHERE username = 'admin'");
    const storedId = `revoked-initial-${crypto.randomUUID()}`;
    const liveId = `revoked-history-${crypto.randomUUID()}`;
    const note = '此前已经授权的历史正文';
    for (const id of [storedId, liveId]) {
        await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata) VALUES (?,?,?,'访问变化','核对资料','completed',?)",
            [id, user.id, session.id, JSON.stringify({ chatBridge: { version: 1, sessionId: session.id } })]);
        await saveAssistantMessage({ sessionId: session.id, userId: user.id, content: note, agentRunId: id });
    }
    let holdPage;
    let releasePage;
    const olderSeen = new Promise(resolve => { holdPage = resolve; });
    const delayed = new Promise(resolve => { releasePage = resolve; });
    let denied = false;
    await page.route(`**/api/agents/runs/${storedId}/chat-feed?*`, route => route.fulfill({ status: 403, json: { error: '资料已撤回。' } }));
    await page.route(`**/api/agents/runs/${liveId}/chat-feed?*`, async route => {
        const history = new URL(route.request().url()).searchParams.has('before');
        const run = { id: liveId, session_id: session.id, status: 'completed', terminal: true, messageId: 1, final_answer: note };
        if (history) {
            holdPage();
            await delayed;
            await route.fulfill({ json: { run, cursor: { eventSeq: 2 }, events: [{ id: 'older', seq: 1, kind: 'tool', status: 'completed', title: '已撤权操作详情' }], older: { hasMore: false } } }).catch(() => {});
            return;
        }
        if (denied) return route.fulfill({ status: 403, json: { error: '资料已撤回。' } });
        return route.fulfill({ json: { run, cursor: { eventSeq: 2 }, nextAfter: 2,
            events: [{ id: 'current', seq: 2, kind: 'tool', status: 'completed', title: '已授权操作' }],
            artifacts: [{ id: 'old-file', title: '原有附件', rendition: null }], older: { before: 2, hasMore: true } } });
    });
    const unavailable = '任务已删除或当前账号无权查看';
    const assertCleared = async card => {
        await expect(card).toContainText(unavailable);
        await expect(card.locator('.text-body')).toBeEmpty();
        await expect(card.locator('[data-message-action="copy"], .chat-task-artifacts, .chat-task-operation')).toHaveCount(0);
        expect(await card.evaluate(node => Boolean(node._rawMessageContent || node.closest('.message')._rawMessageContent))).toBe(false);
    };
    try {
        await openSession(page, session.id);
        await assertCleared(page.locator(`[data-chat-agent-run-id="${storedId}"]`));
        const card = page.locator(`[data-chat-agent-run-id="${liveId}"]`);
        await expect(card.locator('.text-body')).toContainText(note);
        await expect(card.locator('.chat-task-artifacts')).toContainText('原有附件');
        await card.locator('.chat-task-process > summary').click();
        await card.getByRole('button', { name: '加载更早的执行记录' }).click();
        await olderSeen;
        denied = true;
        await refreshTask(page, liveId);
        releasePage();
        await assertCleared(card);
        await expect(card.getByRole('button', { name: '加载更早的执行记录' })).toHaveCount(0);
        const cachedText = await page.evaluate(() => {
            const virtualizer = window.Pivot.moduleApi('chat.messageVirtualizer');
            if (!virtualizer.isActive()) return null;
            window.Pivot.moduleApi('chat.tasks').detachAll();
            virtualizer.prepareForLiveAppend();
            return document.getElementById('message-container').textContent;
        });
        expect(cachedText).not.toBeNull();
        expect(cachedText).not.toContain(note);
    } finally {
        releasePage();
        await execute('DELETE FROM agent_runs WHERE id IN (?, ?)', [storedId, liveId]);
    }
});

test('重新进入长任务后仍显示早期运行操作，操作结束后从摘要更新', async ({ page }) => {
    const { session } = await loginAndSession(page, '长任务运行摘要');
    const user = await queryOne("SELECT id FROM users WHERE username = 'admin'");
    const id = `long-task-${crypto.randomUUID()}`;
    await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata,last_heartbeat_at) VALUES (?,?,?,'汇总多份资料','汇总资料','running',?,NOW())",
        [id, user.id, session.id, JSON.stringify({ chatBridge: { version: 1, sessionId: session.id } })]);
    const event = (type, operationKey, toolTitle) => recordAgentEvent({ runId: id, userId: user.id, type,
        payload: { tool: 'db.read', operationKey, toolTitle } });
    const longTitle = '持续读取大批资料';
    try {
        await event('tool.started', 'long-operation', longTitle);
        for (let i = 0; i < 42; i += 1) await event('tool.completed', `short-${i}`, `读取第 ${i + 1} 份短资料`);
        await openSession(page, session.id);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Boolean(window.Pivot?.legacy?.selectSession));
        await page.evaluate(sessionId => window.Pivot.legacy.selectSession(sessionId), session.id);
        const card = page.locator(`[data-chat-agent-run-id="${id}"]`);
        const running = card.locator('.chat-task-recent-record').filter({ hasText: longTitle });
        await expect(running).toContainText('执行中');
        await expect(card.locator('.chat-task-recent-record')).toHaveCount(3);
        await expect(card.locator('.chat-task-process > summary')).toContainText('已加载 40 项操作');
        await event('tool.completed', 'long-operation', longTitle);
        await refreshTask(page, id);
        await expect(running).toContainText('完成');
        await expect(card.locator('.chat-task-recent-record')).toHaveCount(3);
    } finally { await execute('DELETE FROM agent_runs WHERE id = ?', [id]); }
});

test('历史任务随虚拟列表滚动恢复，输入区不重复显示任务状态', async ({ page }) => {
    const { session } = await loginAndSession(page, '虚拟消息中的任务定位');
    const user = await queryOne("SELECT id FROM users WHERE username = 'admin'");
    const id = `virtual-task-${crypto.randomUUID()}`;
    await execute("INSERT INTO agent_runs (id,user_id,session_id,title,goal,status,metadata) VALUES (?,?,?,'较早任务','查看任务','completed',?)", [id, user.id, session.id, JSON.stringify({ chatBridge: { version: 1, sessionId: session.id } })]);
    await saveAssistantMessage({ sessionId: session.id, userId: user.id, content: '较早任务的已有回答。', agentRunId: id });
    await execute("INSERT INTO messages (session_id,user_id,role,content) SELECT ?,?,'assistant','后续对话第 ' || n::text || ' 条。' FROM generate_series(1,35) n", [session.id, user.id]);
    const run = { id, session_id: session.id, title: '较早任务', status: 'running', terminal: false };
    await page.route(`**/api/agents/runs/${id}/chat-feed?*`, route => route.fulfill({ json: { run, events: [], legacySteps: [], artifacts: [],
        cursor: { eventSeq: 1 }, nextAfter: 1, older: { hasMore: false }, pollAfterMs: 4000 } }));
    try {
        await openSession(page, session.id);
        await expect(page.locator(`[data-chat-agent-run-id="${id}"]`)).toHaveCount(0);
        await page.locator('#message-container').hover();
        await page.mouse.wheel(0, -20000);
        await page.locator('#message-container').evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
        const card = page.locator(`[data-chat-agent-run-id="${id}"]`);
        await expect(card).toHaveCount(1);
        await expect(card.locator('.chat-task-process')).not.toHaveAttribute('open');
        await expect(card.getByRole('button', { name: '停止当前任务的后续处理', exact: true })).toBeVisible();
        await expect(page.locator('#chat-task-composer-bar')).toHaveCount(0);
    } finally { await execute('DELETE FROM agent_runs WHERE id = ?', [id]); }
});
