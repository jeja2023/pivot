const { getContext } = require('../llm');
const { readTypedEnv } = require('../config/env-registry');
const { resolveEffectiveThinkingState } = require('./models');
const { coalesceSystemMessages, requiresSingleLeadingSystemMessage } = require('./model-response');
const {
    ContextLengthExceededError,
    buildContextLengthExceededPayload,
    fitMessagesToContextBudget,
    getModelContextBudget
} = require('./context-budget');
const { getRequestOrigin, resolveRagQueryContent } = require('./chat-route-helpers');
const {
    injectRagContextBeforeLatestUser,
    retrieveChatKnowledgeQueries,
    summarizeRagContextSources
} = require('./chat-rag-context');
const { saveUserMessage } = require('./chat-messages');
const { buildVisionHistory, limitVisionImages } = require('./chat-vision');
const { appendChatVideo } = require('./chat-video');
const { listCachedMcpTools } = require('./mcp-client');
const { filterMcpToolsByCapability } = require('./capability-market');
const { getCapabilityDecision } = require('./chat-capability-decision');
const { isAutomaticReadTool } = require('./chat-capability-scope');
const { resolveResponsePreferences } = require('./agent-response-preferences');
const { detectExplicitMcpCapabilityIntent, maybeBuildMcpChatContext } = require('./chat-mcp-context');
const { requestedToolIdentifier } = require('./chat-mcp-intent');
const { resolveRoutePlan, buildRouteMetadata, buildRouteSseEvent, explicitlyRequestsKnowledgeSearch, requiresKnowledgeRetrieval, filterChatToolOverrides, normalizeRouteOverrides } = require('./semantic-router');
const { retrieveWikiContext } = require('./knowledge-wiki');
const { buildKnowledgeRetrievalPlan } = require('./knowledge-query-planner');
const { buildKnowledgeCatalogAnswer, buildKnowledgeOverviewContext, isKnowledgeCatalogQuestion, isKnowledgeCollectionCatalogQuestion, isKnowledgeOverviewQuestion, resolveConversationKnowledgeScope } = require('./chat-knowledge-catalog');
const { buildAgentAuditFields, buildWorldStatePrompt } = require('./agent-step-context');
const { createPersistedChatStepContext } = require('./chat-context-state-store');
const { currentUserText, currentRequestText } = require('./chat-request-constraints');
const { resolveChatRequestScope, constrainChatDecision, toolAllowedByRequestScope, requestScopeInstructions } = require('./chat-request-scope');
const {
    buildLongTermMemoryContextMessage,
    compareMemoryRetrievalShadow,
    injectLongTermMemoryBeforeLatestUser,
    recordMemoryUsage
} = require('./long-term-memory');
const { buildStructuredTaskState } = require('./structured-task-state');
const { chatPresentationIntent, presentationInstruction } = require('./chat-presentation-intent');
const { chatOfficeIntent, officeInstruction } = require('./chat-office-intent');
const {
    applyChatLanguageInstruction,
    applyChatNoThinkSoftSwitch,
    hasRagScopeFilter
} = require('./chat-helpers');

function buildMcpFollowupInstruction(mcpContext = '') {
    const hasToolResult = String(mcpContext || '').includes('PIVOT_MCP_TOOL_RESULT_BEGIN');
    if (hasToolResult) {
        return [
            '请基于上面的 PIVOT_MCP_TOOL_RESULT_BEGIN 工具库结果回答我刚才的问题。',
            '这些结果是本轮最新事实，优先于长期记忆、历史对话和模型常识。',
            '如果工具结果来自本机报表目录或 mcp.0，本轮已经通过授权通道访问了本机资源；不得声称无法访问本机文件系统或要求用户自行查看目录。',
            '若工具结果不足，只说明结果不足，并列出仍缺少的信息。'
        ].join('\n');
    }
    return [
        '请结合上面的 PIVOT_MCP_CONTEXT_BEGIN 工具库上下文回答我刚才的问题。',
        '不要忽略工具库上下文，也不要用长期记忆或历史对话覆盖本轮工具库状态。',
        '只有当工具库上下文明示工具未执行、失败或缺少授权时，才说明无法完成对应的实时工具查询。'
    ].join('\n');
}

function appendMcpContextForFinalAnswer(history = [], mcpContext = '') {
    if (!mcpContext) return history;
    const normalizedContext = [
        'PIVOT_MCP_CONTEXT_BEGIN',
        String(mcpContext),
        'PIVOT_MCP_CONTEXT_END'
    ].join('\n');
    return [
        ...history,
        { role: 'assistant', content: normalizedContext },
        { role: 'user', content: buildMcpFollowupInstruction(mcpContext) }
    ];
}

function requiresMcpConsentForRoute(routePlan = {}, mcpEnabled = false) {
    if (mcpEnabled || routePlan?.shadow === true) return false;
    const candidates = Array.isArray(routePlan?.tools?.candidates) ? routePlan.tools.candidates : [];
    return routePlan?.tools?.action === 'candidate_only'
        && candidates.some(candidate => String(candidate?.fullName || candidate?.name || '').trim());
}

function filterChatMcpToolsByAllowlist(tools = [], allowlist = null) {
    if (!Array.isArray(allowlist)) return tools;
    const allowed = new Set(allowlist.map(value => String(value || '').trim()).filter(Boolean));
    return tools.filter(tool => allowed.has(String(tool?.fullName || '').trim()));
}


const MAX_CHAT_TOOL_CANDIDATES = 8;

