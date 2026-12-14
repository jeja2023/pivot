const { query, queryOne, execute } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { normalizeStrategy: normalizeRouterStrategy } = require('./model-router');
const { normalizeDagInputsPayload } = require('./agent-workflows');
const { getRunnableModelForUserAsync, getUserRunnableModelsAsync } = require('./models');
const {
    normalizeAgentGoal,
    normalizeOptionalMaxSteps,
    normalizeRunMode,
    normalizeToolPolicy,
    normalizeApprovalPolicy,
    normalizePositiveInt,
    serializeContextConfig,
    normalizeDagSpec,
    serializeToolAllowlist
} = require('./agent-validators');
const { isSuperAdmin } = require('../permissions');

function assertTemplateAccess(template, user, write = false) {
    if (!template || template.deleted_at) return false;
    if (template.user_id === user.id) return true;
    if (write) return false;
    if (template.scope !== 'shared') return false;
    const allowedUnits = String(template.allowed_units || '').split(',').map(item => item.trim()).filter(Boolean);
    return allowedUnits.length === 0 || allowedUnits.includes(user.unit || '');
}

async function normalizeTemplatePayload(body = {}, user = {}, previous = null) {
    const name = String(body.name || '').trim().slice(0, 80);
    const goalTemplate = normalizeAgentGoal(body.goalTemplate ?? body.goal_template ?? body.goal);
    if (!name) throw Object.assign(new Error('请填写模板名称。'), { status: 400 });
    const shared = body.scope === 'shared' && isSuperAdmin(user);
    const runMode = normalizeRunMode(body.runMode || body.run_mode);
    const dagSpec = runMode === 'dag' ? normalizeDagSpec(body.dagSpec || body.dag_spec || {}) : { nodes: [] };
    const workflowId = body.workflowId || body.workflow_id || null;
    const requested = body.modelId !== undefined ? body.modelId : body.model_id !== undefined ? body.model_id : previous?.model_id;
    const modelId = requested == null || requested === '' ? null : Number(requested);
    if (modelId !== null) {
        const model = ['string', 'number'].includes(typeof requested) && Number.isSafeInteger(modelId) && modelId > 0
            ? await getRunnableModelForUserAsync(modelId, user) : null;
        if (!model || model.id !== modelId || model.type === 'embedding' || model.secret_error) {
            throw Object.assign(new Error('模板所选模型不可用，请重新选择模型。'), { status: 400, code: 'AGENT_TEMPLATE_MODEL_UNAVAILABLE' });
        }
    }
    return {
        name,
        scope: shared ? 'shared' : 'personal',
        description: String(body.description || '').trim().slice(0, 300),
        goalTemplate,
        modelId,
        runMode,
        toolPolicy: normalizeToolPolicy(body.toolPolicy || body.tool_policy),
        toolAllowlist: serializeToolAllowlist(body.toolAllowlist || body.tool_allowlist),
        approvalPolicy: normalizeApprovalPolicy(body.approvalPolicy || body.approval_policy),
        maxSteps: normalizeOptionalMaxSteps(body.maxSteps ?? body.max_steps),
        maxTokenBudget: normalizePositiveInt(body.maxTokenBudget || body.max_token_budget, 0, 0, 10000000),
        retryLimit: normalizePositiveInt(body.retryLimit ?? body.retry_limit ?? previous?.retry_limit, 1, 0, 5),
        contextConfig: serializeContextConfig(body.contextConfig || body.context_config),
        allowedUnits: shared ? String(body.allowedUnits || body.allowed_units || '').trim().slice(0, 500) : '',
        modelRouter: normalizeRouterStrategy(body.modelRouter || body.model_router || previous?.model_router),
        dagSpec: runMode === 'dag' && dagSpec.nodes.length ? JSON.stringify(dagSpec) : '',
        dagInputs: runMode === 'dag' ? JSON.stringify(normalizeDagInputsPayload(body.dagInputs || body.dag_inputs || {})) : '',
        workflowId: runMode === 'dag' && workflowId ? Number.parseInt(workflowId, 10) || null : null,
        workflowVersion: runMode === 'dag' ? String(body.workflowVersion || body.workflow_version || '').trim().slice(0, 40) : ''
    };
}

