const { getBuiltInToolDefinitions } = require('./agent-tools');
const { listCachedMcpTools } = require('./mcp-client');
const {
    filterBuiltInToolsByCapability,
    filterMcpToolsByCapability
} = require('./capability-market');
const {
    normalizeToolAllowlist,
    normalizeToolPolicy
} = require('./agent-validators');
const { normalizeToolContract, normalizeRisk } = require('./agent-contracts');
const { listWorkflowApiOperations } = require('./workflow-api-operations');

const KNOWN_MCP_TOOL_TITLES = {
    'browser.open': '打开本机浏览器页面',
    'browser.inspect': '读取本机网页内容',
    'browser.click': '点击本机网页元素',
    'browser.screenshot': '截取本机网页',
    'browser.navigate': '浏览器访问页面',
    'browser.extract_text': '网页内容提取',
    'code.python_execute': 'Python 脚本执行',
    'code.duckdb_query': 'DuckDB 高性能查询',
    'filesystem.read_workspace': '读取工作区文件',
    'filesystem.write_workspace': '写入工作区文件'
};

// 前端 UI 中文化规范（docs/standards/前端界面中文化规范.md）：
// 工具目录对外展示的 title 必须是中文；技术标识（name）只能出现在
// “技术标识”等次要位置，不得作为目录卡片或契约弹窗的标题直接展示。
const TOOL_DISPLAY_TITLES = {
    'db.list_tables': '数据库表清单',
    'db.count_tables': '数据库表数量统计',
    'db.describe_table': '数据库表结构查看',
    'db.run_readonly_query': '数据库只读查询',
    'db.group_count': '数据库分组计数',
    'db.list_collections': '数据库集合清单',
    'db.count_collections': '数据库集合数量统计',
    'db.sample_collection': '数据库集合抽样',
    'db.aggregate': '数据库聚合分析'
};

function hasCJK(text) {
    return /[\u4e00-\u9fff]/.test(String(text || ''));
}

function localizedToolTitle(tool = {}) {
    const raw = String(tool.title || '').trim();
    if (raw && raw !== tool.name && hasCJK(raw)) return raw;
    const shortName = String(tool.name || '').replace(/^(?:mcp\.\d+\.)?/, '');
    if (TOOL_DISPLAY_TITLES[shortName]) return TOOL_DISPLAY_TITLES[shortName];
    if (TOOL_DISPLAY_TITLES[tool.name]) return TOOL_DISPLAY_TITLES[tool.name];
    return raw || shortName || tool.name || '';
}

