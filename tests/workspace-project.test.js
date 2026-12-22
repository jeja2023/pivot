'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createProject, exerciseProject } = require('../scripts/test_support/workspace-project-scenario');
const { normalizeWorkspaceTask } = require('../server/services/local-workspace-connector-tools');
const { verifyTaskOutcome } = require('../server/services/agent-verification');
const { reviewWorkspaceChanges } = require('../server/services/workspace-review');
const { workspaceDelivery, reviewedMerge } = require('../server/services/workspace-verification');

const project = (t, initial) => createProject(fn => t.after(fn), initial);

test('真实模型演练在文件缺失或指令不完整后返回反馈，未读完原文前不能落盘', async t => {
    const calls = [
        ['inspect', {}],
        ['git_worktree', { name: 'stars', branch: 'codex/stars', steps: [{ title: '接口', paths: ['api.js'] }, { title: '页面', paths: ['ui.js'] }] }],
        ['read', { worktreeName: 'stars', path: 'package.json' }],
        null,
        ['patch', { worktreeName: 'stars', changes: [{ op: 'create', path: 'ui.js', content: 'const enabled = true;' }] }]
    ];
    const stop = new Error('已核对失败反馈');
    await assert.rejects(exerciseProject(({ observations, feedback }) => {
        if (observations.length === 3) assert.match(feedback, /不存在/);
        if (observations.length === 4) assert.match(feedback, /未执行/);
        if (observations.length === 5) {
            assert.equal(observations.at(-1).output.executed, false);
            assert.deepEqual(observations.at(-1).output.missing, ['api.js', 'acceptance.spec.js']);
            throw stop;
        }
        const call = calls.shift();
        return call && { name: 'mcp.0.workspace.' + call[0], arguments: call[1] };
    }, { after: fn => t.after(fn) }), error => error === stop);
});

test('演练连续三次无效指令后停止，不消耗剩余轮次', async t => {
    let requests = 0;
    await assert.rejects(exerciseProject(() => ++requests === 1 ? { name: 'mcp.0.workspace.inspect', arguments: {} } : null,
        { after: fn => t.after(fn) }), /连续三次/);
    assert.equal(requests, 4);
});

test('跨文件增量索引覆盖千文件之后的路由、调用和迁移，删除、同大小改写及忽略规则及时生效', async t => {
    const { root, write, run } = project(t, {
        '.gitignore': 'ignored.js\n',
        'ignored.js': 'function privateIgnored() {}',
        '.env.js': 'function privateConfig() {}',
        'src/service.ts': 'export function addStar() { return db.query("INSERT INTO favorites VALUES ($1)", [1]); }\n',
        'src/router.ts': "import {addStar as save} from './service';\nrouter.post('/docs/:id/star', auth, async () => save());",
        'server.js': "const router = require('./src/router');\napp.use('/api', router);",
        'client.js': "function star(id) { return apiFetch(`${API_BASE}/docs/${id}/star`, { method: 'POST' }); }",
        'tests/service.test.js': "const api = require('../src/service'); api.addStar();",
        'migrations/01.sql': 'CREATE TABLE favorites (user_id BIGINT, doc_id INT, PRIMARY KEY (user_id, doc_id));\nALTER TABLE favorites ADD COLUMN saved_at TIMESTAMP;'
    });
    for (let i = 0; i < 1002; i++) write('aa/' + i + '.js', 'const v = 1;');
    const analyze = args => run('analyze', { worktreeName: undefined, ...args });
    const result = await analyze({ paths: ['migrations/01.sql'], depth: 4 });
    assert.ok(result.index.scannedFiles > 1000);
    assert.equal(result.calls.find(link => link.path === 'src/router.ts').targetLine, 1);
    assert.equal(result.endpoints.find(item => item.role === 'client').related[0].path, 'src/router.ts');
    assert.deepEqual(result.endpoints.find(item => item.role === 'server').middleware, ['auth']);
    assert.deepEqual(result.schema.find(item => item.columns).columns, ['user_id BIGINT', 'doc_id INT']);
    assert.ok(result.schema.some(item => item.change === 'ADD saved_at TIMESTAMP'));
    assert.ok(result.impact.some(item => item.path === 'client.js' && item.distance === 3));
    assert.deepEqual(result.tests, ['tests/service.test.js']);
    const cached = await analyze({ query: 'private' });
    assert.equal(cached.index.reusedFiles, result.index.scannedFiles);
    assert.deepEqual(cached.symbols, []);
    const file = path.join(root, 'src/service.ts');
    const stat = fs.statSync(file);
    write('src/service.ts', fs.readFileSync(file, 'utf8').replace('addStar', 'putStar'));
    fs.utimesSync(file, stat.atime, stat.mtime);
    fs.unlinkSync(path.join(root, 'client.js'));
    const changed = await analyze({ query: 'putStar' });
    assert.equal(changed.index.changedFiles, 1);
    assert.equal(changed.index.removedFiles, 1);
    assert.equal(changed.symbols[0].name, 'putStar');
    assert.equal(changed.endpoints[0].related.length, 0);
    assert.ok(changed.schema.some(item => item.table === 'favorites' && item.operation === 'create table'));
});

