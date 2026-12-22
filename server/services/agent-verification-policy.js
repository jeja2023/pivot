'use strict';

const { createHash } = require('node:crypto');
const { canonicalJson } = require('./canonical-json');

const TRANSIENT = new Set(['verifier_timeout', 'verifier_invalid_response', 'verifier_unavailable']);
const messages = {
    workspace_materials: '项目附件已失效或超出模型限制，请重新选择本轮全部附件后继续。',
    workspace_review_unavailable: '独立审查未完成，变更和测试已保留。请重试审查。',
    verifier_timeout: '核验超时，已有结果已保留。',
    verifier_invalid_response: '核验服务未返回有效结论，已有结果已保留。',
    verifier_unavailable: '核验服务暂不可用，已有结果已保留。',
    verification_interrupted: '核验中断，已有结果已保留。',
    verification_context_limit: '完整证据超过模型容量，尚未核验。请调整范围或选用容量更大的授权模型。',
    verification_evidence_incomplete: '核验证据不完整，请先检查原始记录。',
    requirement_changed: '已收到新要求，旧核验结果未提交。请继续处理最新要求。',
    candidate_changed: '原文件、任务要求或证据已变化，请核对当前版本。',
    authorization_required: '核验授权已失效，请重新确认权限。',
    source_revoked: '资料已变化或不可访问，请重新确认来源。',
    receipt_unknown: '外部操作回执待核对，请在任务详情核对操作记录和真实结果，切勿重复发送。',
    external_review: '仍有外部动作，请先在任务事务详情核对结果。',
    budget_exceeded: '剩余额度不足，已有结果已保留。',
    operation_missing: '尚未取得本次委托需要的执行回执，请核对工具执行情况。',
    application_job_incomplete: '文档作业未完整处理，请在原应用核对处理结果。',
    capability_unavailable: '所需工具暂不可用，已保留部分结果。',
    no_progress: '相同调用连续失败且没有新证据，已暂停重复处理。请核对工具和输入。',
    execution_paused: '任务已暂停，已有进度已保留。',
    unsupported_policy: '当前版本无法核验此任务，请使用兼容的工作线程。'
};

function digest(value) {
    return createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(value)))).digest('hex');
}

// 等级只收窄执行边界。即使前一操作已授权，高影响动作仍须逐次审批。
function operationLevel(tool = {}, input = {}, fallback = 'L2') {
    if (tool.name === 'agent.http' && !['GET','HEAD','OPTIONS'].includes(String(input.method || 'GET').toUpperCase())) return 'L4';
    if ((tool.name === 'workflow.notify' && (input.bindingId || input.binding_id)) || /\.git_(push|merge|pr)$/.test(tool.name)) return 'L4';
    if (Number(tool.risk_level || tool.riskLevel) >= 4) return 'L4';
    if (tool.source === 'builtin' && ['artifact.render','diagram.render_svg','presentation.export','presentation.create'].includes(tool.name)) return 'L3';
    if (tool.source === 'builtin' && tool.name === 'agent.http' && Number(tool.risk_level || tool.riskLevel || 0) < 4) return fallback;
    if (tool.source !== 'builtin' && (tool.side_effect || tool.sideEffect)) return 'L4';
    return fallback;
}

const SCENES = new Set(['agent','chat','workspace_read_only','workspace','application','automation']);

function executionScene(metadata, scheduleId) {
    if (metadata.workspaceTarget) return metadata.workspaceReadOnly ? 'workspace_read_only' : 'workspace';
    if (scheduleId || metadata.goalKind || metadata.goalId || metadata.source === 'goal' || metadata.source === 'schedule') return 'automation';
    if (metadata.chatBridge?.application) return 'application';
    return metadata.chatBridge ? 'chat' : 'agent';
}

