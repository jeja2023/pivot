'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { resolveAgentPlanningThinking } = require('../server/services/agent-model');

test('无运行时限的新任务不会安排超时器，主动停止仍能立即取消', async () => {
    const { withTimeout } = require('../server/services/agent-runtime/runtime-env');
    const { createRunDeadlineTimer } = require('../server/services/agent-runtime/run-budget-guard');
    const { prepareExecutionBudget } = require('../server/services/agent-runtime/execution-budget');
    const run = { id: 'long', timeout_ms: 0, budget_config: {}, usage_stats: { elapsed_seconds: 86401 } };
    const result = await prepareExecutionBudget(run, { listSteps: async () => [] });
    assert.equal(result.deadline, Infinity);
    assert.equal(result.executionDeadline, Infinity);
    result.taskBudget.assertCanRequestModel();
    const runController = new AbortController();
    assert.equal(createRunDeadlineTimer({ deadline: result.deadline, runController }), null);
    const pending = withTimeout(() => new Promise(() => {}), Infinity, '长任务', { signal: runController.signal });
    await new Promise(resolve => setTimeout(resolve, 30));
    runController.abort(new Error('用户停止'));
    await assert.rejects(pending, /用户停止/);
    const bounded = await prepareExecutionBudget({ ...run, usage_stats: {}, budget_config: { max_runtime_seconds: 120 } }, { listSteps: async () => [] });
    assert.ok(bounded.deadline - Date.now() <= 120000);
});

test('工具规划默认关闭思维链，最终回答仍可沿用模型的思考配置', () => {
    const reasoningModel = { model_name: 'Qwen3.5-35B', supports_reasoning: 1, chat_thinking_enabled: 1 };
    assert.equal(resolveAgentPlanningThinking(reasoningModel), false);
    assert.equal(resolveAgentPlanningThinking(reasoningModel, { enableThinking: true }), true);
});

test('聊天 Agent 任务不再将最终提示文本长度伪装为模型吞吐率', () => {
    const root = path.resolve(__dirname, '..');
    const bridge = fs.readFileSync(path.join(root, 'server', 'services', 'chat-agent-bridge.js'), 'utf8');
    const engine = fs.readFileSync(path.join(root, 'client', 'chat', 'engine.js'), 'utf8');
    const streamView = fs.readFileSync(path.join(root, 'client', 'chat', 'engine-streaming.js'), 'utf8');
    assert.match(bridge, /updateAssistantStats\(\{ messageId, costTime, tps: null \}\)/);
    assert.match(engine, /renderAgentTaskStats/);
    assert.match(streamView, /模型未返回可计量输出/);
    assert.match(engine, /调整方向/);
    assert.match(engine, /\/control-messages/);
    const runActions = fs.readFileSync(path.join(root, 'client', 'chat', 'agent-run-actions.js'), 'utf8');
    const runDetail = fs.readFileSync(path.join(root, 'client', 'chat', 'agent-run-detail.js'), 'utf8');
    assert.match(runActions, /steerAgentRun/);
    assert.match(engine, /showInputPrompt/);
    assert.doesNotMatch(engine, /steerChatAgentRun[\s\S]*window\.prompt/);
    assert.match(runActions, /showInputPrompt/);
    assert.doesNotMatch(runActions, /steerAgentRun[\s\S]*window\.prompt/);
    assert.match(runActions, /multiline:\s*true/);
    assert.match(runActions, /suggestions:\s*\[/);
    assert.match(engine, /multiline:\s*true/);
    assert.match(engine, /suggestions:\s*\[/);
    assert.match(runDetail, /data-agent-steer/);
    const modals = fs.readFileSync(path.join(root, 'client', 'chat', 'partials', 'pre-app-modals.html'), 'utf8');
    assert.match(modals, /id="input-prompt-suggestions"/);
    assert.match(modals, /id="input-prompt-counter"/);
    const dialogs = fs.readFileSync(path.join(root, 'client', 'chat', 'app', 'dialogs.js'), 'utf8');
    assert.match(dialogs, /input-prompt-chip/);
    assert.match(dialogs, /updateInputPromptMeta/);
});
