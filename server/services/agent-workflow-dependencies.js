const { queryOne, execute } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { formatToolList } = require('./agent-tool-catalog');
const { getRunnableModelForUserAsync, getUserRunnableModelsAsync } = require('./models');
const { listWorkflowCredentials, hasWorkflowCredentialAccess } = require('./workflow-credentials');
const { capabilityEvidence } = require('./model-capability-evidence');
const { modelGateEnabled, modelGateIssue, workflowModelCapabilities } = require('./model-capability-gates');
const { getBuiltinServiceTypeFromUrl, getBuiltinConfigForServerAsync } = require('./builtin-mcp-common');
const { getAccessibleMcpServer } = require('./mcp-client');

const MANAGED_CREDENTIAL_PREFIX = 'managed:';
const BOUND_CREDENTIAL_PREFIX = 'PIVOT_BOUND_CREDENTIAL_';
const SUBWORKFLOW_TOOLS = new Set(['workflow.subworkflow', 'workflow.iteration']);
const MAX_MODEL_DEPENDENCY_SUBWORKFLOWS = 100;

function invalid(message, status = 400, details = null) {
    const error = new Error(message);
    error.status = status;
    if (details) error.details = details;
    return error;
}

function cloneJson(value, fallback = {}) {
    try {
        return JSON.parse(JSON.stringify(value ?? fallback));
    } catch (_error) {
        return cloneJson(fallback, {});
    }
}

function parseBindings(value) {
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value || '{}');
        } catch (_error) {
            parsed = {};
        }
    }
    const source = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    return {
        models: source.models && typeof source.models === 'object' && !Array.isArray(source.models) ? source.models : {},
        tools: source.tools && typeof source.tools === 'object' && !Array.isArray(source.tools) ? source.tools : {},
        credentials: source.credentials && typeof source.credentials === 'object' && !Array.isArray(source.credentials) ? source.credentials : {}
    };
}

function dependencyTitle(node) {
    return String(node?.title || node?.id || '未命名节点');
}

const NON_SECRET_CREDENTIAL_KEY = /^(?:credential[-_]?secret|credential[-_]?slug|credential[-_]?id|max[-_]?tokens?|min[-_]?tokens?|total[-_]?tokens?|input[-_]?tokens?|output[-_]?tokens?|prompt[-_]?tokens?|completion[-_]?tokens?|token[-_]?limit|token[-_]?budget|token[-_]?count)$/i;
const URL_BASIC_AUTH_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]+@/i;
const URL_SENSITIVE_QUERY_PATTERN = /[?&](authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|private[-_]?key)=([^&]+)/i;

function isManagedSecretPlaceholder(value) {
    const text = String(value ?? '').trim();
    if (!text) return true;
    if (/^\{\{[\s\S]*\}\}$/.test(text)) return true;
    if (/^(?:PIVOT_WORKFLOW_SECRET_|PIVOT_BOUND_CREDENTIAL_)/i.test(text)) return true;
    if (text === '[需要配置受控凭据]') return true;
    return false;
}

function isSensitiveCredentialKey(value) {
    const text = String(value || '').trim();
    if (!text || NON_SECRET_CREDENTIAL_KEY.test(text)) return false;
    return /(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|private[-_]?key)/i.test(text);
}

function hasSensitiveUrlLiteral(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url || isManagedSecretPlaceholder(url)) return false;
    if (URL_BASIC_AUTH_PATTERN.test(url)) {
        const userinfo = url.slice(url.indexOf('://') + 3, url.indexOf('@'));
        const pass = userinfo.slice(userinfo.indexOf(':') + 1);
        if (pass && !isManagedSecretPlaceholder(pass)) return true;
    }
    const queryMatch = url.match(URL_SENSITIVE_QUERY_PATTERN);
    if (queryMatch && !isManagedSecretPlaceholder(queryMatch[2])) return true;
    return false;
}

