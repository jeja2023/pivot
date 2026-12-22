const { randomUUID, createHash } = require('crypto');
const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');

const MAX_CHECKPOINT_STATE_LENGTH = 120000;
const CHECKPOINT_TYPES = new Set(['plan', 'tool', 'dag', 'approval', 'control']);

function checkpointInputHash(input) {
    return createHash('sha256').update(JSON.stringify(input ?? {}, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex');
}

function parseCheckpointState(value) {
    if (!value) return {};
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch (e) { return {}; }
}

function serializeCheckpointState(value) {
    try {
        const text = JSON.stringify(value ?? {});
        if (text.length <= MAX_CHECKPOINT_STATE_LENGTH) return text;
        return JSON.stringify({
            truncated: true,
            outputUnavailable: true,
            summary: text.slice(0, Math.min(MAX_CHECKPOINT_STATE_LENGTH, 12000)),
            originalLength: text.length
        });
    } catch (e) {
        return JSON.stringify({ serializationError: true });
    }
}

function recoveryOutputError(message = '检查点完整输出不可用，已拒绝自动重放。') {
    const error = new Error(message);
    error.code = 'AGENT_RECOVERY_OUTPUT_UNAVAILABLE';
    error.category = 'recovery';
    error.status = 409;
    return error;
}

async function resolveCheckpointUser(runId, user = null) {
    if (user?.id) return user;
    const run = await queryOne('SELECT user_id, tenant_id FROM agent_runs WHERE id = ?', [runId]);
    if (!run?.user_id) throw recoveryOutputError('检查点所属任务或用户不存在，已拒绝读取完整输出。');
    return { id: Number(run.user_id), tenant_id: run.tenant_id || null };
}

async function persistCheckpointState(runId, state = {}, user = null) {
    const source = state && typeof state === 'object' ? { ...state } : {};
    if (!Object.hasOwn(source, 'output')) {
        return { state: source, serialized: serializeCheckpointState(source), outputRef: '' };
    }
    const output = source.output === undefined ? null : source.output;
    const serializedOutput = JSON.stringify(output);
    if (serializedOutput.length <= MAX_CHECKPOINT_STATE_LENGTH) {
        return { state: { ...source, output }, serialized: serializeCheckpointState({ ...source, output }), outputRef: '' };
    }
    const owner = await resolveCheckpointUser(runId, user);
    const { persistDagOutput } = require('./agent-dag-output');
    const persisted = await persistDagOutput(output, { user: owner, retentionDays: 30, maxChars: MAX_CHECKPOINT_STATE_LENGTH });
    if (persisted.complete || !persisted.outputRef) {
        throw recoveryOutputError('检查点完整输出无法写入受控产物存储，已拒绝标记本次工具调用完成。');
    }
    const next = {
        ...source,
        output: persisted.value,
        outputRef: persisted.outputRef,
        outputDigest: persisted.outputDigest || '',
        outputBytes: Number(persisted.outputBytes || 0),
        outputComplete: false
    };
    return { state: next, serialized: JSON.stringify(next), outputRef: persisted.outputRef };
}

async function hydrateCheckpointState(state, user = null, { strict = false } = {}) {
    const source = state && typeof state === 'object' ? { ...state } : {};
    const ref = String(source.outputRef || source.output?.outputRef || '').trim();
    const incomplete = source.outputUnavailable === true || (source.truncated === true && !Object.hasOwn(source, 'output'));
    if (!ref) {
        if (incomplete && strict) throw recoveryOutputError();
        return incomplete ? { ...source, outputUnavailable: true } : source;
    }
    try {
        const { resolvePersistedDagOutput } = require('./agent-dag-output');
        const resolved = await resolvePersistedDagOutput(source.output, { user });
        if (!resolved.complete) throw recoveryOutputError();
        return { ...source, output: resolved.value, outputComplete: true };
    } catch (error) {
        if (strict) throw recoveryOutputError(error?.message || undefined);
        return { ...source, outputUnavailable: true, outputRecoveryError: String(error?.message || '').slice(0, 300) };
    }
}

async function retainCheckpointOutput(ref) {
    if (!ref) return;
    const { incrementRefCount } = require('./agent-artifact-cas');
    await incrementRefCount(ref, 1);
}

async function recordAgentCheckpoint(runId, data = {}) {
    if (!runId) return null;
    const type = CHECKPOINT_TYPES.has(String(data.type || '')) ? String(data.type) : 'control';
    try {
        const checkpointId = randomUUID();
        const persisted = await persistCheckpointState(runId, data.state || {}, data.user || null);
        const changes = await execute(`
            INSERT INTO agent_run_checkpoints (
                checkpoint_id, run_id, step_index, checkpoint_type, status, state, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [
            checkpointId,
            runId,
            Math.max(Number(data.stepIndex) || 0, 0),
            type,
            String(data.status || 'completed').slice(0, 30),
            persisted.serialized,
            data.createdAt || getBeijingTimestamp()
        ]);
        if (changes > 0 && persisted.outputRef) await retainCheckpointOutput(persisted.outputRef);
        return changes ? checkpointId : null;
    } catch (e) {
        return null;
    }
}

async function beginAgentToolCheckpoint(runId, data = {}) {
    if (!runId || !data.operationKey || !data.toolName) return { created: false, replay: false };
    const operationKey = String(data.operationKey).slice(0, 255);
    const inputHash = String(data.inputHash || checkpointInputHash(data.input));
    const toolName = String(data.toolName).slice(0, 128);
    let input = data.input || {};
    // 大补丁正文已有事务记录，检查点保留目标与完整输入哈希，避免截断时连工作树和回执也丢失。
    if (/^mcp\.0\.workspace\.(?:patch|git_resolve)$/.test(toolName) && JSON.stringify(input).length > 60000) {
        input = { worktreeName: input.worktreeName || input.worktree_name, deviceId: input.deviceId || input.device_id,
            path: input.path, expectedDigest: input.expectedDigest, contentOmitted: true,
            changes: Array.isArray(input.changes) ? input.changes.map(({ path, to, op, expectedDigest }) => ({ path, to, op, expectedDigest })) : undefined };
    }
    const result = await transaction(async trx => {
        const run = await trx.queryOne(`SELECT id, user_id, tenant_id, status, deleted_at,
            locked_by, realtime_lease_epoch, lock_expires_at > clock_timestamp() AS lease_current,
            metadata->'verificationPolicy' AS verification_policy, metadata->'recovery'->>'phase' AS recovery_phase,
            EXISTS(SELECT 1 FROM agent_control_messages m WHERE m.to_run_id=agent_runs.id AND m.user_id=agent_runs.user_id
                AND m.status IN ('pending','claimed','delivered') AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())) AS pending_control
            FROM agent_runs WHERE id = ? FOR UPDATE`, [runId]);
        if (!run || (data.user?.id && Number(data.user.id) !== Number(run.user_id))) {
            const error = new Error('无权访问该任务的工具检查点。');
            error.code = 'AGENT_CHECKPOINT_SCOPE_DENIED'; error.status = 403; throw error;
        }
        if (run.deleted_at || ['cancelled', 'deleted', 'completed', 'completed_with_errors', 'error', 'failed', 'partial'].includes(String(run.status || ''))) {
            const error = new Error('任务已停止、完成或隐藏，不能开始工具检查点。');
            error.code = 'AGENT_CHECKPOINT_RUN_INACTIVE'; error.status = 409; throw error;
        }
        if (run.verification_policy || data.policyRevision) {
            if (run.verification_policy?.version !== 1 || (data.policyRevision && data.policyRevision !== run.verification_policy.revision) ||
                run.pending_control || ['checking','queued','waiting','resolved','stopped'].includes(run.recovery_phase)) {
                throw require('./agent-verification-recovery').invalid('requirement_changed');
            }
            if (run.locked_by !== (data.leaseOwner || null) || (data.leaseOwner &&
                (!run.lease_current || String(run.realtime_lease_epoch) !== String(data.leaseEpoch)))) {
                throw Object.assign(new Error('任务执行权已失效，不能继续调用工具。'), { code: 'AGENT_RUN_LEASE_LOST' });
            }
            if (!['running','planning','executing','observing','replanning'].includes(run.status)) throw Object.assign(new Error('任务已暂停或正在核验。'), { code: 'AGENT_RUN_PAUSED' });
            if (await require('../repositories/agent-verification-candidates').unresolvedOperation(runId, trx)) {
                throw require('./agent-verification-recovery').invalid('receipt_unknown');
            }
        }
        const existing = await trx.queryOne('SELECT * FROM agent_run_checkpoints WHERE operation_key = ? FOR UPDATE', [operationKey]);
        if (existing) {
            if (String(existing.run_id) !== String(runId) || (existing.tool_name && String(existing.tool_name) !== toolName)) {
                const error = new Error('工具操作键不属于当前运行或工具，已拒绝重放。');
                error.code = 'AGENT_OPERATION_SCOPE_MISMATCH'; error.category = 'policy'; error.status = 409; throw error;
            }
            const state = parseCheckpointState(existing.state);
            const legacyStoredHash = createHash('sha256').update(JSON.stringify(state.input ?? {})).digest('hex');
            const sameLegacyInput = String(existing.input_hash) === legacyStoredHash && checkpointInputHash(state.input) === inputHash;
            if (existing.input_hash && String(existing.input_hash) !== inputHash && !sameLegacyInput) {
                const error = new Error('工具操作键与输入摘要不匹配，已拒绝潜在重放混淆。');
                error.code = 'AGENT_OPERATION_INPUT_MISMATCH'; error.category = 'policy'; error.status = 409; throw error;
            }
            if (String(existing.status) === 'completed') {
                return { created: false, replay: true, state, owner: { id: Number(run.user_id), tenant_id: run.tenant_id || null }, checkpointId: existing.checkpoint_id, attempt: Number(existing.attempt || 1) };
            }
            if (String(existing.status) === 'reviewed') {
                throw recoveryOutputError('该外部操作已人工核对，不能重放。');
            }
            if (String(existing.status) === 'uncertain') {
                throw recoveryOutputError('工具调用结果不确定或完整输出不可用，必须人工核对外部状态后才能继续。');
            }
            const idempotent = existing.idempotent === true && data.idempotent === true;
            if (String(existing.status) === 'pending' && !idempotent && data.approvalGranted !== true) {
                const error = new Error('检测到未完成的非幂等工具调用，必须重新审批后才能继续。');
                error.code = 'AGENT_RECOVERY_REQUIRES_APPROVAL'; error.category = 'policy'; error.operationKey = operationKey; throw error;
            }
            await trx.execute("UPDATE agent_run_checkpoints SET status = 'pending', attempt = COALESCE(attempt, 1) + 1, state = ? WHERE operation_key = ?", [
                serializeCheckpointState({ toolName, input, inputHash, recovery: true, approvalGranted: data.approvalGranted === true }), operationKey
            ]);
            return { created: false, replay: false, checkpointId: existing.checkpoint_id, recovered: true, attempt: Number(existing.attempt || 1) + 1 };
        }
        const checkpointId = randomUUID();
        await trx.execute(`
            INSERT INTO agent_run_checkpoints (
                checkpoint_id, run_id, step_index, checkpoint_type, status, state, created_at,
                operation_key, tool_name, input_hash, idempotent, attempt
            ) VALUES (?, ?, ?, 'tool', 'pending', ?, ?, ?, ?, ?, ?, 1)
        `, [
            checkpointId, runId, Math.max(Number(data.stepIndex) || 0, 0),
            serializeCheckpointState({ toolName, input, inputHash }),
            data.createdAt || getBeijingTimestamp(), operationKey, toolName, inputHash, Boolean(data.idempotent)
        ]);
        return { created: true, replay: false, checkpointId, attempt: 1 };
    });
    if (!result.replay) return result;
    const hydrated = await hydrateCheckpointState(result.state, result.owner, { strict: true });
    if (!Object.hasOwn(hydrated, 'output')) throw recoveryOutputError();
    return { created: false, replay: true, output: hydrated.output, checkpointId: result.checkpointId, attempt: result.attempt };
}

function readToolCheckpoint(operationKey) {
    return queryOne(`SELECT c.run_id, c.state, c.idempotent, r.user_id
        FROM agent_run_checkpoints c JOIN agent_runs r ON r.id = c.run_id
        WHERE c.operation_key = ?`, [String(operationKey)]);
}

// 非幂等操作的最终回执与暂停、取消使用相同的运行锁，避免界面一直要求核对已落库的结果。
async function settleToolCheckpoint(row, operationKey, change) {
    if (!row || row.idempotent === true) return change({ execute });
    return transaction(async trx => {
        const locked = await require('../repositories/agent-verification-candidates').lockRun(trx, row.run_id, row.user_id);
        const changed = await change(trx);
        if (changed) await require('./agent-verification-recovery').advanceReceiptReview(trx, row.run_id, locked, operationKey);
        return changed;
    });
}

async function completeAgentToolCheckpoint(operationKey, output, options = {}) {
    if (!operationKey) return false;
    const row = await readToolCheckpoint(operationKey);
    const current = parseCheckpointState(row?.state);
    let persisted;
    try {
        persisted = await persistCheckpointState(row?.run_id || '', {
            ...current,
            output: output === undefined ? null : output,
            committed: true,
            committedAt: getBeijingTimestamp()
        }, options.user || null);
    } catch (error) {
        const uncertain = {
            ...current,
            committed: true,
            outputUnavailable: true,
            outputStorageError: String(error?.message || '完整输出持久化失败').slice(0, 300),
            committedAt: getBeijingTimestamp()
        };
        await execute(`
            UPDATE agent_run_checkpoints
            SET status = 'uncertain', state = ?, committed_at = ?, created_at = COALESCE(created_at, ?)
            WHERE operation_key = ? AND status = 'pending'
        `, [serializeCheckpointState(uncertain), options.committedAt || getBeijingTimestamp(), options.createdAt || getBeijingTimestamp(), String(operationKey)]);
        throw recoveryOutputError('工具已返回但完整结果无法安全持久化，任务已停止自动恢复。');
    }
    const changed = await settleToolCheckpoint(row, operationKey, db => db.execute(`
        UPDATE agent_run_checkpoints
        SET status = 'completed', state = ?, committed_at = ?, created_at = COALESCE(created_at, ?)
        WHERE operation_key = ? AND status = 'pending'
    `, [persisted.serialized, options.committedAt || getBeijingTimestamp(), options.createdAt || getBeijingTimestamp(), String(operationKey)]));
    if (changed > 0 && persisted.outputRef) await retainCheckpointOutput(persisted.outputRef);
    return changed > 0;
}

async function failAgentToolCheckpoint(operationKey, error, options = {}) {
    if (!operationKey) return false;
    const row = await readToolCheckpoint(operationKey);
    const current = parseCheckpointState(row?.state);
    const outcomeUncertain = options.executionMayHaveOccurred === true && row?.idempotent !== true;
    const next = {
        ...current,
        errorMessage: String(error?.message || error || '工具执行失败').slice(0, 2000),
        errorCode: String(error?.code || '').slice(0, 80),
        committed: outcomeUncertain ? null : false,
        ...(outcomeUncertain ? { outcomeUncertain: true } : {}),
        failedAt: getBeijingTimestamp()
    };
    const changed = await settleToolCheckpoint(outcomeUncertain ? null : row, operationKey, db => db.execute(`
        UPDATE agent_run_checkpoints
        SET status = ?, state = ?, created_at = COALESCE(created_at, ?)
        WHERE operation_key = ? AND status = 'pending'
    `, [outcomeUncertain ? 'uncertain' : 'error', serializeCheckpointState(next), options.createdAt || getBeijingTimestamp(), String(operationKey)]));
    return changed > 0;
}

async function listAgentCheckpoints(runId, options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);
    const rows = await query(`
        SELECT checkpoint_id, run_id, step_index, checkpoint_type, status, state, created_at
        FROM agent_run_checkpoints
        WHERE run_id = ?
        ORDER BY step_index DESC, id DESC
        LIMIT ?
    `, [runId, limit]);
    return await Promise.all(rows.map(async row => {
        const state = parseCheckpointState(row.state);
        const hydrated = options.hydrateOutput === true && options.user
            ? await hydrateCheckpointState(state, options.user)
            : state;
        return { ...row, state: hydrated };
    }));
}

async function listAgentCheckpointsForUser(runId, user, options = {}) {
    const run = await queryOne('SELECT id FROM agent_runs WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [runId, user.id]);
    if (run) await require('./knowledge-run-access').assertRunKnowledgeAccess(runId, user);
    return run ? await listAgentCheckpoints(runId, { ...options, user, hydrateOutput: true }) : null;
}

async function getLatestAgentCheckpoint(runId) {
    const list = await listAgentCheckpoints(runId, { limit: 1 });
    return list[0] || null;
}

async function buildAgentResumeContext(runId) {
    const user = await resolveCheckpointUser(runId);
    const allCheckpoints = (await listAgentCheckpoints(runId, { limit: 80, user, hydrateOutput: true })).reverse();
    const checkpoints = allCheckpoints.filter(item => ['completed', 'success'].includes(String(item.status || '')));
    const observations = checkpoints
        .filter(item => ['tool', 'dag'].includes(item.checkpoint_type))
        .map(item => ({
            step: item.step_index,
            tool: item.state.toolName || '',
            node: item.state.nodeId || '',
            input: item.state.input || {},
            output: item.state.output,
            ...(item.state.toolName === 'tools.describe' ? { describedAt: item.created_at } : {}),
            resumedFromCheckpointId: item.checkpoint_id
        }))
        .slice(-20);
    const recentFailures = allCheckpoints
        .filter(item => item.status === 'error')
        .map(item => ({
            step: item.step_index,
            tool: item.state.toolName || '',
            node: item.state.nodeId || '',
            error: item.state.errorMessage || item.state.output?.error || '执行失败'
        }))
        .slice(-5);
    // 最近窗口可能只剩工具发现和读取。单独保留原工作树与检查目标，恢复后仍需重新核对代码。
    const workspace = new Map();
    for (const { state, status } of allCheckpoints) {
        if (!/^mcp\.0\.workspace\.(?:git_worktree|patch|test|install|git_diff|git_worktree_remove|git_commit|git_sync|git_resolve|analyze|inspect)$/.test(state.toolName)) continue;
        const result = state.output?.structuredContent || state.output;
        const name = state.input?.worktreeName || state.input?.name || result?.worktreeName;
        if (!name) continue;
        const deviceId = result?.workspaceDeviceId || state.input?.deviceId;
        const projectId = result?.workspaceProjectId;
        const key = JSON.stringify([deviceId, projectId, name]);
        if (state.toolName.endsWith('.git_worktree_remove') && result?.removed) { workspace.delete(key); continue; }
        const tree = workspace.get(key) || { worktreeName: name, deviceId, ...(projectId ? { projectId } : {}), checks: {} };
        if (state.toolName.endsWith('.patch') && result?.changed?.length && status === 'completed') {
            tree.changed = [...new Set([...(tree.changed || []), ...result.changed.map(file => file.path)])].slice(-64);
            tree.sourceDigest = result.sourceDigest;
            if (Array.isArray(state.input?.changes)) {
                tree.completedPatches ||= [];
                tree.completedPatches.push(checkpointInputHash(state.input.changes));
            }
            tree.next = '先核对同树 git_diff，已确认的补丁不要重写，补齐缺失的检查。';
        }
        tree.lastTool = state.toolName;
        tree.lastStatus = status;
        const plan = result?.plan || result?.project?.plan;
        if (plan?.steps?.length) tree.plan = plan;
        if (result?.requiresResolution) tree.conflicts = result.conflicts;
        if (result?.remaining) tree.conflicts = result.remaining;
        if (state.toolName.endsWith('.test')) {
            const { command, args, postgres } = state.input;
            tree.checks[checkpointInputHash({ command, args, postgres })] = {
                command, args, postgres, passed: status === 'completed' && result?.result?.passed === true,
                sourceDigest: result?.result?.sourceDigest, exitCode: result?.result?.exitCode,
                kind: result?.result?.diagnostic?.kind, locations: result?.result?.diagnostic?.locations
            };
        }
        workspace.set(key, tree);
    }
    if (workspace.size) {
        if (observations.length === 20) observations.shift();
        observations.push({ tool: 'task.workspace_resume', output: { executed: false,
            message: '请先查看原工作树及差异。未确认的写入须核对现场，不得直接重放。根据上次诊断继续修复，重新检查当前代码。',
            trees: [...workspace.values()].slice(-8).map(tree => ({ ...tree, checks: Object.values(tree.checks).slice(-12) }))
        } });
    }
    const latest = checkpoints[checkpoints.length - 1] || null;
    return {
        sourceRunId: runId,
        latestCheckpointId: latest?.checkpoint_id || '',
        latestStepIndex: Number(latest?.step_index || 0),
        checkpointCount: checkpoints.length,
        observations,
        recentFailures
    };
}

async function summarizeAgentCheckpoints(runId) {
    const row = (await queryOne(`
        SELECT COUNT(*) AS total,
               MAX(step_index) AS latest_step,
               MAX(created_at) AS latest_at,
               SUM(CASE WHEN checkpoint_type = 'tool' THEN 1 ELSE 0 END) AS tool_count,
               SUM(CASE WHEN checkpoint_type = 'dag' THEN 1 ELSE 0 END) AS dag_count
        FROM agent_run_checkpoints WHERE run_id = ?
    `, [runId])) || {};
    return {
        total: Number(row.total || 0),
        latestStep: Number(row.latest_step || 0),
        latestAt: row.latest_at || '',
        toolCount: Number(row.tool_count || 0),
        dagCount: Number(row.dag_count || 0)
    };
}

module.exports = {
    buildAgentResumeContext,
    beginAgentToolCheckpoint,
    checkpointInputHash,
    completeAgentToolCheckpoint,
    failAgentToolCheckpoint,
    getLatestAgentCheckpoint,
    listAgentCheckpoints,
    listAgentCheckpointsForUser,
    parseCheckpointState,
    hydrateCheckpointState,
    recordAgentCheckpoint,
    serializeCheckpointState,
    summarizeAgentCheckpoints
};
