'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { writeJsonAtomic } = require('./atomic-json');
const { snapshotRoot } = require('./workspace-recovery-snapshot');

const key = id => createHash('sha256').update(id).digest('hex') + '.json';
function journal(env = process.env) {
    const folder = path.join(snapshotRoot(env), 'receipts');
    async function save(input, result, sign) {
        if (!input.workspaceCheckpoint || !input.workspaceTurnRevision || !input.workspaceOperation ||
            !['workspace.patch','workspace.test','workspace.git_worktree','workspace.install','workspace.git_commit'].includes(result.action)) return;
        // 只保留交付与恢复所需字段，不归档源码、指令正文或完整命令输出。
        const { action, worktreeName, branch, sourceDigest, undoEpoch, changed, turnChanges, recoverySnapshot, result: test } = result;
        const workspace = { head: result.workspace?.head, revision: result.workspace?.revision, branch: result.workspace?.branch, dirty: result.workspace?.dirty };
        const receipt = { action, worktreeName, branch, sourceDigest, undoEpoch, changed, turnChanges, recoverySnapshot, workspace };
        if (test) {
            const { version, command, args, postgres, exitCode, passed, phase, durationMs, timedOut, sourceDigest, image, workerTrust } = test;
            receipt.result = { version, command, args, postgres, exitCode, passed, phase, durationMs, timedOut, sourceDigest, image, workerTrust,
                diagnostic: test.diagnostic && { kind: test.diagnostic.kind, hint: String(test.diagnostic.hint || '').slice(0, 300) } };
        }
        const body = JSON.stringify({ version: 1, id: input.workspaceOperation, checkpoint: input.workspaceCheckpoint, run: input.runId,
            user: input.workspaceActor, session: input.workspaceSession, device: input.workspaceDevice, project: input.workspaceProjectId,
            activation: input.workspaceActivationId, owner: input.workspaceOwner, revision: input.workspaceTurnRevision, receipt });
        if (body.length > 90000) throw new Error('回执超出本机保存容量，请核对工作树。');
        const signature = sign('workspace-receipt-v1:' + body);
        writeJsonAtomic(path.join(folder, key(input.workspaceOperation)), { body, signature });
        const names = await fs.readdir(folder);
        for (const name of names.filter(s => /^[a-f0-9]{64}\.json$/.test(s))) {
            const file = path.join(folder, name);
            const stat = await fs.lstat(file).catch(() => null);
            if (stat?.isFile() && Date.now() - stat.mtimeMs > 7 * 86400000) await fs.unlink(file).catch(() => {});
        }
    }
    async function find(id, task, grant) {
        const file = path.join(folder, key(id));
        const stat = await fs.lstat(file).catch(() => null);
        if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 512000 || Date.now() - stat.mtimeMs > 7 * 86400000) return null;
        const entry = JSON.parse(await fs.readFile(file, 'utf8'));
        const record = JSON.parse(entry.body);
        if (record.run !== task.id || record.device !== task.device || record.user !== task.actor || record.session !== task.sessionId ||
            record.owner !== task.owner || record.project !== grant.projectId || record.activation !== grant.activationId ||
            record.id !== id || grant.managedWorktrees?.[record.receipt.worktreeName]?.owner !== task.owner) return null;
        return entry;
    }
    return { save, find };
}

module.exports = { journal };
