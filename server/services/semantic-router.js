const crypto = require('crypto');
const { getEmbeddingConfigAsync } = require('./rag-config');
const { generateEmbedding, cosineSimilarity, normalizeRetrievalScope } = require('./rag-index');
const knowledgeCatalogIndex = require('./knowledge-catalog-index');
const mcpToolCatalogIndex = require('./mcp-tool-catalog-index');
const { getChatAutoRouteConfig } = require('./chat-route-config');
const { recordChatRouteMetric } = require('./chat-route-observability');
const {
    detectBrowserVisitIntent,
    detectExplicitMcpCapabilityIntent,
    detectReportFileInventoryIntent,
    detectStrongDataQueryIntent
} = require('./chat-mcp-context');
const { logger } = require('../logger');
const { resolveRoutingDecision } = require('./decision-routing');
const { buildDecisionActionCandidate } = require('./decision-action-catalog');
const { getPrimaryTenantId } = require('./enterprise-access');
const { getCapabilityDecision } = require('./chat-capability-decision');
const { resolveChatRequestScope, constrainChatDecision, toolAllowedByRequestScope } = require('./chat-request-scope');
const { currentRequestText } = require('./chat-request-constraints');

const MAX_ROUTE_OVERRIDE_COLLECTIONS = 50;
const MAX_ROUTE_OVERRIDE_TOOLS = 100;
const MAX_ROUTE_OVERRIDE_WIKI_SPACES = 10;

function normalizeBoolean(value, fallback = false) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    const text = String(value).trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(text)) return true;
    if (['false', '0', 'no', 'off'].includes(text)) return false;
    return fallback;
}

function normalizeCollectionIds(value, max = MAX_ROUTE_OVERRIDE_COLLECTIONS) {
    const values = Array.isArray(value) ? value : [value];
    return [...new Set(values
        .map(item => Number.parseInt(item, 10))
        .filter(item => Number.isSafeInteger(item) && item > 0))]
        .slice(0, max);
}

function normalizeToolNames(value, max = MAX_ROUTE_OVERRIDE_TOOLS) {
    const values = Array.isArray(value) ? value : [value];
    return [...new Set(values
        .map(item => String(item || '').trim())
        .filter(item => /^mcp\.\d+\.[A-Za-z0-9_.-]{1,180}$/.test(item)))]
        .slice(0, max);
}

function normalizeRouteOverrides(value = {}) {
    const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const docIds = normalizeRetrievalScope({ docIds: raw.docIds ?? raw.documentIds ?? raw.docId }).docIds;
    return {
        collections: normalizeCollectionIds(raw.collections ?? raw.collectionIds),
        ...(docIds.length ? { docIds } : {}),
        wikiSpaces: normalizeCollectionIds(raw.wikiSpaces ?? raw.wikiSpaceIds ?? raw.wikiSpaceId, MAX_ROUTE_OVERRIDE_WIKI_SPACES),
        // 一次性“带着资料去聊天”会同时携带专题库和标签。标签是检索范围
        // 的一部分，不能在覆盖参数的清理阶段被静默丢弃而扩大到整个专题库。
        tagNames: normalizeRetrievalScope({ tagNames: raw.tagNames ?? raw.tagName ?? raw.tags }).tagNames,
        tools: normalizeToolNames(raw.tools ?? raw.toolNames),
        excludedTools: normalizeToolNames(raw.excludedTools ?? raw.excludeTools),
        forceRag: normalizeBoolean(raw.forceRag ?? raw.useKnowledgeBase ?? raw.requireRag, false),
        excludeRag: normalizeBoolean(raw.excludeRag ?? raw.disableRag, false),
        excludeTools: normalizeBoolean(raw.excludeTools ?? raw.disableTools, false)
    };
}

function filterChatToolOverrides(tools, overrides) {
    if (overrides.excludeTools) return [];
    const selected = new Set(overrides.tools);
    const excluded = new Set(overrides.excludedTools);
    return tools.filter(tool => {
        const name = String(tool?.fullName || tool?.name || '');
        return !excluded.has(name) && (!selected.size || selected.has(name));
    });
}

function routePromptHash(prompt = '') {
    return `sha256:${crypto.createHash('sha256').update(String(prompt || '')).digest('hex')}`;
}

function normalizeRoutePrompt(value = '') {
    return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 16000);
}

function lexicalTokens(value = '') {
    const text = String(value || '').toLowerCase();
    const tokens = new Set();
    (text.match(/[a-z0-9_./-]{2,}/g) || []).forEach(token => tokens.add(token));
    const chinese = text.replace(/[^\u4e00-\u9fff]/g, '');
    for (let index = 0; index < chinese.length - 1; index += 1) tokens.add(chinese.slice(index, index + 2));
    return tokens;
}

function lexicalSimilarity(left = '', right = '') {
    const leftTokens = lexicalTokens(left);
    const rightTokens = lexicalTokens(right);
    if (!leftTokens.size || !rightTokens.size) return 0;
    let shared = 0;
    for (const token of leftTokens) {
        if (rightTokens.has(token)) shared += 1;
    }
    const promptCoverage = shared / leftTokens.size;
    const dice = (2 * shared) / (leftTokens.size + rightTokens.size);
    return Math.min(promptCoverage, dice * 4);
}

function isConversationOnlyPrompt(prompt = '') {
    const text = normalizeRoutePrompt(prompt);
    if (!text) return true;
    if (/^(?:你好|您好|嗨|在吗|谢谢|感谢|再见|晚安|早上好|下午好)[！!。,.，？?]*$/u.test(text)) return true;
    return /(?:^|\s)(?:翻译|润色|改写|续写|写一封|写个|起草|总结以下内容)(?:\s|$)/u.test(text)
        && !/(?:制度|流程|规定|政策|手册|资料库|知识库|数据库|数据表|文件|报表|工具|mcp)/iu.test(text);
}

