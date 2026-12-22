'use strict';

const { createHash } = require('node:crypto');
const { normalizeCheckCommand } = require('./workspace-check-commands');
const { IMAGE_PATTERN } = require('./agent-capability-worker');

function commandLabel(request) {
    return [request.command, ...(request.args || []), request.postgres ? '（独立 PostgreSQL）' : ''].filter(Boolean).join(' ');
}

function checkReceipt(action, input, output, ok, item) {
    const request = normalizeCheckCommand(action, input);
    const result = output.result || {};
    const matched = result.command === request.command && result.postgres === request.postgres
        && JSON.stringify(request.args) === JSON.stringify(result.args);
    const passed = ok && matched && result.version === 2 && result.passed === true && result.exitCode === 0
        && result.timedOut === false && result.phase === (action === 'workspace.install' ? 'install' : 'test')
        && IMAGE_PATTERN.test(result.image || '') && /^[a-f0-9]{64}$/.test(result.sourceDigest || '');
    return {
        request, passed, undoEpoch: output.undoEpoch || '', activationId: output.workspaceActivationId || '', exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
        durationMs: result.durationMs, sourceDigest: result.sourceDigest, image: result.image,
        evidenceId: item.evidenceId, sourceRunId: item.sourceRunId,
        ...(!passed ? { diagnostic: result.diagnostic || { kind: 'unconfirmed', hint: '未取得有效回执，请检查授权和执行环境。' } } : {})
    };
}