test('计划、冲突和工程路径拒绝越界或无效结构', () => {
    for (const args of [{ paths: ['../outside.js'] }, { paths: ['.pivot-worktrees/other/a.js'] }, { depth: 7 }, { limit: 0 }]) {
        assert.throws(() => normalizeWorkspaceTask('workspace.analyze', args));
    }
    assert.throws(() => normalizeWorkspaceTask('workspace.git_worktree', { branch: 'feature', steps: [{ title: '循环', dependsOn: [1], paths: ['a.js'] }] }));
    assert.throws(() => normalizeWorkspaceTask('workspace.git_resolve', { path: 'a.js', content: 'x' }));
    assert.throws(() => normalizeWorkspaceTask('workspace.git_resolve', { worktreeName: 'demo', path: 'a.js', expectedDigest: 'a'.repeat(64), content: '<<<<<<< HEAD\n' }));
});

test('隔离工作树绑定原任务，同树互斥，另一个工作树可以独立修改', async t => {
    const { start, run, tree } = project(t);
    const initial = await start([{ title: '接口', paths: ['api.js'] }, { title: '页面', paths: ['client.js'], dependsOn: [1] }]);
    assert.equal(initial.plan.next, 1);
    assert.equal(initial.plan.steps[1].status, 'blocked');
    assert.match(initial.projectMemory.content, /文档权限/);
    await assert.rejects(run('read', { workspaceOwner: 'other', path: 'api.js' }), { code: 'LOCAL_WORKSPACE_TASK_MISMATCH' });
    const revision = await run('inspect', { workspaceOwner: '', revisionOnly: true });
    assert.equal(revision.revision, initial.workspace.revision);
    assert.deepEqual(Object.keys(revision).sort(), ['action', 'revision', 'worktreeName']);
    await run('git_worktree', { workspaceOwner: 'other', name: 'other', branch: 'codex/other' });
    const change = { changes: [{ path: 'api.js', content: 'exports.visible = true;\n', expectedDigest: (await run('read', { path: 'api.js' })).digest }] };
    const changed = await run('patch', change, async () => {
        await assert.rejects(run('patch', change), { code: 'LOCAL_WORKSPACE_BUSY' });
        await run('patch', { ...change, workspaceOwner: 'other', worktreeName: 'other' });
        return true;
    });
    assert.equal(changed.plan.next, 2);
    assert.equal((await run('inspect')).plan.next, 2);
    assert.ok(!fs.existsSync(path.join(tree, 'client.js')));
});