function pruneChatToolCandidates(tools = [], taskState = {}, max = MAX_CHAT_TOOL_CANDIDATES) {
    const source = Array.isArray(tools) ? tools : [];
    if (source.length <= max) return source;
    const intent = taskState?.toolIntent || {};
    const requested = new Set(Array.isArray(intent.requestedCapabilities) ? intent.requestedCapabilities : []);
    const needsLocal = intent.requiresLocalFiles === true || requested.has('filesystem.read_workspace');
    const needsBrowser = requested.has('browser.inspect');
    const needsData = requested.has('data.query');
    const score = tool => {
        const name = String(tool?.name || tool?.fullName || '').toLowerCase();
        const fullName = String(tool?.fullName || '').toLowerCase();
        let value = 0;
        if (needsLocal && (name.startsWith('reports.') || fullName.startsWith('mcp.0.reports.'))) value += 100;
        if (needsBrowser && name.startsWith('browser.')) value += 100;
        if (needsData && (name.startsWith('db.') || name.includes('query') || name.includes('table'))) value += 90;
        if (requested.has('side_effect') && (tool?.side_effect || /notify|send|write|export/.test(name))) value += 40;
        if (tool?.localDevice?.online === true) value += 5;
        if (tool?.source === 'builtin') value += 2;
        return value;
    };
    return source.slice().sort((left, right) => score(right) - score(left)
        || String(left?.fullName || left?.name || '').localeCompare(String(right?.fullName || right?.name || ''))).slice(0, max);
}

