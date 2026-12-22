'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createProject } = require('../scripts/test_support/workspace-project-scenario');
const { workspaceAction, buildWorkspaceProjectDashboard, gate } = require('../desktop/workspace-project-dashboard');
const { remoteStatus, updateRemote, targetFromUrl } = require('../desktop/workspace-remote');

async function setup(t) {
    const project = createProject(fn => t.after(fn));
    await project.start();
    const file = path.join(project.tree, 'api.js');
    fs.writeFileSync(file, 'exports.visible = true;\n');
    const grant = { path: project.root, projectId: 'a'.repeat(32), activationId: 'b'.repeat(32), requiredTest: 'node_test',
        gitProvider: 'github_cli', managedWorktrees: { stars: { owner: 'first', branch: 'codex/stars' } } };
    const task = { id: 'task', owner: 'first', status: 'completed', verificationStatus: 'verified', worktrees: [], tests: [], reviews: [] };
    const events = [];
    const deps = { grant, task, folder: path.dirname(project.root), current() {}, recheck: async () => task,
        audit: async (key, status) => events.push([key, status]), confirm: async () => true,
        remove: async () => { delete grant.managedWorktrees.stars; } };
    const call = (action, data = {}) => workspaceAction({ ...data, action, worktreeName: 'stars' }, deps);
    const info = await call('diff');
    const { primaryHead, primaryBranch, branch, sourceDigest, diffDigest, head } = info;
    const snapshot = { primaryHead, head, sourceDigest, diffDigest };
    task.worktrees.push({ name: 'stars', passed: true, ...snapshot, primaryBranch, branch });
    task.tests.push({ worktreeName: 'stars', passed: true, exitCode: 0, command: 'node_test', activationId: grant.activationId, sourceDigest });
    task.reviews.push({ worktreeName: 'stars', passed: true, verifier: 'workspace-review-v1', sourceDigest, diffDigest });
    return { ...project, file, info, deps, call, snapshot, task, grant, events };
}

test('目录仅展示原任务工作树，行级回复持久化、解决前拦截交付，切换激活和编辑使回执失效', async t => {
    const { task, grant, info, call, snapshot, file } = await setup(t);
    const overview = await buildWorkspaceProjectDashboard(grant, { tasks: [task] }, () => {});
    assert.equal(overview.worktrees[0].name, 'stars');
    assert.equal((await buildWorkspaceProjectDashboard(grant, { tasks: [{ owner: 'other' }] }, () => {})).worktrees.length, 0);
    assert.equal(info.patches[0].newFileName, 'b/api.js');
    assert.equal(gate(task, info, grant, []), '');
    assert.ok(gate(task, info, { ...grant, activationId: 'c'.repeat(32) }, []));
    assert.ok(gate(task, info, { ...grant, requiredTest: 'cargo_test' }, []));
    const saved = await call('comment', { ...snapshot, path: 'api.js', line: 1, side: 'new', text: '补测空值' });
    const threadId = saved.threads[0].id;
    const readiness = await call('readiness');
    assert.match(readiness.summary, /同版测试 通过[\s\S]*独立审查 通过[\s\S]*未解决讨论 1 条/);
    const before = grant.activationId;
    grant.activationId = 'c'.repeat(32);
    assert.match((await call('readiness')).summary, /同版测试 需复测/);
    grant.activationId = before;
    await assert.rejects(call('commit', { ...snapshot, message: '修改' }), /审查意见/);
    await call('comment', { ...snapshot, threadId, text: '已补测' });
    await call('resolveThread', { ...snapshot, threadId });
    const result = await call('diff');
    assert.equal(result.threads[0].entries.length, 3);
    assert.equal(result.blocked, '');
    fs.appendFileSync(file, '// 外部修改\n');
    assert.ok((await call('diff')).blocked);
    await assert.rejects(call('commit', { ...snapshot, message: '过期' }), /已变化/);
});

test('真实 Git 同版提交、确认合并、主目录人工提交和已合入工作树清理', { timeout: 120000 }, async t => {
    const { root, tree, git, call, snapshot, events } = await setup(t);
    const committed = await call('commit', { ...snapshot, message: '修复显示' });
    assert.ok(committed.completed);
    assert.notEqual(committed.head, snapshot.head);
    const signed = { ...snapshot, head: committed.head };
    await assert.rejects(call('cleanup', signed), /已经合入主分支且无未提交修改/);
    const merged = await call('merge', signed);
    assert.ok(merged.merged);
    assert.equal(git('rev-parse', 'HEAD'), snapshot.primaryHead);
    assert.match(fs.readFileSync(path.join(root, 'api.js'), 'utf8'), /true/);
    git('commit', '-qm', '人工合并');
    const latest = await call('diff');
    await call('cleanup', latest);
    assert.equal(fs.existsSync(tree), false);
    assert.ok(git('branch', '--list', 'codex/stars'));
    assert.deepEqual(events.map(e => e.join('.')), ['commit.confirmed','commit.completed','merge.confirmed','merge.completed','cleanup.confirmed','cleanup.completed']);
});

