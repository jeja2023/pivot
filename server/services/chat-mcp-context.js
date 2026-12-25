const { randomUUID } = require('node:crypto');
const { trackModelRequest } = require('./model-request-monitor');
const { planChatMcpTool } = require('./chat-mcp-planner');
const { buildDiagramAnswer } = require('./chat-offline-diagram');
const { getModelContextBudget, estimateMessagesTokens } = require('./context-budget');
const {
    buildModelHeaders,
    buildResponsesUrl,
    buildChatCompletionsUrl,
    convertChatMessagesToResponsesInput,
    shouldUseResponsesApi
} = require('./model-adapter');
const { executeCatalogTool } = require('./tool-executor');
const { getLocalBridgeStatus } = require('./local-device-bridge');
const {
    cleanCapabilityDisplayName,
    extractModelText,
    extractRowsFromMcpResult,
    isDataResultMcpTool
} = require('./chat-route-helpers');
const { forwardChatCompletion } = require('./model-forwarder');
const { acquireModelCapacity } = require('./model-runtime');
const { buildThinkingControlPayload, recordModelTokenUsage } = require('./models');
const { ensureModelQuota } = require('./model-daily-quota');
const { defaultToolPolicyEngine } = require('./tool-policy-engine');
const { approvalFailure, approvalMessage } = require('./chat-tool-approval');
const { OFFLINE_ENDPOINT } = require('./mcp-tool-risk');
const { createMcpIntentHelpers } = require('./chat-mcp-intent');

const MCP_CHAT_TOOL_TITLES = {
    'render_diagram': '绘图',
    'db.list_tables': '列出数据表',
    'db.count_tables': '统计数据表数量',
    'db.describe_table': '查看表结构',
    'db.run_readonly_query': '执行只读 SQL',
    'db.group_count': '数据库分组计数',
    'db.list_collections': '列出集合',
    'db.count_collections': '统计集合数量',
    'db.sample_collection': '读取集合样本',
    'db.aggregate': '执行聚合分析',
    'reports.list_files': '查找报表文件',
    'reports.read_file_summary': '读取报表摘要',
    'reports.query_table': '查询表格数据',
    'reports.compare_files': '对比数据文件',
    'viz.build_chart': '生成图表',
    'viz.build_table': '整理表格',
    'report.compose': '编排报告',
    'report.validate_template': '校验报告模板',
    'doc.extract_outline': '提取文档大纲',
    'doc.extract_key_values': '提取关键信息',
    'doc.chunk_text': '切分文档文本',
    'data.profile_rows': '分析表格字段',
    'data.filter_rows': '筛选表格行',
    'data.aggregate': '数据汇总',
    'data.group_summary': '表格分组汇总',
    'data.normalize_fields': '标准化字段',
    'format.to_markdown_table': '转换 Markdown 表格',
    'format.to_json': '转换 JSON',
    'format.extract_json': '提取 JSON',
    'format.normalize_text': '规范化文本',
    'im.list_allowed_targets': '查看通知目标',
    'im.send_user_message': '发送用户消息',
    'im.send_group_message': '发送群组消息',
    'im.send_markdown': '发送 Markdown 消息',
    'browser.open': '打开本机浏览器',
    'browser.inspect': '读取本机网页',
    'browser.click': '点击本机网页元素',
    'browser.screenshot': '截取本机网页'
};


const MAX_MCP_PLANNER_CANDIDATES = 8;

function pruneMcpPlannerCandidates(tools = [], taskState = null) {
    const source = Array.isArray(tools) ? tools : [];
    if (source.length <= MAX_MCP_PLANNER_CANDIDATES) return source;
    const intent = taskState?.toolIntent || {};
    const requested = new Set(Array.isArray(intent.requestedCapabilities) ? intent.requestedCapabilities : []);
    const needsLocal = intent.requiresLocalFiles === true || requested.has('filesystem.read_workspace');
    const needsBrowser = requested.has('browser.inspect');
    const needsData = requested.has('data.query');
    const score = tool => {
        const name = String(tool?.name || tool?.fullName || '').toLowerCase();
        let value = 0;
        if (needsLocal && name.includes('reports.')) value += 100;
        if (needsBrowser && name.includes('browser.')) value += 100;
        if (needsData && (name.includes('db.') || name.includes('query') || name.includes('table'))) value += 90;
        if (tool?.localDevice?.online === true) value += 5;
        return value;
    };
    // 同分时沿用路由相关性，避免按服务编号重排后裁掉靠前的候选。
    return source.slice().sort((left, right) => score(right) - score(left))
        .slice(0, MAX_MCP_PLANNER_CANDIDATES);
}

