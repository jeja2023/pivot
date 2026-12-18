'use strict';

const { query, queryOne, transaction, execute } = require('../db/client');
const { getAuditActionFilterValues, localizeAuditLogRow } = require('../audit-actions');
const { backgroundCodes } = require('../audit-routes');
const { isSuperAdmin } = require('../permissions');
const { normalizePage, normalizeLimit } = require('../http');

// 仅纳入入口和例行查阅。导出、查看密钥及查阅其他用户的内容仍属于重点操作。
const accessCodes = [
    'settings.visit', 'app.visit', 'audit.read', 'audit.api.read',
    'POST /api/admin/settings/visits', 'POST /api/apps/:appId/visits', 'GET /api/admin/logs',
    'GET /api/stats/api-call-logs', 'GET /api/stats/monitor-summary', 'GET /api/stats/ops-summary',
    'GET /api/stats/usage', 'GET /api/stats/details', 'GET /api/stats/report'
];
const legacyAccessActions = ['访问系统设置', '访问应用', '查阅审计日志', '查阅接口调用记录', '查阅接口调用日志',
    '查阅系统监控', '查阅数据概览', '查阅用量统计', '查阅用量明细', '查阅用量报表'];

const projections = {
    audit: `SELECT id,user_id,action,details,ip_address,"timestamp",audit_meta,delivery_id FROM audit_logs`,
    analysis: `SELECT id::text,user_id,'分析审计',action,NULL::text,created_at,
        jsonb_build_object('module','analysis','source','analysis','code',action,'runId',run_id,
            'objectType','analysis_model','objectId',model_id,'operationId',run_id,'reason',NULLIF(error_code,''),
            'result',CASE WHEN outcome IN ('success','succeeded','allowed') THEN 'success'
                WHEN outcome IN ('cancelled','canceled') THEN 'cancelled'
                WHEN outcome IN ('retry_wait','pending','cancelling') THEN 'pending'
                WHEN outcome IN ('queued','running') THEN 'accepted'
                WHEN outcome IN ('error','failed','failure') THEN 'failed' WHEN outcome IN ('blocked','denied') THEN 'denied'
                ELSE 'unknown' END),NULL::text FROM analysis_audit_events`,
    tools: `SELECT t.id::text,r.user_id,'任务工具调用',t.tool_name,NULL::text,t.created_at,
        jsonb_build_object('module','tool','source','worker','runId',t.run_id,'operationId',t.run_id,
            'objectType','agent_tool_calls','objectId',t.id,'attempt',t.attempt,'durationMs',t.duration_ms,
            'reason',NULLIF(t.error_category,''),'result',CASE WHEN t.policy_decision IN ('deny','denied') THEN 'denied'
                WHEN t.status IN ('success','completed','succeeded') THEN 'success'
                WHEN t.status IN ('error','failed') THEN 'failed' ELSE 'unknown' END),NULL::text
        FROM agent_tool_calls t JOIN agent_runs r ON r.id=t.run_id`,
    agent: `SELECT id,user_id,'任务事件',event_type,NULL::text,created_at,
        jsonb_build_object('module','agent','source','worker','code',event_type,'runId',run_id,
            'objectType','agent_runs','objectId',run_id,'operationId',run_id,'requestId',payload->>'requestId'),NULL::text FROM agent_events`,
    delivery: `SELECT e.id,i.requested_by,
        CASE e.event_type WHEN 'delivered' THEN '确认文件交付' WHEN 'intent_created' THEN '创建产物交付意图'
            WHEN 'claimed' THEN '领取交付任务' WHEN 'failed' THEN '文件交付失败' WHEN 'retry_wait' THEN '文件交付等待重试'
            WHEN 'cancelled' THEN '取消文件交付' WHEN 'denied' THEN '交付被拒绝' WHEN 'digest_mismatch' THEN '交付摘要校验失败'
            ELSE '文件交付' END,e.event_type,NULL::text,e.created_at,
        jsonb_build_object('module','delivery','source','worker','actorType',e.actor_type,'code',e.event_type,
            'objectType','delivery','objectId',e.intent_id::text,'runId',e.run_id,'operationId',e.run_id,
            'result',CASE e.event_type WHEN 'delivered' THEN 'success' WHEN 'denied' THEN 'denied'
                WHEN 'intent_created' THEN 'accepted' WHEN 'claimed' THEN 'pending'
                WHEN 'retry_wait' THEN 'pending' WHEN 'failed' THEN 'failed'
                WHEN 'cancelled' THEN 'cancelled' WHEN 'digest_mismatch' THEN 'failed' ELSE 'unknown' END),NULL::text
        FROM agent_artifact_delivery_events e LEFT JOIN agent_artifact_delivery_intents i ON i.id=e.intent_id`,
    api: `SELECT id,user_id,'接口调用',concat('模型 ',model_id,' · ',total_tokens,' Token'),ip_address,created_at,
        COALESCE(audit_meta,'{}'::jsonb) || jsonb_build_object('module','model','source','api','objectType','models',
            'objectId',model_id::text,'result',CASE status WHEN 'success' THEN 'success' WHEN 'error' THEN 'failed' ELSE status END),NULL::text FROM api_call_logs`,
    mcp: `SELECT id,user_id,'工具调用',tool_name,NULL::text,created_at,
        COALESCE(audit_meta,'{}'::jsonb) || jsonb_build_object('module','tool','source','mcp','durationMs',duration_ms,
            'objectType','tools','objectId',tool_name,'result',CASE status WHEN 'error' THEN 'failed' ELSE status END),NULL::text FROM mcp_call_logs`,
    usage: `SELECT id,user_id,'模型计量',concat(source,' · ',token_count,' Token'),NULL::text,created_at,
        COALESCE(audit_meta,'{}'::jsonb) || jsonb_build_object('module','model','source','usage','objectType','models',
            'objectId',model_id::text,'result','success'),NULL::text FROM model_usage_events`
};