function collectSensitiveObjectLiterals(value, path = '') {
    if (!value || typeof value !== 'object') return [];
    if (Array.isArray(value)) {
        return value.flatMap((item, index) => {
            const nextPath = path ? `${path}[${index}]` : `[${index}]`;
            if (typeof item === 'string') return hasSensitiveUrlLiteral(item) ? [nextPath] : [];
            return item && typeof item === 'object' ? collectSensitiveObjectLiterals(item, nextPath) : [];
        });
    }
    return Object.entries(value).flatMap(([key, item]) => {
        const nextPath = path ? `${path}.${key}` : key;
        if (typeof item === 'string') {
            if (isSensitiveCredentialKey(key) && !isManagedSecretPlaceholder(item)) return [nextPath];
            if (hasSensitiveUrlLiteral(item)) return [nextPath];
            return [];
        }
        if (isSensitiveCredentialKey(key) && item !== null && item !== undefined && typeof item !== 'object' && String(item).trim()) {
            return [nextPath];
        }
        return item && typeof item === 'object' ? collectSensitiveObjectLiterals(item, nextPath) : [];
    });
}

function findSensitiveNodeLiterals(node) {
    const input = node?.input && typeof node.input === 'object' && !Array.isArray(node.input) ? node.input : {};
    const found = collectSensitiveObjectLiterals(input);
    return [...new Set(found)].map(key => ({
        key,
        nodeId: String(node?.id || ''),
        title: dependencyTitle(node)
    }));
}

function addManifestItem(map, source, node) {
    if (!source) return;
    if (!map.has(source)) map.set(source, { source, nodes: [] });
    const item = map.get(source);
    item.nodes.push({ nodeId: String(node?.id || ''), title: dependencyTitle(node) });
    return item;
}

function isConfigurableTool(tool) {
    return /^mcp\./i.test(tool) || /^db\./i.test(tool);
}

function dependencyToolSource(node) {
    const tool = String(node?.tool || '').trim();
    const fullDatabaseTool = tool.match(/^mcp\.(\d+)\.(db\..+)$/i);
    if (fullDatabaseTool) return `${fullDatabaseTool[2]}#${fullDatabaseTool[1]}`;
    if (!/^db\./i.test(tool)) return tool;
    const input = node?.input && typeof node.input === 'object' && !Array.isArray(node.input) ? node.input : {};
    const connectionId = String(
        input.connectionId ?? input.connection_id ?? input.databaseConnectionId ?? input.database_connection_id
        ?? input.mcpServerId ?? input.mcp_server_id ?? ''
    ).trim();
    return connectionId ? `${tool}#${connectionId}` : tool;
}

function hasOptionalCommentaryFallback(node) {
    return node.tool === 'agent.llm' && node.optionalCommentary === true && node.onError === 'fallback'
        && typeof node.fallbackOutput?.text === 'string' && Boolean(node.fallbackOutput.text.trim());
}

function buildAgentWorkflowDependencyManifest(dagSpec = {}) {
    const nodes = Array.isArray(dagSpec?.nodes) ? dagSpec.nodes : [];
    const models = new Map();
    const tools = new Map();
    const credentials = new Map();
    const sensitiveLiterals = [];

    nodes.forEach(node => {
        const tool = String(node?.tool || '').trim();
        const required = workflowModelCapabilities(tool, node?.input);
        if (required.length) {
            const model = String(node?.input?.model || node?.input?.modelId || node?.input?.model_id || '').trim();
            const item = addManifestItem(models, model, node);
            if (item) {
                item.requiredCapabilities = [...new Set([...(item.requiredCapabilities || []), ...required])];
                item.optionalCommentary = item.optionalCommentary !== false && hasOptionalCommentaryFallback(node);
            }
        }
        if (isConfigurableTool(tool)) addManifestItem(tools, dependencyToolSource(node), node);
        if (tool === 'agent.http') {
            const slug = String(node?.input?.credentialSecret || node?.input?.credential_secret || '').trim().toUpperCase();
            addManifestItem(credentials, slug, node);
        }
        sensitiveLiterals.push(...findSensitiveNodeLiterals(node));
    });

    return {
        models: [...models.values()],
        tools: [...tools.values()],
        credentials: [...credentials.values()],
        sensitiveLiterals,
        summary: {
            modelCount: models.size,
            toolCount: tools.size,
            credentialCount: credentials.size,
            sensitiveLiteralCount: sensitiveLiterals.length,
            totalCount: models.size + tools.size + credentials.size
        }
    };
}