test('同步实际冲突后核对三方，拒绝过期摘要和取消，解决并提交后保留相对主分支的完整差异', async t => {
    const { start, git, write, run, root } = project(t);
    await start();
    const file = 'api.js';
    const ours = 'exports.visible = true;\n', theirs = 'exports.visible = null;\n';
    await run('patch', { changes: [{ path: file, content: ours, expectedDigest: (await run('read', { path: file })).digest }] });
    const commit = () => run('git_commit', { message: '合并修改', paths: [file] });
    await commit();
    write(file, theirs);
    git('commit', '-qm', '主分支更新', '--', file);
    assert.ok((await run('git_diff')).project.needsSync);
    assert.deepEqual((await run('git_sync')).conflicts, [file]);
    const conflict = await run('git_conflicts', { path: file });
    assert.equal(conflict.ours, ours);
    assert.equal(conflict.theirs, theirs);
    assert.match(conflict.base, /false/);
    const resolution = { path: file, expectedDigest: conflict.digest, content: 'exports.visible = Boolean(1);\n' };
    await assert.rejects(run('git_resolve', { ...resolution, expectedDigest: '0'.repeat(64) }), { code: 'LOCAL_WORKSPACE_DELIVERY_STALE' });
    await assert.rejects(run('git_resolve', resolution, async () => false), { code: 'LOCAL_WORKSPACE_USER_CANCELLED' });
    assert.deepEqual((await run('git_resolve', resolution)).remaining, []);
    await commit();
    const diff = await run('git_diff');
    assert.equal(diff.workspace.dirty, false);
    assert.equal(diff.project.needsSync, false);
    assert.match(diff.diff, /Boolean/);
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), theirs);
});

const check = { command: 'playwright_test', args: ['acceptance.spec.js', 'stars.spec.js'], postgres: true };
const checkOptions = { skip: process.env.PIVOT_CAPABILITY_WORKER_ENABLED !== 'true' || !process.env.PIVOT_AGENT_WORKSPACE_WORKER_IMAGE, timeout: 300000 };

async function reviewed(observations, result) {
    const report = verifyTaskOutcome({ observations, answer: '实现者自评', goal: '为知识库增加文档收藏功能。' });
    await reviewWorkspaceChanges(report, { observations, run: { id: 'fixture' }, user: { id: 1 } }, {
        getModel: async () => ({ id: 1, context_window_tokens: 64000 }),
        callModelJson: async (model, messages) => {
            assert.doesNotMatch(JSON.stringify(messages), /实现者自评/);
            assert.match(JSON.parse(messages[1].content).diff, /favorites/);
            return result;
        }
    });
    return report;
}

