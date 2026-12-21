'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');

const { sanitizeBlenderError, executable: blenderExecutable } = require('../desktop/local-blender');
const { pageAction, readDownload, requireOrdinaryPage } = require('../desktop/browser-session-actions');
const { chooseLocalBrowserAuthorization } = require('../desktop/local-browser-authorization');
const { createBrowserSessions } = require('../desktop/local-browser-sessions');
const { createLocalMcpConnector } = require('../desktop/local-mcp-connector');
const { createLocalAuthorizationManager, sanitizeLocalGrant } = require('../desktop/local-authorizations');
const { buildBrowserContextOptions } = require('../server/services/agent-browser');
const { startBrowserNetworkProxy } = require('../server/services/agent-browser-network-proxy');
const { normalizeDesktopControlGrant } = require('../server/services/local-desktop-control-tools');
const { localConnectorInputSchema } = require('../server/services/local-connector-catalog');
const { localBrowserToolDefinitions } = require('../server/services/local-browser-connector-tools');

test('Blender 错误脱敏、版本化可执行名与 revise 材质节点修复', t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-blender-hardening-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const versioned = path.join(tmpDir, process.platform === 'win32' ? 'blender-4.5.exe' : 'blender-4.5');
    fs.writeFileSync(versioned, 'stub');
    assert.ok(blenderExecutable(versioned));
    const other = path.join(tmpDir, process.platform === 'win32' ? 'not-blender.exe' : 'not-blender');
    fs.writeFileSync(other, 'stub');
    assert.throws(() => blenderExecutable(other));

    const cleaned = sanitizeBlenderError(`Error reading ${tmpDir}/scene.blend from C:\\Users\\Alice\\model.blend`, tmpDir);
    assert.ok(!cleaned.includes(tmpDir));
    assert.ok(!cleaned.includes('Alice'));
    assert.match(cleaned, /<tmp>|<path>/);

    const runnerSource = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'blender-runner.py'), 'utf8');
    assert.match(runnerSource, /def object_rotation_degrees\(item\):/);
    assert.match(runnerSource, /def make_material\(spec\):/);
    assert.match(runnerSource, /material\.use_nodes\s*=\s*True/);
    assert.match(runnerSource, /n\.type\s*==\s*"BSDF_PRINCIPLED"/);
    const reviseSection = runnerSource.slice(runnerSource.indexOf('def revise_copy():'), runnerSource.indexOf('def render_preview('));
    assert.match(reviseSection, /make_material\(request\)/);
    assert.match(reviseSection, /model\.data\.transform\(Matrix\.Diagonal/);
});

test('敏感控件正则不再误封 acc-code / bcc-email / succ-msg，同时继续拦截 cc-number 等凭证', async () => {
    const makePage = (matched) => ({
        frames: () => [{
            locator: () => ({
                evaluateAll: async fn => fn(matched)
            })
        }]
    });
    const el = (attrs = {}) => ({
        type: attrs.type || 'text',
        id: attrs.id || '',
        labels: attrs.label ? [{ innerText: attrs.label }] : [],
        getAttribute: name => attrs[name] || ''
    });

    await requireOrdinaryPage(makePage([
        el({ id: 'acc-code', name: 'bcc-email', placeholder: 'succ-msg' })
    ]));
    for (const bad of [
        el({ type: 'password' }),
        el({ name: 'cc-number' }),
        el({ 'aria-label': '请输入验证码' }),
        el({ id: 'otp_input' })
    ]) {
        await assert.rejects(() => requireOrdinaryPage(makePage([bad])), { code: 'LOCAL_BROWSER_TAKEOVER_REQUIRED' });
    }
});

test('readDownload 支持带 BOM 的 UTF-16LE CSV 并拒绝含空字节的伪造文件', async () => {
    const utf16Csv = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('col1,col2\n1,2\n', 'utf16le')]);
    const parsed = await readDownload(Readable.from([utf16Csv]), '.csv', 1024);
    assert.deepEqual(parsed, utf16Csv);
    const badCsv = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    await assert.rejects(() => readDownload(Readable.from([badCsv]), '.csv', 1024), /文件类型不符/);
});

test('pageAction 确认文案对超长填写内容截断预览', async () => {
    let seenMessage = '';
    const longValue = '测'.repeat(1200);
    const handle = {
        scrollIntoViewIfNeeded: async () => {},
        evaluate: async (_fn, selected) => ({
            tag: 'INPUT', tagName: 'input', type: 'text', disabled: false, readOnly: false, sensitive: false,
            autocomplete: '', label: '备注', option: null,
            href: null, destination: null, method: null, target: null, name: 'note', id: 'note', role: null,
            selected
        }),
        fill: async () => {},
        dispose: async () => {}
    };
    const locator = {
        count: async () => 1,
        isVisible: async () => true,
        elementHandle: async () => handle
    };
    const page = {
        frames: () => [{ locator: () => ({ evaluateAll: async () => false }) }],
        locator: () => locator,
        bringToFront: async () => {}
    };
    await pageAction({
        session: { origin: 'https://oa.example.internal' },
        page,
        action: 'fill',
        task: { target: { selector: '#note' }, value: longValue, timeoutMs: 10000 },
        confirm: async msg => { seenMessage = msg; }
    });
    assert.ok(seenMessage.includes('共 1202 字符'));
    assert.ok(seenMessage.length < 600);
});

