'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { callModelStreamingWithTools } = require('../server/services/agent-model');
const { createModelItemEnvelope } = require('../server/services/agent-provider-envelope');
const { createStreamingSnapshotSampler, tryRunAgentStreaming } = require('../server/services/agent-streaming-runtime');
const { createAgentStepContext } = require('../server/services/agent-step-context');
const { TaskBudget } = require('../server/services/agent-budget');

test('流式规划完整保留技能尾部要求，不绕过指引使用另一执行路径', async () => {
    const run = { id: 'skill-tail-stream', user_id: 7, goal: '执行当前技能', max_steps: 2 };
    const instructions = '业务步骤。'.repeat(4000) + '\n最后必须列出例外。';
    const deps = streamingDeps({ run, steps: [], events: [] });
    deps.callModelStreamingWithTools = async (_model, messages) => {
        assert(messages[0].content.includes(instructions));
        return { content: '已列出例外。', hasToolCalls: false, toolCalls: [] };
    };
    const result = await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3, max_input_tokens: 100000 }, runId: run.id,
        toolList: [], observations: [], chatContext: { skillInstructions: instructions }, deadline: Date.now() + 30000,
        assertRunWithinBudget() {}, assertRunNotCancelled: async () => {} }, deps);
    assert.equal(result.completed, true);
});

test('流式规划只去重工作状态中的准备全文，原始契约消息、目标和核验证据继续保留', async () => {
    const run = { id: 'working-state-token-stream', user_id: 7, goal: '读取已授权文件并核验。', max_steps: 2 };
    const output = { name: 'read', inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string', description: '保留完整契约字段' } } } };
    const observations = [{ tool: 'tools.describe', output }], original = globalThis.structuredClone(observations);
    const state = { goal: run.goal, constraints: [{ id: 'scope', text: '只用当前授权范围', status: 'active' }],
        evidence: [{ id: 'contract', source: 'tools.describe', text: JSON.stringify(output) }] };
    const deps = streamingDeps({ run, steps: [], events: [] });
    deps.callModelStreamingWithTools = async (_model, messages) => {
        const working = messages.find(message => message.content?.startsWith('PIVOT_TASK_WORKING_STATE_BEGIN'));
        assert(working); assert(!working.content.includes('目标：')); assert(!working.content.includes('保留完整契约字段'));
        assert(working.content.includes('只用当前授权范围'));
        assert(messages[0].content.includes(run.goal));
        assert(messages.some(message => message.content?.includes('PIVOT_MCP_TOOL_RESULT_BEGIN') && message.content.includes('保留完整契约字段')));
        return { content: '尚未执行业务读取，已确认当前授权契约。', hasToolCalls: false, toolCalls: [] };
    };
    deps.verifyAgentOutcome = async input => { assert.deepEqual(input.observations, original); return { outcomeStatus: 'needs_input', hardFailures: [] }; };
    const result = await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [], observations,
        chatContext: { taskWorkingState: state }, deadline: Date.now() + 30000, assertRunWithinBudget() {}, assertRunNotCancelled: async () => {} }, deps);
    assert.equal(result.completed, true); assert.deepEqual(observations, original);
});

test('发现引用冲突作为执行前输入反馈修正，不降级原生工具协议或消耗连续失败额度', async () => {
    const run = { id: 'reference-input-stream', user_id: 7, goal: '读取工具契约', max_steps: 3 };
    const steps = [], observations = [], budget = new TaskBudget();
    const deps = streamingDeps({ run, steps, events: [] });
    let calls = 0;
    deps.taskBudget = budget;
    deps.callModelStreamingWithTools = async (_model, messages) => {
        if (++calls === 1) return { content: '', hasToolCalls: true, toolCalls: [{ id: 'bad-ref', name: 'tools.describe',
            arguments: { toolRef: { toolName: 'read' }, toolName: 'write' } }] };
        const feedback = JSON.parse(messages.find(message => message.role === 'tool').content);
        assert.equal(feedback.executed, false); assert.equal(feedback.repairable, true);
        return { content: '引用冲突已识别，本次未执行业务操作。', hasToolCalls: false, toolCalls: [] };
    };
    const result = await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id,
        toolList: [{ name: 'tools.describe', input_schema: { type: 'object' } }], observations,
        deadline: Date.now() + 30000, assertRunWithinBudget() {}, assertRunNotCancelled: async () => {} }, deps);
    assert.equal(result.completed, true); assert.equal(calls, 2); assert.equal(budget.counts.consecutive_errors, 0);
    assert.equal(steps.some(step => step.title === '流式工具调用兜底'), false);
    assert.equal(observations[0].output.code, 'TOOL_INPUT_INVALID');
});

test('流式规划消费的子任务完成回执同时进入独立核验，重复回执只保留一份', async () => {
    const run = { id: 'child-receipt-stream', user_id: 7, goal: '汇总子任务结果', max_steps: 2 };
    const message = { message_id: 'child-receipt', message_type: 'reply', from_run_id: 'child',
        payload: { kind: 'delegation_completion', childRunId: 'child', status: 'completed', output: { sum: 31 } } };
    const observations = [{ type: 'agent_control', messageId: message.message_id, payload: message.payload }];
    const deps = streamingDeps({ run, steps: [], events: [] });
    deps.pollAgentControlMessages = async () => [message, { ...message, message_id: 'second-receipt' }];
    deps.callModelStreamingWithTools = async () => ({ content: '已汇总子任务结果31。', hasToolCalls: false, toolCalls: [] });
    deps.verifyAgentOutcome = async input => {
        assert.equal(input.observations.filter(item => item.messageId === 'child-receipt').length, 1);
        assert.equal(input.observations.find(item => item.messageId === 'second-receipt').payload.output.sum, 31);
        return { outcomeStatus: 'verified' };
    };
    const result = await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [],
        deadline: Date.now() + 30000, assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations }, deps);
    assert.equal(result.completed, true);
});

