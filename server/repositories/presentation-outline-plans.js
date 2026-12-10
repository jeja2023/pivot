'use strict';

const { queryOne, query, transaction } = require('../db/client');
const TOOL = 'presentation.outline_plan';

function read(user, tenantId, id) {
    return queryOne("SELECT id, result_json FROM tool_tasks WHERE id=? AND user_id=? AND tenant_id=? AND tool_name=? AND status='completed'",
        [id, user.id, tenantId, TOOL]);
}

function recent(user, tenantId) {
    return query(`SELECT id, created_at, result_json->>'title' AS title, result_json->>'digest' AS digest
        FROM tool_tasks WHERE user_id=? AND tenant_id=? AND tool_name=? AND status='completed'
        ORDER BY created_at DESC, id DESC LIMIT 20`, [user.id, tenantId, TOOL]);
}

function save(user, tenantId, digest, create) {
    return transaction(async client => {
        await client.queryOne("SELECT pg_advisory_xact_lock(hashtext(?))", ['ppt-outline:' + tenantId + ':' + user.id + ':' + digest]);
        const prior = await client.queryOne("SELECT id FROM tool_tasks WHERE user_id=? AND tenant_id=? AND tool_name=? AND status='completed' AND result_json->>'digest'=? LIMIT 1",
            [user.id, tenantId, TOOL, digest]);
        return prior || create(client, TOOL);
    });
}

module.exports = { TOOL, read, recent, save };