function setNodeModel(input, target) {
    if (Object.prototype.hasOwnProperty.call(input, 'model')) input.model = target;
    if (Object.prototype.hasOwnProperty.call(input, 'modelId')) input.modelId = target;
    if (Object.prototype.hasOwnProperty.call(input, 'model_id')) input.model_id = target;
}

function setNodeCredential(input, target) {
    if (Object.prototype.hasOwnProperty.call(input, 'credentialSecret')) input.credentialSecret = target;
    if (Object.prototype.hasOwnProperty.call(input, 'credential_secret')) input.credential_secret = target;
}

function applyAgentWorkflowDependencyBindings(dagSpec, bindings, credentialTargets = new Map(), toolTargets = new Map()) {
    const next = cloneJson(dagSpec, { nodes: [] });
    const normalized = parseBindings(bindings);
    const nodes = Array.isArray(next.nodes) ? next.nodes : [];
    nodes.forEach(node => {
        const originalTool = String(node?.tool || '').trim();
        const input = node?.input && typeof node.input === 'object' && !Array.isArray(node.input) ? node.input : {};
        if (workflowModelCapabilities(originalTool).length) {
            const source = String(input.model || input.modelId || input.model_id || '').trim();
            const target = String(normalized.models[source] || '').trim();
            if (target) setNodeModel(input, target);
        }
        if (isConfigurableTool(originalTool)) {
            const selected = String(normalized.tools[dependencyToolSource(node)] || '').trim();
            const target = toolTargets.get(selected) || (selected ? { tool: selected, connectionId: '' } : null);
            if (target?.tool) {
                node.tool = target.tool;
                if (target.connectionId) input.connectionId = target.connectionId;
            }
        }
        if (originalTool === 'agent.http') {
            const source = String(input.credentialSecret || input.credential_secret || '').trim().toUpperCase();
            const selected = String(normalized.credentials[source] || '').trim();
            const target = selected.startsWith(MANAGED_CREDENTIAL_PREFIX)
                ? source
                : (credentialTargets.has(selected) ? `${BOUND_CREDENTIAL_PREFIX}${selected}` : '');
            if (target) setNodeCredential(input, target);
        }
        node.input = input;
    });
    return next;
}