async function assembleChatContext({
    req,
    chatApproval = null,
    state,
    modelCfg,
    retrieveContext,
    isRagEnabled,
    publicUrl = '',
    writeSse,
    releaseSemaphore,
    writeChatErrorSse,
    persistOnError = false,
    maxMessageId = null,
    session = null,
    chatVideo = null,
    trace = null,
    signal = null
}) {
    require('./chat-intent-fallback').restrictIntentFallbackState(state);
    let { sessionId, userId, modelId, modelContent, ragEnabled, ragScope, mcpEnabled, mcpToolAllowlist } = state;
    const requestPrompt = currentUserText(modelContent);
    const command = currentRequestText(requestPrompt);
    let catalogQuestion = isKnowledgeCatalogQuestion(command);
    let overviewQuestion = isKnowledgeOverviewQuestion(command);
    const { getAgentProfile, buildAgentProfileContext } = require('./agent-profile');
    const loadProfile = () => getAgentProfile(userId).catch(() => null);
    const profilePromise = state.ephemeralVoice || catalogQuestion || overviewQuestion ? null : loadProfile();
    let contextCompacted = false;
    let priorSourceLength;
    let previousKnowledgeTurns = 0;
    let historyKnowledgeEvidence = null;
    let historyMetrics = {};
    const historyStartedAt = Date.now();
    let history = await getContext(sessionId, userId, modelCfg, { user: req.user, signal, maxMessageId, session,
        restoreArchivedHistory: state.regenerate || Boolean(state.editMessageId), draftUserMessage: state.editMessageId ? modelContent : '',
        onCompacted() { contextCompacted = true; },
        onHistoryWindow({ priorSourceLength: sourceLength, previousKnowledgeTurns: priorTurns, knowledgeEvidence, ...metrics }) {
            priorSourceLength = sourceLength;
            previousKnowledgeTurns = priorTurns || 0;
            historyKnowledgeEvidence = knowledgeEvidence;
            historyMetrics = metrics;
        }
    });
    trace?.addSpan('history', historyMetrics, Date.now() - historyStartedAt);
    const requestScope = resolveChatRequestScope(modelContent, { ...state, ...(state.requestScope || {}), history, priorSourceLength });
    if (requestScope.excludeKnowledge) {
        ragEnabled = false;
        state = { ...state, ragEnabled, routeOverrides: { ...state.routeOverrides, excludeRag: true, forceRag: false } };
    }
    if (state.intentDecision) state = { ...state, intentDecision: constrainChatDecision(state.intentDecision, requestScope) };
    // 临时语音的本轮文本未落库，必须显式加入请求；也不能进入持久任务上下文。
    if (state.ephemeralVoice) return require('./chat-voice-context').buildEphemeralVoiceContext(state, history, modelCfg);
    const hasExplicitKnowledgeNoun = /知识库|专题库|专题|资料库/u.test(command);
    const hasKnowledgeReference = hasExplicitKnowledgeNoun || /^\s*@/u.test(command)
        || hasRagScopeFilter(ragScope) || Boolean(state.routeOverrides?.collections?.length);
    if (ragEnabled && state.routeOverrides?.excludeRag !== true && (hasKnowledgeReference || catalogQuestion || overviewQuestion)) {
        try {
            const resolved = await resolveConversationKnowledgeScope({ question: requestPrompt, history, state, user: req.user });
            if (resolved.scope.collectionIds.length && !hasRagScopeFilter(ragScope) && !state.routeOverrides?.collections?.length) {
                ragScope = resolved.scope;
                state = { ...state, ragScope, routeOverrides: { ...state.routeOverrides, collections: ragScope.collectionIds, forceRag: true } };
            }
            const canUseKnowledge = typeof isRagEnabled === 'function' && isRagEnabled();
            if (resolved.unresolvedReference) {
                return { catalogAnswer: '无法确定所指的知识库专题，请通过 @ 选择一个当前账号可访问的专题后重试。', catalogUnavailable: true, routePlan: null };
            }
            const isScopedKnowledge = hasRagScopeFilter(resolved.scope) && !state.routeOverrides?.tools?.length;
            if (isScopedKnowledge) {
                catalogQuestion = catalogQuestion || isKnowledgeCatalogQuestion(command, { scoped: true });
                overviewQuestion = overviewQuestion || isKnowledgeOverviewQuestion(command, { scoped: true });
            }
            if (catalogQuestion && (hasKnowledgeReference || resolved.scope.collectionIds.length) && canUseKnowledge && !state.routeOverrides?.tools?.length) {
                const includeCollections = !hasRagScopeFilter(resolved.scope) && isKnowledgeCollectionCatalogQuestion(command);
                const catalogAnswer = await buildKnowledgeCatalogAnswer({ user: req.user, scope: resolved.scope, includeCollections });
                writeSse(JSON.stringify({
                    type: 'rag',
                    status: 'hit',
                    message: includeCollections ? '已读取当前权限范围内的知识库专题与文档目录。' : '已读取当前权限范围内的知识库文档目录。'
                }));
                return { catalogAnswer, routePlan: null };
            }
            if (overviewQuestion && (hasExplicitKnowledgeNoun || isScopedKnowledge) && !state.routeOverrides?.tools?.length) {
                state = { ...state, routeOverrides: { ...state.routeOverrides, forceRag: true } };
            }
        } catch (error) {
            req.log.warn({ sessionId, userId, err: error.message }, '读取知识库专题或目录失败');
            if (catalogQuestion || overviewQuestion || /^\s*@/u.test(modelContent)) return { catalogAnswer: '知识库专题或文档目录暂时无法读取，请稍后重试。', catalogUnavailable: true, routePlan: null };
        }
    }
    const agentProfile = await (profilePromise || loadProfile());
    if (agentProfile) history = [{ role: 'system', content: buildAgentProfileContext(agentProfile) }, ...history];
    if (state.intentDecision?.action === 'plan_only') {
        history = [{ role: 'system', content: '本轮用户只要求计划。请交付目标、步骤、依赖、验收方法和阻断信息，不调用工具、不宣称已经执行；不要要求用户选择普通或智能体模式。' }, ...history];
    }
    if (state.continuationKind === 'task_fallback_direct') {
        history = [{ role: 'system', content: '本轮由未完成的受控任务转为普通问答直接回复，不启动后台任务或执行外部写操作。请基于当前上下文与已有资料直接给出清晰、可用的完整回答；若原请求涉及生成可下载文件（如 PPTX、DOCX、PDF）或执行实际业务操作，请直接提供结构化大纲、正文草稿或可执行步骤，并明确说明本轮交付的是文字方案或草稿、尚未自动生成文件或执行实际操作，不得虚构已完成外部执行。' }, ...history];
    }
    if (state.intentDecision?.reasonCode === 'standalone_text_draft') {
        history = [{ role: 'system', content: '本轮是无来源要求的独立文本草稿。直接交付可修改的正文，未提供的产品名称、日期、人员及业务数值使用清晰占位符，不编造事实；一般版式可自行确定，不因这些占位项再次要求用户补充资料。' }, ...history];
    }
    if (state.intentDecision?.correction) {
        history = [{ role: 'system', content: `${state.intentDecision.correction.constraint} 这是本轮用户的明确限制，优先于历史委托与偏好。已有操作无法自动撤销；缺少依据时说明限制，不能虚构执行或检索结果。` }, ...history];
    }
    history = [{ role: 'system', content: require('../capabilities').buildCapabilityContext() }, ...history];
    if (state.intentDecision?.capabilityDecisionUnavailable) history = [{ role: 'system', content: require('./chat-intent-fallback').TEXT_ONLY_FALLBACK_INSTRUCTIONS }, ...history];
    const scopeInstructions = requestScopeInstructions(requestScope);
    if (scopeInstructions.length) history = [{ role: 'system', content: scopeInstructions.join('\n') + '\n未提供或未经核实的外部事实须说明不确定，不得虚构检索或分析结果。' }, ...history];
    const capabilityDecision = getCapabilityDecision(state);
    const path = capabilityDecision && state.intentDecision?.executionPath;
    const singleRead = path === 'single_read' && !state.routeOverrides?.tools?.length;
    let pendingMemoryUsage = null;
    const effectiveThinking = resolveEffectiveThinkingState(modelCfg, state.thinkingEffort);
    const disableChatThinking = effectiveThinking.disableChatThinking;
    // 路由只使用本轮问题，工具规划阶段再按需读取追问指向的短文本。
    const effectiveUserPrompt = resolveRagQueryContent(state.intentDecision?.correction?.retrievalQuery || capabilityDecision?.retrievalQuery || requestPrompt, history);
    const explicitRagScope = hasRagScopeFilter(state.ragScope) || Boolean(state.routeOverrides?.collections?.length
        || state.routeOverrides?.docIds?.length || state.routeOverrides?.tagNames?.length);
    // 只沿用上一轮实际检索过的连续问题，变更范围时从本次提问重新开始。
    const resetTopic = requestScope.excludeKnowledge || (explicitRagScope && !state.continuesKnowledgeScope);
    const retrievalPlan = buildKnowledgeRetrievalPlan({
        question: effectiveUserPrompt, history, includesCurrent: true,
        previousTurns: resetTopic ? 0 : previousKnowledgeTurns
    });
    const taskState = buildStructuredTaskState({
        prompt: effectiveUserPrompt || modelContent,
        retrievalQuery: retrievalPlan.rewrittenQuery,
        previousState: state.taskState || null,
        scope: state.ragScope || {},
        routeOverrides: state.routeOverrides || {}
    });
    if (capabilityDecision) {
        taskState.toolIntent = { ...taskState.toolIntent, requiresTool: capabilityDecision.tools !== 'none', requestedCapabilities: capabilityDecision.requestedCapabilities,
            ...(Array.isArray(state.automaticReadCapabilities) ? { automaticReadScope: { capabilities: capabilityDecision.requestedCapabilities,
                excludeKnowledge: requestScope.excludeKnowledge, excludeWeb: requestScope.excludeWeb, excludeData: requestScope.excludeData === true, sourceMessageId: state.intentDecision?.sourceMessageId || null } } : {}) };
    }
    const explicitSearch = explicitlyRequestsKnowledgeSearch(requestPrompt);
    const knowledgeFollowUp = retrievalPlan.followUpResolved;
    const requiredRag = !requestScope.excludeKnowledge && (explicitRagScope || state.ragPreference === 'enabled'
        || state.routeOverrides?.forceRag === true || explicitSearch || knowledgeFollowUp || capabilityDecision?.knowledge === 'required');
    if (requiredRag && !taskState.evidenceNeeds.includes('knowledge_base')) taskState.evidenceNeeds.push('knowledge_base');
    if (requestScope.excludeKnowledge || (!requiredRag && capabilityDecision?.knowledge === 'none')) {
        taskState.evidenceNeeds = taskState.evidenceNeeds.filter(need => need !== 'knowledge_base');
    }
    const direct = path === 'direct' && !state.routeOverrides?.tools?.length && !requiredRag;
    const retrievalQuery = taskState.retrievalQuery;
    const memoryQuery = retrievalQuery;
    // 词法查询可预取。向量请求仍等待路由，避免澄清或工具授权分支额外调用模型。
    const memoryLookup = memoryQuery ? require('./long-term-memory/memory-retrieval-query')
        .prepareChatMemoryLookup(userId, memoryQuery, { user: req.user, sessionId, projectId: state.projectId, signal,
            embeddingTimeoutMs: require('./chat-route-config').getChatAutoRouteConfig().embeddingTimeoutMs }) : null;


    // 工具目录的可见性、治理与白名单在路由前完成；路由器只能缩小该集合，
    // 永远不能重新引入无权或用户未允许的工具。
    const requestedToolOverrides = Array.isArray(state.routeOverrides?.tools) && state.routeOverrides.tools.length > 0;
    const identifier = !requestedToolOverrides && requestedToolIdentifier(requestPrompt);
    const toolRoutingRequested = !direct && state.routeOverrides?.excludeTools !== true
        && (requestedToolOverrides || (capabilityDecision ? capabilityDecision.tools !== 'none' : detectExplicitMcpCapabilityIntent(requestPrompt)));
    const ragRoutingRequested = !requestScope.excludeKnowledge && (requiredRag || (!direct
        && (capabilityDecision && capabilityDecision.knowledge !== 'auto' ? capabilityDecision.knowledge === 'required' : requiresKnowledgeRetrieval(requestPrompt))));
    let accessibleMcpTools = [];
    let toolCatalogFailed = false;
    if (toolRoutingRequested) {
        try {
            const capabilityFiltered = await filterMcpToolsByCapability(await listCachedMcpTools(null, req.user), req.user);
            accessibleMcpTools = filterChatMcpToolsByAllowlist(capabilityFiltered, mcpToolAllowlist).filter(tool => toolAllowedByRequestScope(tool, requestScope));
            accessibleMcpTools = filterChatToolOverrides(accessibleMcpTools, normalizeRouteOverrides(state.routeOverrides));
            if (identifier) accessibleMcpTools = accessibleMcpTools.filter(tool => [tool.fullName, tool.name].includes(identifier));
            if (!requestedToolOverrides && capabilityDecision?.toolNames?.length) accessibleMcpTools = accessibleMcpTools.filter(tool => capabilityDecision.toolNames.includes(tool.fullName || tool.name));
            if (singleRead && !Array.isArray(state.automaticReadCapabilities)) accessibleMcpTools = [];
            if (Array.isArray(state.automaticReadCapabilities)) {
                accessibleMcpTools = accessibleMcpTools.filter(raw => {
                    return isAutomaticReadTool(raw, state.automaticReadCapabilities);
                });
            }
        } catch (error) {
            toolCatalogFailed = true;
            req.log.warn({ sessionId, userId, err: error.message }, '读取工具目录失败，已按无工具候选继续');
        }
    }

    let routePlan;
    let routeEmbedding = null;
    const routeStartedAt = Date.now();
    try {
        routePlan = await resolveRoutePlan({
            prompt: retrievalQuery,
            taskState,
            user: req.user,
            modelCfg,
            state: { ...state, knowledgeFollowUp },
            requestScope,
            availableMcpTools: accessibleMcpTools,
            onQueryEmbedding(result) { routeEmbedding = result; },
            signal
        });
        if (direct || singleRead) {
            const execution = routePlan.execution || {};
            const candidates = (execution.tools?.candidates || []).filter(tool => accessibleMcpTools.some(allowed =>
                (allowed.fullName || allowed.name) === (tool.fullName || tool.name)));
            routePlan = { ...routePlan, execution: { ...execution,
                rag: direct && !explicitRagScope ? { ...execution.rag, shouldRetrieve: false } : execution.rag,
                tools: { ...execution.tools, shouldPlan: Boolean(singleRead && candidates.length && execution.tools?.shouldPlan), candidates } } };
        }
        writeSse(JSON.stringify(buildRouteSseEvent(routePlan)));
    } catch (error) {
        // 路由是增强层，任何初始化或外部 Embedding 异常均不可中断原有聊天。
        req.log.warn({ sessionId, userId, err: error.message }, '自适应路由不可用，已回退原有聊天链路');
        const fallbackToolCandidates = toolRoutingRequested ? pruneChatToolCandidates(accessibleMcpTools, taskState) : [];
        routePlan = {
            mode: 'legacy',
            shadow: false,
            rag: { action: ragEnabled && ragRoutingRequested ? 'retrieve' : 'skip', scope: ragScope || {}, collections: [], confidence: 0, reasonCode: ragRoutingRequested ? 'router_fallback' : 'rag_not_requested' },
            tools: {
                action: toolRoutingRequested ? (mcpEnabled ? 'propose' : (fallbackToolCandidates.length ? 'candidate_only' : 'skip')) : 'skip',
                candidates: fallbackToolCandidates,
                candidateTools: fallbackToolCandidates,
                confidence: 0,
                reasonCode: 'router_fallback'
            },
            execution: {
                rag: { shouldRetrieve: Boolean(ragEnabled && ragRoutingRequested), scope: ragScope || {}, queryVector: null },
                tools: { shouldPlan: Boolean(mcpEnabled && fallbackToolCandidates.length), candidates: fallbackToolCandidates }
            },
            timing: { routeDurationMs: 0, embeddingDurationMs: 0 }
        };
        writeSse(JSON.stringify(buildRouteSseEvent(routePlan)));
    } finally {
        trace?.addSpan('context_route', {}, Date.now() - routeStartedAt);
    }

    // 工具库首次使用需要用户在前端确认。此处在完成路由后立即暂停，
    // 既不会调用模型生成一份无工具的重复回答，也不会执行任何工具。
    // 前端确认后以 regenerate 复用已保存的同一条用户消息继续本轮请求。
    if (routePlan.execution?.nextStep?.action !== 'clarify' && requiresMcpConsentForRoute(routePlan, mcpEnabled)) {
        return {
            routePlan,
            mcpConsentRequired: true
        };
    }

    const shouldClarify = routePlan.execution?.nextStep?.action === 'clarify';
    let toolNotice = '';
    if (!shouldClarify && (requestedToolOverrides || identifier) && toolRoutingRequested && !accessibleMcpTools.length) {
        toolNotice = toolCatalogFailed ? '工具目录暂时无法读取，请稍后重试。'
            : '所选工具当前不可用或不在会话允许范围内，请检查工具权限或重新选择。';
        writeSse(JSON.stringify({ type: 'mcp', status: toolCatalogFailed ? 'error' : 'empty', message: toolNotice }));
        if (!ragRoutingRequested) return { toolAnswer: toolNotice, routePlan, historyKnowledgeEvidence };
        history.unshift({ role: 'system', content: '本轮未执行所选工具。仅根据知识库证据回答可核实的部分，系统将另行显示工具状态。' });
    }
    if (capabilityDecision?.tools === 'read_only' && !routePlan.execution?.tools?.shouldPlan) {
        history = [{ role: 'system', content: '本轮需要业务数据，但在当前权限、只读范围和工具状态下未取得可执行的数据来源。不得虚构查询结果；说明需要连接、授权或补充业务来源，保留本轮问题。' }, ...history];
    }
    if (shouldClarify) {
        writeSse(JSON.stringify({ type: 'route', status: 'clarify', message: '本轮先补充关键信息，再继续执行任务。' }));
    }

    const effectiveRagScope = routePlan.execution?.rag?.scope || ragScope || {};
    const wikiSpaceId = Number(routePlan?.overrides?.wikiSpaces?.[0] || 0) || null;
    const matchingEmbedding = routeEmbedding?.text === String(retrievalQuery || '').trim() ? routeEmbedding : null;
    const routeQueryVector = matchingEmbedding && !routePlan.shadow ? matchingEmbedding.vector : null;

    const shouldRetrieveRag = ragEnabled && !requestScope.excludeKnowledge && Boolean(routePlan.execution?.rag?.shouldRetrieve)
        && typeof retrieveContext === 'function'
        && typeof isRagEnabled === 'function'
        && isRagEnabled()
        && Boolean(retrievalQuery);
    if (!shouldClarify && shouldRetrieveRag) {
        routePlan.rag.previousTurns = retrievalPlan.previousTurns;
        writeSse(JSON.stringify({ type: 'rag', status: 'searching', message: '正在检索知识库资料。' }));
    }
    const useKnowledgeOverview = Boolean(overviewQuestion && (hasRagScopeFilter(effectiveRagScope) || hasExplicitKnowledgeNoun));
    const ragPromise = (async () => {
        if (!shouldRetrieveRag) return null;
        if (useKnowledgeOverview) {
            return await buildKnowledgeOverviewContext({ user: req.user, scope: effectiveRagScope });
        }
        return await retrieveChatKnowledgeQueries({
            queries: retrievalPlan.retrievalQueries,
            queryVector: routeQueryVector,
            vectorQuery: retrievalQuery,
            retrieve: retrieveContext,
            userId,
            user: req.user,
            scope: effectiveRagScope,
            signal,
            embeddingTimeoutMs: (state.routeConfig || require('./chat-route-config').getChatAutoRouteConfig()).embeddingTimeoutMs,
            maxCitations: Math.max(8, (getModelContextBudget(modelCfg).inputBudget > 0 ? 12 : 8))
        });
    })();
    const wikiPromise = (async () => {
        if (shouldClarify || !shouldRetrieveRag) return null;
        return await retrieveWikiContext({ user: req.user, queryText: retrievalQuery, spaceId: wikiSpaceId, limit: 3, scope: effectiveRagScope });
    })();
    const [memoryResult, ragResult, wikiResult] = await Promise.allSettled([
        !shouldClarify && memoryLookup ? memoryLookup(matchingEmbedding) : Promise.resolve([]),
        ragPromise,
        wikiPromise
    ]);
    signal?.throwIfAborted();

    const requiresKnowledgeEvidence = requiredRag || (ragRoutingRequested && taskState.evidenceNeeds.includes('knowledge_base'));
    if (!shouldClarify && !shouldRetrieveRag && requiresKnowledgeEvidence) {
        writeSse(JSON.stringify({
            type: 'rag',
            status: 'rejected',
            message: '本轮问题需要知识库依据，但当前没有可用的知识库检索结果，将拒绝无来源补答。',
            reason: ragEnabled ? 'rag_not_selected' : 'rag_disabled'
        }));
        return { catalogAnswer: ['知识库当前不可用或未选择可用的检索范围，无法核实本次问题。请检查知识库设置后重试。', toolNotice].filter(Boolean).join('\n\n'), catalogUnavailable: true, routePlan };
    }

    if (memoryQuery) {
        try {
            if (memoryResult.status === 'rejected') throw memoryResult.reason;
            const preferences = resolveResponsePreferences(agentProfile || {}, memoryResult.value || [], { prompt: modelContent });
            const memoryMatches = preferences.memories;
            if (agentProfile) {
                const { buildAgentProfileContext } = require('./agent-profile');
                history = history.map(message => message.role === 'system' && String(message.content).startsWith('PIVOT_AGENT_PROFILE_BEGIN')
                    ? { ...message, content: buildAgentProfileContext(preferences.profile) } : message);
            }
            const memoryMessage = buildLongTermMemoryContextMessage(memoryMatches, {
                inputBudget: getModelContextBudget(modelCfg).inputBudget
            });
            if (memoryMessage) {
                history = injectLongTermMemoryBeforeLatestUser(history, memoryMessage);
                pendingMemoryUsage = {
                    matches: memoryMatches.filter(memory => memoryMessage.metadata?.memoryIds?.includes(memory.id)),
                    content: memoryMessage.content,
                    queryText: memoryQuery
                };
                if (readTypedEnv('PIVOT_LONG_TERM_MEMORY_SHADOW_MODE')) {
                    void compareMemoryRetrievalShadow(userId, memoryQuery, memoryMatches, {
                        user: req.user,
                        sessionId,
                        limit: memoryMatches.length
                    }).catch(error => req.log.warn({ sessionId, userId, err: error.message }, '长期记忆影子排序比较失败'));
                }
                writeSse(JSON.stringify({
                    type: 'memory',
                    status: 'hit',
                    message: `已检索到 ${memoryMatches.length} 条相关长期记忆`,
                    memoryCount: memoryMatches.length
                    ,usageReasons: memoryMessage.metadata?.usageReasons || []
                }));
            }
        } catch (err) {
            req.log.warn({ sessionId, userId, err: err.message }, '长期记忆检索失败，已按普通上下文继续');
        }
    }

    if (shouldRetrieveRag) {
        const ragContext = ragResult.status === 'fulfilled' ? ragResult.value : null;
        const ragScoped = hasRagScopeFilter(effectiveRagScope);
        const ragScopeText = ragScoped ? '（当前选择范围）' : '';
        if (ragContext) {
            const ragSourceSummary = summarizeRagContextSources(ragContext);
            const sourceCount = Number(ragSourceSummary.sourceCount || 0);
            const citationCount = Number(ragSourceSummary.citationCount || 0);
            const ragHitCountText = sourceCount > 0
                ? `${sourceCount} 份可引用文档${citationCount > sourceCount ? `（${citationCount} 条引用片段）` : ''}`
                : `${citationCount} 条资料`;
            history = injectRagContextBeforeLatestUser(history, ragContext);
            writeSse(JSON.stringify({
                type: 'rag',
                status: 'hit',
                message: ragSourceSummary.sourceCount > 0
                    ? `知识库${ragScopeText}已找到 ${ragHitCountText}，正在基于来源生成回答`
                    : `知识库${ragScopeText}已找到相关资料，正在基于资料生成回答`,
                citationCount: ragSourceSummary.citationCount,
                sourceCount: ragSourceSummary.sourceCount,
                sources: ragSourceSummary.sources,
                citationKeys: ragSourceSummary.citationKeys || [],
                scoped: ragScoped
            }));
        } else {
            const retrievalFailed = ragResult.status === 'rejected';
            writeSse(JSON.stringify({
                type: 'rag',
                status: requiresKnowledgeEvidence || retrievalFailed ? 'rejected' : 'empty',
                message: retrievalFailed ? '知识库检索暂时不可用，请稍后重试。' : requiresKnowledgeEvidence
                    ? `知识库${ragScopeText}没有达到可信度门槛的依据，本轮将拒绝无来源补答`
                    : `知识库${ragScopeText}未检索到足够相关内容`,
                reason: retrievalFailed ? 'retrieval_unavailable' : requiresKnowledgeEvidence ? 'insufficient_evidence' : 'no_reliable_match',
                scoped: ragScoped
            }));
            if (requiresKnowledgeEvidence) {
                const message = retrievalFailed
                    ? '知识库检索暂时不可用，请稍后重试。'
                    : '知识库中未找到足够依据，请检查所选专题、文档索引状态或补充具体问题后重试。';
                return { catalogAnswer: [message, toolNotice].filter(Boolean).join('\n\n'), catalogUnavailable: true, routePlan };
            }
        }
    }

    // Wiki 与 RAG 并行检索，仅在原始资料已进入本轮上下文后合并注入；来源不足时绝不单独回答。
    const activeWiki = !shouldClarify && shouldRetrieveRag && ragResult.status === 'fulfilled' && ragResult.value
        && wikiResult.status === 'fulfilled' && wikiResult.value?.context ? wikiResult.value : null;
    if (!shouldClarify && shouldRetrieveRag) {
        if (activeWiki) {
            const wiki = activeWiki;
            history = injectRagContextBeforeLatestUser(history, `PIVOT_WIKI_CONTEXT_BEGIN\n${wiki.context}\nPIVOT_WIKI_CONTEXT_END\nWiki 综合页只作导航与跨资料总结，原始证据优先；来源不足时不得补全。`);
            writeSse(JSON.stringify({
                type: 'wiki', status: 'hit',
                message: `${wikiSpaceId ? '已关联' : '已自动关联'} ${wiki.pages.length} 个 Wiki 综合页，并保留原始依据。`,
                pages: wiki.pages.map(page => ({ id: page.id, title: page.title, sourceCount: page.sourceCount }))
            }));
        } else if (wikiResult.status === 'rejected') {
            req.log.warn({ sessionId, userId, err: wikiResult.reason?.message, wikiSpaceId }, '知识 Wiki 检索失败，已继续使用原始资料检索');
        }
    }

    let visionHistory = limitVisionImages(await buildVisionHistory(history, getRequestOrigin(req, publicUrl), userId, sessionId));
    visionHistory = applyChatLanguageInstruction(visionHistory);
    // 只在明确制作请求上启用文稿协议，不能用结构化文稿绕过知识引用核验或只读回退。
    if (!shouldClarify && !shouldRetrieveRag && !state.intentDecision?.textOnlyFallback
        && state.intentDecision?.action !== 'plan_only' && state.continuationKind !== 'task_fallback_direct') {
        const instruction = presentationInstruction(chatPresentationIntent(requestPrompt)) || officeInstruction(chatOfficeIntent(requestPrompt));
        if (instruction) visionHistory[0] = { ...visionHistory[0], content: visionHistory[0].content + '\n' + instruction };
    }
    if (shouldClarify) {
        visionHistory.unshift({ role: 'system', content: '本轮策略要求先澄清一个决定后续处理路径的关键信息。只提出一个简短、具体的澄清问题；不要给出假设性答案，不要调用或声称已调用工具、知识库或工作流，也不要解释内部路由。' });
    }

    if (visionHistory.length === 0) {
        req.log.warn({ sessionId, userId }, '检测到空的消息历史，尝试补救');
        if (modelContent) {
            req.log.info({ sessionId }, '执行补救措施：将丢失的用户消息存入数据库并加入当前上下文');
            try {
                if (!state.editMessageId) await saveUserMessage({ sessionId, userId, content: modelContent, modelId });
            } catch (dbErr) {
                req.log.error({ err: dbErr.message }, '补救消息入库失败');
            }
            const rescuedHistory = limitVisionImages(await buildVisionHistory([{ role: 'user', content: modelContent }], getRequestOrigin(req, publicUrl), userId, sessionId));
            visionHistory.push(...rescuedHistory);
        } else {
            releaseSemaphore?.();
            await writeChatErrorSse({
                writeSse,
                sessionId,
                userId,
                modelId: modelCfg.id,
                error: '对话内容不能为空',
                code: 'EMPTY_MESSAGE',
                persist: persistOnError,
                log: req.log
            });
            return { errorEnded: true };
        }
    }

    let chatMcpTools = [];
    let mcpContext = null;
    if (!toolNotice && mcpEnabled && routePlan.execution?.tools?.shouldPlan === true) {
        const mcpTools = Array.isArray(routePlan.execution?.tools?.candidates)
            ? routePlan.execution.tools.candidates
            : accessibleMcpTools;
        chatMcpTools = mcpTools;
        if (singleRead && taskState.toolIntent.automaticReadScope) taskState.toolIntent.automaticReadScope.singleRead = true;
        if (taskState.toolIntent.automaticReadScope) taskState.toolIntent.automaticReadScope.toolNames = mcpTools.map(tool => tool.fullName || tool.name);
        mcpContext = await maybeBuildMcpChatContext({
            chatApproval,
            modelCfg,
            history,
            userPrompt: requestPrompt || taskState.currentQuestion || retrievalQuery,
            selectedNames: state.routeOverrides?.tools || [],
            taskState,
            tools: mcpTools,
            user: req.user,
            writeSse,
            log: req.log,
            localMcpBridgeDebug: req.localMcpBridgeDebug || req.body?.localMcpBridgeDebug || null,
            signal
        });
        if (mcpContext?.answer) {
            if (mcpContext.approvalStopped && !shouldRetrieveRag) return { toolAnswer: mcpContext.answer, routePlan, historyKnowledgeEvidence };
            if (shouldRetrieveRag && !mcpContext.completed) toolNotice = mcpContext.answer;
            // 单项结果可直接交付，组合问题仍由回答模型处理其余要求和引用。
            if (!shouldRetrieveRag && !/同时|另外|顺便|并且|然后|并(?:说明|解释|分析|回答|总结|给出)/u.test(currentRequestText(requestPrompt))) {
                return { toolAnswer: mcpContext.answer, routePlan, historyKnowledgeEvidence };
            }
            mcpContext = mcpContext.completed
                ? `PIVOT_MCP_TOOL_RESULT_BEGIN\n原样保留以下已登记的图形链接。\n${mcpContext.answer}\nPIVOT_MCP_TOOL_RESULT_END`
                : `工具未完成。请如实说明原因并回答其余问题，不能虚构调用结果。\n${mcpContext.answer}`;
        }
        if (mcpContext) {
            visionHistory = appendMcpContextForFinalAnswer(visionHistory, mcpContext);
        }
    }

    let chatStepContext = null;
    try {
        chatStepContext = await createPersistedChatStepContext({
            sessionId,
            user: req.user,
            modelCfg,
            toolList: chatMcpTools,
            turnId: `${sessionId}:chat:${Date.now()}`,
            stepIndex: Number(history.length || 0),
            contextConfig: {
                goal: taskState.goal || String(modelContent || '').slice(0, 4000),
                currentQuestion: taskState.currentQuestion,
                retrievalQuery: taskState.retrievalQuery,
                taskState,
                ragEnabled: Boolean(ragEnabled),
                mcpEnabled: Boolean(mcpEnabled),
                mcpToolAllowlist: Array.isArray(mcpToolAllowlist) ? mcpToolAllowlist : [],
                route: buildRouteMetadata(routePlan),
                historyMessageCount: history.length,
                networkPolicy: { enabled: true }
            },
            environment: { entrypoint: 'chat', userAgent: req.get?.('user-agent') || '' },
            memory: { enabled: true, hasSummary: history.some(message => message?.is_summary === 1 || message?.context_archived === 1) },
            contextCompacted,
            taskState
        });
        visionHistory = [
            { role: 'system', content: buildWorldStatePrompt(chatStepContext.worldState, { injection: chatStepContext.worldStateInjection }) },
            ...visionHistory
        ];
        writeSse(JSON.stringify({
            type: 'context',
            status: 'captured',
            ...buildAgentAuditFields(chatStepContext, { entrypoint: 'chat', purpose: 'chat_context_captured' }),
            injectionMode: chatStepContext.worldStateInjection?.mode || 'full'
        }));
    } catch (error) {
        req.log.warn({ sessionId, userId, err: error.message }, '聊天上下文窗口持久化失败，继续使用内存上下文');
    }

    // 仅 Qwen3.8 严格要求唯一首条 system；其他模型保留原来的 system 分段。
    if (pendingMemoryUsage && !(await require('./long-term-memory/memory-retrieval-query')
        .memoryMatchesCurrent(userId, pendingMemoryUsage.matches, { sessionId, projectId: state.projectId }).catch(() => false))) {
        visionHistory = visionHistory.filter(message => message.content !== pendingMemoryUsage.content)
            .map(message => agentProfile && message.role === 'system' && String(message.content).startsWith('PIVOT_AGENT_PROFILE_BEGIN')
                ? { ...message, content: buildAgentProfileContext(agentProfile) } : message);
        pendingMemoryUsage = null;
    }
    if (chatVideo) visionHistory = appendChatVideo(visionHistory, chatVideo);
    if (requiresSingleLeadingSystemMessage(modelCfg)) visionHistory = coalesceSystemMessages(visionHistory);
    visionHistory = applyChatNoThinkSoftSwitch(visionHistory, modelCfg, { disableChatThinking });

    try {
        const budgetResult = fitMessagesToContextBudget(visionHistory, modelCfg);
        visionHistory = budgetResult.messages;
        if (pendingMemoryUsage?.matches?.length) {
            const memoryPresent = visionHistory.some(message => String(message?.content || '').includes('PIVOT_LONG_TERM_MEMORY_BEGIN'));
            const trimmed = !memoryPresent
                || Number(budgetResult.metadata.trimmedMemoryContexts || 0) > 0
                || Number(budgetResult.metadata.droppedMemoryContexts || 0) > 0;
            try {
                await recordMemoryUsage(userId, pendingMemoryUsage.matches, {
                    eventType: trimmed ? 'trimmed' : 'injected',
                    sessionId,
                    queryText: pendingMemoryUsage.queryText,
                    reason: trimmed ? 'context_budget_trimmed' : ''
                });
            } catch (error) {
                req.log.warn({ sessionId, userId, err: error.message }, '长期记忆实际注入事件记录失败');
            }
        }
        if (budgetResult.metadata.adjusted) {
            req.log.warn({
                sessionId,
                userId,
                modelId: modelCfg.id,
                contextBudget: budgetResult.metadata
            }, '聊天上下文已按模型窗口自动裁剪');
            writeSse(JSON.stringify({
                type: 'context_budget',
                status: 'trimmed',
                message: '本次请求内容较长，已自动减少较早历史或知识库片段后继续生成。',
                contextBudget: budgetResult.metadata
            }));
        } else {
            req.log.info({
                sessionId,
                userId,
                modelId: modelCfg.id,
                inputTokens: budgetResult.metadata.inputTokensAfter,
                inputBudget: budgetResult.metadata.budget.inputBudget
            }, '聊天上下文预算检查通过');
        }
    } catch (e) {
        releaseSemaphore?.();
        if (e instanceof ContextLengthExceededError || e.code === 'CONTEXT_LENGTH_EXCEEDED') {
            req.log.warn({
                sessionId,
                userId,
                modelId: modelCfg.id,
                contextBudget: e.metadata
            }, '聊天请求因上下文超限被拦截');
            const payload = buildContextLengthExceededPayload(e);
            await writeChatErrorSse({
                writeSse,
                sessionId,
                userId,
                modelId: modelCfg.id,
                error: payload.error,
                detail: payload.detail,
                code: payload.code,
                persist: persistOnError,
                log: req.log
            });
            return { errorEnded: true };
        }
        throw e;
    }

    const finalRagContext = shouldRetrieveRag && ragResult?.status === 'fulfilled' ? ragResult.value || '' : '';
    return {
        visionHistory,
        historyKnowledgeEvidence,
        effectiveUserPrompt,
        retrievalQuery,
        retrievalPlan,
        ragContext: finalRagContext,
        wikiEvidence: activeWiki ? { pages: activeWiki.pages.map(page => ({ id: page.id })), scope: effectiveRagScope } : null,
        ragSourceSummary: finalRagContext ? summarizeRagContextSources(finalRagContext, 20) : null,
        ragGrounding: {
            toolNotice,
            required: Boolean(
                shouldRetrieveRag
                && ragResult?.status === 'fulfilled'
                && ragResult.value
            ),
            overview: useKnowledgeOverview,
            query: retrievalQuery,
            followUpResolved: retrievalPlan.followUpResolved
        },
        disableChatThinking,
        chatStepContext,
        routePlan
    };
}

module.exports = {
    appendMcpContextForFinalAnswer,
    assembleChatContext,
    buildMcpFollowupInstruction,
    filterChatMcpToolsByAllowlist,
    requiresMcpConsentForRoute,
    pruneChatToolCandidates
};