function invalid() {
    throw Object.assign(new Error('日志筛选条件无效，请核对后重试。'), { status: 400 });
}

function text(value, max = 160) {
    if (value == null) return '';
    if (typeof value !== 'string' || value.length > max || value.includes('\0')) invalid();
    return value.trim();
}

function dates(filters) {
    const start = text(filters.start, 10), end = text(filters.end, 10);
    for (const day of [start, end]) {
        if (day && (!/^[1-9]\d{3}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day))
            || new Date(day).toISOString().slice(0, 10) !== day)) invalid();
    }
    if (start && end && start > end) invalid();
    return { start, end };
}

// 旧版链接读取把附件所属账号和部门写成了查阅人。只在查询时区分归属，保留原始审计记录。
function auditActorSql(alias) {
    const legacyLink = `(${alias}.action='读取附件' AND ${alias}.audit_meta->>'actorType'='link'
        AND ${alias}.audit_meta->>'objectType'='attachments' AND ${alias}.user_id IS NOT NULL)`;
    const userId = `CASE WHEN ${legacyLink} THEN NULL ELSE ${alias}.user_id END`;
    const details = `CASE WHEN ${legacyLink} THEN concat(${alias}.details,'，附件所属用户 ID ',${alias}.user_id,'，查阅账号未知') ELSE ${alias}.details END`;
    const meta = `CASE WHEN ${legacyLink} THEN ${alias}.audit_meta - 'unit' ELSE ${alias}.audit_meta END`;
    // 后台任务的发起人在元数据中，列表和两类导出共用同一个归属规则。
    const join = `LEFT JOIN users u ON u.id = COALESCE(${userId},
        CASE WHEN ${alias}.audit_meta->>'initiatorId' ~ '^[0-9]{1,18}$' THEN (${alias}.audit_meta->>'initiatorId')::bigint END)`;
    return { userId, details, meta, join };
}

