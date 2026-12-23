'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const { validateStill, sampleOptions, validateModelParameters } = require('../client/common/sandbox-model-policy');
const { normalizeBlenderTask } = require('../server/services/local-blender-tools');
const { verifyBlenderReceipts } = require('../server/services/blender-engine');
const { receiptDigests, stillLimits } = require('../server/services/blender-still');
const { runBlender, chooseBlender } = require('../desktop/local-blender');
const { checkSpace, checkTemporary, validateOutput, stageReader, saveStill } = require('../desktop/blender-still');
const { building } = require('./helpers/modeling-scenes');

const caps = { version: 1, cycles: true, eeveeNext: true, maxSamples: 512, maxResolution: '3840x2160', oidn: true, exr: true };
const grant = { activationId: 'a'.repeat(32), adapterVersion: 2, booleanVersion: 1, renderCaps: caps };
const camera = { position: [72, -96, 68], target: [0, 0, 18], up: [-3 / 13, 4 / 13, 12 / 13], fov: 40, near: 0.1, far: 1000, aspect: 16 / 9 };
const still = { resolution: '3840x2160', engine: 'cycles', samples: 64, denoiser: 'oidn', format: 'exr', lighting: 'studio', camera };
const params = { ...building, still };
const session = { runId: 'test', sessionOwner: 'owner' };

test('静帧从共享协议到本机二次校验拒绝未知参数、无效机位、旧设备及超预算组合', async () => {
    assert.deepEqual(sampleOptions(caps, '1920x1080', 'cycles'), [64, 128, 256, 512]);
    assert.deepEqual(sampleOptions(caps, '2560x1440', 'cycles'), [64, 128, 256]);
    assert.deepEqual(sampleOptions(caps, '3840x2160', 'eevee_next'), [64, 128]);
    assert.throws(() => validateModelParameters(params, false));
    assert.throws(() => normalizeBlenderTask('blender.create', params, { ...grant, renderCaps: null }));
    assert.throws(() => normalizeBlenderTask('blender.export', { ...params, format: 'obj' }, grant));
    assert.throws(() => normalizeBlenderTask('blender.render', { ...params, view: 'top' }, grant));
    for (const overrides of [{ maxResolution: '2560x1440' }, { exr: false }, { version: 2 }, { cycles: false }, { oidn: false }]) {
        assert.throws(() => validateStill(still, { ...caps, ...overrides }));
    }
    assert.equal(validateStill({ ...still, denoiser: 'optix' }, { ...caps, optix: true }).denoiser, 'optix');
    const input = normalizeBlenderTask('blender.render', params, grant);
    for (const change of [{ resolution: '4200x2100' }, { format: 'mp4' }, { path: '私有数据' }, { samples: 512 },
        { samples: '64' }, { engine: 'eevee_next' }, { engine: 'legacy' }, { denoiser: 'optix' }, { denoiser: 'code' },
        { lighting: 'sun' }, ...[{ position: camera.target }, { target: [1, Infinity, 2] }, { up: [0, 0, 1] }, { fov: 0 },
            { aspect: 1 }, { near: 135 }, { far: 1 }, { script: '禁止' }, { position: [0, 1] }].map(extra => ({ camera: { ...camera, ...extra } }))]) {
        const changed = { ...still, ...change };
        assert.throws(() => normalizeBlenderTask('blender.render', { ...building, still: changed }, grant));
        await assert.rejects(runBlender({ toolName: 'blender.render', input: { ...input, ...session, still: changed }, grant }),
            { code: 'LOCAL_BLENDER_INVALID' });
    }
});

test('双份回执核对原机位和模型、字节、摘要、位置与证据来源，不接收伪造 EXR', () => {
    const bridge = { blenderOutputs: ['exr', 'blend'], modelingScene: { parameters: building, still } };
    const file = format => ({ tool: 'mcp.0.blender.' + (format === 'blend' ? 'create' : 'render'), status: 'success',
        sourceRunId: 'test', evidenceId: 'step:' + format, input: params, output: { structuredContent: {
            ...receiptDigests(building, still), objectCount: 13, format, contentDigest: 'b'.repeat(64),
            output: { fileName: 'Pivot-cube.' + format, location: '本机', retained: true, bytes: 1200, digest: 'b'.repeat(64) }
        } } });
    const verify = row => verifyBlenderReceipts('test', bridge, [file('blend'), row]).passed;
    assert.ok(verify(file('exr')));
    for (const change of [{ renderParameterDigest: 'a'.repeat(64) }, { modelParameterDigest: 'c'.repeat(64) }, { objectCount: 12 },
        { contentDigest: 'a'.repeat(64) }, { format: 'png' }]) {
        const row = file('exr');
        Object.assign(row.output.structuredContent, change);
        assert.equal(verify(row), false);
    }
    for (const change of [{ fileName: 'Pivot-../test.exr' }, { bytes: 0 }, { bytes: 64 * 1024 ** 2 + 1 },
        { location: '云端' }, { digest: 'c'.repeat(64) }]) {
        const row = file('exr');
        Object.assign(row.output.structuredContent.output, change);
        assert.equal(verify(row), false);
    }
    assert.throws(() => validateOutput(Buffer.alloc(256), 'exr', still, '0'.repeat(64)));
    assert.throws(() => validateOutput(Buffer.from('BLENDER' + '1'.repeat(100)), 'blend', still, '0'.repeat(64)));
});

