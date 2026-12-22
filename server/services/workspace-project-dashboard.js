'use strict';

const { query } = require('../db/client');
const { activeTarget, targetKey, ownerKey, changed } = require('./workspace-project-bindings');
const { batchInspectRunKnowledgeAccess } = require('./knowledge-run-access');
const { workspaceError } = require('./local-workspace-connector-tools');
const { redactDiagnostic } = require('./diagnostic-redaction');

const text = value => redactDiagnostic(String(value || '').slice(0, 1200)).slice(0, 1000);
const arrayOf = value => Array.isArray(value) ? value : [];
function parseJson(value) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(value) || {}; } catch (_) { return {}; }
}

function presentRun(row, target) {
    const report = parseJson(row.verification_report);
    const trees = arrayOf(report.workspaceChecks).filter(tree => tree && (!target ||
        tree.device === target.deviceId && tree.projectId === target.projectId)).slice(0, 64);
    const tests = trees.flatMap(tree => arrayOf(tree.checks).filter(Boolean).map(check => ({
        worktreeName: tree.worktreeName, command: text(check.request?.command), args: arrayOf(check.request?.args).slice(0, 12).map(text),
        postgres: check.request?.postgres === true, passed: check.passed === true, exitCode: Number.isInteger(check.exitCode) ? check.exitCode : null,
        durationMs: Number.isFinite(check.durationMs) ? check.durationMs : null, failures: Number(check.failures || 0),
        diagnostic: text(check.diagnostic?.hint), sourceDigest: check.sourceDigest || '', image: text(check.image),
        activationId: check.activationId || ''
    }))).slice(0, 128);
    const reviews = trees.filter(tree => tree.review).map(({ worktreeName, review }) => ({
        worktreeName, passed: review.passed === true, summary: text(review.summary), verifier: review.verifier,
        sourceDigest: review.sourceDigest, diffDigest: review.diffDigest, gaps: arrayOf(review.gaps).slice(0, 12).map(text),
        findings: arrayOf(review.findings).slice(0, 12).map(item => ({ path: item.path, line: item.line, detail: text(item.detail) }))
    }));
    return {
        ...(row.workspace_turn ? { mode: row.workspace_turn.mode, readOnly: !row.workspace_turn.check,
            selectedTree: row.workspace_turn.worktreeName, canImplement: row.workspace_turn.offerImplementation === true,
            sameActivation: row.activation_id === target?.activationId } : {}),
        id: String(row.id), title: text(row.title) || '未命名任务', status: String(row.status || ''),
        sessionId: String(row.session_id || ''), sessionTitle: text(row.session_title),
        createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at,
        tokenBudget: Number(row.token_budget || row.max_token_budget || 0),
        tokensUsed: Math.max(Number(row.tokens_consumed || 0), Number(row.total_tokens || 0)), reserved: Number(row.tokens_reserved || 0),
        maxSteps: Number(row.max_steps || 0), lastStep: Number(row.last_step || 0), error: text(row.error_message),
        ...(row.recovery ? { recovery: require('./agent-verification-policy').recoveryView(row.status, row.recovery) } : {}),
        verificationStatus: String(row.verification_status || report.outcomeStatus || ''),
        worktrees: trees.map(tree => ({
            name: tree.worktreeName, undoEpoch: tree.diff?.undoEpoch || '', passed: tree.passed === true, gaps: arrayOf(tree.gaps).slice(0, 12).map(text),
            head: tree.diff?.head, branch: tree.diff?.branch, primaryHead: tree.diff?.primaryHead,
            primaryBranch: tree.diff?.primaryBranch, sourceDigest: tree.diff?.sourceDigest, diffDigest: tree.diff?.digest
        })), tests, reviews
    };
}

