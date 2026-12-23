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
    timeout: process.env.PIVOT_TEST_BLENDER ? 480000 : 180000, skip: !process.env.DATABASE_URL || !fs.existsSync(browser)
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
        await testBlenderChat(user, controller, outputs);
    }
    await execute("UPDATE agent_runs SET status = 'succeeded' WHERE id = ?", [run.id]);
    await controller.runOnce();
    assert.deepEqual(manager.sessionList(), []);
});

async function testBlenderChat(user, controller, outputs) {
    const { startChatRouteServer, startFakeUpstream, postChat } = require('./security-chat/chat-route-harness');
    const { runs } = require('../server/services/agent-runtime');
    const parameters = { shape: 'cube', dimensions: [2, 3, 4], color: [0, 0, 1] };
    const upstream = await startFakeUpstream({ replyChunks: [JSON.stringify(parameters)] });
    process.env.ALLOW_SENSITIVE_OUTBOUND_URLS = 'true';
    const sessionId = crypto.randomUUID();
    await execute("INSERT INTO sessions(id,user_id,title) VALUES (?,?,'本机建模验证')", [sessionId, user.id]);
    const model = await queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,'建模参数验证',?,'blender-test','active') RETURNING id", [user.id, upstream.url]);
    const server = await startChatRouteServer({ fixture: { user }, agentExecutionEnabled: true, autoExecutionEnabled: false });
    const request = { sessionId, modelId: model.id, autoRouteEnabled: false, clientRequestId: crypto.randomUUID(),
        content: '/task @blender 生成尺寸为 2、3、4 的蓝色长方体，并导出 GLB' };
    async function waitFor(runId, target, consume = false) {
        let row;
        for (let attempt = 0; attempt < 200; attempt++) {
            row = await queryOne('SELECT status,error_message,metadata,final_answer FROM agent_runs WHERE id = ?', [runId]);
            if (row.status === target) return row;
            if (['error', 'failed', 'needs_input', 'cancelled'].includes(row.status)) break;
            if (consume) await controller.runOnce();
            await delay(100);
        }
        assert.fail('Blender 未进入 ' + target + '，实际为 ' + row.status + '，' + row.error_message);
    }
    try {
        const before = outputs.length;
        const response = await postChat(server.port, request);
        const event = response.findByType('agent_handoff');
        assert.equal(event?.executionReason, 'explicit_blender', JSON.stringify(response.events));
        const pending = await waitFor(event.runId, 'approval_required');
        assert.equal(pending.metadata.taskDraft, undefined);
        assert.deepEqual(pending.metadata.chatBridge.mcpToolAllowlist, ['mcp.0.blender.export']);
        const approval = pending.metadata.pendingApproval;
        assert.deepEqual(approval.input, { ...parameters, format: 'glb', deviceId: approval.input.deviceId });
        assert.equal((await postChat(server.port, request)).findByType('agent_handoff')?.runId, event.runId);
        assert.equal(outputs.length, before);
        await runs.approveAgentTool(event.runId, user, true, approval);
        const completed = await waitFor(event.runId, 'completed', true);
        const studio = require('../server/services/modeling-3d');
        const scene = await studio.readScene(user, event.runId);
        const { toBlender } = require('../client/common/sandbox-model-scene');
        assert.equal(scene.sessionId, sessionId);
        assert.deepEqual(toBlender(scene.parameters).parameters, parameters);
        await assert.rejects(studio.readScene({ id: user.id + 10000 }, event.runId), { status: 404 });
        const feed = await require('../server/services/chat-task-feed').getChatTaskFeed(event.runId, user);
        assert.equal(feed.run.modelingScene, true);
        assert.match(completed.final_answer, /Pivot-cube.*\.glb/);
        assert.equal(completed.metadata.taskVerification.semanticVerification.verifier, 'blender_receipts');
        assert.equal(outputs.length, before + 1);
        const file = fs.readFileSync(outputs.at(-1).targetPath);
        assert.equal(file.toString('ascii', 0, 4), 'glTF');
        const gltf = JSON.parse(file.subarray(20, 20 + file.readUInt32LE(12)).toString('utf8'));
        assert.deepEqual(gltf.materials[0].pbrMetallicRoughness.baseColorFactor, [0, 0, 1, 1]);
        // Blender 导出的 glTF 使用 Y 轴向上，对应原场景的 X、Z、Y 尺寸。
        const bounds = gltf.accessors[gltf.meshes[0].primitives[0].attributes.POSITION];
        const scale = gltf.nodes.find(node => node.mesh === 0).scale || [1, 1, 1];
        assert.deepEqual(bounds.max.map((value, axis) => (value - bounds.min[axis]) * scale[axis]), [2, 4, 3]);
        const next = await postChat(server.port, { ...request, clientRequestId: crypto.randomUUID(), blenderMode: true, content: '再导出 GLB、STL' });
        const id = next.findByType('agent_handoff').runId;
        const second = await waitFor(id, 'approval_required');
        assert.equal(second.metadata.chatBridge.previousModelId, event.runId);
        assert.equal(second.metadata.chatBridge.reuseParameters, true);
        assert.deepEqual(second.metadata.pendingApproval.input, approval.input);
        await runs.approveAgentTool(id, user, true, second.metadata.pendingApproval);
        const last = await waitFor(id, 'approval_required', true);
        assert.equal(last.metadata.pendingApproval.input.format, 'stl');
        assert.deepEqual(last.metadata.pendingApproval.input.dimensions, parameters.dimensions);
        await runs.approveAgentTool(id, user, false, last.metadata.pendingApproval);
        await waitFor(id, 'cancelled');
        assert.equal(outputs.length, before + 2);
        const part = { ...toBlender(scene.parameters).parameters, metallic: 0.85, cutters: [{ operation: 'subtract', diameter: 0.4 }] };
        const workspace = await postChat(server.port, { ...request, clientRequestId: crypto.randomUUID(), blenderMode: true,
            content: '三维建模 · 输出 GLB', modelingScene: { parameters: part, output: 'glb', selected: 0 } });
        const runId = workspace.findByType('agent_handoff')?.runId;
        assert.ok(runId, JSON.stringify(workspace.events));
        const job = await waitFor(runId, 'approval_required');
        assert.deepEqual(job.metadata.pendingApproval.input, { ...part, deviceId: approval.input.deviceId, format: 'glb' });
        await runs.approveAgentTool(runId, user, true, job.metadata.pendingApproval);
        await waitFor(runId, 'completed', true);
        assert.deepEqual(toBlender((await studio.readScene(user, runId)).parameters).parameters, part);
        assert.equal(outputs.length, before + 3);
        const binary = fs.readFileSync(outputs.at(-1).targetPath);
        const edited = JSON.parse(binary.subarray(20, 20 + binary.readUInt32LE(12)).toString('utf8'));
        assert.ok(edited.accessors[edited.meshes[0].primitives[0].indices].count > 36);
        for (const primitive of edited.meshes[0].primitives) {
            const pbr = edited.materials[primitive.material].pbrMetallicRoughness;
            assert.deepEqual(pbr.baseColorFactor, [0, 0, 1, 1]);
            assert.ok(Math.abs(pbr.metallicFactor - 0.85) < 0.0001);
        }
        process.env.PIVOT_MODEL_LONG_RENDER = 'true';
        const caps = (await studio.capabilities(user)).renderCaps;
        assert.equal(caps?.cycles, true);
        const still = { resolution: '1920x1080', engine: 'cycles', samples: 64, denoiser: caps.oidn ? 'oidn' : 'none',
            format: 'png', lighting: 'soft', camera: { position: [0, -10, 0], target: [0, 0, 0], up: [0, 0, 1],
                fov: 40, near: 0.1, far: 100, aspect: 16 / 9 } };
        const submit = await postChat(server.port, { ...request, clientRequestId: crypto.randomUUID(), blenderMode: true,
            content: '三维建模 · 输出 PNG + BLEND', modelingScene: { parameters: part, output: 'png', still, includeBlend: true, selected: 0 } });
        const stillId = submit.findByType('agent_handoff')?.runId;
        assert.ok(stillId, JSON.stringify(submit.events));
        const render = await waitFor(stillId, 'approval_required');
        assert.deepEqual(render.metadata.pendingApproval.input.still, still);
        const feedOf = () => require('../server/services/chat-task-feed').getChatTaskFeed(stillId, user);
        assert.ok((await feedOf()).approval.fields.some(item => item.value.includes('1920')));
        await runs.approveAgentTool(stillId, user, true, render.metadata.pendingApproval);
        const project = await waitFor(stillId, 'approval_required', true);
        assert.equal(project.metadata.pendingApproval.tool, 'mcp.0.blender.create');
        assert.deepEqual(project.metadata.pendingApproval.input.still, still);
        const image = outputs.at(-1);
        assert.equal(image.filename, 'Pivot-cube.png');
        const pixels = fs.readFileSync(image.targetPath);
        assert.equal(pixels.readUInt32BE(16), 1920);
        assert.equal(pixels.readUInt32BE(20), 1080);
        assert.equal(image.digest, crypto.createHash('sha256').update(pixels).digest('hex'));
        await runs.approveAgentTool(stillId, user, true, project.metadata.pendingApproval);
        const saved = await waitFor(stillId, 'completed', true);
        assert.ok(saved.final_answer.includes(image.digest));
        assert.ok(saved.final_answer.includes(outputs.at(-1).digest));
        assert.equal((await feedOf()).run.stillProgress.stage, 'completed');
        assert.equal(outputs.at(-1).filename, 'Pivot-cube.blend');
        assert.deepEqual(toBlender((await studio.readScene(user, stillId)).parameters).parameters, part);
        assert.equal(outputs.length, before + 5);
        if (caps.maxResolution === '3840x2160') {
            const cancellation = await postChat(server.port, { ...request, clientRequestId: crypto.randomUUID(), blenderMode: true,
                content: '三维建模 · 输出 PNG', modelingScene: { parameters: require('./helpers/modeling-scenes').building,
                    output: 'png', still: { ...still, resolution: '3840x2160', samples: 128,
                        camera: { ...still.camera, position: [0, -130, 18], target: [0, 0, 18], far: 1000 } },
                    includeBlend: false, selected: 0 } });
            const cancelId = cancellation.findByType('agent_handoff')?.runId;
            assert.ok(cancelId, JSON.stringify(cancellation.events));
            const operation = await waitFor(cancelId, 'approval_required');
            await runs.approveAgentTool(cancelId, user, true, operation.metadata.pendingApproval);
            const stage = async () => (await require('../server/services/chat-task-feed').getChatTaskFeed(cancelId, user)).run.stillProgress?.stage;
            const waitStage = async target => {
                for (let i = 0; i < 150; i++) {
                    if (await stage() === target) return;
                    await delay(200);
                }
                assert.fail('未到达静帧阶段 ' + target);
            };
            await waitStage('queued');
            const running = controller.runOnce();
            try { await waitStage('rendering'); }
            finally { await runs.cancelAgentRun(cancelId, user); }
            assert.equal((await running).status, 'stopped');
            assert.equal(await stage(), 'cancelled');
            assert.equal(outputs.length, before + 5);
        }
    } finally {
        await server.close();
        await upstream.close();
        await execute('DELETE FROM agent_runs WHERE session_id = ?', [sessionId]);
        await execute('DELETE FROM memory_extraction_jobs WHERE session_id = ?', [sessionId]);
        await execute('DELETE FROM memory_source_evidence WHERE session_id = ?', [sessionId]);
        await execute('DELETE FROM memories WHERE source_session_id = ?', [sessionId]);
        await execute('DELETE FROM messages WHERE session_id = ?', [sessionId]);
        await execute('DELETE FROM sessions WHERE id = ?', [sessionId]);
        await execute('DELETE FROM models WHERE id = ?', [model.id]);
    }
}