function compactText(value, maxLength = 12000) {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    if (!text) return '';
    return text.length > maxLength ? `${text.slice(0, maxLength)}\n...内容已截断...` : text;
}

function normalizeMcpToolShortName(tool) {
    const raw = String(tool?.name || tool?.toolName || tool?.fullName || tool || '').trim();
    const match = raw.match(/^mcp\.\d+\.(.+)$/);
    return match ? match[1] : raw;
}

function getMcpActionName(tool) {
    const shortName = normalizeMcpToolShortName(tool);
    const readableName = shortName.split('.').pop().replace(/[_-]+/g, ' ').trim();
    const displayTitle = String(tool?.displayTitle || '').trim();
    return (displayTitle !== '自定义工具' && displayTitle)
        || MCP_CHAT_TOOL_TITLES[shortName] || displayTitle
        || cleanCapabilityDisplayName(tool?.title || '')
        || readableName
        || '工具';
}

function isLocalBrowserMcpTool(tool = {}) {
    const name = String(tool?.fullName || tool?.name || '');
    return tool?.localBrowserConnector === true || /^mcp\.0\.browser\.(?:open|inspect|click|screenshot)$/.test(name);
}

function detectBrowserVisitIntent(userPrompt = '') {
    const prompt = String(userPrompt || '');
    const hasUrl = /https?:\/\/[^\s，。；！？]+/i.test(prompt);
    const asksBrowser = /(?:打开|访问|进入|浏览)\s*https?:\/\/|(?:打开|访问|进入|浏览|查看|检查|登录|点击|截图).{0,24}(?:网页|网站|浏览器|页面|门户|后台)|(?:网页|网站|浏览器|页面|门户|后台).{0,24}(?:打开|访问|进入|浏览|查看|检查|登录|点击|截图)|\b(?:open|visit|browse|inspect|click|screenshot)\b/i.test(prompt);
    return hasUrl && asksBrowser;
}

function extractBrowserUrl(userPrompt = '') {
    const match = String(userPrompt || '').match(/https?:\/\/[^\s，。；！？)\]}>"']+/i);
    return match ? String(match[0] || '').trim() : '';
}

function buildDeterministicBrowserFallback(userPrompt = '', tools = []) {
    if (!detectBrowserVisitIntent(userPrompt)) return null;
    const url = extractBrowserUrl(userPrompt);
    if (!url) return null;
    const prompt = String(userPrompt || '').toLowerCase();
    const action = /截图|screenshot/i.test(prompt) ? 'browser.screenshot' : /读取|检查|查看.*内容|inspect/i.test(prompt) ? 'browser.inspect' : 'browser.open';
    const tool = tools.find(item => normalizeMcpToolShortName(item) === action);
    return tool ? { tool, input: { url }, reason: '用户明确要求在已授权本机浏览器访问其提供的网址' } : null;
}

function buildMcpTracePayload(tool) {
    const toolName = normalizeMcpToolShortName(tool);
    return {
        tool: tool?.fullName || tool?.name || toolName,
        toolFullName: tool?.fullName || '',
        toolName,
        actionName: getMcpActionName(tool),
        serverName: cleanCapabilityDisplayName(tool?.serverName || '')
    };
}

function buildMcpTraceMessage(actionName, serverName, fallback = '工具服务', prefix = '正在使用工具库') {
    const service = cleanCapabilityDisplayName(serverName || fallback) || fallback;
    return `${prefix}：${service} / ${actionName || '工具'}`;
}