// 只认本机连接器的实际调用。tools.execute 的模型窗口可能截断，内层业务检查点保留完整回执。
function verifyWorkspaceChecks(observations, runId, target = null) {
    const trees = new Map();
    const receipts = new Map();
    for (const item of observations) {
        const match = /^mcp\.0\.(workspace\.(?:patch|test|install|git_diff|git_worktree|git_commit|git_sync|git_resolve|git_worktree_remove))$/.exec(item?.tool);
        if (!match) continue;
        const action = match[1], input = item.input || {};
        const output = item.output?.structuredContent || item.output || {};
        if (target && (item.sourceRunId !== runId || output.workspaceDeviceId !== target.deviceId ||
            output.workspaceProjectId !== target.projectId || output.workspaceActivationId !== target.activationId)) continue;
        const name = input.worktreeName || input.worktree_name || input.name || output.worktreeName;
        if (!name || (action === 'workspace.git_diff' && input.base)) continue;
        const device = output.workspaceDeviceId || input.deviceId || input.device_id || '';
        let projectId = output.workspaceProjectId || input.workspaceProjectId || '';
        if (!projectId) {
            const matched = [...trees.values()].filter(t => t.device === device && t.worktreeName === name && t.projectId);
            if (matched.length === 1) projectId = matched[0].projectId;
        }
        const key = JSON.stringify([device, projectId, name]);
        const tree = trees.get(key) || { device, projectId, worktreeName: name, checks: new Map(), files: new Set(), generation: 0 };
        const ok = !item.error && !item.output?.isError && (!item.status || ['completed', 'success'].includes(item.status))
            && output.action === action && output.worktreeName === name && (!input.deviceId || input.deviceId === device);
        if (action === 'workspace.git_worktree') {
            if (ok && output.plan?.steps?.length) {
                tree.steps = output.plan.steps;
                trees.set(key, tree);
            }
            continue;
        }
        if (action === 'workspace.git_commit') {
            if (ok) {
                tree.commit = output.workspace?.head;
                tree.diff = null;
                trees.set(key, tree);
            }
            continue;
        }
        if (action === 'workspace.git_diff') {
            if (ok && !output.truncated && typeof output.diff === 'string' && output.diff.trim() && /^[a-f0-9]{64}$/.test(output.sourceDigest || '')) {
                // 人工保存后先查看新差异，再在同版复测，最后再次核对差异。单次查看不能替代修改回执。
                if (tree.confirmed && tree.sourceDigest !== output.sourceDigest && Array.isArray(output.project?.files)
                    && output.project.files.length && (!runId || !item.sourceRunId || item.sourceRunId === runId)) {
                    tree.pendingSource = output.sourceDigest;
                } else tree.pendingSource = null;
                const lines = output.diff.split('\n');
                const added = lines.filter(line => line.startsWith('+') && !line.startsWith('+++ ')).length;
                const deleted = lines.filter(line => line.startsWith('-') && !line.startsWith('--- ')).length;
                tree.diff = { added, deleted, undoEpoch: output.undoEpoch || '', sourceDigest: output.sourceDigest, digest: createHash('sha256').update(output.diff).digest('hex'),
                    evidenceId: item.evidenceId, sourceRunId: item.sourceRunId, branch: output.workspace?.branch, head: output.workspace?.head,
                    clean: output.workspace?.dirty === false, primaryHead: output.project?.primaryHead, primaryBranch: output.project?.primaryBranch,
                    baseline: output.project?.baseline };
                tree.manifest = output.project?.files;
                tree.requiredTest = output.project?.requiredTest;
                tree.activationId = output.workspaceActivationId || '';
                tree.changes = output.project?.changes;
                tree.steps ||= output.project?.plan?.steps;
                trees.set(key, tree);
            } else {
                tree.diff = null;
                tree.pendingSource = null;
                if (trees.has(key)) trees.set(key, tree);
            }
            continue;
        }
        if (action === 'workspace.git_worktree_remove') {
            if (output.removed === true) {
                tree.removed = true;
                trees.set(key, tree);
            }
            continue;
        }
        trees.set(key, tree);
        if (['workspace.patch', 'workspace.git_sync', 'workspace.git_resolve'].includes(action)) {
            tree.generation++;
            tree.diff = null;
            tree.pendingSource = null;
            tree.manifest = null;
            tree.steps ||= output.plan?.steps;
            if (action === 'workspace.git_sync') tree.commit = output.workspace?.head;
            tree.sourceDigest = output.sourceDigest;
            tree.confirmed = ok && (action === 'workspace.git_sync' || Array.isArray(output.changed) && output.changed.length > 0)
                && /^[a-f0-9]{64}$/.test(tree.sourceDigest || '');
            for (const file of Array.isArray(output.changed) ? output.changed : []) {
                if (typeof file?.path === 'string') tree.files.add(file.path);
            }
            continue;
        }
        let receipt;
        try { receipt = checkReceipt(action, input, output, ok, item); }
        catch (_) { tree.invalid = true; continue; }
        if (action === 'workspace.install') {
            tree.install = receipt;
            continue;
        }
        // 同一连接器回执可能同时出现在步骤和检查点里。只按服务端操作号消重，不能按命令或源码摘要消重。
        if (typeof output.workspaceOperation === 'string' && output.workspaceOperation) {
            const id = JSON.stringify([item.sourceRunId || runId, key, output.workspaceOperation]);
            const proof = JSON.stringify([receipt.request, receipt.activationId, receipt.undoEpoch, receipt.passed,
                receipt.exitCode, receipt.sourceDigest, receipt.image]);
            if (receipts.has(id)) {
                if (receipts.get(id) !== proof) tree.conflictingReceipt = true;
                continue;
            }
            receipts.set(id, proof);
        }
        if (receipt.passed && tree.pendingSource && receipt.sourceDigest === tree.pendingSource
            && (!runId || !item.sourceRunId || item.sourceRunId === runId)) {
            tree.generation++;
            tree.sourceDigest = tree.pendingSource;
            tree.pendingSource = null;
            tree.diff = null;
            tree.externalEdits = true;
        }
        if (tree.install && receipt.passed && Array.isArray(output.result.installations) && output.result.installations.some(entry =>
            entry.command === tree.install.request.command && entry.exitCode === 0)) tree.install = null;
        const command = JSON.stringify(receipt.request);
        const previous = tree.checks.get(command);
        tree.checks.set(command, { ...receipt, generation: tree.generation,
            failures: (previous?.failures || 0) + Number(!receipt.passed) });
    }
    return [...trees.values()].map(tree => {
        const checks = [...tree.checks.values()];
        const gaps = [];
        const latest = tree.diff?.sourceDigest || checks.at(-1)?.sourceDigest;
        const stale = record => runId && record?.sourceRunId && record.sourceRunId !== runId;
        if (tree.conflictingReceipt) gaps.push('同一测试操作存在冲突回执，请核对本机结果');
        if (tree.invalid) gaps.push('原检查命令或参数已不受支持，请保留工作树并重新制定测试计划。');
        if (tree.removed || tree.confirmed === false) gaps.push('请核对工作树和修改回执');
        if (tree.sourceDigest && tree.diff && tree.sourceDigest !== tree.diff.sourceDigest) gaps.push('当前差异与最后一次修改的内容不一致，请核对人工修改，原样复测后再次查看 git_diff');
        if (tree.install && !tree.install.passed) gaps.push('离线依赖安装未通过');
        // 从已提交工作树复测时可能没有本轮补丁，仍要按当前差异执行独立审查。
        const modified = Boolean(tree.generation || tree.commit || tree.steps || checks.length && tree.manifest?.length);
        if (modified && !checks.length) gaps.push('修改后尚未运行 workspace.test');
        if (modified && (!tree.diff || stale(tree.diff))) gaps.push('需查看当前工作树的 git_diff');
        if (modified && tree.requiredTest && !checks.some(check => check.passed && check.request.command === tree.requiredTest
            && check.generation === tree.generation && check.sourceDigest === latest && !stale(check))) {
            gaps.push('请执行当前项目的必测命令 ' + tree.requiredTest);
        }
        const files = Array.isArray(tree.manifest) ? tree.manifest : [...tree.files];
        if (modified && files.some(file => !/\.(?:md|txt)$/i.test(file))) {
            const active = checks.filter(check => check.passed && check.generation === tree.generation
                && check.sourceDigest === latest && !stale(check)).map(check => check.request);
            if (active.length && active.every(request => request.command === 'npm_run' && ['lint', 'typecheck', 'build', 'check'].includes(request.args[0]))) {
                gaps.push('仅有静态检查，需补充运行相关功能测试');
            }
        }
        const steps = (tree.steps || []).map(step => {
            const pending = step.paths.filter(file => !files.includes(file));
            if (pending.length) gaps.push('步骤“' + step.title + '”尚缺变更 ' + pending.join('、'));
            if (step.check) {
                // 已登记工作树可能保留旧版检查计划，不能跳过失效步骤或自动替换已批准的命令。
                try {
                    const request = normalizeCheckCommand('workspace.test', step.check);
                    if (!tree.checks.has(JSON.stringify(request))) gaps.push('步骤“' + step.title + '”尚缺检查 ' + commandLabel(request));
                } catch (error) {
                    if (error.code !== 'LOCAL_WORKSPACE_TEST_COMMAND_DENIED') throw error;
                    tree.invalid = true;
                    gaps.push('步骤“' + step.title + '”的检查已不受支持，请保留工作树并重新制定测试计划。');
                }
            }
            return { title: step.title, paths: step.paths, pending };
        });
        for (const check of checks) {
            const label = commandLabel(check.request);
            if (tree.diff && (tree.diff.undoEpoch === 'pending' || tree.diff.undoEpoch !== check.undoEpoch)) gaps.push('撤销后需重新复测和审查');
            if (tree.diff && check.activationId !== tree.activationId) gaps.push('项目授权或检查配置已变化，请在当前项目重新执行 ' + label);
            if (!check.passed) gaps.push(label + ' 未通过，' + check.diagnostic.hint);
            else if (check.generation !== tree.generation || check.sourceDigest !== latest || stale(check)) gaps.push('代码或运行已变化，需重跑 ' + label);
        }
        return { device: tree.device, ...(tree.projectId ? { projectId: tree.projectId } : {}), worktreeName: tree.worktreeName, files: files.slice(0, 256), steps, modified, commit: tree.commit,
            changes: tree.changes?.slice(0, 256), checks, diff: tree.diff, install: tree.install, externalEdits: Boolean(tree.externalEdits),
            passed: !gaps.length, gaps, blocked: Boolean(tree.invalid || tree.conflictingReceipt || tree.removed || tree.install && !tree.install.passed
                || checks.some(check => ['dependency', 'database', 'unconfirmed'].includes(check.diagnostic?.kind))) };
    });
}