function auditQuery(user, filters = {}) {
    const { start, end } = dates(filters);
    const dataset = text(filters.dataset) || 'audit';
    if (dataset !== 'all' && !Object.hasOwn(projections, dataset)) invalid();
    if (dataset !== 'audit' && !isSuperAdmin(user)) throw Object.assign(new Error('仅系统管理员可查询跨业务记录。'), { status: 403 });
    const names = dataset === 'all' ? Object.keys(projections) : [dataset];
    const projected = names.map(name => `SELECT ${dataset === 'all' ?
        'p.id::text AS id,p.user_id,p.action,p.details,p.ip_address,p.timestamp,p.audit_meta,p.delivery_id' : 'p.*'},
        '${name}'::text AS dataset, ${name === 'audit' ? 'p.id' : 'NULL::bigint'} AS audit_id FROM (${projections[name]})
        p(id,user_id,action,details,ip_address,"timestamp",audit_meta,delivery_id)`).join(' UNION ALL ');
    const category = text(filters.category);
    if (category && !['business', 'security', 'access', 'task', 'background', 'runtime', 'unknown'].includes(category)) invalid();
    const view = text(filters.view);
    if (view && !['focus', 'all', 'background'].includes(view)) invalid();
    // 按用途分类。先识别轮询与任务，再区分安全事件、日常访问及业务操作。
    const classified = `SELECT p.*, CASE
        WHEN p.dataset='usage' OR (p.dataset='audit' AND p.audit_meta->>'code'='GET /api/health') THEN 'runtime'
        WHEN p.dataset='audit' AND p.audit_meta->>'code'=ANY(?::text[]) THEN 'background'
        WHEN p.dataset IN ('agent','delivery') OR (p.dataset='audit' AND p.audit_meta->>'source'='worker'
            AND p.audit_meta->>'actorType'='system' AND p.audit_meta->>'objectType' IN
                ('chat_conversation_turns','agent_runs','document_jobs','transcription_jobs','analysis_query_jobs',
                 'audit_export_jobs','agent_artifact_delivery_intents','delivery','schedules')) THEN 'task'
        WHEN p.audit_meta->>'result'='denied' OR p.audit_meta->>'code'='device.grants.changed' OR p.audit_meta->>'code' LIKE '% /api/auth/%'
            OR p.audit_meta->>'httpStatus' IN ('401','403','429') THEN 'security'
        WHEN p.dataset='audit' AND COALESCE(p.audit_meta->>'result','unknown') IN ('success','unknown','')
            AND COALESCE(p.audit_meta->>'httpStatus','') !~ '^[45][0-9]{2}$'
            AND (p.audit_meta->>'code'=ANY(?::text[]) OR (NULLIF(p.audit_meta->>'code','') IS NULL
                AND p.action=ANY(?::text[]))) THEN 'access'
        WHEN p.audit_meta IS NULL OR p.audit_meta='{}'::jsonb THEN 'unknown'
        ELSE 'business' END AS category FROM (${projected}) p`;
    const actor = auditActorSql('l');
    const fields = [], params = [backgroundCodes, accessCodes, legacyAccessActions];
    function add(sql, ...values) { fields.push(sql); params.push(...values); }
    if (view === 'background') add("l.category IN ('background','runtime','task')");
    if (view === 'focus') {
        add(`(l.category IN ('business','security') OR (l.category='task'
            AND l.audit_meta->>'result' IN ('failed','denied','interrupted','partial')))`);
    }
    if (category) add('l.category = ?', category);
    const username = text(filters.username), action = text(filters.action), details = text(filters.details, 256), ip = text(filters.ip);
    const boundary = text(filters.boundary, 22);
    if (boundary) {
        if (!/^\d{1,19}$/.test(boundary) || BigInt(boundary) > 9223372036854775807n) invalid();
        if (dataset === 'audit') add('l.audit_id <= ?::bigint', boundary);
        if (dataset === 'all') add("(l.dataset <> 'audit' OR l.audit_id <= ?::bigint)", boundary);
    }
    if (username) add("COALESCE(NULLIF(u.deleted_username, ''),u.username) ILIKE ?", '%' + username + '%');
    if (action) add('(l.action ILIKE ? OR l.action=ANY(?::text[]))', '%' + action + '%', getAuditActionFilterValues(action));
    if (details) add(`${actor.details} ILIKE ?`, '%' + details + '%');
    if (ip) add('l.ip_address ILIKE ?', '%' + ip + '%');
    if (start) add("l.timestamp >= (?::date::timestamp AT TIME ZONE 'Asia/Shanghai')", start);
    if (end) add("l.timestamp < ((?::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')", end);
    for (const key of ['module', 'source', 'result', 'runId', 'requestId', 'operationId', 'visitId', 'objectId', 'objectType', 'code']) {
        const value = text(filters[key]);
        if (!value) continue;
        if (value === 'unknown' && key === 'result') add("COALESCE(l.audit_meta->>'result','unknown') = 'unknown'");
        else if (key === 'objectType' && ['delivery', 'deliveries', 'agent_artifact_delivery_intents'].includes(value)) {
            add("l.audit_meta->>'objectType' IN ('delivery','deliveries','agent_artifact_delivery_intents')");
        } else add(`l.audit_meta->>'${key}' = ?`, value);
    }
    const from = `FROM (${classified}) l ${actor.join}
        ${fields.length ? 'WHERE ' + fields.join(' AND ') : ''}`;
    const sql = `SELECT l.id,${actor.userId} AS user_id,l.action,${actor.details} AS details,l.ip_address,l.timestamp,
        ${actor.meta} AS audit_meta,l.delivery_id,l.dataset,l.audit_id,l.category,
        COALESCE(NULLIF(u.deleted_username,''),u.username) AS username, u.nickname, u.unit
        ${from} ORDER BY l.timestamp DESC NULLS LAST, l.dataset, l.audit_id DESC, l.id DESC`;
    return { sql, from, params, dataset };
}

