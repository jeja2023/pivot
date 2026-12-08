const { query, queryOne, execute } = require('../db/client');

function listDueScheduleOccurrences(limit) {
    return query(`
        SELECT s.id, s.next_run_at::text AS occurrence, s.dispatch_retry_at::text AS retry_at
        FROM agent_schedules s
        JOIN users u ON u.id = s.user_id
        WHERE s.status = 'active'
          AND COALESCE(u.status, 'active') != 'disabled'
          AND u.deleted_at IS NULL
          AND s.deleted_at IS NULL
          AND s.next_run_at IS NOT NULL
          AND COALESCE(s.dispatch_retry_at, s.next_run_at) <= clock_timestamp()
          AND (s.claim_token IS NULL OR s.claim_expires_at IS NULL OR s.claim_expires_at <= clock_timestamp())
        ORDER BY COALESCE(s.dispatch_retry_at, s.next_run_at) ASC, s.id ASC
        LIMIT ?
    `, [limit]);
}

function claimScheduleOccurrence(candidate, claimToken) {
    return queryOne(`
        UPDATE agent_schedules s
        SET claim_token = ?, claim_expires_at = clock_timestamp() + INTERVAL '5 minutes'
        FROM users u
        WHERE s.id = ? AND s.status = 'active' AND s.deleted_at IS NULL
          AND s.next_run_at = ?::timestamptz AND s.dispatch_retry_at IS NOT DISTINCT FROM ?::timestamptz
          AND COALESCE(s.dispatch_retry_at, s.next_run_at) <= clock_timestamp()
          AND (s.claim_token IS NULL OR s.claim_expires_at IS NULL OR s.claim_expires_at <= clock_timestamp())
          AND u.id = s.user_id AND COALESCE(u.status, 'active') != 'disabled' AND u.deleted_at IS NULL
        RETURNING s.*, s.next_run_at::text AS occurrence,
                  COALESCE(NULLIF(u.deleted_username, ''), u.username) AS username, u.nickname, u.unit, u.role
    `, [claimToken, candidate.id, candidate.occurrence, candidate.retry_at]);
}

function finishScheduleOccurrence(schedule, { nextRunAt, runId, now }, db = { execute }) {
    return db.execute(`
        UPDATE agent_schedules s
        SET next_run_at = ?, dispatch_retry_at = NULL, dispatch_failures = 0, last_error = NULL,
            last_run_id = COALESCE(?::text, last_run_id),
            last_run_at = CASE WHEN ?::text IS NULL THEN last_run_at ELSE ?::timestamptz END,
            claim_token = NULL, claim_expires_at = NULL, updated_at = ?
        FROM users u
        WHERE s.id = ? AND s.claim_token = ? AND s.claim_expires_at > clock_timestamp()
          AND s.status = 'active' AND s.deleted_at IS NULL AND s.next_run_at = ?::timestamptz
          AND u.id = s.user_id AND COALESCE(u.status, 'active') != 'disabled' AND u.deleted_at IS NULL
    `, [nextRunAt, runId, runId, now, now, schedule.id, schedule.claim_token, schedule.occurrence]);
}

module.exports = { listDueScheduleOccurrences, claimScheduleOccurrence, finishScheduleOccurrence };
