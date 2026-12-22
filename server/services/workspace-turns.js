'use strict';

const store = require('../repositories/workspace-turns');
const projects = require('./workspace-project-bindings');
const { workspaceError } = require('./local-workspace-connector-tools');
const { validateTurn: validateProjectTurn, turnScope, allowedTools, narrowScope } = require('./workspace-turn-policy');
const { digest } = require('./agent-verification-policy');
const { buildChatAgentMetadata } = require('./chat-agent-bridge');
const { redactDiagnostic } = require('./diagnostic-redaction');
const actions = require('./workspace-actions');
const materials = require('./workspace-attachments');

const conflict = message => workspaceError(message, 'WORKSPACE_TURN_CONFLICT', 409);
const progress = /^(?:当前|现在|目前|查看|请问|看一下|查一下|告诉我|的|任务|项目|这次|开发|修复|测试|\s)*(?:进度|状态|做到哪|完成了?吗|还要多久|执行到哪|怎么样了|有进展|测试结果|进行到哪)(?:如何|怎么样|了|到哪|一步|里|吗|什么程度|\s|[？?。！!])*$/;
const readiness = /(?:能否|能|可以|是否|可否|现在|允许).{0,12}(?:合并|交付|发布)(?:了|吗|[?？]|$)|(?:合并|交付)(?:条件|准备情况|了吗)/;
const statusLabels = { approval_required: '等待你确认本机操作', verifying: '正在核对检查和审查记录', queued: '已排队' };

async function resolveOrigin(user, sessionId, target, tree, executor) {
    const row = await store.creationReceipt(user.id, sessionId, projects.targetKey(target), target, tree, executor);
    if (!row || row.metadata.workspaceTarget?.activationId !== target.activationId ||
        row.owner !== projects.ownerKey(user, target.deviceId, row, row.metadata)) {
        throw conflict('未能确认这棵工作树的创建回执。请返回原任务，或明确选择新建工作树。');
    }
    return row.id;
}

function summarizeReceipts(rows) {
    return rows.map(item => {
        const tool = String(item.tool_name).replace(/^workspace\./, '');
        const action = ({ inspect: '核对规范', search: '搜索', read: '读取', git_status: '分支状态', git_diff: '查看差异',
            patch: '修改', test: '测试', install: '依赖预检', git_worktree: '创建工作树', symbols: '查找符号',
            definition: '查找定义', references: '查找引用', analyze: '分析关联', git_conflicts: '查看冲突' })[tool] || tool;
        const label = item.partial_diff ? '差异过大，仅分批预览' : item.state === 'failed' && item.failure_code
            ? '失败，' + require('./tool-chain-status').failureStage({ code: item.failure_code }).message
            : { completed: '已返回', failed: '失败', pending: '等待设备', claimed: '本机执行中' }[item.state] || '待核对';
        const changed = item.changed || item.changes;
        const files = Array.isArray(changed) ? changed.slice(0, 10).map(file => file?.path).filter(Boolean) : [];
        return redactDiagnostic([action, item.tree, item.path !== '.' ? item.path : '', files.join('、'), item.command, Array.isArray(item.args) && item.args.join(' '), item.postgres && '独立数据库', label,
            Number.isInteger(item.exit_code) ? '退出码 ' + item.exit_code : '', item.hint, String(item.digest || '').slice(0, 12)].filter(Boolean).join(' · ')).slice(0, 420);
    });
}

