const { normalizeJsonSchema, schemaHasRules } = require('../../client/chat/dag-definition');
const JSON_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const TEMPLATE_RE = /\{\{\s*[^{}]+\s*\}\}/;

function schemaTypes(schema = {}) {
    const raw = Array.isArray(schema.type) ? schema.type : (schema.type ? [schema.type] : []);
    return raw.map(item => String(item || '').trim()).filter(Boolean);
}

function validateJsonSchemaDefinition(schema, path = '契约', issues = [], depth = 0) {
    if (!schemaHasRules(schema)) return issues;
    if (depth > 12) {
        issues.push(`${path} 层级过深，最多支持 12 层。`);
        return issues;
    }
    const types = schemaTypes(schema);
    types.filter(type => !JSON_SCHEMA_TYPES.has(type)).forEach(type => issues.push(`${path}.type 不支持 ${type}。`));
    if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(item => typeof item !== 'string'))) {
        issues.push(`${path}.required 必须是字段名数组。`);
    }
    if (schema.properties !== undefined && (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties))) {
        issues.push(`${path}.properties 必须是对象。`);
    } else if (schema.properties) {
        Object.entries(schema.properties).forEach(([key, child]) => {
            if (!child || typeof child !== 'object' || Array.isArray(child)) issues.push(`${path}.properties.${key} 必须是对象。`);
            else validateJsonSchemaDefinition(child, `${path}.properties.${key}`, issues, depth + 1);
        });
    }
    if (schema.items !== undefined) {
        if (!schema.items || typeof schema.items !== 'object' || Array.isArray(schema.items)) issues.push(`${path}.items 必须是对象。`);
        else validateJsonSchemaDefinition(schema.items, `${path}.items`, issues, depth + 1);
    }
    if (schema.enum !== undefined && !Array.isArray(schema.enum)) issues.push(`${path}.enum 必须是数组。`);
    if (schema.pattern !== undefined) {
        try { new RegExp(schema.pattern); } catch (e) { issues.push(`${path}.pattern 不是有效的正则表达式。`); }
    }
    return issues;
}

function valueMatchesType(value, type) {
    if (type === 'null') return value === null;
    if (type === 'array') return Array.isArray(value);
    if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
    if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
    return typeof value === type;
}

function readableType(types = []) {
    const labels = { object: '对象', array: '数组', string: '文本', number: '数值', integer: '整数', boolean: '布尔值', null: '空值' };
    return types.map(type => labels[type] || type).join('或');
}