function reviewedMerge(verification, input = {}) {
    const device = input.deviceId || input.device_id;
    const candidates = (verification?.workspaceChecks || []).filter(tree => tree.passed && tree.device && (!device || device === tree.device)
        && tree.modified && tree.diff?.branch === input.branch && tree.diff?.clean && tree.diff.head === tree.commit
        && tree.diff.baseline === tree.diff.primaryHead && tree.diff.primaryBranch && tree.review?.passed && tree.review.verifier === 'workspace-review-v1'
        && tree.review.diffDigest === tree.diff.digest && tree.review.sourceDigest === tree.diff.sourceDigest
        && tree.diff.undoEpoch !== 'pending' && tree.checks.length && tree.checks.every(check => check.passed &&
            (check.undoEpoch || '') === (tree.diff.undoEpoch || '') && check.sourceDigest === tree.diff.sourceDigest));
    if (candidates.length !== 1 || input.worktreeName || input.worktree_name || !/^[a-f0-9]{40,64}$/.test(candidates[0].commit || '')) {
        throw Object.assign(new Error('合并需要同一设备上已提交、同步、测试和独立审查的干净工作树，请核对 git_diff。'),
            { code: 'AGENT_WORKSPACE_DELIVERY_INVALID', status: 409 });
    }
    const { device: id, projectId, worktreeName, diff, checks } = candidates[0];
    const activationId = checks[0].activationId;
    return { device: id, ...(projectId ? { projectId } : {}), ...(activationId ? { activationId } : {}),
        worktreeName, undoEpoch: diff.undoEpoch || '', head: diff.head, primaryHead: diff.primaryHead, primaryBranch: diff.primaryBranch,
        sourceDigest: diff.sourceDigest, diffDigest: diff.digest };
}