async function handleActive(user, request, body, binding, target, scope, model) {
    return store.transaction(async trx => {
        if (await store.session(user.id, body.sessionId, trx) !== binding) throw projects.changed();
        const previous = await store.previous(request, trx);
        if (previous) return previous;
        const active = await store.active(trx, request);
        if (!active) return null;
        const current = active.metadata.workspaceTurn;
        if (current.version !== 1) throw conflict('当前运行版本不支持补充要求，请查看原任务。');
        if (active.metadata.workspaceTarget?.activationId !== target.activationId) throw projects.changed();
        if (body.sourceRunId || actions.continuation.test(body.message) || body.replaceMaterials) throw conflict('请等待本轮结束后再开始后续轮次。');
        if (!scope.attachments && (progress.test(body.message) || readiness.test(body.message))) {
            const rows = await store.receipts(user.id, body.sessionId, binding, target.activationId, active.id, trx);
            const answer = [statusLabels[active.status] || '正在处理项目要求', ...summarizeReceipts(rows).slice(0, 6)].join('\n');
            return store.record(trx, request, active.id, { kind: 'progress', answer });
        }
        if (body.newTree || scope.install && !current.install || current.mode !== body.mode || scope.write && !current.write || scope.check && !current.check ||
            current.allowedPaths?.length && scope.allowedPaths.some(path => !current.allowedPaths.includes(path)) ||
            current.worktreeName && body.worktreeName && current.worktreeName !== body.worktreeName) {
            throw conflict('进行中的工作无法扩大权限或切换工作树，请先停止或等待本轮结束。');
        }
        if (body.message.length > 4000) throw conflict('补充要求最多 4000 个字符，请分次发送。');
        const control = await require('./agent-control').sendAgentControlMessage({ user, toRunId: active.id,
            payload: { source: 'workspace', instruction: body.message }, idempotencyKey: request.requestKey }, trx);
        if (!control?.message_id) throw conflict('未能保存补充要求，请重新发送。');
        if (scope.attachments) {
            if (String(active.chosen_model_id || active.model_id) !== String(request.modelId) || String(active.model_id) !== String(request.modelId)) {
                throw conflict('追加附件需选择本轮原模型，输入已保留。');
            }
            const pending = active.metadata.workspaceMaterials || {};
            const before = [...(current.attachments || []), ...Object.values(pending).flat()];
            const combined = [...before, ...scope.attachments];
            if (combined.length > 5 || new Set(combined.map(item => item.id)).size !== combined.length) throw conflict('本轮累计最多 5 份资料，请移除重复或多余附件。');
            await materials.load(user.id, body.sessionId, combined.map(item => item.id), model, combined);
            await store.queueMaterials(trx, user.id, active.id, { ...pending, [control.message_id]: scope.attachments });
        }
        await require('./agent-event-log').recordAgentEvent({ runId: active.id, userId: user.id, type: 'control.message_sent',
            payload: { messageType: 'steer', messageId: control.message_id, publicInstruction: require('./chat-task-presentation').safeTaskText(body.message, 500) }, eventKey: 'control:' + control.message_id },
        { transactionFn: fn => fn(trx) });
        const replan = active.status === 'approval_required';
        if (replan) await store.dismissPending(trx, active.id, user.id);
        return store.record(trx, request, active.id, { kind: 'steer', replan, answer: narrowScope(current, body.message).restricted
            ? '已收到限制，下一步只读。已执行的操作仍以本机回执为准。' : active.status === 'verifying' ? '补充已保存，正在核对当前版本。' : '已收到补充要求，将在下一步核对。' });
    });
}

async function readinessResult(user, body, target, trx) {
    const proof = body.readinessProof;
    if (!proof) return '未能确认本机分支、同版测试、独立审查或讨论，请到「差异与交付」核对。';
    const { nonce, signature, runId, summary } = proof;
    if (typeof summary !== 'string' || !summary.startsWith('本机核对时间 ') || summary.length > 1400 ||
        typeof runId !== 'string' || !/^[\w-]{1,128}$/.test(runId) || typeof nonce !== 'string' || typeof signature !== 'string') {
        throw conflict('请刷新本机交付状态。');
    }
    const { deviceId, projectId, activationId } = target;
    const payload = JSON.stringify(['workspace-readiness-v1', nonce, deviceId, projectId, activationId, body.sessionId, body.worktreeName, runId, summary]);
    await require('./agent-local-devices').assertDeviceSignature(user, { deviceId, purpose: 'connector', nonce, signature, payload });
    const row = await store.source(user.id, body.sessionId, projects.targetKey(target), activationId, runId, trx);
    if (!row?.available || (row.scope.worktreeName || row.tree) !== body.worktreeName) throw projects.changed();
    return require('./chat-task-presentation').safeTaskText(summary, 1400);
}

