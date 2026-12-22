const { normalizeToolContract, validateToolInput } = require('./agent-contracts');
const { capabilitiesCoverTool, normalizeCapabilityList } = require('./agent-capability-registry');
const { recordLegacyUnrestrictedHit, recordPolicyDecision } = require('./agent-governance-metrics');
const { getBeijingTimestamp } = require('../time');
const { isDiscoveryMetaTool } = require('./agent-tool-progressive-discovery');
const { toolMatchesAllowlist } = require('./agent-tool-identities');
const { toolAllowedByRequestScope } = require('./chat-request-scope');

class PolicyError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'PolicyError';
        this.code = 'AGENT_POLICY_DENIED';
        this.category = 'policy';
        this.details = details;
    }
}

function normalizeAllowlist(value) {
    if (Array.isArray(value)) return [...new Set(value.map(item => String(item || '').trim()).filter(Boolean))];
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            if (Array.isArray(parsed)) return normalizeAllowlist(parsed);
        } catch (_) {}
        return normalizeAllowlist(value.split(','));
    }
    return [];
}

/**
 * 历史（fail-open）语义下的权限别名匹配。
 * 仅用于影子模式计算「默认拒绝改造会新增多少拒绝」，绝不参与实际放行判定。
 * 其中 code.python_execute → code.execute、code.duckdb_query → code.execute
 * 属于放大方向（声明窄能力却匹配宽能力），已由能力注册表的收敛匹配取代。
 */
const LEGACY_PERMISSION_ALIASES = Object.freeze({
    'filesystem.read': 'filesystem.read_workspace',
    'filesystem.write': 'filesystem.write_workspace',
    'code.python_execute': 'code.execute',
    'code.duckdb_query': 'code.execute'
});

function legacyPermissionMatches(capability, permission) {
    const cap = String(capability || '').trim();
    const item = String(permission || '').trim();
    if (!cap || !item) return false;
    if (cap === item) return true;
    return LEGACY_PERMISSION_ALIASES[item] === cap;
}

function normalizeModelReference(value) {
    if (value && typeof value === 'object') {
        return String(value.id ?? value.model_id ?? value.modelId ?? value.model_name ?? value.name ?? '').trim();
    }
    if (typeof value === 'number') return String(value);
    if (typeof value !== 'string') return value;
    const text = value.trim();
    if (!text || !/^[{[]/.test(text)) return value;
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') return normalizeModelReference(parsed);
    } catch (e) {
        // Keep the original text; the schema validator will report a useful error.
    }
    return value;
}

function normalizeToolInput(toolName, input = {}, run = {}) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? require('./tool-reference-input').normalizeDiscoveryInput(toolName, input) : {};
    const normalized = { ...source };
    const metadata = parseRunMetadata(run.metadata);
    if (metadata.workspaceTurn && /^mcp\.0\.workspace\./.test(toolName) && !normalized.deviceId && !normalized.device_id) {
        normalized.deviceId = metadata.workspaceTarget?.deviceId;
    }
    // `queryBuilder` is editor-only state emitted by the visual SQL workflow
    // form.  It must remain in the persisted DAG for subsequent editing, but
    // must never cross the tool boundary: db.run_readonly_query only accepts
    // the generated SQL and its result limit.  Keeping the cleanup here makes
    // every execution entrypoint (DAG, agent, streaming and policy engine)
    // compatible with legacy visual-query workflows without relaxing their
    // strict tool schema.
    const normalizedToolName = String(toolName || '').trim().replace(/^mcp\.\d+\./, '');
    if (normalizedToolName === 'db.run_readonly_query') delete normalized.queryBuilder;
    ['model', 'modelId', 'model_id'].forEach(key => {
        if (Object.prototype.hasOwnProperty.call(normalized, key)) {
            normalized[key] = normalizeModelReference(normalized[key]);
        }
    });
    if (String(toolName || '').trim() === 'agent.content_review'
        && (!normalized.model || typeof normalized.model !== 'string' || !normalized.model.trim())) {
        normalized.model = String(run.chosen_model_id ?? run.model_id_selected ?? run.model_id ?? run.modelId ?? '').trim();
    }
    if (String(toolName || '').trim() === 'agent.content_review' && !normalized.records) {
        const aliasKey = ['rows', 'data', 'items', 'content', 'text', 'articles', 'news_list', 'results']
            .find(key => Object.prototype.hasOwnProperty.call(normalized, key));
        if (aliasKey) {
            normalized.records = normalized[aliasKey];
            delete normalized[aliasKey];
        }
    }
    return normalized;
}

function parseRunMetadata(value) {
    if (value && typeof value === 'object') return value;
    if (typeof value !== 'string') return {};
    try { return JSON.parse(value) || {}; } catch (_) { return {}; }
}

