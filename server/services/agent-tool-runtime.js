const { clampText, executeBuiltInTool } = require('./agent-tools');
const { executeMcpTool } = require('./mcp-client');
const { estimateTokens } = require('../llm');
const { getModelContextBudget } = require('./context-budget');
const { defaultToolOrchestrator } = require('./agent-tool-orchestrator');
const { buildToolExecutionPlan } = require('./agent-tool-execution-plan');
const { executeWorkflowApiOperation } = require('./workflow-api-operations');
const { evaluateToolInvocation, validateToolOutput } = require('./tool-policy-engine');
const { recordToolInvocationEvent } = require('./tool-invocation-events');
const { acquire: acquireToolExecutionGuard } = require('./tool-execution-guard');
const { acquireSharedToolLease } = require('./agent-shared-tool-guard');
const { approvedOperationKey, completeApprovalInvocation } = require('./agent-approval-grants');

const MAX_TOOL_CONTEXT_TOKENS = Math.max(4000, Math.min(
    Number.parseInt(process.env.AGENT_TOOL_CONTEXT_MAX_TOKENS || '120000', 10) || 120000,
    500000
));

function truncateTextByTokens(value, maxTokens) {
    const source = String(value || '');
    if (estimateTokens(source) <= maxTokens) return source;
    const suffix = '\n...[内容过长，已按模型上下文预算截断]';
    let low = 0;
    let high = source.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimateTokens(source.slice(0, mid) + suffix) <= maxTokens) low = mid;
        else high = mid - 1;
    }
    return source.slice(0, low).trimEnd() + suffix;
}