async function executeChatMcpTool(tool, input, user, options = {}) {
    const name = tool.fullName || tool.name;
    if (!/^mcp\.\d+\.[A-Za-z0-9_.-]+$/.test(name)) {
        throw Object.assign(new Error('工具标识无效，请重新选择。'), { code: 'TOOL_NOT_AVAILABLE', status: 403 });
    }
    if (options.executionScope?.singleRead) {
        if (options.executionScope.invoked || !options.executionScope.toolNames?.includes(name)) {
            throw Object.assign(new Error('单项只读委托已使用或目标不可用，请核对本轮结果。'), { code: 'CHAT_READ_SCOPE_EXHAUSTED' });
        }
        options.executionScope.invoked = true;
    }
    const executableTool = isLocalBrowserMcpTool(tool) ? { ...tool, source: 'mcp' } : tool;
    if (/^mcp\.0\.(?:blender\.|browser\.(?!(?:open|inspect|screenshot)$))/.test(executableTool.fullName || executableTool.name) || input?.sessionId && isLocalBrowserMcpTool(tool)) {
        throw approvalFailure('CHAT_LOCAL_TASK_REQUIRED');
    }
    const allowLocalBrowser = options.allowLocalBrowser === true && isLocalBrowserMcpTool(executableTool);
    const run = {
            // 普通只读请求没有持久运行 ID；真实任务仍按运行账本复核最新约束。
            id: options.executionScope ? '' : `chat:${user?.id || 'anonymous'}`,
            user_id: user?.id || null,
            goal: '聊天工具调用',
            tool_policy: options.executionScope ? 'allowlist' : 'all',
            ...(options.executionScope ? { tool_allowlist: options.executionScope.toolNames || [] } : {}),
            approval_policy: 'safe_mcp_auto',
            ...(options.executionScope ? { metadata: { capabilityConstraints: { present: true, readOnly: true, capabilities: options.executionScope.capabilities || [],
                excludeKnowledge: options.executionScope.excludeKnowledge === true, excludeWeb: options.executionScope.excludeWeb === true, excludeData: options.executionScope.excludeData === true,
                sourceMessageId: options.executionScope.sourceMessageId, authorizationRef: `user_message:${options.executionScope.sourceMessageId || ''}` } } } : {}),
            network_policy: options.networkPolicy || {}
        };
    const { chatApproval, ...executionOptions } = options;
    const key = !options.executionScope && /^mcp\.[1-9]\d*\./.test(name) ? chatApproval?.newKey() : null;
    const stepId = options.stepId || 'chat-tool:' + randomUUID();
    const invoke = grant => {
        options.signal?.throwIfAborted();
        return defaultToolPolicyEngine.invokeDetailed({
            actor: user,
            run: grant ? { ...run, metadata: { approvalGrants: [grant] } } : run,
            tool: executableTool,
            toolName: name,
            input,
            source: options.source || 'chat',
            options: {
                ...executionOptions,
                stepId, approvalKey: key, chatSessionId: chatApproval?.sessionId,
                entrypoint: 'chat',
                autonomous: false,
                sandboxAvailable: options.sandboxAvailable !== false,
                // 本机浏览器仍由桌面端确认。普通工具的批准仅供同一调用复核一次。
                allowApproval: allowLocalBrowser || Boolean(grant),
                approvalGranted: false, chatGrant: Boolean(grant),
                maxAttempts: grant ? 1 : options.maxAttempts
            }
        }, async evaluation => await executeCatalogTool(name, evaluation.input, user, evaluation, {
            ...executionOptions,
            ...(evaluation.tool.managedDiagram && !options.networkPolicy ? { networkPolicy: {
                enabled: true, mcp_endpoints: { [name]: OFFLINE_ENDPOINT }
            } } : {}),
            expectedChatPolicy: { risk: evaluation.tool.risk_level, approval: evaluation.tool.approval_required },
            stepId,
            executionPlan: evaluation.executionPlan,
            traceContext: options.traceContext || {},
            source: options.source || 'chat'
        }));
    };
    let detailed;
    try {
        detailed = await invoke(null);
    } catch (error) {
        if (!key || !error.chatApproval || error.code !== 'AGENT_APPROVAL_REQUIRED') throw error;
        const grant = await chatApproval.request({ pending: error.chatApproval, key, run, input, stepId, trace: buildMcpTracePayload(tool) })
            .catch(failure => {
                if (options.signal?.aborted || approvalMessage(failure)) throw failure;
                throw approvalFailure('CHAT_TOOL_UNAVAILABLE');
            });
        if (!grant || grant.key !== key) throw approvalFailure('AGENT_APPROVAL_STALE');
        try {
            detailed = await invoke(grant);
        } catch (failure) {
            if (['AGENT_APPROVAL_STALE', 'TOOL_REFERENCE_STALE', 'TOOL_NOT_AVAILABLE', 'MCP_TOOL_NOT_CACHED',
                'CONNECTION_ACCOUNT_REAUTH_REQUIRED'].includes(failure.code)) {
                throw approvalFailure('AGENT_APPROVAL_STALE');
            }
            throw failure;
        }
    }
    return { result: detailed.output, plan: detailed.evaluation.executionPlan };
}

const intentHelpers = createMcpIntentHelpers({
    cleanCapabilityDisplayName,
    detectBrowserVisitIntent,
    getLocalBridgeStatus,
    isDataResultMcpTool,
    isLocalBrowserMcpTool
});
const {
    buildDeterministicDataFallback,
    buildDeterministicReportFallback,
    buildFallbackDataQueryInput,
    detectExplicitMcpCapabilityIntent,
    detectReportFileInventoryIntent,
    detectStrongDataQueryIntent,
    filterMcpToolsForChatIntent,
    filterMcpToolsForPlanner,
    getMcpToolIntent,
    localBridgeReportMissingReason,
    resolvePlannerTool
} = intentHelpers;