function validateValueAgainstSchema(value, schema, options = {}, path = '值', issues = [], depth = 0) {
    if (schema === false) { issues.push(`${path} 不允许提供值。`); return issues; }
    if (!schemaHasRules(schema) || issues.length >= 30) return issues;
    if (depth > 16) { issues.push(`${path} 层级超过校验上限。`); return issues; }
    if (options.allowTemplates && typeof value === 'string' && TEMPLATE_RE.test(value)) return issues;
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
        if (!Array.isArray(schema[key])) continue;
        const branches = schema[key];
        if (!branches.length || branches.length > 50) { issues.push(`${path}.${key} 的分支数量不符合校验限制。`); continue; }
        const passed = branches.map(branch => validateValueAgainstSchema(value, branch, options, path, [], depth + 1).length === 0);
        if ((key === 'allOf' && passed.some(item => !item)) || (key === 'anyOf' && !passed.some(Boolean))
            || (key === 'oneOf' && passed.filter(Boolean).length !== 1)) issues.push(`${path} 不符合 ${key} 组合约束。`);
    }
    if (Object.prototype.hasOwnProperty.call(schema, 'const') && JSON.stringify(schema.const) !== JSON.stringify(value)) issues.push(`${path} 不符合固定值约束。`);
    if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) {
        issues.push(`${path} 不在允许值范围内。`);
        return issues;
    }
    const types = schemaTypes(schema);
    if (types.length && !types.some(type => valueMatchesType(value, type))) {
        issues.push(`${path} 应为${readableType(types)}。`);
        return issues;
    }
    if (typeof value === 'string') {
        if (Number.isFinite(Number(schema.minLength)) && value.length < Number(schema.minLength)) issues.push(`${path} 长度不能少于 ${schema.minLength}。`);
        if (Number.isFinite(Number(schema.maxLength)) && value.length > Number(schema.maxLength)) issues.push(`${path} 长度不能超过 ${schema.maxLength}。`);
        if (schema.pattern) {
            try { if (!new RegExp(schema.pattern).test(value)) issues.push(`${path} 格式不符合约束。`); } catch (e) {}
        }
    }
    if (typeof value === 'number') {
        if (Number.isFinite(Number(schema.minimum)) && value < Number(schema.minimum)) issues.push(`${path} 不能小于 ${schema.minimum}。`);
        if (Number.isFinite(Number(schema.maximum)) && value > Number(schema.maximum)) issues.push(`${path} 不能大于 ${schema.maximum}。`);
    }
    if (Array.isArray(value)) {
        if (Number.isFinite(Number(schema.minItems)) && value.length < Number(schema.minItems)) issues.push(`${path} 至少需要 ${schema.minItems} 项。`);
        if (Number.isFinite(Number(schema.maxItems)) && value.length > Number(schema.maxItems)) issues.push(`${path} 最多允许 ${schema.maxItems} 项。`);
        if (value.length > 10000) { issues.push(`${path} 项数超过契约校验上限。`); return issues; }
        if (schema.uniqueItems === true && new Set(value.map(item => JSON.stringify(item))).size !== value.length) issues.push(`${path} 不允许重复项。`);
        if (schema.items !== undefined) {
            for (let index = 0; index < value.length && issues.length < 30; index++) validateValueAgainstSchema(value[index], schema.items, options, `${path}[${index}]`, issues, depth + 1);
        }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const required = Array.isArray(schema.required) ? schema.required : [];
        required.forEach(key => {
            if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) issues.push(`${path}.${key} 为必填项。`);
        });
        if (schema.properties && typeof schema.properties === 'object') {
            Object.entries(schema.properties).forEach(([key, child]) => {
                if (Object.prototype.hasOwnProperty.call(value, key)) {
                    validateValueAgainstSchema(value[key], child, options, `${path}.${key}`, issues, depth + 1);
                }
            });
        }
        const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
        const additional = Object.keys(value).filter(key => !Object.prototype.hasOwnProperty.call(properties, key));
        if (schema.additionalProperties === false) {
            additional.slice(0, Math.max(0, 30 - issues.length)).forEach(key => issues.push(`${path}.${key} 不是契约允许的字段。`));
        } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
            for (const key of additional) {
                if (issues.length >= 30) break;
                validateValueAgainstSchema(value[key], schema.additionalProperties, options, `${path}.${key}`, issues, depth + 1);
            }
        }
    }
    return issues;
}

function outputValueForContract(output, node = {}) {
    if (!output || typeof output !== 'object') return output;
    if (output.structuredContent !== undefined) return output.structuredContent;
    if (String(node.tool || '') === 'agent.llm') {
        const format = String(node.input?.responseFormat || node.input?.response_format || 'markdown');
        if (format === 'json' && typeof output.content === 'string') {
            try { return JSON.parse(output.content); } catch (e) { return output.content; }
        }
        if (typeof output.content === 'string') return output.content;
    }
    return output;
}

function summarizeSchema(schema = {}) {
    if (!schemaHasRules(schema)) return { configured: false, type: '', required: [], fieldCount: 0 };
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    return {
        configured: true,
        type: schemaTypes(schema).join('|') || 'any',
        required: Array.isArray(schema.required) ? schema.required.slice(0, 30) : [],
        fieldCount: Object.keys(properties).length
    };
}

