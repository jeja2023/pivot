'use strict';

const { executeWorkflowInput } = require('./agent-tools-workflow-nodes');
const { resolveDagTemplateReference, resolveDagNodeInput } = require('./agent-dag-utils');
const { references } = require('../../client/chat/dag-definition');

// 预检、保存和接纳均使用本次解析出的发布版，缺少必要输入时禁止入队。
function scheduleInputs(spec, supplied = {}) {
    require('./workflow-tool-scope').assertWorkflowTools(spec, 'unattended_schedule');
    const inputs = { ...supplied };
    const states = new Map();
    try {
        for (const node of spec.nodes.filter(item => item.tool === 'workflow.input')) {
            const result = executeWorkflowInput(node.input, { dagInputs: inputs });
            states.set(node.id, { output: result });
            if (result.supplied || node.input.defaultValue !== undefined) inputs[result.name] = result.value;
        }
        for (const node of spec.nodes) {
            const isPilot = node.tool === 'analysis.monthlySummary';
            if ((isPilot || /^mcp\.\d+\.data\.monthly_summary$/.test(node.tool)) && !node.when &&
                references(node.input).every(ref => ref.nodeId ? states.has(ref.nodeId) : /^(?:run\.)?inputs?\./.test(ref.expression))) {
                const values = resolveDagNodeInput(node, { inputs, states, nodeMap: new Map(spec.nodes.map(item => [item.id, item])) });
                if (isPilot) require('./data-analysis/monthly-tabular-tool').validateInput(values);
                else require('./monthly-summary').monthlySummary(values);
            }
            if (node.tool === 'workflow.template' && ['keep', 'empty'].includes(node.input?.missingVariable)) continue;
            for (const { expression } of references(node.input || {})) {
                if (!/^(?:run\.)?inputs?\./.test(expression)) continue;
                if (resolveDagTemplateReference(expression, { inputs }) === undefined) {
                    throw new Error('缺少发布版引用的输入 ' + expression);
                }
            }
        }
    } catch (error) {
        throw Object.assign(new Error(error.message + '，请编辑计划并核对发布版参数。'), { code: 'SCHEDULE_INPUT_INVALID', status: 422 });
    }
    return require('./agent-workflows').normalizeDagRunInputs(inputs);
}

function normalizeFollowDatasetInput(value) {
    if (value == null || value === '') return '';
    if (typeof value !== 'string' || !/^[\w-]{1,80}$/.test(value) || ['__proto__', 'constructor', 'prototype'].includes(value)) {
        throw Object.assign(new Error('计划选择的数据集参数无效。'), { status: 422, code: 'SCHEDULE_INPUT_INVALID' });
    }
    return value;
}

async function resolveScheduledInputs(spec, supplied, user, followDatasetInput) {
    const name = normalizeFollowDatasetInput(followDatasetInput);
    if (!name) return scheduleInputs(spec, supplied);
    const candidate = Object.hasOwn(supplied || {}, name) ? supplied[name] : null;
    const inputNodes = new Set(spec.nodes.filter(node => node.tool === 'workflow.input' && !node.when && node.input?.type === 'object'
        && node.input.name === name).map(node => node.id));
    const usesInput = spec.nodes.some(node => {
        if (node.tool !== 'analysis.monthlySummary' || node.when) return false;
        const expr = /^\s*{{\s*([^{}]+?)\s*}}\s*$/.exec(node.input?.source)?.[1] || '';
        const direct = /^(?:run\.)?inputs?\.([\w-]+)$/.exec(expr);
        const fromNode = /^nodes\.([\w-]+)\.output\.value$/.exec(expr);
        return direct?.[1] === name || (fromNode && inputNodes.has(fromNode[1]));
    });
    if (!usesInput || !candidate?.datasetRef) {
        throw Object.assign(new Error('只有发布版直接使用的数据集参数可以跟随版本，请重新编辑计划。'), { status: 422, code: 'SCHEDULE_INPUT_INVALID' });
    }
    const reference = require('./data-analysis/tabular-reference').normalizeTabularRef(candidate);
    const { getDatasetForUser, serializeDataset } = require('./data-analysis/shared');
    const dataset = serializeDataset(await getDatasetForUser(user, reference.id));
    const fixed = { version: 1, datasetRef: { id: reference.id, version: dataset.sourceVersion, fields: reference.mapping } };
    return scheduleInputs(spec, { ...supplied, [name]: fixed });
}

async function assertWorkflowTabularSources(spec, supplied, user) {
    const monthly = spec?.nodes?.filter(node => node.tool === 'analysis.monthlySummary' && !node.when) || [];
    if (!monthly.length) return;
    const nodeMap = new Map(spec.nodes.map(node => [node.id, node]));
    const inputNodes = spec.nodes.filter(node => node.tool === 'workflow.input' && !node.when);
    for (const node of monthly) {
        const refs = references(node.input || {});
        if (refs.some(ref => ref.nodeId ? nodeMap.get(ref.nodeId)?.tool !== 'workflow.input' || nodeMap.get(ref.nodeId)?.when
            : !/^(?:run\.)?inputs?\./.test(ref.expression))) continue;
        const inputs = { ...supplied }, states = new Map();
        for (const source of inputNodes) {
            if (!refs.some(ref => ref.nodeId === source.id || ref.expression.replace(/^(?:run\.)?inputs?\./, '').split(/[.?]/)[0].trim() === source.input?.name)) continue;
            const result = executeWorkflowInput(source.input, { dagInputs: inputs });
            states.set(source.id, { output: result });
            if (result.supplied || source.input.defaultValue !== undefined) inputs[result.name] = result.value;
        }
        const resolved = resolveDagNodeInput(node, { inputs, states, nodeMap });
        const source = require('./data-analysis/monthly-tabular-tool').validateInput(resolved);
        await require('./data-analysis/tabular-reference').assertTabularReferenceAccess(user, source);
    }
}

module.exports = { assertWorkflowTabularSources, normalizeFollowDatasetInput, resolveScheduledInputs };