async function submitWorkspaceTurn(user, input, { createAgentRun, resolveModel = require('./models').resolveAccessibleAnswerModelAsync } = {}) {
    const body = validateProjectTurn(input);
    const { sessionId, message, requestId, activationId } = body;
    const binding = await store.session(user.id, sessionId);
    const { readinessProof: _proof, ...intent } = body;
    const request = { sessionId, userId: user.id, content: message, requestKey: 'workspace:' + requestId, inputHash: digest(intent) };
    const index = binding.lastIndexOf(':');
    const target = await projects.requireTarget(user, { deviceId: binding.slice(0, index), projectId: binding.slice(index + 1), activationId, turnVersion: 1 });
    const previous = !body.attachmentIds?.length && await store.previous(request);
    if (previous) return previous;
    if (readiness.test(message) && !body.attachmentIds?.length && !body.actionRef) {
        const originId = body.worktreeName && await resolveOrigin(user, sessionId, target, body.worktreeName);
        return store.transaction(async trx => {
            if (await store.session(user.id, sessionId, trx) !== binding) throw projects.changed();
            const seen = await store.previous(request, trx);
            if (seen) return seen;
            request.modelId = null;
            // 先在会话锁内处理重发，避免并发窗口重复消费桌面签名。回执只关联被选工作的原始创建链。
            const prior = await store.source(user.id, sessionId, binding, activationId, '', trx, originId);
            if (!prior?.available) throw conflict('尚无可核对的项目回执，请先选择已开发的工作树。');
            if (body.readinessProof && body.readinessProof.runId !== prior.id) throw conflict('工作树已有更新的开发轮次，请刷新后重新核对。');
            const local = await readinessResult(user, body, target, trx);
            const tests = originId ? await store.receipts(user.id, sessionId, binding, activationId, prior.id, trx, 'workspace.test') : [];
            const answer = ['尚不能确认可以合并。未执行提交、推送或合并。',
                tests.length ? '最近的测试回执（' + new Date(tests[0].updated_at).toISOString() + '）' : '测试回执未知。',
                ...summarizeReceipts(tests.slice(0, 3)), local, '远程 CI 未查询，状态未知。'].join('\n');
            return store.record(trx, request, prior.id, { kind: 'readiness', answer });
        });
    }
    const model = await resolveModel(body.modelId || '', user);
    if (!model?.id) throw workspaceError('请选择当前账号可用的模型。', 'WORKSPACE_MODEL_REQUIRED');
    request.modelId = model.id;
    const scope = turnScope(body);
    if (message === '请按上一轮讨论的方案开始实施，保留原要求和限制。' && !body.actionRef) {
        throw conflict('请重新打开已确认的计划，核对目标工作树后开始实施。');
    }
    if (body.attachmentIds?.length) {
        scope.modelId = model.id;
        scope.attachments = (await materials.load(user.id, sessionId, body.attachmentIds, model)).refs;
        request.inputHash = digest([intent, scope.attachments]);
        request.content += '\n\n附带 ' + scope.attachments.length + ' 份项目资料';
    }
    if (body.replaceMaterials) return actions.replaceWorkspaceMaterials(user, body, request, target, scope);
    const handled = await handleActive(user, request, body, binding, target, scope, model);
    if (handled) {
        if (handled.replan && !handled.replay) require('./agent-runtime').monitoring.getAgentQueue().enqueueRun(handled.runId);
        return handled;
    }
    const resumed = await actions.resumeProjectInput(user, body, request, target);
    if (resumed) return resumed;
    const linked = await actions.resolveWorkspaceAction(user, target, body, scope);
    if (body.newTree && !scope.write && !scope.confirmPaths) throw conflict('新建隔离工作树只适用于编程模式，请先切换到编程。');
    if (scope.check && !scope.write && !body.worktreeName) throw conflict('请先选择要复测的工作树。');
    if (body.worktreeName) scope.originId = await resolveOrigin(user, sessionId, target, body.worktreeName);
    const history = (await store.recent(request, binding)).reverse();
    const receipts = await store.receipts(user.id, sessionId, binding, activationId);
    if (scope.check && !scope.originId && !body.newTree && receipts.some(row => row.tree)) {
        throw conflict('已有工作树记录，请选择继续使用的工作树或新建工作树。');
    }
    const evidence = summarizeReceipts(receipts.filter(row => !body.worktreeName || row.tree === body.worktreeName));
    if (scope.check && scope.originId) {
        Object.assign(scope, await store.priorDevelopment(user.id, sessionId, binding, target, body.worktreeName, scope.originId));
        if (scope.previousChecks.length) evidence.push('原检查命令须原样复测 ' + JSON.stringify(scope.previousChecks));
    }
    if (linked) {
        const commands = [...scope.previousChecks || [], ...linked.previousChecks];
        scope.previousChecks = [...new Map(commands.map(cmd => [digest(cmd), cmd])).values()];
        if (linked.plan) evidence.push('已确认的原计划，仅按原始授权实施。\n' + linked.plan);
        if (linked.hasPatch) {
            scope.confirmedSource = true;
            evidence.push('原轮已完成写入，先检查当前差异并补测，无需为了收尾制造额外补丁。');
        }
    }
    const toolAllowlist = allowedTools(scope);
    const metadata = buildChatAgentMetadata({ sessionId, visibleContent: message, currentContent: message,
        history, source: 'workspace_turn', mcpEnabled: true, mcpToolAllowlist: toolAllowlist });
    if (evidence.length) metadata.chatHistory.push({ role: 'assistant', content: '历史本机回执，仅作线索，当前版本须重新核对。\n' + evidence.join('\n') });
    const outcome = { kind: 'run', ...(linked ? { sourceRunId: body.sourceRunId } : {}), mode: body.mode, offerImplementation: scope.offerImplementation, readOnly: !scope.check };
    let saved;
    const run = await createAgentRun({
        ...(linked ? { taskContract: { goal: linked.goal, constraints: linked.constraints } } : {}),
        user, sessionId, goal: linked ? linked.goal : message.length < 4 ? '项目对话：' + message : message, modelId: model.id, chatAgent: true, toolPolicy: 'all', toolAllowlist,
        approvalPolicy: 'safe_mcp_auto', maxSteps: scope.check ? 48 : 20, retryLimit: 0, contextConfig: { mode: 'recent' },
        metadata: { ...metadata, workspaceTarget: target, autoPersonalSkill: false },
        dedupeKey: 'workspace:' + digest([user.id, sessionId, requestId]), requestDigest: request.inputHash,
        workspaceAdmission: { scope, async lock(trx) {
            if (await store.session(user.id, sessionId, trx) !== binding) throw projects.changed();
            if (linked) await actions.resolveWorkspaceAction(user, target, body, scope, trx);
        }, async commit(trx, runId) {
            if (await store.active(trx, request, runId)) throw conflict('另一条项目消息已开始处理，请刷新后补充要求。');
            if (scope.check && await store.unresolved(user.id, sessionId, binding, trx)) {
                throw conflict('上次本机操作的回执尚未确认，请先到原任务核对结果。');
            }
            if (scope.originId && await resolveOrigin(user, sessionId, target, scope.worktreeName, trx) !== scope.originId) throw projects.changed();
            saved = await store.record(trx, request, runId, outcome);
            return saved.messageId;
        } }
    });
    if (run?.deduplicated) return store.previous(request);
    if (!saved || run?.id !== saved.runId) throw conflict('正在核对消息和运行记录，请刷新对话后重试。');
    return saved;
}

module.exports = { submitWorkspaceTurn, resolveOrigin, summarizeReceipts };
