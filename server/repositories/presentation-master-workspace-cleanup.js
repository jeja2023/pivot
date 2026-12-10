'use strict';

const { query, transaction } = require('../db/client');
const { TOOL } = require('./presentation-master-tasks');

const disposable = `((status IN ('completed','cancelled','failed','expired') AND updated_at<NOW()-INTERVAL '7 days')
    OR (status IN ('working','input_required') AND expires_at<NOW()-INTERVAL '7 days'))
    AND COALESCE((result_json->>'_leaseUntil')::numeric,0)<=extract(epoch from NOW())
    AND NOT jsonb_exists(result_json,'workspaceCleanedAt')`;

function candidates() {
    return query(`SELECT id,user_id FROM tool_tasks WHERE tool_name=? AND ${disposable} ORDER BY updated_at LIMIT 50`, [TOOL]);
}

function cleanOne(id, userId, cleanup) {
    return transaction(async trx => {
        const row = await trx.queryOne(`SELECT id FROM tool_tasks WHERE id=? AND user_id=? AND tool_name=? AND ${disposable} FOR UPDATE SKIP LOCKED`, [id, userId, TOOL]);
        if (!row) return;
        await cleanup({ id: userId }, id);
        await trx.execute("UPDATE tool_tasks SET result_json=result_json||jsonb_build_object('workspaceCleanedAt',NOW()) WHERE id=?", [id]);
    });
}

module.exports = { candidates, cleanOne };
