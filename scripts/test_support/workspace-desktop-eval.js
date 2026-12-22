'use strict';

/* global window */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { queryOne } = require('../../server/db/client');
const { createProject } = require('./workspace-project-scenario');
const { fixture, checkRound } = require('./workspace-turn-acceptance');
const { digest } = require('../../server/services/agent-verification-policy');
const { runGit } = require('../../desktop/local-workspace-automation');

async function connect(page) {
    await page.locator('#username, #retry').first().waitFor({ state: 'visible', timeout: 95000 });
    if (page.url().startsWith('file:')) await page.locator('#retry').click();
    await page.locator('#username').waitFor();
    await page.waitForLoadState('load');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD);
    const login = page.waitForResponse(res => res.url().endsWith('/api/auth/login') && res.request().method() === 'POST');
    await page.locator('#auth-submit').click();
    assert.equal((await login).status(), 200);
    await page.locator('#app').waitFor();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'code-workspace' }));
    const view = page.locator('#code-workspace-view');
    await view.locator('[data-project-action="register"]').click();
    await view.locator('[data-cw="open-sessions"]').click();
    await view.locator('[data-project-action="new"]').click();
    await page.locator('[data-workspace-mode]').selectOption('code');
}

async function request(page, message) {
    const response = page.waitForResponse(res => res.url().endsWith('/api/apps/code-workspace/turns'));
    const input = page.locator('#user-input');
    await input.fill(message);
    await input.press('Enter');
    await Promise.race([page.locator('#confirm-ok-btn').waitFor(), response]);
    if (await page.locator('#confirm-ok-btn').isVisible()) await page.locator('#confirm-ok-btn').click();
    const res = await response;
    const result = await res.json();
    assert.ok(res.ok(), result.code || '项目请求被拒绝');
    return result.data;
}

async function runOrder(page, message, record) {
    const start = Date.now();
    const result = await request(page, message);
    assert.equal(result.kind, 'run');
    const id = result.runId;
    record.runId = id;
    const card = page.locator('[data-chat-agent-run-id="' + id + '"]');
    const dock = page.locator('#chat-task-approval-dock');
    let previous = '';
    while (Date.now() - start < 480000) {
        const row = await queryOne('SELECT status,metadata,total_tokens,user_id FROM agent_runs WHERE id=?', [id]);
        if (row.status !== previous) console.log('桌面任务状态', row.status);
        previous = row.status;
        if (row.status === 'approval_required') {
            const { tool, input, key } = row.metadata.pendingApproval;
            assert.match(tool, /^mcp\.0\.workspace\.(inspect|read|git_status|search|analyze|git_worktree|patch|test|git_diff)$/);
            if (tool.endsWith('.git_worktree')) assert.deepEqual([input.name, input.branch], ['stars', 'codex/stars']);
            if (tool.endsWith('.patch')) assert.ok(input.changes.every(c => ['price.js','render.js'].includes(c.path) && ['replace','write'].includes(c.op)));
            if (tool.endsWith('.test')) {
                assert.equal(input.command, 'node_test');
                assert.deepEqual(input.args, ['cart.test.js','extra.test.js']);
                assert.ok(!input.postgres);
            }
            if (!record.approvals.some(item => item.key === key)) {
                const accept = dock.locator('[data-task-action="approve"]');
                await accept.waitFor();
                const read = dock.locator('[data-task-approval-remember]');
                if (await read.isVisible()) await read.check();
                await accept.click();
                record.approvals.push({ tool, key });
            }
        } else if (['completed','error','needs_input','partial','failed','cancelled'].includes(row.status)) {
            record.status = row.status;
            record.recovery = row.metadata.recovery?.reason;
            record.toolErrors = (await require('../../server/repositories/agent-runs').listSteps(id))
                .filter(step => step.type === 'tool' && step.status === 'error').map(step => step.error_message?.slice(0, 150));
            record.ms = Date.now() - start;
            record.tokens = Number(row.total_tokens);
            const check = row.metadata.taskVerification?.workspaceChecks?.[0];
            record.review = check?.review?.passed;
            record.tests = check?.checks?.map(item => ({ command: item.request, exit: item.exitCode, failures: item.failures }));
            assert.equal(row.status, 'completed');
            assert.ok(record.review && record.tests.some(item => item.exit === 0 && item.failures >= 1));
            if (process.env.PIVOT_SCRIPTED_ORDER === 'true') {
                const { getChatTaskFeed } = require('../../server/services/chat-task-feed');
                const timeline = await getChatTaskFeed(id, { id: row.user_id }, { limit: 100 });
                record.attempts = timeline.events.filter(item => item.kind === 'workspace_progress' && item.stage === 'test')
                    .map(item => [item.commandAttempt, item.status]);
                assert.deepEqual(record.attempts, [[1, 'failed'], [2, 'completed']]);
                assert.deepEqual(record.tests.map(item => item.failures), [1]);
            }
            const files = card.getByRole('region', { name: '本轮文件变更' });
            await files.waitFor();
            const accessible = await files.ariaSnapshot();
            for (const name of ['price.js','render.js','查看本轮变更','累计差异与审查']) assert.ok(accessible.includes(name));
            record.changeCard = true;
            await page.evaluate(() => window.Pivot.moduleApi('chat.workspaceStatus').refresh());
            await page.locator('[data-chat-tree]').selectOption('stars');
            const delivery = await request(page, '可以合并了吗？');
            assert.equal(delivery.kind, 'readiness');
            record.readiness = delivery.answer;
            assert.match(delivery.answer, /同版测试 通过/);
            assert.match(delivery.answer, /远程 CI 未查询/);
            return;
        }
        await delay(350);
    }
    assert.fail('桌面端等待超时');
}

