'use strict';
const { resolveChatRequestScope, capabilityAllowedByRequestScope } = require('./chat-request-scope');

const turns = require('../repositories/chat-conversation-turns');
const { sendAgentControlMessage, claimAgentControlMessages, applyAgentControlMessages, acknowledgeAppliedAgentControlMessages } = require('./agent-control');
const { updateAgentRunMetadataWithRetry } = require('./agent-run-metadata-patch');
const { buildAgentResumeContext } = require('./agent-checkpoints');
const { getAgentRunResources } = require('./agent-run-resources');
const { normalizeTaskBudget } = require('./agent-budget');
const { ACTIVE_STATUSES } = require('./agent-validators');
const { prepareContinuationKnowledgeScope, applyContinuationKnowledgeScope } = require('./chat-task-knowledge-scope');

const parseConversationRunMetadata = value => typeof value === 'string' ? JSON.parse(value) : value || {};

async function getConversationTasks(sessionId, userId, { activeOnly = false, includeToolScope = false } = {}) {
    return (await turns.listSessionTasks(sessionId, userId, { activeOnly })).map(run => {
        const metadata = parseConversationRunMetadata(run.metadata);
        return { id: run.id, status: run.status, goal: String(run.goal).slice(0, 1600), conversationTaskId: metadata.conversationTaskId || run.id, active: ACTIVE_STATUSES.has(run.status),
            requestScope: { excludeKnowledge: metadata.capabilityConstraints?.excludeKnowledge === true, excludeWeb: metadata.capabilityConstraints?.excludeWeb === true, excludeData: metadata.capabilityConstraints?.excludeData === true, sourceOnly: metadata.capabilityConstraints?.sourceOnly === true },
            constraints: metadata.taskContract?.constraints || [], businessScope: metadata.taskContract?.businessScope || {}, deliverables: metadata.taskContract?.deliverables || [], acceptance: metadata.taskContract?.acceptance || {},
            requiredCapabilities: metadata.capabilityConstraints?.capabilities || [],
            ...(includeToolScope ? { tool_policy: run.tool_policy, tool_allowlist: run.tool_allowlist, network_policy: run.network_policy } : {}) };
    });
}

async function assertRemainingTaskBudget(run, user, deps = {}) {
    const resources = await (deps.getAgentRunResources || getAgentRunResources)(run.id, user.id);
    const budget = normalizeTaskBudget(parseConversationRunMetadata(run.budget_config));
    const limit = Math.min(budget.max_tokens_total, Number(run.max_token_budget) > 0 ? Number(run.max_token_budget) : Infinity);
    const consumed = Math.max(Number(resources?.tokens_consumed || 0), Number(run.total_tokens || 0));
    if (consumed + Number(resources?.tokens_reserved || 0) >= limit) {
        throw Object.assign(new Error(Number(resources?.tokens_reserved || 0) > 0
            ? '剩余额度已分配给子任务，请在任务详情中查看并继续最新任务。'
            : '本任务累计 Token 预算已用完，请缩小资料范围后重新提问。'), {
            code: 'AGENT_BUDGET_EXCEEDED', category: 'resource', status: 409
        });
    }
}