test('浏览器授权达到 12 个上限时保留用户本次新选择的程序', async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-browser-cap-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const picked = path.join(tmpDir, process.platform === 'win32' ? 'new-chrome.exe' : 'new-chrome');
    fs.writeFileSync(picked, 'bin');
    const existing = Array.from({ length: 12 }, (_, idx) => ({
        id: `browser-chromium-${idx}`, label: `Old ${idx}`, engine: 'chromium', executablePath: picked
    }));
    const result = await chooseLocalBrowserAuthorization(
        { allowedOrigins: ['https://oa.example.internal'] },
        {
            readStore: () => ({ grants: { local_browser: { browsers: existing } } }),
            showDialog: async () => ({ canceled: false, filePaths: [picked] })
        }
    );
    assert.equal(result.browsers.length, 12);
    assert.equal(result.browsers[0].label, 'new-chrome');
});

test('浏览器会话预检错误不误触发订单复核，dialog 自动关闭并记录摘要，慢启动保持会话', async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-browser-session-hardening-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const activationId = 'd'.repeat(32);
    const url = 'https://oa.example.internal';
    const grant = { activationId, browsers: [{ id: 'test', engine: 'chromium', label: '测试', executablePath: process.execPath }], allowedOrigins: [url] };
    const page = new EventEmitter();
    page.url = () => url + '/form';
    page.isClosed = () => false;
    page.bringToFront = async () => {};
    page.goto = async () => { throw Object.assign(new Error('Navigation timeout exceeded'), { name: 'TimeoutError' }); };
    page.frames = () => [{
        locator: () => ({
            evaluateAll: async () => true
        })
    }];
    const context = new EventEmitter();
    context.pages = () => [page];
    context.close = async () => {};
    const sessions = createBrowserSessions({ createContext: async () => context });
    t.after(() => sessions.closeAll());

    const started = await sessions.run({
        toolName: 'browser.start',
        input: { url, browserId: 'test', activationId, sessionOwner: 'owner', runId: 'run' },
        grant, profileRoot: tmpDir, check: async () => {}, confirmAction: async () => true
    });
    assert.match(started.warning, /耗时较长/);

    // 触发 dialog 并验证在 tabs/switch_tab 后不误丢；先验证 preflight 敏感控件拦截不置 uncertain。
    await assert.rejects(sessions.run({
        toolName: 'browser.fill',
        input: { url, browserId: 'test', activationId, sessionOwner: 'owner', sessionId: started.sessionId, target: { selector: '#a' }, value: 'x' },
        grant, profileRoot: tmpDir, check: async () => {}, confirmAction: async () => true
    }), { code: 'LOCAL_BROWSER_TAKEOVER_REQUIRED' });
    assert.equal(sessions.list()[0].needsInspection, false);

    // 触发一个在 switch_tab 执行期间弹出 dialog 的场景
    let dismissed = false;
    page.bringToFront = async () => {
        page.emit('dialog', { type: () => 'alert', message: () => '提示信息', dismiss: async () => { dismissed = true; } });
    };
    const switchResult = await sessions.run({
        toolName: 'browser.switch_tab',
        input: { url, browserId: 'test', activationId, sessionOwner: 'owner', sessionId: started.sessionId, tabId: started.activeTabId },
        grant, profileRoot: tmpDir, check: async () => {}, confirmAction: async () => true
    });
    assert.equal(dismissed, true);
    assert.deepEqual(switchResult.dialogDismissed, { type: 'alert', message: '提示信息' });
});