test('知识任务在来源核验完成前不公开流式正文，撤权后只保存安全提示', async () => {
    const run = { id: 'knowledge-output-guard', user_id: 7, goal: '依据资料回答', max_steps: 2,
        metadata: { capabilityConstraints: { capabilities: ['knowledge.search'] } } };
    const steps = [];
    const events = [];
    const updates = [];
    const deps = streamingDeps({ run, steps, events });
    deps.publishUserEvent = (_id, type, payload) => events.push({ type, payload });
    deps.callModelStreamingWithTools = async (_model, _messages, _tools, options) => {
        options.onDelta({ content: '不应公开的资料正文', reasoning: '', partialToolCalls: [] });
        return { content: '不应公开的资料正文', hasToolCalls: false, toolCalls: [] };
    };
    deps.verifyAgentOutcome = async () => ({ outcomeStatus: 'needs_input', hardFailures: ['knowledge_sources_current'], semanticVerification: { reason: 'source_revoked' } });
    deps.updateRun = async (_id, fields) => updates.push(fields);
    await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [], deadline: Date.now() + 30000,
        assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations: [] }, deps);
    assert.equal(JSON.stringify(events).includes('不应公开的资料正文'), false);
    assert.equal(JSON.stringify(steps).includes('不应公开的资料正文'), false);
    assert.match(updates.at(-1).final_answer, /资料来源已变化/);
});

test('streaming sampler merges UI updates and reserves one audit snapshot for completion', () => {
    const sampler = createStreamingSnapshotSampler({ maxAuditSnapshots: 4, uiIntervalMs: 100, auditIntervalMs: 1000, auditMinGrowth: 3 });
    assert.equal(sampler.sampleUi({ content: 'a' }, 0), true);
    assert.equal(sampler.sampleUi({ content: 'ab' }, 10), false);
    assert.equal(sampler.sampleUi({ content: 'a'.repeat(121) }, 20), true);
    assert.equal(sampler.sampleAudit({ content: 'a' }, { now: 0 }).index, 1);
    assert.equal(sampler.sampleAudit({ content: 'ab' }, { now: 10 }), null);
    assert.equal(sampler.sampleAudit({ content: 'abcd' }, { now: 20 }).index, 2);
    assert.equal(sampler.sampleAudit({ content: 'abcde' }, { now: 30 }), null);
    assert.equal(sampler.sampleAudit({ content: 'abcdefg' }, { now: 40 }).index, 3);
    assert.equal(sampler.sampleAudit({ content: 'abcdef', finishReason: 'stop' }, { completed: true, now: 50 }).index, 4);
    assert.equal(sampler.getAuditCount(), 4);
});

test('流式工具审批失效立即交还运行控制，不记作模型不支持工具或继续调用', async () => {
    const run = { id: 'stale-approval-stream', user_id: 7, goal: '查询', max_steps: 3, run_mode: 'standard' };
    for (const code of ['AGENT_APPROVAL_STALE', 'AGENT_APPROVAL_EXPIRED', 'AGENT_DISCOVERY_SCOPE_REVOKED']) {
        const events = [], steps = [];
        let calls = 0;
        const deps = streamingDeps({ run, steps, events, maybePauseForApproval: async () => false,
            executeToolByName: async () => { throw Object.assign(new Error('授权需要重新确认'), { code }); } });
        deps.callModelStreamingWithTools = async () => { calls++; return { hasToolCalls: true, toolCalls: [{ id: 'health', name: 'system.health', arguments: {} }] }; };
        await assert.rejects(tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id,
            toolList: [{ name: 'system.health' }], plannerToolList: [{ name: 'system.health' }], deadline: Date.now() + 30000,
            assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations: [] }, deps), error => error.code === code);
        assert.equal(calls, 1);
        assert.equal(events.some(event => event.type === 'model.native_tool_calls_fallback'), false);
    }
});

