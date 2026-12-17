const { trackModelRequest } = require('./model-request-monitor');
const { logger } = require('../logger');
const {
    buildChatCompletionsUrl,
    buildResponsesUrl,
    buildModelHeaders,
    convertChatMessagesToResponsesInput,
    shouldUseResponsesApi
} = require('./model-adapter');
const { extractModelText } = require('./chat-route-helpers');
const { countVisibleConversationMessages } = require('./chat-messages');
const { forwardChatCompletion } = require('./model-forwarder');
const { acquireModelCapacity } = require('./model-runtime');
const { auxiliaryTimeoutMs } = require('./model-timeouts');
const { buildThinkingControlPayload } = require('./models');
const { stripThoughtContent } = require('../llm');
const sessionsRepository = require('../repositories/sessions');

function normalizeTitleText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function stripTitleSourceText(value) {
    return String(value || '')
        .replace(/<thought>[\s\S]*?<\/thought>/gi, ' ')
        .replace(/\n{0,2}---\n【参考文档[^\n]*】\n[\s\S]*?\n---/g, ' ')
        .replace(/!\[([^\]]*)\]\([^)\s]*\)?/g, (_, alt) => {
            const name = String(alt || '').split(/[\\/]+/).filter(Boolean).pop() || '';
            return name ? `${name} 图片` : '图片';
        })
        .replace(/\[(?:附件|文件)\s*[:：]\s*((?:\\.|[^\]])+)\]\([^)\s]*\)?/g, (_, name) => (
            String(name || '').replace(/\\([\\[\]])/g, '$1').split(/[\\/]+/).filter(Boolean).pop() || '附件'
        ))
        .replace(/\[([^\]]+)\]\([^)\s]*\)?/g, '$1')
        .replace(/(?:\/uploads\/|\/api\/attachments\/)[^\s)\]]+/g, ' ')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/[`*_#>|~]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function truncateTitle(value, maxLength = 24) {
    const chars = Array.from(normalizeTitleText(value));
    return chars.length > maxLength ? chars.slice(0, maxLength).join('') : chars.join('');
}

function buildFallbackTitle(userMsg, aiMsg = '') {
    const userText = stripTitleSourceText(userMsg);
    if (userText) return truncateTitle(userText);

    const aiText = stripTitleSourceText(aiMsg);
    if (aiText) return truncateTitle(aiText);

    return '新对话';
}

function sanitizeGeneratedTitle(value, fallbackTitle) {
    // 端点忽略 chat_template_kwargs 时思考内容会直接落进标题，先剥掉思维链再清洗。
    let title = normalizeTitleText(stripThoughtContent(String(value ?? '')))
        .replace(/^#+\s*/, '')
        .replace(/^(会话)?标题\s*[:：]\s*/i, '')
        .replace(/^["'“”‘’《》【】「」\[\]\s]+|["'“”‘’《》【】「」\[\]\s]+$/g, '')
        .replace(/[。?!？！；;:：，,\s]+$/g, '')
        .replace(/^["'“”‘’《》【】「」\[\]\s]+|["'“”‘’《》【】「」\[\]\s]+$/g, '');

    title = title.split(/\n/)[0] || '';
    title = truncateTitle(title);

    if (!title || /^新对话/i.test(title) || /^untitled$/i.test(title)) {
        return fallbackTitle;
    }
    return title;
}

function buildInitialAutoTitles(userMsg) {
    const raw = String(userMsg || '').trim();
    const cleaned = stripTitleSourceText(userMsg);
    return new Set([
        '新对话',
        raw ? raw.slice(0, 15) + '...' : '',
        cleaned ? cleaned.slice(0, 15) + '...' : ''
    ].filter(Boolean).map(normalizeTitleText));
}

function shouldReplaceAutoTitle(currentTitle, userMsg) {
    const normalized = normalizeTitleText(currentTitle);
    if (!normalized) return true;
    if (buildInitialAutoTitles(userMsg).has(normalized)) return true;
    // 兼容纯附件首轮以文件名命名的默认标题，以及首轮截断带省略号的自动标题。
    if (/\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|gif|txt|md|csv)$/i.test(normalized)) return true;
    return false;
}

async function generateTitle(sessionId, userId, userMsg, aiMsg, modelCfg, user = null, options = {}) {
    const fallbackTitle = buildFallbackTitle(userMsg, aiMsg);
    let newTitle = fallbackTitle;
    const timeout = auxiliaryTimeoutMs();
    const deadline = AbortSignal.timeout(timeout);
    const monitored = trackModelRequest(modelCfg, { user: user || { id: userId }, source: 'chat_title', taskId: sessionId,
        signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline });
    const { signal } = monitored;
    let releaseCapacity;

    try {
        logger.info({ sessionId }, '正在生成会话标题');
        const promptMessages = [
            {
                role: 'user',
                content: [
                    'Generate a short, natural Chinese title for the dialogue below.',
                    'Requirements: 4-12 Chinese characters, no quotes, no explanation, and no generic titles like new chat or chat log.',
                    '',
                    `User: ${stripTitleSourceText(userMsg).slice(0, 600)}`,
                    `Assistant: ${stripTitleSourceText(aiMsg).slice(0, 600)}`
                ].join('\n')
            }
        ];
        releaseCapacity = await acquireModelCapacity(modelCfg, { signal, queueClass: monitored.queueClass });
        let rawTitleText = '';
        if (shouldUseResponsesApi(modelCfg.model_name, modelCfg)) {
            try {
                const responsesUrl = buildResponsesUrl(modelCfg.url, { appendV1ForLocal: false });
                const responsesRes = await forwardChatCompletion({
                    modelCfg,
                    user,
                    url: responsesUrl,
                    headers: buildModelHeaders(modelCfg, { acceptJson: true }),
                    data: {
                        model: modelCfg.model_name,
                        input: convertChatMessagesToResponsesInput(promptMessages),
                        stream: false,
                        store: false,
                        max_output_tokens: 32
                    },
                    signal
                });
                rawTitleText = extractModelText(responsesRes?.data);
            } catch (responsesErr) {
                if (![404, 405, 502, 503].includes(responsesErr.response?.status)) throw responsesErr;
            }
        }
        if (!rawTitleText) {
            const targetUrl = buildChatCompletionsUrl(modelCfg.url, { appendV1ForLocal: false });
            const response = await forwardChatCompletion({
                modelCfg,
                user,
                url: targetUrl,
                headers: buildModelHeaders(modelCfg),
                data: {
                    model: modelCfg.model_name,
                    messages: promptMessages,
                    max_tokens: 32,
                    temperature: 0.2,
                    // 标题只留 32 tokens 的输出预算，思考模式会把它整段吃掉导致标题为空或变成思维碎片。
                    ...buildThinkingControlPayload(modelCfg)
                },
                signal
            });
            rawTitleText = extractModelText(response?.data) || response?.data?.choices?.[0]?.message?.content;
        }
        newTitle = sanitizeGeneratedTitle(rawTitleText, fallbackTitle);
    } catch (e) {
        logger.warn({ sessionId, code: e.code, timeoutMs: timeout }, '会话标题生成失败，已使用本地兜底标题');
    } finally { monitored.finish(); releaseCapacity?.(); }

    const session = await sessionsRepository.getSessionTitle(sessionId, userId);
    if (!session) return null;

    if (!shouldReplaceAutoTitle(session.title, userMsg)) {
        logger.info({ sessionId, currentTitle: session.title }, '跳过标题更新：当前标题疑似已被用户修改');
        return null;
    }

    await sessionsRepository.updateSessionTitle(sessionId, userId, newTitle);
    logger.info({ sessionId, newTitle }, '会话标题已更新');
    return newTitle;
}

async function maybeGenerateTitle(sessionId, userId, userMsg, assistantContent, modelCfg, user = null) {
    const msgCount = await countVisibleConversationMessages(sessionId, userId);
    if (msgCount <= 4) {
        return await generateTitle(sessionId, userId, userMsg, assistantContent, modelCfg, user);
    }
    return null;
}

module.exports = {
    buildFallbackTitle,
    generateTitle,
    maybeGenerateTitle,
    sanitizeGeneratedTitle,
    shouldReplaceAutoTitle,
    stripTitleSourceText,
    truncateTitle
};