async function formatToolList(user, options = {}) {
    const policy = normalizeToolPolicy(options.toolPolicy);
    const allowlist = normalizeToolAllowlist(options.toolAllowlist);
    const allowed = allowlist.length ? new Set(allowlist) : null;
    const preserveDiscoveryTools = options.preserveDiscoveryTools === true;
    const isAllowed = (name, source, aliases = []) => {
        // 仅在显式声明保留发现元工具（例如 Agent 自主规划执行模式）时，tools.* 忽略白名单限制；
        // 否则严格受 toolAllowlist 约束，以保证精确工作流工具暴露与测试断言一致。
        if (preserveDiscoveryTools && String(name || '').startsWith('tools.')) return true;
        if (policy === 'builtin_only' && source === 'mcp') return false;
        if (allowed && !allowed.has(name) && !aliases.some(alias => allowed.has(alias))) return false;
        return true;
    };
    const builtInDefs = await filterBuiltInToolsByCapability(getBuiltInToolDefinitions(user), user);
    const builtIns = builtInDefs.map(tool => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        input_schema: tool.input_schema,
        ...(tool.output_schema ? { output_schema: tool.output_schema } : {}),
        source: 'builtin',
        risk: 'low',
        // 工具契约里显式声明的 capabilities 必须透传，否则 normalizeToolContract 会退回登记表结果，
        // 使显式声明在目录投影这一层被静默丢弃（落地方案 v1.2 阶段 0.3）。
        ...(Array.isArray(tool.capabilities) ? { capabilities: tool.capabilities } : {}),
        requiresApproval: Boolean(tool.alwaysRequiresApproval),
        alwaysRequiresApproval: Boolean(tool.alwaysRequiresApproval),
        ...(tool.side_effect !== undefined ? { side_effect: Boolean(tool.side_effect) } : {}),
        ...(tool.network !== undefined ? { network: Boolean(tool.network) } : {}),
        ...(tool.idempotent !== undefined ? { idempotent: Boolean(tool.idempotent) } : {}),
        ...(tool.cacheable !== undefined ? { cacheable: Boolean(tool.cacheable) } : {}),
        ...(tool.cancellable !== undefined ? { cancellable: Boolean(tool.cancellable) } : {}),
        ...(tool.concurrency !== undefined ? { concurrency: tool.concurrency } : {}),
        ...(tool.timeout && typeof tool.timeout === 'object' ? { timeout: tool.timeout } : {}),
        ...(tool.requiresSandbox ? {
            requiresSandbox: true,
            sandboxAvailable: tool.name === 'workflow.foreach' && String(process.env.AGENT_FOREACH_WORKER_ENABLED || 'true').toLowerCase() !== 'false'
        } : {}),
        admin: Boolean(tool.admin)
    })).filter(tool => isAllowed(tool.name, 'builtin'));
    // 内置工具已统一提供 viz.build_chart 等能力；当用户另外添加了系统可视化等内置 MCP 服务时，
    // 缓存的工具名（如 viz.build_chart）会与内置工具同名而在目录中重复。这里仅对系统内置 MCP 按裸工具名去重；
    // 外部第三方 MCP 即使短名相同，也保留完整 mcp.<id>.* 工具名，避免把语义/参数不同的工具误折叠。
    const builtinToolNames = new Set(builtIns.map(tool => tool.name));
    const cachedTools = await listCachedMcpTools(null, user);
    const filteredMcp = await filterMcpToolsByCapability(cachedTools, user);
    const cachedMcpTools = filteredMcp
        .filter(tool => tool.serverType === 'external' || !builtinToolNames.has(String(tool.name || '')));
    const databaseTools = buildGenericDatabaseTools(cachedMcpTools)
        .map(tool => filterDatabaseToolForPolicy(tool, policy, allowed))
        .filter(Boolean);
    const mcpTools = cachedMcpTools
        .filter(tool => tool.serverType !== 'database')
        .map(tool => {
            const observation = require('./local-interactive-tools').sessionObservation(tool);
            const shortName = String(tool.name || '').replace(/^(?:mcp\.\d+\.)?/, '');
            const title = tool.displayTitle || ((tool.title && tool.title !== tool.name && hasCJK(tool.title))
                ? tool.title
                : (KNOWN_MCP_TOOL_TITLES[shortName] || TOOL_DISPLAY_TITLES[shortName]
                    || localizedToolTitle(tool)));
            return {
                name: tool.fullName,
                title,
                description: `[${tool.serverName}] ${tool.displayDescription || tool.description || tool.name}`,
                input_schema: tool.input_schema,
                ...(tool.output_schema ? { output_schema: tool.output_schema } : {}),
                ...(Array.isArray(tool.capabilities) ? { capabilities: tool.capabilities } : {}),
                source: 'mcp',
                serverType: tool.serverType,
                risk: Math.max(normalizeRisk(tool.risk, 1), normalizeRisk(tool.governance?.riskLevel, observation ? 3 : tool.localBrowserConnector === true ? 4 : 1)),
                approvalRequired: Boolean(tool.requiresApproval || !observation && tool.localBrowserConnector === true || tool.localWorkspaceConnector === true || tool.localDesktopControl === true || tool.governance?.approvalRequired || tool.governance?.riskLevel === 'high' || !observation && !tool.governance),
                governance: tool.governance || {},
                serverName: tool.serverName,
                owner: tool.owner || null,
                ...(tool.catalogReleaseId ? { catalogReleaseId: tool.catalogReleaseId, catalogReleaseVersion: tool.catalogReleaseVersion || '' } : {}),
                ...(tool.catalogItemId ? { catalogItemId: tool.catalogItemId } : {}),
                ...(tool.definitionDigest ? { definitionDigest: tool.definitionDigest } : {}),
                ...(tool.authScopes ? { authScopes: tool.authScopes } : {}),
                ...(tool.examples ? { examples: tool.examples } : {}),
                localDevice: tool.localDevice || null,
                localBrowserConnector: tool.localBrowserConnector === true,
                localWorkspaceConnector: tool.localWorkspaceConnector === true,
                localDesktopControl: tool.localDesktopControl === true,
                ...(tool.side_effect !== undefined ? { side_effect: Boolean(tool.side_effect) } : {}),
                ...(tool.idempotent !== undefined ? { idempotent: Boolean(tool.idempotent) } : {}),
                ...(tool.cacheable !== undefined ? { cacheable: tool.cacheable } : {}),
                ...(tool.cancellable !== undefined ? { cancellable: tool.cancellable } : {}),
                ...(tool.timeout ? { timeout: tool.timeout } : {}),
                ...(tool.concurrency ? { concurrency: tool.concurrency } : {}),
                ...(tool.network !== undefined ? { network: tool.network } : {}),
                ...(tool.localBrowserConnector === true ? { network: false } : {})
            };
        })
        .filter(tool => isAllowed(tool.name, 'mcp'));
    const apiOperations = (await listWorkflowApiOperations(user))
        .filter(tool => isAllowed(tool.name, 'api_operation'));
    return [...builtIns, ...databaseTools, ...mcpTools, ...apiOperations].map(tool => {
        const contract = normalizeToolContract(tool);
        return {
            ...tool,
            // The editor must see the same normalized, strict input contract
            // that PEP enforces at execution time. Otherwise an invalid draft
            // can appear saveable and fail only after it is run.
            input_schema: contract.input_schema,
            version: contract.version,
            ...(contract.executionScope ? { executionScope: contract.executionScope } : {}),
            capabilities: contract.capabilities,
            risk_level: contract.risk_level,
            idempotent: contract.idempotent,
            cacheable: contract.cacheable,
            side_effect: contract.side_effect,
            concurrency: contract.concurrency,
            cancellable: contract.cancellable,
            network: contract.network,
            approval_required: contract.approval_required,
            timeout: contract.timeout,
            ...(tool.output_schema || tool.outputSchema ? { output_schema: contract.output_schema } : {})
        };
    });
}function cloneJson(value, fallback = {}) {
    try {
        return JSON.parse(JSON.stringify(value || fallback)) || fallback;
    } catch (e) {
        return fallback;
    }
}function buildDatabaseToolSchema(schema, connections) {
    const next = cloneJson(schema, { type: 'object', properties: {} });
    next.type = 'object';
    const properties = next.properties && typeof next.properties === 'object' ? next.properties : {};
    const ids = connections.map(item => String(item.serverId)).filter(Boolean);
    const connectionProperty = {
        type: 'string',
        enum: ids,
        default: ids[0] || '',
        description: 'Database connection ID used by Pivot to choose the concrete database MCP server.'
    };
    delete properties.connectionId;
    delete properties.databaseConnectionId;
    delete properties.database_connection_id;
    delete properties.mcpServerId;
    delete properties.mcp_server_id;
    next.properties = {
        connectionId: connectionProperty,
        ...properties
    };
    const required = new Set(Array.isArray(next.required) ? next.required : []);
    required.delete('databaseConnectionId');
    required.delete('database_connection_id');
    required.delete('mcpServerId');
    required.delete('mcp_server_id');
    required.add('connectionId');
    next.required = [...required];
    return next;
}function buildGenericDatabaseTools(tools = []) {
    const grouped = new Map();
    tools
        .filter(tool => tool.serverType === 'database' && String(tool.name || '').startsWith('db.'))
        .forEach(tool => {
            const name = String(tool.name || '').trim();
            if (!name) return;
            if (!grouped.has(name)) grouped.set(name, []);
            grouped.get(name).push(tool);
        });
    return [...grouped.entries()].map(([name, items]) => {
        const first = items[0] || {};
        const governance = items.reduce((current, item) => {
            const next = item.governance || {};
            if (!current) return next;
            return {
                ...current,
                riskLevel: next.riskLevel === 'high' || current.riskLevel === 'high'
                    ? 'high'
                    : next.riskLevel === 'medium' || current.riskLevel === 'medium' ? 'medium' : 'low',
                approvalRequired: Boolean(current.approvalRequired || next.approvalRequired),
                enabled: Boolean(current.enabled && next.enabled)
            };
        }, null) || {};
        const risk = governance.riskLevel || 'low';
        const connections = items.map(tool => ({
            serverId: String(tool.serverId ?? ''),
            connectionId: String(tool.serverId ?? ''),
            serverName: tool.serverName || `Database ${tool.serverId}`,
            databaseType: tool.databaseType || '',
            fullName: tool.fullName,
            owner: tool.owner || null
        })).filter(item => item.serverId);
        return {
            name,
            title: TOOL_DISPLAY_TITLES[name] || name,
            description: first.description || name,
            input_schema: buildDatabaseToolSchema(first.input_schema, connections),
            source: 'mcp',
            risk,
            requiresApproval: Boolean(governance.approvalRequired || risk === 'high'),
            governance,
            serverName: 'Database connections',
            databaseTool: true,
            databaseConnections: connections
        };
    }).sort((a, b) => a.name.localeCompare(b.name));
}function filterDatabaseToolForPolicy(tool, policy, allowed) {
    if (!tool || policy === 'builtin_only') return null;
    const connections = Array.isArray(tool.databaseConnections) ? tool.databaseConnections : [];
    if (!allowed || allowed.has(tool.name)) return tool;
    const scopedConnections = connections.filter(connection => allowed.has(connection.fullName));
    if (!scopedConnections.length) return null;
    return {
        ...tool,
        input_schema: buildDatabaseToolSchema(tool.input_schema, scopedConnections),
        databaseConnections: scopedConnections
    };
}function buildAgentToolSchemas(toolList) {
    return (toolList || []).filter(tool => tool && tool.name).map(tool => ({
        name: tool.name,
        description: tool.description || tool.title || '',
        input_schema: tool.input_schema || tool.parameters || { type: 'object', properties: {} }
    }));
}module.exports = {
    buildAgentToolSchemas,
    buildGenericDatabaseTools,
    formatToolList
};