test('流式读取后与验收期间撤权均阻断下一次模型请求或答案发布', async () => {
    const row = { chunk_id: 1, doc_id: 2, citation_key: 'kb:4:v5:b6', content: '受限原始内容' };
    const source = { chunkId: 1, legacyDocumentId: 2, citationKey: row.citation_key, contentDigest: require('../server/services/knowledge-tool-results').digest(row.content) };
    const output = { knowledgeSourceVersion: 1, sources: [source], context: row.content };
    for (const duringVerification of [false, true]) {
        const run = { id: 'revoke-stream', user_id: 7, goal: '依据资料回答', max_steps: 3, run_mode: 'standard' };
        let allowed = true, calls = 0;
        const events = [], updates = [];
        const deps = streamingDeps({ run, steps: [], events, maybePauseForApproval: async () => false,
            executeToolByName: async () => { allowed = false; return output; } });
        deps.knowledge = { readSourceChunks: async () => allowed ? [row] : [], validateCitationKeys: async () => true };
        deps.updateRun = async (_id, patch) => updates.push(patch);
        deps.publishUserEvent = (_id, type, payload) => events.push({ type, payload });
        deps.verifyAgentOutcome = async () => { allowed = false; return { outcomeStatus: 'verified', hardFailures: [] }; };
        deps.callModelStreamingWithTools = async () => {
            calls++;
            return duringVerification ? { content: row.content, hasToolCalls: false, toolCalls: [] }
                : { content: '', hasToolCalls: true, toolCalls: [{ id: 'read', name: 'rag.search', arguments: { query: '制度' } }] };
        };
        await assert.rejects(tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id,
            toolList: [{ name: 'rag.search' }], plannerToolList: [{ name: 'rag.search' }], deadline: Date.now() + 30000,
            assertRunWithinBudget() {}, assertRunNotCancelled: async () => {},
            observations: duringVerification ? [{ tool: 'rag.search', output }] : [] }, deps), error => error.code === 'KNOWLEDGE_SOURCE_UNAVAILABLE');
        assert.equal(calls, 1);
        assert.equal(updates.some(patch => patch.final_answer), false);
        assert.doesNotMatch(JSON.stringify(events), /受限原始内容/);
    }
});

test('暂停和租约丢失不会触发原生工具降级，验收后的迟到结果不能覆盖暂停', async () => {
    const run = { id: 'stop-stream', user_id: 7, goal: '查询知识库', max_steps: 3, run_mode: 'standard' };
    const options = { run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [], deadline: Date.now() + 30000,
        assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations: [] };
    for (const code of ['AGENT_RUN_PAUSED', 'AGENT_RUN_LEASE_LOST']) {
        const steps = [];
        const deps = streamingDeps({ run, steps, events: [], maybePauseForApproval: async () => false });
        deps.callModelStreamingWithTools = async () => { throw Object.assign(new Error('执行已中断'), { code }); };
        await assert.rejects(() => tryRunAgentStreaming(options, deps), error => error.code === code);
        assert.equal(steps.length, 0);
    }
    let paused = false;
    const updates = [];
    const deps = streamingDeps({ run, steps: [], events: [] });
    deps.callModelStreamingWithTools = async () => ({ content: '已有答案', hasToolCalls: false, toolCalls: [] });
    deps.updateRun = async (_id, fields) => updates.push(fields);
    deps.verifyAgentOutcome = async () => { paused = true; return { outcomeStatus: 'verified', hardFailures: [] }; };
    await assert.rejects(() => tryRunAgentStreaming({ ...options, assertRunNotCancelled: async () => {
        if (paused) throw Object.assign(new Error('用户已暂停'), { code: 'AGENT_RUN_PAUSED' });
    } }, deps), error => error.code === 'AGENT_RUN_PAUSED');
    assert.equal(updates.some(fields => fields.status === 'completed'), false);
});

test('Token 耗尽后不追加模型总结或调用工具，已有结果仍可结束', async () => {
    const run = { id: 'budget-stream', user_id: 7, goal: '查询资料', max_steps: 3, run_mode: 'standard' };
    const updates = [];
    const deps = streamingDeps({ run, steps: [], events: [] });
    deps.callModelStreamingWithTools = async () => ({ content: '', hasToolCalls: true, toolCalls: [{ id: 'call-1', name: 'rag.search', arguments: {} }] });
    deps.recordAgentModelUsage = async () => ({ budgetExceeded: true });
    deps.synthesizeFinalAnswer = async () => { throw new Error('额度耗尽后不应再调用模型'); };
    deps.executeToolByName = async () => { throw new Error('额度耗尽后不应调用工具'); };
    deps.updateRun = async (_id, fields) => updates.push(fields);
    const result = await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [], deadline: Date.now() + 30000,
        assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations: [] }, deps);
    assert.equal(result.completed, true);
    assert.equal(updates.at(-1).status, 'completed_with_errors');
});

test('最终答案验收持久化失败不会伪装成模型不支持工具再执行一轮', async () => {
    const run = { id: 'verify-failure', user_id: 7, goal: '生成答案', max_steps: 3, run_mode: 'standard' };
    const steps = [];
    const deps = streamingDeps({ run, steps, events: [] });
    deps.callModelStreamingWithTools = async () => ({ content: '已有答案', hasToolCalls: false, toolCalls: [] });
    deps.verifyAgentOutcome = async () => { throw Object.assign(new Error('验收存储暂时不可用'), { code: 'VERIFY_STORE_UNAVAILABLE' }); };
    await assert.rejects(() => tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [], deadline: Date.now() + 30000,
        assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations: [] }, deps), error => error.code === 'VERIFY_STORE_UNAVAILABLE');
    assert.equal(steps.length, 1);
    assert.equal(steps[0].title, '流式最终答案');
});

