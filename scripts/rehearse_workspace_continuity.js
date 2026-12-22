'use strict';

// 本机演练不连接站点或模型。临时仓库、断网执行器和浏览器使用真实时钟与文件。
const assert = require('node:assert/strict');
const http = require('node:http');
const { setTimeout: wait } = require('node:timers/promises');
const { chromium } = require('playwright');
const { exerciseWorkspaceChecks } = require('./test_support/workspace-check-scenario');
const { turnScope, narrowScope, permitted } = require('../server/services/workspace-turn-policy');
const { windowForPlanning } = require('../server/services/workspace-context');
const { runLocalWorkspaceTask } = require('../desktop/local-workspace-automation');

const minutes = Number(process.argv[2] ?? 55);
const nodeTest = process.argv.includes('--node');
const started = Date.now();
const rows = [];
const run = { id: 'local-orders', session_id: 'isolated', workspaceMode: 'code', status: 'executing' };
const worktreeName = 'orders';
let scope = turnScope({ mode: 'code', worktreeName, message: '修复订单计算和显示，运行测试' });
const report = (event, info = {}) => console.log(JSON.stringify({ event, elapsedMs: Date.now() - started, ...info }));

function record(kind, stage, operation, status = 'completed') {
    const seq = rows.length + 1;
    rows.push({ id: 'r' + seq, seq, operationId: 'op' + seq, at: new Date().toISOString(), kind, stage, operation, status, tree: worktreeName });
}

async function main() {
    assert.ok(Number.isFinite(minutes) && minutes >= 0 && minutes <= 60);
    assert.equal(process.env.PIVOT_CAPABILITY_WORKER_SIGNATURE_REQUIRED, 'true');
    const server = http.createServer((req, res) => {
        const after = Number(new URL(req.url, 'http://localhost').searchParams.get('after') || 0);
        res.setHeader('Cache-Control', 'no-store');
        if (req.url === '/') return res.end('Pivot');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ run, cursor: { eventSeq: rows.length }, events: rows.slice(Math.max(0, after - 1)), nextAfter: rows.length }));
    });
    const browser = await chromium.launch({ headless: true });
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const pages = [];
        for (let i = 0; i < 2; i++) {
            const page = await browser.newPage();
            await page.goto('http://127.0.0.1:' + server.address().port);
            await page.evaluate(() => {
                const modules = {};
                globalThis.Pivot = { exposeModule: (name, value) => { modules[name] = value; }, moduleApi: key => modules[key] };
            });
            for (const name of ['chat-task-state', 'chat-workspace-timeline']) await page.addScriptTag({ path: 'client/chat/' + name + '.js' });
            pages.push(page);
        }
        async function sync(page) {
            const seen = await page.evaluate(async () => {
                const api = globalThis.Pivot.moduleApi('chat.taskState');
                const state = globalThis.sessionState ||= api.create('local-orders', 'isolated');
                const feed = await (await fetch('/events?after=' + (state.after || 0))).json();
                api.applyFeed(state, feed);
                return api.records(state).map(row => row.seq);
            });
            assert.deepEqual(seen, rows.map(row => row.seq));
        }
        const duration = minutes * 60000;
        const recent = [];
        let failed = false;
        async function observeUntil(target, task) {
            do {
                const result = await runLocalWorkspaceTask({ grant: task.grant, env: task.env,
                    toolName: 'workspace.read', input: { worktreeName, path: recent.length % 2 ? 'render.js' : 'price.js' } });
                recent.push({ tool: 'mcp.0.workspace.read', output: result });
                record('workspace_progress','read', result.path);
                await sync(pages[0]);
                if (!task.offline) await sync(pages[1]);
                const remaining = target - Date.now();
                if (remaining > 0) await wait(Math.min(60000, remaining));
            } while (Date.now() < target);
            report('阶段核对', { events: rows.length, reads: recent.length, retained: windowForPlanning(recent).length });
        }
        report('开始', { minutes, command: nodeTest ? 'node_test' : 'playwright_test' });
        const evidence = await exerciseWorkspaceChecks(async ({ observations, feedback, grant, env }) => {
            const call = (name, input = {}) => ({ name: 'mcp.0.workspace.' + name, arguments: { worktreeName, ...input } });
            const last = observations.at(-1);
            if (!last) return call('inspect', { worktreeName: undefined });
            if (last.tool.endsWith('.inspect')) return call('git_worktree', { name: worktreeName, branch: 'codex/orders' });
            if (last.tool.endsWith('.git_worktree')) {
                await observeUntil(started + duration * 0.2, { grant, env });
                return call('read', { path: 'price.js' });
            }
            if (last.tool.endsWith('.read')) {
                const backend = last.input.path === 'price.js';
                const patch = call('patch', { changes: [{ path: last.input.path, expectedDigest: last.output.digest, op: 'replace',
                    oldText: backend ? '=> price;' : 'data.price', newText: backend ? '=> price * count;' : 'data.total' }] });
                assert.ok(permitted({ workspaceTurn: scope }, patch.name, patch.arguments));
                return patch;
            }
            if (last.tool.endsWith('.patch')) {
                record('workspace_progress','modify',last.input.changes[0].path);
                if (!failed) {
                    scope = narrowScope(scope, '只修改 render.js，保留原有测试');
                    assert.equal(permitted({ workspaceTurn: scope }, last.tool, last.input), false);
                    record('control','steer','限定后续修改范围');
                    await pages[1].context().setOffline(true);
                    await assert.rejects(sync(pages[1]), /fetch/i);
                    await observeUntil(started + duration * 0.5, { grant, env, offline: true });
                }
                return call('test', nodeTest ? { command: 'node_test', args: ['cart.test.js'], postgres: false } : { command: 'playwright_test', args: ['cart.spec.js'], postgres: true });
            }
            assert.equal(last.tool, 'mcp.0.workspace.test');
            record('workspace_progress','test',last.output.result.command, last.output.result.passed ? 'completed' : 'failed');
            if (!last.output.result.passed) {
                assert.match(feedback, /cart\.(test|spec)\.js/);
                failed = true;
                await pages[1].context().setOffline(false);
                await sync(pages[1]);
                report('重连', { exit: last.output.result.exitCode });
                await observeUntil(started + duration * 0.85, { grant, env });
                return call('read', { path: 'render.js' });
            }
            assert.equal(observations.filter(o => o.tool.endsWith('.patch')).length, 2);
            await observeUntil(started + duration, { grant, env });
            return call('git_diff');
        }, process.env, { includeWorkspace: true, nodeTest });
        assert.deepEqual(evidence.checks.map(c => c.exitCode), [1, 0]);
        assert.ok(evidence.checks.every(c => c.workerTrust.verified));
        for (const page of pages) {
            await sync(page);
            const tests = await page.evaluate(() => {
                const api = globalThis.Pivot.moduleApi('chat.taskState');
                return globalThis.Pivot.moduleApi('chat.workspaceTimeline').groups(api.records(globalThis.sessionState))
                    .filter(item => item.stage === 'test').map(item => item.status);
            });
            assert.deepEqual(tests, ['failed', 'completed']);
        }
        report('完成', { events: rows.length, exits: [1,0], signed: true, windows: pages.length, writes: 2 });
    } finally { server.closeAllConnections(); server.close(); await browser.close(); }
}

main().catch(error => { console.error('本机连续性演练未通过', error.message); process.exitCode = 1; });