function verificationPolicy(metadata, scene = metadata.verificationPolicy?.scene || executionScene(metadata), active = metadata.verificationPolicy?.routing === 'active') {
    const { acceptance = {}, revision, deliverables = [], constraints = [] } = metadata.taskContract;
    if (metadata.workspaceTurn?.version === 1) {
        delete acceptance.requireSemanticVerification;
        return { version: 1, revision, semantic: false, scene, recommendedLevel: 'L2' };
    }
    const app = metadata.chatBridge?.application;
    const apps = require('./chat-application-intent').APPLICATIONS;
    const domain = scene === 'application' && Object.hasOwn(apps, app) && apps[app];
    if (active && !domain?.fileJob && !metadata.workspaceTarget) {
        const formats = new Set(acceptance.requiredFormats || []);
        const requested = domain?.format ? [domain.format]
            : require('./task-display-title').requestedDeliveryFormats(metadata.taskContract.goal, { fileAliases: true });
        if (app === 'presentations') formats.add('pptx');
        requested.forEach(format => formats.add(format));
        if (formats.size > 20) throw Object.assign(new Error('交付格式超过可核验上限，请分批提交。'), { status: 400 });
        if (formats.size) acceptance.requiredFormats = [...formats];
    }
    const files = Boolean(acceptance.artifactRequired || acceptance.requiredArtifacts?.length || acceptance.requiredFormats?.length);
    const semantic = Boolean((active && (scene === 'application' || scene === 'chat' || scene === 'workspace_read_only')) || acceptance.requireSemanticVerification || acceptance.requireCompleteSource ||
        metadata.skillInstructions || files || deliverables.length || constraints.length ||
        !(acceptance.requireJson || Object.keys(acceptance.outputSchema || {}).length || acceptance.requiredPhrases?.length ||
            acceptance.forbiddenPhrases?.length || acceptance.minLength || acceptance.requireEvidence));
    if (files) acceptance.artifactRequired = true;
    if (semantic) acceptance.requireSemanticVerification = true;
    return { version: 1, revision, semantic, scene,
        ...(active ? { routing: 'active', path: files || domain?.fileJob ? 'delivery' : 'collaboration' } : {}),
        recommendedLevel: files || domain?.fileJob ? 'L3' : 'L2' };
}

function executionGuidance(metadata) {
    const policy = metadata.verificationPolicy;
    if (policy?.routing !== 'active') return '';
    const formats = (metadata.taskContract.acceptance.requiredFormats || []).filter(value => /^[a-z0-9]{1,12}$/i.test(value));
    const instruction = policy.path === 'delivery'
        ? '逐项核对交付清单与真实文件版本，缺项只补缺项。' + (formats.length ? '所需文件格式为 ' + formats.join('、') + '。' : '')
        : '按当前委托范围逐步取得证据，仅调用解决本次任务需要的工具。';
    return instruction + (metadata.workspaceReadOnly ? '仅可读取已授权项目。' : '') +
        '需要专业应用时必须核对该应用的执行回执。等待审批、暂存或排队的外部操作不得当作已发送或已提交。';
}

function selected(userId, selection) {
    const scope = String(selection || '').trim();
    return scope === '*' || (/^[1-9]\d*(?:\s*,\s*[1-9]\d*)*$/.test(scope) && scope.split(/\s*,\s*/).includes(String(userId)));
}

function includesScene(scene, scenes) {
    const scope = String(scenes ?? 'agent,chat,workspace_read_only').split(',').map(value => value.trim());
    return scope.every(item => SCENES.has(item)) && scope.includes(scene);
}

function admitVerificationPolicy(metadata, mode, user, selection = process.env.AGENT_VERIFICATION_RECOVERY_USERS,
    { scheduleId, scenes = process.env.AGENT_VERIFICATION_RECOVERY_SCENES, routing = process.env.AGENT_EXECUTION_ROUTING_MODE } = {}) {
    if (mode === 'dag') return;
    if (metadata.workspaceTurn?.version === 1) {
        metadata.verificationPolicy = verificationPolicy(metadata);
        return;
    }
    const scene = executionScene(metadata, scheduleId);
    if (!selected(user.id, selection) || !includesScene(scene, scenes)) return;
    metadata.verificationPolicy = verificationPolicy(metadata, scene, routing === 'active');
}

