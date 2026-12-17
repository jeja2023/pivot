const { auxiliaryTimeoutMs } = require('./model-timeouts');
const crypto = require('node:crypto');
const { readTypedEnv } = require('../config/env-registry');

function getChatAutoRouteConfig(env = process.env) {
    const ragThreshold = readTypedEnv('PIVOT_CHAT_ROUTE_RAG_THRESHOLD', env);
    const ragGrayThreshold = Math.min(
        ragThreshold,
        readTypedEnv('PIVOT_CHAT_ROUTE_RAG_GRAY_THRESHOLD', env)
    );
    return {
        enabled: readTypedEnv('PIVOT_CHAT_AUTO_ROUTE_ENABLED', env),
        autoRagEnabled: readTypedEnv('PIVOT_CHAT_AUTO_RAG_ENABLED', env),
        autoToolDiscoveryEnabled: readTypedEnv('PIVOT_CHAT_AUTO_TOOL_DISCOVERY_ENABLED', env),
        autoExecutionEnabled: readTypedEnv('PIVOT_CHAT_AUTO_EXECUTION_ENABLED', env),
        legacyAutomationEnabled: readTypedEnv('PIVOT_CHAT_LEGACY_AUTOMATION_ENABLED', env),
        directPathEnabled: readTypedEnv('PIVOT_CHAT_DIRECT_PATH_ENABLED', env),
        shadowMode: readTypedEnv('PIVOT_CHAT_ROUTE_SHADOW_MODE', env),
        maxToolCandidates: readTypedEnv('PIVOT_CHAT_ROUTE_MAX_TOOL_CANDIDATES', env),
        maxCollections: readTypedEnv('PIVOT_CHAT_ROUTE_MAX_COLLECTIONS', env),
        ragThreshold,
        ragGrayThreshold,
        toolThreshold: readTypedEnv('PIVOT_CHAT_ROUTE_TOOL_THRESHOLD', env),
        embeddingTimeoutMs: env === process.env ? auxiliaryTimeoutMs() : readTypedEnv('MODEL_AUXILIARY_TIMEOUT_MS', env),
        promptCacheEnabled: readTypedEnv('PIVOT_CHAT_PROMPT_CACHE_ENABLED', env),
        promptCacheTtl: readTypedEnv('PIVOT_CHAT_PROMPT_CACHE_TTL', env)
    };
}

function getChatIntentConfig(overrides = {}) {
    return {
        mode: readTypedEnv('PIVOT_CHAT_INTENT_MODE'),
        timeoutMs: auxiliaryTimeoutMs(),
        rolloutPercent: readTypedEnv('PIVOT_CHAT_INTENT_ROLLOUT_PERCENT'),
        ...overrides
    };
}

function getChatExecutionPolicy(runtime = require('./runtime-settings').getChatAgentRuntimeConfig(), route = getChatAutoRouteConfig()) {
    const agentExecutionEnabled = runtime.agentExecutionEnabled === true;
    const requested = agentExecutionEnabled && runtime.autoExecutionEnabled === true;
    const chatGenericAgentEnabled = requested && route.enabled && !route.shadowMode;
    const legacyAutomationEnabled = requested && route.legacyAutomationEnabled === true
        && !readTypedEnv('PIVOT_MODEL_GATE_PLANNING');
    const autoExecutionEnabled = legacyAutomationEnabled && chatGenericAgentEnabled;
    return { agentExecutionEnabled, autoExecutionEnabled, chatGenericAgentEnabled, legacyAutomationEnabled };
}

function chatIntentApplies(config, userId, sessionId) {
    if (config.mode !== 'active') return false;
    const key = `${userId}:${sessionId}`;
    const bucket = crypto.createHash('sha256').update(key).digest().readUInt32BE(0) % 100;
    return bucket < config.rolloutPercent;
}

module.exports = { getChatAutoRouteConfig, getChatExecutionPolicy, getChatIntentConfig, chatIntentApplies };