function inferChartInputFromRows(rows, userPrompt = '') {
    const columns = Array.from(rows.reduce((set, row) => {
        Object.keys(row || {}).forEach(key => set.add(key));
        return set;
    }, new Set()));
    if (!columns.length) return null;
    const prompt = String(userPrompt || '').toLowerCase();
    const numericColumns = columns.filter(col => rows.some(row => Number.isFinite(Number(row[col]))));
    const mentioned = columns.find(col => prompt.includes(String(col).toLowerCase()));
    const xAxis = mentioned || columns.find(col => !numericColumns.includes(col)) || columns[0];
    const yAxis = numericColumns.find(col => col !== xAxis && /(count|cnt|数量|人数|总数|total|sum|amount|value|num|avg|平均)/i.test(col))
        || numericColumns.find(col => col !== xAxis)
        || '';
    const chartType = /折线|趋势|line/.test(prompt)
        ? 'line'
        : /饼图|占比|比例|pie/.test(prompt)
            ? 'pie'
            : /面积|area/.test(prompt)
                ? 'area'
                : 'bar';
    const sortBy = /升序|降序|排序|order|sort/.test(prompt) ? 'label' : (chartType === 'line' ? 'label' : 'value');
    const sortOrder = /降序|desc/.test(prompt) ? 'desc' : /升序|asc/.test(prompt) ? 'asc' : (sortBy === 'label' ? 'asc' : 'desc');
    return {
        rows,
        chartType,
        title: xAxis && yAxis ? `${xAxis} 与 ${yAxis} 图表` : '查询结果图表',
        xAxis,
        yAxis,
        aggregation: yAxis ? 'sum' : 'count',
        sortBy,
        sortOrder,
        limit: 80
    };
}

function emitChartSse(writeSse, chartData) {
    if (!writeSse || !chartData) return;
    try {
        writeSse(JSON.stringify({ type: 'chart', data: chartData }));
    } catch (_) {
        // SSE 发射失败不影响主流程
    }
}

function extractMcpResultText(result, writeSse) {
    if (result?.structuredContent?.type === 'pivot_chart') {
        // 结构化图表数据直接通过 SSE 发给前端渲染，完全绕过模型文本生成
        emitChartSse(writeSse, result.structuredContent);
        // 只留简短文字引用给模型，避免模型自行生成代码替代图表
        const title = result.structuredContent.title || '查询结果图表';
        return `[已生成图表：${title}，前端已直接渲染，无需在回答中重复输出图表代码块。]`;
    }
    if (result?.structuredContent?.type === 'pivot_table') {
        // 表格走文本通道——markdown 表格模型能正确保留
        return result.structuredContent.markdown || JSON.stringify(result.structuredContent, null, 2);
    }
    if (result?.structuredContent?.type === 'pivot_report' && result.structuredContent.markdown) {
        return result.structuredContent.markdown;
    }
    if (result?.structuredContent?.type === 'pivot_table' && result.structuredContent.markdown) {
        return result.structuredContent.markdown;
    }
    if (Array.isArray(result?.content)) {
        const text = result.content
            .map(item => item?.text || item?.content || '')
            .filter(Boolean)
            .join('\n');
        if (text) return text;
    }
    if (result?.structuredContent !== undefined) return JSON.stringify(result.structuredContent, null, 2);
    return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
}

async function maybeBuildChartAfterDataTool({ selected, result, intentTools, userPrompt, user, writeSse, executionScope = null, chatApproval, signal }) {
    if (executionScope?.singleRead) return '';
    const intent = getMcpToolIntent(userPrompt);
    if (!intent.wantsChart || String(selected?.name || '').startsWith('viz.')) return null;
    const rows = extractRowsFromMcpResult(result);
    if (!rows.length) return null;
    const candidates = intentTools.filter(tool => tool.name === 'viz.build_chart');
    const builtin = candidates.filter(tool => tool.serverType === 'visualization');
    const chartTool = builtin.length === 1 ? builtin[0] : candidates.length === 1 ? candidates[0] : null;
    if (!chartTool) return null;
    const chartInput = inferChartInputFromRows(rows, userPrompt);
    if (!chartInput) return null;
    const chartTrace = buildMcpTracePayload(chartTool);
    writeSse(JSON.stringify({
        type: 'mcp',
        status: 'running',
        ...chartTrace,
        serverName: chartTrace.serverName || '图表生成',
        message: buildMcpTraceMessage(chartTrace.actionName, chartTrace.serverName || '图表生成')
    }));
    try {
        const chartExecution = await executeChatMcpTool(chartTool, chartInput, user, { source: 'chat_auto_chart', executionScope, chatApproval, signal });
        const text = compactText(extractMcpResultText(chartExecution.result, writeSse), 12000);
        writeSse(JSON.stringify({ type: 'mcp', status: 'done', ...chartTrace, message: '图表已生成。' }));
        return text;
    } catch (error) {
        if (signal?.aborted) throw error;
        // 查询已成功。第二个工具未获授权时仍保留原始查询结果和回执。
        const reason = buildMcpFailureMessage(error, 'execution');
        writeSse(JSON.stringify({ type: 'mcp', status: 'skipped', ...chartTrace, message: '附加图表未生成。' + reason }));
        return '附加图表未生成。' + reason + ' 请仅基于已取得的数据回答。';
    }
}