test('流式检查点恢复携带已完成工具结果和已应用指令，避免丢失进度从头执行', async () => {
    const run = { id: 'checkpoint-stream', user_id: 7, goal: '继续分析结果', max_steps: 3, run_mode: 'standard', resume_from_step: 4 };
    let input;
    const deps = streamingDeps({ run, steps: [], events: [] });
    deps.callModelStreamingWithTools = async (_model, messages) => { input = messages; return { content: '基于已完成检索给出结果', hasToolCalls: false, toolCalls: [] }; };
    const row = { chunk_id: 1, doc_id: 2, citation_key: 'kb:4:v5:b6', content: '已检索到的真实资料' };
    const source = { chunkId: 1, legacyDocumentId: 2, citationKey: row.citation_key, contentDigest: require('../server/services/knowledge-tool-results').digest(row.content) };
    deps.knowledge = { readSourceChunks: async () => [row], validateCitationKeys: async () => true };
    const result = await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [], deadline: Date.now() + 30000,
        assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations: [
            { step: 4, tool: 'rag.search', output: { knowledgeSourceVersion: 1, content: row.content, sources: [source] } },
            { type: 'agent_control', payload: { instruction: '仅汇总现有结果，不重复检索' }, restored: true }
        ] }, deps);
    assert.equal(result.roundsUsed, 5);
    const context = input.map(message => message.content).join('\n');
    assert.match(context, /已检索到的真实资料/);
    assert.match(context, /仅汇总现有结果，不重复检索/);
    assert.match(context, /PIVOT_MCP_TOOL_RESULT_BEGIN/);
});

function startMockProvider(received) {
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            received.push({ method: req.method, url: req.url, body });
            res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                connection: 'keep-alive'
            });
            const send = frame => res.write(`data: ${JSON.stringify(frame)}\n\n`);
            const messages = Array.isArray(body.messages) ? body.messages : [];
            const toolResult = messages.find(message => message.role === 'tool');
            const boundaryProbe = messages.some(message => message.content === 'provider-boundary');
            if (toolResult) {
                send({ choices: [{ delta: { content: '工具已执行' } }] });
                send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
            } else if (boundaryProbe) {
                send({ choices: [{ delta: { content: '边界已验证' } }] });
                send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
            } else {
                send({
                    choices: [{
                        delta: {
                            tool_calls: [{
                                index: 0,
                                id: 'call_echo',
                                type: 'function',
                                function: { name: require('../server/services/model-tool-protocol').providerToolName('test.echo'), arguments: '{"value":"' }
                            }]
                        }
                    }]
                });
                send({
                    choices: [{
                        delta: { tool_calls: [{ index: 0, function: { arguments: 'from tool"}' } }] }
                    }]
                });
                send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
            }
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function closeServer(server) {
    // 流式超时演练会刻意保留一个无结束帧的 keep-alive socket；Node 的
    // server.close() 会等待该连接自然结束，导致断言完成后测试仍悬挂。
    server.closeAllConnections?.();
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test('项目原生响应为空时保留已有观察并交回兼容规划，不调用通用总结', async t => {
    const run = { id: 'workspace-empty', user_id: 7, goal: '查看源码并解释', max_steps: 5,
        metadata: { workspaceTurn: { version: 1, mode: 'ask' }, workspaceTarget: { deviceId: 'fixture' } } };
    t.mock.method(require('../server/services/workspace-project-bindings'), 'requireTarget', async () => run.metadata.workspaceTarget);
    t.mock.method(require('../server/services/workspace-turn-policy'), 'pendingInput', async () => false);
    const observations = [{ tool: 'mcp.0.workspace.inspect', output: { label: '测试项目' } }];
    const steps = [];
    const deps = streamingDeps({ run, steps, events: [] });
    const changes = [];
    deps.setRunMetadata = async (id, patch) => changes.push({ id, patch });
    deps.callModelStreamingWithTools = async () => ({ content: '', toolCalls: [], hasToolCalls: false });
    const result = await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [],
        observations, deadline: Date.now() + 30000, assertRunWithinBudget() {}, assertRunNotCancelled: async () => {} }, deps);
    assert.equal(result.completed, false);
    assert.equal(result.roundsUsed, 1);
    assert.equal(observations.length, 1);
    assert.equal(steps[0].title, '未收到有效答复，切换兼容规划');
    assert.deepEqual(changes, [{ id: run.id, patch: { workspaceProtocolFallback: 'empty_native' } }]);
});

function streamingDeps({ run, _modelCfg, _toolList, steps, events, executeToolByName, maybePauseForApproval }) {
    return {
        agentToolTimeoutMs: 30_000,
        logger: { warn: () => {} },
        listSteps: async () => steps,
        insertStep: async (_runId, _stepIndex, step) => { steps.push(step); },
        captureStepContext: async options => createAgentStepContext(options),
        recordAgentEvent: async event => { events.push(event); },
        recordNativeToolCallCapability: async () => {},
        recordAgentModelUsage: async () => {},
        recordAgentToolCall: async () => {},
        callModelStreamingWithTools,
        executeToolByName,
        compactToolOutputForModel: value => value,
        withTimeout: async execute => execute(null),
        updateRun: async () => {},
        startAgentTraceSpan: async () => 'span',
        finishAgentTraceSpan: async () => {},
        publishUserEvent: () => {},
        maybePauseForApproval,
        getRunMetadata: () => ({}),
        synthesizeFinalAnswer: async () => 'unexpected fallback',
        createAgentNotification: async () => {},
        getAgentRunTitle: () => run.title || 'mock run'
    };
}

