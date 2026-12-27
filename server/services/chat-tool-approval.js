'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const decisions = require('../repositories/chat-tool-approvals');
const { captureToolApprovalBinding } = require('./tool-approval-binding');
const { approvalInputHash } = require('./agent-approval-grants');
const { recordToolInvocationEvent } = require('./tool-invocation-events');
const { redactSecrets } = require('../security');
const { riskName } = require('./mcp-tool-risk');
const { normalizeRole } = require('../permissions');

const TTL_MS = 120000;
const messages = {
    CHAT_TOOL_REJECTED: '已拒绝本次调用，工具未执行。',
    CHAT_TOOL_EXPIRED: '本次审批已超时，工具未执行。如需继续，请重新发起请求。',
    CHAT_TOOL_UNAVAILABLE: '无法核对当前审批，工具未执行。请刷新对话后重试。',
    CHAT_TOOL_REVIEW_LIMIT: '这次操作的参数过长，无法完整核对。请缩小输入范围后重试，或通过工作流处理。',
    AGENT_APPROVAL_STALE: '工具、权限或连接已变化，原审批已失效。请重新发起请求。',
    AGENT_APPROVAL_REQUIRED: '当前工具需要审批。请在支持单次审批的普通对话中重新发起，或通过工作流审批。',
    CHAT_LOCAL_TASK_REQUIRED: '这项本机操作需要设备授权，请在任务模式中发起并确认。'
};

function approvalFailure(code) {
    return Object.assign(new Error(messages[code]), { code, category: 'policy', status: 409 });
}

function approvalMessage(error) {
    if (error?.code === 'TOOL_POLICY_DENIED') {
        const reasons = error.details?.reasonCodes || [];
        if (reasons.includes('capability_denied')) return '该工具已停用或你已无权使用，请在工具库核对权限。';
        if (reasons.includes('conversation_readonly_scope')) return '本轮只允许自动只读查询。请通过 @ 明确选择工具并重新发起。';
        if (reasons.includes('network_denied')) return '网络策略不允许这次访问，请核对工具地址和允许范围。';
        if (reasons.includes('sandbox_denied')) return '本次操作需要受控沙箱，请检查沙箱是否可用。';
        return '当前策略不允许这次调用，请核对工具权限和调用范围。';
    }
    if (error?.code === 'AGENT_APPROVAL_REQUIRED' && error.details?.tool?.approvalReason) {
        return `${error.details.tool.approvalReason}。${messages.AGENT_APPROVAL_REQUIRED}`;
    }
    return Object.hasOwn(messages, error?.code) ? messages[error.code] : '';
}

function preview(input) {
    const text = JSON.stringify(redactSecrets(input), null, 2);
    if (Buffer.byteLength(text) > 512 * 1024 || text.includes('[超限内容已省略]') || text.includes('"已省略内容":')) {
        throw approvalFailure('CHAT_TOOL_REVIEW_LIMIT');
    }
    return text;
}

function createChatApproval({ turn, user, signal, writeSse }) {
    if (!turn?.lease_token || turn.resumable || Number(turn.user_id) !== Number(user.id)) return null;
    return {
        sessionId: turn.session_id,
        newKey: () => 'cta_' + randomUUID(),
        async request({ key, pending, run, input, trace, stepId }) {
            const { tool } = pending;
            const inputPreview = preview(pending.input);
            const binding = await captureToolApprovalBinding(run, tool, input, user);
            if (!binding.endpointDigest || String(binding.releaseId || '') !== String(pending.releaseId || '')
                || binding.definitionDigest !== (pending.definitionDigest || '')
                || String(binding.connectionId || '') !== String(pending.connectionId || '')) throw approvalFailure('AGENT_APPROVAL_STALE');
            const governanceHash = approvalInputHash(tool.governance || {});
            const opened = await decisions.open(turn, key, TTL_MS);
            if (!opened) throw approvalFailure('CHAT_TOOL_UNAVAILABLE');
            const expiresAt = opened.approval.expiresAt;
            let decision = 'cancelled';
            try {
                signal.throwIfAborted();
                writeSse(JSON.stringify({ type: 'mcp_approval_required', ...trace, key, requestId: turn.request_key,
                    expiresAt, ttlMs: TTL_MS, riskLevel: riskName(tool.risk_level), reason: tool.approvalReason || '工具契约要求人工确认',
                    sideEffect: Boolean(tool.side_effect), network: Boolean(tool.network), inputPreview,
                    connectionId: binding.connectionId, serverName: tool.serverName || trace.serverName }));
                for (;;) {
                    await delay(500, null, { signal });
                    const row = await decisions.read(turn, key);
                    signal.throwIfAborted();
                    if (!row || normalizeRole(row.role) !== normalizeRole(user.role) || String(row.unit || '') !== String(user.unit || '')
                        || row.username !== user.username || Number(row.token_version || 0) !== Number(user.token_version || 0)) {
                        decision = 'stale';
                        throw approvalFailure('AGENT_APPROVAL_STALE');
                    }
                    if (row.status === 'pending') {
                        if (row.expired || Date.parse(expiresAt) <= Date.now()) {
                            decision = 'expired';
                            throw approvalFailure('CHAT_TOOL_EXPIRED');
                        }
                        continue;
                    }
                    if (row.status !== 'approved') {
                        decision = 'rejected';
                        throw approvalFailure('CHAT_TOOL_REJECTED');
                    }
                    if (row.expired) {
                        decision = 'expired';
                        throw approvalFailure('CHAT_TOOL_EXPIRED');
                    }
                    decision = 'approved';
                    // 批准已发生在有效期内时给予独立短执行窗（30 秒），消除最后 500ms 批准成功却拒执行的边界竞态。
                    const grantExpiresAt = new Date(Math.max(Date.parse(expiresAt) || 0, Date.now() + 30000)).toISOString();
                    return { key, tool: tool.name, binding, inputHash: binding.inputHash, hashVersion: 2,
                        governanceHash, expiresAt: grantExpiresAt, singleUse: true };
                }
            } finally {
                const closed = await decisions.close(turn, key, decision === 'approved');
                if (!closed && decision === 'approved') decision = 'stale';
                await recordToolInvocationEvent({ actorId: user.id, sessionId: turn.session_id, stepId, serverId: tool.serverId,
                    toolName: tool.name, approvalId: key, source: 'chat', policyDecision: decision === 'approved' ? 'allow' : 'denied',
                    status: 'approval_' + decision, reasonCodes: ['chat_approval_' + decision], input, releaseId: binding.releaseId,
                    definitionDigest: binding.definitionDigest, connectionAccountId: binding.connectionId });
                writeSse(JSON.stringify({ type: 'mcp_approval_resolved', key, decision }));
                if (!closed && decision === 'stale') throw approvalFailure('AGENT_APPROVAL_STALE');
            }
        }
    };
}

module.exports = { createChatApproval, approvalMessage, approvalFailure };
