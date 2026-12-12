'use strict';

const { query, execute } = require('../db/client');

function stale() {
    return Object.assign(new Error('持续目标已改期、暂停或被其他运行接管，请刷新后重试。'), { code: 'GOAL_OCCURRENCE_CHANGED', status: 409 });
}

// 和运行接纳共用事务。人工触发不改动已有日历，过期租约不能提交新任务。
async function commitGoalRun(trx, runId, goal, user, { claimToken, nextRunAt, triggerKey, manual }) {
    const locked = await trx.queryOne(`
        SELECT g.*, r.created_at > clock_timestamp() - g.cooldown_seconds * INTERVAL '1 second' AS cooling
        FROM agent_goals g LEFT JOIN agent_runs r ON r.id = g.last_run_id AND r.user_id = g.user_id
        WHERE g.id = ? AND g.user_id = ? AND g.version = ? AND g.status = 'active'
          AND (?::text IS NULL OR (g.claim_token = ? AND g.claim_expires_at > clock_timestamp()))
        FOR UPDATE OF g
    `, [goal.id, user.id, goal.version, claimToken, claimToken]);
    if (!locked) throw stale();
    if (manual && locked.trigger_spec.type === 'timer' && locked.cooldown_seconds > 0 && locked.cooling) {
        throw Object.assign(new Error('持续目标仍在冷却时间内。'), { status: 429 });
    }
    if (locked.goal_kind === 'goal' && locked.last_run_id !== (goal.last_run_id || goal.lastRunId || null)) throw stale();
    const budget = locked.budget_spec;
    if (budget.maxRunsPerWindow > 0) {
        const count = await trx.queryOne(`SELECT COUNT(*) AS total FROM agent_runs WHERE user_id = ?
            AND metadata->>'goalId' = ? AND id <> ? AND deleted_at IS NULL
            AND created_at >= clock_timestamp() - ?::integer * INTERVAL '1 second'`,
        [user.id, goal.id, runId, budget.windowSeconds || 86400]);
        if (Number(count.total) >= budget.maxRunsPerWindow) throw Object.assign(new Error('持续目标已达到运行窗口配额。'), { status: 429 });
    }
    const changed = await trx.execute(`UPDATE agent_goals SET last_run_id = ?, last_trigger_key = ?,
        next_run_at = COALESCE(?::timestamptz, next_run_at), dispatch_failures = 0,
        last_error = CASE WHEN failure_count = 0 THEN '' ELSE last_error END, updated_at = clock_timestamp()
        WHERE id = ? AND user_id = ? AND version = ? AND status = 'active'
          AND (?::text IS NULL OR (claim_token = ? AND claim_expires_at > clock_timestamp()))`,
    [runId, triggerKey, nextRunAt, goal.id, user.id, goal.version, claimToken, claimToken]);
    if (changed !== 1) throw stale();
    await setRetention(trx, runId, user.id, locked.authorization_spec.resultRetentionDays);
}

async function setRetention(trx, runId, userId, days) {
    await trx.execute('UPDATE agent_runs SET goal_retention_days = ? WHERE id = ? AND user_id = ?',
        [Math.min(3650, Math.max(1, Number(days) || 30)), runId, userId]);
}

async function commitGoalRetry(trx, runId, userId, metadata, parentId) {
    const row = await trx.queryOne(`UPDATE agent_goals SET last_run_id = ?, updated_at = clock_timestamp()
        WHERE id = ? AND user_id = ? AND version = ? AND status = 'active' AND last_run_id = ?
        RETURNING authorization_spec`, [runId, metadata.goalId, userId, metadata.goalVersion, parentId]);
    if (!row) throw stale();
    await setRetention(trx, runId, userId, row.authorization_spec.resultRetentionDays);
}

async function finishPoll(row, nextRunAt) {
    return execute(`UPDATE agent_goals SET next_run_at = ?, dispatch_failures = 0,
        last_error = CASE WHEN failure_count = 0 THEN '' ELSE last_error END, updated_at = clock_timestamp()
        WHERE id = ? AND version = ? AND status = 'active' AND claim_token = ? AND claim_expires_at > clock_timestamp()`,
    [nextRunAt, row.id, row.version, row.claim_token]);
}

async function expiredResults(afterId) {
    const terminal = [...require('../services/agent-runtime/state-machine').TERMINAL_STATUSES];
    return query(`SELECT r.id, r.user_id FROM agent_runs r
        WHERE r.id > ? AND r.goal_retention_days IS NOT NULL AND r.deleted_at IS NULL
          AND r.metadata->>'source' = 'goal' AND r.status = ANY(?::text[])
          AND COALESCE(r.completed_at, r.updated_at) + r.goal_retention_days * INTERVAL '1 day' <= clock_timestamp()
          AND r.metadata->>'goalDeliveryPending' IS DISTINCT FROM 'true'
          AND NOT EXISTS (SELECT 1 FROM agent_goals g WHERE g.last_run_id = r.id AND g.goal_kind = 'goal'
              AND g.status IN ('active','paused') AND g.version::text = r.metadata->>'goalVersion')
          AND NOT EXISTS (SELECT 1 FROM agent_runs child WHERE child.user_id = r.user_id AND child.metadata->'goalContinuation'->>'sourceRunId' = r.id
              AND child.deleted_at IS NULL AND child.status <> ALL(?::text[]))
        ORDER BY r.id LIMIT 100`,
    [afterId, terminal, terminal]);
}

module.exports = { commitGoalRun, commitGoalRetry, finishPoll, expiredResults };