function explicitlyRequestsKnowledgeSearch(prompt = '') {
    if (!/(?:知识库|资料库|文档库|knowledge\s*base)/iu.test(prompt)) return false;
    const text = currentRequestText(prompt);
    return /^(?:(?:请|帮我|麻烦|先)\s*)*(?:(?:从|在|到|根据|依据|参照|用|使用)\s*(?:本单位|本公司|公司|内部)?(?:的)?(?:知识库|资料库|文档库)(?:中|里)?\s*(?:查|搜索|检索|找|回答|解释|说明|核对|引用|[，,:：])|(?:查|查询|查阅|查找|搜索|检索)\s*(?:一下)?(?:本单位|本公司|公司|内部)?(?:的)?(?:知识库|资料库|文档库))|^(?:please\s+)?(?:search|query|look\s+up|retrieve\s+from|answer\s+from)\s+(?:the\s+|our\s+)?knowledge\s*base\b/iu.test(text);
}

function requiresKnowledgeRetrieval(prompt = '') {
    const text = normalizeRoutePrompt(prompt);
    if (!text || isConversationOnlyPrompt(text)) return false;
    const explicitKnowledgeRequest = /(?:知识库|资料库|文档库|内部资料|公司资料).{0,24}(?:检索|查询|查找|查阅|搜索|依据|引用|回答)|(?:检索|查询|查找|查阅|搜索|依据|引用).{0,24}(?:知识库|资料库|文档库|内部资料|公司资料|制度|规定|政策|手册)/iu.test(text);
    const explicitEnglishKnowledgeRequest = /\b(?:search|look\s*up|retrieve|use|cite|answer\s+from)\b.{0,48}\b(?:knowledge\s*base|internal\s+(?:docs?|polic(?:y|ies)|handbook)|documentation)\b|\b(?:knowledge\s*base|internal\s+(?:docs?|polic(?:y|ies)|handbook))\b.{0,48}\b(?:search|look\s*up|retrieve|use|cite)\b/iu.test(text);
    // “写一份制度/总结文档”是在创作文本，不应因为含“制度、文档”就检索；
    // 明确要求“根据知识库写”时则仍由上面的显式意图放行。
    if (!explicitKnowledgeRequest && !explicitEnglishKnowledgeRequest && /(?:写|撰写|起草|生成|润色|改写|翻译|总结|制定|设计).{0,48}(?:制度|规定|政策|流程|手册|文档|材料|方案|申请|邮件|通知)/iu.test(text)) return false;
    const controlledKnowledgeQuestion = /(?:公司|本公司|本单位|本部门|内部|现行|现有|组织).{0,18}(?:制度|规定|政策|流程|手册|审批口径|报销规则|预算标准|预算|标准|福利|补贴|婚假|年假|产假|病假|事假|陪产假|育儿假|探亲假|休假|调休|薪资|薪酬|绩效|试用期|入职|离职|晋升|职级|加班|考勤)/iu.test(text)
        || /(?:制度|规定|政策|手册|审批流程|报销规则).{0,18}(?:如何|怎样|什么|哪些|要求|规则|审批|报销|适用)/iu.test(text)
        || /(?:解释|说明|介绍|了解|查询|查阅|依据).{0,24}(?:制度|规定|政策|手册|审批流程|报销规则)/iu.test(text)
        // 差旅报销、发票合规、审批、假期考勤等是典型的组织受控流程；它们是实际需要
        // 内部依据的业务问答，但不把一般性“写报告/分析数据”纳入其中。
        || /(?:差旅|出差|报销|发票|审批|采购|合同|请假|考勤|婚假|年假|产假|陪产假|育儿假|病假|调休).{0,24}(?:如何|怎样|怎么|几天|多少|哪些|需要|流程|规定|政策|标准|审批|报销|办理|适用)/iu.test(text);
    return explicitKnowledgeRequest || explicitEnglishKnowledgeRequest || controlledKnowledgeQuestion || explicitlyRequestsKnowledgeSearch(text);
}

function toolText(tool = {}) {
    return [tool.fullName, tool.name, tool.serverName, tool.serverType, tool.description]
        .map(value => String(value || '').toLowerCase())
        .join(' ');
}

function isDataTool(tool = {}) {
    return /(?:\bdb\.|database|query|readonly|sql|table|collection|duckdb|数据|查询|统计)/iu.test(toolText(tool));
}

function isReportTool(tool = {}) {
    return /(?:report|reports\.|报表|文件|目录|file)/iu.test(toolText(tool));
}

function isBrowserTool(tool = {}) {
    return /(?:browser|浏览器|网页|web)/iu.test(toolText(tool));
}

function isChartTool(tool = {}) {
    return /(?:viz\.|chart|graph|visual|图表|可视化|绘图)/iu.test(toolText(tool));
}

function toolRuleScore(tool, prompt, overrides = {}) {
    const fullName = String(tool?.fullName || '');
    if (overrides.tools.includes(fullName)) return 1;
    const strongData = detectStrongDataQueryIntent(prompt);
    const report = detectReportFileInventoryIntent(prompt);
    const browser = detectBrowserVisitIntent(prompt);
    const chart = /(?:图表|趋势图|柱状图|折线图|饼图|可视化|画图|绘图|chart|graph|plot)/iu.test(prompt);
    if (strongData && isDataTool(tool)) return 1;
    if (report && isReportTool(tool)) return 1;
    if (browser && isBrowserTool(tool)) return 1;
    if (chart && isChartTool(tool)) return 0.9;
    if (/工具库|能力库|mcp|工具调用|调用工具/iu.test(prompt)) return 0.35;
    const serverName = String(tool?.serverName || '').trim().toLowerCase();
    return serverName.length >= 2 && String(prompt || '').toLowerCase().includes(serverName) ? 0.5 : 0;
}

function safeScore(value) {
    return Number.isFinite(Number(value)) ? Math.max(0, Math.min(1, Number(value))) : 0;
}