/** 判定 legacy_unrestricted 兜底标记是否仍在有效期内。到期即自动失效并恢复默认拒绝。 */
function isLegacyUnrestrictedEffective(context) {
    if (context.legacyUnrestricted !== true) return false;
    if (!context.legacyUnrestrictedUntil) return true;
    return String(context.legacyUnrestrictedUntil) > getBeijingTimestamp();
}

/**
 * 解析 run 上下文中的 Skill 约束。
 * 关键点一：必须能区分「本次任务不由 Skill 驱动」（不施加 Skill 约束）与
 * 「Skill 上下文存在但声明为空」（拒绝全部工具），后者是 v1.2 A1 的修复目标。
 * 关键点二：agent_runs.metadata 的内容对调用方可写，因此
 * 「上下文不存在」与「legacy_unrestricted 兜底」两类会放宽判定的信号，
 * 只认服务端在 run 创建时写入的 metadata.skillConstraints 结构，
 * 绝不接受调用方在 metadata 顶层自报的同名键，否则等于把 PEP 关掉。
 */
function resolveSkillPolicyContext(run = {}) {
    const runMetadata = parseRunMetadata(run.metadata);
    const constraints = runMetadata.skillConstraints && typeof runMetadata.skillConstraints === 'object'
        ? runMetadata.skillConstraints
        : {};
    const capabilities = normalizeCapabilityList(
        constraints.capabilities
        ?? run.skill_capabilities ?? run.skillCapabilities ?? runMetadata.skillCapabilities
        ?? run.skill_permissions ?? run.skillPermissions ?? runMetadata.skillPermissions
    );
    const tools = normalizeAllowlist(
        constraints.tools ?? run.skill_tools ?? run.skillTools ?? runMetadata.skillTools
    );
    const reference = String(
        constraints.reference
        ?? run.skill_id ?? run.skillId ?? runMetadata.skillId
        ?? run.skill_name ?? run.skillName ?? runMetadata.skillName ?? ''
    ).trim();
    // present 只做单向放严：服务端标记为 true，或存在任何 Skill 绑定痕迹即施加约束。
    // 不提供「声明不存在」的关闭开关，避免调用方通过 metadata 关掉 Skill 约束。
    const present = constraints.present === true
        || Boolean(reference)
        || capabilities.length > 0
        || tools.length > 0;
    return {
        present,
        capabilities,
        tools,
        reference,
        legacyUnrestricted: constraints.legacyUnrestricted === true,
        legacyUnrestrictedUntil: String(constraints.legacyUnrestrictedUntil ?? '').trim()
    };
}

/** 影子模式只记录不生效，用于评估默认拒绝改造的真实影响面（落地方案 §12.3、R1）。 */
function isShadowMode(env = process.env) {
    return String(env.PIVOT_AGENT_PEP_MODE || 'enforce').trim().toLowerCase() === 'shadow';
}

/**
 * 计算 Skill 级判定。返回的每条拒绝都标注 legacy：
 * legacy=true 表示历史 fail-open 语义下同样会拒绝，改造未新增影响面；
 * legacy=false 表示这是默认拒绝改造新增的拒绝，影子模式下只记录不生效。
 */
function evaluateSkillConstraints(skillContext, tool, input = {}, inspectOnly = false) {
    if (!skillContext.present) return [];
    if (isLegacyUnrestrictedEffective(skillContext)) {
        recordLegacyUnrestrictedHit();
        return [];
    }
    const denials = [];
    const toolCapabilities = normalizeCapabilityList(tool.capabilities);
    if (!skillContext.capabilities.length) {
        denials.push({
            code: 'skill_capabilities_empty',
            message: '当前 Skill 未声明任何能力，按默认拒绝语义拒绝全部工具调用。',
            legacy: false
        });
    } else if (!capabilitiesCoverTool(skillContext.capabilities, toolCapabilities)) {
        const legacyAllowed = toolCapabilities.some(capability => skillContext.capabilities
            .some(declared => legacyPermissionMatches(capability, declared)));
        denials.push({
            code: 'skill_capability_not_declared',
            message: '工具能力未在当前 Skill 声明的最小能力集合中。',
            legacy: !legacyAllowed
        });
    }
    if (!skillContext.tools.length) {
        denials.push({
            code: 'skill_tools_empty',
            message: '当前 Skill 未声明任何工具，按默认拒绝语义拒绝全部工具调用。',
            legacy: false
        });
    } else if (!toolMatchesAllowlist(tool, skillContext.tools, input, inspectOnly)) {
        denials.push({
            code: 'skill_tool_not_declared',
            message: '工具未在当前 Skill 声明的工具集合中。',
            legacy: true
        });
    }
    return denials;
}

