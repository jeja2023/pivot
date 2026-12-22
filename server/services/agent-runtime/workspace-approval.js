'use strict';

const { approvalInputHash, approvalExpiryMs, findApprovalGrant } = require('../agent-approval-grants');

// 审批结束会重建运行时。仅恢复本次审批的精确操作，重新检查工具目录和授权，不能由模型重写已确认输入。
async function approvedWorkspacePlan({ run, user, resume, toolList, state, signal, budget }, deps = {}) {
    const { approvedTool: name, approvedWorkspaceInput: input, approvedApprovalKey: key } = resume || {};
    if (!input || !key || resume.sourceRunId !== run.id || resume.previousStatus !== 'approval_required'
        || !/^mcp\.0\.(?:workspace|browser|blender)\./.test(name) || !toolList.some(tool => tool.name === name &&
            (tool.localWorkspaceConnector || tool.localBrowserConnector || /^mcp\.0\.blender\./.test(name)))) return null;
    const grant = findApprovalGrant(run, name, key, input);
    if (!grant?.binding || grant.key !== key || grant.inputHash !== approvalInputHash(input)
        || grant.binding.runId !== run.id || grant.binding.actorId !== Number(user.id)) return null;
    const metadata = require('./metadata').getRunMetadata(run);
    if (metadata.workspaceTurn) {
        if (!require('../workspace-turn-policy').permitted(metadata, name, input)) return null;
        return { action: 'tool', tool: name, input, thought: '按已批准的本机操作参数继续执行' };
    }
    // 规划目录对审批字段有展示归一化。绑定必须由 resolveProgressiveExecution 后的
    // maybePauseForApproval 与工具入口用同一份实时业务契约校验，变化时重新审批。
    budget?.consumeTool?.({ name: 'tools.describe', risk_level: 1 });
    const describe = deps.describe || require('../agent-tool-descriptions').describeAuthorizedTools;
    const [current] = await describe([{ toolName: name }], user, { run, toolDiscoveryState: state, signal });
    if (current?.toolRef?.toolName !== name || current.referenceRefresh) return null;
    // 只恢复同一运行中仍有效、同一类本机应用的契约。实际执行仍走实时目录与逐项审批。
    const family = name.slice(0, name.lastIndexOf('.') + 1);
    const { toolRef } = require('../tool-discovery');
    const { rememberSearch, rememberDescription, referenceKey } = require('../agent-tool-progressive-discovery');
    for (const entry of resume.observations || []) {
        if (entry.tool !== 'tools.describe' || !entry.resumedFromCheckpointId || entry.error) continue;
        const expires = approvalExpiryMs(entry.describedAt) + state.ttlMs;
        const now = state.now();
        if (!Number.isFinite(expires) || expires <= now || expires > now + state.ttlMs) continue;
        const items = entry.output?.type === 'tools_descriptions' ? entry.output.descriptions : [entry.output];
        for (const item of Array.isArray(items) ? items : []) {
            const ref = item?.toolRef;
            if (!ref?.definitionDigest || ref.toolName === name || !String(ref.toolName || '').startsWith(family)) continue;
            const tool = toolList.find(candidate => candidate.name === ref.toolName && (candidate.localWorkspaceConnector || candidate.localBrowserConnector || candidate.serverType === 'blender'));
            if (!tool || approvalInputHash(toolRef(tool)) !== approvalInputHash(ref)) continue;
            rememberSearch(state, { candidates: [{ toolRef: ref }] });
            state.searchExpiry.set(referenceKey(ref), expires);
            rememberDescription(state, ref, item);
        }
    }
    return { action: 'tool', tool: 'tools.execute', input: { toolRef: current.toolRef, input }, thought: '按已批准的本机操作参数继续执行' };
}

async function consumeApprovedPlan(runId, setRunMetadata, context, hasControls, options) {
    // 先移除自动续行标记。中断后须核对原检查点，不能凭旧审批再次执行。
    const { approvedWorkspaceInput, ...remaining } = context;
    await setRunMetadata(runId, { resumeContext: remaining });
    return !hasControls && approvedWorkspaceInput ? approvedWorkspacePlan(options) : null;
}

module.exports = { approvedWorkspacePlan, consumeApprovedPlan };