async function inspectAgentWorkflowDependencies(dagSpec = {}, user = {}, options = {}) {
    const nodes = Array.isArray(dagSpec?.nodes) ? dagSpec.nodes : [];
    const toolList = options.toolList || (await formatToolList(user, { toolPolicy: 'all' }));
    const toolsByName = new Map(toolList.map(tool => [String(tool.name || ''), tool]));
    const models = [];
    const modelTraversal = options.modelTraversal || { stack: [], visits: { count: 0 }, checkedModels: new Map() };
    const { checkedModels } = modelTraversal;
    const enforceModelGate = modelGateEnabled('workflow');
    const tools = [];
    const credentials = [];
    const blockers = [];
    const modelBlockers = [];
    function addModelBlockers(issues) {
        modelBlockers.push(...issues);
        blockers.push(...issues);
    }

    for (const node of nodes) {
        const tool = String(node?.tool || '').trim();
        const title = dependencyTitle(node);
        const contextIssue = require('./workflow-tool-scope').workflowToolIssue(node);
        if (contextIssue) blockers.push(contextIssue);
        const requiredCapabilities = workflowModelCapabilities(tool, node?.input);
        if (requiredCapabilities.length) {
            const requestedModel = String(node?.input?.model || node?.input?.modelId || node?.input?.model_id || '').trim();
            if (requestedModel) {
                if (!checkedModels.has(requestedModel)) checkedModels.set(requestedModel, await getRunnableModelForUserAsync(requestedModel, user));
                const model = checkedModels.get(requestedModel);
                const available = Boolean(model && !model.secret_error);
                const evidence = model ? capabilityEvidence(model).items.filter(item => requiredCapabilities.includes(item.capability)) : [];
                const gateIssue = available ? modelGateIssue(model, requiredCapabilities, title) : '';
                const optional = hasOptionalCommentaryFallback(node);
                const unavailable = !available ? `${title} 引用的模型「${requestedModel}」对当前账号不可用。` : '';
                const blocker = optional ? '' : unavailable || (enforceModelGate ? gateIssue : '');
                const warning = optional && unavailable ? `${unavailable}该简评将使用备用说明。` : '';
                models.push({ nodeId: node.id, title, requestedModel, available, requiredCapabilities, evidence, gateIssue, blocker, warning });
                if (blocker) addModelBlockers([blocker]);
            } else if (enforceModelGate) {
                const blocker = `${title} 需要绑定当前账号可用且已验证的节点模型。`;
                models.push({ nodeId: node.id, title, requestedModel, available: false, requiredCapabilities, evidence: [], blocker });
                addModelBlockers([blocker]);
            }
        }
        // 子工作流的工具、凭据、IM 与循环引用等非模型阻塞项必须始终校验，不受模型门禁开关影响。
        if (SUBWORKFLOW_TOOLS.has(tool)) {
            const child = await inspectChildWorkflowDependencies(node, user, toolList, modelTraversal);
            const childMessage = issue => `${title}的子工作流：${issue}`;
            blockers.push(...child.blockers.filter(issue => !child.modelBlockers.includes(issue)).slice(0, 1).map(childMessage));
            if (enforceModelGate) addModelBlockers(child.modelBlockers.slice(0, 1).map(childMessage));
        }
        if (isConfigurableTool(tool)) {
            const available = toolsByName.has(tool);
            if (monthlyTool.test(tool) && available && toolsByName.get(tool).serverType !== 'data') {
                blockers.push(`${title} 需要内置数据处理服务，请重新选择服务。`);
            }
            tools.push({ nodeId: node.id, title, requestedTool: tool, available });
            if (!available) blockers.push(`${title} 引用的工具「${tool}」对当前账号不可用。`);
        }
        if (tool === 'agent.http') {
            const slug = String(node?.input?.credentialSecret || node?.input?.credential_secret || '').trim().toUpperCase();
            if (slug) {
                const envName = `PIVOT_WORKFLOW_SECRET_${slug}`;
                const available = (await hasWorkflowCredentialAccess(slug, user)) || Boolean(process.env[envName]);
                credentials.push({ nodeId: node.id, title, slug, available });
                if (!available) blockers.push(`${title} 需要凭据「${slug}」，但当前账号没有可用授权。`);
            }
        }
        if (tool === 'workflow.approval') {
            const rawImServerId = node?.input?.imServerId ?? node?.input?.im_server_id ?? node?.input?.im_server;
            const imServerText = String(rawImServerId ?? '').trim();
            if (imServerText && !imServerText.includes('{{')) {
                const imServerId = Number.parseInt(imServerText, 10);
                let imAvailable = false;
                if (Number.isSafeInteger(imServerId) && imServerId > 0 && user?.id) {
                    const server = await getAccessibleMcpServer(imServerId, user);
                    if (server && server.status === 'active' && getBuiltinServiceTypeFromUrl(server.base_url) === 'im') {
                        const builtin = await getBuiltinConfigForServerAsync(server.id);
                        imAvailable = Boolean(builtin && builtin.service_type === 'im' && builtin.status === 'active');
                    }
                }
                if (!imAvailable) {
                    blockers.push(`${title} 引用的即时消息通知服务（ID: ${imServerText}）不存在、已停用或当前账号无权使用。`);
                }
            }
        }
    }

    return {
        status: blockers.length ? 'blocked' : 'ready',
        blockers,
        modelBlockers,
        models,
        tools,
        credentials,
        summary: {
            modelCount: models.length,
            unavailableModelCount: models.filter(item => !item.available).length,
            toolCount: tools.length,
            unavailableToolCount: tools.filter(item => !item.available).length,
            credentialCount: credentials.length,
            unavailableCredentialCount: credentials.filter(item => !item.available).length
        }
    };
}