function evaluateToolPolicy({ run = {}, tool: rawTool = {}, input = {}, user = null, budget = null, allowApproval = false, inspectOnly = false } = {}) {
    const tool = normalizeToolContract(rawTool);
    const discoveryControl = isDiscoveryMetaTool(tool);
    const rawInput = input;
    input = normalizeToolInput(tool.name, input, run);
    const policy = String(run.tool_policy || run.toolPolicy || 'all');
    const allowlist = normalizeAllowlist(run.tool_allowlist || run.toolAllowlist);
    const reasons = [];
    const reasonCodes = [];
    const deny = (code, message) => { reasonCodes.push(code); reasons.push(message); };
    if (!tool.name) deny('tool_name_missing', '工具契约缺少名称。');
    const inputIssues = inspectOnly ? [] : validateToolInput(tool, rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? input : rawInput);
    if (inputIssues.length) deny('tool_input_invalid', `工具输入契约校验失败：${inputIssues[0]}`);
    if (policy === 'builtin_only' && tool.source === 'mcp') deny('tool_policy_builtin_only', '当前任务仅允许内置工具。');
    // 任务级 allowlist 保持「未设置表示不额外收窄」语义，与 Skill 级默认拒绝语义相互独立。
    if (!discoveryControl && allowlist.length && !toolMatchesAllowlist(tool, allowlist, input, inspectOnly)) deny('task_tool_allowlist', '工具不在任务允许列表中。');
    const conversationMetadata = parseRunMetadata(run.metadata);
    if (conversationMetadata.workspaceTurn && (!tool.localWorkspaceConnector ||
        !require('./workspace-turn-policy').permitted(conversationMetadata, tool.name, input, inspectOnly))) {
        deny('workspace_turn_scope', '本轮未授权该操作、设备或工作树，请核对项目模式。');
    }
    if (conversationMetadata.workspaceReadOnly === true && !discoveryControl &&
        (!tool.name.startsWith('mcp.0.workspace.') || !require('./local-workspace-connector-tools').isLocalWorkspaceConnectorTool(tool.name.slice(6))
            || require('./local-workspace-connector-tools').requiresWorkspaceGrant(tool.name))) {
        deny('workspace_read_only', '仅允许查看本次授权的项目，不允许修改、执行命令或发布。');
    }
    const repair = conversationMetadata.recovery;
    if (repair?.version === 1 && repair.phase === 'repair' && repair.reason === 'artifact_format_missing' && !discoveryControl) {
        const outputFormat = String(input.format || (tool.name === 'presentation.export' ? 'pptx' : '')).toLowerCase();
        const exportTool = ['artifact.render', 'presentation.export', 'diagram.render_svg'].includes(tool.name);
        if (exportTool ? (!inspectOnly && !repair.missingFormats?.includes(outputFormat)) : (tool.side_effect || !tool.idempotent)) {
            deny('delivery_format_only', '仅允许补导缺少的文件格式，请复用已有成果。');
        }
    }
    const browserOrigin = conversationMetadata.taskDraft?.browserOrigin;
    if (!inspectOnly && browserOrigin && /^mcp\.0\.browser\./.test(tool.name)) {
        let origin;
        try { origin = new URL(input.url).origin; } catch (_) {}
        if (origin !== browserOrigin || (tool.name !== 'mcp.0.browser.start' && !input.sessionId)) {
            deny('browser_task_scope', '请使用草案确认的站点和本任务的独立浏览器会话。');
        }
    }
    const conversationScope = conversationMetadata.capabilityConstraints;
    if (!discoveryControl && conversationScope?.requireSourceBeforeTools === true && tool.name !== 'chat.read_source'
        && !require('./chat-source-progress').hasReadRequiredSources(conversationMetadata)) {
        deny('conversation_source_incomplete', '当前请求的路由上下文经过裁剪，请先用 chat.read_source 分页读取完整原始消息，再使用其他工具。');
    }
    if (conversationScope?.excludeKnowledge === true && tool.capabilities.some(cap => /^knowledge\./.test(cap))) {
        deny('conversation_knowledge_excluded', '本轮已按用户要求排除知识库检索。');
    }
    if (conversationMetadata.chatBridge?.ragEnabled === false && tool.capabilities.some(cap => /^knowledge\./.test(cap))) {
        deny('conversation_knowledge_excluded', '当前会话未允许知识库检索。');
    }
    if (conversationScope?.excludeWeb === true && !toolAllowedByRequestScope(tool, { excludeWeb: true })) {
        deny('conversation_web_excluded', '本轮仅使用已有资料，不允许联网搜索或访问网页。');
    }
    if (conversationScope?.sourceOnly === true && tool.capabilities.some(cap => /^data\./.test(cap))) {
        deny('conversation_source_only', '本轮仅分析用户提供的资料，不查询外部业务数据。');
    }
    if (conversationScope?.excludeData === true && tool.capabilities.some(cap => /^data\./.test(cap))) {
        deny('conversation_data_excluded', '本轮已按用户要求排除数据库、数据源和业务系统查询。');
    }
    if (!discoveryControl && conversationScope?.readOnly === true && (tool.side_effect || tool.approval_required || tool.risk_level >= 4 || !tool.idempotent)) {
        deny('conversation_readonly_scope', '本轮只读查询不允许写入、非幂等操作或需要审批的工具。');
    }
    if (!discoveryControl && conversationScope?.present === true && (!(tool.capabilities || []).length || !tool.capabilities.every(cap => capabilitiesCoverTool(conversationScope.capabilities || [], [cap])))) {
        deny('conversation_capability_scope', '工具超出本次用户委托的能力范围，请补充具体处理要求后再尝试。');
    }
    const capabilityAllowlist = normalizeAllowlist(run.capability_allowlist || run.capabilityAllowlist || run.capabilities);
    if (!discoveryControl && capabilityAllowlist.length && !tool.capabilities.some(capability => capabilityAllowlist.includes(capability))) {
        deny('task_capability_allowlist', '工具能力不在当前任务能力上下文中。');
    }
    const skillContext = resolveSkillPolicyContext(run);
    // 发现元工具只负责路由与读取契约；它们的业务目标由目录过滤和嵌套执行
    // 再次按原始 Run 约束检查，不能要求 Skill 额外声明平台内部控制能力。
    const skillDenials = discoveryControl ? [] : evaluateSkillConstraints(skillContext, tool, input, inspectOnly);
    const shadow = isShadowMode();
    skillDenials.forEach(item => {
        if (shadow && item.legacy === false) {
            // 影子模式：只记录默认拒绝改造新增的影响面，不改变本次放行结果。
            recordPolicyDecision({ decision: 'denied', reason: item.code, shadow: true });
            return;
        }
        deny(item.code, item.message);
    });
    if (tool.network && run.network_policy?.enabled === false) deny('network_policy_disabled', '任务网络策略已禁用网络访问。');
    if (reasons.length) {
        recordPolicyDecision({ decision: 'denied', reason: reasonCodes[0] });
        return { decision: 'denied', tool, reasons, reasonCodes, inputIssues, skillContext, input, userId: user?.id || null };
    }

    const risk = tool.risk_level;
    const approvalPolicy = String(run.approval_policy || run.approvalPolicy || 'safe_mcp_auto');
    const approvalRequired = tool.approval_required
        || (conversationMetadata.workspaceTurn && require('./local-workspace-connector-tools').requiresWorkspaceGrant(tool.name))
        || (conversationMetadata.verificationPolicy?.version === 1 && !discoveryControl &&
            require('./agent-verification-policy').operationLevel(tool, input) === 'L4')
        || (tool.source === 'mcp' && (approvalPolicy === 'approve_all_mcp' || risk >= 4));
    if (approvalRequired && allowApproval !== true) {
        return {
            decision: 'require_approval',
            tool,
            reasons: ['工具风险或任务审批策略要求人工确认。'],
            reasonCodes: ['approval_required'],
            skillContext,
            input,
            userId: user?.id || null
        };
    }

    if (budget && typeof budget.consumeTool === 'function') {
        try {
            budget.consumeTool(tool);
        } catch (error) {
            recordPolicyDecision({ decision: 'denied', reason: 'budget_exhausted' });
            return { decision: 'denied', tool, reasons: [error.message], reasonCodes: ['budget_exhausted'], skillContext, error, input, userId: user?.id || null };
        }
    }
    recordPolicyDecision({ decision: 'allow' });
    return { decision: 'allow', tool, reasons: [], reasonCodes: [], skillContext, input, userId: user?.id || null };
}

function enforceToolPolicy(options = {}) {
    const result = evaluateToolPolicy(options);
    if (result.decision === 'denied') {
        if (['AGENT_BUDGET_EXCEEDED', 'AGENT_FINALIZATION_REQUIRED'].includes(result.error?.code)) throw result.error;
        throw require('./tool-input-validation').inputErrorForDecision(result)
            || new PolicyError(`工具调用被策略拦截：${result.reasons.join('；')}`, result);
    }
    if (result.decision === 'require_approval' && options.allowApproval !== true) {
        const error = new PolicyError(`工具调用需要人工审批：${result.tool.title || result.tool.name}`, result);
        error.code = 'AGENT_APPROVAL_REQUIRED';
        throw error;
    }
    return result;
}

module.exports = {
    PolicyError,
    enforceToolPolicy,
    evaluateToolPolicy,
    isShadowMode,
    normalizeAllowlist,
    normalizeModelReference,
    normalizeToolInput,
    resolveSkillPolicyContext
};
