const { getAccessibleModelAsync, getModelDailyUsageAsync, normalizeThinkingEffortOverride } = require('./models');
const {
    ContextLengthExceededError,
    buildContextLengthExceededPayload,
    fitMessagesToContextBudget
} = require('./context-budget');
const { normalizeRegenerateFlag } = require('./chat-route-helpers');
const { normalizeRouteOverrides } = require('./semantic-router');
const sessionsRepository = require('../repositories/sessions');
const { resolveChatRequestScope } = require('./chat-request-scope');

function normalizeCapabilityPreference(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return ['auto', 'enabled', 'disabled'].includes(normalized) ? normalized : '';
}

function normalizeChatContinuationKind(value) {
    const kind = String(value || '').trim().toLowerCase();
    return ['mcp_authorized', 'mcp_skipped', 'task_fallback_direct'].includes(kind) ? kind : '';
}

function buildChatRequestState(req) {
    const body = req.body || {};
    const content = body.content;
    const displayContent = body.displayContent;
    const modelContent = String(content || '').trim();
    const requestedMode = String(body.chatMode || body.mode || '').trim().toLowerCase();
    const autoRouteEnabled = body.autoRouteEnabled !== false;
    const ragPreference = normalizeCapabilityPreference(body.ragPreference);
    const routeOverrides = normalizeRouteOverrides(body.routeOverrides);
    const mcpToolAllowlist = Array.isArray(body.mcpToolAllowlist)
        ? [...new Set(body.mcpToolAllowlist
            .map(value => String(value || '').trim())
            .filter(value => value && value.length <= 240))]
            .slice(0, 300)
        : null;
    const requestScope = resolveChatRequestScope(modelContent, { ...body, ragPreference, routeOverrides });
    return {
        timing: { startedAt: Date.now(), firstContentMs: null },
        content,
        displayContent,
        regenerate: normalizeRegenerateFlag(body.regenerate),
        regenerateMessageId: Number.isSafeInteger(Number(body.regenerateMessageId)) && Number(body.regenerateMessageId) > 0
            ? Number(body.regenerateMessageId)
            : null,
        // 授权后继续同一条消息会复用 regenerate 的消息读取机制，但它不是用户
        // 点击“重新生成”。保留明确来源，避免审计日志误导用户和管理员。
        continuationKind: normalizeChatContinuationKind(body.continuationKind || body.continuation_kind),
        chatMode: requestedMode === 'agent' ? 'agent' : 'normal',
        blenderMode: body.blenderMode === true,
        modelingScene: body.blenderMode === true ? body.modelingScene : undefined,
        ephemeralVoice: body.ephemeralVoice === true,
        voiceSessionId: String(body.voiceSessionId || body.voice_session_id || '').trim().slice(0, 128),
        voiceHistory: body.ephemeralVoice === true ? require('./chat-voice-context').normalizeVoiceHistory(body.voiceHistory) : [],
        autoRouteEnabled,
        routeOverrides,
        rawKnowledgeOverrides: body.routeOverrides,
        requestScope,
        ragPreference,
        mcpEnabled: Boolean(body.mcpEnabled) && Boolean(body.mcpConfirmed),
        mcpToolAllowlist,
        // `auto` 默认允许自适应路由决定是否检索，以兼容未发送该字段的旧
        // 客户端；只有明确传入 false 才关闭许可。关闭自动路由/影子模式时
        // 是否实际检索由语义路由器按显式请求另行判断，不能等同于全量检索。
        ragEnabled: requestScope.excludeKnowledge || ragPreference === 'disabled'
            ? false
            : ragPreference === 'enabled'
                ? true
                : body.ragEnabled !== false,
        ragScope: body.ragScope && typeof body.ragScope === 'object' ? body.ragScope : {},
        sessionId: String(body.sessionId || '').trim(),
        modelId: body.modelId ? parseInt(body.modelId, 10) : null,
        thinkingEffort: normalizeThinkingEffortOverride(body.thinkingEffort ?? body.thinking_effort ?? body.reasoning_effort),
        userId: req.user.id,
        modelContent,
        visibleContent: String(displayContent || modelContent).trim()
    };
}

async function validateChatPreflight({ state, user, req, logAction, taskControl = false }) {
    const { sessionId, userId, modelId, modelContent } = state;
    const session = await sessionsRepository.getChatSessionContext(sessionId, userId);
    if (!session) {
        return { error: { error: '无权访问或会话不存在', code: 'FORBIDDEN' } };
    }

    if (taskControl) return { session, modelCfg: { id: null, name: '任务控制' } };

    const modelCfg = await getAccessibleModelAsync(modelId, user);
    if (!modelCfg) {
        return { error: { error: '未找到可用的模型配置', code: 'MODEL_NOT_FOUND' } };
    }

    if (modelCfg.secret_error) {
        return { error: { error: `${modelCfg.secret_error}，请重新保存该模型的 API Key`, code: 'API_KEY_ERROR' }, modelCfg };
    }

    try {
        fitMessagesToContextBudget([{ role: 'user', content: modelContent }], modelCfg);
    } catch (e) {
        if (e instanceof ContextLengthExceededError || e.code === 'CONTEXT_LENGTH_EXCEEDED') {
            req?.log?.warn?.({
                sessionId,
                userId,
                modelId: modelCfg.id,
                contentLength: modelContent.length,
                contextBudget: e.metadata
            }, '聊天请求因当前输入超限被拦截');
            return { error: buildContextLengthExceededPayload(e), modelCfg };
        }
        throw e;
    }

    if (modelCfg.daily_token_limit && modelCfg.daily_token_limit > 0) {
        const usedToday = await getModelDailyUsageAsync(userId, modelCfg.id);
        if (usedToday >= modelCfg.daily_token_limit) {
            logAction?.(req, '模型额度拦截', `模型: ${modelCfg.name}，今日已用 ${usedToday}/${modelCfg.daily_token_limit}`);
            return {
                error: {
                    error: `该模型今日额度已用完（${usedToday}/${modelCfg.daily_token_limit} Tokens）`,
                    code: 'QUOTA_EXCEEDED'
                },
                modelCfg
            };
        }
    }

    return { session, modelCfg };
}

module.exports = {
    buildChatRequestState,
    validateChatPreflight
};