async function getWorkspaceProjectDashboard(user, projectId, { limit = '20', page = '1', sessionId = '', runId = '' } = {}) {
    if (![limit, page].every(value => ['number', 'string'].includes(typeof value) && /^[1-9]\d{0,4}$/.test(value))
        || +limit > 50 || +page > 10000 || ![sessionId, runId].every(id => typeof id === 'string' && /^[\w-]{0,128}$/.test(id))) {
        throw workspaceError('请核对项目、任务和分页参数。', 'WORKSPACE_QUERY_INVALID');
    }
    const target = await activeTarget(user, projectId);
    const binding = targetKey(target);
    // 对话按用户消息顺序选择签名核对的轮次，避免旧任务更新标题、审计等时间戳后排到新版本之前。
    // 项目总览没有会话筛选，仍按最近活动时间分页。
    const rows = await query(`
        SELECT r.id, r.title, r.status, r.metadata->'recovery' AS recovery, r.metadata->'workspaceTurn' AS workspace_turn,
               r.metadata->'workspaceTarget'->>'activationId' AS activation_id, r.session_id, r.created_at, r.updated_at, r.completed_at,
               l.token_budget, l.tokens_consumed, l.tokens_reserved, r.max_token_budget, r.total_tokens, r.max_steps, r.error_message, r.parent_run_id,
               jsonb_build_object('goalKind', r.metadata->'goalKind','goalId',r.metadata->'goalId',
                   'goalVersion',r.metadata->'goalVersion','resumedFromRunId',r.metadata->'resumedFromRunId',
                   'source',r.metadata->'resumeContext'->'sourceRunId') AS lineage,
               (SELECT MAX(step_index) FROM agent_steps WHERE run_id = r.id) AS last_step,
               s.title AS session_title, v.outcome_status AS verification_status,
               jsonb_build_object('workspaceChecks', v.report->'workspaceChecks') AS verification_report
        FROM agent_runs r
        LEFT JOIN sessions s ON s.id = r.session_id AND s.user_id = r.user_id AND s.deleted_at IS NULL
        LEFT JOIN agent_run_resources l ON l.run_id = r.id AND l.user_id = r.user_id
        LEFT JOIN agent_verifications v ON v.run_id = r.id AND v.user_id = r.user_id
        WHERE r.user_id = ? AND r.deleted_at IS NULL AND r.workspace_project_binding = ?
          AND (r.session_id IS NULL OR (s.id IS NOT NULL AND (s.workspace_project_binding IS NULL OR s.workspace_project_binding = ?)))
          AND (? = '' OR r.session_id = ?) AND (? = '' OR r.id = ?)
        ORDER BY CASE WHEN ? <> '' AND r.metadata->'workspaceTurn' IS NOT NULL
            THEN (r.metadata->'chatBridge'->>'userMessageId')::bigint END DESC NULLS LAST,
            r.updated_at DESC, r.id DESC LIMIT ? OFFSET ?
    `, [user.id, binding, binding, sessionId, sessionId, runId, runId, sessionId, +limit + 1, (+page - 1) * +limit]);
    const access = await batchInspectRunKnowledgeAccess(rows.map(row => row.id), user);
    const pageRows = rows.slice(0, +limit).filter(row => access.get(String(row.id))?.current);
    const ancestorMap = new Map();
    const { getRunForUser } = require('../repositories/agent-runs');
    const loadAncestor = async id => {
        const key = String(id);
        if (ancestorMap.has(key)) return ancestorMap.get(key);
        const parent = await getRunForUser(key, user.id, { includeDeleted: true });
        ancestorMap.set(key, parent || null);
        return parent || null;
    };
    const tasks = [];
    for (const row of pageRows) {
        let root = row, meta = parseJson(row.lineage);
        // 只沿服务端双重记录的续跑关系寻找原任务。重新运行不继承旧工作树。
        const seen = new Set();
        let brokenLineage = false;
        while (root.parent_run_id && root.parent_run_id === meta.resumedFromRunId
            && root.parent_run_id === (meta.resumeContext?.sourceRunId || meta.source)) {
            if (seen.has(root.id) || seen.size >= 128) { brokenLineage = true; break; }
            seen.add(root.id);
            const parent = await loadAncestor(root.parent_run_id);
            if (!parent || parent.workspace_project_binding !== binding) { brokenLineage = true; break; }
            root = parent;
            meta = parseJson(root.metadata);
        }
        if (brokenLineage) continue;
        let owner = ownerKey(user, target.deviceId, root, meta);
        if (row.workspace_turn?.originId && row.activation_id === target.activationId) {
            try {
                const id = await require('./workspace-turns').resolveOrigin(user, row.session_id, target, row.workspace_turn.worktreeName);
                if (id !== row.workspace_turn.originId) continue;
                owner = ownerKey(user, target.deviceId, { id }, {});
            } catch (error) {
                if (error.code !== 'WORKSPACE_TURN_CONFLICT') throw error;
            }
        }
        const task = { ...presentRun(row, target), owner };
        if (row.workspace_turn && runId && row.activation_id === target.activationId) {
            const receipts = await require('../repositories/workspace-turns').receipts(user.id, row.session_id, binding, target.activationId, row.id);
            const { view } = await require('./workspace-actions').state(user.id, row.session_id, binding, target.activationId, row.id);
            task.workspaceAction = view;
            if (view.action === 'review_receipt') {
                const operation = await require('../repositories/workspace-receipts').findOperation(user.id, row.id);
                if (operation) task.pendingOperation = { id: operation.id, saved: operation.state === 'completed' };
            }
            task.actor = Number(user.id);
            task.device = target.deviceId;
            const store = require('../repositories/workspace-turns');
            task.undoReady = ['completed','partial','error','failed','cancelled','completed_with_errors'].includes(task.status)
                && !await store.active({ queryOne: require('../db/client').queryOne }, { userId: user.id, sessionId: row.session_id })
                && !await store.unresolved(user.id, row.session_id, binding);
            task.progress = require('./workspace-turns').summarizeReceipts(receipts).slice(0, 8);
        }
        tasks.push(task);
    }
    if (runId && !tasks.length) throw workspaceError('任务不存在或已不可访问。', 'WORKSPACE_RUN_NOT_FOUND', 404);
    const current = await activeTarget(user, projectId);
    if (targetKey(current) !== binding || current.activationId !== target.activationId) throw changed();
    const registry = require('../repositories/workspace-authorizations');
    const policy = await registry.policy();
    const trial = policy.enabled && require('./workspace-auto-authorization').eligible(user.id);
    const visibleGrant = trial && sessionId && (await registry.history(user, 0)).find(row => row.active &&
        row.scope.deviceId === target.deviceId && row.scope.activationId === target.activationId && row.scope.sessionId === sessionId);
    return { ...target, trial, activeGrant: visibleGrant?.id || null, grantEpoch: policy.epoch, actor: Number(user.id), page: +page, hasMore: rows.length > +limit, tasks };
}

module.exports = { getWorkspaceProjectDashboard, presentRun };
