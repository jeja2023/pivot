'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createTemporaryDirectory, clearTemporaryDirectory, sweepTemporaryDirectories } = require('../desktop/local-interactive-storage');
const { createLocalMcpController } = require('../desktop/local-mcp-controller');
const { createInteractiveMenu } = require('../desktop/local-interactive-menu');
const { deliverLocalOutput } = require('../desktop/local-output');
const { writeDeliveryFile } = require('../desktop/delivery/atomic-write');
const { createBrowserSessions } = require('../desktop/local-browser-sessions');
const { connectorClaimPayload } = require('../server/services/agent-local-connector');

async function temporary(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-application-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
    return root;
}

test('单实例启动只清理自有临时目录，保留非会话文件、旧配置和链接目标', async t => {
    const root = await temporary(t);
    const browser = await createTemporaryDirectory(root, 'browser');
    const model = await createTemporaryDirectory(root, 'model');
    const other = path.join(root, 'browser-automation-profiles');
    const external = path.join(other, 'browser_' + '1'.repeat(32));
    await fs.mkdir(external, { recursive: true });
    await fs.writeFile(path.join(external, 'keep'), '保留');
    await assert.rejects(clearTemporaryDirectory(external));
    const folder = path.dirname(browser);
    await fs.mkdir(path.join(folder, 'model_not-managed'));
    await fs.symlink(external, path.join(folder, 'browser_' + '2'.repeat(32)), process.platform === 'win32' ? 'junction' : 'dir');
    await sweepTemporaryDirectories(root);
    await sweepTemporaryDirectories(root);
    for (const target of [browser, model]) await assert.rejects(fs.stat(target), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(external, 'keep'), 'utf8'), '保留');
    assert.equal((await fs.readdir(folder)).length, 2);
});

test('保存前撤权或同名文件竞争均不覆盖文件，定位仅在本次登录有效', async t => {
    const root = await temporary(t);
    const target = path.join(root, 'file.txt');
    const write = { directory: root, filename: 'file.txt', source: Buffer.from('新文档') };
    await assert.rejects(writeDeliveryFile({ ...write, hooks: { beforeRename: async () => fs.writeFile(target, '现有文档') } }));
    assert.equal(await fs.readFile(target, 'utf8'), '现有文档');
    let checks = 0;
    const options = { ...write, maxBytes: 1000, choose: async () => ({ filePaths: [root] }) };
    await assert.rejects(deliverLocalOutput({ ...options, check: async () => {
        if (++checks === 2) throw new Error('已撤权');
    } }), /已撤权/);
    assert.deepEqual(await fs.readdir(root), ['file.txt']);
    let template, located, warning;
    const menu = createInteractiveMenu({ getWindow: () => ({ isDestroyed: () => false }),
        dialog: { showErrorBox(title) { warning = title; } },
        Menu: { buildFromTemplate(items) { template = items; return { popup() {} }; } },
        shell: { showItemInFolder(file) { located = file; } }, manager: { sessionList: () => [] } });
    const result = await deliverLocalOutput({ ...options, check: async () => {}, onOutput: menu.remember });
    assert.notEqual(result.fileName, 'file.txt');
    assert.equal(result.targetPath, undefined);
    menu.show();
    const item = template.find(entry => entry.label?.includes(result.fileName));
    await item.click();
    assert.equal(located, path.join(root, result.fileName));
    await fs.writeFile(located, '旧文档');
    located = null;
    await item.click();
    assert.equal(warning, '文件已变化');
    assert.equal(located, null);
    menu.reset();
    await item.click();
    assert.equal(located, null);
});

function connector(overrides) {
    const identity = { getDeviceId: () => 'dev', getIdentityStatus: () => ({}), signPayload: data => data };
    return createLocalMcpController({ identity, ensureRegistered: async () => {}, executeLocalTool: async () => ({}),
        getLocalAuthorizationStatus: () => ({ grants: { local_browser: { authorized: true } } }), ...overrides });
}

test('活动窗口按已签名任务列表回收，旧回执不关闭其它会话', async () => {
    const closed = [];
    const client = connector({
        sessionList: () => [{ id: 'a', runId: 'old' }, { id: 'b', runId: 'active' }],
        endSession: async id => closed.push(id),
        request: async ({ path: url, body }) => {
            if (url.endsWith('/claim')) {
                assert.equal(body.signature, connectorClaimPayload(body));
                assert.deepEqual(body.browserRuns, ['old', 'active']);
                return { status: 200, data: { status: 'idle', liveBrowserRuns: ['active'] } };
            }
            return { status: 200, data: { nonce: 'nonce' } };
        }
    });
    await client.runOnce();
    assert.deepEqual(closed, ['a']);
});

test('等待人工接管时撤权会终止本机执行，不会上报成功', { timeout: 16000 }, async () => {
    const results = [];
    const client = connector({
        request: async ({ path: url, body }) => {
            if (url.endsWith('/claim')) return { status: 200, data: { status: 'claimed', claimToken: 'single', task: {
                id: 'test', toolName: 'browser.takeover', input: { runId: 'run' }
            } } };
            if (url.endsWith('/check')) return { status: 403, data: { error: '已停止' } };
            if (url.endsWith('/result')) results.push(body.success);
            return { status: 200, data: { nonce: 'nonce' } };
        },
        executeLocalTool: async ({ signal }) => require('node:timers/promises').setTimeout(12000, null, { signal })
    });
    const outcome = await client.runOnce();
    assert.equal(outcome.status, 'failed');
    assert.deepEqual(results, [false]);
});

test('关闭会话时丢弃仍在等待的旧确认，重复启停不创建多余配置', async t => {
    const profileRoot = await temporary(t);
    const activationId = 'a'.repeat(32);
    const sessions = createBrowserSessions({ createContext: async () => assert.fail('过期操作不应启动浏览器') });
    const url = 'https://oa.example.internal';
    const grant = { activationId, browsers: [{ id: 'test', engine: 'chromium', label: '测试', executablePath: process.execPath }], allowedOrigins: [url] };
    const deferred = () => {
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        return { promise, resolve };
    };
    for (let i = 0; i < 30; i++) {
        const gate = deferred();
        const reached = deferred();
        let signal;
        const start = sessions.run({ toolName: 'browser.start', input: { url, activationId, browserId: 'test', sessionOwner: 'owner', runId: 'run' },
            grant, profileRoot, check: async () => {}, confirmAction: async details => { signal = details.signal; reached.resolve(); return gate.promise; } });
        await reached.promise;
        assert.equal(sessions.list().length, 1);
        await assert.rejects(sessions.run({ toolName: 'browser.start', input: {
            url, activationId, browserId: 'test', sessionOwner: 'owner', runId: 'run'
        }, grant, profileRoot }), { code: 'LOCAL_BROWSER_BUSY' });
        await sessions.closeAll();
        assert.equal(signal.aborted, true);
        gate.resolve(true);
        await assert.rejects(start, { code: 'LOCAL_BROWSER_SESSION_INVALID' });
    }
    assert.deepEqual(sessions.list(), []);
    assert.deepEqual(await fs.readdir(profileRoot), []);
});
