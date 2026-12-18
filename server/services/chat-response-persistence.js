'use strict';

const { buildRouteMetadata } = require('./semantic-router');

async function persistFinalChatResponse({
    persistAssistantResponse, sessionId, userId, userMessageId, user, modelCfg, visibleContent, assistantContent,
    assistantTokens, costTime, tokensPerSec, routePlan, providerUsage, modelUsage, asyncTitle = false
} = {}) {
    if (routePlan) routePlan.providerUsage = providerUsage || routePlan.providerUsage || null;
    return persistAssistantResponse({
        sessionId, userId, userMessageId, user, modelCfg, visibleContent, assistantContent, assistantTokens,
        costTime, tps: tokensPerSec, providerUsage, modelUsage, asyncTitle, routeMetadata: routePlan ? buildRouteMetadata(routePlan) : null
    });
}

module.exports = { persistFinalChatResponse };
