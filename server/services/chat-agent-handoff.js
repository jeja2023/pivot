'use strict';

const crypto = require('crypto');
const { requestedDeliveryFormats } = require('./task-display-title');
const { APPLICATIONS, assertChatApplicationEnabled } = require('./chat-application-intent');
const { resolveChatRequestScope, constrainChatDecision, capabilityAllowedByRequestScope, requestScopeInstructions } = require('./chat-request-scope');
const { resolveChatProject } = require('./chat-preference-context');
const { resolveChatAgentBudget } = require('./agent-token-policy');
const { AGENT_DEFAULT_TIMEOUT_MS, AGENT_TOOL_TIMEOUT_MS } = require('./agent-runtime/runtime-env');
const { normalizeAgentGoal, MAX_CHAT_AGENT_GOAL_LENGTH } = require('./agent-validators');
const { currentUserText } = require('./chat-request-constraints');
const {
    buildChatAgentMetadata,
    normalizeChatHistory,
    prepareChatAgentContext
} = require('./chat-agent-bridge');

/**
 * 通过现有运行时边界构建聊天支撑的 Agent Run。
 * 调用方决定切换是显式还是自动；本辅助函数
 * 保留相同的预算、恢复、聊天结果和工具策略控制。
 */
async function createChatAgentHandoff({
    user,
    userId,
    sessionId,
    userMessageId = null,
    visibleContent,
    modelContent,
    modelCfg,
    sessionMessages = [],
    sessionSystemPrompt = '',
    mcpEnabled = false,
    mcpToolAllowlist = null,
    routeOverrides = {},
    ragEnabled = false,
    ragScope = {},
    retrieveContext,
    isRagEnabled,
    agentRunFactory,
    automaticExecution = null,
    turn = null,
    regenerate = false,
    requestKey = ''
} = {}) {
    if (typeof agentRunFactory !== 'function') throw new Error('Agent 运行时尚未初始化。');
    const automatic = automaticExecution?.action === 'agent_run';
    const selectedPresentation = automatic && automaticExecution.application === 'presentations';
    const application = automatic && Object.hasOwn(APPLICATIONS, automaticExecution.application) ? APPLICATIONS[automaticExecution.application] : null;
    if (application) await assertChatApplicationEnabled(automaticExecution.application);
    const requiredFormats = requestedDeliveryFormats(modelContent);
    if (application?.fileJob) requiredFormats.length = 0;
    else if (application?.format) {
        // 单格式专用应用（思维导图 SVG、公文 DOCX）工具白名单仅支持自身导出格式，避免正文提及参考附件格式导致核验冲突。
        requiredFormats.length = 0;
        requiredFormats.push(application.format);
    }
    if (selectedPresentation && !requiredFormats.includes('pptx')) requiredFormats.unshift('pptx');
    const presentationDelivery = automatic && requiredFormats.includes('pptx');
    if (selectedPresentation || presentationDelivery) await assertChatApplicationEnabled('presentations');
    const goal = normalizeAgentGoal(automatic ? automaticExecution.objective || currentUserText(modelContent) : modelContent, { maxLength: MAX_CHAT_AGENT_GOAL_LENGTH });
    const requiresSourceRead = automatic && (presentationDelivery || Boolean(application?.format) || (!application?.fileJob && modelContent.length > MAX_CHAT_AGENT_GOAL_LENGTH));
    if (requiresSourceRead && !(Number(userMessageId) > 0)) throw Object.assign(new Error('原始资料尚未保存，请重新发送后重试。'), { code: 'CHAT_SOURCE_REQUIRED' });
    const requestScope = resolveChatRequestScope(modelContent, { routeOverrides, ragEnabled, ragScope, ...(automaticExecution?.requestScope || {}) });
    if (automaticExecution) automaticExecution = constrainChatDecision(automaticExecution, requestScope);
    const knowledgeSelected = Boolean(routeOverrides.collections?.length || routeOverrides.tagNames?.length);
    if (knowledgeSelected && !requestScope.excludeKnowledge) {
        ragScope = require('./knowledge-tool-results').intersectScopes(ragScope, { collectionIds: routeOverrides.collections, tagNames: routeOverrides.tagNames });
        ragScope = await require('./knowledge-tool-results').resolveKnowledgeToolScope(user, {}, { run: { metadata: { chatBridge: { ragScope } } } });
    }
    ragEnabled = ragEnabled && !requestScope.excludeKnowledge;
    const chatHistory = normalizeChatHistory((Array.isArray(sessionMessages) ? sessionMessages : []).filter(message => (
        !userMessageId || Number(message?.id || 0) !== Number(userMessageId)
    )));
    const project = await resolveChatProject(user, sessionId, ragScope);
    const agentContext = await prepareChatAgentContext({
        userId,
        user,
        sessionId,
        projectId: project.projectId,
        modelCfg,
        modelContent: automaticExecution?.objective || modelContent,
        ragEnabled: ragEnabled && (knowledgeSelected || !automaticExecution || (automaticExecution.requiredCapabilities || []).some(cap => cap.startsWith('knowledge.'))),
        ragScope,
        retrieveContext,
        isRagEnabled
    });
    // 明确的自然语言委托可授权系统使用已有权限的能力。
    // Agent 运行时在执行前仍会依据策略和审批要求对每个候选工具进行评估。
    const requestedTools = routeOverrides.tools?.length ? routeOverrides.tools
        : automatic && automaticExecution.routing?.tools === 'task' ? automaticExecution.routing.toolNames || [] : [];
    const selection = await require('./chat-selected-tools').resolveChatSelectedTools(user, { ...routeOverrides, tools: requestedTools }, mcpToolAllowlist);
    const selectedTools = selection.tools;
    const effectiveMcpEnabled = routeOverrides.excludeTools !== true && Boolean(mcpEnabled || (automatic && automaticExecution.allowMcp === true) || selectedTools.length);
    const capabilities = automatic ? [...new Set([...(automaticExecution.requiredCapabilities || ['agent.execute']), 'conversation.read_source',
        ...(presentationDelivery ? ['document.render', 'model.invoke'] : []), ...(ragEnabled && knowledgeSelected ? ['knowledge.search'] : []),
        ...(application ? [application.capability] : []),
        ...selectedTools.flatMap(tool => tool.capabilities || [])])].filter(capability => capabilityAllowedByRequestScope(capability, requestScope)) : [];
    const presentationTools = ['presentation.design_info', 'presentation.create', 'presentation.export'];
    const toolAllowlist = selectedPresentation || application || selection.names.length ? [...(selection.executionNames || selection.names), 'chat.read_source',
        ...(application ? [application.tool] : []),
        ...(presentationDelivery ? presentationTools : []), ...(ragEnabled && knowledgeSelected ? ['rag.search', 'knowledge.list', 'knowledge.graph.query'] : [])] : [];
    const automaticEndpoints = automatic && effectiveMcpEnabled && !selection.names.length
        ? await require('./chat-selected-tools').resolveAutomaticMcpEndpoints(user, capabilities, mcpToolAllowlist) : {};
    const taskBudget = resolveChatAgentBudget({ modelCfg, decision: automaticExecution || {}, ragEnabled, mcpEnabled: effectiveMcpEnabled,
        content: modelContent, history: chatHistory, systemPrompt: sessionSystemPrompt, context: agentContext });
    const budget = taskBudget.budget;
    const taskContent = application?.fileJob ? modelContent.split(/\n---\s*\n【参考文档/)[0] : modelContent;
    const authorizationRef = `user_message:${userMessageId}`;
    const budgetRef = `sha256:${crypto.createHash('sha256').update(JSON.stringify(budget)).digest('hex')}`;
    const conversationTaskId = automaticExecution?.conversationTaskId || turn?.id || `chat:${sessionId}:${userMessageId}`;
    const modeNote = (automatic
        ? '系统已根据当前委托、会话上下文和有效授权启动受控任务。工具、网络与副作用仍由运行时策略和审批逐项决定。'
        : effectiveMcpEnabled
            ? '这是用户显式选择的聊天 Agent 执行模式。遵守当前会话的 MCP 授权和工具白名单。'
            : '这是用户显式选择的聊天 Agent 执行模式。当前会话未授权外部 MCP，只能使用内置安全能力。') + '\n' + requestScopeInstructions(requestScope).join('\n');
    const metadata = {
        executionPolicy: taskBudget.policy,
        conversationTaskId,
        projectId: project.projectId,
        conversationMessageIds: [...new Set([userMessageId, ...(Array.isArray(automaticExecution?.inheritedMessageIds) ? automaticExecution.inheritedMessageIds : [])].filter(id => Number(id) > 0))],
        requiredSourceMessages: requiresSourceRead ? [userMessageId] : [],
        capabilityConstraints: { excludeKnowledge: requestScope.excludeKnowledge, excludeWeb: requestScope.excludeWeb, excludeData: requestScope.excludeData === true, sourceOnly: requestScope.sourceOnly },
        ...(automatic ? {
            capabilityConstraints: { present: true, capabilities, excludeKnowledge: requestScope.excludeKnowledge, excludeWeb: requestScope.excludeWeb,
                excludeData: requestScope.excludeData === true, sourceOnly: requestScope.sourceOnly,
                requireSourceBeforeTools: requiresSourceRead || (!application?.fileJob && automaticExecution.inputContext?.complete === false), authorizationRef, budgetRef, sourceMessageId: userMessageId },
            taskContract: {
                goal,
                constraints: automaticExecution.constraints || [],
                businessScope: automaticExecution.businessScope || {},
                deliverables: automaticExecution.deliverables?.length ? automaticExecution.deliverables : [automaticExecution.objective || visibleContent],
                acceptance: {
                    requireCompleteSource: !application?.fileJob && (modelContent.length > 12000 || presentationDelivery || Boolean(application?.format)),
                    requireEvidence: automaticExecution.acceptance?.requireEvidence === true,
                    artifactRequired: !application?.fileJob && (automaticExecution.acceptance?.artifactRequired === true || requiredFormats.length > 0 || /导出|下载|生成.{0,8}文件/.test(visibleContent)),
                    requiredFormats,
                    requireSemanticVerification: true
                },
                source: selectedPresentation ? 'chat_presentation_app' : 'chat_semantic_intent', authorizationRef, budgetRef
            }
        } : {}),
        ...buildChatAgentMetadata({
            sessionId,
            userMessageId,
            visibleContent,
            history: taskBudget.history,
            source: automatic ? 'chat_auto' : 'chat_explicit',
            systemPrompt: sessionSystemPrompt,
            mcpEnabled: effectiveMcpEnabled,
            mcpToolAllowlist,
            ragEnabled,
            ragScope,
            currentContent: taskContent,
            memoryContext: agentContext.memoryContext,
            memoryUsageReasons: agentContext.memoryUsageReasons,
            ragContext: agentContext.ragContext
        }),
        ...(automatic ? {
            automaticExecution: {
                version: 1,
                confidence: Number(automaticExecution.confidence || 0),
                reasonCode: String(automaticExecution.reasonCode || ''),
                delegated: automaticExecution.delegated === true,
                continuation: automaticExecution.continuation === true,
                source: 'chat_auto_execution',
                decisionId: automaticExecution.decisionId || null,
                intentDecisionId: automaticExecution.intentDecisionId || null,
                learningDecisionId: automaticExecution.learningDecisionId || null,
                learningApplied: automaticExecution.learningApplied === true,
                intentDecision: {
                    version: Number(automaticExecution.version || 1),
                    intent: String(automaticExecution.intent || ''),
                    nextAction: String(automaticExecution.nextAction || ''),
                    conversationTaskId, continuationOf: automaticExecution.continuationOf || null, authorizationRef, budgetRef,
                    requiredCapabilities: Array.isArray(automaticExecution.requiredCapabilities)
                        ? automaticExecution.requiredCapabilities.slice(0, 12).map(value => String(value || '')).filter(Boolean)
                        : [],
                    missingFacts: Array.isArray(automaticExecution.missingFacts)
                        ? automaticExecution.missingFacts.slice(0, 8).map(value => String(value || '')).filter(Boolean)
                        : [],
                    evidenceRefs: Array.isArray(automaticExecution.evidenceRefs)
                        ? automaticExecution.evidenceRefs.slice(0, 8).map(value => String(value || '')).filter(Boolean)
                        : []
                }
            }
        } : {})
    };
    metadata.chatBridge.executionProfile = taskBudget.profile;
    if (application) metadata.chatBridge.application = automaticExecution.application;
    metadata.chatBridge.selectedTools = selection.names;
    if (selection.names.length) metadata.chatHistory.push({ role: 'user', content: `本次已选择工具：${selection.names.join('、')}。使用真实目录中的工具引用，工具权限与审批仍由服务端核验。` });
    if (automaticExecution?.completedWork) metadata.chatHistory.push({ role: 'assistant', content: `上一任务已结束。本次仅处理用户新要求，已完成操作不重放。\n${JSON.stringify(automaticExecution.completedWork).slice(0, 10000)}` });
    if (automatic && !application?.fileJob && modelContent.length > 12000) metadata.chatHistory.push({ role: 'assistant', content: '本轮原始资料超过内联上限。必须通过 chat.read_source 从 offset=0 开始分页读取完整来源，不得把截断片段当作完整附件。' });
    const presentationNote = presentationDelivery ? '先通过 chat.read_source 读完整轮原始资料，再读取 PPT 模板与布局。用 presentation.create 提交全部页面并实际生成可编辑的 PPTX 和应用源稿。以工具结果确认交付，可按要求额外导出 PDF。' : '';
    const run = await agentRunFactory({
        user,
        chatAgent: true,
        goal,
        modelId: modelCfg.id,
        sessionId,
        title: visibleContent || modelContent,
        maxSteps: taskBudget.segmentMaxSteps,
        dedupeKey: regenerate ? (requestKey ? `chat-regenerate:${sessionId}:${requestKey}` : null) : userMessageId ? `chat:${sessionId}:${userMessageId}` : null,
        maxTokenBudget: budget.max_tokens_total, budgetConfig: budget,
        runMode: taskBudget.runMode,
        toolPolicy: effectiveMcpEnabled ? 'all' : 'builtin_only',
        toolAllowlist,
        approvalPolicy: 'safe_mcp_auto',
        timeoutMs: AGENT_DEFAULT_TIMEOUT_MS,
        toolTimeoutMs: AGENT_TOOL_TIMEOUT_MS,
        retryLimit: 1,
        contextConfig: { mode: 'recent', notes: [modeNote, presentationNote, application?.note,
            selectedTools.length ? `用户选择的工具：${selectedTools.map(tool => tool.name).join('、')}。请先搜索并使用返回的工具引用。` : ''].filter(Boolean).join('\n') },
        networkPolicy: { enabled: routeOverrides.excludeTools !== true && (selection.names.length > 0 || !automatic || capabilities.some(cap => /^(?:network\.|data\.)/.test(cap))),
            ...(selection.origins.length ? { allowed_origins: selection.origins, allowed_ports: selection.ports, allow_redirect: false } : {}),
            ...(Object.keys(automaticEndpoints).length ? { mcp_endpoints: automaticEndpoints } : {}) },
        metadata
    });
    return { run, agentContext, automatic };
}

module.exports = { createChatAgentHandoff };
