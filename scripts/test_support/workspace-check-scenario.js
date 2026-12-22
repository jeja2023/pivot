'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runLocalWorkspaceTask } = require('../../desktop/local-workspace-automation');
const { localWorkspaceToolDefinitions, normalizeWorkspaceTask, workspacePlanningGuidance } = require('../../server/services/local-workspace-connector-tools');
const { verifyAndRecordTaskOutcome } = require('../../server/services/agent-verification');
const { buildVerificationRepairMessage } = require('../../server/services/agent-verification-repair');
const { workspaceDelivery } = require('../../server/services/workspace-verification');

const browserSource = {
    'AGENTS.md': '只用 replace 修改 price.js 和 render.js，各改一个表达式。不得改测试或提交。',
    'price.js': 'exports.total = (price, count) => price;\n',
    'render.js': 'function display(data) { return data.price; }\n',
    'cart.spec.js': [
        "const { test, expect } = require('@playwright/test');",
        "const { execFileSync } = require('node:child_process');",
        "const { total } = require('./price');",
        "test('点击查看订单总额', async ({ page }) => {",
        "    const count = Number(execFileSync('psql', ['-Atc', 'SELECT 3']));",
        "    const script = require('node:fs').readFileSync('render.js', 'utf8');",
        "    const server = require('node:http').createServer((req, res) => {",
        "        if (req.url === '/cart') return res.end(JSON.stringify({ price: 7, total: total(7, count) }));",
        "        res.setHeader('content-type', 'text/html; charset=utf-8');",
        '        res.end(' + JSON.stringify('<button>查看总额</button><output></output><script>') + ' + script + ' +
            JSON.stringify("document.querySelector('button').onclick = async () => { document.querySelector('output').textContent = display(await (await fetch('/cart')).json()); };</script>") + ');',
        '    });',
        "    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));",
        '    try {',
        "        await page.goto('http://127.0.0.1:' + server.address().port);",
        "        await page.getByRole('button').click();",
        "        await expect(page.locator('output')).toHaveText('21', { timeout: 1500 });",
        '    } finally { server.close(); }',
        '});'
    ].join('\n')
};

async function exerciseWorkspaceChecks(plan, env = process.env, { includeWorkspace = false, nodeTest = false } = {}) {
    const source = nodeTest ? {
        'AGENTS.md': browserSource['AGENTS.md'],
        'price.js': browserSource['price.js'],
        'render.js': browserSource['render.js'] + 'module.exports = display;\n',
        'cart.test.js': [
            "const assert = require('node:assert/strict');",
            "const {total} = require('./price');",
            "const display = require('./render');",
            'const order = { price: 7, total: total(7, 3) };',
            'assert.equal(order.total, 21);',
            "assert.equal(display(order), 21, 'Expected 21 Received ' + display(order));",
            'assert.equal(display({price: 7, total: total(7, 0)}), 0);'
        ].join('\n')
    } : browserSource;
    const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pivot-check-scenario-'));
    const root = path.join(temporary, '订单');
    const grant = { path: root, managedWorktrees: {} };
    const worktreeName = 'orders';
    const names = ['inspect', 'git_worktree', 'read', 'patch', 'test', 'git_diff'];
    const tools = localWorkspaceToolDefinitions().filter(tool => names.includes(tool.name.slice('workspace.'.length)))
        .map(tool => ({ name: 'mcp.0.' + tool.name, description: tool.description, input_schema: tool.inputSchema }));
    const instructions = workspacePlanningGuidance(tools) + '这是合成项目。每轮调用一次工具。先 inspect，创建 name=orders、branch=codex/orders 的隔离工作树。' +
        '先只修复 price.js 的总额计算，再运行一次 ' + (nodeTest ? 'node_test，args=["cart.test.js"]，postgres=false' :
            'playwright_test，args=["cart.spec.js"]，postgres=true') + '。根据失败结果修复 render.js，使用相同参数复测。通过后查看 git_diff。';
    const observations = [];
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', windowsHide: true });
    let failed = false, feedback = '', taskContract = { acceptance: { minLength: 1 } };
    try {
        fs.mkdirSync(root);
        git('init', '-q', '-b', 'main');
        for (const [file, text] of Object.entries(source)) fs.writeFileSync(path.join(root, file), text);
        git('add', '.');
        git('-c', 'user.name=Pivot', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '合成订单');
        for (let round = 0; round < 16; round++) {
            const call = await plan({ tools, instructions, observations, feedback, ...(includeWorkspace ? { grant, env } : {}) });
            feedback = '';
            assert.ok(tools.some(tool => tool.name === call?.name));
            const toolName = call.name.slice('mcp.0.'.length);
            const input = normalizeWorkspaceTask(toolName, call.arguments);
            if (toolName === 'workspace.git_worktree') {
                assert.equal(input.name, worktreeName);
                assert.equal(input.branch, 'codex/orders');
                assert.ok(observations.some(item => item.tool.endsWith('.inspect')));
            } else if (toolName !== 'workspace.inspect') assert.equal(input.worktreeName, worktreeName);
            if (toolName === 'workspace.patch') {
                assert.equal(input.changes.length, 1);
                assert.equal(input.changes[0].op, 'replace');
                assert.equal(input.changes[0].path, failed ? 'render.js' : 'price.js');
            }
            if (toolName === 'workspace.test') {
                assert.equal(input.command, nodeTest ? 'node_test' : 'playwright_test');
                assert.deepEqual(input.args, [nodeTest ? 'cart.test.js' : 'cart.spec.js']);
                assert.equal(input.postgres, !nodeTest);
            }
            const output = await runLocalWorkspaceTask({ toolName, input, grant,
                confirmAction: async details => ['git_worktree', 'workspace_patch', 'workspace_test'].includes(details.kind),
                env: { ...env, PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT: path.join(temporary, 'snapshots') },
                onManagedWorktreeCreated: async record => { grant.managedWorktrees[record.name] = record; } });
            observations.push({ tool: call.name, input, output });
            if (toolName === 'workspace.test' && !output.result.passed) {
                assert.equal(output.result.phase, 'test', JSON.stringify(output.result.diagnostic));
                assert.equal(output.result.diagnostic.kind, 'assertion', JSON.stringify(output.result.diagnostic));
                assert.match(output.result.output, /Expected[^\n]*21/);
                assert.match(output.result.output, /Received[^\n]*7/);
                failed = true;
            }
            if (toolName === 'workspace.git_diff' || (toolName === 'workspace.test' && !output.result.passed)) {
                const report = await verifyAndRecordTaskOutcome({ taskContract, observations, answer: '订单功能已修改',
                    repairOptions: { allowed: true, remainingSteps: 15 - round } });
                if (report.outcomeStatus !== 'verified') {
                    assert.ok(report.repair?.allowed, JSON.stringify(report.rules));
                    taskContract = report.taskContract;
                    feedback = buildVerificationRepairMessage(report);
                    continue;
                }
                assert.ok(failed);
                assert.match(output.diff, /price\.js/);
                assert.match(output.diff, /render\.js/);
                for (const [file, text] of Object.entries(source)) assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), text);
                return { answer: workspaceDelivery('订单功能已修改', report), diff: output.diff, checks: observations.filter(item => item.tool.endsWith('.test')).map(item => item.output.result) };
            }
        }
        throw new Error('合成项目未在轮次上限内通过验收。');
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
    }
}

module.exports = { exerciseWorkspaceChecks };
