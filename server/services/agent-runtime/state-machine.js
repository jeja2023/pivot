const RUN_STATUSES = new Set([
    'queued',
    'planning',
    'executing',
    'observing',
    'diagnosing',
    'replanning',
    'verifying',
    'running',
    'approval_required',
    'awaiting_approval',
    'waiting_approval',
    'awaiting_commit',
    'resuming',
    'completed',
    'completed_with_errors',
    'partial',
    'needs_input',
    'error',
    'failed',
    'cancelled',
    'deleted'
]);

const TERMINAL_STATUSES = new Set(['completed', 'completed_with_errors', 'partial', 'error', 'failed', 'cancelled', 'deleted']);
// 核验同样持有执行权；异常恢复必须保留已执行结果并收敛到可见终态。
const EXECUTION_LEASE_STATUSES = Object.freeze(['running', 'planning', 'executing', 'observing', 'diagnosing', 'replanning', 'resuming', 'verifying']);

const TRANSITIONS = {
    queued: new Set(['planning', 'running', 'needs_input', 'cancelled', 'error', 'failed', 'deleted']),
    planning: new Set(['queued', 'executing', 'running', 'observing', 'verifying', 'waiting_approval', 'approval_required', 'awaiting_commit', 'completed', 'completed_with_errors', 'partial', 'needs_input', 'cancelled', 'error', 'failed', 'deleted']),
    executing: new Set(['awaiting_approval', 'queued', 'observing', 'diagnosing', 'planning', 'verifying', 'approval_required', 'waiting_approval', 'awaiting_commit', 'running', 'completed', 'completed_with_errors', 'partial', 'needs_input', 'cancelled', 'error', 'failed', 'deleted']),
    observing: new Set(['queued', 'diagnosing', 'replanning', 'planning', 'verifying', 'waiting_approval', 'approval_required', 'awaiting_commit', 'completed', 'completed_with_errors', 'partial', 'needs_input', 'running', 'cancelled', 'error', 'failed', 'deleted']),
    diagnosing: new Set(['queued', 'replanning', 'planning', 'verifying', 'waiting_approval', 'approval_required', 'awaiting_commit', 'completed_with_errors', 'completed', 'partial', 'needs_input', 'error', 'failed', 'cancelled', 'deleted']),
    replanning: new Set(['queued', 'planning', 'executing', 'running', 'verifying', 'waiting_approval', 'approval_required', 'awaiting_commit', 'completed', 'completed_with_errors', 'partial', 'needs_input', 'cancelled', 'error', 'failed', 'deleted']),
    running: new Set(['planning', 'executing', 'observing', 'diagnosing', 'replanning', 'verifying', 'approval_required', 'awaiting_approval', 'waiting_approval', 'awaiting_commit', 'completed', 'completed_with_errors', 'partial', 'needs_input', 'error', 'failed', 'cancelled', 'queued', 'deleted']),
    verifying: new Set(['planning', 'awaiting_commit', 'completed', 'completed_with_errors', 'partial', 'needs_input', 'error', 'failed', 'cancelled', 'deleted']),
    approval_required: new Set(['queued', 'resuming', 'cancelled', 'error', 'deleted']),
    awaiting_approval: new Set(['queued', 'resuming', 'running', 'cancelled', 'error', 'deleted']),
    waiting_approval: new Set(['queued', 'resuming', 'cancelled', 'error', 'deleted']),
    awaiting_commit: new Set(['completed', 'needs_input', 'cancelled', 'error', 'deleted']),
    resuming: new Set(['queued', 'planning', 'executing', 'running', 'waiting_approval', 'approval_required', 'needs_input', 'cancelled', 'error', 'failed', 'deleted']),
    completed: new Set(['deleted']),
    completed_with_errors: new Set(['deleted']),
    partial: new Set(['queued', 'deleted']),
    needs_input: new Set(['queued', 'resuming', 'partial', 'cancelled', 'error', 'deleted']),
    error: new Set(['queued', 'deleted']),
    failed: new Set(['queued', 'deleted']),
    cancelled: new Set(['queued', 'deleted']),
    deleted: new Set([])
};

function normalizeRunStatus(status) {
    const value = String(status || '').trim();
    return RUN_STATUSES.has(value) ? value : '';
}

function canTransitionAgentRunStatus(fromStatus, toStatus) {
    const from = normalizeRunStatus(fromStatus);
    const to = normalizeRunStatus(toStatus);
    if (!to) return false;
    if (!from || from === to) return true;
    if (to === 'deleted') return true;
    return TRANSITIONS[from]?.has(to) === true;
}

function transitionAgentRunStatus(fromStatus, toStatus, details = {}) {
    const from = normalizeRunStatus(fromStatus);
    const to = normalizeRunStatus(toStatus);
    const allowed = canTransitionAgentRunStatus(from, to);
    return {
        from,
        to,
        allowed,
        terminal: TERMINAL_STATUSES.has(to),
        reason: details.reason || ''
    };
}

function assertAgentRunStatusTransition(fromStatus, toStatus, details = {}) {
    const transition = transitionAgentRunStatus(fromStatus, toStatus, details);
    if (!transition.allowed) {
        const err = new Error(`任务状态变更无效：${transition.from || '<new>'} -> ${transition.to || '<invalid>'}`);
        err.code = 'AGENT_INVALID_STATUS_TRANSITION';
        err.transition = transition;
        throw err;
    }
    return transition;
}

module.exports = {
    RUN_STATUSES,
    TERMINAL_STATUSES,
    EXECUTION_LEASE_STATUSES,
    TRANSITIONS,
    normalizeRunStatus,
    canTransitionAgentRunStatus,
    transitionAgentRunStatus,
    assertAgentRunStatusTransition
};