async function listAgentTemplates(user) {
    const rows = await query(`
        SELECT *
        FROM agent_templates
        WHERE deleted_at IS NULL
          AND (user_id = ? OR scope = 'shared')
        ORDER BY scope DESC, updated_at DESC, id DESC
        LIMIT 100
    `, [user.id]);
    const visible = rows.filter(template => assertTemplateAccess(template, user, false));
    if (!visible.some(template => template.model_id != null)) return visible;
    const models = await getUserRunnableModelsAsync(user);
    const selectable = new Set(models.filter(model => model.type !== 'embedding').map(model => model.id));
    return visible.map(template => template.model_id == null || selectable.has(template.model_id)
        ? template : { ...template, model_id: null, model_unavailable: true });
}

async function createAgentTemplate(user, body = {}) {
    const data = await normalizeTemplatePayload(body, user);
    const now = getBeijingTimestamp();
    const row = await queryOne(`
        INSERT INTO agent_templates (
            user_id, scope, name, description, goal_template, run_mode, tool_policy, tool_allowlist,
            approval_policy, max_steps, max_token_budget, retry_limit, context_config, allowed_units,
            model_router, dag_spec, dag_inputs, workflow_id, workflow_version, model_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING id
    `, [
        user.id, data.scope, data.name, data.description, data.goalTemplate, data.runMode,
        data.toolPolicy, data.toolAllowlist, data.approvalPolicy, data.maxSteps,
        data.maxTokenBudget, data.retryLimit, data.contextConfig, data.allowedUnits,
        data.modelRouter, data.dagSpec, data.dagInputs, data.workflowId, data.workflowVersion, data.modelId, now, now
    ]);
    return await queryOne('SELECT * FROM agent_templates WHERE id = ?', [row?.id]);
}

async function updateAgentTemplate(templateId, user, body = {}) {
    const template = await queryOne('SELECT * FROM agent_templates WHERE id = ?', [templateId]);
    if (!assertTemplateAccess(template, user, true)) return null;
    const data = await normalizeTemplatePayload(body, user, template);
    await execute(`
        UPDATE agent_templates
        SET scope = ?, name = ?, description = ?, goal_template = ?, run_mode = ?, tool_policy = ?,
            tool_allowlist = ?, approval_policy = ?, max_steps = ?, max_token_budget = ?, retry_limit = ?,
            context_config = ?, allowed_units = ?, model_router = ?, dag_spec = ?, dag_inputs = ?,
            workflow_id = ?, workflow_version = ?, model_id = ?, updated_at = ?
        WHERE id = ?
    `, [
        data.scope, data.name, data.description, data.goalTemplate, data.runMode, data.toolPolicy,
        data.toolAllowlist, data.approvalPolicy, data.maxSteps, data.maxTokenBudget, data.retryLimit,
        data.contextConfig, data.allowedUnits, data.modelRouter, data.dagSpec, data.dagInputs,
        data.workflowId, data.workflowVersion, data.modelId, getBeijingTimestamp(), templateId
    ]);
    return await queryOne('SELECT * FROM agent_templates WHERE id = ?', [templateId]);
}

async function deleteAgentTemplate(templateId, user) {
    const template = await queryOne('SELECT * FROM agent_templates WHERE id = ?', [templateId]);
    if (!assertTemplateAccess(template, user, true)) return null;
    const now = getBeijingTimestamp();
    await execute('UPDATE agent_templates SET deleted_at = ?, updated_at = ? WHERE id = ?', [now, now, templateId]);
    return { ...template, deleted_at: now };
}

module.exports = {
    assertTemplateAccess,
    createAgentTemplate,
    deleteAgentTemplate,
    listAgentTemplates,
    updateAgentTemplate
};
