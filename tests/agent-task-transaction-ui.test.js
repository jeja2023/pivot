'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('事务面板禁止对执行中或结果不明的外部动作重试及回滚', () => {
    const context = { agentEscape: value => String(value), agentEscapeAttr: value => String(value) };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/agent-run-status-views.js'), 'utf8'), context);
    for (const status of ['executing', 'failed']) {
        const html = context.renderAgentTaskTransaction({ id: 'tx', status: 'awaiting_commit', effects: [{ status, commitMode: 'after_verify' }] });
        assert.match(html, /人工核对外部状态/);
        assert.doesNotMatch(html, /data-agent-transaction-commit=/);
        assert.doesNotMatch(html, /data-agent-transaction-rollback=/);
    }
    const irreversible = context.renderAgentTaskTransaction({ id: 'tx', status: 'awaiting_commit', effects: [{ status: 'committed', commitMode: 'after_verify', compensation: { mode: 'none', required: false } }] });
    assert.match(irreversible, /不能自动回滚/);
    assert.match(irreversible, /data-agent-transaction-commit=/);
    assert.doesNotMatch(irreversible, /data-agent-transaction-rollback=/);
    const staged = context.renderAgentTaskTransaction({ id: 'tx', status: 'awaiting_commit', effects: [{ status: 'staged', commitMode: 'after_verify' }] });
    assert.match(staged, /data-agent-transaction-commit=/);
    assert.match(staged, /data-agent-transaction-rollback=/);
    const cancelled = context.renderAgentTaskTransaction({ id: 'tx', status: 'awaiting_commit', effects: [{ status: 'staged', commitMode: 'after_verify' }] }, 'cancelled');
    assert.match(cancelled, /不能提交外部动作/);
    assert.doesNotMatch(cancelled, /data-agent-transaction-commit=/);
    assert.match(cancelled, /data-agent-transaction-rollback=/);
    const conflicts = context.renderAgentTaskTransaction({ id: 'tx', status: 'awaiting_commit', effects: [],
        resourceConflicts: [{ status: 'open', resourceKey: '受控资源' }],
        resourceLeases: [{ expiresAt: '2000-01-01T00:00:00Z', releasedAt: null }] });
    assert.match(conflicts, /租约到期不代表副作用已完成/);
    assert.match(conflicts, /<dt>资源租约<\/dt><dd[^>]*>0<\/dd>/);
});

test('等待提交的任务不显示停止或继续执行类操作', () => {
    const context = { agentEscape: value => String(value), document: { addEventListener: () => {} }, window: { Pivot: { legacy: {} } } };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/agent-run-detail.js'), 'utf8'), context);
    const pending = context.agentRunActionMarkup({ id: 'run', status: 'awaiting_commit' }, { canCancel: true, isActive: true });
    assert.doesNotMatch(pending, /data-agent-cancel|data-agent-steer|data-agent-delegate-batch/);
    const running = context.agentRunActionMarkup({ id: 'run', status: 'running' }, { canCancel: true, isActive: true });
    assert.match(running, /data-agent-cancel/);
});

test('浏览器恢复提示先核对旧执行器和写入结果', () => {
    const context = { agentEscape: value => String(value), agentEscapeAttr: value => String(value) };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/agent-run-status-views.js'), 'utf8'), context);
    const flagged = context.renderAgentBrowserActionEvidence([], [{ id: 'browser', status: 'needs_user_recovery', mutationPendingRecovery: true }]);
    assert.match(flagged, /确认旧执行器已停止并核对外部写入结果/);
    assert.match(flagged, /data-agent-browser-recover=/);
    assert.doesNotMatch(flagged, /data-agent-browser-close=/);
    const unflagged = context.renderAgentBrowserActionEvidence([], [{ id: 'browser', status: 'needs_user_recovery', mutationPendingRecovery: false }]);
    assert.match(unflagged, /data-agent-browser-close=/);
});