function compactToolOutputForModel(value, modelCfg = {}, options = {}) {
    value = require('./agent-tool-output-context').projectMcpOutput(value);
    const budget = getModelContextBudget(modelCfg, { maxOutputTokens: options.maxOutputTokens });
    const configured = Number.parseInt(options.maxTokens, 10);
    const targetTokens = Number.isFinite(configured) && configured > 0
        ? Math.min(configured, MAX_TOOL_CONTEXT_TOKENS)
        : Math.min(
            budget.unbounded ? 24000 : Math.max(2000, Math.floor(budget.inputBudget * 0.45)),
            24000
        );
    if (value?.type === 'tools_batch_read' && Array.isArray(value.results) && value.results.length) {
        return require('./agent-tool-output-context').compactBatchOutput(value, targetTokens,
            (output, maxTokens) => compactToolOutputForModel(output, modelCfg, { ...options, maxTokens }));
    }
    // 知识证据只能截断到完整来源边界；不能把 JSON 字符串截断后丢失权限复核标识。
    if (value?.knowledgeSourceVersion === 1 && Array.isArray(value.matches)) {
        const matches = [];
        for (const match of value.matches) {
            const candidate = [...matches, match];
            if (estimateTokens(JSON.stringify(candidate)) > Math.max(500, targetTokens - 500)) break;
            matches.push(match);
        }
        const incomplete = matches.length < value.matches.length;
        return { knowledgeSourceVersion: 1, query: value.query, matches, sources: matches.map(item => item.source),
            context: matches.length ? require('./rag-index/retrieval-context').formatInjectedContext(matches.map(item => ({ text: item.content, source: item.docName, citationKey: item.source?.citationKey }))) : '',
            retrieval: value.retrieval, ...(incomplete ? { __partial: true } : {}) };
    }
    const structured = value?.structuredContent && typeof value.structuredContent === 'object'
        ? value.structuredContent
        : null;
    const rows = Array.isArray(structured?.rows)
        ? structured.rows
        : Array.isArray(structured?.data)
            ? structured.data
            : Array.isArray(structured?.items)
                ? structured.items
                : null;
    if (rows) {
        const keptRows = [];
        let usedTokens = 180;
        let oversizedRows = 0;
        for (const row of rows) {
            const rowTokens = estimateTokens(JSON.stringify(row));
            if (rowTokens + 180 > targetTokens) {
                oversizedRows += 1;
                continue;
            }
            if (usedTokens + rowTokens > targetTokens) break;
            keptRows.push(row);
            usedTokens += rowTokens;
        }
        const partial = keptRows.length < rows.length;
        const compactStructured = {
            ...structured,
            rows: keptRows,
            __partial: partial,
            originalRowCount: rows.length,
            modelRowCount: keptRows.length,
            oversizedRowCount: oversizedRows,
            contextTokenBudget: targetTokens
        };
        delete compactStructured.data;
        delete compactStructured.items;
        return {
            structuredContent: compactStructured,
            text: partial
                ? `查询返回 ${rows.length} 条记录，本次按模型上下文预算传入 ${keptRows.length} 条完整记录${oversizedRows ? `，其中 ${oversizedRows} 条单条内容超过预算` : ''}。`
                : `查询返回 ${rows.length} 条记录，已全部传入模型。`
        };
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    if (!text || estimateTokens(text) <= targetTokens) return value;
    if (value?.structuredContent && !value.isError) {
        const preview = require('./agent-tool-output-context').truncateJsonStrings(value.structuredContent, Math.max(128, Math.floor(targetTokens / 4)));
        if (estimateTokens(JSON.stringify(preview)) <= targetTokens - 120) return { structuredContent: preview, __partial: true, originalChars: text.length, contextTokenBudget: targetTokens };
    }
    return {
        __partial: true,
        originalChars: text.length,
        contextTokenBudget: targetTokens,
        text: truncateTextByTokens(text, targetTokens)
    };
}

function findDatabaseCompatTool(fullName, toolList = []) {
    const match = String(fullName || '').match(/^mcp\.(\d+)\.(db\..+)$/);
    if (!match) return null;
    const serverId = match[1];
    const shortName = match[2];
    return (toolList || []).find(tool => {
        if (!tool?.databaseTool || tool.name !== shortName) return false;
        const connections = Array.isArray(tool.databaseConnections) ? tool.databaseConnections : [];
        return connections.some(connection => (
            String(connection.serverId ?? '') === serverId
            && String(connection.fullName || '') === String(fullName || '')
        ));
    }) || null;
}

function findAgentToolByName(name, toolList = []) {
    const safeName = String(name || '').trim();
    return (toolList || []).find(item => item.name === safeName) || findDatabaseCompatTool(safeName, toolList);
}

async function executeToolByName(name, input, user, toolList = [], context = {}) {
    if (context.run) await require('./agent-tool-discovery-scope').refreshDiscoveryScope(context.run, user);
    const safeName = String(name || '').trim();
    if (context.autonomous === true && context.discoveredExecution !== true) {
        const plannerTools = context.plannerToolNames instanceof Set ? context.plannerToolNames : new Set(context.plannerToolNames || []);
        if (plannerTools.size && !plannerTools.has(safeName)) {
            const error = new Error('此工具尚未通过 search → describe → execute 的渐进式发现流程。');
            error.code = 'TOOL_DISCOVERY_REQUIRED';
            error.status = 409;
            throw error;
        }
    }
    const tool = findAgentToolByName(safeName, toolList);
    if (!tool) {
        const err = new Error(`工具不可用或无权访问：${safeName || '-'}`);
        err.status = 403;
        throw err;
    }
    await require('./tool-approval-binding').assertToolApprovalCurrent({ run: context.run || {}, tool, input, user, key: context.approvalKey });
    const approvedKey = context.approvalGranted === true ? approvedOperationKey(context.run, safeName, context.approvalKey, input) : '';
    if (approvedKey) context = { ...context, operationKey: approvedKey };
    const policyRun = {
        ...(context.run || { tool_policy: 'all', approval_policy: 'approve_all_mcp' })
    };
    if (context.modelCfg?.id) policyRun.chosen_model_id = context.modelCfg.id;
    // Agent、工作流和桌面运行时也要经过工具库统一 PEP。既有
    // ToolOrchestrator 仍负责预算、检查点、恢复与实际审批暂停；此处
    // 提供跨入口一致的契约/目录/连接/治理检查和调用事件关联。
    const policyEvaluation = await evaluateToolInvocation({
        actor: user,
        run: policyRun,
        tool,
        toolName: safeName,
        input,
        source: context.source || (context.entrypoint === 'workflow' ? 'workflow' : 'agent'),
        traceContext: context.traceContext || {},
        options: {
            ...context,
            toolList,
            allowApproval: context.allowApproval === true || context.approvalGranted === true
        }
    });
    const executionPlan = policyEvaluation.executionPlan || await buildToolExecutionPlan({ run: policyRun, tool, input, user, context });
    const guardLease = acquireToolExecutionGuard({
        toolName: safeName,
        connectionAccountId: policyEvaluation.connection?.id || null,
        serverId: policyEvaluation.serverId,
        env: context.env || process.env
    });
    let sharedLease;
    try {
        sharedLease = await acquireSharedToolLease({
            toolName: safeName,
            connectionAccountId: policyEvaluation.connection?.id || null,
            serverId: policyEvaluation.serverId,
            env: context.env || process.env
        });
    } catch (error) {
        guardLease.release({ error });
        throw error;
    }
    let released = false;
    const releaseGuards = async ({ error = null } = {}) => {
        if (released) return;
        released = true;
        guardLease.release({ error });
        await sharedLease.release();
    };
    try {
    let modelOutput = null;
    const output = await defaultToolOrchestrator.execute({
        run: policyRun,
        tool,
        input: policyEvaluation.input,
        user,
        // tools.execute 是路由控制层，业务调用由其内部运行时记账；缺少契约时
        // 恢复分支会单独记录一次控制读取，避免普通与流式路径重复扣预算。
        context: safeName === 'tools.execute' ? { ...context, budgetAlreadyConsumed: true } : context,
        executionPlan,
        onComplete: async ({ output, effectiveInput }) => {
            await releaseGuards();
            await recordToolInvocationEvent({
                actorId: user?.id,
                runId: policyRun.id || null,
                stepId: context.stepId || context.node?.id || '',
                serverId: policyEvaluation.serverId,
                releaseId: policyEvaluation.release?.id,
                toolItemId: policyEvaluation.toolItem?.id,
                connectionAccountId: policyEvaluation.connection?.id,
                toolName: safeName,
                definitionDigest: policyEvaluation.toolItem?.definitionDigest || policyEvaluation.toolItem?.definition_digest || '',
                policyDecision: 'allow', source: policyEvaluation.source, input: effectiveInput, output,
                status: 'success', ...policyEvaluation.trace
            });
            if (context.approvalGranted === true) await completeApprovalInvocation(context.run, user, safeName, context.approvalKey, input);
        },
        onFailure: async ({ error, effectiveInput }) => {
            await releaseGuards({ error });
            await recordToolInvocationEvent({
                actorId: user?.id,
                runId: policyRun.id || null,
                stepId: context.stepId || context.node?.id || '',
                serverId: policyEvaluation.serverId,
                releaseId: policyEvaluation.release?.id,
                toolItemId: policyEvaluation.toolItem?.id,
                connectionAccountId: policyEvaluation.connection?.id,
                toolName: safeName,
                definitionDigest: policyEvaluation.toolItem?.definitionDigest || policyEvaluation.toolItem?.definition_digest || '',
                policyDecision: 'allow', source: policyEvaluation.source, input: effectiveInput, error,
                status: 'error', reasonCodes: error.details?.reasonCodes || [], retryable: Boolean(executionPlan.retry?.retryable), ...policyEvaluation.trace
            });
        },
        execute: async ({ input: effectiveInput, executionGrant = null }) => {
            if (context.autonomous === true && ['agent.code', 'workflow.foreach'].includes(safeName) && !executionGrant) {
                const error = new Error('自主 Agent 禁止在服务端进程内执行动态代码；请使用桌面 Worker 沙箱。');
                error.code = 'AGENT_SANDBOX_REQUIRED';
                error.category = 'policy';
                throw error;
            }
            let output;
            if (safeName.startsWith('mcp.')) {
                output = await executeMcpTool(safeName, effectiveInput, user, {
                    networkPolicy: executionPlan.network?.policy || context.run?.network_policy || context.run?.networkPolicy || null,
                    requireNetworkPolicy: context.autonomous === true,
                    source: context.source || 'agent', signal: context.signal || null, traceContext: context.traceContext || {}, connectionAccountId: policyEvaluation.connection?.id || null,
                    executionGrant: executionGrant?.token || null,
                    executionGrantExpected: executionGrant ? {
                        runId: String(context.run?.id || context.runId || context.taskId || ''),
                        tool: safeName,
                        workspaceScopeId: String(context.executionWorkspaceScopeId || `run:${context.run?.id || context.runId || context.taskId || ''}`)
                    } : null
                });
            } else if (safeName.startsWith('api.operation.')) {
                const { executeAgentHttp } = require('./agent-http-tool');
                const operationId = String(tool.apiOperationId || safeName.slice('api.operation.'.length));
                output = await executeWorkflowApiOperation(operationId, effectiveInput, user, { ...context, ...(executionGrant ? { executionGrant: executionGrant.token, executionGrantSummary: executionGrant.summary } : {}) }, executeAgentHttp);
            } else if (tool.databaseTool && safeName.startsWith('db.')) {
                const rawConnectionId = effectiveInput?.connectionId ?? effectiveInput?.connection_id ?? effectiveInput?.databaseConnectionId ?? effectiveInput?.database_connection_id ?? effectiveInput?.mcpServerId ?? effectiveInput?.mcp_server_id;
                const connections = Array.isArray(tool.databaseConnections) ? tool.databaseConnections : [];
                const selectedConnectionId = String(rawConnectionId ?? '').trim()
                    || (connections.length === 1 ? String(connections[0].connectionId ?? connections[0].serverId ?? '') : '');
                const connection = connections.find(item => (
                    String(item.connectionId ?? item.serverId ?? '') === selectedConnectionId
                    || String(item.serverId ?? '') === selectedConnectionId
                ));
                if (!connection?.fullName) {
                    const err = new Error('请为这个数据库工具选择一个可用的数据连接。');
                    err.status = 400;
                    throw err;
                }
                const toolInput = effectiveInput && typeof effectiveInput === 'object' && !Array.isArray(effectiveInput) ? { ...effectiveInput } : {};
                delete toolInput.connectionId;
                delete toolInput.connection_id;
                delete toolInput.databaseConnectionId;
                delete toolInput.database_connection_id;
                delete toolInput.mcpServerId;
                delete toolInput.mcp_server_id;
                output = await executeMcpTool(connection.fullName, toolInput, user, { source: context.source || 'agent', signal: context.signal || null, traceContext: context.traceContext || {}, connectionAccountId: policyEvaluation.connection?.id || null });
            } else {
                output = await executeBuiltInTool(safeName, effectiveInput, user, {
                    ...context,
                    ...(executionGrant ? { executionGrant: executionGrant.token, executionGrantSummary: executionGrant.summary } : {})
                });
            }
            if (['analysis.modelCatalog', 'analysis.modelQuery', 'analysis.modelResult'].includes(safeName)) modelOutput = output;
            require('./tool-result-status').assertToolResultSuccess(output);
            const outputIssues = validateToolOutput(tool, policyEvaluation.toolItem, output);
            if (outputIssues.length) {
                const error = new Error(`工具输出契约校验失败：${outputIssues[0]}`);
                error.code = 'TOOL_OUTPUT_INVALID';
                error.status = 502;
                error.category = 'validation';
                throw error;
            }
            // 发现元工具转发的是内层业务调用已经交付的结果，不能再次生成产物。
            if (require('./agent-tool-progressive-discovery').isDiscoveryMetaTool(tool)) return output;
            try { return await require('./tool-result-artifacts').materializeToolArtifact(output, user, context); }
            catch (cause) { throw Object.assign(new Error('工具返回结果后的文件登记或渲染失败。', { cause }), { code: 'TOOL_ARTIFACT_MATERIALIZATION_FAILED', category: 'delivery', retryable: false }); }
        }
    });
    await releaseGuards();
    if (['analysis.modelCatalog', 'analysis.modelQuery', 'analysis.modelResult'].includes(safeName)) {
        const delivery = require('./data-analysis/bi/delivery');
        // 检查点只重放数据，不能重放授权决定；缺少本次执行结果时按当前身份重新解析同一幂等请求。
        const current = modelOutput ? delivery.inherit(output, modelOutput) : await require('./data-analysis/bi/tools').executeModelTool(safeName, policyEvaluation.input, user, context);
        return delivery.consume(current, value => value);
    }
    if (output?.reportSource && ['analysis.datasetReport', 'analysis.modelReport', 'analysis.financeReport'].includes(safeName)) {
        await require('./data-analysis/report-tools').assertReportSources([output.reportSource], user);
    }
    return output;
    } catch (error) {
        await releaseGuards({ error });
        throw error;
    }
}

module.exports = {
    clampText,
    compactToolOutputForModel,
    executeToolByName,
    findAgentToolByName,
    findDatabaseCompatTool
};
