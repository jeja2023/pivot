/**
 * server/services/agent-artifact-delivery.js
 * 产物渲染与交付审计事件记录及历史只读查询。
 *
 * 说明：桌面端「受控文件交付目录」写入队列与目录授权已下线（见 202612260001_controlled_delivery_retirement）；
 * 本模块保留渲染/导出/下载审计事件记录（recordDeliveryEvent）与历史交付只读反查能力。
 */
const { query } = require('../db/client');
const { assertTenantContext } = require('./agent-tenant-context');

function deliveryError(message, code = 'ARTIFACT_DELIVERY_INVALID', status = 400) {
    const error = new Error(message);
    error.status = status;
    error.statusCode = status;
    error.code = code;
    error.expose = true;
    return error;
}

/** 附加式审计事件：记录渲染、导出、预览、下载等产物链路事件，不保存终端完整绝对路径。 */
async function recordDeliveryEvent(event = {}, options = {}) {
    const { execute } = require('../db/client');
    const client = options.executor || { execute };
    await client.execute(`
        INSERT INTO agent_artifact_delivery_events
            (tenant_id, intent_id, rendition_id, run_id, tool_call_id, actor_type, actor_id, event_type,
             channel, device_id, path_hint, content_digest, decision_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
        event.tenantId, event.intentId || null, event.renditionId || null, String(event.runId || ''),
        event.toolCallId || null, String(event.actorType || 'system').slice(0, 16), String(event.actorId || '').slice(0, 64),
        String(event.eventType || '').slice(0, 32), event.channel || null, event.deviceId || null,
        event.pathHint ? String(event.pathHint).slice(0, 255) : null,
        event.contentDigest || null,
        event.decisionReason ? String(event.decisionReason).slice(0, 2000) : null
    ]);
}

async function listDeliveryIntents(user, options = {}) {
    const tenant = await assertTenantContext(user);
    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 50, 200));
    return await query(`
        SELECT id, rendition_id, run_id, channel, device_id, target_dir_grant, target_filename, state,
               attempt_count, confirmed_digest, confirmed_path_hint, failure_code, failure_reason, expires_at, created_at, updated_at
        FROM agent_artifact_delivery_intents
        WHERE tenant_id = ? AND requested_by = ?
        ORDER BY created_at DESC
        LIMIT ?
    `, [tenant.tenantId, user.id, limit]);
}

/** 交付与导出审计链反查：支持按 run_id、内容摘要、文件名提示或历史意图 ID 反查。 */
async function traceDeliveryChain(user, criteria = {}) {
    const tenant = await assertTenantContext(user);
    const filters = [];
    const params = [tenant.tenantId];
    if (criteria.runId) { filters.push('e.run_id = ?'); params.push(String(criteria.runId)); }
    if (criteria.contentDigest) { filters.push('e.content_digest = ?'); params.push(String(criteria.contentDigest).toLowerCase()); }
    if (criteria.pathHint) { filters.push('e.path_hint LIKE ?'); params.push(`%${String(criteria.pathHint).slice(0, 100)}%`); }
    if (criteria.intentId) { filters.push('e.intent_id = ?'); params.push(Number.parseInt(criteria.intentId, 10) || 0); }
    if (!filters.length) throw deliveryError('反查必须提供 run_id、内容摘要、文件名提示或意图 ID 之一。');
    const limit = Math.max(1, Math.min(Number.parseInt(criteria.limit, 10) || 100, 500));
    params.push(limit);
    return await query(`
        SELECT e.id, e.event_type, e.actor_type, e.actor_id, e.channel, e.device_id, e.path_hint,
               e.content_digest, e.decision_reason, e.created_at,
               e.intent_id, e.rendition_id, e.run_id, e.tool_call_id,
               r.format, r.renderer_version, r.ir_digest, r.artifact_id
        FROM agent_artifact_delivery_events e
        LEFT JOIN agent_artifact_renditions r ON r.id = e.rendition_id
        WHERE e.tenant_id = ? AND (${filters.join(' OR ')})
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT ?
    `, params);
}

module.exports = {
    listDeliveryIntents,
    recordDeliveryEvent,
    traceDeliveryChain
};