async function resumeWaitingConversationTask(run, user, deps = {}) {
    await assertRemainingTaskBudget(run, user, deps);
    const controls = await (deps.claimAgentControlMessages || claimAgentControlMessages)(run.id, user);
    if (controls.length) {
        const applied = await (deps.applyAgentControlMessages || applyAgentControlMessages)(run.id, user, controls);
        await (deps.acknowledgeAppliedAgentControlMessages || acknowledgeAppliedAgentControlMessages)(run.id, user, applied);
    }
    const fresh = await (deps.currentExecutionScope || turns.currentExecutionScope)(run.id, user.id);
    if (!fresh || fresh.status !== 'needs_input') return false;
    const revisedMetadata = parseConversationRunMetadata(fresh.metadata);
    if (revisedMetadata.recovery && (revisedMetadata.recovery.version !== 1 || !['resume', 'repair'].includes(revisedMetadata.recovery.action))) {
        throw Object.assign(new Error('请使用任务详情中的核验或回执核对入口。'), { status: 409 });
    }
    const workspaceTarget = revisedMetadata.workspaceTarget &&
        await require('./workspace-project-bindings').requireTarget(user, revisedMetadata.workspaceTarget);
    const resumeContext = await (deps.buildAgentResumeContext || buildAgentResumeContext)(run.id);
    const context = { ...resumeContext, previousStatus: run.status, previousAnswer: String(run.final_answer || '').slice(0, 4000), previousError: run.error_message || '' };
    let changed;
    if (revisedMetadata.verificationPolicy) {
        changed = await require('./agent-verification-recovery').resumeExecutionAfterInput(run, user, revisedMetadata, context, workspaceTarget, deps.recordWorkspaceResume);
    } else {
        if (revisedMetadata.taskTransactionId) {
            await (deps.resumeTaskTransactionAfterInput || require('./agent-task-transactions').resumeTaskTransactionAfterInput)(revisedMetadata.taskTransactionId, user, revisedMetadata.taskContract);
        }
        await (deps.updateMetadata || updateAgentRunMetadataWithRetry)(run.id, current => ({
            ...current,
            ...(workspaceTarget ? { workspaceTarget, approvalGrants: [], approvedTools: [], approvedApprovalKeys: [] } : {}),
            resumeContext: context
        }), { userId: user.id });
        changed = await (deps.requeueWaitingTask || turns.requeueWaitingTask)(run.id, user.id, Number(resumeContext.latestStepIndex || 0));
    }
    if (changed) {
        if (deps.enqueueAgentRun) deps.enqueueAgentRun(run.id, user);
        else require('./agent-runtime').monitoring.getAgentQueue().enqueueRun(run.id);
    }
    return Boolean(changed);
}

