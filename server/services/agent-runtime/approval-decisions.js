'use strict';

const { assertApprovalBinding } = require('./approvals');
const { approvalExpiryMs } = require('../agent-approval-grants');

// 审批决定先以参数绑定的比较更新认领，避免并发决定重复放行。
function createApprovalDecision({ getRunForUser, getRunMetadata, getBeijingTimestamp, updateRunCas,
    insertStep, listSteps, recordAgentEvent, createAgentNotification, getAgentRunTitle,
    approvalInputHash, buildAgentResumeContext, enqueueAgentRun }) {
    async function approveAgentTool(runId, user, approve = true, expected = null) {
        const run = await getRunForUser(runId, user);
        if (!run) return null;
        if (run.status !== 'approval_required') return run;
        const metadata = getRunMetadata(run);
        const pending = metadata.pendingApproval || {};
        if (!expected || typeof expected.inputHash !== 'string' || !expected.inputHash || typeof expected.key !== 'string'
            || typeof expected.requestedAt !== 'string') {
            throw Object.assign(new Error('请刷新任务后核对本次审批请求。'), { status: 409, code: 'AGENT_APPROVAL_STALE' });
        }
        assertApprovalBinding(pending, expected, approve);
        if (approve && pending.singleUse && (!pending.binding || pending.revision !== metadata.taskContract?.revision)) {
            throw Object.assign(new Error('本次任务要求已改变，请重新确认操作。'), { status: 409, code: 'AGENT_APPROVAL_STALE' });
        }
        if (approve && /^mcp\.0\.workspace\./.test(pending.tool)) {
            const projects = require('../workspace-project-bindings');
            if (metadata.workspaceTarget) {
                const active = await projects.requireTarget(user, metadata.workspaceTarget);
                if (metadata.workspaceTarget.activationId && metadata.workspaceTarget.activationId !== active.activationId) {
                    throw Object.assign(new Error('审批期间项目授权已变化，请拒绝原操作后重新发起。'), { code: 'AGENT_APPROVAL_STALE', status: 409 });
                }
            } else await projects.assertEnabled();
        }
        const now = getBeijingTimestamp();
        if (!approve) {
            const changed = await updateRunCas(runId, ['approval_required'], {
                status: 'cancelled',
                error_message: `用户拒绝工具审批：${pending.tool || '-'}`,
                cancelled_at: now,
                completed_at: now,
                updated_at: now,
                metadata: JSON.stringify({ pendingApproval: null })
            }, { mergeMetadata: true, approvalBinding: pending });
            if (!changed) {
                const current = await getRunForUser(runId, user);
                if (current?.status === 'approval_required') throw Object.assign(new Error('授权请求已变化，请查看最新操作后重新决定。'), { status: 409, code: 'AGENT_APPROVAL_STALE' });
                return current;
            }
            await insertStep(runId, (await listSteps(runId)).length + 1, {
                type: 'approval',
                title: '用户拒绝了本次操作授权',
                toolName: pending.tool || '',
                output: { status: 'rejected' }
            });
            try {
                await recordAgentEvent({
                    runId,
                    userId: user.id,
                    type: 'approval.rejected',
                    payload: { tool: pending.tool || '', key: pending.key || '' },
                    eventKey: `approval:${pending.key || pending.tool || 'unknown'}:rejected`
                });
            } catch (_) {}
            await createAgentNotification(user.id, runId, 'cancelled', '审批未通过', pending.tool || getAgentRunTitle(run));
            return await getRunForUser(runId, user);
        }
        const approvedTools = new Set(Array.isArray(metadata.approvedTools) ? metadata.approvedTools : []);
        const approvedApprovalKeys = new Set(Array.isArray(metadata.approvedApprovalKeys) ? metadata.approvedApprovalKeys : []);
        if (pending.key) approvedApprovalKeys.add(pending.key);
        else if (pending.tool) approvedTools.add(pending.tool);
        const rememberForRun = Boolean(expected?.rememberForRun) && !pending.singleUse && !/^mcp\.0\.(?:browser|blender)\./.test(pending.tool);
        const approvalGrant = {
            tool: pending.tool || '',
            key: pending.key || '',
            inputHash: pending.inputHash || approvalInputHash(pending.input || {}),
            hashVersion: pending.hashVersion || 1,
            ...(pending.binding ? { binding: pending.binding } : {}),
            rememberForRun,
            ...(pending.singleUse ? { singleUse: true, revision: pending.revision } : {}),
            grantedAt: now,
            expiresAt: pending.expiresAt || getBeijingTimestamp(new Date(Date.now() + (rememberForRun ? 60 * 60 * 1000 : 15 * 60 * 1000)))
        };
        const approvalGrants = Array.isArray(metadata.approvalGrants)
            ? metadata.approvalGrants.filter(item => item && !item.consumedAt && approvalExpiryMs(item.expiresAt) > Date.now()
                && !(item.tool === pending.tool && String(item.key || '') === String(pending.key || '')))
            : [];
        approvalGrants.push(approvalGrant);
        const resumeContext = await buildAgentResumeContext(runId);
        const allowReads = Boolean(expected?.allowProjectReads === true && metadata.workspaceTurn?.version === 1
            && pending.projectRead && pending.singleUse
            && require('../workspace-turn-policy').permitted(metadata, pending.tool, pending.input)
            && !require('../local-workspace-connector-tools').requiresWorkspaceGrant(pending.tool));
        const approvalPatch = {
            ...(allowReads ? { workspaceReadConsent: { runId, actorId: Number(user.id), revision: pending.revision,
                activationId: metadata.workspaceTarget.activationId, expiresAt: pending.expiresAt } } : {}),
            pendingApproval: null,
            approvalGrants,
            approvedTools: [...approvedTools],
            approvedApprovalKeys: [...approvedApprovalKeys],
            resumeContext: {
                ...resumeContext,
                previousStatus: run.status,
                approvedTool: pending.tool || '',
                ...((metadata.workspaceTurn || metadata.taskDraft?.source === 'chat_task_draft') && pending.binding && /^mcp\.0\.(?:workspace|browser|blender)\./.test(pending.tool)
                    ? { approvedWorkspaceInput: pending.input } : {}),
                approvedInputHash: approvalGrant.inputHash,
                approvedApprovalKey: approvalGrant.key,
                approvalHashVersion: approvalGrant.hashVersion
            }
        };
        const changed = await updateRunCas(runId, ['approval_required'], {
            status: 'queued',
            error_message: '',
            resume_from_step: Number(resumeContext.latestStepIndex || run.resume_from_step || 0) || 0,
            updated_at: now,
            metadata: JSON.stringify(approvalPatch)
        }, { mergeMetadata: true, approvalBinding: pending });
        if (!changed) {
            const current = await getRunForUser(runId, user);
            if (current?.status === 'approval_required') throw Object.assign(new Error('授权请求已变化，请查看最新操作后重新确认。'), { status: 409, code: 'AGENT_APPROVAL_STALE' });
            return current;
        }
        await insertStep(runId, (await listSteps(runId)).length + 1, {
            type: 'approval',
            title: '用户允许了本次操作',
            toolName: pending.tool || '',
            output: { status: 'approved', tool: pending.tool || '' }
        });
        try {
            await recordAgentEvent({
                runId,
                userId: user.id,
                type: 'approval.granted',
                payload: { tool: pending.tool || '', key: pending.key || '', inputHash: approvalGrant.inputHash, ...(allowReads ? { allowProjectReads: true } : {}) },
                eventKey: `approval:${pending.key || pending.tool || 'unknown'}:granted:${approvalGrant.inputHash}`
            });
        } catch (_) {}
        enqueueAgentRun(runId, user);
        return await getRunForUser(runId, user);
    }
    return approveAgentTool;
}

module.exports = { createApprovalDecision };
