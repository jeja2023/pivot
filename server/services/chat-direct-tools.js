'use strict';

const { randomUUID } = require('node:crypto');
const { normalizeRouteOverrides, filterChatToolOverrides } = require('./semantic-router');
const { toolAllowedByRequestScope } = require('./chat-request-scope');
const { hasRagScopeFilter } = require('./chat-helpers');
const { directToolRequest } = require('./chat-direct-tool-input');

const OFFLINE_ENDPOINT = 'http://offline-tools:8501/mcp';

function matchesTool(fullName, name) {
    const match = /^mcp\.([1-9]\d*)\.(.+)$/u.exec(fullName || '');
    return match?.[2] === name;
}

function sourceMatches(tool, name, serverType) {
    if (!name) return true;
    const normalize = value => value.trim().normalize('NFKC').toLowerCase();
    const source = normalize(name);
    const server = normalize(String(tool.serverName || ''));
    const suffix = serverType === 'database' ? /(?:数据库连接|数据库|库)$/u : /报表目录$/u;
    return source === server || Boolean(server && source.replace(suffix, '') === server.replace(suffix, ''));
}

async function findDirectTools({ state, user, overrides, request }, deps) {
    const { listCachedMcpTools, getAccessibleMcpServer } = deps.mcpClient || require('./mcp-client');
    const filterVisible = deps.filterVisible || require('./capability-market').filterMcpToolsByCapability;
    const manualAllowlist = state.mcpToolAllowlist;
    const candidates = filterChatToolOverrides(await listCachedMcpTools(null, user), overrides).filter(tool =>
        matchesTool(tool.fullName, request.name)
        && (request.serverType ? tool.serverType === request.serverType : tool.owner?.scope === 'global')
        && sourceMatches(tool, request.source, request.serverType)
        && (!Array.isArray(manualAllowlist) || manualAllowlist.includes(tool.fullName))
        && toolAllowedByRequestScope(tool, state.requestScope));
    const visible = await filterVisible(candidates, user);
    if (request.serverType) return visible;
    const managed = await Promise.all(visible.map(async tool => {
        const server = await getAccessibleMcpServer(Number(tool.fullName.split('.')[1]), user);
        return server?.user_id === null && server.status === 'active' && server.base_url === OFFLINE_ENDPOINT ? tool : null;
    }));
    return managed.filter(Boolean);
}

async function resolveDirectToolTurn({ state, user, userMessageId, mcpAuthorized, signal, writeSse, log }, deps = {}) {
    const overrides = normalizeRouteOverrides(state.routeOverrides);
    const explicit = overrides.tools.length > 0;
    if (state.chatMode !== 'normal' || state.ephemeralVoice || state.continuationKind === 'task_fallback_direct'
        || state.continuationKind === 'mcp_skipped' || overrides.excludeTools || state.requestScope?.sourceOnly
        || state.requestScope?.excludeWeb || overrides.forceRag || overrides.collections.length
        || overrides.wikiSpaces.length || overrides.tagNames.length || state.ragPreference === 'enabled' || hasRagScopeFilter(state.ragScope)) return null;
    const config = state.routeConfig || require('./chat-route-config').getChatAutoRouteConfig();
    if (!explicit && (config.enabled === false || config.shadowMode || config.autoToolDiscoveryEnabled === false || state.autoRouteEnabled === false)) return null;
    const request = directToolRequest(state.modelContent, overrides.tools);
    if (!request || (explicit && !matchesTool(overrides.tools[0], request.name))) return null;
    if (request.serverType && state.requestScope?.excludeData) return null;

    const context = { state, user, userMessageId };
    let trace = {};
    try {
        signal?.throwIfAborted();
        const tools = await findDirectTools({ state, user, overrides, request }, deps);
        if (!tools.length) {
            if (request.name === 'render_diagram') return null;
            return { answer: `没有找到当前可用的${request.label}工具。请在「@ → 工具」确认已登记且有权使用的服务。` };
        }
        if (tools.length > 1) return { answer: `有多个可用的${request.label}工具。请在输入框输入 @，选定其中一个工具后重试。` };
        const [tool] = tools;
        const input = request.prepareInput ? await request.prepareInput(request, context, deps) : request.input;
        if (!input) return request.allowPlanning ? null : { answer: request.missingInput };
        const candidate = { fullName: tool.fullName, name: tool.name, confidence: 1 };
        const routePlan = { mode: explicit ? 'explicit' : 'auto', overrides: { ...overrides, tools: [tool.fullName] },
            tools: { action: mcpAuthorized ? 'propose' : 'candidate_only', reasonCode: 'direct_tool_match', confidence: 1, candidates: [candidate] } };
        signal?.throwIfAborted();
        if (!mcpAuthorized) return { mcpConsentRequired: true, routePlan };

        const { executeChatMcpTool, buildMcpTracePayload } = deps.chatMcp || require('./chat-mcp-context');
        trace = buildMcpTracePayload(tool);
        const stepId = `chat-tool:${randomUUID()}`;
        const emit = (status, message) => writeSse(JSON.stringify({ type: 'mcp', status, ...trace, message }));
        emit('rendering', `正在使用工具库处理${request.label}。`);
        const { result } = await executeChatMcpTool(tool, input, user, {
            signal, stepId, maxAttempts: 1,
            ...(request.serverType ? { expectedServerType: request.serverType } : {
                managedEndpoint: OFFLINE_ENDPOINT, networkPolicy: { enabled: true, mcp_endpoints: { [tool.fullName]: OFFLINE_ENDPOINT } }
            })
        });
        signal?.throwIfAborted();
        const answer = await request.buildAnswer(result, { ...context, stepId, tool, input }, deps);
        signal?.throwIfAborted();
        emit('done', `${request.label}已完成。`);
        return { routePlan, answer };
    } catch (error) {
        if (signal?.aborted) throw error;
        log?.warn({ code: error.code, tool: trace.toolFullName }, '对话工具调用未完成');
        const needsApproval = error.code === 'AGENT_APPROVAL_REQUIRED';
        const answer = needsApproval ? '当前工具需要审批。请在「自动化 → 工作流」中选用该工具并按提示审批。'
            : `${request.label}未完成。请核对输入或在工具库中运行对应工具的单步测试。`;
        writeSse(JSON.stringify({ type: 'mcp', status: 'error', ...trace, message: needsApproval ? '当前工具需要审批。' : `${request.label}未完成。` }));
        return { answer };
    }
}

module.exports = { resolveDirectToolTurn };
