'use strict';

const CONNECTION_KEYS = ['connectionId', 'connection_id', 'databaseConnectionId', 'database_connection_id', 'mcpServerId', 'mcp_server_id'];

function databaseInvocation(tool, input) {
    const connections = tool.databaseConnections || [];
    const selected = String(CONNECTION_KEYS.map(key => input[key]).find(value => value != null) ?? '').trim()
        || (connections.length === 1 ? String(connections[0].connectionId ?? connections[0].serverId ?? '') : '');
    const connection = connections.find(item => [item.connectionId, item.serverId].some(id => id != null && String(id) === selected));
    if (!connection?.fullName) throw Object.assign(new Error('请为这个数据库工具选择一个可用的数据连接。'), { status: 400 });
    const args = { ...input };
    for (const key of CONNECTION_KEYS) delete args[key];
    return { name: connection.fullName, input: args };
}

async function executeCatalogTool(name, input, user, evaluation, context = {}, deps = {}) {
    const tool = evaluation.tool;
    const mcpOptions = {
        ...context,
        ...(tool.managedDiagram ? { managedEndpoint: require('./mcp-tool-risk').OFFLINE_ENDPOINT } : {}),
        // 本机交互从审批时的实时契约提取设备版本，不能由调用参数指定或覆盖。
        localActivations: tool.input_schema?.localActivations,
        connectionAccountId: evaluation.connection?.id || null,
        expectedReleaseId: evaluation.release?.id || null,
        expectedDefinitionDigest: evaluation.toolItem?.definitionDigest || '',
        toolTimeoutMs: Number(tool.timeout?.default_seconds || 0) * 1000
    };
    if (name.startsWith('mcp.')) return await (deps.executeMcpTool || require('./mcp-client').executeMcpTool)(name, input, user, mcpOptions);
    if (tool.databaseTool && name.startsWith('db.')) {
        const target = databaseInvocation(tool, input);
        return await (deps.executeMcpTool || require('./mcp-client').executeMcpTool)(target.name, target.input, user, mcpOptions);
    }
    if (name.startsWith('api.operation.')) {
        const executeOperation = deps.executeWorkflowApiOperation || require('./workflow-api-operations').executeWorkflowApiOperation;
        return await executeOperation(String(tool.apiOperationId || name.slice('api.operation.'.length)), input, user, context, require('./agent-http-tool').executeAgentHttp);
    }
    return await (deps.executeBuiltInTool || require('./agent-tools').executeBuiltInTool)(name, input, user, context);
}

module.exports = { executeCatalogTool };
