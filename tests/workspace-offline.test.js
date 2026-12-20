'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exerciseWorkspaceChecks } = require('../scripts/test_support/workspace-check-scenario');
const { runWorkspaceCheck } = require('../desktop/workspace-check');

const options = { skip: process.env.PIVOT_CAPABILITY_WORKER_ENABLED !== 'true' || !process.env.PIVOT_AGENT_WORKSPACE_WORKER_IMAGE,
    timeout: 480000 };

test('断网容器内运行订单接口、独立 PostgreSQL 与 Chromium，模拟模型根据失败反馈修复前端并交付差异', options, async t => {
    const worktreeName = 'orders';
    const evidence = await exerciseWorkspaceChecks(({ observations, feedback }) => {
        const call = (action, input = {}) => ({ name: 'mcp.0.workspace.' + action, arguments: { worktreeName, ...input } });
        const last = observations.at(-1);
        if (!last) return call('inspect', { worktreeName: undefined });
        if (last.tool.endsWith('.inspect')) return call('git_worktree', { name: worktreeName, branch: 'codex/orders' });
        if (last.tool.endsWith('.git_worktree')) return call('read', { path: 'price.js' });
        if (last.tool.endsWith('.read')) {
            const backend = last.input.path === 'price.js';
            return call('patch', { changes: [{ path: last.input.path, expectedDigest: last.output.digest, op: 'replace',
                oldText: backend ? '=> price;' : 'data.price', newText: backend ? '=> price * count;' : 'data.total' }] });
        }
        if (last.tool.endsWith('.patch')) return call('test', { command: 'playwright_test', args: ['cart.spec.js'], postgres: true });
        if (!last.output.result.passed) {
            assert.match(feedback, /playwright_test/);
            assert.match(feedback, /cart.spec.js/);
            return call('read', { path: 'render.js' });
        }
        return call('git_diff');
    });
    assert.deepEqual(evidence.checks.map(result => result.exitCode), [1, 0]);
    assert.notEqual(evidence.checks[0].sourceDigest, evidence.checks[1].sourceDigest);
    assert.equal(evidence.checks[0].diagnostic.kind, 'assertion');
    for (const check of evidence.checks) {
        t.diagnostic(JSON.stringify({ command: check.command, args: check.args, postgres: check.postgres, sourceDigest: check.sourceDigest,
            exitCode: check.exitCode, durationMs: check.durationMs, image: check.image, signed: check.workerTrust.verified, diagnostic: check.diagnostic }));
    }
    t.diagnostic(evidence.answer + '\n' + evidence.diff);
});

test('真实镜像从只读缓存安装锁定依赖、运行 Node 与 Python，并返回缺包和语法错误', options, async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-offline-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
    const scripts = ['scripts/run_node_tests.js', 'scripts/run_e2e_tests.js'];
    fs.mkdirSync(path.join(root, 'scripts'));
    for (const file of scripts) write(file, 'process.exit(1);');
    const run = (action, command, args = []) => runWorkspaceCheck(root, { action: 'workspace.' + action, command, args },
        { git: async () => fs.readdirSync(root).filter(file => file !== 'scripts').concat(scripts).join('\0') });
    const core = require('../package-lock.json').packages['node_modules/playwright-core'];
    const manifest = { name: 'offline', version: '1.0.0', dependencies: { 'playwright-core': core.version },
        scripts: { postinstall: 'exit 10', check: 'node --check app.js' } };
    write('package.json', JSON.stringify(manifest));
    write('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': manifest, 'node_modules/playwright-core': core } }));
    write('app.js', 'const value = ;');
    write('app.test.js', "const assert = require('node:assert'); assert.ok(require.resolve('playwright-core'));"
        + "assert.ok(!require('node:fs').existsSync('.git')); assert.equal(process.env.PIVOT_TEST_TMP_ROOT, undefined);");
    const syntax = await run('test', 'npm_run', ['check']);
    assert.equal(syntax.diagnostic?.kind, 'compile', JSON.stringify(syntax));
    const unit = await run('test', 'node_test', ['app.test.js']);
    assert.ok(unit.passed, JSON.stringify(unit));
    assert.ok(!fs.existsSync(path.join(root, 'node_modules')));
    write('test_app.py', 'def test_total():\n    assert 3 * 7 == 21\n');
    const python = await run('test', 'python_pytest', ['test_app.py']);
    assert.ok(python.passed, JSON.stringify(python));
    write('requirements.txt', 'pivot-missing-example==0.0.1\n');
    const missing = await run('install', 'pip_requirements');
    assert.equal(missing.passed, false);
    assert.ok(missing.diagnostic.missing.includes('pivot-missing-example==0.0.1'), JSON.stringify(missing));
});
