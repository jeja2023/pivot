'use strict';

const { transaction, execute, queryOne } = require('../db/client');

// 同账号跨设备串行接纳。旧运行即使只剩一次未确认的写入，也不能重新派发同一操作。
async function enqueue({ tenantId, userId, deviceId, runId, toolName, id, inputJson, digest, expiresAt, now }) {
    return transaction(async trx => {
        await trx.queryOne('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
        const previous = await trx.queryOne(`
            SELECT tool_name, input_json->>'runId' AS run_id FROM agent_local_connector_tasks
            WHERE user_id = ? AND tenant_id = ? AND grant_type = 'local_blender' AND input_json->'still' IS NOT NULL
              AND ((input_json->>'runId' = ? AND tool_name = ?) OR
                   (state IN ('pending','claimed') AND expires_at > NOW() AND (state = 'pending' OR lease_expires_at > NOW())))
            LIMIT 1
        `, [userId, tenantId, runId, toolName]);
        if (previous) return previous.run_id === runId && previous.tool_name === toolName ? 'duplicate' : 'busy';
        await trx.execute(`
            INSERT INTO agent_local_connector_tasks (id, tenant_id, user_id, device_id, grant_type, tool_name, input_json,
                input_digest, state, expires_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'local_blender', ?, ?::jsonb, ?, 'pending', ?, ?, ?)
        `, [id, tenantId, userId, deviceId, toolName, inputJson, digest, expiresAt, now, now]);
        return 'queued';
    });
}

// 心跳只续当前领取凭据，不能跨过任务原截止。并发到达的旧阶段不能覆盖保存标记。
async function renew(task, tokenHash, stage, index) {
    return execute(`
        UPDATE agent_local_connector_tasks
        SET result_json = CASE WHEN COALESCE((result_json->>'index')::integer, -1) > ? THEN result_json ELSE ?::jsonb END,
            updated_at = NOW(), lease_expires_at = LEAST(expires_at, NOW() + INTERVAL '45 seconds')
        WHERE id = ? AND tenant_id = ? AND user_id = ? AND device_id = ? AND state = 'claimed'
          AND claim_token_hash = ? AND lease_expires_at > NOW() AND expires_at > NOW()
    `, [index, JSON.stringify({ stage, index }), task.id, task.tenant_id, task.user_id, task.device_id, tokenHash]);
}

function latest(userId, tenantId, runId) {
    return queryOne(`
        SELECT state, tool_name, failure_code, updated_at, result_json->>'stage' AS stage,
            expires_at <= NOW() OR (state = 'claimed' AND lease_expires_at <= NOW()) AS timed_out
        FROM agent_local_connector_tasks
        WHERE user_id = ? AND tenant_id = ? AND grant_type = 'local_blender'
          AND input_json->>'runId' = ? AND input_json->'still' IS NOT NULL
        ORDER BY created_at DESC, tool_name ASC LIMIT 1
    `, [userId, tenantId, runId]);
}

function findStill(id, tenantId, userId) {
    return queryOne(`
        SELECT result_json->>'stage' AS stage FROM agent_local_connector_tasks
        WHERE id = ? AND tenant_id = ? AND user_id = ? AND grant_type = 'local_blender' AND input_json->'still' IS NOT NULL
    `, [id, tenantId, userId]);
}

module.exports = { enqueue, renew, latest, findStill };