async function callChatMcpPlanner(modelCfg, messages, user = null, options = {}) {
    let signal = options.signal || null;
    if (signal?.aborted) {
        throw Object.assign(new Error('工具规划已取消'), { name: 'AbortError', code: 'ABORT_ERR' });
    }
    const modelName = modelCfg.model_name || modelCfg.name || 'default';
    const requested = options.diagram ? 2400 : 600;
    const limit = Number(modelCfg.max_tokens);
    let maxTokens = limit > 0 ? Math.min(requested, limit) : requested;
    const inputTokens = estimateMessagesTokens(messages);
    const budget = getModelContextBudget(modelCfg, { maxOutputTokens: maxTokens });
    if (!budget.unbounded && inputTokens > budget.inputBudget) {
        maxTokens = Math.min(maxTokens, budget.reservedOutputTokens - (inputTokens - budget.inputBudget));
        if (maxTokens < 1 || inputTokens > getModelContextBudget(modelCfg, { maxOutputTokens: maxTokens }).inputBudget) {
            throw Object.assign(new Error('工具规划上下文过长，请缩短输入或减少所选工具。'), { code: 'CONTEXT_LENGTH_EXCEEDED' });
        }
    }
    const headers = buildModelHeaders(modelCfg, { acceptJson: true });
    let releaseQuota = () => {};
    const monitored = trackModelRequest(modelCfg, { signal, user, source: 'chat_mcp' });
    signal = monitored.signal;
    let releaseCapacity;
    try {
        if (user?.id && modelCfg?.id && Number(modelCfg.daily_token_limit || 0) > 0) {
            releaseQuota = await ensureModelQuota(user, modelCfg, messages, maxTokens, { signal });
        }
        releaseCapacity = await acquireModelCapacity(modelCfg, { signal, queueClass: monitored.queueClass });
        const recordPlannerTokens = (data) => {
            if (!user?.id || !modelCfg?.id || Number(modelCfg.daily_token_limit || 0) <= 0) return;
            const totalTokens = Number(data?.usage?.total_tokens || 0)
                || (Number(data?.usage?.prompt_tokens || data?.usage?.input_tokens || 0) + Number(data?.usage?.completion_tokens || data?.usage?.output_tokens || 0));
            if (totalTokens > 0) recordModelTokenUsage(user.id, modelCfg.id, totalTokens);
        };
        if (shouldUseResponsesApi(modelName, modelCfg)) {
            try {
                const targetUrl = buildResponsesUrl(modelCfg.url, { appendV1ForLocal: false });
                const response = await forwardChatCompletion({
                    modelCfg,
                    user,
                    url: targetUrl,
                    headers,
                    data: {
                        model: modelName,
                        input: convertChatMessagesToResponsesInput(messages),
                        stream: false,
                        store: false,
                        max_output_tokens: maxTokens
                    },
                    signal
                });
                recordPlannerTokens(response.data);
                return extractModelText(response.data);
            } catch (e) {
                if (![404, 405, 502, 503].includes(e.response?.status)) throw e;
            }
        }
        const targetUrl = buildChatCompletionsUrl(modelCfg.url, { appendV1ForLocal: false });
        const response = await forwardChatCompletion({
            modelCfg,
            user,
            url: targetUrl,
            headers,
            data: {
                model: modelName,
                messages,
                stream: false,
                temperature: 0,
                max_tokens: maxTokens,
                ...buildThinkingControlPayload(modelCfg)
            },
            signal
        });
        recordPlannerTokens(response.data);
        return extractModelText(response.data);
    } finally {
        monitored.finish(); releaseCapacity?.();
        releaseQuota();
    }
}

