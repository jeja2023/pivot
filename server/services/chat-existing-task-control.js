const { detectChatTaskControl } = require('./chat-auto-execution');
const { explicitContinuationTarget, explicitContinuationUpdate } = require('./chat-intent-consistency');
const { getConversationTasks } = require('./chat-task-continuation');
const { detectChatRouteCorrection } = require('./chat-route-correction');
const { getTurnStatus } = require('../repositories/chat-conversation-turns');
const { sessionToolPreference } = require('./chat-request-constraints');

async function resolveExistingChatTaskAction({ prompt, sessionId, userId, legacyAutomationEnabled, requestKey }, deps = {}) {
    const control = detectChatTaskControl(prompt);
    if (control) return control;
    const correction = detectChatRouteCorrection(prompt);
    const preference = sessionToolPreference(prompt);
    if (preference && !/[，,。！？!?；;\n]/u.test(prompt.trim().replace(/[。！!]+$/u, ''))) {
        return { action: 'tool_preference', reasonCode: 'session_tool_preference', correction };
    }
    if (correction?.sourceRevocation) return { action: 'acknowledge_correction', correction, reasonCode: 'source_revocation',
        ...(correction.routeOverrides.excludeRag ? { knowledgeScope: { collectionIds: [], tagNames: [], cleared: true } } : {}) };
    if (!explicitContinuationUpdate(prompt)) return null;
    const prior = typeof requestKey === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(requestKey)
        ? await (deps.getTurnStatus || getTurnStatus)(sessionId, userId, requestKey, { includeTaskControl: true }) : null;
    if (prior ? !prior.task_control : legacyAutomationEnabled) return null;
    const tasks = await (deps.getConversationTasks || getConversationTasks)(sessionId, userId, { activeOnly: true });
    const candidates = prior ? tasks.filter(task => task.id === prior.continuation_of) : tasks;
    const target = explicitContinuationTarget(prompt, candidates, { allowPaused: true });
    if (!target) return prior || tasks.length ? { action: 'clarify', reasonCode: 'ambiguous_existing_task',
        question: '请在对应的任务卡上继续，或确认当前任务是否仍可接收要求。' } : null;
    const hasUpdate = Object.keys(target.continuationUpdate).length > 0;
    return {
        action: 'continue_run', reasonCode: 'existing_task_continuation', existingOnly: true, continuationOf: target.id,
        objective: hasUpdate ? `${target.goal || '继续当前任务'}。本轮更新：${prompt}` : target.goal,
        businessScope: { ...target.businessScope, ...target.continuationUpdate },
        constraints: [...(target.constraints || []), ...(hasUpdate ? [prompt] : [])],
        deliverables: target.deliverables, acceptance: target.acceptance
    };
}

module.exports = { resolveExistingChatTaskAction };
