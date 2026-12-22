'use strict';

const store = require('../repositories/workspace-turns');
const { digest, recoveryView } = require('./agent-verification-policy');
const { workspaceError } = require('./local-workspace-connector-tools');
const { turnScope, patchWithinScope } = require('./workspace-turn-policy');
const { targetKey } = require('./workspace-project-bindings');
const continuation = /^(?:请)?继续(?:吧|执行|上次任务)?[。！!]?$/;
const changed = () => workspaceError('目标、版本或工作树已变化，请刷新并选择有效的后续操作。', 'WORKSPACE_ACTION_STALE', 409);

function actionFor(row, unresolved) {
    const view = { action: 'none' };
    if (!row?.available || row.scope?.version !== 1 || row.recovery && row.recovery.version !== 1) return view;
    const recovery = recoveryView(row.status, row.recovery);
    if (unresolved || row.recovery?.action === 'review_receipt') return { action: 'review_receipt', label: '核对本机结果' };
    if (row.stop || row.stopped || row.exhausted || ['budget_exceeded','no_progress','receipt_unknown','source_revoked'].includes(row.recovery?.reason)) return view;
    if (row.superseded || row.scope.check && row.scope.restricted) return view;
    if (row.status === 'needs_input') {
        if (recovery) return recovery;
        return { action: 'resume', label: '在原任务继续' };
    }
    const worktreeName = row.scope.worktreeName || row.tree || '';
    const plan = !row.scope.restricted && row.status === 'completed' && row.scope.offerImplementation && row.final_answer;
    const clarify = row.status === 'completed' && row.scope.mode === 'code' && row.scope.confirmPaths && row.scope.clarifyPaths &&
        row.scope.restricted && !row.scope.write && !row.scope.check;
    if (!plan && !clarify && (!['partial','error','failed'].includes(row.status) || !row.scope.check || !worktreeName)) return view;
    const action = clarify ? 'confirm_paths' : plan ? 'implement' : 'continue_tree';
    return { action, worktreeName, sourceRunId: row.id,
        label: clarify ? '确认修改路径' : plan ? '开始实施' : '回到原工作树继续',
        actionRef: digest([row.id, row.user_id, row.session_id, row.target, row.status, row.scope, row.contract, row.final_answer, worktreeName, action]) };
}

async function state(userId, sessionId, binding, activation, id, db) {
    const row = await store.source(userId, sessionId, binding, activation, id, db);
    const unresolved = row && await store.unresolved(userId, sessionId, binding, db);
    return { row, view: actionFor(row, unresolved) };
}

async function replaceWorkspaceMaterials(user, body, request, target, proposed) {
    const runId = body.replaceMaterials;
    const binding = targetKey(target);
    const run = await require('../repositories/agent-runs').getRunForUser(runId, user.id);
    if (!run || run.session_id !== body.sessionId || run.status !== 'needs_input' || run.workspace_project_binding !== binding ||
        String(run.model_id) !== String(request.modelId) || run.metadata.workspaceTarget?.activationId !== target.activationId ||
        run.metadata.workspaceTurn?.mode !== body.mode || run.metadata.recovery?.action !== 'replace_materials' ||
        body.message !== '替换本轮附件并继续原任务。') throw changed();
    await require('./knowledge-run-access').assertRunKnowledgeAccess(runId, user, { fresh: true });
    await require('./chat-task-continuation').assertRemainingTaskBudget(run, user);
    const context = await require('./agent-checkpoints').buildAgentResumeContext(runId);
    let saved;
    const updated = await require('./agent-verification-recovery').resumeExecutionAfterInput(run, user, run.metadata, context, target,
        async trx => {
            saved = await store.record(trx, request, run.id, { kind: 'resume', answer: '已替换本轮资料，将从原检查点继续。' });
            await require('./agent-event-log').recordAgentEvent({ runId, userId: user.id, type: 'control.message_acknowledged',
                payload: { mode: 'applied' }, eventKey: 'materials:' + request.requestKey }, { transactionFn: fn => fn(trx) });
        }, proposed.attachments);
    if (!updated || !saved) throw changed();
    require('./agent-runtime').monitoring.getAgentQueue().enqueueRun(run.id);
    return saved;
}

