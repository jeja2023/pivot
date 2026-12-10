'use strict';

const { validateValueAgainstSchema } = require('./agent-dag-contracts');

function parameterSchema(manifest = {}) {
    return manifest.inputs?.type === 'object' ? manifest.inputs : null;
}

function requiredFormats(manifest = {}) {
    return Array.isArray(manifest.outputs?.requiredFormats) ? manifest.outputs.requiredFormats : [];
}

function contractIssues(manifest) {
    const schema = parameterSchema(manifest);
    const issues = [];
    if (schema) {
        const fields = schema.properties;
        const required = schema.required ?? [];
        if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length > 16
            || !Array.isArray(required) || required.some(key => !Object.hasOwn(fields, key))) {
            issues.push('技能参数须提供最多 16 个属性，必填名称须引用这些属性。');
        } else {
            for (const [key, field] of Object.entries(fields)) {
                if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) || ['constructor', 'prototype'].includes(key)
                    || !field || typeof field !== 'object' || Array.isArray(field)
                    || !['string', 'integer', 'number', 'boolean'].includes(field.type)
                    || Object.keys(field).some(name => !['type', 'title', 'description', 'enum', 'enumLabels', 'minLength', 'maxLength', 'minimum', 'maximum'].includes(name))
                    || (field.enum !== undefined && (!Array.isArray(field.enum) || !field.enum.length || field.enum.length > 30
                        || field.enum.some(value => validateValueAgainstSchema(value, { type: field.type }).length)))
                    || (field.enumLabels !== undefined && (!Array.isArray(field.enum) || !Array.isArray(field.enumLabels) || field.enumLabels.length !== field.enum.length
                        || field.enumLabels.some(label => typeof label !== 'string' || !label.trim() || label.length > 120)))) {
                    issues.push(`技能参数 ${key} 的类型或约束无效。`);
                }
            }
        }
        if (Object.keys(schema).some(key => !['type', 'properties', 'required', 'additionalProperties'].includes(key))
            || (schema.additionalProperties !== undefined && schema.additionalProperties !== false)) {
            issues.push('技能参数只接受已声明的属性。');
        }
    }
    if (requiredFormats(manifest).some(format => !['docx', 'pdf', 'xlsx', 'html', 'md', 'pptx', 'csv', 'svg', 'png', 'wav'].includes(format))) {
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

function skillReleaseReference(metadata) {
    return metadata.skillReleaseId && metadata.skillVersion && metadata.skillDigest
        ? { releaseId: String(metadata.skillReleaseId), version: metadata.skillVersion, digest: metadata.skillDigest } : null;
}

module.exports = { parameterSchema, requiredFormats, contractIssues, validateSkillInputs, withSkillFormats, skillInputMessage, skillReleaseReference };