function isResolvedDecisionActionAllowed(decision, actionId) {
    const action = String(actionId || '');
    return Array.isArray(decision?.context?.candidates)
        && decision.context.candidates.some(candidate => String(candidate?.id || '') === action && candidate?.allowed !== false);
}

function scoreCollection(entry, prompt, queryVector = []) {
    const lexical = lexicalSimilarity(prompt, `${entry.name || ''}\n${entry.description || ''}\n${(entry.domainTags || []).join(' ')}`);
    const semantic = Array.isArray(queryVector) && queryVector.length && Array.isArray(entry.vector) && entry.vector.length === queryVector.length
        ? safeScore(cosineSimilarity(queryVector, entry.vector))
        : 0;
    return {
        lexical,
        semantic,
        score: semantic > 0 ? safeScore(semantic * 0.8 + lexical * 0.2) : lexical
    };
}

function scoreTool(entry, prompt, queryVector = [], overrides = {}) {
    const lexical = lexicalSimilarity(prompt, entry.semanticSignature || '');
    const semantic = Array.isArray(queryVector) && queryVector.length && Array.isArray(entry.vector) && entry.vector.length === queryVector.length
        ? safeScore(cosineSimilarity(queryVector, entry.vector))
        : 0;
    const rule = toolRuleScore(entry.tool, prompt, overrides);
    const semanticScore = semantic > 0 ? safeScore(semantic * 0.75 + lexical * 0.25) : lexical;
    return {
        lexical,
        semantic,
        rule,
        score: safeScore(Math.max(rule, semanticScore))
    };
}

function buildLegacyExecution(state, tools = [], { ragRequested = false, ragScope = null } = {}) {
    return {
        rag: {
            // `ragEnabled` 在自适应模式中只是允许路由器检索的能力许可，并不
            // 表示旧流程中的“每一轮都检索”。关闭路由或启用影子模式时，只有
            // 明确选择资料范围/手动开启知识库的请求才走旧检索链路。
            shouldRetrieve: Boolean(ragRequested),
            scope: normalizeRetrievalScope(ragScope || state.ragScope || {}),
            queryVector: null
        },
        tools: {
            shouldPlan: Boolean(state.mcpEnabled && tools.length),
            candidates: tools
        }
    };
}

function classifyChatRouteAdmission({ prompt, state = {}, config = {} } = {}) {
    const cleanPrompt = normalizeRoutePrompt(prompt);
    const overrides = normalizeRouteOverrides(state.routeOverrides);
    const explicitScope = normalizeRetrievalScope({
        ...(state.ragScope || {}),
        ...(overrides.collections.length ? { collectionIds: overrides.collections } : {}),
        ...(overrides.docIds?.length ? { docIds: overrides.docIds } : {}),
        ...(overrides.tagNames.length ? { tagNames: overrides.tagNames } : {})
    });
    const hasExplicitScope = explicitScope.cacheKey !== 'all';
    const routeEnabled = config.enabled !== false && state.autoRouteEnabled !== false;
    const ruleRequestsRetrieval = routeEnabled && config.autoRagEnabled && !config.shadowMode && !overrides.excludeRag
        && explicitlyRequestsKnowledgeSearch(state.modelContent || prompt);
    const hasUserExplicitRagRequest = hasExplicitScope || state.ragPreference === 'enabled' || overrides.forceRag || ruleRequestsRetrieval;
    const hasExplicitRagRequest = hasUserExplicitRagRequest || getCapabilityDecision(state)?.knowledge === 'required';
    const explicitToolIntent = cleanPrompt ? detectExplicitMcpCapabilityIntent(cleanPrompt) : false;
    const semantic = getCapabilityDecision(state);
    const toolRequested = overrides.tools.length > 0 || (semantic ? semantic.tools === 'read_only' || semantic.tools === 'task' : explicitToolIntent);
    const knowledgeRequested = semantic && semantic.knowledge !== 'auto' ? semantic.knowledge === 'required' : requiresKnowledgeRetrieval(cleanPrompt);

    if (hasExplicitRagRequest || overrides.tools.length) {
        return { tier: 'explicit', reasonCode: hasExplicitRagRequest ? 'explicit_rag_request' : 'explicit_tool_override',
            overrides, explicitScope, cleanPrompt, knowledgeRequested, toolRequested, routeEnabled, hasExplicitRagRequest, hasUserExplicitRagRequest };
    }
    if (config.directPathEnabled === false) {
        return { tier: 'candidate', reasonCode: 'direct_path_disabled', overrides, explicitScope, cleanPrompt, knowledgeRequested, toolRequested, routeEnabled };
    }
    if (!routeEnabled) {
        return { tier: 'direct', reasonCode: 'route_disabled', overrides, explicitScope, cleanPrompt, knowledgeRequested, toolRequested, routeEnabled };
    }
    if (overrides.excludeRag && !toolRequested) {
        return { tier: 'direct', reasonCode: 'explicit_rag_excluded', overrides, explicitScope, cleanPrompt, knowledgeRequested, toolRequested, routeEnabled };
    }
    if (overrides.excludeTools && !knowledgeRequested) {
        return { tier: 'direct', reasonCode: 'explicit_tools_excluded', overrides, explicitScope, cleanPrompt, knowledgeRequested, toolRequested, routeEnabled };
    }
    if (knowledgeRequested || toolRequested) {
        return { tier: 'candidate', reasonCode: knowledgeRequested ? 'knowledge_candidate' : 'tool_candidate', overrides, explicitScope, cleanPrompt, knowledgeRequested, toolRequested, routeEnabled };
    }
    return { tier: 'direct', reasonCode: isConversationOnlyPrompt(cleanPrompt) ? 'conversation_only' : 'no_capability_signal', overrides, explicitScope, cleanPrompt, knowledgeRequested, toolRequested, routeEnabled };
}