test('确认期间撤权或修改时不提交，缺少可信归属无法启动编辑器', async t => {
    const { file, deps, snapshot, call, git } = await setup(t);
    deps.confirm = async () => { fs.appendFileSync(file, '// 外部修改'); return true; };
    await assert.rejects(call('commit', { ...snapshot, message: '变更' }), /变化/);
    assert.equal(git('rev-parse', 'codex/stars'), snapshot.head);
    deps.recheck = async () => ({ owner: 'other' });
    await assert.rejects(call('editor', { editor: 'cursor', mode: 'tree' }), /变化/);
});

test('GitHub 和私有 GitLab 状态、审查和 CI 按分支及提交核对，更新关闭均不得冒用其他请求', async () => {
    const sha = 'a'.repeat(40);
    for (const gitlab of [true, false]) {
        const target = gitlab ? targetFromUrl('git@code.example:org/group/app.git', 'gitlab_cli')
            : targetFromUrl('https://github.com/org/app.git', 'github_cli');
        const row = gitlab ? { iid: 5, sha, state: 'opened', source_branch: 'fix', target_branch: 'main',
            source_project_id: 3, target_project_id: 3, head_pipeline: { sha, id: 7, status: 'success' } }
            : { number: 5, head: { sha, ref: 'fix', repo: { full_name: 'org/app' } }, state: 'open', base: { ref: 'main', sha: 'c'.repeat(40) } };
        const writes = [];
        let list = [];
        const mock = async (repo, method, url, data) => {
            assert.equal(repo, target);
            if (method !== 'GET') {
                writes.push([method, data]);
                if (url.endsWith('/merge')) return { merged: true, state: 'merged' };
                return data.state || data.state_event ? { ...row, state: 'closed' } : row;
            }
            if (url.includes('state=all')) return list;
            if (url.includes('/repository/branches/')) return { commit: { id: 'c'.repeat(40) } };
            if (url.endsWith('/approvals')) return { approved: true, approved_by: [{ user: { id: 1 } }] };
            if (url.endsWith('/discussions') || url.includes('/comments?')) return [];
            if (url.includes('/jobs?')) return [{ name: '单测', status: 'success' }];
            if (url.includes('/check-runs?')) return { total_count: 1, check_runs: [{ name: '单测', conclusion: 'success' }] };
            if (url.includes('/status?')) return { statuses: [] };
            if (url.includes('/reviews?')) return [{ user: { id: 1 }, state: 'APPROVED', commit_id: sha }];
            return row;
        };
        const input = { title: '修复', base: 'main', body: '说明', number: 5, previousTitle: '', previousBody: '' };
        assert.equal((await updateRemote(target, 'create', input, 'fix', sha, mock)).number, 5);
        list = [row];
        const status = await remoteStatus(target, 'fix', mock);
        assert.equal(status.reviewDecision, 'approved');
        assert.equal(status.checks.at(-1).result, 'success');
        await assert.rejects(updateRemote(target, 'create', input, 'fix', sha, mock));
        await assert.rejects(updateRemote(target, 'close', input, 'fix', 'b'.repeat(40), mock));
        await assert.rejects(updateRemote(target, 'update', { ...input, previousBody: '过期记录' }, 'fix', sha, mock), /已变化/);
        await updateRemote(target, 'update', input, 'fix', sha, mock);
        await assert.rejects(updateRemote(target, 'mergeRemote', input, 'fix', sha, mock), /基线一致/);
        const ready = { ...input, primaryHead: 'c'.repeat(40) };
        const failed = (repo, method, url, data) => url.includes('/jobs?') ? [{ name: '测试', status: 'failed' }]
            : url.includes('/status?') ? { statuses: [{ context: '测试', state: 'failure' }] } : mock(repo, method, url, data);
        await assert.rejects(updateRemote(target, 'mergeRemote', ready, 'fix', sha, failed), /检查完整/);
        await updateRemote(target, 'mergeRemote', ready, 'fix', sha, mock);
        assert.deepEqual(writes.at(-1), ['PUT', { sha }]);
        await updateRemote(target, 'close', input, 'fix', sha, mock);
        assert.equal(writes.length, 4);
    }
    assert.throws(() => targetFromUrl('https://code.example/org/app.git', 'github_cli'));
    assert.throws(() => targetFromUrl('https://github.com/org/app.git', 'none'));
});

test('总览从主分支同步冲突、查看三方、人工解决并重新要求验收', { timeout: 180000 }, async t => {
    const { git, write, call, snapshot } = await setup(t);
    await call('commit', { ...snapshot, message: '修复显示' });
    write('api.js', 'exports.visible = null;\n');
    git('commit', '-qm', '更新基线', '--', 'api.js');
    const outdated = await call('diff');
    assert.ok(outdated.needsSync && outdated.blocked);
    const result = await call('sync', outdated);
    assert.equal(result.requiresResolution, true);
    const pending = await call('diff');
    assert.deepEqual(pending.conflicts, ['api.js']);
    const conflict = await call('conflict', { path: 'api.js' });
    assert.match(conflict.ours, /true/);
    assert.match(conflict.theirs, /null/);
    await call('resolve', { ...pending, path: 'api.js', expectedDigest: conflict.digest, content: 'exports.visible = Boolean(1);\n' });
    const ready = await call('diff');
    assert.ok(ready.merging && !ready.conflicts.length);
    await call('commit', { ...ready, message: '解决同步冲突' });
    const updated = await call('diff');
    assert.ok(!updated.merging && updated.blocked);
    await assert.rejects(call('merge', updated), /验收|复测/);
});
