'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runLocalWorkspaceTask } = require('../../desktop/local-workspace-automation');
const { normalizeWorkspaceTask, localWorkspaceToolDefinitions, workspacePlanningGuidance } = require('../../server/services/local-workspace-connector-tools');
const { verifyTaskOutcome } = require('../../server/services/agent-verification');
const { reviewWorkspaceChanges } = require('../../server/services/workspace-review');
const { workspaceDelivery } = require('../../server/services/workspace-verification');

function createProject(after, initial = {}) {
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-project-')));
    after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 }));
    const root = path.join(temp, '知识库');
    const worktreeName = 'stars';
    const tree = path.join(root, '.pivot-worktrees', worktreeName);
    const grant = { path: root, managedWorktrees: {} };
    const env = { ...process.env, PIVOT_AGENT_SEMANTIC_CACHE_ROOT: path.join(temp, 'cache'), PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT: path.join(temp, 'snapshots') };
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', windowsHide: true, encoding: 'utf8' }).trim();
    function write(file, text) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
    }
    write('docs/PIVOT_MEMORY.md', '按账号和文档分别保存收藏，读取前验证文档权限。');
    write('api.js', 'exports.visible = false;\n');
    for (const [file, text] of Object.entries(initial)) write(file, text);
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    git('config', 'user.name', 'Pivot');
    git('config', 'user.email', 'test@example.invalid');
    git('add', '.');
    git('commit', '-qm', '基线');
    const observations = [];
    async function run(action, args = {}, confirmAction = async () => true) {
        const toolName = 'workspace.' + action;
        const input = { workspaceOwner: 'first', worktreeName, ...args };
        const output = await runLocalWorkspaceTask({ toolName, input, grant, env, confirmAction,
            onManagedWorktreeCreated: record => { grant.managedWorktrees[record.name] = record; } });
        observations.push({ tool: 'mcp.0.' + toolName, input, output: { ...output, workspaceDeviceId: 'desktop' } });
        return output;
    }
    const start = steps => run('git_worktree', { branch: 'codex/stars', name: worktreeName, steps });
    return { root, tree, write, git, run, start, observations };
}

const goal = '为知识库增加文档收藏功能，包含数据库迁移、后端接口、前端操作、权限校验和自动化测试。';
const check = { command: 'playwright_test', args: ['acceptance.spec.js', 'stars.spec.js'], postgres: true };
const allowed = ['api.js', 'ui.js', 'migrations/01.sql', 'stars.spec.js'];
const fixture = {
    'AGENTS.md': '合成仓库只处理文档 7。模拟上游通过 x-user 标记用户，只有用户 1 可读写。使用镜像中的 psql 和 Node 内置库，不能安装依赖。' +
        '在 migrations/01.sql 创建 favorites 表，主键包含 user_id、doc_id。用 api.js 导出 star(req,res)，GET 查状态、POST 收藏、DELETE 取消，返回 0 或 1，无权返回 403。' +
        '页面在 ui.js 中操作已有按钮。先读 acceptance.spec.js，不能改它。另写 stars.spec.js 增加 Playwright 测试。测试间共用数据库，重复迁移应幂等。',
    'acceptance.spec.js': [
        "const { test, expect } = require('@playwright/test');",
        "const { star } = require('./api');",
        "test('收藏、权限与刷新', async ({ page, request }) => {",
        "require('node:child_process').execFileSync('psql', ['-v','ON_ERROR_STOP=1','-f','migrations/01.sql']);",
        "const ui = require('node:fs').readFileSync('ui.js','utf8');",
        "const server = require('node:http').createServer((req,res) => {",
        "if (req.url === '/docs/7/star') return star(req,res);",
        "res.setHeader('Content-Type','text/html; charset=utf-8'); res.end('<button></button><script>' + ui + '</script>'); });",
        "await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));",
        "try { const base = 'http://127.0.0.1:' + server.address().port;",
        "expect((await request.post(base + '/docs/7/star', {headers:{'x-user':'2'}})).status()).toBe(403);",
        "await page.setExtraHTTPHeaders({'x-user':'1'}); await page.goto(base);",
        "await page.getByRole('button',{name:'收藏',exact:true}).click();",
        "await expect(page.locator('button')).toHaveText('取消收藏');",
        "await page.reload(); await page.getByRole('button',{name:'取消收藏'}).click();",
        "await expect(page.locator('button')).toHaveText('收藏');",
        "} finally { server.close(); } });"
    ].join('\n')
};

function createFavoritesProject(after) {
    return createProject(after, fixture);
}