async function continueConversationTask({ decision, user, sessionId, userMessageId, instruction, sourceContent = '', routeOverrides = {}, rawKnowledgeOverrides, mcpToolAllowlist = null }, deps = {}) {
    const tasks = await (deps.listSessionTasks || turns.listSessionTasks)(sessionId, user.id);
    const run = tasks.find(item => item.id === decision.continuationOf);
    if (!run) return { continued: false, reason: 'task_not_active' };
    if (!ACTIVE_STATUSES.has(run.status)) return { continued: false, reason: 'task_completed', previousRun: run };
    const metadata = parseConversationRunMetadata(run.metadata);
    const requestScope = resolveChatRequestScope(sourceContent || instruction, { routeOverrides, ...(decision.requestScope || {}),
        sourceOnly: metadata.capabilityConstraints?.sourceOnly === true || decision.requestScope?.sourceOnly === true,
        excludeKnowledge: metadata.capabilityConstraints?.excludeKnowledge === true || decision.requestScope?.excludeKnowledge === true,
        excludeWeb: metadata.capabilityConstraints?.excludeWeb === true || decision.requestScope?.excludeWeb === true,
        excludeData: metadata.capabilityConstraints?.excludeData === true || decision.requestScope?.excludeData === true });
    const knowledgeSelection = await prepareContinuationKnowledgeScope({ decision, routeOverrides, rawKnowledgeOverrides, requestScope, run, user, sessionId, userMessageId }, deps);
    const revisedSelection = Array.isArray(routeOverrides.tools) && routeOverrides.tools.length > 0;
    const excluded = routeOverrides.excludeTools === true;
    const selectedNames = revisedSelection ? routeOverrides.tools : metadata.chatBridge?.selectedTools || [];
    const keepSelectedTools = !excluded && (revisedSelection || (decision.routing?.tools !== 'none' && metadata.capabilityConstraints?.capabilities?.length > 0
        && metadata.routeCorrection?.routeOverrides?.excludeTools !== true));
    const selection = keepSelectedTools && selectedNames.length
        ? await (deps.resolveChatSelectedTools || require('./chat-selected-tools').resolveChatSelectedTools)(user,
            { ...routeOverrides, tools: selectedNames }, revisedSelection ? mcpToolAllowlist : metadata.chatBridge.mcpToolAllowlist)
        : { names: [], tools: [], origins: [], ports: [] };
    const reviseScope = revisedSelection || excluded;
    const idempotencyKey = `chat:${sessionId}:${userMessageId}`;
    const newFormats = require('./task-display-title').requestedDeliveryFormats(instruction);
    const previousFormats = metadata.taskContract?.acceptance?.requiredFormats || [];
    const requiredFormats = newFormats.length ? [...new Set([...previousFormats, ...newFormats])] : previousFormats;
    const taskContractPatch = { goal: decision.objective || run.goal, constraints: decision.constraints || [], businessScope: decision.businessScope || metadata.taskContract?.businessScope || {}, deliverables: decision.deliverables || [],
        acceptance: { ...decision.acceptance, ...(requiredFormats.length ? { requiredFormats } : {}), requireSemanticVerification: true,
            requireCompleteSource: metadata.taskContract?.acceptance?.requireCompleteSource === true || sourceContent.length > 12000 }, authorizationRef: `user_message:${userMessageId}` };
    const updatedMetadata = await (deps.updateMetadata || updateAgentRunMetadataWithRetry)(run.id, current => {
        if (reviseScope && Number(current.chatToolScope?.sourceMessageId || 0) > Number(userMessageId)) throw new Error('工具范围已由更新的消息修改，请重新确认当前任务。');
        const revised = {
        ...current,
        conversationTaskId: current.conversationTaskId || run.id,
        ...(reviseScope ? {
            chatBridge: { ...current.chatBridge, selectedTools: selection.names, selectedExecutionTools: selection.executionNames || selection.names, mcpToolAllowlist, mcpEnabled: !excluded },
            routeCorrection: { kind: 'tool_selection', sourceMessageId: userMessageId, routeOverrides },
            chatToolScope: { sourceMessageId: userMessageId, toolPolicy: excluded ? 'builtin_only' : 'all',
                toolAllowlist: excluded ? ['chat.read_source'] : [...(selection.executionNames || selection.names), 'chat.read_source'],
                networkPolicy: { enabled: !excluded, allowed_origins: selection.origins, allowed_ports: selection.ports, allow_redirect: false } }
        } : {}),
        requiredSourceMessages: [...new Set([...(current.requiredSourceMessages || []), ...(sourceContent.length > 12000 ? [userMessageId] : [])])],
        ...(current.capabilityConstraints?.present === true && Array.isArray(decision.requiredCapabilities) ? { capabilityConstraints: { ...current.capabilityConstraints,
            requireSourceBeforeTools: current.capabilityConstraints.requireSourceBeforeTools === true || decision.inputContext?.complete === false || sourceContent.length > 12000,
            capabilities: [...new Set([...(excluded ? [] : decision.requiredCapabilities), ...(current.chatBridge ? ['conversation.read_source'] : []),
                ...(!excluded && (revisedSelection || (current.capabilityConstraints?.capabilities?.length > 0 && current.routeCorrection?.routeOverrides?.excludeTools !== true
                    && JSON.stringify(current.chatBridge?.selectedTools || []) === JSON.stringify(selectedNames)))
                    ? selection.tools.flatMap(tool => tool.capabilities || []) : [])])].filter(capability => capabilityAllowedByRequestScope(capability, requestScope)),
            ...(requestScope.excludeKnowledge ? { excludeKnowledge: true } : {}), ...(requestScope.excludeWeb ? { excludeWeb: true } : {}),
            ...(requestScope.excludeData ? { excludeData: true } : {}),
            ...(requestScope.sourceOnly ? { sourceOnly: true } : {}),
            authorizationRef: `user_message:${userMessageId}`, sourceMessageId: userMessageId } } : {}),
        ...(requestScope.excludeKnowledge ? { chatBridge: { ...(reviseScope ? { ...current.chatBridge, selectedTools: selection.names, selectedExecutionTools: selection.executionNames || selection.names, mcpToolAllowlist, mcpEnabled: !excluded } : current.chatBridge), ragEnabled: false, ragContext: '' } } : {}),
        conversationMessageIds: [...new Set([...(current.conversationMessageIds || []), userMessageId])].slice(-100)
        };
        return applyContinuationKnowledgeScope(revised, knowledgeSelection, { run, userMessageId });
    }, { userId: user.id, updateToolScope: reviseScope || Boolean(knowledgeSelection) });
    if (updatedMetadata === null) throw new Error('当前任务已不可用，请刷新任务后重试。');
    await (deps.sendAgentControlMessage || sendAgentControlMessage)({ user, toRunId: run.id, type: 'steer', idempotencyKey, payload: { instruction, source: 'chat', sourceMessageId: userMessageId, taskContractPatch,
        ...(knowledgeSelection ? { knowledgeScope: updatedMetadata?.chatKnowledgeScope?.scope || knowledgeSelection.scope } : {}) } });
    if (run.status === 'needs_input') {
        await resumeWaitingConversationTask(run, user, deps);
    }
    return { continued: true, run, conversationTaskId: metadata.conversationTaskId || run.id, pendingApproval: /approval|commit/.test(run.status) };
}

module.exports = { assertRemainingTaskBudget, getConversationTasks, continueConversationTask, resumeWaitingConversationTask };
