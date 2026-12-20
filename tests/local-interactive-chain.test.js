'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright');
const { createLocalAuthorizationManager } = require('../desktop/local-authorizations');
const { createLocalMcpController } = require('../desktop/local-mcp-controller');
const { queryOne, execute } = require('../server/db/client');
const { issueDeviceChallenge, registerLocalDevice } = require('../server/services/agent-local-devices');
const { executeToolByName } = require('../server/services/agent-tool-runtime');
const { formatToolList } = require('../server/services/agent-tool-catalog');
const { captureToolApprovalBinding } = require('../server/services/tool-approval-binding');

const browser = process.env.PIVOT_TEST_DESKTOP_BROWSER || chromium.executablePath();

test('本机任务从审批绑定经签名设备、服务端复核、真实网页和文件回执完成，终态自动回收', {
    timeout: 180000, skip: !process.env.DATABASE_URL || !fs.existsSync(browser)
        || process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
}, async t => {
    const host = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))?.address;
    if (!host) return t.skip('缺少可用网卡');
    const user = await queryOne('SELECT id, role, unit FROM users ORDER BY id LIMIT 1');
    const deviceId = crypto.randomUUID();
    const run = { id: crypto.randomUUID(), user_id: user.id, goal: '核对本机任务', status: 'executing',
        tool_policy: 'all', approval_policy: 'safe_mcp_auto', metadata: {} };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-adapter-chain-'));
    const previous = { ...process.env };
    const outputs = [];
    const app = require('express')();
    const router = require('express').Router();
    // 测试账号由隔离库提供，保留真实设备签名、领取凭据、审批策略和租约校验。
    require('../server/routes/mcp/local-connector').mountLocalConnectorRoutes(router, (req, _res, next) => { req.user = user; next(); });
    app.use('/api', require('express').json(), router);
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const api = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    const fixture = require('node:http').createServer((req, res) => {
        if (req.url === '/receipt') {
            res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=receipt.txt' });
            return res.end('交付凭据');
        }
        res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
        res.end('<input id="name"><button onclick="document.querySelector(\'p\').innerText=document.querySelector(\'input\').value">保存</button><p></p><a href="/receipt">下载</a>');
    });
    const keys = crypto.generateKeyPairSync('ed25519');
    const manager = createLocalAuthorizationManager({
        app: { getPath: () => path.join(temp, 'profile') }, onLocalOutput: record => outputs.push(record),
        dialog: { showOpenDialog: async options => ({ filePaths: [options.properties.includes('openDirectory') ? temp
            : options.title.includes('Blender') ? process.env.PIVOT_TEST_BLENDER : browser] }), showMessageBox: async () => ({ response: 0 }) }
    });
    const controller = createLocalMcpController({
        identity: { getDeviceId: () => deviceId, getIdentityStatus: () => ({ deviceId }),
            signPayload: text => crypto.sign(null, Buffer.from(text), keys.privateKey).toString('base64'),
            getPublicKeyPem: () => keys.publicKey.export({ type: 'spki', format: 'pem' }) },
        request: async ({ path: endpoint, body }) => {
            if (endpoint.endsWith('/challenge')) return { status: 200, data: await issueDeviceChallenge(user, body) };
            if (endpoint.endsWith('/local-devices')) return { status: 200, data: await registerLocalDevice(user, body) };
            const response = await fetch('http://127.0.0.1:' + api.address().port + endpoint, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
            });
            return { status: response.status, data: await response.json() };
        },
        getLocalAuthorizationStatus: () => manager.buildLocalAuthorizationStatus({ includeProjects: false }),
        executeLocalTool: task => manager.executeLocalMcpTool(task, { connectorTask: true }),
        sessionList: manager.sessionList, endSession: manager.endSession, closeSessions: manager.closeSessions,
        requireInspection: manager.requireInspection
    });
    t.after(async () => {
        await controller.stopAndDrain();
        for (const server of [api, fixture]) { server.closeAllConnections(); server.close(); }
        for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
        Object.assign(process.env, previous);
        await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 5 });
        await execute('DELETE FROM agent_local_connector_tasks WHERE device_id = ?', [deviceId]);
        await execute('DELETE FROM agent_local_connector_grants WHERE device_id = ?', [deviceId]);
        await execute('DELETE FROM agent_local_device_nonces WHERE device_id = ?', [deviceId]);
        await execute('DELETE FROM agent_local_devices WHERE device_id = ?', [deviceId]);
        await execute('DELETE FROM agent_runs WHERE id = ?', [run.id]);
    });
    process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET = crypto.randomBytes(32).toString('hex');
    await new Promise(resolve => fixture.listen(0, host, resolve));
    const url = 'http://' + host + ':' + fixture.address().port;
    fs.mkdirSync(path.join(temp, 'profile'));
    const status = await manager.grantLocalAuthorization('local_browser', { allowedOrigins: [url] });
    if (process.env.PIVOT_TEST_BLENDER) await manager.grantLocalAuthorization('local_blender');
    await controller.sync();
    await execute("INSERT INTO agent_runs (id,user_id,goal,status,metadata,created_at,updated_at) VALUES (?,?,?,'executing','{}',NOW(),NOW())", [run.id, user.id, run.goal]);
    const list = await formatToolList(user, { toolPolicy: 'all' });
    let stepIndex = 0;
    const invoke = async (tool, params) => {
        const name = 'mcp.0.' + tool;
        const input = { deviceId, ...params };
        const definition = list.find(item => item.name === name);
        assert.ok(definition, name);
        const binding = await captureToolApprovalBinding(run, definition, input, user);
        const key = crypto.randomUUID();
        run.metadata.approvalGrants = [{ tool: name, key, binding, inputHash: binding.inputHash, hashVersion: 2 }];
        await execute('UPDATE agent_runs SET metadata = ? WHERE id = ?', [JSON.stringify(run.metadata), run.id]);
        const stop = new AbortController();
        let done = false;
        const invocation = executeToolByName(name, input, user, list, { run, stepIndex: ++stepIndex, stepId: key,
            signal: stop.signal, approvalKey: key, autonomous: true, allowApproval: true, approvalGranted: true }).finally(() => { done = true; });
        const consume = async () => {
            while (!done && !t.signal.aborted) {
                const outcome = await controller.runOnce();
                if (outcome.status !== 'idle') return;
                await delay(60);
            }
        };
        try {
            const [receipt] = await Promise.all([invocation, consume()]);
            assert.ok(run.metadata.approvalGrants[0].consumedAt);
            return receipt.structuredContent;
        } finally { stop.abort(); }
    };
    const base = { url, browserId: status.status.grants.local_browser.browsers[0].id };
    const { sessionId } = await invoke('browser.start', base);
    await invoke('browser.fill', { ...base, sessionId, target: { selector: '#name' }, value: '保存成功' });
    const outcome = await invoke('browser.click', { ...base, sessionId, target: { text: '保存' }, expectedText: '保存成功' });
    assert.equal(outcome.evidence, 'new_visible_text');
    const receipt = await invoke('browser.download', { ...base, sessionId, target: { text: '下载' } });
    assert.equal(receipt.download.digest, outputs[0].digest);
    assert.equal(fs.readFileSync(outputs[0].targetPath, 'utf8'), '交付凭据');
    if (process.env.PIVOT_TEST_BLENDER) {
        const model = await invoke('blender.export', { shape: 'sphere', dimensions: [1, 1, 1], format: 'glb',
            parts: [{ shape: 'cube', dimensions: [2, 2, 1], location: [0, 0, -1] }] });
        assert.equal(model.objectCount, 2);
        assert.equal(model.output.digest, outputs[1].digest);
    }
    await execute("UPDATE agent_runs SET status = 'succeeded' WHERE id = ?", [run.id]);
    await controller.runOnce();
    assert.deepEqual(manager.sessionList(), []);
});