function buildMcpMissingToolHint(reason) {
    return [
        '本轮用户请求需要工具库工具，但本轮允许范围内没有匹配的工具库工具，因此未实际调用。',
        reason,
        '如实说明本轮限制，继续回答可独立完成的部分。不能断言全系统缺少该工具，不能模拟调用或编造工具结果。'
    ].join('\n');
}

function getAxiosStatusCode(error) {
    return Number(error?.response?.status || error?.statusCode || error?.status || 0) || 0;
}

function buildMcpFailureMessage(error, stage = 'planning') {
    const statusCode = getAxiosStatusCode(error);
    if (stage === 'planning') {
        if (error.code === 'CONTEXT_LENGTH_EXCEEDED') return '工具规划上下文过长，请缩短输入或减少所选工具。';
        if (statusCode === 429) return '工具规划模型暂时被限流，已跳过本轮工具调用，请稍后重试。';
        if (statusCode === 401 || statusCode === 403) return '工具规划模型鉴权失败，已跳过本轮工具调用，请检查当前聊天模型配置。';
        return '工具规划暂时失败，已跳过本轮工具调用。';
    }
    const approval = approvalMessage(error);
    if (approval) return approval;
    if (error.code === 'TOOL_INPUT_INVALID') return '工具参数不符合要求，请核对输入内容后重试。';
    if (['TOOL_NOT_AVAILABLE', 'TOOL_REFERENCE_STALE', 'MCP_TOOL_NOT_CACHED'].includes(error.code)) {
        return '工具状态或权限已变化，请刷新工具目录并重新选择。';
    }
    if (statusCode === 429) return '工具服务请求过多，本轮工具调用暂未完成，请稍后重试。';
    if (statusCode === 401 || statusCode === 403) return '工具服务鉴权失败，请检查工具库连接配置。';
    return '工具库工具调用失败，请稍后重试或检查工具库配置。';
}

function buildMcpToolResultContext(lines = []) {
    const body = Array.isArray(lines) ? lines : [String(lines || '')];
    return [
        'PIVOT_MCP_TOOL_RESULT_BEGIN',
        '【工具库结果：本轮最新事实】',
        '本轮已经通过 Pivot 工具库完成了授权工具调用。下面的“结果”是刚刚实时返回的内容，不是长期记忆、历史猜测或模型常识。',
        '回答用户时必须优先使用下面的工具结果；不得与工具结果相反地声称无法访问本机目录、数据库或工具资源。若结果不足，只说明结果不足。',
        ...body,
        'PIVOT_MCP_TOOL_RESULT_END'
    ].join('\n');
}
async function executeDeterministicMcpFallback({ fallback, intentTools, userPrompt, user, writeSse, log, logLabel = '回退工具调用失败', requireResult = false, executionScope = null, signal = null, chatApproval }) {
    if (!fallback?.tool || signal?.aborted) return null;
    const selectedTool = fallback.tool;
    const fallbackInput = fallback.input || {};
    const trace = buildMcpTracePayload(selectedTool);
    writeSse(JSON.stringify({
        type: 'mcp',
        status: 'running',
        ...trace,
        message: buildMcpTraceMessage(trace.actionName, trace.serverName, '工具服务', '已自动选择工具库工具')
    }));
    try {
        const execution = await executeChatMcpTool(selectedTool, fallbackInput, user, { source: 'chat_fallback', executionScope, signal, chatApproval, allowLocalBrowser: isLocalBrowserMcpTool(selectedTool) && detectBrowserVisitIntent(userPrompt) });
        const result = execution.result;
        let resultText = compactText(extractMcpResultText(result, writeSse), 18000);
        writeSse(JSON.stringify({
            type: 'mcp',
            status: 'done',
            ...trace,
            message: buildMcpTraceMessage(trace.actionName, trace.serverName, '工具服务', '工具库工具已完成')
        }));
        const chartText = await maybeBuildChartAfterDataTool({ selected: selectedTool, result, intentTools, userPrompt, user, writeSse, executionScope, chatApproval, signal });
        if (chartText) resultText += '\n\n附加图表结果：\n' + chartText;
        return buildMcpToolResultContext([
            '以下是本轮普通对话启用工具库后取得的工具结果。请基于结果回答用户；如果结果不足，请说明不足。',
            `工具: ${selectedTool.fullName}`,
            `调用原因: ${fallback.reason || ''}`,
            `输入: ${JSON.stringify(fallbackInput)}`,
            '结果:',
            resultText
        ]);
    } catch (fallbackErr) {
        log?.warn?.({ code: fallbackErr.code }, logLabel);
        if (requireResult) throw fallbackErr;
        return null;
    }
}
function buildMcpFailureHint(error, stage = 'planning') {
    const statusCode = getAxiosStatusCode(error);
    const statusText = statusCode ? `HTTP ${statusCode}` : '未知状态';
    if (stage === 'planning') {
        return [
            '本轮已开启工具库，但用于判断是否需要调用工具的模型请求失败，因此没有实际调用工具。',
            `失败原因：${statusText}。`,
            '请向用户说明工具规划暂时不可用，不要编造工具调用结果。'
        ].join('\n');
    }
    return [
        '本轮已开启工具库，但工具执行阶段失败，因此没有可用的工具结果。',
        buildMcpFailureMessage(error, stage),
        '请如实说明上面的失败原因，不能模拟调用、编造结果或声称工具不存在。'
    ].join('\n');
}

