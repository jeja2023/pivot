const {
    assertSafeOutboundHost,
    createSafeHttpAgents,
    getSafeOutboundOptionsForUser,
    validateModelUrl
} = require('../security');

function isLocalDevUrl(url) {
    const text = String(url || '').toLowerCase();
    return text.includes('localhost') || text.includes('127.0.0.1');
}

function normalizeModelBaseUrl(url, options = {}) {
    const { appendV1 = true, appendV1ForLocal = true } = options;
    let baseUrl = String(url || '').trim().replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/, '');
    if (appendV1 && !baseUrl.includes('/v1') && (appendV1ForLocal || !isLocalDevUrl(baseUrl))) {
        baseUrl += '/v1';
    }
    return baseUrl;
}

function buildChatCompletionsUrl(url, options = {}) {
    const baseUrl = normalizeModelBaseUrl(url, options).replace(/\/+$/, '');
    return baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
}

function buildResponsesUrl(url, options = {}) {
    return `${normalizeModelBaseUrl(url, options).replace(/\/(?:chat\/completions|responses)$/, '').replace(/\/+$/, '')}/responses`;
}

const RESPONSES_API_MODEL_PATTERN = /(?:^|[/:\s_-])(?:gpt-5|o1|o3|o4)(?:[/:\s_.-]|$)/i;

function shouldUseResponsesApi(modelName, modelCfg = {}) {
    if (/\/responses\/?$/.test(String(modelCfg.url || ''))) return true;
    const name = String(modelName || '').trim();
    return RESPONSES_API_MODEL_PATTERN.test(name);
}

function normalizeModelUserAgent(raw) {
    if (raw === undefined) return { value: undefined };
    if (typeof raw !== 'string' || raw.length > 512 || /[^\x20-\x7e]/.test(raw)) {
        return { error: 'User-Agent 仅支持最多 512 个可打印 ASCII 字符，请去掉换行或其他特殊字符。' };
    }
    return { value: raw.trim() };
}

function buildModelAuthHeaders(modelCfg) {
    return {
        'Authorization': modelCfg?.api_key ? `Bearer ${modelCfg.api_key}` : undefined,
        'x-api-key': modelCfg?.api_key || undefined,
        'User-Agent': normalizeModelUserAgent(modelCfg?.user_agent).value || 'Pivot-AI-Client/1.0'
    };
}

function buildModelHeaders(modelCfg, options = {}) {
    const headers = {
        ...buildModelAuthHeaders(modelCfg),
        'Content-Type': 'application/json'
    };
    if (options.acceptJson) headers.Accept = 'application/json';
    return headers;
}

function getModelRuntimeGuardUser(modelCfg, user = null) {
    if (!modelCfg?.user_id) return { role: 'admin' };
    return user || {};
}

function getModelRuntimeGuardOptions(modelCfg, user = null) {
    const guardUser = getModelRuntimeGuardUser(modelCfg, user);
    return getSafeOutboundOptionsForUser(guardUser, {
        allowPrivateEnv: 'ALLOW_PRIVATE_MODEL_URLS',
        allowExplicitLoopbackForAdmin: true
    });
}

async function assertSafeModelRuntimeUrl(modelCfg, url, user = null) {
    const parsed = validateModelUrl(url || modelCfg?.url, { role: 'admin' });
    await assertSafeOutboundHost(parsed.hostname, getModelRuntimeGuardOptions(modelCfg, user));
    return parsed;
}

function createSafeModelHttpAgents(modelCfg, user = null) {
    return createSafeHttpAgents(getModelRuntimeGuardOptions(modelCfg, user));
}

function convertChatMessagesToResponsesInput(messages = []) {
    return messages.map(message => {
        const role = message.role;
        let content = message.content;


        if (Array.isArray(content)) {
            content = content.map(part => {
                if (part?.type === 'image_url' && part.image_url?.url) {
                    return {
                        type: 'input_image',
                        image_url: part.image_url.url
                    };
                }
                return part?.type === 'text' ? { ...part, type: role === 'assistant' ? 'output_text' : 'input_text' } : part;
            });
        }

        return { role, content };
    });
}

function isDeepSeekApi(value) {
    try { return new URL(value).hostname === 'api.deepseek.com'; } catch (_) { return false; }
}

module.exports = {
    isDeepSeekApi,
    buildChatCompletionsUrl,
    buildModelAuthHeaders,
    buildModelHeaders,
    normalizeModelUserAgent,
    buildResponsesUrl,
    assertSafeModelRuntimeUrl,
    createSafeModelHttpAgents,
    convertChatMessagesToResponsesInput,
    isLocalDevUrl,
    normalizeModelBaseUrl,
    shouldUseResponsesApi
};