async function listAuditRecords(user, filters) {
    const page = normalizePage(filters.page), limit = normalizeLimit(filters.limit, 20, 100);
    if (!Number.isSafeInteger(page * limit)) invalid();
    const boundary = filters.boundary || (await queryOne('SELECT COALESCE(MAX(id),0)::text AS last FROM audit_logs')).last;
    const { sql, from, params } = auditQuery(user, { ...filters, boundary });
    const rows = await query(sql + ' LIMIT ? OFFSET ?', [...params, limit, (page - 1) * limit]);
    const total = await queryOne('SELECT COUNT(*) AS count ' + from, params);
    return { data: rows.map(localizeAuditLogRow), total: Number(total.count), boundary, page, limit };
}

async function readSnapshot(sql, params, consume) {
    return transaction(async trx => {
        await trx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        return readCursor(trx, sql, params, consume);
    });
}

async function readCursor(trx, sql, params, consume) {
    await trx.execute(`DECLARE pivot_audit_rows NO SCROLL CURSOR FOR ${sql}`, params);
    let count = 0;
    for (;;) {
        const rows = await trx.query('FETCH FORWARD 500 FROM pivot_audit_rows');
        if (!rows.length) break;
        await consume(rows);
        count += rows.length;
    }
    await trx.execute('CLOSE pivot_audit_rows');
    return count;
}

async function cleanupTools(days) {
    return execute("DELETE FROM mcp_call_logs WHERE created_at < now() - ?::int * interval '1 day'", [days]);
}

function expireCapture() {
    return execute(`UPDATE api_call_logs SET request_messages='', response_text='', error_message='',
        audit_meta=audit_meta - 'capture' WHERE audit_meta->>'capture'='true' AND created_at < now()-interval '24 hours'`);
}

async function insertAudit(trx, record) {
    await trx.execute(`INSERT INTO audit_logs(user_id,action,details,ip_address,"timestamp",delivery_id,audit_meta)
        VALUES (?,?,?,?,?, ?,?::jsonb)`, [record.userId,record.action,record.details,record.ipAddress,
        record.timestamp,require('node:crypto').randomUUID(),JSON.stringify(record.auditMeta)]);
}

module.exports = { cleanupTools, expireCapture, insertAudit, auditQuery, auditActorSql, listAuditRecords, readSnapshot, readCursor, dates };
