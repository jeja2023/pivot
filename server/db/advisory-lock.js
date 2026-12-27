'use strict';

const { getPgPool, getMaintenanceLockPool } = require('./pg-connection');
const { runWithScopedSession } = require('./scoped-session');

async function withPgAdvisoryJobLock(jobKey, operation, { reuseSession = false, connect = () => (reuseSession ? getPgPool() : getMaintenanceLockPool()).connect() } = {}) {
    const client = await connect();
    let locked = false, releaseError;
    try {
        const result = await client.query(
            "SELECT pg_try_advisory_lock(hashtext('pivot:maintenance'), hashtext(current_schema() || ':' || $1)) AS acquired",
            [String(jobKey)]
        );
        locked = Boolean(result?.rows?.[0]?.acquired);
        if (!locked) return { skipped: true, reason: 'lock_busy' };
        return { skipped: false, value: await (reuseSession ? runWithScopedSession(client, operation) : operation()) };
    } finally {
        if (locked) {
            await client.query(
                "SELECT pg_advisory_unlock(hashtext('pivot:maintenance'), hashtext(current_schema() || ':' || $1))",
                [String(jobKey)]
            ).catch(error => { releaseError = error; });
        }
        client.release(releaseError);
    }
}

async function runWithOptionalPgAdvisoryLock(jobKey, operation, { enabled = Boolean(process.env.DATABASE_URL), advisoryLock = null } = {}) {
    if (typeof advisoryLock === 'function') {
        const locked = await advisoryLock(jobKey, operation);
        return locked?.skipped ? null : locked?.value;
    }
    if (!enabled) return operation();
    const locked = await withPgAdvisoryJobLock(jobKey, operation);
    return locked?.skipped ? null : locked?.value;
}

module.exports = {
    withPgAdvisoryJobLock,
    runWithOptionalPgAdvisoryLock
};