async function maybeBuildMcpChatContext({ modelCfg, history, userPrompt, tools, user, writeSse, log, localMcpBridgeDebug = null, signal = null, taskState = null, selectedNames = [], chatApproval }) {
    const executionScope = taskState?.toolIntent?.automaticReadScope || null;
    const explicitToolIntent = selectedNames.length > 0 || taskState?.toolIntent?.requiresTool === true || detectExplicitMcpCapabilityIntent(userPrompt);
    if (!tools.length) {
        const reason = explicitToolIntent && detectReportFileInventoryIntent(userPrompt)
            ? localBridgeReportMissingReason(tools, user, userPrompt, localMcpBridgeDebug)
            : '';
        writeSse(JSON.stringify({
            type: 'mcp',
            status: 'empty',
            message: explicitToolIntent ? (reason || '没有可用的工具库工具，无法完成本轮工具调用') : '没有可用的工具库工具缓存',
            reason
        }));
        return explicitToolIntent ? buildMcpMissingToolHint(reason || '没有可用的工具库工具缓存') : '';
    }
    const intentTools = filterMcpToolsForChatIntent(tools, userPrompt, selectedNames);
    if (!intentTools.length) {
        const reason = explicitToolIntent && detectReportFileInventoryIntent(userPrompt)
            ? localBridgeReportMissingReason(tools, user, userPrompt, localMcpBridgeDebug)
            : '';
        writeSse(JSON.stringify({
            type: 'mcp',
            status: 'skipped',
            message: explicitToolIntent
                ? (reason || '没有匹配用户请求的工具库工具')
                : '本轮没有匹配用户意图的工具库工具',
            reason
        }));
        if (explicitToolIntent) {
            return buildMcpMissingToolHint(reason || '没有匹配用户请求的工具库工具');
        }
        return '';
    }
    let mcpStage = 'planning';
    try {
        writeSse(JSON.stringify({ type: 'mcp', status: 'planning', message: '正在判断是否需要调用工具库工具' }));
        const plannerTools = pruneMcpPlannerCandidates(filterMcpToolsForPlanner(intentTools, userPrompt, selectedNames), taskState);
        if (!plannerTools.length) {
            const reason = explicitToolIntent && detectReportFileInventoryIntent(userPrompt)
                ? localBridgeReportMissingReason(tools, user, userPrompt, localMcpBridgeDebug)
                : '';
            writeSse(JSON.stringify({
                type: 'mcp',
                status: 'skipped',
                message: explicitToolIntent
                    ? (reason || '没有适合本轮请求的工具库工具')
                    : '本轮没有适合优先调用的工具库工具',
                reason
            }));
            return explicitToolIntent
                ? buildMcpMissingToolHint(reason || '工具过滤后没有适合本轮请求的工具')
                : '';
        }
        mcpStage = 'planning';
        const earlyBrowserFallback = buildDeterministicBrowserFallback(userPrompt, plannerTools);
        if (earlyBrowserFallback) {
            mcpStage = 'execution';
            const context = await executeDeterministicMcpFallback({
                fallback: earlyBrowserFallback,
                chatApproval,
                executionScope,
                signal,
                intentTools,
                userPrompt,
                user,
                writeSse,
                log,
                logLabel: '本机浏览器访问失败',
                requireResult: true
            });
            if (context) return context;
            mcpStage = 'planning';
        }
        const earlyReportFallback = buildDeterministicReportFallback(userPrompt, plannerTools);
        if (earlyReportFallback) {
            mcpStage = 'execution';
            const context = await executeDeterministicMcpFallback({
                fallback: earlyReportFallback,
                chatApproval,
                executionScope,
                signal,
                intentTools,
                userPrompt,
                user,
                writeSse,
                log,
                logLabel: '回退报表目录查询失败',
                requireResult: true
            });
            if (context) return context;
            mcpStage = 'planning';
        }
        const decision = await planChatMcpTool({
            history, userPrompt, tools: plannerTools, taskState, selectedNames, resolvePlannerTool,
            callPlanner: (messages, diagram) => callChatMcpPlanner(modelCfg, messages, user, { signal, diagram })
        });
        signal?.throwIfAborted();
        const { plan, selected } = decision;
        if (!selected) {
            if (decision.allowDataFallback && detectStrongDataQueryIntent(userPrompt)) {
                const dataFallback = buildDeterministicDataFallback(userPrompt, plannerTools);
                if (dataFallback) {
                    mcpStage = 'execution';
                    const context = await executeDeterministicMcpFallback({
                        fallback: dataFallback,
                        chatApproval,
                        executionScope,
                        signal,
                        intentTools,
                        userPrompt,
                        user,
                        writeSse,
                        log,
                        logLabel: '回退数据查询也失败',
                        requireResult: true
                    });
                    if (context) return context;
                }
            }
            if (explicitToolIntent || decision.targeted || decision.diagram) {
                writeSse(JSON.stringify({ type: 'mcp', status: 'skipped', message: decision.message }));
                return { answer: decision.message };
            }
            writeSse(JSON.stringify({ type: 'mcp', status: 'skipped', message: '本轮不需要调用工具库工具' }));
            return '';
        }
        const trace = buildMcpTracePayload(selected);
        writeSse(JSON.stringify({
            type: 'mcp',
            status: 'running',
            ...trace,
            message: buildMcpTraceMessage(trace.actionName, trace.serverName)
        }));
        mcpStage = 'execution';
        if (signal?.aborted) return '';
        const stepId = 'chat-tool:' + randomUUID();
        const execution = await executeChatMcpTool(selected, plan.input || {}, user, {
            source: 'chat', stepId, executionScope, signal, chatApproval,
            allowLocalBrowser: isLocalBrowserMcpTool(selected) && detectBrowserVisitIntent(userPrompt)
        });
        signal?.throwIfAborted();
        const result = execution.result;
        if (selected.name === 'render_diagram' && result?.structuredContent?.pivotArtifact?.kind === 'diagram') {
            const answer = await buildDiagramAnswer(result, { user, stepId, input: plan.input });
            signal?.throwIfAborted();
            writeSse(JSON.stringify({ type: 'mcp', status: 'done', ...trace, message: '绘图已完成。' }));
            return { answer, completed: true };
        }
        let resultText = compactText(extractMcpResultText(result, writeSse), 18000);
        writeSse(JSON.stringify({
            type: 'mcp',
            status: 'done',
            ...trace,
            message: buildMcpTraceMessage(trace.actionName, trace.serverName, '工具服务', '工具库工具已完成')
        }));
        const chartText = await maybeBuildChartAfterDataTool({ selected, result, intentTools, userPrompt, user, writeSse, executionScope, chatApproval, signal });
        if (chartText) resultText += '\n\n附加图表结果：\n' + chartText;
        return buildMcpToolResultContext([
            '以下是本轮普通对话启用工具库后取得的工具结果。请基于结果回答用户；如果结果不足，请说明不足。',
            '如果工具结果包含 ```pivot-echart 代码块，且用户需要图表，请在最终回答中原样保留该代码块，前端会自动渲染为可视化图表。',
            `工具: ${selected.fullName}`,
            `调用原因: ${plan.reason || ''}`,
            '结果:',
            resultText
        ]);
    } catch (e) {
        if (signal?.aborted) throw e;
        log?.warn?.({ code: e.code, statusCode: getAxiosStatusCode(e), stage: mcpStage }, '普通对话工具库调用失败');
        const message = buildMcpFailureMessage(e, mcpStage);
        if (approvalMessage(e)) return { answer: message, approvalStopped: true };
        writeSse(JSON.stringify({
            type: 'mcp',
            status: 'error',
            message
        }));
        if (selectedNames.length) return { answer: message };
        return buildMcpFailureHint(e, mcpStage);
    }
}

module.exports = {
    MCP_CHAT_TOOL_TITLES,
    buildFallbackDataQueryInput,
    buildDeterministicBrowserFallback,
    buildMcpTracePayload,
    detectBrowserVisitIntent,
    detectExplicitMcpCapabilityIntent,
    detectReportFileInventoryIntent,
    detectStrongDataQueryIntent,
    executeChatMcpTool,
    filterMcpToolsForChatIntent,
    isLocalBrowserMcpTool,
    localBridgeReportMissingReason,
    filterMcpToolsForPlanner,
    maybeBuildMcpChatContext
};