async function inspectChildWorkflowDependencies(node, user, toolList, traversal) {
    const requestedId = String(node.input?.workflowId ?? node.input?.workflow_id ?? '').trim();
    const version = String(node.input?.version || 'published').trim() || 'published';
    const dependencyIssue = issue => ({ blockers: issue ? [issue] : [], modelBlockers: [] });
    // 动态引用在运行时解析，子工作流执行入口仍会重新核对当前版本和绑定。
    if (!/^\d+$/.test(requestedId) || version.includes('{{')) return dependencyIssue();
    const workflowId = Number(requestedId);
    if (!Number.isSafeInteger(workflowId) || workflowId <= 0) return dependencyIssue();
    if (traversal.stack.includes(workflowId)) return dependencyIssue('存在循环引用。');
    if (traversal.stack.length >= 3) return dependencyIssue('最多允许嵌套三层。');
    if (++traversal.visits.count > MAX_MODEL_DEPENDENCY_SUBWORKFLOWS) return dependencyIssue('超出本次可核验的子工作流数量。');
    try {
        const { resolveAgentWorkflowVersion } = require('./agent-workflows');
        const resolved = await resolveAgentWorkflowVersion(workflowId, user, version);
        if (!resolved) return dependencyIssue('工作流版本不存在或当前账号无权使用。');
        const evaluation = await evaluateBinding(resolved, user, { toolList, modelTraversal: {
            ...traversal, stack: [...traversal.stack, workflowId]
        } });
        return { blockers: evaluation.dependencyBinding.blockers, modelBlockers: evaluation.modelBlockers };
    } catch (error) {
        if (error.status && error.status < 500) return dependencyIssue(error.message);
        throw error;
    }
}

async function getBindingRow(workflowId, userId) {
    return await queryOne(`
        SELECT * FROM agent_workflow_dependency_bindings
        WHERE workflow_id = ? AND user_id = ?
    `, [workflowId, userId]);
}

async function buildDependencyCandidates(user, manifest) {
    const credentials = await listWorkflowCredentials(user);
    const managedCredentials = manifest.credentials
        .filter(item => Boolean(process.env[`PIVOT_WORKFLOW_SECRET_${item.source}`]))
        .map(item => ({
            id: `${MANAGED_CREDENTIAL_PREFIX}${item.source}`,
            slug: item.source,
            name: '平台托管凭据',
            owner_name: '',
            is_owner: false,
            managed: true
        }));
    const toolList = await formatToolList(user, { toolPolicy: 'all' });
    const { workflowToolIssue } = require('./workflow-tool-scope');
    const toolCandidates = toolList.filter(tool => !workflowToolIssue({ tool: tool.name })).flatMap(tool => {
        if (!tool.databaseTool) {
            return [{
                binding_value: tool.name,
                name: tool.name,
                title: tool.title || tool.name,
                description: tool.description || '',
                source: tool.source || 'builtin',
                server_type: tool.serverType,
                server_name: tool.serverName || '',
                connection_id: ''
            }];
        }
        return (tool.databaseConnections || []).map(connection => ({
            binding_value: `${tool.name}#${connection.connectionId || connection.serverId}`,
            name: tool.name,
            title: tool.title || tool.name,
            description: tool.description || '',
            source: tool.source || 'mcp',
            server_name: connection.serverName || tool.serverName || '',
            connection_id: String(connection.connectionId || connection.serverId || '')
        }));
    });
    const runnableModels = await getUserRunnableModelsAsync(user);
    return {
        models: runnableModels.map(model => ({
            id: String(model.id),
            name: model.name || model.model_name || `模型 ${model.id}`,
            model_name: model.model_name || '',
            provider: model.provider || model.provider_type || '',
            modelEvidence: capabilityEvidence(model)
        })),
        tools: toolCandidates,
        credentials: [
            ...credentials.map(item => ({
                id: String(item.id),
                slug: item.slug,
                name: item.name,
                owner_name: item.owner_name || '',
                is_owner: Boolean(item.is_owner),
                managed: false
            })),
            ...managedCredentials
        ]
    };
}

