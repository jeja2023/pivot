'use strict';

const { query, execute, queryOne } = require('../../db/client');
const { assertTenantContext } = require('../agent-tenant-context');
const { logger } = require('../../logger');

// 仅登记阶段和统计维度。重复提交沿用确认稿标识，首次齐稿、首次交付时间只写一次。
async function recordTrialOutcome(user, tenantId, trial) {
    try {
        await execute('INSERT INTO presentation_production_trials AS t (tenant_id,user_id,trial_id,path,template_kind,pages,material_kind,'
            + 'submitted_at,confirmed_at,draft_at,delivered_at,stage,outcome,tokens) VALUES (?,?,?,?,?,?,?,COALESCE(?::timestamptz,NOW()),'
            + '?::timestamptz,?::timestamptz,?::timestamptz,?,?,?) '
            + 'ON CONFLICT(tenant_id,user_id,trial_id,path) DO UPDATE SET draft_at=COALESCE(t.draft_at,excluded.draft_at),'
            + 'delivered_at=COALESCE(t.delivered_at,excluded.delivered_at),stage=excluded.stage,'
            + "outcome=CASE WHEN t.delivered_at IS NOT NULL AND excluded.outcome='working' THEN t.outcome ELSE excluded.outcome END,tokens=COALESCE(excluded.tokens,t.tokens)",
        [tenantId, user.id, trial.id, trial.path, trial.kind, trial.pages, trial.material, trial.submittedAt || null, trial.confirmedAt || null,
            trial.draft || null, trial.delivered || null, trial.stage, trial.outcome, trial.tokens ?? null]);
    } catch (error) { logger.warn({ code: error.code }, '演示制作统计未能登记'); }
}

function materialKind(materials) {
    if (!materials?.length) return 'topic';
    return materials.some(item => item.type === 'file' || /\.(?:pdf|docx?|txt|md)$/iu.test(item.title)) ? 'file' : 'text';
}

function outline(user, tenantId, row, stage, outcome, tokens) {
    const body = row.input_request.request;
    return recordTrialOutcome(user, tenantId, { id: row.id, path: 'outline', kind: body.guidedOutline ? 'guided' : 'standard',
        pages: body.pageCount, material: materialKind(body.materials), stage, outcome, submittedAt: row.created_at, tokens });
}

async function delivery(user, tenantId, request, stage, outcome, result = {}) {
    try {
        let planId = request.planId;
        if (!planId && request.draftId) {
            const found = await queryOne("SELECT generation_json->'native'->>'planId' AS id FROM presentation_documents WHERE tenant_id=? AND owner_user_id=? AND client_id=?", [tenantId, user.id, request.draftId]);
            planId = found?.id;
        }
        if (!planId) return;
        const row = await queryOne("SELECT result_json FROM tool_tasks WHERE id=? AND user_id=? AND tenant_id=? AND tool_name='presentation.outline_plan'", [planId, user.id, tenantId]);
        const plan = row?.result_json;
        if (!plan) return;
        const source = plan.outlineJobId && await queryOne("SELECT submitted_at,tokens FROM presentation_production_trials WHERE tenant_id=? AND user_id=? AND trial_id=? AND path='outline'", [tenantId, user.id, plan.outlineJobId]);
        const master = request.master === true;
        const delivered = master ? result.delivered && new Date().toISOString()
            : result.files?.find(file => file.status === 'ready' && file.format === 'pptx')?.checkedAt;
        const kind = master ? 'master' : require('./presentation-templates').getBuiltInTemplate(request.templateId || plan.standardTemplateId) ? 'builtin' : 'organization';
        await recordTrialOutcome(user, tenantId, { id: planId, path: master ? 'master' : 'native', kind, pages: plan.pages.length, material: materialKind(plan.materials),
            stage, outcome, confirmedAt: plan.approvedAt, submittedAt: source?.submitted_at || plan.approvedAt,
            tokens: source?.tokens == null ? null : Number(source.tokens) + Number(result.usedTokens || 0),
            draft: master ? delivered : result.completedAt, delivered: !plan.issues?.length && delivered });
    } catch (error) { logger.warn({ code: error.code }, '演示制作统计缺少任务记录'); }
}

async function cancel(user, tenantId, id) {
    const row = await queryOne("SELECT input_request FROM tool_tasks WHERE id=? AND tenant_id=? AND user_id=? AND tool_name='presentation.delivery_job'", [id, tenantId, user.id]);
    if (row) await delivery(user, tenantId, row.input_request.request, 'cancel', 'cancelled');
}

async function summary(user) {
    const { tenantId } = await assertTenantContext(user);
    return query("SELECT path,template_kind,pages,material_kind,stage,outcome,count(*) AS samples,"
        + "count(*) FILTER(WHERE confirmed_at IS NOT NULL AND outcome NOT IN ('unsupported','cancelled','confirm')) AS eligible,"
        + "count(draft_at) FILTER(WHERE outcome NOT IN ('unsupported','cancelled','confirm')) AS drafts,"
        + "count(delivered_at) FILTER(WHERE outcome NOT IN ('unsupported','cancelled','confirm')) AS deliveries,"
        + 'percentile_cont(ARRAY[0.5,0.95]) WITHIN GROUP (ORDER BY extract(epoch FROM draft_at-confirmed_at)) AS draft_seconds,'
        + 'percentile_cont(ARRAY[0.5,0.95]) WITHIN GROUP (ORDER BY extract(epoch FROM delivered_at-confirmed_at)) AS delivery_seconds,'
        + 'percentile_cont(ARRAY[0.5,0.95]) WITHIN GROUP (ORDER BY extract(epoch FROM delivered_at-submitted_at)) AS total_seconds,'
        + 'avg(tokens) AS mean_tokens,avg(jsonb_array_length(edited_pages)) AS mean_edited_pages FROM presentation_production_trials '
        + 'WHERE tenant_id=? GROUP BY path,template_kind,pages,material_kind,stage,outcome', [tenantId]);
}

module.exports = { outline, delivery, cancel, summary };