function inspectDagContracts(dag = {}, toolList = []) {
    const referenceIssues = require('../../client/chat/dag-definition').inspectReferences(dag, toolList);
    const tools = new Map((toolList || []).map(tool => [String(tool.name || tool.fullName || ''), tool]));
    const nodes = Array.isArray(dag?.nodes) ? dag.nodes : [];
    const results = nodes.map(node => {
        const tool = tools.get(String(node.tool || ''));
        const explicitInputSchema = normalizeJsonSchema(node.inputSchema || node.input_schema || {});
        const toolInputSchema = normalizeJsonSchema(tool?.input_schema || tool?.inputSchema || tool?.parameters || {});
        const inputSchema = schemaHasRules(explicitInputSchema)
            ? explicitInputSchema
            : toolInputSchema;
        const outputSchema = normalizeJsonSchema(node.outputSchema || node.output_schema || {});
        const blockers = [];
        const inputBlockers = referenceIssues.filter(issue => issue.nodeId === node.id).map(issue => issue.message);
        const outputBlockers = [];
        const warnings = [];
        const contextIssue = require('./workflow-tool-scope').workflowToolIssue(node, 'workflow', { onlineLocalDevice: tool ? tool.localDevice?.online : false });
        if (contextIssue) blockers.push(contextIssue);
        else if (!tool) blockers.push(`${node.title || node.id} 使用的工具不可用：${node.tool || '-'}。`);
        if (node.tool === 'workflow.output' && node.input?.deliveryFormat === 'docx') {
            const reportId = require('./workflow-report-delivery').reportNodeId(node);
            const report = nodes.find(item => item.id === reportId && item.tool === 'analysis.modelReport');
            if (!report || (report.input?.format && report.input.format !== 'docx') || (node.input.presentation && node.input.presentation !== 'default')) {
                blockers.push(`${node.title || node.id} 的 Word 交付须直接引用生成 Word 的正式模型报告节点，并使用默认输出模式。`);
            }
        }
        validateJsonSchemaDefinition(inputSchema, `${node.title || node.id} 输入契约`, inputBlockers);
        validateJsonSchemaDefinition(outputSchema, `${node.title || node.id} 输出契约`, outputBlockers);
        if (schemaHasRules(inputSchema)) {
            validateValueAgainstSchema(node.input || {}, inputSchema, { allowTemplates: true }, `${node.title || node.id} 输入`, inputBlockers);
        } else {
            warnings.push(`${node.title || node.id} 没有可识别的输入契约。`);
        }
        // A node-level inputSchema can add editor/runtime constraints, but it
        // can never widen the provider tool's actual contract. Validate both
        // when they differ so API saves cannot hide fields that PEP will deny.
        if (schemaHasRules(explicitInputSchema) && schemaHasRules(toolInputSchema)) {
            validateJsonSchemaDefinition(toolInputSchema, `${node.title || node.id} 工具输入契约`, inputBlockers);
            validateValueAgainstSchema(node.input || {}, toolInputSchema, { allowTemplates: true }, `${node.title || node.id} 工具输入`, inputBlockers);
        }
        if (!schemaHasRules(outputSchema)) warnings.push(`${node.title || node.id} 尚未配置输出契约，下游变量只能在运行时发现。`);
        blockers.push(...inputBlockers, ...outputBlockers);
        return {
            id: node.id,
            title: node.title || node.id,
            tool: node.tool,
            input: summarizeSchema(inputSchema),
            output: summarizeSchema(outputSchema),
            inputBlockers,
            outputBlockers,
            blockers,
            warnings,
            status: blockers.length ? 'blocked' : (warnings.length ? 'warning' : 'ready')
        };
    });
    return {
        nodes: results,
        blockers: results.flatMap(item => item.blockers),
        warnings: results.flatMap(item => item.warnings),
        summary: {
            nodeCount: results.length,
            readyNodeCount: results.filter(item => item.status === 'ready').length,
            inputContractCount: results.filter(item => item.input.configured).length,
            outputContractCount: results.filter(item => item.output.configured).length
        }
    };
}

module.exports = {
    inspectDagContracts,
    normalizeJsonSchema,
    outputValueForContract,
    schemaHasRules,
    summarizeSchema,
    validateJsonSchemaDefinition,
    validateValueAgainstSchema
};