test('静帧进程阶段按行读取，临时目录、磁盘预留和超时预算互相独立', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-still-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stages = [], update = stageReader(stage => stages.push(stage));
    update(Buffer.from('本地信息\nPIVOT_STA'));
    update(Buffer.from('GE=rendering\r\nPIVOT_STAGE=unknown\nPIVOT_STAGE=saving\n'));
    assert.deepEqual(stages, ['rendering']);
    const limits = stillLimits(still, 'exr');
    assert.ok(limits.timeoutMs > 120000 && limits.timeoutMs < 600000);
    assert.ok(stillLimits(still, 'png').timeoutMs < limits.timeoutMs);
    await assert.rejects(checkSpace(root, Number.MAX_SAFE_INTEGER), { code: 'BLENDER_DISK' });
    fs.mkdirSync(path.join(root, 'cache'));
    fs.writeFileSync(path.join(root, 'cache', 'partial'), Buffer.alloc(128));
    await assert.rejects(checkTemporary(root, { ...limits, tempBytes: 127 }), { code: 'BLENDER_SIZE' });
});

test('静帧在选择目录时取消或发布前撤权，均不留下交付文件', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-still-save-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const bytes = Buffer.from('BLENDER' + '0'.repeat(100));
    fs.writeFileSync(path.join(root, 'output.blend'), bytes);
    const stages = [];
    const options = { directory: root, parameters: params, format: 'blend', limits: stillLimits(still, 'blend'),
        result: { format: 'blend', objectCount: 13, contentDigest: crypto.createHash('sha256').update(bytes).digest('hex') },
        progress: async stage => stages.push(stage), onOutput: () => assert.fail('未完成的交付不能登记到文件菜单') };
    await assert.rejects(saveStill({ ...options, check: async () => {}, choose: async () => ({ canceled: true }) }),
        { code: 'LOCAL_SAVE_CANCELLED' });
    assert.deepEqual(stages, ['awaiting_save']);
    await assert.rejects(saveStill({ ...options, choose: async () => ({ filePaths: [root] }), check: async () => {
        if (stages.includes('saving')) throw new Error('保存前已撤权');
    } }), /已撤权/);
    assert.deepEqual(fs.readdirSync(root), ['output.blend']);
});

test('模拟进程超时和异常退出，确认停止后才释放目录且不会打开保存窗口', async t => {
    const { EventEmitter } = require('node:events');
    const file = require.resolve('../desktop/local-blender');
    const cached = require.cache[file];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-still-timeout-'));
    const program = path.join(root, 'blender.exe');
    fs.writeFileSync(program, '测试程序标识');
    t.after(() => {
        require.cache[file] = cached;
        fs.rmSync(root, { recursive: true, force: true });
    });
    let timeout = true, killed = false;
    t.mock.method(require('node:child_process'), 'spawn', () => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.kill = () => {
            killed = true;
            setImmediate(() => proc.emit('close', null));
        };
        if (!timeout) setImmediate(() => proc.emit('close', 1));
        return proc;
    });
    t.mock.method(require('../server/services/blender-still'), 'stillLimits', () => ({ ...stillLimits(still, 'exr'), timeoutMs: timeout ? 5 : 5000 }));
    delete require.cache[file];
    const adapter = require(file);
    const invoke = () => adapter.runBlender({ tempRoot: root, toolName: 'blender.render', confirm: async () => true, check: async () => {},
        choose: async () => assert.fail('失败时不能保存文件'), input: { ...session, ...normalizeBlenderTask('blender.render', params, grant) },
        grant: { ...grant, executable: program, identity: adapter.executable(program) } });
    await assert.rejects(invoke(), { code: 'BLENDER_TIMEOUT' });
    assert.ok(killed);
    timeout = false;
    await assert.rejects(invoke(), { code: 'BLENDER_FAILED' });
    assert.deepEqual(fs.readdirSync(path.join(root, 'interactive-temporary')), []);
});

