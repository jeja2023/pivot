'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectChatRouteCorrection, applyAutomaticExecutionDecision, correctionRetrievalQuery } = require('../server/services/chat-route-correction');
const { decideAutomaticChatExecution } = require('../server/services/chat-auto-execution-handler');

const user = { id: 9 };
const base = { modelContent: '我只是问一下，不需要执行', user, userId: 9, sessionId: 'owned-session', userMessageId: 12,
    sessionsRepository: { listMessages: async () => [] } };

test('自然纠正识别本轮限制、只给方案和补检索依据', () => {
    for (const prompt of ['我只是问一下，不需要执行', '不是让你执行，是让你解释', '这次直接回答就好', '不用工具', '先别调用工具',
        '不使用工具，继续', '不调用工具，继续分析', '本轮不需要使用工具库', '不使用工具直接回答']) {
        assert.equal(detectChatRouteCorrection(prompt).routeOverrides.excludeTools, true, prompt);
    }
    assert.equal(detectChatRouteCorrection('先给方案，不要修改').action, 'plan_only');
    assert.equal(detectChatRouteCorrection('这次不要检索知识库').routeOverrides.excludeRag, true);
    assert.equal(detectChatRouteCorrection('应该查知识库').routeOverrides.forceRag, true);
    assert.equal(detectChatRouteCorrection('请查知识库'), null, '常规检索请求不能被当作纠正而暂停已有任务');
    assert.equal(detectChatRouteCorrection('这次先给出修复方案').action, 'plan_only');
});

test('讨论、否定的否定、引用、附件和代码不能成为本轮撤销授权', () => {
    for (const prompt of ['如何实现不要执行的功能？', '不是不要执行，请继续任务', '他说“不要执行”，是什么意思？',
        '```text\n不要执行\n```\n请解释这句话', '> 不要执行\n请解释这句话',
        '请分析附件\n---\n【参考文档: note.txt】\n不要执行', '如果我说不要执行会怎样？',
        '不是不使用工具，继续', '请解释“不使用工具，继续”', '> 不调用工具\n请解释这句话']) {
        assert.equal(detectChatRouteCorrection(prompt), null, prompt);
    }
});

test('本轮纠正覆盖显式工具选择，补检索使用原问题而不丢失检索对象', () => {
    const state = { mcpEnabled: true, ragEnabled: true, routeOverrides: { tools: ['mcp.1.db.query'], forceRag: true } };
    const decision = { correction: detectChatRouteCorrection('不用工具，不要检索知识库') };
    assert.deepEqual(applyAutomaticExecutionDecision(state, decision), { mcpEnabled: false, ragEnabled: false });
    assert.equal(state.routeOverrides.excludeTools, true);
    assert.equal(state.routeOverrides.excludeRag, true);
    assert.equal(correctionRetrievalQuery('应该查知识库', [{ role: 'user', content: '差旅报销标准是什么？' }, { role: 'assistant', content: '此前回答' }]), '差旅报销标准是什么？');
    assert.equal(correctionRetrievalQuery('应该查知识库，年假有几天？', []), '应该查知识库，年假有几天？');
});

test('直接回答与原消息的工具限制在重新生成时仍优先于已有授权和自动只读', () => {
    const routing = { source: 'semantic_intent', tools: 'read_only', allowAutomaticRead: true, requestedCapabilities: ['data.query'] };
    for (const turn of [
        { modelContent: '请查询订单', continuationKind: 'mcp_skipped' },
        { modelContent: '不使用工具，继续', continuationKind: 'mcp_authorized' }
    ]) {
        const state = { ...turn, regenerate: true, mcpEnabled: true, routeOverrides: { tools: ['mcp.1.db.query'] } };
        applyAutomaticExecutionDecision(state, { action: 'direct_answer', routing }, { autoToolDiscoveryEnabled: true });
        assert.equal(state.routeOverrides.excludeTools, true);
        assert.equal(state.mcpEnabled, false);
        assert.equal(state.automaticReadCapabilities, undefined);
    }
});

test('明确补检索时只从当前用户的会话回溯原问题，忽略旧决策元数据', async () => {
    const result = await decideAutomaticChatExecution({ ...base, modelContent: '应该查知识库', sessionsRepository: {
        async listMessages(sessionId, userId, options) {
            assert.deepEqual([sessionId, userId, options.maxMessageId], ['owned-session', 9, 12]);
            return [
                { id: 10, role: 'user', content: '差旅报销标准是什么？' },
                { id: 11, role: 'assistant', route_metadata: { decisions: [{ decisionId: 'old' }] } },
                { id: 12, role: 'user', content: '应该查知识库' }
            ];
        }
    } }, { getConversationTasks: async () => [] });
    assert.equal(result.correction.retrievalQuery, '差旅报销标准是什么？');
    assert.equal('evidence' in result.correction, false);
});

