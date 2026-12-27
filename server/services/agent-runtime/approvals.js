const { evaluateToolPolicy } = require('../agent-policy');
const { approvalInputHash, approvalExpiryMs, findApprovalGrant, resolveApprovalKey } = require('../agent-approval-grants');

function assertApprovalBinding(pending = {}, expected = null, approve = true) {
    if (!pending.tool) throw Object.assign(new Error('授权请求已变化，请刷新任务后重新确认。'), { status: 409, code: 'AGENT_APPROVAL_STALE' });
    if (expected && (typeof expected.inputHash !== 'string' || expected.inputHash !== (pending.inputHash || approvalInputHash(pending.input || {}))
        || String(expected.key || '') !== String(pending.key || '')
        || String(expected.requestedAt || '') !== String(pending.requestedAt || ''))) {
        throw Object.assign(new Error('操作目标或参数已经变化，请查看最新请求后重新确认。'), { status: 409, code: 'AGENT_APPROVAL_STALE' });
    }
    const expiry = String(pending.expiresAt || '');
    const expiresAt = approvalExpiryMs(expiry);
    if (approve && expiry && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) {
        throw Object.assign(new Error('本次授权请求已过期，请刷新任务后重新确认。'), { status: 409, code: 'AGENT_APPROVAL_EXPIRED' });
    }
}

function createApprovalHelpers({
    getRunMetadata,
    normalizeApprovalPolicy,
    getTimestamp,
    setRunMetadata,
    updateRun,
    insertStep,
    listSteps,
    createAgentNotification,
    recordAgentEvent = null
}) {
    function isApprovalGranted(run, toolName, approvalKey = '', input = {}) {
        return Boolean(findApprovalGrant({ ...run, metadata: getRunMetadata(run) }, toolName, approvalKey, input));
    }

    function shouldPauseForApproval(run, tool, approvalKey = '', input = {}) {
        if (!tool || isApprovalGranted(run, tool.name, approvalKey, input)) return false;
        const approvalPolicy = normalizeApprovalPolicy ? normalizeApprovalPolicy(run.approval_policy || run.approvalPolicy) : run.approval_policy;
        return evaluateToolPolicy({ run: { ...run, approval_policy: approvalPolicy }, tool, input, user: { id: run.user_id } }).decision === 'require_approval';
    }

    async function maybePauseForApproval(run, tool, input, approvalKey = '') {
        const scopedKey = resolveApprovalKey(run, tool.name, input, String(approvalKey || '').trim());
        let stale = false;
        try { await require('../tool-approval-binding').assertToolApprovalCurrent({ run, tool, input, user: { id: run.user_id }, key: scopedKey }); }
        catch (error) { if (error.code === 'AGENT_APPROVAL_STALE') stale = true; else throw error; }
        if (!stale && !shouldPauseForApproval(run, tool, scopedKey, input)) return false;
        const user = { id: run.user_id };
        const binding = await require('../tool-approval-binding').captureToolApprovalBinding(run, tool, input, user);
        const singleUse = getRunMetadata(run).verificationPolicy?.version === 1 &&
            require('../agent-verification-policy').operationLevel(tool, input) === 'L4';
        const review = singleUse ? { allowed: false } : await require('../chat-action-review').reviewChatAction({ run, tool, input, user });
        if (review.allowed) {
            const { updateAgentRunMetadataWithRetry } = require('../agent-run-metadata-patch');
            const grant = { tool: tool.name, key: scopedKey, inputHash: approvalInputHash(input), hashVersion: 2, binding,
                expiresAt: getTimestamp(new Date(Date.now() + 2 * 60 * 1000)), source: 'independent_readonly_review', reviewer: review.reviewer };
            const nextMetadata = await updateAgentRunMetadataWithRetry(run.id, current => ({ ...current, approvalGrants: [...(current.approvalGrants || []), grant].slice(-100) }), { userId: run.user_id });
            run.metadata = nextMetadata;
            await recordAgentEvent?.({ runId: run.id, userId: run.user_id, type: 'approval.auto_reviewed', payload: { tool: tool.name, key: scopedKey, inputHash: grant.inputHash, reviewer: review.reviewer }, eventKey: `auto-review:${scopedKey}:${grant.inputHash}` });
            return false;
        }
        const now = getTimestamp();
        await setRunMetadata(run.id, {
            pendingApproval: {
                ...(singleUse ? { singleUse, revision: getRunMetadata(run).taskContract?.revision } : {}),
                tool: tool.name,
                key: scopedKey,
                title: tool.title || tool.name,
                requestedAt: now,
                expiresAt: getTimestamp(new Date(Date.now() + 15 * 60 * 1000)),
                inputHash: approvalInputHash(input),
                hashVersion: 2,
                binding,
                input
            }
        });
        await updateRun(run.id, {
            status: 'approval_required',
            error_message: `工具需要审批：${tool.title || tool.name}`,
            updated_at: now,
            last_heartbeat_at: now
        });
        const steps = await listSteps(run.id);
        await insertStep(run.id, (steps || []).length + 1, {
            type: 'approval',
            title: `等待工具审批：${tool.title || tool.name}`,
            toolName: tool.name,
            input,
            output: { status: 'approval_required', tool: tool.name, key: scopedKey }
        });
        try {
            await recordAgentEvent?.({
                runId: run.id,
                userId: run.user_id,
                type: 'approval.requested',
                payload: {
                    tool: tool.name,
                    key: scopedKey,
                    inputHash: approvalInputHash(input),
                    riskLevel: Number(tool.risk_level || tool.riskLevel || 0) || 0
                },
                eventKey: `approval:${scopedKey}:${approvalInputHash(input)}`
            });
        } catch (_) {}
        await createAgentNotification(run.user_id, run.id, 'approval', '任务需要审批', tool.title || tool.name);
        return true;
    }

    return { approvalInputHash, isApprovalGranted, shouldPauseForApproval, maybePauseForApproval };
}

function buildRecoveredPendingApproval(pending = {}, { now, parseJsonObject, getTimestamp } = {}) {
    const checkpointState = typeof parseJsonObject === 'function' ? parseJsonObject(pending.state, {}) : {};
    const hasCheckpointInput = Object.prototype.hasOwnProperty.call(checkpointState, 'input')
        && checkpointState.input !== undefined;
    const pendingInput = hasCheckpointInput && checkpointState.input && typeof checkpointState.input === 'object'
        ? checkpointState.input
        : {};
    const pendingKey = String(pending.operation_key || pending.tool_name || '').trim();
    // 优先按真实工具入参计算与审批决策一致的 v2 输入摘要，确保用户批准恢复后能匹配后续执行授权、不再卡死。
    const pendingInputHash = hasCheckpointInput
        ? approvalInputHash(pendingInput)
        : (String(pending.input_hash || checkpointState.inputHash || '').trim() || approvalInputHash(pendingInput));
    const timestamp = typeof getTimestamp === 'function' ? getTimestamp : () => now;
    return {
        tool: pending.tool_name,
        key: pendingKey,
        title: pending.tool_name,
        operationKey: pending.operation_key,
        input: pendingInput,
        inputHash: pendingInputHash,
        hashVersion: 2,
        requestedAt: now,
        expiresAt: timestamp(new Date(Date.now() + 24 * 60 * 60 * 1000)),
        recovery: true
    };
}

module.exports = { approvalInputHash, assertApprovalBinding, buildRecoveredPendingApproval, createApprovalHelpers };