test('streaming planning receives the refreshed tool contract and continues without counting a stale reference as an error', async () => {
    const { formatToolList } = require('../server/services/agent-tool-catalog');
    const { executeToolDiscoveryMeta } = require('../server/services/agent-tools-discovery');
    const { toolRef } = require('../server/services/tool-discovery');
    const { createToolDiscoveryState, rememberSearch, plannerToolNames } = require('../server/services/agent-tool-progressive-discovery');
    const user = { id: 1, role: 'user' };
    const toolList = await formatToolList(user, { toolPolicy: 'builtin_only', toolAllowlist: ['rag.search'], preserveDiscoveryTools: true });
    const currentRef = toolRef(toolList.find(tool => tool.name === 'rag.search'));
    const staleRef = { ...currentRef, releaseId: 999 };
    const state = createToolDiscoveryState();
    rememberSearch(state, { candidates: [{ toolRef: staleRef }] });
    const run = { id: 'describe-recovery-stream', user_id: 1, goal: '确认当前工具契约', max_steps: 3, run_mode: 'standard', tool_policy: 'builtin_only' };
    const steps = [];
    const taskBudget = new TaskBudget({ max_steps: 3, max_tool_calls: 1, max_consecutive_errors: 1 });
    let modelCalls = 0;
    const deps = streamingDeps({
        run, steps, events: [], maybePauseForApproval: async () => false,
        executeToolByName: async (name, input, actor, _tools, context) => (await executeToolDiscoveryMeta(name, input, actor, context)).value
    });
    const capturedTools = [];
    deps.captureStepContext = async options => {
        capturedTools.push(options.toolList.map(tool => tool.name));
        return createAgentStepContext(options);
    };
    deps.taskBudget = taskBudget;
    deps.verifyAgentOutcome = async () => ({ outcomeStatus: 'verified', hardFailures: [] });
    deps.callModelStreamingWithTools = async (_model, messages) => {
        modelCalls += 1;
        if (modelCalls === 1) return { hasToolCalls: true, toolCalls: [{ id: 'describe-call', name: 'tools.describe', arguments: { toolRef: staleRef } }] };
        const result = JSON.parse(messages.find(message => message.role === 'tool').content);
        assert.deepEqual(result.toolRef, currentRef);
        assert.equal(result.referenceRefresh.reason, 'TOOL_REFERENCE_STALE');
        return { hasToolCalls: false, toolCalls: [], content: '已确认当前工具契约。' };
    };
    const result = await tryRunAgentStreaming({
        run, user, modelCfg: { id: 3 }, runId: run.id, toolList, toolDiscoveryState: state,
        plannerToolList: toolList.filter(tool => tool.name.startsWith('tools.')), plannerToolNames: plannerToolNames(toolList),
        deadline: Date.now() + 30_000, assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations: []
    }, deps);
    assert.deepEqual(result, { completed: true, roundsUsed: 2 });
    assert.equal(modelCalls, 2);
    assert.equal(taskBudget.counts.consecutive_errors, 0);
    assert.equal(taskBudget.counts.tool_calls, 1);
    assert.ok(capturedTools.length > 0);
    assert.ok(capturedTools.every(names => names.includes('tools.search') && !names.includes('rag.search')));
    assert.equal(steps.some(step => step.status === 'error'), false);
    assert.equal(steps.some(step => step.title === '流式工具调用兜底'), false);
});

test('streaming execute without a description returns a contract first and executes only on the next explicit call', async () => {
    const { formatToolList } = require('../server/services/agent-tool-catalog');
    const { executeToolDiscoveryMeta } = require('../server/services/agent-tools-discovery');
    const { createToolDiscoveryState, plannerToolNames } = require('../server/services/agent-tool-progressive-discovery');
    const user = { id: 1, role: 'user' };
    const toolList = await formatToolList(user, { toolAllowlist: ['rag.search'], preserveDiscoveryTools: true });
    const run = { id: 'missing-contract-stream', user_id: 1, goal: '查询资料', max_steps: 3, run_mode: 'standard', tool_allowlist: '["rag.search"]' };
    const state = createToolDiscoveryState();
    const taskBudget = new TaskBudget({ max_steps: 3, max_tool_calls: 2, max_consecutive_errors: 1 });
    const steps = [];
    let modelCalls = 0;
    let businessCalls = 0;
    const deps = streamingDeps({ run, steps, events: [], maybePauseForApproval: async () => false,
        executeToolByName: async (name, input, actor, _tools, context) => (await executeToolDiscoveryMeta(name, input, actor, context, {
            toolDiscovery: { executeDiscoveredTool: async () => { businessCalls += 1; return { text: '已查询资料' }; } }
        })).value
    });
    deps.taskBudget = taskBudget;
    deps.verifyAgentOutcome = async () => ({ outcomeStatus: 'verified', hardFailures: [] });
    deps.callModelStreamingWithTools = async (_model, messages) => {
        modelCalls += 1;
        if (modelCalls === 1) return { hasToolCalls: true, toolCalls: [{ id: 'first-execute', name: 'tools.execute', arguments: { toolName: 'rag.search', input: { query: '业务问题' } } }] };
        const output = JSON.parse(messages.filter(message => message.role === 'tool').at(-1).content);
        if (modelCalls === 2) {
            assert.equal(output.executed, false);
            assert.equal(businessCalls, 0);
            return { hasToolCalls: true, toolCalls: [{ id: 'confirmed-execute', name: 'tools.execute', arguments: { toolRef: output.toolRef, input: { query: '业务问题' } } }] };
        }
        assert.equal(businessCalls, 1);
        return { hasToolCalls: false, toolCalls: [], content: output.text };
    };
    const result = await tryRunAgentStreaming({ run, user, modelCfg: { id: 3 }, runId: run.id, toolList, toolDiscoveryState: state,
        plannerToolList: toolList.filter(tool => tool.name.startsWith('tools.')), plannerToolNames: plannerToolNames(toolList), deadline: Date.now() + 30_000,
        assertRunWithinBudget() {}, assertRunNotCancelled: async () => {}, observations: [] }, deps);
    assert.deepEqual(result, { completed: true, roundsUsed: 3 });
    assert.equal(businessCalls, 1);
    assert.equal(taskBudget.counts.consecutive_errors, 0);
    assert.equal(steps.some(step => step.status === 'error'), false);
});

