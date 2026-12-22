'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { workspaceError } = require('../server/services/local-workspace-connector-tools');
const { readWorkspaceFile, applyWorkspaceEdits } = require('./workspace-edits');
const { excluded, workspaceSourceDigest } = require('./workspace-check');
const { changedWorkspacePaths, workspaceChanges, workspaceDiff } = require('./workspace-git-files');

const active = new Set();
const digest = text => createHash('sha256').update(text).digest('hex');
const stale = () => workspaceError('工作树或分支已变化，请重新同步、检查差异并提交验收。', 'LOCAL_WORKSPACE_DELIVERY_STALE', 409);

async function withWorkspaceLock(primary, name, action) {
    const key = path.resolve(primary, name || '.');
    const id = process.platform === 'win32' ? key.toLowerCase() : key;
    if (active.has(id)) throw workspaceError('此工作树正在执行另一项操作，请稍后核对进度。', 'LOCAL_WORKSPACE_BUSY', 409);
    active.add(id);
    try { return await action(); }
    finally { active.delete(id); }
}

function projectPlan(steps, files = []) {
    if (!steps?.length) return null;
    const touched = new Set(files);
    const progress = [];
    for (const step of steps) {
        const pending = step.paths.filter(file => !touched.has(file));
        const blocked = step.dependsOn.some(id => progress[id - 1].status !== 'changed');
        progress.push({ ...step, id: progress.length + 1, pending, status: blocked ? 'blocked' : pending.length ? 'ready' : 'changed' });
    }
    return { steps: progress, next: progress.find(step => step.status === 'ready')?.id || null,
        message: '按相对基线的实际文件变化计算进度，仍需运行检查并独立审查。' };
}

async function projectState(root, primary, record, git) {
    const primaryHead = (await git(primary, ['rev-parse', '--verify', 'HEAD'])).trim();
    const primaryBranch = (await git(primary, ['branch', '--show-current'])).trim();
    const baseline = root === primary ? primaryHead : (await git(root, ['merge-base', primaryHead, 'HEAD'])).trim();
    const changes = await workspaceChanges(root, git, baseline);
    const files = changes.map(change => change.path);
    return { primaryHead, primaryBranch, baseline, files, changes, needsSync: primaryHead !== baseline, plan: projectPlan(record?.steps, files) };
}

async function conflictDetails(root, task, git, resolvePath, ensureTextFile) {
    const listing = await git(root, ['ls-files', '--unmerged', '-z']);
    const entries = listing.split('\0').filter(Boolean).map(line => /^(\d+) ([a-f0-9]+) ([123])\t(.+)$/s.exec(line)).filter(Boolean);
    const paths = [...new Set(entries.map(item => item[4]))];
    const result = { action: task.action, worktreeName: task.worktreeName || null, conflicts: paths.slice(0, 200), truncated: paths.length > 200 };
    if (task.path === '.') return result;
    const stages = entries.filter(item => item[4] === task.path);
    if (!stages.length || excluded(task.path) || stages.some(item => !/^100(?:644|755)$/.test(item[1]))) {
        throw workspaceError('只能处理未合并的普通文本文件，请核对冲突清单。', 'LOCAL_WORKSPACE_CONFLICT_INVALID', 409);
    }
    const file = resolvePath(root, task.path);
    ensureTextFile(file);
    if (path.relative(file, path.join(root, task.path)) || fs.lstatSync(file).nlink !== 1) throw stale();
    const current = readWorkspaceFile(file, { ...task, maxBytes: 512 * 1024 });
    const versions = { base: null, ours: null, theirs: null };
    for (const [, , oid, stage] of stages) {
        if (Number(await git(root, ['cat-file', '-s', oid])) > 512 * 1024) throw workspaceError('冲突文件过大，请在本机人工处理。');
        const text = await git(root, ['cat-file', 'blob', oid]);
        if (/[\0\ufffd]/.test(text)) throw workspaceError('冲突文件不是支持的 UTF-8 文本，请在本机处理。');
        versions[['', 'base', 'ours', 'theirs'][stage]] = text;
    }
    return { ...result, path: task.path, ...versions, current: current.content, digest: current.digest, stagesDigest: digest(JSON.stringify(stages)) };
}

async function resolveConflict({ root, task, git, resolvePath, ensureTextFile, confirm, summary }) {
    const read = () => conflictDetails(root, task, git, resolvePath, ensureTextFile);
    const before = await read();
    if (before.digest !== task.expectedDigest || before.ours === null || before.theirs === null) throw stale();
    return applyWorkspaceEdits({ root, task: { ...task, changes: [{ op: 'write', path: task.path, expectedDigest: task.expectedDigest, content: task.content }] },
        resolvePath, ensureTextFile, confirm: async () => {
            await confirm({ kind: 'git_resolve', title: '确认解决文本冲突', message: '将替换冲突文件并暂存，仍需复测和审查。',
                workspace: path.basename(root), files: [task.path] });
            if ((await read()).stagesDigest !== before.stagesDigest) throw stale();
        },
        finalize: async changed => {
            // 暂存为最后一项写操作，失败时沿用批量编辑的文件回滚。
            const result = { action: task.action, worktreeName: task.worktreeName, changed, remaining: before.conflicts.filter(file => file !== task.path) };
            await git(root, ['--literal-pathspecs', 'add', '--', task.path]);
            return result;
        }
    }).then(async result => ({ ...result, workspace: await summary(root), sourceDigest: await workspaceSourceDigest(root, git).catch(() => null) }));
}