async function evaluateDesktop(message) {
    assert.ok(process.send && /^pivot_test_workspace_[a-f0-9]{20}$/.test(process.env.PG_TEST_SCHEMA) && process.env.PIVOT_E2E_ISOLATED === 'true');
    const { _electron } = require('playwright');
    const { app, flushAllWrites } = require('../../server/app');
    const admin = await queryOne("SELECT id FROM users WHERE username='admin'");
    await queryOne("INSERT INTO models(user_id,name,url,model_name,status,max_input_tokens,max_tokens,tool_call_mode) VALUES (?,'合成项目评测','http://127.0.0.1:1/v1','workspace-eval','active',65536,2400,'disabled') RETURNING id", [admin.id]);
    await require('../../server/services/runtime-settings').saveRuntimeConfigAsync({ chatAgentExecutionEnabled: 1, chatAutoExecutionEnabled: 0 }, admin.id);
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-code-window-'));
    const { root } = createProject(() => {}, fixture);
    const repo = path.join(profile, 'repo');
    fs.renameSync(root, repo);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const remoteUrl = 'http://127.0.0.1:' + server.address().port + '/chat';
    const config = path.join(profile, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ mode: 'remote', remoteUrl, lockServerConfig: true, autoUpdate: { enabled: false } }));
    const env = { ...process.env, PIVOT_DESKTOP_CONFIG: config, PIVOT_E2E_ORDER_PROJECT: 'true' };
    delete env.ELECTRON_RUN_AS_NODE;
    const record = { sample: 'fix', approvals: [], status: 'interrupted', fixture: digest(fixture) };
    let desktop;
    try {
        desktop = await _electron.launch({ timeout: 90000, args: ['--user-data-dir=' + profile, path.resolve('tests/fixtures/workspace-electron.js'), profile], env });
        const page = await desktop.firstWindow({ timeout: 90000 });
        page.setDefaultTimeout(60000);
        await connect(page);
        await runOrder(page, message, record);
        const tree = path.join(repo, '.pivot-worktrees', 'stars');
        const { evidence } = await checkRound(tree, 'fix', fixture, fixture, 'desktop');
        record.holdout = evidence;
        record.mainClean = !(await runGit(repo, ['status', '--porcelain', '--untracked-files=no'])).trim();
        assert.ok(record.mainClean);
        console.log('桌面端输入、修改、复测、变更卡与签名交付查询已通过');
    } finally {
        if (desktop) await desktop.close();
        const decisions = path.join(profile, 'decisions.jsonl');
        if (fs.existsSync(decisions)) record.desktop = fs.readFileSync(decisions, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        process.send({ round: record });
        server.closeAllConnections();
        server.close();
        await flushAllWrites();
    }
}

module.exports = { evaluateDesktop };
