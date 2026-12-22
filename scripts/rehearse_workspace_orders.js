'use strict';

// 固定脚本只回答隔离评测子进程的本机消息。无需账号或模型，不生成真实模型评测报告。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fork, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { isolatedStorageEnvironment, localTestEnvironment, resolveTestTempRoot } = require('./test_support/test-environment');
const root = path.resolve(__dirname, '..');

function script() {
    const files = { ...require('./test_support/workspace-turn-acceptance').fixture };
    const steps = {};
    const worktreeName = 'stars';
    const step = (name, input = {}) => ({ action: 'tool', tool: 'mcp.0.workspace.' + name, input });
    const read = path => step('read', { path, worktreeName });
    const patch = updates => step('patch', { worktreeName, changes: Object.entries(updates).map(([path, content]) => {
        const expectedDigest = crypto.createHash('sha256').update(files[path]).digest('hex');
        files[path] = content;
        return { path, expectedDigest, op: 'write', content };
    }) });
    const test = step('test', { worktreeName, command: 'node_test', args: ['cart.test.js', 'extra.test.js'], postgres: false });
    const diff = step('git_diff', { worktreeName });
    const inspect = step('inspect', { worktreeName });
    const extra = 'extra.test.js';
    steps.ask = [step('inspect'), step('read', { path: 'price.js' }), step('read', { path: 'render.js' })];
    steps.fix = [step('inspect'), step('git_worktree', { name: worktreeName, branch: 'codex/stars' }), read('price.js'),
        patch({ 'price.js': 'exports.total = (price, count) => price * count;\n' }), test, read('render.js'),
        patch({ 'render.js': 'exports.display = order => String(order.total);\n' }), test, diff];
    steps.extend = [inspect, diff, read('price.js'), read(extra), patch({
        'price.js': 'exports.total = (price, count, discount = 0) => Math.max(0, price * count - discount);\n',
        [extra]: files[extra] + 'assert.equal(total(7, 3, 5), 16);\nassert.equal(total(7, 3, 22), 0);\n'
    }), test, diff];
    steps.format = [inspect, diff, read('render.js'), read(extra), patch({
        'render.js': "exports.display = (order, currency) => (currency ? currency + ' ' : '') + String(order.total);\n",
        [extra]: files[extra] + "const {display} = require('./render');\nassert.equal(display({total:21}), '21');\nassert.equal(display({total:21}, 'CNY'), 'CNY 21');\n"
    }), test, diff];
    return ({ sample, messages, tools, options }) => {
        if (options.source === 'chat_verification') {
            assert.ok(JSON.stringify(messages).includes('独立代码审查员'));
            return JSON.stringify({ passed: true, summary: '本机模拟审查回执。', findings: [] });
        }
        const request = steps[sample]?.shift();
        const plan = request || { action: 'final', answer: sample === 'ask'
            ? 'price.js 忽略数量，render.js 展示了单价。7 元买 3 件应为 21 元。' : '请核对本轮修改、实际检查和独立审查记录。' };
        if (request) {
            const device = /只可访问本次设备 ([\w-]+)/.exec(JSON.stringify(messages));
            if (device) request.input = { ...request.input, deviceId: device[1] };
        }
        if (!tools) return JSON.stringify(plan);
        const toolCalls = request ? [{ id: crypto.randomUUID(), name: request.tool,
            arguments: request.input, argumentsRaw: JSON.stringify(request.input) }] : [];
        return { content: plan.answer || '', hasToolCalls: !!request, toolCalls, finishReason: request ? 'tool_calls' : 'stop' };
    };
}

