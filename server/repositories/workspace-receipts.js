'use strict';

const { queryOne } = require('../db/client');

function findOperation(userId, runId, db) {
    return (db || { queryOne }).queryOne(`SELECT t.id,t.device_id,t.user_id,t.tool_name,t.state,t.input_json,t.result_json,t.attempt_count,t.updated_at,
        c.checkpoint_id,c.operation_key,c.state AS original
        FROM agent_local_connector_tasks t JOIN agent_run_checkpoints c ON c.run_id=t.input_json->>'runId'
            AND c.operation_key=t.input_json->>'workspaceCheckpoint' AND c.tool_name='mcp.0.'||t.tool_name
        JOIN agent_runs r ON r.id=c.run_id AND r.user_id=t.user_id
        WHERE c.run_id=? AND r.user_id=? AND r.deleted_at IS NULL AND t.grant_type='local_workspace'
            AND c.checkpoint_type='tool' AND c.status IN ('uncertain','pending')
            AND r.metadata->'recovery'->>'checkpointId'=c.checkpoint_id
            AND r.metadata->'recovery'->>'operationKey'=c.operation_key
            AND t.state IN ('completed','failed','expired','claimed') AND t.attempt_count=1
        ORDER BY t.created_at DESC LIMIT 1` + (db ? ' FOR UPDATE OF t,c' : ''), [runId,userId]);
}

async function restoreOperation(trx, task, result, state) {
    if (task.state !== 'completed') {
        await trx.execute(`UPDATE agent_local_connector_tasks SET state='completed',result_json=?::jsonb,
            claim_token_hash=NULL,lease_expires_at=NULL,updated_at=NOW() WHERE id=? AND user_id=?`, [JSON.stringify(result), task.id, task.user_id]);
    }
    return trx.execute(`UPDATE agent_run_checkpoints SET status='completed',state=?,committed_at=NOW()
        WHERE checkpoint_id=? AND operation_key=? AND run_id=? AND status IN ('uncertain','pending')`,
    [state, task.checkpoint_id, task.operation_key, task.input_json.runId]);
}

module.exports = { findOperation, restoreOperation };
