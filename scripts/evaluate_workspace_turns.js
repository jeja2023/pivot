'use strict';

// 真实模型只在原授权进程内调用。另起隔离进程运行合成项目，凭据不会传给测试模型、工作树或容器。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { isolatedStorageEnvironment, localTestEnvironment, resolveTestTempRoot } = require('./test_support/test-environment');
const root = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(root, '.env'), quiet: true });
const { queryOne } = require('../server/db/client');
const { getRunnableModelForUserAsync } = require('../server/services/models');
const api = require('../server/services/agent-model');
const flag = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : '';
const userId = Number(flag('--user-id')), modelId = Number(flag('--model-id'));

async function access() {
    const user = await queryOne("SELECT id, role, unit FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL", [userId]);
    const model = user && await getRunnableModelForUserAsync(modelId, user);
    if (!model || model.secret_error) throw new Error('账号或模型不可用');
    if (flag('--variant') === 'vision' && !require('../server/services/models').modelSupportsVision(model)) throw new Error('模型未声明视觉能力');
    return { user, model };
}

async function main() {
    const variant = flag('--variant');
    if (!['native', 'json', 'legacy', 'desktop', 'vision'].includes(variant) || ![userId, modelId].every(id => Number.isSafeInteger(id) && id > 0)) {
        throw new Error('请指定 --user-id、--model-id 与 --variant native、json、desktop、vision 或 legacy');
    }
    const { model } = await access();
    if (['native', 'legacy'].includes(variant) && !model.supports_tool_calls) throw new Error('模型未声明原生工具能力');
    const image = process.env.PIVOT_AGENT_WORKSPACE_WORKER_IMAGE;
    if (!/^sha256:[a-f0-9]{64}$/.test(image || '') || process.env.PIVOT_CAPABILITY_WORKER_ENABLED !== 'true'
        || process.env.PIVOT_CAPABILITY_WORKER_SIGNATURE_REQUIRED !== 'true') throw new Error('请指定签名断网镜像');
    if (!require('../desktop/workspace-check').inspectWorkspaceChecks(process.env).signed) throw new Error('请核对本机工作区镜像签名');
    const temp = fs.mkdtempSync(path.join(resolveTestTempRoot(), 'pivot-turn-eval-'));
    const schema = 'pivot_test_workspace_' + crypto.randomBytes(10).toString('hex');
    const output = path.resolve(root, '.tmp', schema);
    fs.mkdirSync(output, { recursive: true });
    console.log('评测开始', variant, model.model_name, output);
    const random = () => crypto.randomBytes(32).toString('hex');
    const env = { ...localTestEnvironment(), ...isolatedStorageEnvironment(temp, schema),
        PG_TEST_SCHEMA: schema, PIVOT_TEST_PG_SYNC: 'true', DATABASE_URL: process.env.TEST_DATABASE_URL || process.env.DATABASE_URL,
        NODE_ENV: 'test', PG_TIMEZONE: 'Asia/Shanghai', TZ: 'Asia/Shanghai', PG_IDLE_TIMEOUT_MS: '100',
        TEMP: temp, TMP: temp, TMPDIR: temp, JWT_SECRET: random(), DATA_ENCRYPTION_KEY: random(),
        DEFAULT_ADMIN_PASSWORD: variant === 'desktop' ? 'Qa9' + random().slice(0, 32) : '', PIVOT_AGENT_EXECUTION_GRANT_SECRET: random(),
        AGENT_STREAMING_TOOLS: String(!['json', 'desktop', 'vision'].includes(variant)), AGENT_NATIVE_TOOL_CALLS: 'enabled',
        AGENT_VERIFICATION_RECOVERY_USERS: '', PIVOT_CHAT_INTENT_MODE: 'off' };
    env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT = path.join(temp, 'workspace-recovery');
    if (variant === 'desktop') {
        env.PIVOT_TEST_PG_SYNC = 'false';
        env.PIVOT_E2E_ISOLATED = 'true';
        env.PIVOT_CHAT_AUTO_EXECUTION_ENABLED = 'false';
        env.CHAT_AGENT_EXECUTION_ENABLED = 'true';
    }
    fs.writeFileSync(env.DATA_ANALYSIS_SECURITY_KEY_FILE, random(), { flag: 'wx' });
    const setup = (...args) => execFileSync(process.execPath, [path.join(__dirname, 'setup_pg_test_db.js'), ...args],
        { cwd: root, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    const report = { version: 1, variant, thinking: 'thinking_disabled', model: model.model_name, image, started: new Date().toISOString(), calls: [], rounds: [] };
    function save() { fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); }
    try {
        setup();
        const worker = fork(path.join(__dirname, 'test_support/workspace-turn-eval.js'), [variant, output],
            { env, cwd: root, windowsHide: true, execArgv: [] });
        const controllers = new Map();
        worker.on('message', async data => {
            if (data.round) { report.rounds.push(data.round); save(); return; }
            if (data.abort) { controllers.get(data.abort)?.abort(); return; }
            if (!data.id) return;
            const start = Date.now(), controller = new AbortController();
            controllers.set(data.id, controller);
            const row = { sample: data.sample, protocol: data.tools ? 'native' : 'json', source: data.options.source, start };
            const reply = payload => { if (worker.connected) worker.send({ id: data.id, ...payload }); };
            try {
                if (report.calls.length >= 95 || report.calls.filter(item => item.sample === row.sample).length >= 32) {
                    throw Object.assign(new Error('达到评测请求上限'), { code: 'AGENT_BUDGET_EXCEEDED' });
                }
                const current = await access();
                if (current.model.model_name !== model.model_name) throw new Error('模型配置变化');
                if (variant === 'vision') {
                    row.images = data.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(item => item.type === 'image_url').length;
                    if (row.source === 'agent_planner' && row.images !== 1) throw Object.assign(new Error('缺少订单截图'), { code: 'IMAGE_REQUIRED' });
                }
                const usageRef = {};
                const options = { ...data.options, user: current.user, usageRef, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(110000)]),
                    onProviderAttempt: () => { row.attempts = (row.attempts || 0) + 1; } };
                const planner = { ...current.model, thinking_control_mode: 'thinking_disabled' };
                const result = data.tools
                    ? await api.callModelStreamingWithTools(planner, data.messages, data.tools, options)
                    : await api.callModelJson(planner, data.messages, options);
                const usage = await api.recordAgentModelUsage(current.user, current.model, data.messages,
                    data.tools ? result.content : result, options.source, '', { usageRef, usage: result?.usage });
                if (!data.tools && options.source === 'agent_planner') {
                    const plan = require('../server/services/agent-validators').parseJsonObject(result);
                    row.keys = Object.keys(plan || {}).slice(0, 8).map(key => key.slice(0, 32));
                    row.action = ['tool', 'final'].includes(plan?.action) ? plan.action : 'other';
                    row.schemaProvided = data.messages.some(message => JSON.stringify(message.content).includes('mcp.0.workspace.inspect'));
                    row.jsonMode = Boolean(options.responseFormat);
                }
                Object.assign(row, { finish: result?.finishReason || usageRef.finishReason, bytes: result?.timing?.bytesReceived,
                    chars: (result?.content || (typeof result === 'string' ? result : '')).length, ms: Date.now() - start, tokens: usage.totalTokens, estimated: Boolean(usageRef.estimated),
                    input: usage.inputTokens, output: usage.outputTokens, truncated: Boolean(usageRef.truncated),
                    tools: data.tools ? result.toolCalls?.map(call => call.name) : [require('../server/services/agent-validators').parseJsonObject(result)?.tool].filter(Boolean) });
                reply({ result, usageRef, attempts: row.attempts });
            } catch (error) {
                row.error = error.code || error.name;
                row.status = error.status || error.response?.status;
                reply({ error: row.error, status: row.status });
            } finally {
                controllers.delete(data.id);
                report.calls.push(row);
                console.log('模型调用', row.sample, row.protocol, row.tools?.join(',') || row.error || row.source, row.tokens, row.ms);
                save();
            }
        });
        const [status] = await once(worker, 'exit');
        for (const controller of controllers.values()) controller.abort();
        report.finished = new Date().toISOString();
        report.exit = status;
        save();
        if (status !== 0) process.exitCode = 1;
    } finally {
        setup('--cleanup');
        fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
    }
}

main().catch(error => {
    console.error('未完成项目评测', error.code || error.name);
    process.exitCode = 1;
}).finally(async () => {
    await require('../server/db/pg-connection').closePgPool();
});
