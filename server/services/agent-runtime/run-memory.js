const {
    buildLongTermMemoryContextMessage,
    compareMemoryRetrievalShadow,
    recordMemoryUsage,
    retrieveLongTermMemories
} = require('../long-term-memory');
const { getModelContextBudget } = require('../context-budget');
const { readTypedEnv } = require('../../config/env-registry');
const { getBeijingTimestamp } = require('../../time');
const { patchAgentRunMetadata: setRunMetadata } = require('../agent-run-metadata-patch');
const { parseJsonObject } = require('../agent-validators');
const { getAgentProfile, buildAgentProfileContext } = require('../agent-profile');
const { resolveResponsePreferences } = require('../agent-response-preferences');

async function resolveRunLongTermMemory({
    run,
    user,
    modelCfg,
    contextConfig = {},
    logger
} = {}) {
    const runId = run?.id;
    let longTermMemoryContext = '';
    let longTermMemoryMatches = [];
    const scope = {
        sessionId: run?.session_id || '',
        projectId: contextConfig?.projectId || parseJsonObject(run?.metadata)?.projectId || ''
    };
    let profileContext = '';
    let injectedMemoryMatches = [];
    try {
        longTermMemoryMatches = await retrieveLongTermMemories(user?.id, run?.goal, { user, ...scope });
        const profile = await getAgentProfile(user?.id);
        const effective = resolveResponsePreferences(profile, longTermMemoryMatches, { prompt: run?.goal || '' });
        longTermMemoryMatches = effective.memories;
        profileContext = buildAgentProfileContext(effective.profile);
        // 对话与持久任务采用相同偏好优先级，后续规划不能继续使用旧档案快照。
        const metadata = parseJsonObject(run?.metadata) || {};
        metadata.agentProfileContext = profileContext;
        metadata.agentProfileVersion = profile.version;
        run.metadata = metadata;
        await setRunMetadata(runId, { agentProfileVersion: profile.version });
        const message = buildLongTermMemoryContextMessage(longTermMemoryMatches, {
            // 模型路由/故障降级阶段可能尚未取得完整配置；预算模块支持空配置的
            // 无界安全回退，不能因读取 null 字段把正常记忆检索误记为失败。
            inputBudget: getModelContextBudget(modelCfg || {}).inputBudget
        });
        longTermMemoryContext = message?.content || '';
        if (longTermMemoryContext) {
            injectedMemoryMatches = longTermMemoryMatches.filter(memory => message.metadata?.memoryIds?.includes(memory.id));
            await setRunMetadata(runId, {
                memoryUsage: {
                    memoryIds: message.metadata?.memoryIds || [],
                    references: require('../agent-memory-evidence').captureMemoryReferences(injectedMemoryMatches),
                    reasons: message.metadata?.usageReasons || [],
                    capturedAt: getBeijingTimestamp()
                }
            });
            if (readTypedEnv('PIVOT_LONG_TERM_MEMORY_SHADOW_MODE')) {
                void compareMemoryRetrievalShadow(user?.id, run?.goal, longTermMemoryMatches, {
                    user,
                    sessionId: run?.session_id || '',
                    runId,
                    limit: longTermMemoryMatches.length
                }).catch(error => logger?.warn?.({ runId, err: error.message }, 'Agent 长期记忆影子排序比较失败'));
            }
        }
    } catch (error) {
        logger?.warn?.({ runId, userId: user?.id, err: error.message }, 'Agent 长期记忆检索失败，继续无记忆上下文执行');
    }

    // 排队和多轮规划都可能跨过撤回时间，发出前一并移除失效记忆派生的沟通风格。
    const refreshMemoryMessages = async messages => {
        if (!injectedMemoryMatches.length) return messages;
        const current = await require('../long-term-memory/memory-retrieval-query')
            .memoryMatchesCurrent(user.id, injectedMemoryMatches, scope).catch(() => false);
        if (current) return messages;
        return messages.filter(message => !(message.role === 'user' && typeof message.content === 'string'
            && message.content.startsWith('PIVOT_LONG_TERM_MEMORY_BEGIN') && (message.content === longTermMemoryContext || message.content.includes('记忆仅作参考数据'))))
            .map(message => message.role === 'system' && profileContext && typeof message.content === 'string'
                ? { ...message, content: message.content.replace(profileContext, '') } : message);
    };

    const injected = new Set();
    const trimmed = new Set();
    const recordActualMemoryUsage = async (eventType, matches) => {
        const recorded = eventType === 'injected' ? injected : trimmed;
        const selected = matches.filter(memory => !recorded.has(memory.id) && !injected.has(memory.id));
        if (!selected.length) return;
        await recordMemoryUsage(user?.id, selected, {
            eventType, sessionId: run?.session_id || '', runId, queryText: run?.goal,
            reason: eventType === 'trimmed' ? 'context_budget_trimmed' : ''
        });
        selected.forEach(memory => recorded.add(memory.id));
    };

    const recordPlannerMemoryUsage = async (messages = []) => {
        if (!longTermMemoryContext || injected.size === injectedMemoryMatches.length) return;
        const blocks = messages.map(message => typeof message.content === 'string' ? message.content
            : (Array.isArray(message.content) ? message.content.map(part => part.text || '').join('\n') : ''))
            .filter(text => text.includes('PIVOT_LONG_TERM_MEMORY_BEGIN'));
        const retained = injectedMemoryMatches.filter(memory => blocks.some(text => text.includes(JSON.stringify(memory.content))));
        await recordActualMemoryUsage('injected', retained);
        await recordActualMemoryUsage('trimmed', injectedMemoryMatches.filter(memory => !retained.includes(memory)));
    };

    return {
        longTermMemoryContext,
        recordPlannerMemoryUsage,
        refreshMemoryMessages
    };
}

module.exports = {
    resolveRunLongTermMemory
};
