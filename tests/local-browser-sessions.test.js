'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require('playwright');
const { createManagedBrowserContext } = require('../server/services/agent-browser');
const { createBrowserSessions } = require('../desktop/local-browser-sessions');
const { browserContract, requiresInteractiveGrant } = require('../server/services/local-interactive-tools');
const { localBrowserToolDefinitions, normalizeLocalBrowserTask } = require('../server/services/local-browser-connector-tools');
const { buildTaskDraftPlan } = require('../server/services/agent-task-drafts');
const { evaluateToolPolicy } = require('../server/services/agent-policy');
const { buildToolExecutionPlan } = require('../server/services/agent-tool-execution-plan');
const { normalizeToolContract, validateToolInput } = require('../server/services/agent-contracts');
const { localConnectorInputSchema } = require('../server/services/mcp-client');

const executablePath = process.env.PIVOT_TEST_DESKTOP_BROWSER || chromium.executablePath();
const activationId = 'c'.repeat(32);
const browser = { id: 'test', label: '测试', engine: 'chromium', executablePath };
const grant = { browsers: [browser], allowedOrigins: ['https://oa.example.internal', 'https://second.example.internal'], sessionVersion: 2, activationId };
const base = { url: grant.allowedOrigins[0], browserId: 'test', deviceId: 'test-device' };
const input = { ...base, target: { selector: '#value' }, value: '内容', sessionId: 'a'.repeat(32) };

test('新旧浏览器契约、单站点限制、任务策略和一次性授权', async () => {
    assert.equal(localBrowserToolDefinitions().length, 4);
    const tools = localBrowserToolDefinitions({ sessions: true });
    const fill = tools.find(tool => tool.name === 'browser.fill');
    const schema = localConnectorInputSchema(fill, null, { devices: [{ deviceId: base.deviceId, grants: { local_browser: grant } }] });
    const tool = normalizeToolContract({ name: 'mcp.0.browser.fill', ...browserContract('browser.fill'),
        input_schema: schema, localBrowserConnector: true, network: false });
    assert.deepEqual(validateToolInput(tool, input), []);
    assert.ok(validateToolInput(tool, { ...input, script: '禁止' }).length);
    const task = await normalizeLocalBrowserTask('browser.fill', input, grant);
    assert.deepEqual(task.policy.allowed_origins, [base.url]);
    assert.equal(task.value, '内容');
    await assert.rejects(normalizeLocalBrowserTask('browser.click', { ...input, expectedText: '已保存' }, grant),
        { code: 'LOCAL_BROWSER_EXPECTATION_INVALID' });
    await assert.rejects(normalizeLocalBrowserTask('browser.fill', input, { ...grant, sessionVersion: 1 }));
    for (const args of [{ ...input, key: 'Control+V' }, { ...input, key: 'Enter', target: { exact: true } },
        { ...input, key: 'Enter', url: 'https://name@example.com' }, { ...input, key: 'Enter', sessionId: '' }]) {
        await assert.rejects(normalizeLocalBrowserTask('browser.press', args, grant));
    }
    const run = { tool_policy: 'all', metadata: { taskDraft: { browserOrigin: base.url } } };
    assert.equal(evaluateToolPolicy({ run, tool, input }).decision, 'require_approval');
    assert.equal(evaluateToolPolicy({ run, tool, input: { ...input, url: grant.allowedOrigins[1] } }).decision, 'denied');
    const plan = await buildToolExecutionPlan({ run, tool, input });
    assert.equal(plan.retry.retryable, false);
    assert.equal(plan.sandbox.required, true);
    assert.equal(plan.network.required, false);
    const { toolExecutionTimeoutMs } = require('../server/services/agent-dag-utils');
    for (const name of ['mcp.0.blender.render', 'mcp.0.browser.takeover']) {
        assert.equal(toolExecutionTimeoutMs(name, {}, 120000), 360000);
        assert.equal(toolExecutionTimeoutMs(name, { tool_timeout_ms: 45000 }, 120000), 45000);
        assert.equal(toolExecutionTimeoutMs(name, { tool_timeout_ms: 120000, metadata: { explicitToolTimeout: true } }, 120000), 120000);
    }
    assert.ok(requiresInteractiveGrant(tool.name) && requiresInteractiveGrant('blender.export'));
    assert.ok(!requiresInteractiveGrant('browser.tabs'));
});

test('浏览器和 Blender 草案分开限定，普通文字不提升权限', () => {
    const plan = goal => buildTaskDraftPlan({ goal }).budget;
    assert.equal(plan('用 Blender 打开网页').toolPolicy, 'builtin_only');
    assert.throws(() => plan('@browser 只写一个站点名称'));
    const tools = plan('@browser https://oa.example.internal 处理本次任务').toolAllowlist;
    assert.ok(tools.includes('mcp.0.browser.start') && tools.includes('mcp.0.browser.download'));
    assert.ok(tools.every(name => name.startsWith('mcp.0.browser.')));
    assert.ok(plan('@blender 制作参数模型').toolAllowlist.every(name => name.startsWith('mcp.0.blender.')));
});