async function resumeProjectInput(user, body, request, target) {
    if (body.actionRef || !continuation.test(body.message)) return null;
    const binding = targetKey(target);
    const { row, view } = await state(user.id, body.sessionId, binding, target.activationId);
    if (row?.status !== 'needs_input') return null;
    if (view.action !== 'resume' || body.mode !== row.scope.mode || body.newTree || body.attachmentIds?.length ||
        body.worktreeName && body.worktreeName !== (row.scope.worktreeName || row.tree)) throw changed();
    const run = await require('../repositories/agent-runs').getRunForUser(row.id, user.id);
    if (!run || run.status !== row.status || !run.metadata?.verificationPolicy) throw changed();
    await require('./knowledge-run-access').assertRunKnowledgeAccess(row.id, user, { fresh: true });
    await require('./workspace-attachments').assertCurrent(run, user);
    if (row.scope.originId && await require('./workspace-turns').resolveOrigin(user, body.sessionId, target, row.scope.worktreeName) !== row.scope.originId) throw changed();
    let saved;
    await require('./chat-task-continuation').resumeWaitingConversationTask(run, user, {
        recordWorkspaceResume: async trx => {
            saved = await store.record(trx, request, run.id, { kind: 'resume', answer: '已从原任务的安全检查点继续。' });
        }
    });
    if (saved) return saved;
    const replay = await store.previous(request);
    if (!replay) throw changed();
    return replay;
}

async function resolveWorkspaceAction(user, target, request, scope, db) {
    if (!request.sourceRunId && !continuation.test(request.message)) return;
    const { row, view } = await state(user.id, request.sessionId, targetKey(target), target.activationId, request.sourceRunId, db);
    if (request.mode !== 'code' || !view.actionRef || request.attachmentIds?.length ||
        request.actionRef && request.actionRef !== view.actionRef ||
        !request.actionRef && view.action !== 'continue_tree' ||
        view.worktreeName && (request.newTree || request.worktreeName && request.worktreeName !== view.worktreeName) ||
        view.action === 'continue_tree' && !continuation.test(request.message) ||
        view.action === 'implement' && request.message !== '请按上一轮讨论的方案开始实施，保留原要求和限制。') throw changed();
    const clarify = view.action === 'confirm_paths';
    if (clarify) {
        // 只接收用户重新明确给出的路径，不从模型答复或历史材料推断许可。
        const confirmed = turnScope({ mode: 'code', message: request.message });
        const paths = confirmed.allowedPaths;
        if (!confirmed.write || !paths.length || request.message !== '只修改 ' + paths.join('、') ||
            !view.worktreeName && (!request.newTree || request.worktreeName) ||
            !patchWithinScope(row.scope, paths.map(path => ({ path })))) throw changed();
    }
    if (db) return;
    if (!request.actionRef && !request.worktreeName) {
        const rows = await store.receipts(user.id, request.sessionId, targetKey(target), target.activationId);
        if (new Set(rows.map(item => item.tree).filter(Boolean)).size !== 1) throw changed();
    }
    await require('./knowledge-run-access').assertRunKnowledgeAccess(row.id, user, { fresh: true });
    const plan = view.action === 'implement';
    const previous = row.scope;
    const goal = row.contract.goal || row.goal;
    const requested = turnScope({ mode: 'code', message: goal });
    const worktreeName = view.worktreeName || request.worktreeName;
    if (clarify) {
        if (!requested.confirmPaths) throw changed();
        Object.assign(scope, { sourceRunId: row.id, worktreeName: worktreeName || '', deniedPaths: previous.deniedPaths || [],
            testsOnly: previous.testsOnly || scope.testsOnly, testSubject: previous.testSubject || '', install: false });
        Object.assign(request, { worktreeName });
        return { goal: goal + '\n已确认的限制为' + request.message, constraints: row.contract.constraints || [],
            previousChecks: [], hasPatch: false };
    }
    if (previous.restricted || (plan && requested.restricted)) throw changed();
    Object.assign(scope, { sourceRunId: row.id, worktreeName: worktreeName || '', check: true,
        write: plan ? !requested.testOnly : previous.write, install: plan ? requested.install : previous.install,
        allowedPaths: previous.allowedPaths || requested.allowedPaths, deniedPaths: previous.deniedPaths || requested.deniedPaths,
        testSubject: previous.testSubject || requested.testSubject || '', testsOnly: previous.testsOnly || requested.testsOnly, offerImplementation: false });
    if (!plan && row.changes?.sourceVersion) scope.sourceVersion = row.changes.sourceVersion;
    Object.assign(request, { sourceRunId: row.id, actionRef: view.actionRef, worktreeName });
    return { goal, constraints: row.contract.constraints || [], plan: plan ? row.final_answer : '',
        previousChecks: previous.previousChecks || [], hasPatch: !!row.changes && !plan };
}

module.exports = { state, resolveWorkspaceAction, replaceWorkspaceMaterials, resumeProjectInput, actionFor, continuation };