async function evaluateBinding(resolved, user, { includeCandidates = false, toolList, modelTraversal } = {}) {
    const manifest = buildAgentWorkflowDependencyManifest(resolved.dagSpec);
    const isOwner = Number(resolved.workflow.user_id) === Number(user.id);
    const candidates = isOwner && !includeCandidates && modelTraversal
        ? { models: [], tools: [], credentials: [] } : await buildDependencyCandidates(user, manifest);
    const row = isOwner ? null : await getBindingRow(resolved.workflow.id, user.id);
    const bindings = parseBindings(row?.bindings_json);
    const blockers = [];
    const stale = Boolean(row && Number(row.published_version_id) !== Number(resolved.version_id));

    if (!isOwner && manifest.summary.totalCount > 0) {
        if (!row) blockers.push('请先为当前账号配置并确认工作流依赖。');
        else if (stale) blockers.push('工作流已发布新版本，请重新确认依赖映射。');
    }
    if (!isOwner && manifest.sensitiveLiterals.length) {
        blockers.push('该工作流包含未托管的敏感 HTTP 凭据，请所有者改用凭据引用或平台托管执行。');
    }

    if (!isOwner && row && !stale) {
        const modelIds = new Set(candidates.models.map(item => String(item.id)));
        const toolNames = new Set(candidates.tools.map(item => item.binding_value));
        const credentialIds = new Set(candidates.credentials.map(item => String(item.id)));
        manifest.models.forEach(item => {
            const selected = String(bindings.models[item.source] || '');
            if (!selected) blockers.push(`模型「${item.source}」尚未映射。`);
            else if (!modelIds.has(selected) && !item.optionalCommentary) blockers.push(`模型「${item.source}」的目标模型已不可用，请重新选择。`);
        });
        manifest.tools.forEach(item => {
            const selected = String(bindings.tools[item.source] || '');
            if (!selected) blockers.push(`工具「${item.source}」尚未映射。`);
            else if (!validMonthlyBinding(item.source, selected, candidates.tools)) blockers.push('地区月报需要重新绑定内置数据处理服务的地区月报汇总工具。');
            else if (!toolNames.has(selected)) blockers.push(`工具「${item.source}」的目标工具已不可用，请重新选择。`);
        });
        manifest.credentials.forEach(item => {
            const selected = String(bindings.credentials[item.source] || '');
            if (!selected) blockers.push(`凭据「${item.source}」尚未映射。`);
            else if (!credentialIds.has(selected)) blockers.push(`凭据「${item.source}」的授权已不可用，请重新选择。`);
        });
    }

    const canApply = isOwner || (row && !stale && blockers.length === 0);
    const credentialTargets = new Map(candidates.credentials.map(item => [String(item.id), item]));
    const toolTargets = new Map(candidates.tools.map(item => [String(item.binding_value), {
        tool: item.name,
        connectionId: item.connection_id || ''
    }]));
    const dagSpec = canApply && !isOwner
        ? applyAgentWorkflowDependencyBindings(resolved.dagSpec, bindings, credentialTargets, toolTargets)
        : cloneJson(resolved.dagSpec, { nodes: [] });
    const report = canApply ? await inspectAgentWorkflowDependencies(dagSpec, user, { toolList, modelTraversal }) : null;
    if (report) blockers.push(...report.blockers);

    return {
        dagSpec,
        modelBlockers: report?.modelBlockers || [],
        dependencyBinding: {
            required: !isOwner && manifest.summary.totalCount > 0,
            can_configure: !isOwner,
            status: blockers.length ? 'blocked' : 'ready',
            stale,
            version_id: resolved.version_id,
            bound_version_id: row?.published_version_id || null,
            updated_at: row?.updated_at || '',
            blockers,
            manifest,
            bindings,
            ...(includeCandidates ? { candidates } : {})
        }
    };
}

async function resolveAgentWorkflowDependencyBindings(resolved, user, { enforce = true } = {}) {
    const evaluation = await evaluateBinding(resolved, user);
    if (enforce && evaluation.dependencyBinding.blockers.length) {
        throw invalid(`当前账号无法运行该工作流：${evaluation.dependencyBinding.blockers[0]}`, 409, {
            dependencies: evaluation.dependencyBinding
        });
    }
    return {
        ...resolved,
        dagSpec: evaluation.dagSpec,
        dependency_binding: evaluation.dependencyBinding
    };
}

