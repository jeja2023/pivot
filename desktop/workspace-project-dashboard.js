'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { resolveWorkspace, resolveManagedWorktree, runGit, runLocalWorkspaceTask, workspaceSummary } = require('./local-workspace-automation');
const { withWorkspaceLock } = require('./workspace-project-state');
const { excluded } = require('./workspace-check');
const { notesStore } = require('./workspace-review-notes');
const { remoteStatus, targetFromUrl, updateRemote } = require('./workspace-remote');
const { normalizeWorkspaceTask } = require('../server/services/local-workspace-connector-tools');

const stale = () => new Error('设备、任务、授权或工作树已变化，请刷新项目后重新核对。');
const labels = { commit: '提交修改', sync: '同步主分支', abort: '中止同步', resolve: '解决冲突', cleanup: '移除已合入的工作树',
    mergeRemote: '在远程平台合并请求', push: '推送分支', create: '创建合并请求', update: '更新合并请求', close: '关闭合并请求', merge: '合入主工作区（暂不提交）' };
const digest = value => createHash('sha256').update(value).digest('hex');

async function checkedRoot(grant, name, owner) {
    const record = grant.managedWorktrees?.[name];
    if (!owner || !record?.branch || record.owner !== owner) throw stale();
    const primary = resolveWorkspace(grant);
    const root = resolveManagedWorktree(primary, grant, name);
    const common = (await runGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (path.relative(common, path.join(primary, '.git')) || (await runGit(root, ['branch', '--show-current'])).trim() !== record.branch) throw stale();
    return { primary, root, record };
}

async function buildWorkspaceProjectDashboard(grant, data, current) {
    const owners = new Set(data.tasks.map(task => task.owner));
    const worktrees = [];
    for (const [name, record] of Object.entries(grant.managedWorktrees || {})) {
        if (!record?.owner || !owners.has(record.owner)) continue;
        current();
        const tree = { name, branch: record.branch, owner: record.owner };
        try {
            const { root } = await checkedRoot(grant, name, record.owner);
            const { head, dirty } = await workspaceSummary(root);
            Object.assign(tree, { head, dirty });
        } catch (_) { tree.unavailable = true; }
        worktrees.push(tree);
    }
    current();
    return { ...data, worktrees };
}

function currentEvidence(task, snapshot, grant) {
    const { name, sourceDigest, diffDigest } = snapshot;
    const tree = task.worktrees.find(item => item.name === name);
    const tests = task.tests.filter(item => item.worktreeName === name);
    const review = task.reviews.find(item => item.worktreeName === name);
    const current = tree && sourceDigest && snapshot.undoEpoch !== 'pending' &&
        (tree.undoEpoch || '') === (snapshot.undoEpoch || '') && tree.sourceDigest === sourceDigest && tree.diffDigest === diffDigest;
    const tested = current && tests.length && tests.every(item => item.passed && item.exitCode === 0 && item.sourceDigest === sourceDigest &&
        item.activationId === grant.activationId && (!grant.image || grant.image === item.image)) &&
        (!grant.requiredTest || tests.some(item => item.command === grant.requiredTest));
    const reviewed = current && review?.verifier === 'workspace-review-v1' && review.diffDigest === diffDigest && review.sourceDigest === sourceDigest;
    return { tree, tested, review: reviewed ? review : null };
}

function gate(task, snapshot, grant, threads, events = []) {
    const { sourceDigest, diffDigest, primaryHead, branch } = snapshot;
    const { tree, tested, review } = currentEvidence(task, snapshot, grant);
    if (snapshot.undoEpoch === 'pending' || (tree?.undoEpoch || '') !== (snapshot.undoEpoch || '')) return '工作树已撤销或操作中断，请核对后重新复测和审查';
    if (!sourceDigest || !snapshot.changes.length || snapshot.conflicts.length || snapshot.merging) return '需有稳定且无冲突的变更';
    if (threads.some(thread => !thread.resolved)) return '请先处理尚未解决的审查意见';
    if (task.status !== 'completed' || task.verificationStatus !== 'verified' || !tree?.passed
        || tree.sourceDigest !== sourceDigest || tree.diffDigest !== diffDigest || tree.primaryHead !== primaryHead
        || tree.primaryBranch !== snapshot.primaryBranch || tree.branch !== branch) return '请对当前版本重新执行任务验收';
    if (tree.head !== snapshot.head && !events.some(e => e.action === 'commit' && e.state === 'completed'
        && e.head === tree.head && e.committed === snapshot.head && e.sourceDigest === sourceDigest && e.diffDigest === diffDigest)) {
        return '提交已变化，请重新测试和审查';
    }
    if (!tested) return '请在当前授权和镜像下完成全部必测命令';
    if (!review?.passed) return '需取得同版独立审查回执';
    return '';
}

async function snapshotFor(grant, task, name) {
    const { root, record } = await checkedRoot(grant, name, task.owner);
    const response = await runLocalWorkspaceTask({ grant, toolName: 'workspace.git_diff', input: { worktreeName: name, workspaceOwner: task.owner } });
    const { sourceDigest, diff, project, workspace } = response;
    const conflicts = (await runGit(root, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    const merging = (await runGit(root, ['rev-parse', '--verify', 'MERGE_HEAD']).catch(() => '')).trim();
    const renamed = (await runGit(root, ['diff', '--no-ext-diff', '--no-textconv', '-M', '--diff-filter=R', '--name-status', '-z', project.baseline, '--'])).split('\0');
    const renames = [];
    for (let i = 0; i + 2 < renamed.length; i += 3) renames.push({ from: renamed[i + 1], to: renamed[i + 2] });
    const changes = project.changes.map(({ path: file, status }) => ({ path: file, status }));
    const pending = (await require('./workspace-git-files').changedWorkspacePaths(root, runGit));
    if ([...pending, ...conflicts].some(excluded)) throw stale();
    return { name, undoEpoch: response.undoEpoch, head: workspace.head, branch: record.branch, dirty: workspace.dirty, primaryHead: project.primaryHead,
        primaryBranch: project.primaryBranch, needsSync: project.needsSync, changes, renames, pending, conflicts,
        merging, diff, sourceDigest, diffDigest: digest(diff), warning: response.warning };
}

async function workspaceAction(input, { grant, task, current, recheck, audit, confirm, folder, remove, editor, remote = {} }) {
    const { action, worktreeName: name } = input;
    const { primary, root, record } = await checkedRoot(grant, name, task.owner);
    const notes = notesStore(folder, grant, name, task.owner);
    const ensure = async () => {
        current();
        const latest = await recheck();
        if (latest.owner !== task.owner || latest.id !== task.id) throw stale();
        await checkedRoot(grant, name, task.owner);
        current();
        return latest;
    };
    const execute = (tool, fields = {}, options = {}) => runLocalWorkspaceTask({ grant, toolName: 'workspace.' + tool,
        input: { worktreeName: name, workspaceOwner: task.owner, ...fields }, assertAuthorization: current, ...options });
    if (Object.hasOwn(labels, action) && !['completed', 'partial', 'needs_input', 'failed', 'cancelled', 'error'].includes(task.status)) {
        throw new Error('请先暂停正在执行的任务，再操作工作树。');
    }
    if (['round','undo','copy','reconcile','finishUndo','cancelUndo'].includes(action)) {
        return withWorkspaceLock(primary, name, async () => {
            const history = require('./workspace-turn-history').history({ primary, root, grant, name, owner: task.owner });
            const base = async () => {
                const { head, branch } = await workspaceSummary(root);
                const { baseline, primaryHead } = await require('./workspace-project-state').projectState(root, primary, record, runGit);
                if ((await runGit(root, ['ls-files', '-u'])).trim() || (await runGit(root, ['diff','--cached','--name-only'])).trim()
                    || (await runGit(root, ['rev-parse','--verify','MERGE_HEAD']).catch(() => '')).trim()) throw stale();
                return { head, branch, baseline, primaryHead };
            };
            const result = await history.action(input, { task: await ensure(), ensure, confirm, audit, current, base, saved: notes.read() });
            if (result.undone || result.restored) {
                notes.event(result.restored ? 'cancelUndo' : 'undo', 'completed', await workspaceSummary(root));
                require('./workspace-semantic-index').clearWorkspaceSemanticIndexCache(root);
            }
            current();
            return result;
        });
    }
    if (action === 'editor') {
        if (!['cursor', 'vscode'].includes(input.editor) || !['tree', 'share', 'diff'].includes(input.mode)) throw stale();
        await ensure();
        return editor(input.editor, input.mode, name, ensure);
    }
    if (action === 'conflict') {
        const info = await execute('git_conflicts', { path: input.path });
        await ensure();
        return info;
    }
    const snapshot = await snapshotFor(grant, task, name);
    const saved = notes.read();
    const blocked = gate(task, snapshot, grant, saved.threads, saved.events);
    await ensure();
    if (action === 'readiness') {
        const { tested, review } = currentEvidence(task, snapshot, grant);
        return { summary: [
            '本机核对时间 ' + new Date().toLocaleString('zh-CN'),
            name + ' · ' + snapshot.branch + (snapshot.dirty ? ' · 未提交' : ' · 工作树干净') + (snapshot.needsSync ? ' · 需要同步' : ''),
            '同版测试 ' + (tested ? '通过' : '需复测'),
            '独立审查 ' + (review ? review.passed ? '通过' : '未通过' : '未知或已过期'),
            '未解决讨论 ' + saved.threads.filter(thread => !thread.resolved).length + ' 条',
            ['confirmed', 'uncertain'].includes(saved.events.at(-1)?.state) ? '上次交付结果待核对，请勿重复操作。'
                : blocked || '本机检查已满足，仍需人工确认交付。'
        ].join('\n') };
    }
    if (action === 'diff') {
        let patches = [];
        try { patches = require('diff').parsePatch(snapshot.diff); }
        catch (_) { snapshot.warning = '部分差异无法按行解析，请核对原始差异。'; }
        return { ...snapshot, ...saved, patches, blocked };
    }
    if (!input.diffDigest || input.diffDigest !== snapshot.diffDigest || input.head !== snapshot.head
        || input.sourceDigest !== snapshot.sourceDigest || input.primaryHead !== snapshot.primaryHead) throw stale();
    if (['comment', 'resolveThread', 'reopen'].includes(action)) {
        return withWorkspaceLock(primary, name, () => notes.change(input, snapshot));
    }
    const lastEvent = saved.events.at(-1);
    if (action === 'acknowledge') {
        if (!lastEvent || !['uncertain', 'confirmed'].includes(lastEvent.state) || input.eventAt !== lastEvent.at) throw stale();
        if (!await confirm('已在本机和远程核对上次操作的实际结果？', labels[lastEvent.action] + ' · ' + lastEvent.head)) return { canceled: true };
        await ensure();
        return withWorkspaceLock(primary, name, () => {
            if (notes.read().events.at(-1)?.at !== lastEvent.at) throw stale();
            notes.event(lastEvent.action, 'checked', snapshot);
            return { completed: true };
        });
    }
    if (['confirmed', 'uncertain'].includes(lastEvent?.state) && action !== 'remote') {
        throw new Error('上次交付结果尚未确认，请先核对记录。');
    }
    if (!Object.hasOwn(labels, action) && action !== 'remote') throw stale();
    const external = ['push', 'create', 'update', 'close', 'remote', 'mergeRemote'].includes(action);
    const destination = async () => targetFromUrl((await runGit(root, ['remote', 'get-url', 'origin'])).trim(), grant.gitProvider);
    const target = external ? await destination() : null;
    const branch = record.branch;
    const strict = ['push', 'create', 'update', 'merge', 'mergeRemote'].includes(action);
    const { head, primaryHead, sourceDigest, diffDigest } = snapshot;
    const validate = async () => {
        const latest = await ensure();
        const now = await snapshotFor(grant, latest, name);
        if (latest.status !== task.status || now.head !== head || now.primaryHead !== primaryHead || now.diffDigest !== diffDigest || now.sourceDigest !== sourceDigest
            || now.merging !== snapshot.merging || now.primaryBranch !== snapshot.primaryBranch
            || target && target.url !== (await destination()).url) throw stale();
        if (strict || action === 'commit' && !now.merging) {
            const history = notes.read();
            const gap = gate(latest, now, grant, history.threads, history.events);
            if (gap) throw new Error(gap);
        }
        if (action === 'cleanup' && (await runGit(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']))) {
            throw new Error('工作树还有被忽略的文件，请先在本机检查并保存。');
        }
        if (strict && (now.dirty || now.needsSync || branch === now.primaryBranch)) throw new Error('请先提交工作树并同步主分支，再核对测试和审查。');
        current();
    };
    const remoteInfo = target ? target.host + '/' + target.repo + '\n' + branch + ' · ' + head : '';
    if (action === 'remote') {
        if (!await confirm('查询合并请求、审查意见与持续集成状态？', remoteInfo)) return { canceled: true };
        await validate();
        const result = await (remote.status || remoteStatus)(target, branch);
        await validate();
        return result;
    }
    let started = false;
    const authorize = async details => {
        if (!await confirm(details.title || labels[action], [grant.label, name, branch, head, remoteInfo, details.message,
            ...(details.files || [])].filter(Boolean).join('\n'))) return false;
        await validate();
        await audit(action, 'confirmed');
        await validate();
        notes.event(action, 'confirmed', snapshot);
        started = true;
        return true;
    };
    const perform = async () => {
        const options = { confirmAction: authorize };
        if (action === 'commit') {
            if (!input.message?.trim() || input.message.length > 240 || snapshot.conflicts.length) throw new Error('请解决冲突并填写提交说明。');
            return execute('git_commit', { message: input.message, paths: snapshot.pending }, options);
        }
        if (action === 'sync') return execute('git_sync', {}, options);
        if (action === 'resolve') return execute('git_resolve', { path: input.path, content: input.content, expectedDigest: input.expectedDigest }, options);
        if (action === 'abort' && snapshot.merging) return execute('git_abort_merge', {}, options);
        if (action === 'merge') return execute('git_merge', { worktreeName: undefined, branch, delivery: {
            worktreeName: name, projectId: grant.projectId, activationId: grant.activationId, head, primaryHead,
            primaryBranch: snapshot.primaryBranch, sourceDigest, diffDigest, undoEpoch: snapshot.undoEpoch
        } }, options);
        if (action === 'cleanup') {
            if (snapshot.dirty || snapshot.merging || (await runGit(primary, ['merge-base', primaryHead, head])).trim() !== head) {
                throw new Error('仅可清理已经合入主分支且无未提交修改的工作树。');
            }
            return execute('git_worktree_remove', { name, worktreeName: undefined }, { ...options, onManagedWorktreeRemoved: remove });
        }
        if (!external) throw stale();
        return withWorkspaceLock(primary, name, async () => {
            const pr = ['create', 'update'].includes(action) ? normalizeWorkspaceTask('workspace.git_pr',
                { title: input.title, body: input.body, base: input.base }, grant) : {};
            if (pr.base && pr.base !== snapshot.primaryBranch) throw new Error('请使用已核对的主工作区分支作为目标。');
            if (['close', 'update', 'mergeRemote'].includes(action) && !Number.isSafeInteger(input.number)) throw stale();
            if (!await authorize({ message: [labels[action], input.number ? '#' + input.number : '', pr.base || snapshot.primaryBranch, pr.title, pr.body].filter(Boolean).join('\n') })) return { canceled: true };
            if (action === 'push') {
                await runGit(root, ['push', '--no-verify', '--', target.url, head + ':refs/heads/' + branch], { timeoutMs: 120000 });
                return { pushed: true };
            }
            if (['create', 'update'].includes(action)) {
                const tip = await runGit(root, ['ls-remote', '--heads', target.url, 'refs/heads/' + branch]);
                if (tip.split(/\s/)[0] !== head) throw new Error('远程分支尚未指向已审查的提交，请先推送。');
            }
            return (remote.update || updateRemote)(target, action, { ...pr, number: input.number, base: snapshot.primaryBranch,
                previousTitle: input.previousTitle, previousBody: input.previousBody, primaryHead }, branch, head, undefined, validate);
        });
    };
    try {
        await validate();
        if (notes.read().events.at(-1)?.at !== lastEvent?.at) throw stale();
        const result = await perform();
        if (result?.canceled) return result;
        if (action !== 'cleanup') await ensure();
        if (external && ((await workspaceSummary(root)).head !== head || target.url !== (await destination()).url)) throw stale();
        await withWorkspaceLock(primary, name, () => {
            notes.event(action, 'completed', { ...snapshot, committed: action === 'commit' ? result.workspace.head : undefined });
        });
        await audit(action, 'completed');
        return { completed: true, number: result?.number, requiresResolution: result?.requiresResolution,
            head: result?.workspace?.head, merged: result?.merged };
    } catch (error) {
        if (started) {
            await withWorkspaceLock(primary, name, () => {
                notes.event(action, 'uncertain', snapshot);
            }).catch(() => {});
            await audit(action, 'uncertain').catch(() => {});
        }
        if (error.code === 'LOCAL_WORKSPACE_USER_CANCELLED') return { canceled: true };
        throw error;
    }
}

module.exports = { buildWorkspaceProjectDashboard, workspaceAction, gate };
