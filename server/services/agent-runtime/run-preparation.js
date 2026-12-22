'use strict';

const { answerVerificationRun } = require('./model-escalation');
const { prepareProgressiveToolDiscovery } = require('./progressive-tool-discovery');
const { filterRunToolCatalog } = require('../agent-tool-discovery-scope');

function createRunPreparation(deps = {}) {
    const { formatToolList, listToolReliability, selectToolOrder, setRunMetadata, logger, verifyAgentOutcome } = deps;
    async function prepareChatMessages(run, user, metadata) {
        const history = Array.isArray(metadata.chatHistory) ? metadata.chatHistory : [];
        const current = metadata.chatBridge?.currentMessage || null;
        const messages = { plannerChatHistory: history, plannerCurrentMessage: current };
        if (metadata.workspaceTurn || !metadata.chatBridge || ['ocr', 'pdf-tools', 'blender'].includes(metadata.chatBridge.application)
            || !run.session_id || !user?.id) return messages;
        try {
            const source = current ? [...history, current] : [...history];
            const vision = deps.limitVisionImages(await deps.buildVisionHistory(source, 'http://pivot-agent.local', user.id, run.session_id));
            if (current) messages.plannerCurrentMessage = vision.pop() || current;
            messages.plannerChatHistory = vision;
        } catch (error) {
            logger.warn({ runId: run.id, err: error.message }, '普通聊天 Agent 图片上下文转换失败，已使用文本上下文');
        }
        return messages;
    }
    async function prepareTools({ runId, user, run, runtimeMetadata, chatBridge }) {
        let toolList = await formatToolList(user, { toolPolicy: run.tool_policy, toolAllowlist: run.tool_allowlist, preserveDiscoveryTools: true });
        toolList = filterRunToolCatalog(toolList, { ...run, metadata: { ...runtimeMetadata, ...(chatBridge ? { chatBridge } : {}) } }, user);
        if (runtimeMetadata.workspaceTurn) {
            const target = runtimeMetadata.workspaceTarget;
            await require('../workspace-project-bindings').requireTarget(user, target);
            const direct = toolList.filter(tool => tool.localWorkspaceConnector &&
                require('../workspace-turn-policy').permitted(runtimeMetadata, tool.name, {}, true));
            if (!direct.length) throw require('../workspace-project-bindings').changed();
            return { toolList: direct, plannerToolList: direct, toolDiscoveryState: null,
                progressivePlannerToolNames: new Set(direct.map(tool => tool.name)) };
        }
        try {
            const reliability = await listToolReliability(user, { days: 30, persist: false });
            toolList = selectToolOrder(toolList, reliability.signals);
            await setRunMetadata(runId, { toolReliabilityWindow: { days: reliability.days, minSampleCount: reliability.minSampleCount, signals: reliability.signals.slice(0, 100) } });
        } catch (reliabilityError) {
            logger.warn({ runId, err: reliabilityError.message }, '工具可靠性信号加载失败，继续固定排序');
        }
        const { plannerToolList, toolDiscoveryState, plannerToolNames: progressivePlannerToolNames } = prepareProgressiveToolDiscovery(toolList, {
            directWorkspaceTools: Boolean(runtimeMetadata?.workspaceTarget),
            user,
            toolPolicy: run.tool_policy,
            toolAllowlist: run.tool_allowlist
        });
        return { toolList, plannerToolList, toolDiscoveryState, progressivePlannerToolNames };
    }
    function buildPlannerContext({ chatBridge, plannerChatHistory, plannerCurrentMessage, longTermMemoryContext, runtimeMetadata, taskWorkingState }) {
        const context = { longTermMemoryContext, agentProfileContext: runtimeMetadata.agentProfileContext || '', feedbackSignals: runtimeMetadata.feedbackSignals || null,
            ...require('../agent-skill-contract').skillPromptContext(runtimeMetadata),
            executionGuidance: require('../agent-verification-policy').executionGuidance(runtimeMetadata),
            projectContextPack: runtimeMetadata.projectContextPack || null, taskWorkingState };
        return chatBridge ? { ...context, chatHistory: plannerChatHistory, chatAgent: { ...chatBridge, memoryContext: longTermMemoryContext, currentMessage: plannerCurrentMessage } } : context;
    }
    function createOutcomeVerifier({ runId, run, user, getTaskContract, getObservations, signal, budget }) {
        return async (answer, partial = false, reason = '', repairOptions = null, answerModel = null) => await budget.withFinalization(() => verifyAgentOutcome({
            runId, run: answerVerificationRun(run, answerModel), user, taskContract: getTaskContract(), answer,
            observations: getObservations(), partial, reason, signal, budget, repairOptions
        }));
    }
    return { prepareChatMessages, prepareTools, buildPlannerContext, createOutcomeVerifier };
}

module.exports = { createRunPreparation };