function workspaceDelivery(answer, verification, observations = []) {
    const trees = verification?.workspaceChecks;
    if (!trees?.length || verification.semanticVerification?.reason === 'source_revoked' || verification.taskContract?.acceptance?.requireJson) return answer;
    const lines = [];
    const previews = [];
    for (const tree of trees) {
        lines.push('工作树 ' + tree.worktreeName + (!tree.modified && !tree.checks.length ? '，仅查看差异' : tree.passed ? '，检查通过' : '，尚未通过检查'));
        if (tree.externalEdits) lines.push('工作树在工具修改后发生了外部编辑，已按新版本重新核对检查记录。');
        if (tree.review) lines.push(tree.review.passed ? '独立审查通过，' + tree.review.summary
            : tree.review.blocked ? '独立审查尚未取得有效结论' : '独立审查未通过');
        if (tree.steps?.length) lines.push(...tree.steps.map(step => step.title + '，' + (step.pending.length ? '待补齐 ' + step.pending.join('、') : '已修改 ' + step.paths.join('、'))));
        if (tree.changes?.length) {
            lines.push('变更记录');
            for (const [status, label] of [['A', '新增'], ['M', '修改'], ['D', '删除']]) {
                const files = tree.changes.filter(change => change.status === status).map(change => change.path);
                if (files.length) lines.push(label + ' ' + files.join('、'));
            }
        } else if (tree.files.length) lines.push('变更记录 ' + tree.files.join('、'));
        if (tree.diff?.branch) lines.push('开发分支 ' + tree.diff.branch + '，基线 ' + (tree.diff.baseline?.slice(0, 12) || '待确认')
            + (tree.diff.clean ? '，提交 ' + tree.diff.head.slice(0, 12) : '，含未提交修改'));
        if (tree.diff) {
            if (Number.isInteger(tree.diff.added)) lines.push('差异 +' + tree.diff.added + ' / −' + tree.diff.deleted + ' 行');
            lines.push('代码差异 SHA-256 ' + tree.diff.digest + '（详见 git_diff 工具记录）');
            // 只展示与核验摘要一致的原始差异，模型窗口截断时保留受控记录引用。
            const output = observations.map(item => item.output?.structuredContent || item.output).find(value =>
                value?.action === 'workspace.git_diff' && (value.workspaceProjectId || '') === (tree.projectId || '') && value.sourceDigest === tree.diff.sourceDigest
                && typeof value.diff === 'string' && createHash('sha256').update(value.diff).digest('hex') === tree.diff.digest);
            if (output && previews.length < 3) {
                const text = require('./diagnostic-redaction').redactDiagnostic(output.diff.slice(0, 4000));
                const fence = '`'.repeat(1 + Math.max(2, ...(text.match(/`+/g) || []).map(part => part.length)));
                previews.push(fence + 'diff\n' + text + '\n' + fence + (output.diff.length > 4000 ? '\n差异过长，仅显示开头。' : ''));
            }
        }
        for (const check of tree.checks) {
            lines.push(commandLabel(check.request) + '，退出码 ' + (check.exitCode ?? '未知')
                + (check.failures ? '，累计失败 ' + check.failures + ' 次' : '') + '，代码摘要 ' + (check.sourceDigest?.slice(0, 12) || '未知'));
        }
        lines.push(...tree.gaps);
    }
    const summary = '\n\n**开发说明与工作区验证记录**\n\n' + lines.map(line => '- ' + line).join('\n');
    return [(trees.some(tree => !tree.passed) ? '本次工作区验收尚未通过，请核对下列检查记录。' : answer) + summary, ...previews].join('\n\n');
}

module.exports = { verifyWorkspaceChecks, workspaceDelivery, reviewedMerge };
