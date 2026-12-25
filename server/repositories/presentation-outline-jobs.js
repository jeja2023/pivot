'use strict';

const { queryOne, execute, transaction } = require('../db/client');
const DELIVERY = 'presentation.delivery_job';
function createRepository(TOOL) {
    const identity = 'user_id=? AND tenant_id=? AND tool_name=?';
    const scope = (user, tenantId) => [user.id, tenantId, TOOL];
    const working = " AND status='working' AND expires_at>NOW()";
    const leaseUp = "COALESCE((result_json->>'_leaseUntil')::numeric,0)";
    const alive = ` AND result_json->>'_lease'=? AND ${leaseUp}>extract(epoch from NOW())`;

    function read(user, tenantId, id = '', guided = null) {
        const sql = `SELECT id,status,expires_at,poll_after_ms,error_code,error_message,
            extract(epoch from NOW()) AS db_now_epoch,
            input_request->'request'->>'topic' AS topic,(input_request->'request'->>'guidedOutline')::boolean AS guided,
            result_json->'progress' AS progress,${leaseUp} AS lease_until,(${leaseUp}<=extract(epoch from NOW())) AS lease_expired,
            CASE WHEN ?::boolean AND (status='completed' OR tool_name='presentation.delivery_job') AND expires_at>NOW() THEN input_request->'request' END AS request,
            CASE WHEN ?::boolean AND status='completed' AND expires_at>NOW() THEN result_json END AS output
            FROM tool_tasks WHERE ` + identity
            + (id ? ' AND id=?' : ` AND (?::boolean IS NULL OR (input_request->'request'->>'guidedOutline')::boolean=?::boolean)
                AND expires_at>NOW() AND (status IN ('working','completed') OR tool_name='presentation.delivery_job') ORDER BY created_at DESC,id DESC LIMIT 1`);
        return queryOne(sql, [Boolean(id), Boolean(id), ...scope(user, tenantId), ...(id ? [id] : [guided, guided])]);
    }

    function admit(user, tenantId, key, create) {
        return transaction(async trx => {
            await trx.queryOne('SELECT pg_advisory_xact_lock(hashtext(?))', [`${TOOL}:${tenantId}:${user.id}`]);
            const existing = await trx.queryOne(`SELECT id,input_request->>'digest' AS digest FROM tool_tasks WHERE ${identity} AND expires_at>NOW()
                AND (status='working' OR (?::text<>'' AND input_request->>'key'=?))
                ORDER BY (input_request->>'key'=? AND ?::text<>'') DESC,created_at DESC,id DESC LIMIT 1`,
            [...scope(user, tenantId), key, key, key, key]);
            if (existing) return existing;
            const task = await create(trx);
            return trx.queryOne(`UPDATE tool_tasks SET created_at=clock_timestamp() WHERE id=? AND ${identity} RETURNING id,input_request->>'digest' AS digest`,
                [task.id, ...scope(user, tenantId)]);
        });
    }

    function claim(user, tenantId, id, lease) {
        return queryOne(`UPDATE tool_tasks SET result_json=COALESCE(result_json,'{}'::jsonb)
            ||jsonb_build_object('_lease',?::text,'_leaseUntil',extract(epoch from NOW())+90)
            WHERE id=? AND ${identity}${working} AND ${leaseUp}<=extract(epoch from NOW()) RETURNING *`,
        [lease, id, ...scope(user, tenantId)]);
    }

    function checkpoint(user, tenantId, id, lease, patch) {
        return queryOne(`UPDATE tool_tasks SET result_json=result_json||?::jsonb
            ||jsonb_build_object('_leaseUntil',extract(epoch from NOW())+90),updated_at=NOW(),expires_at=GREATEST(expires_at,NOW()+INTERVAL '1 hour')
            WHERE id=? AND ${identity}${working}${alive} RETURNING id`,
        [JSON.stringify(patch), id, ...scope(user, tenantId), lease]);
    }

    function cleanup() {
        return execute(`DELETE FROM tool_tasks WHERE id IN (
            SELECT id FROM tool_tasks WHERE tool_name IN (?,?) AND expires_at<=NOW() ORDER BY expires_at LIMIT 1000
            FOR UPDATE SKIP LOCKED
        )`, [TOOL, DELIVERY]);
    }

    return { TOOL, read, admit, claim, checkpoint, cleanup };
}
module.exports = { ...createRepository('presentation.outline_job'), delivery: createRepository(DELIVERY) };
