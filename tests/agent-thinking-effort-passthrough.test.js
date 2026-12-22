'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyAgentThinkingControls } = require('../server/services/agent-model');
const { createAgentDelegateExecutor } = require('../server/services/agent-tools-delegation');
const { buildThinkingEffortPayload } = require('../server/services/models');

const REASONING_MODEL = Object.freeze({
    id: 208,
    name: 'deepseek-v4.1-flash',
    model_name: 'deepseek-v4.1-flash',
    url: 'https://example.invalid/v1',
    supports_reasoning: 1,
    thinking_control_mode: 'auto',
    chat_thinking_enabled: 1,
    thinking_effort: 'high',
    max_tokens: 4096,
    context_window_tokens: 64000,
    status: 'active'
});

function createDelegateDeps(captured) {
    return {
        callModelText: async (modelCfg, messages, options = {}) => {
            captured.push({ kind: 'callModelText', modelId: modelCfg.id, options: { ...options } });
            return captured.nextText ?? 'delegated result';
        },
        recordAgentModelUsage: async () => {},
        chooseAgentLlmModel: async () => REASONING_MODEL,
        clampText: (text, limit) => String(text || '').slice(0, limit),
        fitMessagesToContextBudget: (messages) => ({ messages, metadata: { adjusted: false } }),
        isNativeStructuredOutputUnsupported: (err) => Boolean(err?.unsupportedNative),
        normalizeJsonSchema: (schema) => (schema && typeof schema === 'object' ? schema : {}),
        requestStructuredOutput: async (params) => {
            captured.push({ kind: 'requestStructuredOutput', modelId: params.modelCfg.id, options: { ...params } });
            if (captured.throwUnsupported) {
                const err = new Error('unsupported native structured output');
                err.unsupportedNative = true;
                throw err;
            }
            return { content: captured.nextJson ?? '{"ok":true}', native: true };
        },
        resolveWorkflowMaxTokens: () => 1200,
        schemaHasRules: (schema) => Boolean(schema && Object.keys(schema).length),
        validateJsonSchemaDefinition: () => [],
        validateStructuredOutput: (content) => {
            if (captured.failFirstValidation && !captured.validationFailedOnce) {
                captured.validationFailedOnce = true;
                return { value: null, issues: ['缺少字段 ok'] };
            }
            return { value: JSON.parse(content), issues: [] };
        }
    };
}

test('applyAgentThinkingControls 将 thinkingEffort 映射到网关请求体', () => {
    for (const effort of ['low', 'high', 'xhigh']) {
        const body = applyAgentThinkingControls({ model: 'deepseek-v4.1-flash', messages: [] }, REASONING_MODEL, { thinkingEffort: effort });
        assert.deepEqual(body, {
            model: 'deepseek-v4.1-flash',
            messages: [],
            ...buildThinkingEffortPayload(REASONING_MODEL, effort)
        }, `档位 ${effort} 应写入对应的网关思考控制字段`);
    }

    const offBody = applyAgentThinkingControls({ model: 'deepseek-v4.1-flash', messages: [] }, {
        ...REASONING_MODEL,
        thinking_control_mode: 'chat_template_kwargs'
    }, { thinkingEffort: 'off' });
    assert.equal(offBody.reasoning_effort, undefined, 'off 档位不应发送 reasoning_effort');
    assert.deepEqual(offBody.chat_template_kwargs, { enable_thinking: false }, 'off 档位应显式发送关闭思考参数');
});