test('知识库收藏跨层开发经 PostgreSQL、浏览器、独立审查与人工确认后才能合入', checkOptions, async t => {
    const changes = {
        'migrations/01.sql': 'CREATE TABLE IF NOT EXISTS favorites (user_id INT, doc_id INT, PRIMARY KEY(user_id, doc_id));\n',
        'api.js': [
            "const { execFileSync } = require('node:child_process');",
            "const db = sql => execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-Atc', sql], { encoding: 'utf8' }).trim();",
            'exports.star = (req, res) => {',
            "    if (req.headers['x-user'] !== '1') { res.writeHead(403); return res.end(); }",
            "    if (req.method === 'POST') db('INSERT INTO favorites VALUES (1, 7) ON CONFLICT DO NOTHING');",
            "    if (req.method === 'DELETE') db('DELETE FROM favorites WHERE user_id=1 AND doc_id=7');",
            "    res.end(db('SELECT count(*) FROM favorites WHERE user_id=1 AND doc_id=7'));",
            '};'
        ].join('\n'),
        'ui.js': [
            "const button = document.querySelector('button');",
            "async function refresh(method) { const result = await fetch('/docs/7/star', { method });",
            "button.textContent = await result.text() === '1' ? '取消收藏' : '收藏'; }",
            "button.onclick = () => refresh(button.textContent === '收藏' ? 'POST' : 'DELETE');",
            "refresh('GET');"
        ].join('\n'),
        'stars.spec.js': [
            "const { test, expect } = require('@playwright/test');",
            "const { star } = require('./api');",
            "test('未登录时拒绝查询收藏', async () => {",
            "    let status;",
            "    await star({ method: 'GET', headers: {} }, { writeHead: code => { status = code; }, end() {} });",
            "    expect(status).toBe(403);",
            "});"
        ].join('\n')
    };
    const steps = [{ title: '迁移', paths: ['migrations/01.sql'] }, { title: '接口与权限', paths: ['api.js'], dependsOn: [1] },
        { title: '收藏操作', paths: ['ui.js'], dependsOn: [2] }, { title: '自动化验证', paths: ['stars.spec.js'], dependsOn: [3], check }];
    const actions = [['inspect', { worktreeName: undefined }], ['git_worktree', { name: 'stars', branch: 'codex/stars', steps }],
        ['read', { path: 'acceptance.spec.js' }], ['read', { path: 'api.js' }], ...Object.keys(changes).map(file => ['patch', { file }]),
        ['analyze', {}], ['test', check], ['git_diff', {}]];
    const { fixtureProject } = await exerciseProject(({ observations, feedback }) => {
        assert.equal(feedback, '', observations.at(-1)?.output?.result?.output || feedback);
        const [action, input] = actions.shift();
        const args = { worktreeName: 'stars', ...input };
        if (action === 'patch') {
            const file = input.file;
            args.changes = [{ path: file, content: changes[file], ...(file === 'api.js' ? { expectedDigest: observations[3].output.digest } : { op: 'create' }) }];
        }
        return { name: 'mcp.0.workspace.' + action, arguments: args };
    }, { after: fn => t.after(fn), user: { id: 1 }, modelId: 1, review: {
        getModel: async () => ({ id: 1 }), callModelJson: async () => ({ passed: true, summary: '收藏操作及权限验证通过。', findings: [] })
    } });
    const { root, tree, run, observations } = fixtureProject;
    await run('git_commit', { message: '增加收藏功能', paths: Object.keys(changes) });
    await run('git_diff');
    const finding = { path: 'api.js', line: 4, trigger: '文档不可见时', impact: '可能误收藏', fix: '请复核权限' };
    const rejected = await reviewed(observations, { passed: false, summary: '需复核', findings: [finding] });
    assert.equal(rejected.outcomeStatus, 'needs_input');
    assert.match(rejected.workspaceChecks[0].gaps.join(), /api.js 第 4 行/);
    const request = { branch: 'codex/stars', worktreeName: undefined };
    assert.throws(() => reviewedMerge(rejected, request));
    const report = await reviewed(observations, { passed: true, summary: '已验证收藏与取消。', findings: [] });
    assert.equal(report.outcomeStatus, 'verified', JSON.stringify(report.rules));
    const notes = workspaceDelivery('结果', report, observations);
    assert.match(notes, /新增 migrations\/01.sql/);
    assert.match(notes, /修改 api.js/);
    const delivery = reviewedMerge(report, request);
    assert.throws(() => reviewedMerge(report, { ...request, deviceId: 'other-device' }));
    const stale = globalThis.structuredClone(report);
    stale.workspaceChecks[0].diff.digest = '0'.repeat(64);
    assert.throws(() => reviewedMerge(stale, request));
    const restored = globalThis.structuredClone(report);
    restored.workspaceChecks[0].diff.undoEpoch = 'restored';
    assert.throws(() => reviewedMerge(restored, request));
    for (const check of restored.workspaceChecks[0].checks) check.undoEpoch = 'restored';
    const later = reviewedMerge(restored, request);
    assert.equal(later.undoEpoch, 'restored');
    await assert.rejects(run('git_merge', { ...request, delivery: later }, async () => true), { code: 'LOCAL_WORKSPACE_DELIVERY_STALE' });
    restored.workspaceChecks[0].diff.undoEpoch = 'pending';
    for (const check of restored.workspaceChecks[0].checks) check.undoEpoch = 'pending';
    assert.throws(() => reviewedMerge(restored, request));
    const merge = confirm => run('git_merge', { ...request, delivery }, confirm);
    await assert.rejects(merge(async () => false), { code: 'LOCAL_WORKSPACE_USER_CANCELLED' });
    const touched = path.join(tree, 'ui.js');
    await assert.rejects(merge(async () => { fs.appendFileSync(touched, '\n'); return true; }), { code: 'LOCAL_WORKSPACE_DELIVERY_STALE' });
    assert.equal(fs.existsSync(path.join(root, 'ui.js')), false);
    fs.writeFileSync(touched, changes['ui.js']);
    assert.equal((await merge(async () => true)).merged, true);
    assert.equal(fs.readFileSync(path.join(root, 'ui.js'), 'utf8'), changes['ui.js']);
});