test('持久静帧任务串行入队，心跳不能倒退或续过失效租约，保存后中断标记待核对', { skip: !process.env.DATABASE_URL }, async t => {
    const store = require('../server/repositories/blender-still');
    const tasks = require('../server/services/blender-still-tasks');
    const { execute, queryOne } = require('../server/db/client');
    const { id: userId } = await queryOne('SELECT id FROM users ORDER BY id LIMIT 1');
    const deviceId = crypto.randomUUID();
    const tenantId = 1;
    await execute('INSERT INTO agent_local_devices (device_id, user_id, tenant_id, public_key_pem, key_fingerprint) VALUES (?,?,?,?,?)',
        [deviceId, userId, tenantId, '测试设备', 'f'.repeat(64)]);
    t.after(async () => {
        await execute('DELETE FROM agent_local_connector_tasks WHERE device_id = ?', [deviceId]);
        await execute('DELETE FROM agent_local_devices WHERE device_id = ?', [deviceId]);
    });
    const row = () => {
        const runId = crypto.randomUUID();
        return { runId, id: crypto.randomUUID(), userId, tenantId, deviceId, inputJson: JSON.stringify({ ...params, runId }),
            toolName: 'blender.render', digest: 'a'.repeat(64), now: new Date(), expiresAt: new Date(Date.now() + 120000) };
    };
    const rows = [row(), row()];
    const results = await Promise.all(rows.map(item => store.enqueue(item)));
    assert.deepEqual([...results].sort(), ['busy', 'queued']);
    const item = rows[results.indexOf('queued')];
    assert.equal(await store.enqueue({ ...item, id: crypto.randomUUID() }), 'duplicate');
    assert.equal((await tasks.progress(userId, tenantId, item.runId, 'executing')).stage, 'queued');
    assert.equal(await tasks.progress(Number(userId) + 100, tenantId, item.runId, 'executing'), null);
    const tokenHash = 'c'.repeat(64);
    await execute("UPDATE agent_local_connector_tasks SET state='claimed', claim_token_hash=?, lease_expires_at=NOW()+INTERVAL '20 seconds' WHERE id=?", [tokenHash, item.id]);
    const task = await queryOne('SELECT * FROM agent_local_connector_tasks WHERE id=?', [item.id]);
    await assert.rejects(tasks.renew(task, 'b'.repeat(64), 'rendering'));
    await assert.rejects(tasks.renew(task, tokenHash, 'invalid'));
    await tasks.renew(task, tokenHash, 'saving');
    await tasks.renew(task, tokenHash, 'rendering');
    assert.equal((await tasks.progress(userId, tenantId, item.runId, 'executing')).stage, 'saving');
    assert.equal((await tasks.progress(userId, tenantId, item.runId, 'cancelled')).stage, 'uncertain');
    await execute("UPDATE agent_local_connector_tasks SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE id=?", [item.id]);
    await assert.rejects(tasks.renew(task, tokenHash, 'saving'));
    assert.equal((await tasks.progress(userId, tenantId, item.runId, 'executing')).stage, 'uncertain');
});

test('真实 4K 渲染可取消并回收临时文件，支持的设备保存 16 位 EXR', {
    skip: !process.env.PIVOT_TEST_BLENDER && '未指定本机 Blender', timeout: 650000
}, async t => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-still-render-'));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 4 }));
    const confirm = async () => true;
    const device = await chooseBlender(async () => ({ filePaths: [process.env.PIVOT_TEST_BLENDER] }), confirm, tempRoot);
    if (!device.renderCaps?.cycles || device.renderCaps.maxResolution !== still.resolution) return t.skip('本机不支持 4K Cycles');
    const toolName = 'blender.render';
    const run = (format, extra) => runBlender({ toolName, tempRoot, grant: device, confirm, check: async () => {},
        choose: async () => ({ filePaths: [tempRoot] }), input: { ...session, ...normalizeBlenderTask(toolName,
            { ...building, still: { ...still, format, denoiser: device.renderCaps.oidn ? 'oidn' : 'none' } }, device) }, ...extra });
    const controller = new AbortController();
    await assert.rejects(run('png', { signal: controller.signal, onStage: stage => { if (stage === 'rendering') controller.abort(); } }),
        { name: 'AbortError' });
    assert.deepEqual(fs.readdirSync(tempRoot), ['interactive-temporary']);
    assert.deepEqual(fs.readdirSync(path.join(tempRoot, 'interactive-temporary')), []);
    if (device.renderCaps.exr) {
        const result = await run('exr');
        const data = fs.readFileSync(path.join(tempRoot, result.output.fileName));
        assert.equal(result.output.digest, crypto.createHash('sha256').update(data).digest('hex'));
        assert.equal(data.readUInt32LE(0), 20000630);
        assert.deepEqual(fs.readdirSync(path.join(tempRoot, 'interactive-temporary')), []);
    }
});
