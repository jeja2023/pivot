'use strict';

const { transaction, query, queryOne } = require('../db/client');
const { eligible } = require('../services/workspace-auto-authorization');

async function policy(db) {
    const row = await (db || { queryOne }).queryOne('SELECT enabled,epoch FROM workspace_authorization_policy WHERE singleton=TRUE' +
        (db ? ' FOR UPDATE' : ''));
    return row || { enabled: false, epoch: -1 };
}

async function setEnabled(user, enabled) {
    return transaction(async trx => {
        const last = await policy(trx);
        if (last.enabled === enabled) return last;
        const row = await trx.queryOne(`UPDATE workspace_authorization_policy SET enabled=?,epoch=epoch+1,
            updated_by=?,updated_at=NOW() WHERE singleton=TRUE RETURNING enabled,epoch`, [enabled, user.id]);
        await trx.execute("UPDATE workspace_authorizations SET revoked_at=NOW(),reason='site' WHERE revoked_at IS NULL AND expires_at>NOW()");
        return row;
    });
}

async function synchronize(user, device, scope) {
    return transaction(async trx => {
        const current = await policy(trx);
        const valid = current.enabled && eligible(user.id) && scope?.userId === Number(user.id) && scope.deviceId === device &&
            (scope.epoch ?? 0) === current.epoch && scope.expires > Date.now();
        await trx.execute(`UPDATE workspace_authorizations SET revoked_at=NOW(),reason='device' WHERE user_id=? AND device_id=?
            AND revoked_at IS NULL AND expires_at>NOW() AND id<>?`, [user.id, device, valid ? scope.id : '']);
        if (!valid) return false;
        await trx.execute(`INSERT INTO workspace_authorizations(id,user_id,device_id,scope,epoch,expires_at)
            VALUES(?,?,?,?::jsonb,?,to_timestamp(? / 1000.0)) ON CONFLICT(id) DO NOTHING`,
        [scope.id, user.id, device, JSON.stringify(scope), current.epoch, scope.expires]);
        await trx.execute("DELETE FROM workspace_authorizations WHERE user_id=? AND expires_at<NOW()-INTERVAL '90 days'", [user.id]);
        return Boolean(await live(user, scope, trx));
    });
}

function live(user, grant, db = { queryOne }) {
    return db.queryOne(`SELECT a.id FROM workspace_authorizations a JOIN workspace_authorization_policy p ON p.epoch=a.epoch
        WHERE p.enabled AND a.user_id=? AND a.device_id=? AND a.id=? AND a.revoked_at IS NULL
        AND a.expires_at>clock_timestamp() AND a.scope=?::jsonb`, [user.id, grant.deviceId, grant.id, JSON.stringify(grant)]);
}

function revoke(user, id) {
    return queryOne(`UPDATE workspace_authorizations SET revoked_at=NOW(),reason='user' WHERE user_id=? AND id=?
        AND revoked_at IS NULL AND expires_at>NOW() RETURNING id`, [user.id, id]);
}

function history(user, offset) {
    return query(`SELECT a.id,a.scope,a.created_at,a.expires_at,a.revoked_at,a.reason,
        (a.revoked_at IS NULL AND a.expires_at>NOW() AND EXISTS (SELECT 1 FROM agent_local_connector_grants g
            WHERE g.user_id=a.user_id AND g.device_id=a.device_id AND g.grant_type='local_workspace' AND g.revoked_at IS NULL
                AND g.metadata_json->'automaticAuthorization'->>'id'=a.id AND g.last_attested_at>NOW()-INTERVAL '90 seconds')) AS active,
        (SELECT COUNT(*) FROM agent_local_connector_tasks t WHERE t.user_id=a.user_id AND t.device_id=a.device_id
            AND t.input_json->>'automaticId'=a.id AND t.state='completed') AS used
        FROM workspace_authorizations a WHERE a.user_id=? AND a.expires_at>NOW()-INTERVAL '90 days'
        ORDER BY a.created_at DESC,a.id DESC LIMIT 21 OFFSET ?`, [user.id, offset]);
}

module.exports = { policy, setEnabled, synchronize, live, revoke, history };
