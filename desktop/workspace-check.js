'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { runCapabilityWorker, isWorkerEnabled, normalizeDefinition, verifyWorkerSignature } = require('../server/services/agent-capability-worker');
const { workspaceError } = require('../server/services/local-workspace-connector-tools');
const { normalizeCheckCommand } = require('../server/services/workspace-check-commands');
const { isSensitiveSnapshotFile } = require('./workspace-recovery-snapshot');

function excluded(relative) {
    return isSensitiveSnapshotFile(relative) || /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git|\.pivot-worktrees|\.ssh|\.aws|\.netrc|\.yarnrc(?:\.yml)?|config\.json|node_modules|\.venv|__pycache__)(?:\/|$)/i.test(relative);
}

// Git 状态中的 M 标记不随内容变化。用实际交给容器的文件字节绑定修改、测试和差异。
async function workspaceSourceDigest(root, git, destination = null, changed = []) {
    const listing = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.', ':(exclude).pivot-worktrees']);
    const files = [...new Set(listing.split('\0').filter(Boolean))].sort();
    const pending = new Map(changed.filter(file => !file.deleted).map(file => [file.path, file.digest]));
    const digest = createHash('sha256').update(JSON.stringify(root));
    let bytes = 0;
    const invalid = () => workspaceError('检查副本只支持工作树内的普通文件，请移除链接或特殊路径后重试。', 'LOCAL_WORKSPACE_CHECK_FILE_DENIED', 403);
    const tooLarge = () => workspaceError('检查副本超过上限，请缩小仓库或移出大文件。', 'LOCAL_WORKSPACE_CHECK_SIZE_LIMIT', 413);
    if (files.length > 20000) throw tooLarge();
    for (const relative of files) {
        if (excluded(relative)) continue;
        if (/[\\:\u0000-\u001f]/.test(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) throw invalid();
        const file = path.join(root, relative);
        const stat = await fs.lstat(file).catch(error => {
            if (error.code !== 'ENOENT') throw invalid();
            return null;
        });
        if (!stat) continue;
        if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, await fs.realpath(file))) throw invalid();
        bytes += stat.size;
        if (stat.size > 64 * 1024 * 1024 || bytes > 512 * 1024 * 1024) throw tooLarge();
        const data = await fs.readFile(file);
        if (data.length !== stat.size) throw invalid();
        if (pending.has(relative)) {
            if (createHash('sha256').update(data).digest('hex') !== pending.get(relative)) throw invalid();
            pending.delete(relative);
        }
        const executable = Boolean(stat.mode & 0o111);
        digest.update(JSON.stringify([relative, executable, data.length])).update(data);
        if (destination) {
            const target = path.join(destination, relative);
            await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
            await fs.writeFile(target, data, { flag: 'wx', mode: executable ? 0o755 : 0o644 });
        }
    }
    if (pending.size || changed.some(file => excluded(file.path))) throw invalid();
    return digest.digest('hex');
}

function workspaceWorkerDefinition(env = process.env) {
    const image = String(env.PIVOT_AGENT_WORKSPACE_WORKER_IMAGE || '').trim();
    if (!image) return null;
    const command = String(env.PIVOT_AGENT_WORKSPACE_WORKER_COMMAND || 'pivot-workspace-runner').split(',').map(item => item.trim());
    return { image, command, limits: {
        cpu: Number(env.PIVOT_AGENT_WORKSPACE_WORKER_CPU || 1),
        memoryMb: Number(env.PIVOT_AGENT_WORKSPACE_WORKER_MEMORY_MB || 1024),
        timeoutMs: 120000,
        maxOutputBytes: Number(env.PIVOT_AGENT_WORKSPACE_WORKER_MAX_OUTPUT_BYTES || 2 * 1024 * 1024)
    } };
}

function inspectWorkspaceChecks(env = process.env) {
    const definition = workspaceWorkerDefinition(env);
    if (!definition || !isWorkerEnabled(env)) return { configured: false, message: '请在本机启用并登记离线开发镜像，当前只能编辑和查看差异。' };
    try {
        const trust = verifyWorkerSignature(normalizeDefinition(definition), { env });
        return { configured: true, signed: trust.verified, message: '已配置断网执行器，镜像是否可用及依赖是否齐全以实际检查为准。' };
    } catch (_) {
        return { configured: false, message: '本机离线镜像或签名配置无效，请联系管理员核对。' };
    }
}

async function runWorkspaceCheck(root, task, { git, env = process.env, signal, assertAuthorization, resources, runWorker = runCapabilityWorker } = {}) {
    const worker = workspaceWorkerDefinition(env);
    if (!worker) throw workspaceError('请在桌面设备上配置已认证的离线开发镜像。', 'LOCAL_WORKSPACE_WORKER_REQUIRED', 503);
    const request = { version: 2, action: task.action, ...normalizeCheckCommand(task.action, task) };
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-check-'));
    try {
        const source = path.join(temporary, 'project');
        await fs.mkdir(source, { mode: 0o755 });
        const sourceDigest = await workspaceSourceDigest(root, git, source);
        assertAuthorization?.();
        signal?.throwIfAborted();
        const result = await runWorker(worker, request, {
            env, signal, workspaceCheck: true, workspaceResources: resources, workspaceMount: { source, target: '/workspace', readOnly: true }
        });
        assertAuthorization?.();
        if (result.version !== 2 || result.command !== request.command || typeof result.passed !== 'boolean'
            || (result.passed && (result.timedOut !== false || result.exitCode !== 0
                || result.phase !== (task.action === 'workspace.test' ? 'test' : 'install')))
            || JSON.stringify(result.args) !== JSON.stringify(request.args) || result.postgres !== request.postgres) {
            throw workspaceError('离线执行结果与请求不符，请核对工作区镜像版本。', 'LOCAL_WORKSPACE_CHECK_INVALID', 502);
        }
        if (sourceDigest !== await workspaceSourceDigest(root, git)) {
            throw workspaceError('检查期间代码发生变化，请核对差异后重新测试。', 'LOCAL_WORKSPACE_CHECK_STALE', 409);
        }
        return { ...result, sourceDigest, image: worker.image, workerTrust: { verified: result.workerTrust?.verified === true } };
    } finally {
        await fs.rm(temporary, { recursive: true, force: true, maxRetries: 3 });
    }
}

module.exports = { excluded, inspectWorkspaceChecks, runWorkspaceCheck, workspaceSourceDigest };