function observeChatDecision(decision, userId, selection = process.env.AGENT_VERIFICATION_RECOVERY_USERS) {
    if (!decision || !selected(userId, selection)) return decision;
    const routing = decision.routing || {};
    const single = routing.tools === 'read_only' || routing.knowledge === 'required';
    const delivery = decision.acceptance?.artifactRequired || decision.acceptance?.requiredFormats?.length || decision.application ||
        (decision.action === 'agent_run' && require('./task-display-title').requestedDeliveryFormats(decision.objective, { fileAliases: true }).length);
    const level = decision.action === 'direct_answer' ? (single ? 'L1' : 'L0')
        : ['agent_run', 'continue_run'].includes(decision.action) ? (delivery ? 'L3' : 'L2') : '';
    return level ? { ...decision, recommendedLevel: level } : decision;
}

// 只消费已通过会话策略的决策。观察模式、手动指定来源、授权纠正和控制消息不改变原入口。
function routeChatExecution(decision, options, env = process.env) {
    const id = options.userId ?? options.user?.id;
    const users = env.AGENT_VERIFICATION_RECOVERY_USERS || '';
    if (!selected(id, users) || !includesScene(decision?.application ? 'application' : 'chat', env.AGENT_VERIFICATION_RECOVERY_SCENES)) return decision;
    const observed = observeChatDecision(decision, id, users);
    if (!observed?.recommendedLevel || env.AGENT_EXECUTION_ROUTING_MODE !== 'active' ||
        !options.agentExecutionAllowed || !options.autoExecutionEnabled || options.observeOnly || decision.shadow || decision.failureCode ||
        options.regenerate || options.ephemeralVoice || options.chatMode === 'agent' || decision.correction ||
        options.routeOverrides?.tools?.length || decision.routing?.source !== 'semantic_intent') return observed;
    const route = decision.routing;
    if (decision.action === 'direct_answer') {
        if (observed.recommendedLevel === 'L0' && route.knowledge === 'none' && route.tools === 'none') {
            return { ...observed, executionPath: 'direct' };
        }
        if (observed.recommendedLevel === 'L1' && (route.knowledge === 'required' || route.allowAutomaticRead)) {
            return { ...observed, executionPath: 'single_read' };
        }
        return observed;
    }
    if (route.tools !== 'task') return observed;
    return { ...observed, executionPath: observed.recommendedLevel === 'L3' ? 'delivery' : 'collaboration' };
}

// 只认本次运行的持久回执。历史摘要、契约读取和模型声称的操作不能满足业务动作要求。
function checkExecutionEvidence(report, metadata, observations, runId) {
    if (report.semanticVerification?.reason && report.semanticVerification.passed !== true) return;
    const missing = [];
    const app = metadata.chatBridge?.application;
    const apps = require('./chat-application-intent').APPLICATIONS;
    const expected = Object.hasOwn(apps, app) ? apps[app].tool : '';
    const required = metadata.chatBridge?.selectedExecutionTools || metadata.chatBridge?.selectedTools || [];
    const receipts = new Set();
    for (const item of observations) {
        if (!/^(?:step|checkpoint):.+/.test(item.evidenceId) || item.sourceRunId !== runId || item.error || item.knowledgeScopeSuperseded ||
            !['completed','success'].includes(item.status) || item.output == null) continue;
        const value = item.output.structuredContent || item.output;
        if (item.output.executed === false || item.output.isError || item.output.error || value.error || value.executed === false ||
            value.ok === false || value.staged || value.outcomeUncertain || value.exitCode != null && value.exitCode !== 0) continue;
        if (item.tool && !item.tool.startsWith('tools.')) receipts.add(item.tool);
    }
    if (expected && !receipts.has(expected)) missing.push('缺少对应专业应用的执行回执');
    if (metadata.workspaceReadOnly && ![...receipts].some(name => name.startsWith('mcp.0.workspace.'))) missing.push('尚未取得本项目的只读回执');
    if (Array.isArray(required) && required.length && !required.some(name => receipts.has(name))) missing.push('没有所选工具的成功执行记录');
    if (!missing.length) return;
    report.rules.push({ key: 'operation_receipt', hard: true, passed: false, actual: missing.join('；') });
    report.hardFailures.push('operation_receipt');
    report.outcomeStatus = 'needs_input';
    report.semanticVerification = { ...report.semanticVerification, passed: false, reason: 'operation_missing', missing };
}

