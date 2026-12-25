'use strict';

const { queryOne, transaction } = require('../db/client');
const TOOL = 'presentation.review_deck';
const leaseAlive = "AND result_json->>'_lease'=? AND (result_json->>'_leaseUntil')::numeric>extract(epoch from NOW())";

async function parentStatus(runId, userId) {
    return queryOne('SELECT status FROM agent_runs WHERE id=? AND user_id=? AND deleted_at IS NULL', [runId, userId]);
}
async function writeProgress(id, user, result, lease) {
    const row = await queryOne(`UPDATE tool_tasks SET result_json=result_json||?::jsonb,updated_at=NOW()
        WHERE id=? AND user_id=? AND tool_name=? AND status='working' AND expires_at>NOW() ${leaseAlive} RETURNING id`,
    [JSON.stringify(result), id, user.id, TOOL, lease]);
    if (!row) throw Object.assign(new Error('检查任务已停止或执行租约已失效。'), { code: 'PRESENTATION_CHECK_STOPPED', status: 409 });
}
async function admit(user, input, create, tenantId = null, enterpriseAccess = false) {
    const safeTenant = tenantId == null ? null : Number(tenantId);
    const strictTenant = Boolean(enterpriseAccess);
    return transaction(async trx => {
        await trx.queryOne("SELECT pg_advisory_xact_lock(hashtext('ppt-quality:admission'))");
        const existing = await trx.queryOne(`SELECT id FROM tool_tasks WHERE user_id=? AND (?::bigint IS NULL OR tenant_id=?::bigint OR (tenant_id IS NULL AND NOT ?::boolean)) AND tool_name=? AND status='working' AND expires_at>NOW()
            AND input_request->>'presentationId'=? AND input_request->>'contentDigest'=? AND input_request->>'mode'=?
            AND input_request->>'modelId'=? AND COALESCE(input_request->>'runId','')=? ORDER BY created_at DESC LIMIT 1`,
        [user.id, safeTenant, safeTenant, strictTenant, TOOL, input.presentationId, input.contentDigest, input.mode, input.modelId, input.runId]);
        if (existing) return { ...existing, reused: true };
        const capacity = await trx.queryOne(`SELECT count(*)::int AS total,count(*) FILTER (WHERE user_id=?)::int AS own
            FROM tool_tasks WHERE tool_name=? AND status='working' AND expires_at>NOW()`, [user.id, TOOL]);
        if (capacity.own >= 2 || capacity.total >= 8) {
            throw Object.assign(new Error('整稿检查任务较多，请先完成或停止已有任务。'), { code: 'PRESENTATION_CHECK_CAPACITY', status: 429, expose: true });
        }
        return create(trx);
    });
}
async function claim(id, user, lease) {
    return queryOne(`UPDATE tool_tasks SET result_json=result_json||jsonb_build_object('_lease',?::text,
        '_leaseUntil',extract(epoch from NOW())+90)
        WHERE id=? AND user_id=? AND tool_name=? AND status='working' AND expires_at>NOW()
          AND COALESCE((result_json->>'_leaseUntil')::numeric,0)<=extract(epoch from NOW()) RETURNING id`, [lease, id, user.id, TOOL]);
}
async function renew(id, user, lease) {
    return queryOne(`UPDATE tool_tasks SET result_json=result_json||jsonb_build_object('_leaseUntil',extract(epoch from NOW())+90),
        expires_at=NOW()+INTERVAL '15 minutes'
        WHERE id=? AND user_id=? AND tool_name=? AND status='working' AND expires_at>NOW() ${leaseAlive} RETURNING id`,
    [id, user.id, TOOL, lease]);
}
async function readTask(user, presentationId, taskId, tenantId = null, enterpriseAccess = false) {
    const safeTenant = tenantId == null ? null : Number(tenantId);
    const strictTenant = Boolean(enterpriseAccess);
    return taskId ? queryOne(`SELECT id,input_request,result_json,(COALESCE((result_json->>'_leaseUntil')::numeric,0)<=extract(epoch from NOW())) AS lease_expired FROM tool_tasks WHERE id=? AND user_id=? AND (?::bigint IS NULL OR tenant_id=?::bigint OR (tenant_id IS NULL AND NOT ?::boolean)) AND tool_name=?`, [taskId, user.id, safeTenant, safeTenant, strictTenant, TOOL])
        : queryOne(`SELECT id,input_request,result_json,(COALESCE((result_json->>'_leaseUntil')::numeric,0)<=extract(epoch from NOW())) AS lease_expired FROM tool_tasks WHERE user_id=? AND (?::bigint IS NULL OR tenant_id=?::bigint OR (tenant_id IS NULL AND NOT ?::boolean)) AND tool_name=? AND input_request->>'presentationId'=? ORDER BY created_at DESC LIMIT 1`, [user.id, safeTenant, safeTenant, strictTenant, TOOL, presentationId]);
}

module.exports = { TOOL, parentStatus, writeProgress, admit, claim, renew, readTask };