async function commitWorkspace(root, task, git, confirm, summary) {
    const mergeHead = async () => (await git(root, ['rev-parse', '--verify', 'MERGE_HEAD']).catch(() => '')).trim();
    const merging = await mergeHead();
    const head = (await summary(root)).head;
    const before = await workspaceSourceDigest(root, git);
    const check = async () => {
        if (await mergeHead() !== merging || (await summary(root)).head !== head) throw stale();
        const changes = await changedWorkspacePaths(root, git);
        // 冲突解决可能完整保留本方内容，此时路径不再出现在工作区差异中，仍需提交合并关系。
        const incoming = merging ? (await git(root, ['diff', '--no-ext-diff', '--name-only', '--no-renames', '-z', head, merging])).split('\0') : [];
        const staged = merging ? (await git(root, ['diff', '--cached', '--no-ext-diff', '--name-only', '--no-renames', '-z'])).split('\0').filter(Boolean) : [];
        if (task.paths.some(file => excluded(file) || !changes.includes(file) && !incoming.includes(file))
            || merging && [...changes, ...staged].some(file => !task.paths.includes(file))) {
            throw workspaceError('请只列出实际修改的文件，完成同步合并时必须明确包含全部修改。', 'LOCAL_WORKSPACE_COMMIT_PATHS_INVALID', 409);
        }
        if (merging && (await git(root, ['ls-files', '-u'])).trim()) throw workspaceError('请先解决所有合并冲突。', 'LOCAL_WORKSPACE_CONFLICT_PENDING', 409);
    };
    await check();
    await confirm({ kind: 'git_commit', title: '确认提交 Git 变更', message: '将提交以下文件，' + task.message, workspace: path.basename(root), files: task.paths });
    await check();
    if (before !== await workspaceSourceDigest(root, git)) throw stale();
    await git(root, ['--literal-pathspecs', 'add', '--', ...task.paths]);
    const authorName = (await git(root, ['config', '--local', '--get', 'user.name']).catch(() => '')).trim();
    const authorEmail = (await git(root, ['config', '--local', '--get', 'user.email']).catch(() => '')).trim();
    const authorArgs = [
        ...(authorName ? [] : ['-c', 'user.name=Pivot Workspace']),
        ...(authorEmail ? [] : ['-c', 'user.email=workspace@pivot.local'])
    ];
    const args = merging ? [] : ['--only', '--', ...task.paths];
    const commit = await git(root, [...authorArgs, '--literal-pathspecs', 'commit', '--no-verify', '--no-gpg-sign', '-m', task.message, ...args]);
    return { action: task.action, paths: task.paths, commit, workspace: await summary(root), worktreeName: task.worktreeName || null,
        sourceDigest: await workspaceSourceDigest(root, git) };
}

async function mergeReviewed({ root, source, task, delivery, git, summary, extensions, confirm, epoch }) {
    const { head, primaryHead, primaryBranch, worktreeName, sourceDigest, diffDigest } = delivery;
    const validate = async () => {
        const current = await summary(root), tree = await summary(source);
        const currentEpoch = epoch();
        if (currentEpoch === 'pending' || currentEpoch !== (delivery.undoEpoch || '') || !primaryBranch || current.branch !== primaryBranch || current.head !== primaryHead || current.dirty || tree.dirty
            || tree.branch !== task.branch || tree.head !== head || (await git(source, ['merge-base', primaryHead, head])).trim() !== primaryHead
            || sourceDigest !== await workspaceSourceDigest(source, git)
            || digest(await workspaceDiff(source, { worktreeName, baseline: primaryHead }, git, extensions)) !== diffDigest) throw stale();
    };
    await validate();
    await confirm({ kind: 'git_merge', title: '确认合并已审查的提交', workspace: path.basename(root),
        message: '将 ' + task.branch + ' 的 ' + head + ' 合入 ' + primaryBranch + '，暂不创建合并提交。' });
    await validate();
    const output = await git(root, ['merge', '--no-commit', '--no-ff', head]);
    return { action: task.action, merged: true, head, output, workspace: await summary(root) };
}

module.exports = { withWorkspaceLock, projectPlan, projectState, conflictDetails, resolveConflict, commitWorkspace, mergeReviewed };