test('mock SSE harness verifies provider isolation, tool execution, and next model request', async () => {
    const received = [];
    const server = await startMockProvider(received);
    const port = server.address().port;
    const modelCfg = {
        id: 1,
        name: 'mock-sse-model',
        model_name: 'mock-sse-model',
        url: `http://127.0.0.1:${port}`,
        api_key: ''
    };
    try {
        const boundaryResult = await callModelStreamingWithTools(modelCfg, [
            createModelItemEnvelope(
                { role: 'user', content: 'provider-boundary' },
                { metadata: { credential: 'must-not-leak' }, contextHash: 'private-context' }
            )
        ]);
        assert.equal(boundaryResult.content, '边界已验证');
        assert.ok(boundaryResult.timing.firstByteAt);
        assert.ok(boundaryResult.timing.firstFrameAt);
        assert.ok(boundaryResult.timing.bytesReceived > 0);
        assert.equal(Object.hasOwn(received[0].body.messages[0], 'metadata'), false);
        assert.equal(Object.hasOwn(received[0].body.messages[0], 'contextHash'), false);

        const steps = [];
        const events = [];
        const executed = [];
        const run = {
            id: 'mock-sse-run',
            user_id: 7,
            goal: '调用 echo 工具后回答',
            run_mode: 'standard',
            max_steps: 3,
            tool_policy: 'all',
            approval_policy: 'safe_mcp_auto',
            context_config: {},
            metadata: {}
        };
        const toolList = [{
            name: 'test.echo',
            title: 'Echo',
            description: 'Echo a value',
            source: 'builtin',
            idempotent: true,
            input_schema: { type: 'object', properties: { value: { type: 'string' } } }
        }];
        const taskBudget = new TaskBudget({ max_steps: 2, max_tool_calls: 1 });
        const capabilityRecords = [];
        const auditBatches = [];
        const result = await tryRunAgentStreaming({
            run,
            user: { id: 7, role: 'admin' },
            modelCfg,
            toolList,
            runId: run.id,
            deadline: Date.now() + 30_000,
            assertRunWithinBudget: () => {},
            assertRunNotCancelled: async () => {},
            observations: []
        }, {
            agentToolTimeoutMs: 30_000,
            logger: { warn: () => {} },
            listSteps: async () => steps,
            insertStep: async (_runId, _stepIndex, step) => { steps.push(step); },
            captureStepContext: async options => createAgentStepContext(options),
            recordAgentEvent: async event => { events.push(event); },
            recordAgentEventBatch: async batch => { auditBatches.push(batch); events.push(...batch); },
            recordNativeToolCallCapability: async (_cfg, result) => { capabilityRecords.push(result); },
            recordAgentModelUsage: async () => {},
            recordAgentToolCall: async () => {},
            callModelStreamingWithTools,
            executeToolByName: async (name, input) => {
                executed.push({ name, input });
                return { echo: input.value };
            },
            compactToolOutputForModel: value => value,
            withTimeout: async execute => execute(null),
            updateRun: async () => {},
            startAgentTraceSpan: async () => 'span',
            finishAgentTraceSpan: async () => {},
            publishUserEvent: () => {},
            maybePauseForApproval: async () => false,
            getRunMetadata: () => ({}),
            taskBudget,
            synthesizeFinalAnswer: async () => 'unexpected fallback',
            createAgentNotification: async () => {},
            getAgentRunTitle: () => 'mock run'
        });

        assert.deepEqual(result, { completed: true, roundsUsed: 2 });
        assert.equal(taskBudget.snapshot().counts.steps, 2);
        assert.equal(taskBudget.snapshot().counts.tool_calls, 1);
        assert.equal(taskBudget.snapshot().counts.consecutive_errors, 0);
        assert.deepEqual(executed, [{ name: 'test.echo', input: { value: 'from tool' } }]);
        assert.equal(received.length, 3);
        const secondTurnMessages = received[2].body.messages;
        const assistantToolCall = secondTurnMessages.find(message => message.role === 'assistant' && Array.isArray(message.tool_calls));
        const toolResult = secondTurnMessages.find(message => message.role === 'tool');
        assert.equal(assistantToolCall.tool_calls[0].function.name, require('../server/services/model-tool-protocol').providerToolName('test.echo'));
        assert.deepEqual(JSON.parse(toolResult.content), { echo: 'from tool' });
        assert.equal(events.filter(event => event.type === 'model.requested').length, 2);
        assert.equal(events.filter(event => event.type === 'model.completed').length, 2);
        const deltaEvents = events.filter(event => event.type === 'model.delta');
        assert.ok(auditBatches.some(batch => batch.some(event => event.type === 'model.delta')));
        for (const turnId of new Set(deltaEvents.map(event => event.turnId))) {
            const turnEvents = events.filter(event => event.turnId === turnId);
            assert.ok(turnEvents.findIndex(event => event.type === 'model.delta') < turnEvents.findIndex(event => event.type === 'model.completed'));
        }
        assert.ok(deltaEvents.length >= 2);
        assert.ok(deltaEvents.some(event => event.payload.partialToolCalls.some(call => call.name === 'test.echo')));
        assert.ok(deltaEvents.some(event => event.payload.completed === true));
        assert.deepEqual(capabilityRecords, [{ status: 'supported', protocol: 'chat_completions' }]);
    } finally {
        await closeServer(server);
    }
});

