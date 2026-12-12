'use strict';

const { executeWorkflowInput } = require('./agent-tools-workflow-nodes');
const { resolveDagTemplateReference } = require('./agent-dag-utils');
const { references } = require('../../client/chat/dag-definition');

// 预检、保存和接纳均使用本次解析出的发布版，缺少必要输入时禁止入队。
function scheduleInputs(spec, supplied = {}) {
    const inputs = { ...supplied };
    try {
        for (const node of spec.nodes.filter(item => item.tool === 'workflow.input')) {
            const result = executeWorkflowInput(node.input, { dagInputs: inputs });
            if (result.supplied || node.input.defaultValue !== undefined) inputs[result.name] = result.value;
        }
        for (const node of spec.nodes) {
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
    return inputs;
}

module.exports = { scheduleInputs };