function recoveryDecision(report, candidate, effects = []) {
    const reason = report.semanticVerification?.reason || report.hardFailures?.[0] || '';
    const held = effects.some(effect => !['cancelled', 'compensated'].includes(effect.status)
        && !require('./agent-task-transactions').isConfirmedWorkspacePreview(effect));
    const result = (action, waiting, code = reason) => ({ action, waiting, reason: code, message: messages[code] || '' });
    if (reason === 'receipt_unknown' || effects.some(effect => effect.errorInfo?.outcomeUncertain || ['executing', 'failed'].includes(effect.status))) return result('review_receipt', 'receipt', 'receipt_unknown');
    if (reason === 'workspace_materials' && !held) return result('replace_materials', 'authorization');
    if (reason === 'execution_paused' && !held) return result('resume', 'paused');
    if (reason === 'requirement_changed' && !held) return result('resume', 'environment');
    if (report.outcomeStatus === 'verified') return result('none', '');
    if (held && !report.repair?.allowed) return result('review_receipt', 'receipt', 'external_review');
    if (candidate && TRANSIENT.has(report.workspaceReviewReason)) return result('reverify', 'service', 'workspace_review_unavailable');
    if (report.workspaceReviewReason === 'candidate_changed') return result('none', 'environment', 'candidate_changed');
    if (reason === 'source_revoked' || reason === 'authorization_required') return result('reauthorize', 'authorization');
    if (reason === 'capability_unavailable') return result('none', 'content');
    if (reason === 'budget_exceeded' || report.outcomeStatus === 'partial') return result('none', 'budget', 'budget_exceeded');
    if (report.repair?.allowed) return result('repair', '');
    if (candidate && reason === 'verification_context_limit' && report.semanticVerification?.requiredInputTokens) {
        return result('select_verifier', 'environment');
    }
    if (reason === 'user_input_required') return result('supplement', 'business');
    if (candidate && (TRANSIENT.has(reason) || reason === 'verification_interrupted')) return result('reverify', 'service');
    return result('none', messages[reason] ? 'environment' : 'content');
}

function recoveryView(status, recovery, transactionStatus) {
    if (!recovery) return null;
    if (recovery.version !== 1) return { action: 'none', label: '核验版本不兼容', message: messages.unsupported_policy };
    const waiting = status === 'needs_input' || (status === 'cancelled' && recovery.waiting === 'receipt') || (status === 'awaiting_commit' && recovery.waiting === 'receipt');
    const action = waiting ? recovery.action : 'none';
    const active = ['queued', 'running', 'verifying'].includes(status) && ['queued', 'checking'].includes(recovery.phase);
    const label = active ? '正在核验已有结果' : !waiting ? '' : ({
        business: '等待补充信息', authorization: '等待授权', service: '待重新核验', receipt: '待核对回执',
        budget: '预算已用完', content: '交付有缺口', environment: '核验受阻', paused: '已暂停'
    })[recovery.waiting] || '待处理';
    const verification = active ? 'verifying' : recovery.phase === 'resolved' ? 'verified'
        : ['service', 'authorization', 'environment', 'paused'].includes(recovery.waiting) ? 'unavailable'
            : recovery.phase === 'repair' ? 'repairing' : 'unverified';
    const delivery = status === 'awaiting_commit' ? 'awaiting_commit' : transactionStatus || null;
    return { action, label, reason: recovery.reason, message: recovery.message || messages[recovery.reason] || '',
        verification, delivery, waiting: waiting ? recovery.waiting : null, attempts: recovery.attempts || 0,
        ...(action === 'review_receipt' && recovery.checkpointId ? { checkpointId: recovery.checkpointId, tool: recovery.tool } : {}),
        ...(action === 'select_verifier' ? { requiredInputTokens: recovery.requiredInputTokens } : {}),
        ...(['select_verifier', 'reverify', 'reauthorize'].includes(action) ? { token: recovery.token } : {}) };
}

module.exports = { executionGuidance, checkExecutionEvidence, routeChatExecution, operationLevel, observeChatDecision, admitVerificationPolicy, verificationPolicy, recoveryDecision, recoveryView, digest, TRANSIENT, messages };