test('mock SSE harness propagates provider disconnect and cancellation', async () => {
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`);
            if (req.url.includes('disconnect')) {
                setTimeout(() => res.destroy(new Error('mock provider disconnected')), 10);
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const modelCfg = { id: 2, name: 'mock-disconnect', model_name: 'mock-disconnect', url: `http://127.0.0.1:${port}`, api_key: '' };
    try {
        const controller = new AbortController();
        const pending = callModelStreamingWithTools(modelCfg, [{ role: 'user', content: 'cancel' }], [], { signal: controller.signal });
        setTimeout(() => controller.abort(), 20);
        await assert.rejects(pending, error => Boolean(error));
    } finally {
        await closeServer(server);
    }
});

test('智能体流式推理允许长时间等待首响应和帧间停顿，结束后正常结算', { timeout: 10000 }, async () => {
    const server = http.createServer((req, res) => {
        req.resume();
        setTimeout(() => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: {"choices":[{"delta":{"content":"开始"}}]}\n\n');
            setTimeout(() => res.end('data: {"choices":[{"delta":{"content":"结束"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'), 1200);
        }, 1200);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const modelCfg = { id: 9, name: 'mock-idle', model_name: 'mock-idle', url: 'http://127.0.0.1:' + server.address().port, api_key: '' };
    try {
        const result = await callModelStreamingWithTools(modelCfg, [{ role: 'user', content: '测试' }], [], {
            firstResponseTimeoutMs: 1000, streamIdleTimeoutMs: 1000, signal: AbortSignal.timeout(8000)
        });
        assert.equal(result.content, '开始结束');
    } finally { await closeServer(server); }
});

test('mock SSE harness covers approval pause and recoverable tool failure', async () => {
    const received = [];
    const server = await startMockProvider(received);
    const port = server.address().port;
    const modelCfg = { id: 3, name: 'mock-recovery', model_name: 'mock-recovery', url: `http://127.0.0.1:${port}`, api_key: '' };
    const toolList = [{ name: 'test.echo', title: 'Echo', source: 'builtin', idempotent: false, input_schema: { type: 'object' } }];
    const baseRun = { id: 'mock-recovery-run', user_id: 7, goal: '恢复工具失败', run_mode: 'standard', max_steps: 3, tool_policy: 'all', approval_policy: 'safe_mcp_auto', context_config: {}, metadata: {} };
    try {
        const approvalSteps = [];
        const approvalEvents = [];
        let approvalExecutions = 0;
        const paused = await tryRunAgentStreaming({
            run: { ...baseRun, id: `${baseRun.id}-approval` }, user: { id: 7, role: 'admin' }, modelCfg, toolList,
            runId: `${baseRun.id}-approval`, deadline: Date.now() + 30_000, assertRunWithinBudget: () => {},
            assertRunNotCancelled: async () => {}, observations: []
        }, streamingDeps({
            run: baseRun, modelCfg, toolList, steps: approvalSteps, events: approvalEvents,
            executeToolByName: async () => { approvalExecutions += 1; return { ok: true }; },
            maybePauseForApproval: async () => true
        }));
        assert.deepEqual(paused, { completed: true, roundsUsed: 1 });
        assert.equal(approvalExecutions, 0);

        const failureSteps = [];
        const failureEvents = [];
        const failed = await tryRunAgentStreaming({
            run: { ...baseRun, id: `${baseRun.id}-failure` }, user: { id: 7, role: 'admin' }, modelCfg, toolList,
            runId: `${baseRun.id}-failure`, deadline: Date.now() + 30_000, assertRunWithinBudget: () => {},
            assertRunNotCancelled: async () => {}, observations: []
        }, streamingDeps({
            run: baseRun, modelCfg, toolList, steps: failureSteps, events: failureEvents,
            executeToolByName: async () => { throw Object.assign(new Error('mock tool failure'), { code: 'MOCK_TOOL_FAILED' }); },
            maybePauseForApproval: async () => false
        }));
        assert.deepEqual(failed, { completed: true, roundsUsed: 2 });
        assert.ok(failureSteps.some(step => step.status === 'error' && step.toolName === 'test.echo'));
        assert.ok(failureEvents.some(event => event.type === 'model.completed'));
        assert.equal(received.length, 3);
    } finally {
        await closeServer(server);
    }
});


test('真实流式循环把工具截图送入下一次模型请求，持久观察恢复后仍是原生图像', async () => {
    const { queryOne, execute } = require('../server/db/client');
    const user = await queryOne('SELECT id,role,unit FROM users ORDER BY id LIMIT 1');
    const run = { id: `vision-loop-${process.pid}-${Date.now()}`, user_id: user.id, goal: '读取截图后回答', max_steps: 3, run_mode: 'standard', metadata: {} };
    const pixels = await require('sharp')({ create: { width: 5, height: 5, channels: 3, background: '#fff' } }).png().toBuffer();
    const received = [], observations = [];
    const server = await startMockProvider(received);
    await execute("INSERT INTO agent_runs(id,user_id,title,goal,status,metadata) VALUES (?,?,'视觉循环','读取截图后回答','executing','{}')", [run.id, user.id]);
    try {
        const modelCfg = { id: 1, name: 'fixture', model_name: 'fixture', supports_vision: true, url: `http://127.0.0.1:${server.address().port}` };
        const toolList = [{ name: 'test.echo', source: 'builtin', idempotent: true, input_schema: { type: 'object', properties: { value: { type: 'string' } } } }];
        const deps = streamingDeps({ run, steps: [], events: [], maybePauseForApproval: async () => false,
            executeToolByName: async () => ({ screenshot: pixels.toString('base64') }) });
        deps.verifyAgentOutcome = async () => ({ outcomeStatus: 'verified', hardFailures: [] });
        const result = await tryRunAgentStreaming({ run, user, modelCfg, runId: run.id, toolList, observations,
            chatContext: { goalContext: { triggerInputs: { batch: 'batch-42' }, continuation: { previousAnswer: '前次仍待检查截图' } } },
            deadline: Date.now() + 30000, assertRunWithinBudget() {}, assertRunNotCancelled: async () => {} }, deps);
        assert.equal(result.completed, true);
        assert.equal(received.length, 2);
        const next = received[1].body.messages;
        assert(next.some(item => typeof item.content === 'string' && item.content.includes('batch-42') && item.content.includes('前次仍待检查截图')));
        assert(next.some(item => Array.isArray(item.content) && item.content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,'))));
        assert.equal(next.filter(item => item.role === 'tool').some(item => item.content.includes(pixels.toString('base64'))), false);
        const restored = JSON.parse(JSON.stringify(observations));
        const restoredMessages = require('../server/services/agent-runtime/planner').observationMessages(restored);
        await callModelStreamingWithTools(modelCfg, restoredMessages, [], { user });
        assert(received[2].body.messages.some(item => Array.isArray(item.content) && item.content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,'))));
    } finally { await closeServer(server); await execute('DELETE FROM agent_runs WHERE id=?', [run.id]); }
});


test('持续目标接续资料超出上下文时不降级原生协议或带残缺资料继续规划', async () => {
    const run = { id: 'goal-context-limit', user_id: 7, goal: '接续原目标', max_steps: 2 };
    const steps = [], deps = streamingDeps({ run, steps, events: [] });
    deps.callModelStreamingWithTools = async () => { throw new Error('上下文不足不能发模型请求'); };
    await assert.rejects(() => tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { max_input_tokens: 64 }, runId: run.id,
        toolList: [], observations: [], chatContext: { goalContext: { triggerInputs: { text: '完整触发资料'.repeat(2000) } } },
        deadline: Date.now() + 30000, assertRunWithinBudget() {}, assertRunNotCancelled: async () => {} }, deps),
    error => ['AGENT_GOAL_CONTEXT_LIMIT', 'CONTEXT_LENGTH_EXCEEDED'].includes(error.code));
    assert.equal(steps.some(step => step.title === '流式工具调用兜底'), false);
});

test('兼容端点把流请求返回为完整 JSON 时只接收一次有效响应，截断参数不得执行', async t => {
    let truncated = false;
    const server = http.createServer((req, res) => {
        req.resume();
        const frame = JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '完整结果' } }],
            usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('  ' + frame.slice(0, 4));
        res.end(frame.slice(4, truncated ? -1 : undefined));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => closeServer(server));
    const model = { id: 3, model_name: 'json-stream', url: 'http://127.0.0.1:' + server.address().port };
    const call = () => callModelStreamingWithTools(model, [{ role: 'user', content: '核对完整结果' }], []);
    const result = await call();
    assert.equal(result.content, '完整结果');
    assert.equal(result.usage.total_tokens, 13);
    truncated = true;
    const incomplete = await call();
    assert.equal(incomplete.content, '');
    assert.equal(incomplete.hasToolCalls, false);
});

test('通用任务收到空帧或截断的原生工具计划后只交回兼容规划，不执行半截操作', async () => {
    for (const empty of [true, false]) {
        const run = { id: 'managed-incomplete', user_id: 7, goal: '导出两份报告', max_steps: 5, metadata: { verificationPolicy: { version: 1 } } };
        const observations = [{ tool: 'read', output: { name: '已取得的原始结果' } }];
        const deps = streamingDeps({ run, steps: [], events: [], executeToolByName: () => assert.fail('不能执行截断调用') });
        const changes = [];
        deps.setRunMetadata = async (id, patch) => changes.push({ id, patch });
        deps.callModelStreamingWithTools = async (_, messages) => {
            assert.match(messages[0].content, /所需文件格式为 pdf、docx/);
            return empty ? { content: '', hasToolCalls: false, toolCalls: [] }
                : { content: '', hasToolCalls: true, finishReason: 'length', toolCalls: [{ name: 'tools.execute', arguments: {} }] };
        };
        deps.synthesizeFinalAnswer = () => assert.fail('不能用总结替代执行');
        const result = await tryRunAgentStreaming({ run, user: { id: 7 }, modelCfg: { id: 3 }, runId: run.id, toolList: [],
            chatContext: { executionGuidance: '所需文件格式为 pdf、docx。' }, observations, deadline: Date.now() + 30000,
            assertRunWithinBudget() {}, assertRunNotCancelled: async () => {} }, deps);
        assert.equal(result.completed, false);
        assert.equal(result.roundsUsed, 1);
        assert.equal(observations.length, 1);
        if (empty) assert.deepEqual(changes, [{ id: run.id, patch: { agentProtocolFallback: 'empty_native' } }]);
    }
});