async function rehearse(variant) {
    assert.ok(['json','native','desktop'].includes(variant));
    const database = new URL(process.env.TEST_DATABASE_URL);
    assert.ok(['127.0.0.1','localhost','[::1]'].includes(database.hostname) && /test/i.test(database.pathname), '请使用本机独立测试库');
    assert.equal(process.env.NODE_ENV, 'test');
    assert.equal(process.env.PIVOT_CAPABILITY_WORKER_SIGNATURE_REQUIRED, 'true');
    assert.equal(process.env.PIVOT_CAPABILITY_WORKER_ENABLED, 'true');
    assert.ok(require('../desktop/workspace-check').inspectWorkspaceChecks(process.env).signed);
    const random = () => crypto.randomBytes(32).toString('hex');
    const temp = fs.mkdtempSync(path.join(resolveTestTempRoot(), 'pivot-local-orders-'));
    const schema = 'pivot_test_workspace_' + random().slice(0, 20);
    const output = path.join(root, '.tmp', schema);
    const env = { ...localTestEnvironment(), ...isolatedStorageEnvironment(temp, schema), PG_TEST_SCHEMA: schema,
        PIVOT_TEST_PG_SYNC: String(variant !== 'desktop'), DATABASE_URL: database.href, NODE_ENV: 'test',
        PG_TIMEZONE: 'Asia/Shanghai', TZ: 'Asia/Shanghai', PG_IDLE_TIMEOUT_MS: '100',
        TEMP: temp, TMP: temp, TMPDIR: temp, JWT_SECRET: random(), DATA_ENCRYPTION_KEY: random(),
        DEFAULT_ADMIN_PASSWORD: 'Qa9' + random().slice(0, 32), PIVOT_AGENT_EXECUTION_GRANT_SECRET: random(),
        AGENT_STREAMING_TOOLS: String(variant === 'native'), AGENT_NATIVE_TOOL_CALLS: 'enabled',
        AGENT_VERIFICATION_RECOVERY_USERS: '', PIVOT_CHAT_INTENT_MODE: 'off',
        PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT: path.join(temp, 'workspace-recovery'),
        PIVOT_SCRIPTED_ORDER: 'true', PIVOT_E2E_ISOLATED: String(variant === 'desktop'), PIVOT_CHAT_AUTO_EXECUTION_ENABLED: 'false', CHAT_AGENT_EXECUTION_ENABLED: 'true' };
    const setup = (...args) => execFileSync(process.execPath, [path.join(__dirname, 'setup_pg_test_db.js'), ...args],
        { cwd: root, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    try {
        fs.writeFileSync(env.DATA_ANALYSIS_SECURITY_KEY_FILE, random(), { flag: 'wx' });
        fs.mkdirSync(output, { recursive: true });
        setup();
        const reply = script();
        const rounds = [], calls = [];
        console.log('本机脚本演练', variant, schema);
        const worker = fork(path.join(__dirname, 'test_support/workspace-turn-eval.js'), [variant, output],
            { env, cwd: root, windowsHide: true, execArgv: [] });
        worker.on('message', data => {
            if (data.round) {
                rounds.push(data.round);
                console.log('本机演练结果', data.round.sample, data.round.status, data.round.recovery, data.round.error || '');
                return;
            }
            if (!data.id || !worker.connected) return;
            try {
                const result = reply(data);
                calls.push({ sample: data.sample, source: data.options.source, native: Boolean(data.tools),
                    tool: data.tools ? result.toolCalls[0]?.name : JSON.parse(result).tool });
                worker.send({ id: data.id, result });
            } catch (error) {
                console.error('模拟输入不匹配', data.options?.source, error.name);
                worker.send({ id: data.id, error: 'FIXTURE_INPUT_INVALID', status: 422 });
            }
        });
        const [status] = await once(worker, 'exit');
        fs.writeFileSync(path.join(output, 'local-rehearsal.json'), JSON.stringify({
            simulation: true, variant, rounds, calls, status
        }, null, 2));
        assert.equal(status, 0);
        assert.equal(rounds.length, variant === 'desktop' ? 1 : 5);
        assert.ok(calls.some(call => call.tool && call.native === (variant === 'native')));
        console.log('本机脚本演练通过', variant, rounds.length);
    } finally {
        try { setup('--cleanup'); }
        finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 }); }
    }
}

async function main() {
    const variants = process.argv.slice(2);
    assert.ok(variants.length, '按顺序指定 json、native 或 desktop');
    for (const variant of variants) await rehearse(variant);
}

main().catch(error => { console.error('订单演练未通过', error.code || error.name, error.message.slice(0, 160)); process.exitCode = 1; });
