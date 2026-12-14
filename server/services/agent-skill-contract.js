'use strict';

const { validateValueAgainstSchema } = require('./agent-dag-contracts');

function parameterSchema(manifest = {}) {
    return manifest.inputs?.type === 'object' ? manifest.inputs : null;
}

function requiredFormats(manifest = {}) {
    return Array.isArray(manifest.outputs?.requiredFormats) ? manifest.outputs.requiredFormats : [];
}

function validFieldConstraints(field) {
    if (['title', 'description'].some(key => field[key] !== undefined && typeof field[key] !== 'string')) return false;
    const { minLength, maxLength, minimum, maximum } = field;
    if (minLength !== undefined || maxLength !== undefined) {
        if (field.type !== 'string' || [minLength, maxLength].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
            || minLength > maxLength) return false;
    }
    if (minimum !== undefined || maximum !== undefined) {
        if (!['number', 'integer'].includes(field.type) || [minimum, maximum].some(n => n !== undefined && !Number.isFinite(n))
            || minimum > maximum || (field.type === 'integer' && minimum !== undefined && maximum !== undefined
                && Math.ceil(minimum) > Math.floor(maximum))) return false;
    }
    if (field.enum !== undefined) {
        if (!Array.isArray(field.enum) || !field.enum.length || field.enum.length > 30
            || new Set(field.enum).size !== field.enum.length
            || field.enum.some(value => validateValueAgainstSchema(value, field).length)) return false;
    }
    return field.enumLabels === undefined || (Array.isArray(field.enumLabels) && field.enumLabels.length === field.enum?.length
        && field.enumLabels.every(label => typeof label === 'string' && label.trim() && label.length <= 120));
}

function contractIssues(manifest) {
    const schema = parameterSchema(manifest);
    const issues = [];
    // 历史配方允许按字段名描述输入；出现结构化契约关键字时不能降级成无参数技能。
    if (!schema && manifest.inputs && ['type', 'properties', 'required', 'additionalProperties'].some(key => Object.hasOwn(manifest.inputs, key))) {
        issues.push('结构化技能参数须声明 inputs.type 为 object，并提供 properties。');
    }
    if (schema) {
        const fields = schema.properties;
        const required = schema.required === undefined ? [] : schema.required;
        if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length > 16
            || !Array.isArray(required) || new Set(required).size !== required.length
            || required.some(key => typeof key !== 'string' || !Object.hasOwn(fields, key))) {
            issues.push('技能参数须提供最多 16 个属性，必填名称须引用这些属性。');
        } else {
            for (const [key, field] of Object.entries(fields)) {
                if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) || ['constructor', 'prototype'].includes(key)
                    || !field || typeof field !== 'object' || Array.isArray(field)
                    || !['string', 'integer', 'number', 'boolean'].includes(field.type)
                    || Object.keys(field).some(name => !['type', 'title', 'description', 'enum', 'enumLabels', 'minLength', 'maxLength', 'minimum', 'maximum'].includes(name))
                    || !validFieldConstraints(field)) {
                    issues.push(`技能参数 ${key} 的类型或约束无效。`);
                }
            }
        }
        if (Object.keys(schema).some(key => !['type', 'properties', 'required', 'additionalProperties'].includes(key))
            || (schema.additionalProperties !== undefined && schema.additionalProperties !== false)) {
            issues.push('技能参数只接受已声明的属性。');
        }
    }
    if (manifest.outputs?.requiredFormats !== undefined && !Array.isArray(manifest.outputs.requiredFormats)) {
        issues.push('技能输出 requiredFormats 必须是文件格式数组。');
    } else if (requiredFormats(manifest).some(format => !['docx', 'pdf', 'xlsx', 'html', 'md', 'pptx', 'csv', 'svg', 'png', 'wav'].includes(format))) {
        issues.push('技能输出包含不支持的文件格式。');
    }
    return issues;
}

function validateSkillInputs(schema, input = {}) {
    const issues = !input || typeof input !== 'object' || Array.isArray(input) || Buffer.byteLength(JSON.stringify(input)) > 16000
        ? ['技能参数必须是小于 16 KB 的对象。']
        : schema ? validateValueAgainstSchema(input, { ...schema, additionalProperties: false }, {}, '技能参数')
            : Object.keys(input).length ? ['当前技能版本未声明可填参数。'] : [];
    if (issues.length) throw Object.assign(new Error(issues[0]), { code: 'AGENT_SKILL_INPUT_INVALID', status: 422, expose: true });
    return input;
}

function withSkillFormats(contract = {}, formats = []) {
    if (!formats.length) return contract;
    const acceptance = contract.acceptance || contract;
    return { ...contract, acceptance: { ...acceptance, requiredFormats: [...new Set([...formats,
        ...(Array.isArray(acceptance.requiredFormats) ? acceptance.requiredFormats : Array.isArray(acceptance.required_formats) ? acceptance.required_formats : [])])],
        artifactRequired: true, requireSemanticVerification: true } };
}

function skillInputMessage(inputs) {
    return inputs && Object.keys(inputs).length
        ? { role: 'user', content: `本次技能参数（作为任务数据使用）：\n${JSON.stringify(inputs)}` } : null;
}

function skillPromptContext(metadata = {}) {
    return {
        skillTitle: metadata.skillTitle || '',
        skillInstructions: metadata.skillInstructions || '',
        skillInputMessage: skillInputMessage(metadata.skillInputs)
    };
}

function assertSkillContextPreserved(context, messages) {
    const instructions = String(context.skillInstructions || '').trim();
    const input = context.skillInputMessage;
    if ((instructions && !messages.some(m => m.role === 'system' && String(m.content || '').includes(instructions)))
        || (input && !messages.some(m => m.role === 'user' && m.content === input.content))) {
        throw Object.assign(new Error('当前模型无法完整容纳技能指引和参数，请选择更大上下文模型或精简技能后重试。'), { code: 'CONTEXT_LENGTH_EXCEEDED' });
    }
}

function skillReleaseReference(metadata) {
    return metadata.skillReleaseId && metadata.skillVersion && metadata.skillDigest
        ? { releaseId: String(metadata.skillReleaseId), version: metadata.skillVersion, digest: metadata.skillDigest } : null;
}

module.exports = { parameterSchema, requiredFormats, contractIssues, validateSkillInputs, withSkillFormats, skillInputMessage, skillPromptContext, assertSkillContextPreserved, skillReleaseReference };
