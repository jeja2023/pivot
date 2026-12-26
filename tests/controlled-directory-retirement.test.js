'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { goalDirectory } = require('../server/services/agent-goal-sources');
const agentTriggers = require('../server/services/agent-triggers');

test('持续目标受控目录复用工具库已授权服务器报表目录，同时兼容环境变量回退', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-goal-roots-'));
    const reportDir = path.join(root, 'shared-reports');
    const subDir = path.join(reportDir, 'monthly');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const prevGoalRoots = process.env.AGENT_GOAL_FILE_ROOTS;
    const prevReportRoots = process.env.AGENT_REPORT_ROOTS;
    delete process.env.AGENT_GOAL_FILE_ROOTS;
    delete process.env.AGENT_REPORT_ROOTS;
    t.mock.method(agentTriggers, 'listAuthorizedReportRoots', async userId => (userId === 7 ? [reportDir] : []));
    try {
        const resolved = await goalDirectory('monthly', { id: 7 });
        assert.equal(resolved, fs.realpathSync(subDir));
        await assert.rejects(() => goalDirectory(outsideDir, { id: 7 }), /不在受控范围/);
        await assert.rejects(() => goalDirectory('monthly', { id: 99 }), /请先在工具库配置服务器报表目录/);
    } finally {
        if (prevGoalRoots === undefined) delete process.env.AGENT_GOAL_FILE_ROOTS; else process.env.AGENT_GOAL_FILE_ROOTS = prevGoalRoots;
        if (prevReportRoots === undefined) delete process.env.AGENT_REPORT_ROOTS; else process.env.AGENT_REPORT_ROOTS = prevReportRoots;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('工作流文件触发器更新时同样校验目录白名单，禁止通过更新接口绕过创建期校验', async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'services', 'agent-triggers.js'), 'utf8');
    const updateBlock = source.slice(source.indexOf('async function updateWorkflowTrigger'), source.indexOf('async function rotateWorkflowTriggerToken'));
    assert.match(updateBlock, /current\.trigger_type\s*===\s*'file'[\s\S]*assertDirectoryWithinReportRoots\(data\.config\.directory,\s*user\.id\)/);
});

test('桌面受控交付菜单与已下线文件已清理，本机报表目录能力保留', () => {
    const root = path.resolve(__dirname, '..');
    assert.equal(fs.existsSync(path.join(root, 'desktop', 'delivery')), false);
    assert.equal(fs.existsSync(path.join(root, 'desktop', 'ocr-watch-directory.js')), false);
    assert.equal(fs.existsSync(path.join(root, 'server', 'services', 'local-device-bridge.js')), false);
    assert.equal(fs.existsSync(path.join(root, 'desktop', 'device-identity.js')), true);
    assert.equal(fs.existsSync(path.join(root, 'desktop', 'session-client.js')), true);

    const desktopMenu = fs.readFileSync(path.join(root, 'client', 'chat', 'desktop-menu.js'), 'utf8');
    assert.doesNotMatch(desktopMenu, /configure-delivery|delivery-status|受控交付/);

    const localAuth = fs.readFileSync(path.join(root, 'client', 'chat', 'mcp-workbench-local-auth.js'), 'utf8');
    assert.match(localAuth, /local_report_dir/);
    assert.doesNotMatch(localAuth, /\/mcp\/local-device\/heartbeat/);
});