test('agent-browser 不向 Firefox 传递 Chromium 专属 --disable-dev-shm-usage 参数', () => {
    const previous = process.env.PIVOT_CHROMIUM_PATH;
    process.env.PIVOT_CHROMIUM_PATH = '/usr/bin/chromium';
    try {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-browser-opts-'));
        try {
            const chromeOpts = buildBrowserContextOptions({ engine: 'chromium', userDataDir: tmpDir });
            const firefoxOpts = buildBrowserContextOptions({ engine: 'firefox', userDataDir: tmpDir });
            assert.deepEqual(chromeOpts.args, ['--disable-dev-shm-usage']);
            assert.equal(firefoxOpts.args, undefined);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    } finally {
        if (previous === undefined) delete process.env.PIVOT_CHROMIUM_PATH;
        else process.env.PIVOT_CHROMIUM_PATH = previous;
    }
});

test('出站代理对无 Content-Length 的 HTTP 分块大响应执行流式字节上限拦截', async t => {
    const host = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))?.address;
    if (!host) return t.skip('无可用本机网卡');
    const upstream = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        for (let i = 0; i < 20; i++) res.write('A'.repeat(256));
        res.end();
    });
    await new Promise(resolve => upstream.listen(0, host, resolve));
    const origin = `http://${host}:${upstream.address().port}`;
    const proxy = await startBrowserNetworkProxy({
        allowed_origins: [origin],
        allowed_ports: [upstream.address().port],
        block_private_ranges: true,
        block_loopback: true,
        max_download_size_bytes: 1024
    });
    t.after(() => { proxy.close(); upstream.closeAllConnections(); upstream.close(); });
    const proxyUrl = new URL(proxy.server);
    await assert.rejects(new Promise((resolve, reject) => {
        const req = http.request({
            host: proxyUrl.hostname, port: proxyUrl.port, method: 'GET', path: `${origin}/stream`
        }, res => {
            res.resume();
            res.on('end', () => resolve('ended'));
            res.on('error', reject);
            res.on('aborted', () => reject(new Error('stream_aborted')));
        });
        req.on('error', reject);
        req.end();
    }));
});

test('连接器回执丢失显式标记 LOCAL_CONNECTOR_EXECUTION_UNCERTAIN 且容忍重复回执 403', async () => {
    const reported = [];
    const identity = { getDeviceId: () => 'dev-1', getPublicKeyPem: () => 'pk', signPayload: p => p, getIdentityStatus: () => ({ deviceId: 'dev-1' }) };
    const connector = createLocalMcpConnector({
        identity,
        ensureRegistered: async () => {},
        getLocalAuthorizationStatus: () => ({ grants: { local_browser: { authorized: true } } }),
        request: async ({ path: reqPath, body }) => {
            if (reqPath.endsWith('/claim')) return { status: 200, data: { status: 'claimed', claimToken: 'tok', task: { id: 't1', toolName: 'browser.click', input: { runId: 'r1' } } } };
            if (reqPath.endsWith('/result') && body.success) throw new Error('模拟网络断开');
            if (reqPath.endsWith('/result') && !body.success) {
                reported.push(body.error);
                return { status: 403, data: { error: 'already committed' } };
            }
            return { status: 200, data: { nonce: 'n1' } };
        },
        executeLocalTool: async () => ({ action: 'click' })
    });
    const outcome = await connector.runOnce();
    assert.equal(outcome.status, 'failed');
    assert.equal(reported.length, 1);
    assert.equal(reported[0].code, 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN');
});

test('desktop_control 参数校验、activationId、localActivations 与并发互斥', async t => {
    assert.equal(normalizeDesktopControlGrant({ windowTitle: 'App', processName: '..\\bad.exe' }).processName, '');
    const valid = normalizeDesktopControlGrant({ windowTitle: 'App', processName: 'app.exe', activationId: 'f'.repeat(32) });
    assert.equal(valid.activationId, 'f'.repeat(32));

    const schema = localConnectorInputSchema({ name: 'desktop.click', inputSchema: { type: 'object' } }, null, {
        devices: [{ deviceId: 'dev-a', grants: { local_desktop_control: valid } }]
    });
    assert.deepEqual(schema.localActivations, [['dev-a', 'f'.repeat(32)]]);

    const clickDef = localBrowserToolDefinitions({ sessions: true }).find(item => item.name === 'browser.click');
    assert.match(clickDef.description, /必须传入本任务 sessionId/);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-desktop-auth-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const manager = createLocalAuthorizationManager({
        app: { getPath: () => root }, dialog: {}, getMainWindow: () => null,
        runLocalDesktopControlTask: async () => { entered(); await gate; return {}; }
    });
    await assert.rejects(manager.grantLocalAuthorization('local_desktop_control', { windowTitle: 'App', processName: 'dir/app.exe' }));
    const granted = await manager.grantLocalAuthorization('local_desktop_control', { windowTitle: 'App', processName: 'app.exe' });
    assert.match(granted.status.grants.local_desktop_control.activationId, /^[a-f0-9]{32}$/);
    assert.match(sanitizeLocalGrant('local_desktop_control', { windowTitle: 'A', processName: 'a.exe' }).activationId, /^[a-f0-9]{32}$/);

    const first = manager.executeLocalMcpTool({ toolName: 'desktop.click', input: {} });
    await started;
    await assert.rejects(manager.executeLocalMcpTool({ toolName: 'desktop.click', input: {} }), { code: 'LOCAL_DESKTOP_CONTROL_BUSY' });
    release();
    await first;
});

test('VS Code 扩展提示文案同步为「文件 → 外部编辑器」', () => {
    const extensionSource = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'vscode', 'extension.js'), 'utf8');
    assert.ok(extensionSource.includes('「文件 → 外部编辑器」'));
    assert.ok(!extensionSource.includes('「客户端 → 外部编辑器」'));
});