test('任务验收状态面板清晰展示本地化中文条件与失败原因', () => {
    const context = { agentEscape: value => String(value), agentEscapeAttr: value => String(value) };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/agent-run-status-views.js'), 'utf8'), context);
    const verification = {
        outcomeStatus: 'needs_input',
        hardFailures: ['artifact_required', 'deliverables_verified', 'evidence'],
        rules: [
            { key: 'artifact_required', passed: false, actual: '' },
            { key: 'deliverables_verified', passed: false, actual: 'artifact_not_materialized' },
            { key: 'evidence', passed: false, actual: 'evidence' }
        ]
    };
    const html = context.renderAgentVerification(verification);
    assert.match(html, /3 项硬性条件未通过/);
    assert.match(html, /成果交付文件/);
    assert.match(html, /交付内容核验/);
    assert.match(html, /资料来源与佐证/);
    assert.match(html, /尚未生成要求的文件/);
    assert.match(html, /缺少引用来源或佐证记录/);
    // Ensure raw technical keys are replaced
    assert.doesNotMatch(html, /<li>artifact_required/);
    assert.doesNotMatch(html, /deliverables_verified：artifact_not_materialized/);
    assert.doesNotMatch(html, /evidence：evidence/);
});

test('核验暂不可用不显示关键条件已核验，具体业务缺口安全呈现', () => {
    const escape = value => String(value).replace(/</g, '&lt;');
    const context = { agentEscape: escape, agentEscapeAttr: escape };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/agent-run-status-views.js'), 'utf8'), context);
    const html = context.renderAgentVerification({ outcomeStatus: 'needs_input', semanticVerification: { reason: 'verifier_timeout', missing: ['<script>补充统计期间'] } });
    assert.match(html, /仍需核对交付结果/);
    assert.match(html, /&lt;script>补充统计期间/);
    assert.doesNotMatch(html, /关键条件已核验|<script>/);
});


test('核验操作只按当前服务端动作展示，核验中与未知动作不出现普通续跑', () => {
    const context = { agentEscape: String, document: { addEventListener: () => {} }, window: { Pivot: { legacy: {} } } };
    for (const file of ['agent-run-status-views.js', 'agent-run-detail.js']) {
        vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat', file), 'utf8'), context);
    }
    const render = (action, status = 'needs_input') => context.agentRunActionMarkup({ id: 'same', status,
        recovery: { action, token: 'bound', checkpointId: 'checkpoint' } }, { canCancel: true, isActive: true });
    assert.match(render('reverify'), /data-verify-token="bound"/);
    assert.doesNotMatch(render('reverify', 'verifying'), /data-agent-resume/);
    assert.match(render('select_verifier'), /data-verifier-select/);
    assert.match(render('review_receipt'), /data-agent-checkpoint-review/);
    assert.match(render('supplement'), /补充信息/);
    assert.doesNotMatch(render('unknown'), /data-agent-resume|data-select-verifier/);
    const legacyHtml = (action, status = 'completed', extra = {}) => context.agentRunActionMarkup(
        { id: 'legacy', status, legacyWorkspaceRetired: true, recovery: action ? { action, token: 'bound', checkpointId: 'cp-1' } : undefined },
        { canCancel: status === 'running', canRerun: true, isActive: status === 'running', ...extra }
    );
    assert.doesNotMatch(legacyHtml(null, 'completed'), /data-agent-rerun|data-agent-resume/);
    assert.doesNotMatch(legacyHtml('reverify', 'needs_input'), /data-agent-resume|data-verify-token/);
    assert.doesNotMatch(legacyHtml('supplement', 'needs_input'), /data-agent-steer/);
    assert.doesNotMatch(legacyHtml(null, 'running'), /data-agent-delegate-batch/);
    assert.match(legacyHtml('review_receipt', 'needs_input'), /data-agent-checkpoint-review="cp-1"/);
    assert.doesNotMatch(context.renderAgentPendingApproval({ singleUse: true }), /agent-approval-remember-check/);
});
