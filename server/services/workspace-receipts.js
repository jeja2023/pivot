'use strict';

const store = require('../repositories/workspace-receipts');
const candidates = require('../repositories/agent-verification-candidates');
const projects = require('./workspace-project-bindings');
const transactions = require('./agent-task-transactions');
const { workspaceError } = require('./local-workspace-connector-tools');
const { verifySignatureWithPublicKey, loadActiveDevice } = require('./agent-local-devices');
const invalid = () => workspaceError('无法确认原操作、设备或回执，请刷新并人工核对。', 'WORKSPACE_RECEIPT_INVALID', 409);

function decodeReceipt(body, task, key) {
    const operation = task.tool_name === 'workspace.test' ? { workspaceOperation: task.id } : {};
    if (task.state === 'completed') return task.result_json && { ...task.result_json, ...operation };
    if (typeof body.body !== 'string' || body.body.length > 90000 || typeof body.signature !== 'string' ||
        !verifySignatureWithPublicKey(key, 'workspace-receipt-v1:' + body.body, body.signature)) throw invalid();
    let record;
    try { record = JSON.parse(body.body); } catch (_) { throw invalid(); }
    const input = task.input_json;
    if (record?.version !== 1 || record.id !== task.id || record.checkpoint !== task.operation_key || record.run !== input.runId ||
        record.session !== input.workspaceSession || record.user !== Number(task.user_id) || record.device !== task.device_id ||
        record.project !== input.workspaceProjectId || record.activation !== input.workspaceActivationId ||
        record.owner !== input.workspaceOwner || record.revision !== input.workspaceTurnRevision) throw invalid();
    return { ...record.receipt, ...operation, workspaceDeviceId: task.device_id, workspaceActivationId: record.activation, workspaceProjectId: record.project };
}

async function restoreReceipt(user, runId, body) {
    if (!/^[\w-]{1,128}$/.test(runId) || typeof body?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id)) throw invalid();
    const run = await require('../repositories/agent-runs').getRunForUser(runId, user.id);
    if (!run?.metadata?.workspaceTurn || !run.session_id) throw invalid();
    await require('./knowledge-run-access').assertRunKnowledgeAccess(runId, user, { fresh: true });
    const target = await projects.requireTarget(user, run.metadata.workspaceTarget);
    const device = await loadActiveDevice(user.id, target.deviceId);
    return candidates.transaction(async trx => {
        if (await require('../repositories/workspace-turns').session(user.id,run.session_id,trx) !== projects.targetKey(target)) throw invalid();
        const locked = await candidates.lockRun(trx, runId, user.id);
        if (!locked || locked.deleted_at || locked.lease_current || !['needs_input','cancelled'].includes(locked.status)) throw invalid();
        const metadata = locked.metadata;
        const task = await store.findOperation(user.id, runId, trx);
        if (metadata.recovery?.action !== 'review_receipt' || !task || task.id !== body.id || task.device_id !== target.deviceId) throw invalid();
        const input = task.input_json;
        const owner = projects.ownerKey(user, target.deviceId, { id: metadata.workspaceTurn.originId || run.id }, {});
        if (input.workspaceOperation !== task.id || input.workspaceOwner !== owner || input.workspaceSession !== run.session_id ||
            input.workspaceActor !== Number(user.id) || input.workspaceTurnRevision !== metadata.taskContract.revision ||
            input.workspaceProjectId !== target.projectId || input.workspaceActivationId !== target.activationId ||
            !['workspace.patch','workspace.test','workspace.install','workspace.git_worktree'].includes(task.tool_name)) throw invalid();
        const result = decodeReceipt(body, task, device.public_key_pem);
        if (!result || result.action !== task.tool_name || result.worktreeName !== (input.worktreeName || input.name) ||
            result.workspaceDeviceId !== task.device_id || result.workspaceActivationId !== target.activationId || result.workspaceProjectId !== target.projectId) throw invalid();
        const output = { structuredContent: result };
        if (['workspace.patch','workspace.git_worktree'].includes(task.tool_name)) {
            if (task.tool_name === 'workspace.patch' && (!result.recoverySnapshot?.archiveDigest || !result.changed?.length)) throw invalid();
            const tx = await transactions.getTaskTransactionForUser(metadata.taskTransactionId, user, trx, { forUpdate: true });
            const effect = tx?.effects.find(e => e.idempotencyKey === task.operation_key && e.commitMode === 'preview' && e.effectType === 'mcp.' + task.tool_name);
            if (!effect || tx.runId !== run.id || !['executing','staged'].includes(effect.status)) throw invalid();
            const snapshot = require('./agent-task-effect-executor').workspaceSnapshotForPreview(effect, output);
            await transactions.recordTaskWorkspaceSnapshot(tx.id, user, snapshot, trx);
            if (effect.status === 'executing') await transactions.updateTaskEffect(effect.id, user, 'staged', { executor: trx, result: output, errorInfo: {} });
        } else if (result.result?.command !== input.command || result.result.postgres !== input.postgres ||
            JSON.stringify(result.result.args) !== JSON.stringify(input.args)) throw invalid();
        const original = require('./agent-checkpoints').parseCheckpointState(task.original);
        if (original.toolName !== 'mcp.0.' + task.tool_name || original.truncated) throw invalid();
        const state = JSON.stringify({ ...original, output, committed: true, outcomeUncertain: false, outputUnavailable: false,
            errorMessage: '', errorCode: '', recoveredFrom: task.id, committedAt: new Date().toISOString() });
        if (state.length > 120000 || !await store.restoreOperation(trx, task, result, state)) throw invalid();
        if (task.state !== 'completed') {
            await require('./workspace-progress').recordReceipt(trx, task, input, result);
            const memory = require('./workspace-memory-source-lifecycle');
            const event = memory.workspaceEventForConnectorTask(task, result);
            if (event) await memory.enqueueWorkspaceMemorySourceEvent({ ...event, userId: user.id, deviceId: target.deviceId }, { trx });
        }
        const next = await candidates.unresolvedOperation(run.id, trx);
        if (next) await candidates.writeRecovery(trx, run.id, { ...metadata.recovery, operationKey: next.operation_key, checkpointId: next.checkpoint_id, tool: next.tool_name });
        else {
            await candidates.discardCandidate(trx, run.id);
            await candidates.writeRecovery(trx, run.id, { version: 1, phase: 'waiting', revision: metadata.taskContract.revision,
                action: locked.status === 'cancelled' ? 'none' : 'resume', reason: 'receipt_verified', waiting: 'paused',
                message: '已找回原操作回执，未重复执行。请核对当前差异后继续。' });
        }
        return { recovered: true, hasMore: Boolean(next) };
    });
}

module.exports = { restoreReceipt, decodeReceipt };