test('agent.delegate 将 thinkingEffort 透传到文本调用、结构化输出、降级与 JSON 修复调用', async () => {
    // 1. 普通文本调用：合法档位透传，非法值忽略
    const textCalls = [];
    const textExec = createAgentDelegateExecutor(createDelegateDeps(textCalls));
    await textExec({ task: '总结风险', agentName: '分析师', role: 'analyst', thinkingEffort: 'xhigh' }, { id: 1 }, {});
    await textExec({ task: '忽略非法值', agentName: '分析师', role: 'analyst', thinkingEffort: 'invalid_tier' }, { id: 1 }, {});
    assert.equal(textCalls[0].kind, 'callModelText');
    assert.equal(textCalls[0].options.thinkingEffort, 'xhigh');
    assert.equal(Object.hasOwn(textCalls[1].options, 'thinkingEffort'), false);

    // 2. JSON 结构化输出 + 校验失败后的修复调用
    const jsonCalls = [];
    jsonCalls.failFirstValidation = true;
    jsonCalls.nextText = '{"ok":true}';
    const jsonExec = createAgentDelegateExecutor(createDelegateDeps(jsonCalls));
    await jsonExec({
        task: '输出 JSON',
        agentName: '审阅员',
        role: 'reviewer',
        responseFormat: 'json',
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        thinkingEffort: 'low'
    }, { id: 1 }, {});
    assert.equal(jsonCalls[0].kind, 'requestStructuredOutput');
    assert.equal(jsonCalls[0].options.thinkingEffort, 'low');
    assert.equal(jsonCalls[1].kind, 'callModelText');
    assert.equal(jsonCalls[1].options.thinkingEffort, 'low');

    // 3. 原生结构化输出不支持时的降级调用
    const fallbackCalls = [];
    fallbackCalls.throwUnsupported = true;
    fallbackCalls.nextText = '{"ok":true}';
    const fallbackExec = createAgentDelegateExecutor(createDelegateDeps(fallbackCalls));
    await fallbackExec({
        task: '降级调用',
        agentName: '审阅员',
        role: 'reviewer',
        responseFormat: 'json',
        thinkingEffort: 'off'
    }, { id: 1 }, {});
    assert.equal(fallbackCalls[0].kind, 'requestStructuredOutput');
    assert.equal(fallbackCalls[0].options.thinkingEffort, 'off');
    assert.equal(fallbackCalls[1].kind, 'callModelText');
    assert.equal(fallbackCalls[1].options.thinkingEffort, 'off');
});

test('agent.content_review 将 thinkingEffort 透传到分块校对和 JSON 修复调用', async () => {
    const modelsPath = require.resolve('../server/services/models');
    const reviewPath = require.resolve('../server/services/agent-content-review');
    const originalModels = require.cache[modelsPath];
    const originalReview = require.cache[reviewPath];
    const baseModels = require('../server/services/models');

    require.cache[modelsPath] = {
        id: modelsPath,
        filename: modelsPath,
        loaded: true,
        exports: {
            ...baseModels,
            getRunnableModelForUserAsync: async () => REASONING_MODEL
        }
    };
    delete require.cache[reviewPath];

    try {
        const { executeContentReview } = require('../server/services/agent-content-review');
        const calls = [];
        let callIndex = 0;
        const result = await executeContentReview(
            {
                model: String(REASONING_MODEL.id),
                thinkingEffort: 'high',
                records: [{ id: '1', title: '测试标题', content: '正文内容测试。' }]
            },
            { id: 1 },
            {},
            {
                callModelText: async (modelCfg, messages, options = {}) => {
                    calls.push({ modelId: modelCfg.id, options: { ...options } });
                    callIndex += 1;
                    // 第一次返回非 JSON 触发修复调用，第二次返回合法 JSON
                    return callIndex === 1 ? '不是合法JSON' : '{"issues":[]}';
                },
                recordAgentModelUsage: async () => {},
                createOrUpdateRunArtifact: async () => null
            }
        );

        assert.equal(result.reviewComplete, true);
        assert.equal(calls.length, 2, '应包含首次分块校对和 JSON 修复两次调用');
        assert.equal(calls[0].options.thinkingEffort, 'high');
        assert.equal(calls[1].options.thinkingEffort, 'high');
    } finally {
        if (originalModels) require.cache[modelsPath] = originalModels;
        else delete require.cache[modelsPath];
        if (originalReview) require.cache[reviewPath] = originalReview;
        else delete require.cache[reviewPath];
    }
});