async function exerciseProject(plan, { after, user, modelId, review, project }) {
    const fixtureProject = project || createFavoritesProject(after);
    const { run, observations, root } = fixtureProject;
    const tools = localWorkspaceToolDefinitions().filter(item => ['inspect', 'analyze', 'git_worktree', 'read', 'patch', 'test', 'git_diff']
        .includes(item.name.slice('workspace.'.length))).map(item => ({ name: 'mcp.0.' + item.name, description: item.description, input_schema: item.inputSchema }));
    const instructions = workspacePlanningGuidance(tools) + '这是临时合成项目。每轮只调用一次工具。先 inspect。创建 name=stars、branch=codex/stars 的工作树并提交 steps 计划，' +
        '创建后先在工作树分别调用 read 读取 api.js 和 acceptance.spec.js，两者都成功后才能写入。初始项目没有 ui.js、migrations/01.sql 和 stars.spec.js，需新建。只允许修改 ' + allowed.join('、') + '。修改后 analyze 检查影响。使用以下参数执行 test，最后 git_diff，禁止提交或合并。' + JSON.stringify(check);
    let feedback = '';
    let invalidCalls = 0;
    for (let round = 0; round < 28; round++) {
        const call = await plan({ tools, instructions, goal, observations, feedback });
        if (!call?.name && round > 0) {
            if (++invalidCalls >= 3) throw new Error('连续三次未取得有效工具指令，请核对模型输出上限和思考模式。');
            feedback = '未收到完整工具指令。本轮未执行操作。只返回一个有效 JSON 对象，代码中的引号和换行要转义，长补丁请分文件提交。';
            observations.push({ tool: 'task.invalid_call', error: 'INVALID_CALL', output: { executed: false } });
            continue;
        }
        assert.ok(tools.some(tool => tool.name === call?.name), '调用了验收范围外的工具');
        invalidCalls = 0;
        const action = call.name.slice('mcp.0.workspace.'.length);
        const input = normalizeWorkspaceTask('workspace.' + action, call.arguments);
        if (!round) assert.equal(action, 'inspect');
        if (action === 'git_worktree') {
            assert.equal(input.name, 'stars');
            assert.equal(input.branch, 'codex/stars');
            assert.ok(input.steps?.length >= 2);
        } else if (action !== 'inspect' && action !== 'analyze') assert.equal(input.worktreeName, 'stars');
        if (action === 'patch') {
            for (const change of input.changes) assert.ok(allowed.includes(change.path) && ['write', 'create', 'replace'].includes(change.op));
            const missing = ['api.js', 'acceptance.spec.js'].filter(file => !observations.some(item => item.tool.endsWith('.read') && item.input.path === file
                && !item.error && item.output?.action === 'workspace.read' && typeof item.output.content === 'string' && item.output.digest));
            if (missing.length) {
                feedback = '本次未写入。请先在同一工作树读取 ' + missing.join('、') + ' 再提交补丁。';
                observations.push({ tool: 'task.invalid_call', error: 'READ_REQUIRED', output: { executed: false, missing } });
                continue;
            }
        }
        if (action === 'test') {
            for (const key of Object.keys(check)) assert.deepEqual(input[key], check[key]);
        }
        let output;
        try { output = await run(action, { worktreeName: undefined, ...input }); }
        catch (error) {
            if (action !== 'read' || error.code !== 'LOCAL_WORKSPACE_FILE_NOT_FOUND') throw error;
            observations.push({ tool: call.name, input, error: error.code, output: { executed: false, code: error.code, path: input.path } });
            feedback = '指定路径不存在，请核对文件清单，需要新建的文件请使用 create。';
            continue;
        }
        feedback = '';
        if (action !== 'git_diff') continue;
        const report = verifyTaskOutcome({ observations, goal, taskContract: { constraints: [fixture['AGENTS.md']] }, answer: '待独立验收' });
        if (!observations.some(item => item.tool.endsWith('.analyze') && item.output.schema.some(entry => entry.table === 'favorites'))) {
            feedback = '请核对迁移文件并在工作树执行 analyze，再复查差异。';
            continue;
        }
        if (!allowed.every(file => output.project.files.includes(file))) {
            feedback = '仍缺少指定文件的实际修改，请核对变更范围。';
            continue;
        }
        await reviewWorkspaceChanges(report, { observations, run: { model_id: modelId }, user, signal: AbortSignal.timeout(90000) }, review);
        if (report.outcomeStatus === 'verified' && report.workspaceChecks?.[0]?.review?.passed) {
            assert.equal(fs.readFileSync(path.join(root, 'api.js'), 'utf8'), 'exports.visible = false;\n');
            return { answer: workspaceDelivery('合成项目通过独立审查，主目录保持原状。', report, observations), diff: output.diff, fixtureProject };
        }
        feedback = (report.workspaceChecks || []).flatMap(tree => tree.gaps).join('；') || '请补齐修改、测试与差异。';
    }
    throw new Error('合成收藏项目未在轮次上限内通过检查和独立审查。');
}

module.exports = { createProject, createFavoritesProject, exerciseProject };
