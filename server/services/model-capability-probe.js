const { auxiliaryTimeoutMs } = require('./model-timeouts');
const { decryptSecret } = require('../security');
const { callModelText, callModelStreamingWithTools, recordAgentModelUsage } = require('./agent-model');
const { fitMessagesToContextBudget } = require('./context-budget');
const { normalizeToolCallMode } = require('./model-tool-call-capabilities');
const { capabilityEvidence, evidenceRecord } = require('./model-capability-evidence');
const { saveModelCapabilityEvidence } = require('../repositories/model-capability-evidence');
const { evaluateBusinessPlanning } = require('./model-planning-evaluation');

const active = new Set();
const sample = { region: '华东', count: 3, reviewed: false };
const samplePrompt = '一条记录的地区是华东，数量是 3，尚未复核。';
const probeTool = {
    name: 'record_sample', description: '接收用于验证的固定样例。',
    input_schema: { type: 'object', additionalProperties: false, required: Object.keys(sample), properties: {
        region: { type: 'string' }, count: { type: 'integer' }, reviewed: { type: 'boolean' }
    } }
};

function matchesSample(value) {
    return value && !Array.isArray(value) && Object.keys(value).length === Object.keys(sample).length
        && Object.entries(sample).every(([key, expected]) => value[key] === expected);
}

function parseObject(text) {
    try { return JSON.parse(String(text).trim().replace(/^```(?:json)?\s*\n/i, '').replace(/\n```$/, '')); }
    catch (_) { return null; }
}

async function evaluateModel(model, user, deps = {}) {
    const text = deps.text || callModelText;
    const tools = deps.tools || callModelStreamingWithTools;
    const record = deps.record || recordAgentModelUsage;
    const started = Date.now();
    const results = {};
    const checks = deps.profile === 'planning' ? [['multi_step_planning']] : [
        ['chinese_qa', '资料写着报销材料须在星期三提交。问：材料在哪一天提交？只用中文回答日期。',
            value => /^\s*(?:星期三|周三)[。.]?\s*$/.test(value)],
        ['json_output', samplePrompt + '只输出 JSON 对象，字段 region 是地区，count 是数字，reviewed 是布尔值。',
            value => matchesSample(parseObject(value))],
        ['tool_arguments', samplePrompt + '按内容调用 record_sample，填写地区、数量、是否复核。',
            value => value.toolCalls?.length === 1 && value.toolCalls[0].name === probeTool.name && matchesSample(value.toolCalls[0].arguments)]
    ];
    for (const [capability, prompt, accepts] of checks) {
        const useTool = capability === 'tool_arguments';
        let result;
        if (useTool && normalizeToolCallMode(model.tool_call_mode) === 'disabled') {
            result = { status: 'unverified', reason: '此模型配置关闭了原生工具调用。' };
        } else {
            try {
                const request = async input => {
                    await deps.ensureCurrent?.();
                    const maxTokens = Math.min(256, Number(model.max_tokens) || 256);
                    const messages = fitMessagesToContextBudget(input, model, { maxOutputTokens: maxTokens }).messages;
                    const usageRef = {};
                    const timeoutMs = auxiliaryTimeoutMs();
                    const deadline = AbortSignal.timeout(timeoutMs);
                    const options = { user, usageRef, maxTokens, temperature: Number(model.temperature ?? 0), source: 'model_capability_probe',
                        timeoutMs, firstResponseTimeoutMs: timeoutMs, streamIdleTimeoutMs: timeoutMs, signal: deps.signal ? AbortSignal.any([deadline, deps.signal]) : deadline };
                    const value = useTool ? await tools(model, messages, [probeTool], { ...options, toolChoice: { type: 'function', function: { name: probeTool.name } } }) : await text(model, messages, options);
                    await record(user, model, messages, useTool ? JSON.stringify(value.toolCalls || []) : value, options.source, '', { usageRef, usage: value?.usage });
                    return usageRef.truncated || value?.finishReason === 'length' ? null : value;
                };
                const passed = capability === 'multi_step_planning'
                    ? await evaluateBusinessPlanning(request, parseObject)
                    : await request([{ role: 'user', content: prompt }]).then(value => value != null && accepts(value));
                result = passed ? { status: 'passed', reason: '' } : { status: 'failed', reason: '返回结果未达到固定样例的判定要求。' };
            } catch (error) {
                deps.signal?.throwIfAborted();
                result = { status: 'unavailable', reason: error.code === 'INSUFFICIENT_QUOTA'
                    ? '当前模型用量不足，请在额度恢复后重试。' : '模型请求未完成，请检查端点、协议或配置后重试。' };
            }
        }
        results[capability] = evidenceRecord(model, capability, result, started);
    }
    return results;
}

async function probeModelCapabilities(model, user, profile, context = {}) {
    const conflict = message => Object.assign(new Error(message), { status: 409 });
    if (active.has(model.id)) throw conflict('该模型正在验证，请稍后查看结果。');
    active.add(model.id);
    try {
        let apiKey;
        try { apiKey = model.api_key ? decryptSecret(model.api_key, 'models.api_key') : ''; }
        catch (_) { throw conflict('请重新保存模型密钥后验证。'); }
        const evidence = await evaluateModel({ ...model, api_key: apiKey }, user, { ...context, profile });
        await context.ensureCurrent?.();
        const saved = await saveModelCapabilityEvidence(model, evidence);
        if (!saved) throw conflict('验证期间模型配置或验证记录已更新，请刷新后重试。');
        return capabilityEvidence(saved);
    } finally { active.delete(model.id); }
}

module.exports = { evaluateModel, probeModelCapabilities };
