const { readTypedEnv } = require('../config/env-registry');
const { capabilityEvidence } = require('./model-capability-evidence');
const { AUTHORING_CAPABILITIES, PLANNING_CAPABILITIES, workflowModelCapabilities } = require('../../client/chat/dag-definition');
const { getUserRunnableModelsAsync } = require('./models');
const { normalizeStrategy } = require('./model-router');
const FLAGS = {
    authoring: 'PIVOT_MODEL_GATE_AUTHORING',
    workflow: 'PIVOT_MODEL_GATE_WORKFLOW',
    planning: 'PIVOT_MODEL_GATE_PLANNING'
};

function modelGateEnabled(scenario) {
    return readTypedEnv(FLAGS[scenario]) === true;
}

function missingModelCapabilities(model, required) {
    if (!model) return [];
    return capabilityEvidence(model).items.filter(item => required.includes(item.capability) && item.status !== 'passed');
}

function modelGateIssue(model, required, title) {
    const missing = missingModelCapabilities(model, required);
    if (!missing.length) return '';
    return `${title}的模型缺少有效评测证据（${missing.map(item => item.label).join('、')}）。请选择符合条件的模型，或在模型设置中验证后重试。`;
}

function assertModelCapabilities(scenario, model, required, title) {
    if (!modelGateEnabled(scenario)) return;
    assertNoCapabilityIssue(model?.secret_error || (!model && '当前账号没有可用模型。') || modelGateIssue(model, required, title));
}

function assertNoCapabilityIssue(issue) {
    if (issue) throw Object.assign(new Error(issue), { status: 409, code: 'MODEL_CAPABILITY_REQUIRED' });
}

function isPlanningModelEligible(model) {
    return Boolean(model && !model.secret_error && !missingModelCapabilities(model, PLANNING_CAPABILITIES).length);
}

async function planningModelAdmissionIssue(user, model, strategy, title = '自主规划') {
    if (normalizeStrategy(strategy) === 'fixed') {
        return model?.secret_error || (!model && '当前账号没有可用模型。') || modelGateIssue(model, PLANNING_CAPABILITIES, title);
    }
    const candidates = await getUserRunnableModelsAsync(user, { forExecution: true });
    if (candidates.some(isPlanningModelEligible)) return '';
    return `${title}没有可供自动路由的已验证模型。请先在模型设置中完成中文问答、JSON 结构化输出和多步业务规划评测。`;
}

async function assertPlanningModelAdmission(user, model, strategy, title) {
    if (modelGateEnabled('planning')) assertNoCapabilityIssue(await planningModelAdmissionIssue(user, model, strategy, title));
}

module.exports = {
    AUTHORING_CAPABILITIES, PLANNING_CAPABILITIES, modelGateEnabled, workflowModelCapabilities,
    missingModelCapabilities, modelGateIssue, assertModelCapabilities, isPlanningModelEligible, planningModelAdmissionIssue, assertPlanningModelAdmission
};