function buildDirectChatRoutePlan({ prompt, taskState = null, state = {}, admission = {}, startedAt = Date.now() } = {}) {
    const cleanPrompt = String(admission.cleanPrompt || normalizeRoutePrompt(prompt));
    const overrides = admission.overrides || normalizeRouteOverrides(state.routeOverrides);
    const scope = admission.explicitScope || normalizeRetrievalScope(state.ragScope || {});
    const ragReason = state.ragEnabled === false ? 'rag_disabled'
        : overrides.excludeRag ? 'explicit_rag_excluded'
            : admission.reasonCode || 'direct_chat';
    const toolReason = overrides.excludeTools ? 'explicit_tool_excluded' : admission.reasonCode || 'direct_chat';
    return {
        version: 1,
        mode: 'direct',
        shadow: false,
        query: { textHash: routePromptHash(cleanPrompt), source: taskState ? 'task_state.retrievalQuery' : 'current_prompt' },
        taskState: taskState && typeof taskState === 'object' ? {
            hash: String(taskState.hash || ''),
            evidenceNeeds: Array.isArray(taskState.evidenceNeeds) ? taskState.evidenceNeeds.slice(0, 8) : [],
            toolIntent: taskState.toolIntent || {}
        } : null,
        rag: { action: 'skip', confidence: 0, reasonCode: ragReason, collections: [], scope, queryVector: null, fallback: 'none' },
        tools: { action: 'skip', confidence: 0, reasonCode: toolReason, candidates: [], candidateTools: [] },
        nextStep: { action: 'direct_answer', confidence: 1, reasonCode: 'direct_chat_fast_path' },
        overrides,
        decisions: null,
        execution: {
            rag: { shouldRetrieve: false, scope, queryVector: null },
            tools: { shouldPlan: false, candidates: [] },
            nextStep: { action: 'direct_answer' }
        },
        timing: { routeDurationMs: Math.max(0, Date.now() - startedAt), embeddingDurationMs: 0 }
    };
}

function buildRouteMetadata(plan = {}) {
    const rawUsage = plan.providerUsage?.usage || plan.providerUsage || {};
    const cacheDetails = rawUsage?.input_tokens_details || rawUsage?.inputTokensDetails || rawUsage?.prompt_tokens_details || {};
    const cachedInputTokens = Number(cacheDetails.cached_tokens ?? cacheDetails.cachedTokens ?? 0) || 0;
    const cacheWriteTokens = Number(cacheDetails.cache_write_tokens ?? cacheDetails.cacheWriteTokens ?? 0) || 0;
    return {
        version: 1,
        mode: String(plan.mode || 'legacy'),
        shadow: plan.shadow === true,
        taskState: plan.taskState ? {
            hash: String(plan.taskState.hash || ''),
            evidenceNeeds: Array.isArray(plan.taskState.evidenceNeeds) ? plan.taskState.evidenceNeeds.slice(0, 8) : [],
            toolIntent: plan.taskState.toolIntent || {}
        } : null,
        rag: {
            ...(plan.rag?.knowledgeEvidence ? { knowledgeEvidence: plan.rag.knowledgeEvidence } : {}),
            ...(plan.rag?.citations?.length ? { citations: plan.rag.citations.slice(0, 20) } : {}),
            action: String(plan.rag?.action || 'skip'),
            confidence: Number(plan.rag?.confidence || 0),
            reasonCode: String(plan.rag?.reasonCode || ''),
            grounding: plan.rag?.grounding ? {
                status: String(plan.rag.grounding.status || ''),
                accepted: plan.rag.grounding.accepted === true,
                sourceCount: Number(plan.rag.grounding.sourceCount || 0),
                citedSourceIndexes: Array.isArray(plan.rag.grounding.citedSourceIndexes)
                    ? plan.rag.grounding.citedSourceIndexes.slice(0, 20).map(Number)
                    : []
            } : null,
            collections: (plan.rag?.collections || []).map(item => ({
                id: Number(item.id),
                name: String(item.name || ''),
                confidence: Number(item.confidence || 0)
            }))
        },
        tools: {
            action: String(plan.tools?.action || 'skip'),
            confidence: Number(plan.tools?.confidence || 0),
            reasonCode: String(plan.tools?.reasonCode || ''),
            candidates: (plan.tools?.candidates || []).map(item => ({
                fullName: String(item.fullName || ''),
                name: String(item.name || ''),
                confidence: Number(item.confidence || 0)
            }))
        },
        nextStep: {
            action: String(plan.nextStep?.action || 'direct_answer'),
            confidence: Number(plan.nextStep?.confidence || 0),
            reasonCode: String(plan.nextStep?.reasonCode || '')
        },
        decisions: Object.values(plan.decisions || {}).filter(Boolean).slice(0, 4).map(decision => {
            const item = {
                decisionId: String(decision.decisionId || ''),
                scenario: String(decision.context?.scenario || ''),
                selectedActionId: String(decision.selectedActionId || ''),
                allowedActionIds: (decision.context?.candidates || [])
                    .filter(candidate => candidate?.allowed !== false)
                    .map(candidate => String(candidate?.id || ''))
                    .filter(Boolean)
                    .slice(0, 16)
            };
            if (decision.policy?.suggestedActionId && decision.policy.suggestedActionId !== decision.selectedActionId) {
                item.suggestedActionId = String(decision.policy.suggestedActionId);
            }
            if (Number.isFinite(decision.policy?.confidence)) {
                item.confidence = Number(decision.policy.confidence);
            }
            return item;
        }),
        timing: {
            routeDurationMs: Math.max(0, Math.round(Number(plan.timing?.routeDurationMs || 0))),
            embeddingDurationMs: Math.max(0, Math.round(Number(plan.timing?.embeddingDurationMs || 0)))
        },
        ...(cachedInputTokens > 0 || cacheWriteTokens > 0 ? {
            promptCache: { cachedInputTokens, cacheWriteTokens }
        } : {})
    };
}

function buildRouteSseEvent(plan = {}) {
    const metadata = buildRouteMetadata(plan);
    return {
        type: 'route',
        status: plan.shadow ? 'shadow' : 'resolved',
        ...metadata
    };
}