async function getAgentWorkflowDependencyConfiguration(resolved, user) {
    const evaluation = await evaluateBinding(resolved, user, { includeCandidates: true });
    return {
        workflow: {
            id: resolved.workflow.id,
            name: resolved.workflow.name,
            version: resolved.version,
            version_id: resolved.version_id,
            is_owner: Number(resolved.workflow.user_id) === Number(user.id)
        },
        ...evaluation.dependencyBinding
    };
}

async function saveAgentWorkflowDependencyConfiguration(resolved, user, payload = {}) {
    if (Number(resolved.workflow.user_id) === Number(user.id)) {
        throw invalid('工作流所有者使用原始依赖，无需配置接收者映射。', 403);
    }
    if (payload.expectedVersionId !== undefined && String(payload.expectedVersionId) !== String(resolved.version_id)) {
        throw invalid('发布版本已经变化，请重新打开依赖配置并核对。', 409);
    }
    const manifest = buildAgentWorkflowDependencyManifest(resolved.dagSpec);
    const candidates = await buildDependencyCandidates(user, manifest);
    const requested = parseBindings(payload.bindings || payload);
    const modelIds = new Set(candidates.models.map(item => String(item.id)));
    const toolNames = new Set(candidates.tools.map(item => item.binding_value));
    const credentialIds = new Set(candidates.credentials.map(item => String(item.id)));
    const bindings = { models: {}, tools: {}, credentials: {} };

    manifest.models.forEach(item => {
        const target = String(requested.models[item.source] || '').trim();
        if (!target || !modelIds.has(target)) throw invalid(`请为模型「${item.source}」选择当前账号可用的等价模型。`);
        bindings.models[item.source] = target;
    });
    manifest.tools.forEach(item => {
        const target = String(requested.tools[item.source] || '').trim();
        if (!validMonthlyBinding(item.source, target, candidates.tools)) throw invalid('地区月报必须绑定内置数据处理服务的地区月报汇总工具。');
        if (!target || !toolNames.has(target)) throw invalid(`请为工具「${item.source}」选择当前账号可用的等价工具。`);
        bindings.tools[item.source] = target;
    });
    manifest.credentials.forEach(item => {
        const target = String(requested.credentials[item.source] || '').trim();
        if (!target || !credentialIds.has(target)) throw invalid(`请为凭据「${item.source}」选择受控授权或平台托管执行。`);
        bindings.credentials[item.source] = target;
    });

    const now = getBeijingTimestamp();
    await execute(`
        INSERT INTO agent_workflow_dependency_bindings (
            workflow_id, user_id, published_version_id, bindings_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(workflow_id, user_id) DO UPDATE SET
            published_version_id = excluded.published_version_id,
            bindings_json = excluded.bindings_json,
            updated_at = excluded.updated_at
    `, [resolved.workflow.id, user.id, resolved.version_id, JSON.stringify(bindings), now, now]);
    return await getAgentWorkflowDependencyConfiguration(resolved, user);
}

const monthlyTool = /^mcp\.\d+\.data\.monthly_summary$/;
function validMonthlyBinding(source, target, tools) {
    return !monthlyTool.test(source) || (monthlyTool.test(target) && tools.some(item => item.binding_value === target && item.server_type === 'data'));
}

async function assertAgentWorkflowDependencies(dagSpec, user, options = {}) {
    const report = await inspectAgentWorkflowDependencies(dagSpec, user, options);
    if (!report.blockers.length) return report;
    throw invalid(`当前账号无法运行该工作流：${report.blockers[0]}`, 400, { dependencies: report });
}

module.exports = {
    MANAGED_CREDENTIAL_PREFIX,
    BOUND_CREDENTIAL_PREFIX,
    applyAgentWorkflowDependencyBindings,
    assertAgentWorkflowDependencies,
    buildAgentWorkflowDependencyManifest,
    getAgentWorkflowDependencyConfiguration,
    inspectAgentWorkflowDependencies,
    resolveAgentWorkflowDependencyBindings,
    saveAgentWorkflowDependencyConfiguration
};