test('真实隔离会话连续填写、选择、按键、标签、接管、失败重检与受控下载', {
    timeout: 90000, skip: !fs.existsSync(executablePath) && '没有 Chromium'
}, async t => {
    const host = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))?.address;
    if (!host) return t.skip('无可用本机网卡');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-session-test-'));
    const server = http.createServer((req, res) => {
        if (req.url === '/fake') {
            res.writeHead(200, { 'Content-Disposition': 'attachment; filename="report.pdf"', 'Content-Type': 'application/pdf' });
            return res.end('错误内容');
        }
        if (req.url === '/file') {
            res.writeHead(200, { 'Content-Disposition': 'attachment; filename="test.txt"', 'Content-Type': 'text/plain' });
            return res.end('本地文件');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<input id="value"><select id="choice"><option>A</option><option>B</option></select>' +
            '<button id="submit" onclick="document.querySelector(\'p\').innerText = document.querySelector(\'input\').value + document.querySelector(\'select\').value">提交</button>' +
            '<p></p><a id="more" href="/second" target="_blank">打开</a><a id="save" href="/file">下载</a><a id="fake" href="/fake">内容不符</a>');
    });
    await new Promise(resolve => server.listen(0, host, resolve));
    const url = 'http://' + host + ':' + server.address().port;
    let ctx;
    const sessions = createBrowserSessions({ createContext: async options => {
        ctx = await createManagedBrowserContext({ ...options, headless: true });
        return ctx;
    } });
    t.after(async () => {
        sessions.closeAll();
        await ctx?.close().catch(() => {});
        server.closeAllConnections();
        server.close();
        await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    let sessionId;
    let allowed = true, reviewAccepted = true, onConfirm;
    let checks = 0;
    const run = (action, args = {}) => sessions.run({
        toolName: 'browser.' + action, grant: { ...grant, allowedOrigins: [url, base.url] },
        input: { browserId: 'test', url, activationId, sessionOwner: 'taskA', sessionId, ...args },
        check: async () => { checks++; }, profileRoot: root, choose: async () => ({ filePaths: [root] }), confirmAction: async details => {
            await onConfirm?.(details);
            return details.message.includes('上一次操作可能') ? reviewAccepted : allowed;
        }
    });
    const first = await run('start');
    sessionId = first.sessionId;
    await assert.rejects(run('tabs', { sessionOwner: 'taskB' }), /失效/);
    await assert.rejects(run('inspect', { url: base.url }), /失效/);
    const target = selector => ({ target: { selector } });
    await run('fill', { ...target('#value'), value: '连续' });
    await run('select', { ...target('#choice'), value: 'B' });
    const submit = { ...target('#submit'), key: 'Enter', expectedText: '连续B' };
    assert.equal((await run('press', submit)).evidence, 'new_visible_text');
    await assert.rejects(run('press', submit), { code: 'LOCAL_BROWSER_EXPECTATION_PRESENT' });
    await run('inspect');
    await run('wait', target('p'));
    await assert.rejects(run('click', { ...target('#submit'), expectedText: '远端已登记', timeoutMs: 5000 }),
        { code: 'LOCAL_BROWSER_RESULT_UNCERTAIN' });
    await assert.rejects(run('click', target('#submit')), /不要重复/);
    assert.match((await run('inspect')).text, /连续B/);
    allowed = false;
    await assert.rejects(run('click', target('#more')), /取消/);
    allowed = true;
    await assert.rejects(run('click', target('#missing')), /核对/);
    await assert.rejects(run('click', target('#more')), /不要重复/);
    reviewAccepted = false;
    await assert.rejects(run('inspect'), /取消/);
    assert.ok((await run('tabs')).needsInspection);
    await assert.rejects(run('click', target('#more')), /不要重复/);
    reviewAccepted = true;
    assert.match((await run('inspect')).recovery, /本人已核对/);
    await Promise.all([ctx.waitForEvent('page'), run('click', target('#more'))]);
    await ctx.pages()[1].waitForLoadState();
    const second = (await run('tabs')).tabs.find(tab => !tab.active);
    assert.ok(second);
    await run('switch_tab', second);
    await run('close_tab', second);
    const page = ctx.pages()[0];
    onConfirm = async () => page.reload();
    await assert.rejects(run('click', target('#submit')), { code: 'LOCAL_BROWSER_SESSION_INVALID' });
    onConfirm = null;
    await run('inspect');
    assert.equal(await page.locator('p').innerText(), '');
    await page.setContent('<form action="/initial"><button id="save">保存</button></form>');
    onConfirm = async () => page.locator('form').evaluate(el => { el.action = '/different'; });
    await assert.rejects(run('click', target('#save')), { code: 'LOCAL_BROWSER_TARGET_CHANGED' });
    onConfirm = null;
    await run('inspect');
    await page.setContent('<iframe srcdoc="<label>动态码<input></label>"></iframe>');
    await page.frames()[1].locator('input').waitFor();
    await assert.rejects(run('screenshot'), { code: 'LOCAL_BROWSER_TAKEOVER_REQUIRED' });
    await page.setContent('<input autocomplete="one-time-code">');
    await assert.rejects(run('inspect'), { code: 'LOCAL_BROWSER_TAKEOVER_REQUIRED' });
    await page.goto(url);
    await run('takeover');
    await run('inspect');
    await assert.rejects(run('download', target('#fake')), /重新核对/);
    assert.ok(!fs.readdirSync(root).some(file => file.endsWith('.pdf')));
    await run('inspect');
    const result = await run('download', target('#save'));
    assert.equal(fs.readFileSync(path.join(root, result.download.fileName), 'utf8'), '本地文件');
    assert.ok(!JSON.stringify(result).includes(root));
    assert.ok(checks > 10);
    sessions.requireInspection({ sessionId });
    await assert.rejects(run('click', target('#submit')), /不要重复/);
    assert.equal(sessions.list()[0].needsInspection, true);
    await run('inspect');
    await run('close');
    await assert.rejects(run('tabs'), /失效/);
    assert.deepEqual(fs.readdirSync(path.join(root, 'interactive-temporary')), []);
    assert.deepEqual(sessions.list(), []);
});