function createSemanticRouter(deps = {}) {
    const resolveDecision = deps.resolveBusinessDecision || resolveRoutingDecision;

    async function resolveRouteDecisions({ taskState, user, modelCfg = null, state, rag, tools, routeEnabled, hasExplicitRagRequest, overrides, evaluateRag = false, evaluateTools = false, env, signal }) {
        const ragFallback = rag.action === 'retrieve' ? 'retrieve' : 'skip';
        // 影子模式只禁止改变执行路径，不能缩窄可比较候选；否则学习型提供器
        // 永远只能复述现有路由，无法产生可用于评估的替代建议。
        const ragFixed = !routeEnabled || hasExplicitRagRequest || overrides.excludeRag || !state.ragEnabled || Boolean(getCapabilityDecision(state));
        const ragCandidates = [
            buildDecisionActionCandidate('chat.rag', 'retrieve', { allowed: ragFixed ? ragFallback === 'retrieve' : true }),
            buildDecisionActionCandidate('chat.rag', 'skip', { allowed: ragFixed ? ragFallback === 'skip' : true })
        ];
        const toolFallback = tools.action === 'propose' ? 'propose' : tools.action === 'candidate_only' ? 'candidate_only' : 'skip';
        // `@工具` 是用户给出的明确范围：智能路由只能在该范围内规划，不能
        // 改判为 skip。权限、白名单、授权与审批仍在此前的候选治理链路生效。
        const toolFixed = !routeEnabled || overrides.excludeTools || overrides.tools.length > 0 || Boolean(getCapabilityDecision(state));
        const toolCandidates = [
            buildDecisionActionCandidate('chat.tools', 'propose', { allowed: toolFixed ? toolFallback === 'propose' : Boolean(state.mcpEnabled && tools.candidateTools.length) }),
            buildDecisionActionCandidate('chat.tools', 'candidate_only', { allowed: toolFixed ? toolFallback === 'candidate_only' : Boolean(!state.mcpEnabled && tools.candidates.length) }),
            buildDecisionActionCandidate('chat.tools', 'skip', { allowed: toolFixed ? toolFallback === 'skip' : true })
        ];
        // 用户显式选择知识库或 @工具 时，系统必须尊重该执行意图。决策器仍可
        // 参与工具/资料的候选排序，但不得以“先澄清”把明确请求变成不执行。
        const nextStepFixed = !routeEnabled || hasExplicitRagRequest || overrides.tools.length > 0 || Boolean(getCapabilityDecision(state));
        const nextStepCandidates = [
            buildDecisionActionCandidate('chat.next_step', 'direct_answer', { allowed: true }),
            buildDecisionActionCandidate('chat.next_step', 'clarify', { allowed: !nextStepFixed })
        ];
        const scoreMap = (items, selected) => Object.fromEntries(items.map(item => [item.id, item.id === selected ? 0.98 : 0.02]));
        let resolvedTenantId = user?.tenant_id ?? null;
        if (!resolvedTenantId && user?.id) {
            try { resolvedTenantId = await (state.getDecisionTenantId ? state.getDecisionTenantId() : getPrimaryTenantId(user.id)); } catch (_) {}
        }
        const shared = { taskState, tenantId: resolvedTenantId, userId: user?.id ?? null, user, modelCfg, sessionId: state.sessionId || '', env, signal };
        const [ragDecision, toolDecision, nextStepDecision] = await Promise.all([
            evaluateRag ? resolveDecision({ ...shared, scenario: 'chat.rag', candidates: ragCandidates, fallbackActionId: ragFallback, actionScores: scoreMap(ragCandidates, ragFallback) }) : Promise.resolve(null),
            evaluateTools ? resolveDecision({ ...shared, scenario: 'chat.tools', candidates: toolCandidates, fallbackActionId: toolFallback, actionScores: scoreMap(toolCandidates, toolFallback) }) : Promise.resolve(null),
            resolveDecision({ ...shared, scenario: 'chat.next_step', candidates: nextStepCandidates, fallbackActionId: 'direct_answer', actionScores: scoreMap(nextStepCandidates, 'direct_answer') })
        ]);
        return { rag: ragDecision, tools: toolDecision, nextStep: nextStepDecision };
    }

    const getConfig = deps.getChatAutoRouteConfig || getChatAutoRouteConfig;
    const getEmbedding = deps.getEmbeddingConfig || getEmbeddingConfigAsync;
    const generateQueryEmbedding = deps.generateEmbedding || generateEmbedding;
    const catalogIndex = deps.knowledgeCatalogIndex || knowledgeCatalogIndex;
    const toolIndex = deps.mcpToolCatalogIndex || mcpToolCatalogIndex;
    const recordMetric = deps.recordChatRouteMetric || recordChatRouteMetric;

    async function resolveRoutePlan({ prompt, taskState = null, user, modelCfg = null, state = {}, requestScope: assembledScope = null, availableMcpTools = [], signal = null, onQueryEmbedding, env = process.env } = {}) {
        const startedAt = Date.now();
        const requestScope = assembledScope || resolveChatRequestScope(state.modelContent || prompt, { ...state, ...(state.requestScope || {}) });
        if (requestScope.excludeKnowledge) state = { ...state, ragEnabled: false, routeOverrides: { ...state.routeOverrides, excludeRag: true, forceRag: false } };
        if (state.intentDecision) state = { ...state, intentDecision: constrainChatDecision(state.intentDecision, requestScope) };
        availableMcpTools = availableMcpTools.filter(tool => toolAllowedByRequestScope(tool, requestScope));
        const config = getConfig(env);
        state = { ...state, routeConfig: config };
        const structuredTaskState = taskState && typeof taskState === 'object'
            ? taskState
            : state.taskState && typeof state.taskState === 'object' ? state.taskState : null;
        const admission = classifyChatRouteAdmission({
            prompt: structuredTaskState?.retrievalQuery || structuredTaskState?.currentQuestion || prompt,
            state,
            config
        });
        const cleanPrompt = admission.cleanPrompt;
        const overrides = admission.overrides;
        const legacyTools = filterChatToolOverrides(availableMcpTools, overrides);
        const routeEnabled = admission.routeEnabled;
        if (admission.tier === 'direct') {
            const plan = buildDirectChatRoutePlan({ prompt: cleanPrompt, taskState: structuredTaskState, state, admission, startedAt });
            recordMetric({
                routeMode: plan.mode,
                ragAction: plan.rag.action,
                toolAction: plan.tools.action,
                routeDurationMs: plan.timing.routeDurationMs,
                embeddingDurationMs: 0,
                ragCandidates: 0,
                toolCandidates: 0,
                error: false
            });
            return plan;
        }
        const shadow = routeEnabled && config.shadowMode;
        const explicitScope = admission.explicitScope;
        const hasExplicitScope = explicitScope.cacheKey !== 'all';
        // “带着问题去聊天”和手动开启知识库都代表用户的明确检索意图。
        // 此时智能路由只能优化排序与范围，不能把该轮请求误判为无需检索。
        const hasExplicitRagRequest = admission.hasExplicitRagRequest === true;
        const legacyRagRequested = Boolean(state.ragEnabled) && (
            hasExplicitRagRequest
            // 没有 ragPreference 是旧客户端的请求；保留它的显式 ragEnabled
            // 语义，避免升级服务端后意外关闭原有手动检索。
            || !['auto', 'enabled', 'disabled'].includes(String(state.ragPreference || '').toLowerCase())
        );
        const legacyExecution = buildLegacyExecution(state, legacyTools, {
            ragRequested: legacyRagRequested,
            ragScope: hasExplicitScope ? explicitScope : state.ragScope
        });
        const mode = !routeEnabled ? 'disabled' : shadow ? 'shadow' : (hasExplicitRagRequest || overrides.tools.length || overrides.excludeRag || overrides.excludeTools) ? 'explicit' : 'auto';
        let queryVector = null;
        let embeddingDurationMs = 0;
        let embeddingError = '';
        const knowledgeRequested = admission.knowledgeRequested;
        const explicitToolIntent = cleanPrompt ? detectExplicitMcpCapabilityIntent(cleanPrompt) : false;
        const toolRequested = admission.toolRequested;
        // 路由本身是按需增强，不是每一轮对话的前置成本。普通问答不读取
        // 目录、不计算 embedding，也不把“可能有工具”转换为授权弹窗。
        const needAutoRag = routeEnabled && config.autoRagEnabled && state.ragEnabled && !hasExplicitRagRequest && !overrides.excludeRag && knowledgeRequested;
        const needAutoTools = routeEnabled && config.autoToolDiscoveryEnabled && !overrides.excludeTools && toolRequested;

        if ((needAutoRag || needAutoTools) && cleanPrompt) {
            const embeddingConfig = await getEmbedding(user?.id || null);
            if (embeddingConfig?.http?.url) {
                const embeddingStartedAt = Date.now();
                try {
                    queryVector = await generateQueryEmbedding(cleanPrompt, null, embeddingConfig.http, user?.id || null, {
                        user,
                        signal,
                        timeoutMs: config.embeddingTimeoutMs,
                        source: 'chat_route_query'
                    });
                } catch (error) {
                    embeddingError = String(error?.code || error?.message || 'embedding_unavailable').slice(0, 120);
                    logger.warn({ err: error.message, userId: user?.id }, '对话自适应路由 Embedding 不可用，已安全降级');
                } finally {
                    embeddingDurationMs = Date.now() - embeddingStartedAt;
                    onQueryEmbedding?.({ text: cleanPrompt, vector: queryVector });
                }
            } else {
                embeddingError = 'embedding_not_configured';
            }
        }

        const rag = {
            action: 'skip',
            confidence: 0,
            reasonCode: '',
            collections: [],
            scope: explicitScope,
            queryVector,
            fallback: embeddingError ? 'lexical_or_skip' : 'none'
        };
        if (!state.ragEnabled || overrides.excludeRag) {
            rag.reasonCode = overrides.excludeRag ? 'explicit_rag_excluded' : 'rag_disabled';
        } else if (hasExplicitRagRequest) {
            rag.action = 'retrieve';
            rag.reasonCode = hasExplicitScope ? 'explicit_rag_scope' : 'explicit_rag_request';
        } else if (!routeEnabled || !config.autoRagEnabled) {
            if (legacyRagRequested) {
                rag.action = 'retrieve';
                rag.reasonCode = 'legacy_rag_scope';
                rag.scope = hasExplicitScope ? explicitScope : normalizeRetrievalScope(state.ragScope || {});
            } else {
                rag.reasonCode = 'rag_not_requested';
            }
        } else if (!needAutoRag) {
            rag.reasonCode = isConversationOnlyPrompt(cleanPrompt) ? 'conversation_only' : 'rag_not_requested';
        } else {
            try {
                const embeddingConfig = await getEmbedding(user?.id || null);
                const entries = await catalogIndex.getVisibleEntries({ user, embeddingConfig });
                const scored = entries
                    .map(entry => ({ entry, ...scoreCollection(entry, cleanPrompt, queryVector || []) }))
                    .sort((left, right) => right.score - left.score || right.semantic - left.semantic)
                    .slice(0, config.maxCollections);
                const best = scored[0];
                const threshold = queryVector?.length ? config.ragThreshold : Math.min(config.ragThreshold, 0.34);
                const grayThreshold = queryVector?.length ? config.ragGrayThreshold : Math.min(config.ragGrayThreshold, 0.18);
                if (!entries.length) {
                    // 目录还未建成、刚升级或没有可用元数据时，不能因增强层让
                    // 原本的 RAG 消失；回到现有全范围检索，由底层访问控制兜底。
                    rag.action = 'retrieve';
                    rag.reasonCode = 'catalog_unavailable_fallback';
                    rag.scope = normalizeRetrievalScope(state.ragScope || {});
                } else if (best && best.score >= threshold) {
                    rag.action = 'retrieve';
                    rag.confidence = best.score;
                    rag.reasonCode = best.semantic > 0 ? 'collection_semantic_match' : 'collection_lexical_match';
                    rag.collections = scored.filter(item => item.score >= grayThreshold).map(item => ({
                        id: item.entry.collectionId,
                        name: item.entry.name,
                        confidence: item.score
                    }));
                    rag.scope = normalizeRetrievalScope({ collectionIds: rag.collections.map(item => item.id) });
                } else if (embeddingError) {
                    // HTTP Embedding 暂不可用时保持原链路可用性，不把“无法路由”
                    // 误判成“无需知识”。
                    rag.action = 'retrieve';
                    rag.confidence = best?.score || 0;
                    rag.reasonCode = 'embedding_fallback_legacy_rag';
                    rag.scope = normalizeRetrievalScope(state.ragScope || {});
                } else {
                    rag.confidence = best?.score || 0;
                    rag.reasonCode = best && best.score >= grayThreshold ? 'rag_low_confidence' : entries.length ? 'rag_no_match' : 'no_accessible_collection';
                }
                if (entries.some(entry => !Array.isArray(entry.vector) || entry.vector.length === 0)) {
                    catalogIndex.scheduleRefresh(entries, { user, embeddingConfig });
                }
            } catch (error) {
                // 目录索引只是用来缩小检索范围的增强层。读取失败（例如迁移、
                // 数据库瞬断或后台刷新）绝不能让原本已经启用的 RAG 整体消失。
                // 这里退回旧的全范围检索；底层检索仍会执行访问控制。
                rag.action = 'retrieve';
                rag.scope = normalizeRetrievalScope(state.ragScope || {});
                rag.reasonCode = 'rag_router_fallback_legacy';
                rag.routeError = true;
                rag.fallback = 'legacy_on_router_error';
                logger.warn({ err: error.message, userId: user?.id }, '知识库自适应路由失败，已回退原有全范围检索');
            }
        }

        const tools = {
            action: 'skip',
            confidence: 0,
            reasonCode: '',
            candidates: [],
            candidateTools: []
        };
        if (overrides.excludeTools) {
            tools.reasonCode = 'explicit_tool_excluded';
        } else if (overrides.tools.length && !legacyTools.length) {
            tools.reasonCode = 'explicit_tool_unavailable';
        } else if (!state.mcpEnabled && (!routeEnabled || !config.autoToolDiscoveryEnabled)) {
            tools.action = explicitToolIntent || overrides.tools.length ? 'candidate_only' : 'skip';
            tools.reasonCode = tools.action === 'candidate_only' ? 'mcp_consent_required' : 'mcp_disabled';
        } else if (state.mcpEnabled && (!routeEnabled || !config.autoToolDiscoveryEnabled)) {
            tools.action = 'propose';
            tools.reasonCode = 'legacy_tool_candidates';
            tools.candidateTools = legacyTools;
        } else if (!needAutoTools) {
            tools.reasonCode = isConversationOnlyPrompt(cleanPrompt) ? 'conversation_only' : 'tool_not_requested';
        } else {
            if (overrides.tools.length) tools.reasonCode = 'explicit_tool_override';
            if (!legacyTools.length) {
                tools.reasonCode = tools.reasonCode || 'no_authorized_tool';
            } else {
                try {
                    const embeddingConfig = await getEmbedding(user?.id || null);
                    const entries = await toolIndex.getEntries(legacyTools, { embeddingConfig, userId: user?.id || null });
                    const scored = entries
                        .map(entry => ({ entry, ...scoreTool(entry, cleanPrompt, queryVector || [], overrides) }))
                        .sort((left, right) => right.score - left.score || right.rule - left.rule)
                        .slice(0, config.maxToolCandidates);
                    const best = scored[0];
                    const forced = overrides.tools.length > 0 || getCapabilityDecision(state)?.tools === 'read_only' || (explicitToolIntent && (best?.score >= 0.2 || best?.rule > 0));
                    // 未授权时，只有可操作的外部能力请求才值得中断对话要求确认。
                    // 泛泛提及“数据库表”“工具库”可能只是概念问答；若先弹授权、
                    // 授权后规划器又返回 none，会形成误导性的两阶段矛盾。
                    const needsMcpConsent = !state.mcpEnabled;
                    const qualified = forced || (best && best.score >= config.toolThreshold);
                    const consentWarranted = !needsMcpConsent || explicitToolIntent || overrides.tools.length > 0;
                    if (best && qualified && consentWarranted) {
                        tools.action = state.mcpEnabled ? 'propose' : 'candidate_only';
                        tools.confidence = best.score;
                        tools.reasonCode = tools.reasonCode || (best.rule > 0 ? 'tool_rule_match' : best.semantic > 0 ? 'tool_semantic_match' : 'tool_lexical_match');
                        tools.candidateTools = state.mcpEnabled ? scored.map(item => item.entry.tool) : [];
                        tools.candidates = scored.map(item => ({
                            fullName: String(item.entry.tool?.fullName || ''),
                            name: String(item.entry.tool?.name || item.entry.tool?.fullName || ''),
                            confidence: item.score,
                            reasonCode: item.rule > 0 ? 'rule_match' : item.semantic > 0 ? 'semantic_match' : 'lexical_match'
                        }));
                    } else {
                        tools.confidence = best?.score || 0;
                        tools.reasonCode = 'tool_no_match';
                    }
                    if (entries.some(entry => !Array.isArray(entry.vector) || entry.vector.length === 0)) {
                        toolIndex.scheduleRefresh(entries, { user, embeddingConfig });
                    }
                } catch (error) {
                    tools.reasonCode = 'tool_router_error';
                    logger.warn({ err: error.message, userId: user?.id }, '工具自适应路由失败，已回退现有工具候选链路');
                    // 目录异常不等于用户需要工具。只有本轮已明确提出外部能力
                    // 请求，才保留授权/执行入口；其余情况直接回答。
                    tools.action = state.mcpEnabled ? 'propose' : explicitToolIntent ? 'candidate_only' : 'skip';
                    tools.candidateTools = state.mcpEnabled ? legacyTools : [];
                }
            }
        }

        if (!tools.candidates.length && tools.candidateTools.length) {
            tools.candidates = tools.candidateTools.slice(0, config.maxToolCandidates).map(tool => ({
                fullName: String(tool?.fullName || ''),
                name: String(tool?.name || tool?.fullName || ''),
                confidence: tools.confidence,
                reasonCode: tools.reasonCode
            }));
        }

        const nextStep = {
            action: 'direct_answer',
            confidence: 0,
            reasonCode: 'existing_chat_generation'
        };
        let routeDecisions = null;
        // 仅当用户显式发起资料检索且不存在前置意图决策与工具候选时，跳过决策服务；
        // 已有前置意图决策（如 chat.execution）的同轮请求仍记录 chat.next_step 审计。
        const skipDecisionService = admission.hasUserExplicitRagRequest === true
            && !getCapabilityDecision(state)
            && !needAutoTools
            && !overrides.tools.length;
        try {
            if (!skipDecisionService) {
                routeDecisions = await resolveRouteDecisions({
                    taskState: structuredTaskState || { hash: '', evidenceNeeds: [], toolIntent: {} },
                    user,
                    modelCfg,
                    state,
                    rag,
                    tools,
                    routeEnabled,
                    shadow,
                    hasExplicitRagRequest,
                    overrides,
                    evaluateRag: needAutoRag,
                    evaluateTools: needAutoTools && (tools.action === 'propose' || tools.action === 'candidate_only'),
                    env,
                    signal
                });
            }
            const selectedRagAction = routeDecisions?.rag?.selectedActionId;
            const selectedToolAction = routeDecisions?.tools?.selectedActionId;
            const selectedNextStepAction = routeDecisions?.nextStep?.selectedActionId;
            if (!shadow && routeDecisions?.rag?.policy?.applied
                && isResolvedDecisionActionAllowed(routeDecisions.rag, selectedRagAction)
                && ['retrieve', 'skip'].includes(selectedRagAction) && selectedRagAction !== rag.action) {
                rag.action = selectedRagAction;
                rag.confidence = routeDecisions.rag.policy.confidence;
                rag.reasonCode = 'decision_policy_' + routeDecisions.rag.policy.reasonCode;
            }
            // 即便上游决策提供器异常返回了未允许的动作，也不能推翻用户用
            // `@工具` 指定的受治理候选。显式排除同样由既有 fallback 固定。
            if (!shadow && !overrides.tools.length && routeDecisions?.tools?.policy?.applied
                && isResolvedDecisionActionAllowed(routeDecisions.tools, selectedToolAction)
                && ['propose', 'candidate_only', 'skip'].includes(selectedToolAction) && selectedToolAction !== tools.action) {
                tools.action = selectedToolAction;
                tools.confidence = routeDecisions.tools.policy.confidence;
                tools.reasonCode = 'decision_policy_' + routeDecisions.tools.policy.reasonCode;
                if (selectedToolAction === 'skip') tools.candidateTools = [];
            }
            if (!shadow && routeDecisions?.nextStep?.policy?.applied
                && isResolvedDecisionActionAllowed(routeDecisions.nextStep, selectedNextStepAction)
                && ['direct_answer', 'clarify'].includes(selectedNextStepAction) && selectedNextStepAction !== nextStep.action) {
                nextStep.action = selectedNextStepAction;
                nextStep.confidence = routeDecisions.nextStep.policy.confidence;
                nextStep.reasonCode = 'decision_policy_' + routeDecisions.nextStep.policy.reasonCode;
            }
        } catch (error) {
            logger.warn({ err: error.message, userId: user?.id }, '统一业务决策器不可用，已保持现有路由结果');
        }

        const plan = {
            version: 1,
            mode,
            shadow,
            query: { textHash: routePromptHash(cleanPrompt), source: structuredTaskState ? 'task_state.retrievalQuery' : 'current_prompt' },
            taskState: structuredTaskState ? {
                hash: String(structuredTaskState.hash || ''),
                evidenceNeeds: Array.isArray(structuredTaskState.evidenceNeeds) ? structuredTaskState.evidenceNeeds.slice(0, 8) : [],
                toolIntent: structuredTaskState.toolIntent || {}
            } : null,
            rag,
            tools,
            nextStep,
            overrides,
            decisions: routeDecisions,
            execution: shadow ? { ...legacyExecution, nextStep: { action: 'direct_answer' } } : {
                rag: {
                    shouldRetrieve: nextStep.action !== 'clarify' && rag.action === 'retrieve',
                    scope: rag.scope,
                    queryVector: rag.queryVector
                },
                tools: {
                    shouldPlan: nextStep.action !== 'clarify' && state.mcpEnabled && tools.action === 'propose' && tools.candidateTools.length > 0,
                    candidates: tools.candidateTools
                },
                nextStep: { action: nextStep.action }
            },
            timing: {
                routeDurationMs: Date.now() - startedAt,
                embeddingDurationMs
            }
        };
        recordMetric({
            routeMode: mode,
            ragAction: rag.action,
            toolAction: tools.action,
            routeDurationMs: plan.timing.routeDurationMs,
            embeddingDurationMs,
            ragCandidates: rag.collections.length,
            toolCandidates: tools.candidates.length,
            error: rag.routeError === true || ['tool_router_error'].includes(tools.reasonCode)
        });
        return plan;
    }

    return { resolveRoutePlan };
}

const defaultRouter = createSemanticRouter();

module.exports = {
    ...defaultRouter,
    filterChatToolOverrides,
    buildRouteMetadata,
    buildRouteSseEvent,
    createSemanticRouter,
    explicitlyRequestsKnowledgeSearch,
    isConversationOnlyPrompt,
    requiresKnowledgeRetrieval,
    normalizeRouteOverrides,
    scoreTool
};