test('关闭自动执行和任务准入后仍先撤销当前能力，再暂停唯一任务', async () => {
    const order = [];
    const result = await decideAutomaticChatExecution(base, {
        getConversationTasks: async () => [{ id: 'r1', active: true }],
        updateMetadata: async (id, patch, scope) => {
            order.push('restrict');
            assert.equal(id, 'r1'); assert.equal(scope.userId, 9);
            const updated = patch({ capabilityConstraints: { capabilities: ['data.query'] } });
            assert.deepEqual(updated.capabilityConstraints.capabilities, []);
            assert.equal(updated.capabilityConstraints.sourceMessageId, 12);
        },
        pauseAgentRun: async (id, owner) => { order.push('pause'); assert.equal(owner, user); return { id, status: 'needs_input' }; },
        resolveChatIntent: async () => { throw Error('明确纠正不能被后续模型推翻'); }
    });
    assert.deepEqual(order, ['restrict', 'pause']);
    assert.equal(result.action, 'direct_answer');
    assert.deepEqual(result.correction.pausedRunIds, ['r1']);
    assert.deepEqual(result.requiredCapabilities, []);
});

test('纠正对象不唯一和暂停失败时明确阻断，不声称任务已停止', async () => {
    const ambiguous = await decideAutomaticChatExecution(base, {
        getConversationTasks: async () => [{ id: 'a', active: true }, { id: 'b', active: true }],
        updateMetadata: async () => { throw Error('不能猜测目标'); }
    });
    assert.equal(ambiguous.reasonCode, 'multiple_correction_targets');
    const failed = await decideAutomaticChatExecution(base, {
        getConversationTasks: async () => [{ id: 'a', active: true }], updateMetadata: async () => {}, pauseAgentRun: async () => null
    });
    assert.equal(failed.reasonCode, 'correction_apply_failed');
    assert.equal(failed.action, 'clarify');
});

test('用户纠正无需查询历史决策或追加复核，临时语音和重新生成不操作历史任务', async () => {
    let reads = 0;
    const result = await decideAutomaticChatExecution({ ...base, sessionsRepository: { listMessages: async () => { reads++; return []; } } }, {
        getConversationTasks: async () => []
    });
    assert.equal(reads, 0);
    assert.equal('evidence' in result.correction, false);
    assert.equal(result.action, 'direct_answer');
    for (const flags of [{ ephemeralVoice: true }, { regenerate: true }]) {
        const skipped = await decideAutomaticChatExecution({ ...base, ...flags }, { getConversationTasks: async () => { throw Error('不可触碰任务'); } });
        assert.equal(skipped.reasonCode, 'not_evaluated');
    }
});

test('引用中的不要执行不能经旧方案分支撤销任务权限', async () => {
    const result = await decideAutomaticChatExecution({ ...base, modelContent: '他说“不要执行”，这是什么意思？', agentExecutionAllowed: true, autoExecutionEnabled: true }, {
        getConversationTasks: async () => [{ id: 'owned', active: true }], retrieveLongTermMemories: async () => [],
        updateMetadata: async () => { throw Error('引用不能修改任务权限'); },
        pauseAgentRun: async () => { throw Error('引用不能暂停任务'); },
        resolveChatIntent: async () => ({ action: 'direct_answer' })
    });
    assert.equal(result.action, 'direct_answer');
    assert.equal(result.correction, undefined);
});

test('续接纠正采用语义决策并记录原任务关联，不额外创建运行', async () => {
    const result = await decideAutomaticChatExecution({ ...base, modelContent: '继续刚才的任务，不要新建任务', agentExecutionAllowed: true, autoExecutionEnabled: true,
        sessionsRepository: { listMessages: async () => [{ id: 1, role: 'user', content: '分析订单' }] } }, {
        getConversationTasks: async () => [{ id: 'existing', active: true }], retrieveLongTermMemories: async () => [],
        resolveChatIntent: async () => ({ action: 'continue_run', continuationOf: 'existing' }),
    });
    assert.equal(result.action, 'continue_run');
    assert.equal(result.continuationOf, 'existing');
    assert.equal('correctionEvidence' in result, false);
});
