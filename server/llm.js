const { createChatAttachmentTextCache } = require('./services/chat-attachment-text-cache');
const { imageFileToDataUrl, getMaxImagesPerMessage } = require('./image-safety');
const { resolveUploadUrlPath, toProjectRelativePath } = require('./security');
const {
    DEFAULT_MEMORY_THRESHOLD,
    MEMORY_CONFIG_KEYS,
    normalizeMemoryThreshold
} = require('./services/memory-config');
const { getGlobalContextRuntimeConfig } = require('./services/runtime-settings');
const { getAppSettingValue } = require('./services/app-settings');
const { getAttachmentContextLimit } = require('./services/resource-limits');

const THRESHOLD = DEFAULT_MEMORY_THRESHOLD;

async function loadSessionMessages(sessionId, userId, options = {}) {
    const rows = await require('./repositories/sessions').listContextMessages(sessionId, userId, options);
    return require('./services/chat-knowledge-history').presentKnowledgeMessages(rows, options.user || { id: userId });
}

function orderMessagesForContext(messages = []) {
    const summaryMessages = messages.filter(m => Number(m.is_summary) && !Number(m.context_archived));
    const activeMessages = messages.filter(m => !Number(m.context_archived) && !Number(m.is_summary));
    return [...summaryMessages, ...activeMessages];
}

function estimateTokens(text) {
    if (!text) return 0;
    const value = String(text);
    let chineseChars = 0;
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code >= 0x4e00 && code <= 0x9fa5) chineseChars += 1;
    }
    const otherChars = value.length - chineseChars;
    return Math.ceil(chineseChars * 2 + otherChars * 0.5);
}

const THOUGHT_BLOCK_PATTERNS = [
    /<thought\b[^>]*>[\s\S]*?<\/thought>/gi,
    /<thought\b[^>]*>[\s\S]*$/gi,
    /<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi,
    /<thinking\b[^>]*>[\s\S]*$/gi,
    /<think\b[^>]*>[\s\S]*?<\/think>/gi,
    /<think\b[^>]*>[\s\S]*$/gi
];

function stripThoughtContent(text = '') {
    let value = String(text || '');
    THOUGHT_BLOCK_PATTERNS.forEach(pattern => {
        value = value.replace(pattern, '\n');
    });
    return value.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const INTERNAL_AGENT_BLOCK_PATTERN = /PIVOT_(WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*?PIVOT_\1_END[ \t]*(?:\r?\n)?/gi;
const INTERNAL_AGENT_UNTERMINATED_PATTERN = /PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*$/gi;
const INTERNAL_AGENT_MARKER_PATTERN = /^\s*PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_(?:BEGIN|END)\s*$/gim;

/** 删除只供模型使用的 Agent 上下文，防止世界状态、工具结果标记进入用户正文。 */
function stripInternalAgentScaffolding(text = '') {
    return String(text || '')
        .replace(INTERNAL_AGENT_BLOCK_PATTERN, '')
        .replace(INTERNAL_AGENT_UNTERMINATED_PATTERN, '')
        .replace(INTERNAL_AGENT_MARKER_PATTERN, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** 用户可见文本统一清洗入口；代码块中的英文语法不翻译，只清除内部控制内容。开启对话思考时可按需保留思考块。 */
function sanitizeUserVisibleText(text = '', { preserveThought = false } = {}) {
    const cleaned = stripInternalAgentScaffolding(String(text || ''));
    return preserveThought ? cleaned : stripVisibleReasoningScaffold(cleaned);
}

/** 流式删除跨 chunk 的内部 Agent 区块，避免最终答案干净但过程仍泄漏。 */
function createInternalAgentScaffoldStreamFilter() {
    let buffer = '';
    let dropping = '';
    const starts = /PIVOT_(WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN\b/i;

    function drain() {
        let output = '';
        while (true) {
            if (dropping) {
                const end = new RegExp(`PIVOT_${dropping}_END\\b`, 'i');
                const match = end.exec(buffer);
                if (!match) {
                    buffer = buffer.slice(-48);
                    return output;
                }
                buffer = buffer.slice(match.index + match[0].length);
                dropping = '';
                continue;
            }
            const match = starts.exec(buffer);
            if (!match) {
                // 保留足够的尾部，以识别被拆到下一个流片段的标记。
                const keep = 48;
                if (buffer.length <= keep) return output;
                output += buffer.slice(0, -keep);
                buffer = buffer.slice(-keep);
                return output;
            }
            output += buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            dropping = match[1].toUpperCase();
        }
    }

    return {
        push(chunk = '') {
            buffer += String(chunk || '');
            return drain();
        },
        finish(fallback = '') {
            buffer += String(fallback || '');
            const output = drain() + (dropping ? '' : stripInternalAgentScaffolding(buffer));
            buffer = '';
            dropping = '';
            return output;
        }
    };
}

function stripVisibleReasoningScaffold(text = '') {
    let value = stripThoughtContent(text);
    const hasScaffold = [
        /^Analyze User Input:\s*$/gim,
        /^Key constraints from system prompt:\s*$/gim,
        /^Formulate Response\b.*:\s*$/gim,
        /^Draft:\s*$/gim,
        /^Check Constraints:\s*$/gim,
        /^All good\. Proceed\.\s*$/gim,
        /^Output matches the draft\.[\s\S]*$/gim
    ].some(pattern => pattern.test(value));
    if (!hasScaffold) return value;

    const lines = value.split(/\r?\n/);
    const draftIndex = lines.findIndex(line => /^Draft:\s*$/i.test(line.trim()));
    if (draftIndex >= 0) {
        const answerLines = [];
        for (let i = draftIndex + 1; i < lines.length; i += 1) {
            const line = lines[i];
            if (/^Check Constraints:\s*$/i.test(line.trim())) break;
            answerLines.push(line);
        }
        const answer = answerLines.join('\n').trim();
        if (answer) return answer;
    }

    return value
        .replace(/^[\s\S]*?(?:Draft:\s*)/i, '')
        .replace(/(?:Check Constraints:|All good\. Proceed\.|Output matches the draft\.)[\s\S]*$/i, '')
        .trim();
}

const VISIBLE_REASONING_PREFIXES = [
    'analyze user input:',
    'key constraints from system prompt:',
    'formulate response',
    'draft:',
    'check constraints:',
    'user says:'
];

const VISIBLE_REASONING_START_PATTERN = /^(?:Analyze User Input:|Key constraints from system prompt:|Formulate Response\b.*:|Draft:|Check Constraints:|User says:)/im;
const VISIBLE_REASONING_DRAFT_PATTERN = /^Draft:\s*/im;
const VISIBLE_REASONING_STOP_PATTERN = /(?:^|\r?\n)(?:Check Constraints:|All good\. Proceed\.|Output matches the draft\.)/i;
const LEADING_THOUGHT_OPEN_PATTERN = /^\s*<(think|thought|thinking)\b[^>]*>/i;
const STREAM_FILTER_HOLD_CHARS = 32;

function isPotentialVisibleReasoningPrefix(text = '') {
    const value = String(text || '').trimStart().toLowerCase();
    if (!value) return true;
    return VISIBLE_REASONING_PREFIXES.some(prefix => prefix.startsWith(value) || value.startsWith(prefix));
}

function createVisibleReasoningStreamFilter() {
    let buffer = '';
    let mode = 'probe';
    let answerStarted = false;
    let stopped = false;
    let seenContentChunk = false;

    const consumeLeadingThoughtTag = () => {
        const open = buffer.match(LEADING_THOUGHT_OPEN_PATTERN);
        if (!open) return false;
        const tag = open[1].toLowerCase();
        const closePattern = new RegExp(`</${tag}>`, 'i');
        const rest = buffer.slice(open.index + open[0].length);
        const close = rest.search(closePattern);
        if (close === -1) {
            buffer = '';
            mode = `drop-${tag}`;
            return true;
        }
        const closeTag = rest.match(closePattern)?.[0] || '';
        buffer = rest.slice(close + closeTag.length);
        return true;
    };

    const consumeDroppedThoughtTag = () => {
        const tag = mode.replace(/^drop-/, '');
        const closePattern = new RegExp(`</${tag}>`, 'i');
        const close = buffer.search(closePattern);
        if (close === -1) {
            buffer = '';
            return '';
        }
        const closeTag = buffer.match(closePattern)?.[0] || '';
        buffer = buffer.slice(close + closeTag.length);
        mode = 'probe';
        return drain(false);
    };

    const drainScaffold = (final = false) => {
        if (stopped) {
            buffer = '';
            return '';
        }

        if (!answerStarted) {
            const draft = buffer.match(VISIBLE_REASONING_DRAFT_PATTERN);
            if (!draft) {
                if (!final) return '';
                const clean = stripVisibleReasoningScaffold(buffer);
                buffer = '';
                stopped = true;
                return clean;
            }
            buffer = buffer.slice(draft.index + draft[0].length);
            answerStarted = true;
        }

        const stop = buffer.search(VISIBLE_REASONING_STOP_PATTERN);
        if (stop !== -1) {
            const output = buffer.slice(0, stop).trimEnd();
            buffer = '';
            stopped = true;
            return output;
        }

        if (final) {
            const output = buffer.trimEnd();
            buffer = '';
            return output;
        }

        if (buffer.length <= STREAM_FILTER_HOLD_CHARS) return '';
        const output = buffer.slice(0, -STREAM_FILTER_HOLD_CHARS);
        buffer = buffer.slice(-STREAM_FILTER_HOLD_CHARS);
        return output;
    };

    function drain(final = false) {
        let output = '';
        let progressed = true;

        while (progressed) {
            progressed = false;
            if (mode.startsWith('drop-')) {
                output += consumeDroppedThoughtTag();
                progressed = mode === 'probe' && buffer.length > 0;
            } else if (mode === 'probe') {
                if (consumeLeadingThoughtTag()) {
                    progressed = mode === 'probe' && buffer.length > 0;
                    continue;
                }
                if (VISIBLE_REASONING_START_PATTERN.test(buffer)) {
                    mode = 'scaffold';
                    output += drainScaffold(final);
                    progressed = false;
                } else if (!isPotentialVisibleReasoningPrefix(buffer) || final) {
                    mode = 'plain';
                    output += buffer;
                    buffer = '';
                }
            } else if (mode === 'scaffold') {
                output += drainScaffold(final);
            } else if (mode === 'plain') {
                output += buffer;
                buffer = '';
            }
        }

        return output;
    }

    return {
        push(chunk = '') {
            const value = String(chunk || '');
            if (!value || stopped) return '';
            seenContentChunk = true;
            buffer += value;
            return drain(false);
        },
        finish(fallbackText = '') {
            const output = drain(true);
            if (output) return output;
            if (!seenContentChunk && fallbackText) return stripVisibleReasoningScaffold(fallbackText);
            return '';
        }
    };
}

function stripThoughtContentFromContent(content) {
    if (typeof content === 'string') return stripThoughtContent(content);
    if (Array.isArray(content)) {
        return content
            .map(part => {
                if (typeof part === 'string') return stripThoughtContent(part);
                if (!part || typeof part !== 'object') return part;
                const next = { ...part };
                if (typeof next.text === 'string') {
                    next.text = stripThoughtContent(next.text);
                }
                if (typeof next.content === 'string') {
                    next.content = stripThoughtContent(next.content);
                } else if (Array.isArray(next.content)) {
                    next.content = stripThoughtContentFromContent(next.content);
                }
                return next;
            })
            .filter(part => {
                if (typeof part === 'string') return part.trim().length > 0;
                if (!part || typeof part !== 'object') return true;
                if (part.type === 'text' && typeof part.text === 'string') {
                    return part.text.trim().length > 0;
                }
                return true;
            });
    }
    if (content && typeof content === 'object') {
        const next = { ...content };
        if (typeof next.text === 'string') {
            next.text = stripThoughtContent(next.text);
        }
        if (typeof next.content === 'string') {
            next.content = stripThoughtContent(next.content);
        } else if (Array.isArray(next.content)) {
            next.content = stripThoughtContentFromContent(next.content);
        }
        return next;
    }
    return content;
}

function contentHasContextValue(content) {
    if (typeof content === 'string') return content.trim().length > 0;
    if (Array.isArray(content)) {
        return content.some(part => {
            if (typeof part === 'string') return part.trim().length > 0;
            if (!part || typeof part !== 'object') return false;
            if (typeof part.text === 'string' && part.text.trim()) return true;
            if (typeof part.content === 'string' && part.content.trim()) return true;
            if (Array.isArray(part.content)) return contentHasContextValue(part.content);
            return Boolean(part.image_url || part.type === 'image_url' || part.type === 'input_image');
        });
    }
    if (content && typeof content === 'object') {
        if (typeof content.text === 'string') return content.text.trim().length > 0;
        if (typeof content.content === 'string') return content.content.trim().length > 0;
        if (Array.isArray(content.content)) return contentHasContextValue(content.content);
        return Boolean(content.image_url || content.type === 'image_url' || content.type === 'input_image');
    }
    return false;
}

const { toolHistoryContent } = require('./services/chat-tool-history');

function getMessageContentForContext(message = {}) {
    const content = message.content ?? '';
    if (message.role !== 'assistant') return content;
    return toolHistoryContent({ role: message.role, content: stripThoughtContentFromContent(content) });
}

function getMessageTextForContext(message = {}) {
    const content = getMessageContentForContext(message);
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(part => {
                if (typeof part === 'string') return part;
                if (!part || typeof part !== 'object') return '';
                if (typeof part.text === 'string') return part.text;
                if (typeof part.content === 'string') return part.content;
                if (Array.isArray(part.content)) return getMessageTextForContext({ ...message, content: part.content });
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }
    return content ? JSON.stringify(content) : '';
}

function getStoredMessageContextTokens(message = {}) {
    if (message.context_token_count !== null && message.context_token_count !== undefined) {
        const storedContextTokens = Number(message.context_token_count);
        if (Number.isFinite(storedContextTokens) && storedContextTokens >= 0) return storedContextTokens;
    }
    if (message.role === 'assistant') {
        return estimateTokens(getMessageTextForContext(message));
    }
    const storedTokens = Number(message.token_count || 0);
    return storedTokens > 0 ? storedTokens : estimateTokens(String(message.content || ''));
}

function buildContextMetaFromTotals({ activeTokens = 0, summaryTokens = 0, archivedCount = 0, summaryCount = 0, activeCount = 0 } = {}, modelCfg) {
    const safeActiveTokens = Math.max(0, Number(activeTokens) || 0);
    const safeSummaryTokens = Math.max(0, Number(summaryTokens) || 0);
    const threshold = getMemoryThreshold();
    const effectiveThreshold = require('./services/chat-context-compaction').compactionThreshold(modelCfg, threshold);
    const totalTokens = safeActiveTokens + safeSummaryTokens;
    const ratio = effectiveThreshold > 0 ? totalTokens / effectiveThreshold : 0;
    return {
        threshold,
        effectiveThreshold,
        modelId: modelCfg?.id ?? null,
        activeTokens: safeActiveTokens,
        summaryTokens: safeSummaryTokens,
        totalTokens,
        archivedCount: Math.max(0, Number(archivedCount) || 0),
        summaryCount: Math.max(0, Number(summaryCount) || 0),
        activeCount: Math.max(0, Number(activeCount) || 0),
        ratio: Math.max(0, Math.min(1, ratio)),
        percent: Math.min(999, Math.round(ratio * 100)),
        status: ratio >= 0.9 ? 'critical' : ratio >= 0.75 ? 'warn' : 'ok'
    };
}

function getMemoryThreshold() {
    try {
        const runtimeThreshold = getGlobalContextRuntimeConfig().memoryThreshold;
        if (runtimeThreshold > 0) return runtimeThreshold;
        return normalizeMemoryThreshold(getAppSettingValue(MEMORY_CONFIG_KEYS.threshold), DEFAULT_MEMORY_THRESHOLD);
    } catch (_err) {
        return DEFAULT_MEMORY_THRESHOLD;
    }
}

const readChatAttachmentText = createChatAttachmentTextCache();

function buildContextMeta(messages = [], modelCfg) {
    const activeMessages = messages.filter(m => !Number(m.context_archived) && !Number(m.is_summary));
    const summaryMessages = messages.filter(m => Number(m.is_summary) && !Number(m.context_archived));
    const archivedCount = messages.filter(m => Number(m.context_archived) && !Number(m.is_summary)).length;
    const activeTokens = activeMessages.reduce((sum, m) => sum + getStoredMessageContextTokens(m), 0);
    const summaryTokens = summaryMessages.reduce((sum, m) => sum + getStoredMessageContextTokens(m), 0);
    return buildContextMetaFromTotals({
        activeTokens,
        summaryTokens,
        archivedCount,
        summaryCount: summaryMessages.length,
        activeCount: activeMessages.length
    }, modelCfg);
}

async function getSessionContextMeta(sessionId, userId, modelCfg) {
    const sessionsRepository = require('./repositories/sessions');
    const state = await sessionsRepository.getMessageContextTokenState(sessionId, userId);
    let activeTokens = Number(state.totals.active_tokens || 0);
    let summaryTokens = Number(state.totals.summary_tokens || 0);
    const backfill = [];
    for (const message of state.pending || []) {
        const contextTokenCount = getStoredMessageContextTokens(message);
        if (!Number(message.context_archived) && Number(message.is_summary)) summaryTokens += contextTokenCount;
        if (!Number(message.context_archived) && !Number(message.is_summary)) activeTokens += contextTokenCount;
        backfill.push({ id: message.id, contextTokenCount });
    }
    if (backfill.length) await sessionsRepository.updateMessageContextTokenCounts(backfill);
    return buildContextMetaFromTotals({
        activeTokens,
        summaryTokens,
        archivedCount: state.totals.archived_count,
        summaryCount: state.totals.summary_count,
        activeCount: state.totals.active_count
    }, modelCfg);
}

function hasInlineDocumentBlock(content, fileName) {
    const escaped = String(fileName || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escaped) return false;
    return new RegExp(`【参考文档:\\s*${escaped}\\s*】`).test(String(content || ''));
}

function chatAttachmentPattern() {
    const uploadUrlPattern = String.raw`\/uploads\/(?:[^()]|\([^)]*\))+`;
    return new RegExp(
        String.raw`!\[.*?\]\((${uploadUrlPattern})\)|\[附件:\s*([^\]]+)\]\((${uploadUrlPattern})\)`,
        'g'
    );
}

async function loadContextAttachments(messages, userId, sessionId, allowances) {
    const locations = new Map();
    messages.forEach((message, index) => {
        const content = require('./services/chat-video').stripChatVideoAttachments(message.content);
        for (const match of content.matchAll(chatAttachmentPattern())) {
            if (match[1] ? allowances[index] <= 0 : hasInlineDocumentBlock(content, match[2].trim())) continue;
            const url = match[1] || match[3];
            const path = resolveUploadUrlPath(url);
            const filePath = path && toProjectRelativePath(path);
            if (filePath) locations.set(url, filePath);
        }
    });
    const filePaths = [...new Set(locations.values())];
    const rows = await require('./repositories/attachments').listCurrentOwnedAttachments(filePaths, userId, sessionId);
    const { attachmentFileTarget } = require('./repositories/attachments');
    const allowed = new Map(rows.flatMap(row => [[row.file_path, row], [row.access_path, row]]));
    return new Map([...locations].flatMap(([url, filePath]) => {
        const attachment = allowed.get(filePath);
        const path = attachmentFileTarget(attachment);
        return path ? [[url, { id: attachment.id, path, fileType: attachment.file_type || '' }]] : [];
    }));
}

async function hydrateMessageContent(message, attachments, totalImageCounter, logger, imageAllowance, maxImagesPerMessage, documentBudget) {
    const content = require('./services/chat-video').stripChatVideoAttachments(message.content);
    const combinedRegex = chatAttachmentPattern();
    let match;
    const finalContent = [];
    let lastIndex = 0;
    let imageCount = 0;
    const messageAllowedImages = imageAllowance;

    while ((match = combinedRegex.exec(content)) !== null) {
        if (match.index > lastIndex) {
            finalContent.push({ type: 'text', text: content.slice(lastIndex, match.index) });
        }
        if (match[1]) {
            if (imageCount >= messageAllowedImages || totalImageCounter.count >= maxImagesPerMessage) {
                finalContent.push({
                    type: 'text',
                    text: `[图片已跳过：当前单次最多解析 ${maxImagesPerMessage} 张图片]`
                });
                lastIndex = combinedRegex.lastIndex;
                continue;
            }
            const localPath = attachments.get(match[1])?.path;
            if (localPath) {
                const imageUrl = await imageFileToDataUrl(localPath);
                if (imageUrl && totalImageCounter.count < maxImagesPerMessage) {
                    finalContent.push({ type: 'image_url', image_url: { url: imageUrl } });
                    imageCount += 1;
                    totalImageCounter.count += 1;
                } else {
                    finalContent.push({
                        type: 'text',
                        text: totalImageCounter.count >= maxImagesPerMessage
                            ? `[图片已跳过：当前单次最多解析 ${maxImagesPerMessage} 张图片]`
                            : '[图片已跳过：文件过大或格式不支持]'
                    });
                }
            } else {
                finalContent.push({ type: 'text', text: match[0] });
            }
        } else if (match[2] && match[3]) {
            const fileName = match[2].trim();
            // 前端已在正文内联【参考文档: ...】时避免再次读盘双重注入导致 Token 翻倍。
            if (hasInlineDocumentBlock(content, fileName)) {
                finalContent.push({ type: 'text', text: match[0] });
            } else {
                const attachment = attachments.get(match[3]);
                if (attachment && documentBudget.remaining > 0) {
                    try {
                        const limit = Math.min(documentBudget.maxPerFile, documentBudget.remaining);
                        const extractionLimit = Math.min(documentBudget.maxPerFile, 2 ** Math.ceil(Math.log2(limit)));
                        const cached = await readChatAttachmentText(attachment, fileName, extractionLimit);
                        const text = cached.length > limit ? `${cached.slice(0, limit)}\n[附件正文已按上下文额度截取]` : cached;
                        documentBudget.remaining -= Math.min(documentBudget.remaining, text.length);
                        finalContent.push({
                            type: 'text',
                            text: text
                                ? `\n\n--- 附件内容 (${fileName}) ---\n${text}\n--- 结束 ---\n\n`
                                : match[0]
                        });
                    } catch (err) {
                        logger.warn({ code: err.code, attachmentId: attachment.id }, '读取附件内容失败');
                        finalContent.push({ type: 'text', text: match[0] });
                    }
                } else {
                    finalContent.push({ type: 'text', text: attachment ? `[附件正文未纳入上下文：${fileName}]` : match[0] });
                }
            }
        }
        lastIndex = combinedRegex.lastIndex;
    }

    if (lastIndex < content.length) {
        finalContent.push({ type: 'text', text: content.slice(lastIndex) });
    }
    if (finalContent.length === 0) {
        return getMessageContentForContext({ ...message, content });
    }
    if (finalContent.every(part => part.type === 'text')) {
        return getMessageContentForContext({ ...message, content: finalContent.map(part => part.text).join('') });
    }
    return getMessageContentForContext({ ...message, content: finalContent });
}

async function getContext(sessionId, userId, modelCfg, options = {}) {
    const maxMessageId = Number(options.maxMessageId || 0);
    const historical = maxMessageId > 0 && options.restoreArchivedHistory !== false;
    const readOptions = { user: options.user, includeArchived: historical, checkNewSummaries: maxMessageId > 0 && !historical,
        maxMessageId: Number.isSafeInteger(maxMessageId) && maxMessageId > 0 ? maxMessageId : null };
    const [session, rows] = await Promise.all([
        options.session || require('./repositories/sessions').getChatSessionContext(sessionId, userId),
        loadSessionMessages(sessionId, userId, readOptions)
    ]);
    let messages = rows;

    const { logger } = require('./logger');
    const contextMeta = buildContextMeta(messages, modelCfg);
    logger.debug({ sessionId, messageCount: messages.length, contextMeta }, '检索会话历史');

    const { getModelContextBudget, estimateMessageTokens } = require('./services/context-budget');
    const budget = getModelContextBudget(modelCfg);
    if (!historical && contextMeta.totalTokens >= contextMeta.effectiveThreshold) {
        const result = await require('./services/chat-context-compaction').compactBeforeSend(sessionId, userId, modelCfg, { user: options.user });
        if (result?.compressed) {
            options.onCompacted?.();
            messages = await loadSessionMessages(sessionId, userId, readOptions);
        }
    }

    // 历史重答使用截点前的原消息，避免新摘要代入后续轮次或遗漏已归档片段。
    const ordered = historical ? messages.filter(message => !Number(message.is_summary)) : orderMessagesForContext(messages);
    if (options.draftUserMessage) {
        const index = ordered.findIndex(message => Number(message.id) === maxMessageId);
        if (index >= 0) ordered.splice(index, 1);
        ordered.push({ role: 'user', content: options.draftUserMessage });
    }
    const { hasInlineChatSource } = require('./services/chat-request-scope');
    const priorSource = ordered.findLast(message => message.role === 'user' && hasInlineChatSource(message.content));
    const latestUserText = require('./services/chat-video').stripChatVideoAttachments(ordered.findLast(message => message.role === 'user')?.content);
    const latestNeedsDocument = [...latestUserText.matchAll(chatAttachmentPattern())].some(match => match[2] && !hasInlineDocumentBlock(latestUserText, match[2].trim()));
    const maxPerFile = Math.max(1, Number.parseInt(getAttachmentContextLimit(), 10) || 80000);
    const recentMessages = require('./services/chat-history-window').selectChatHistoryWindow(ordered, {
        inputBudget: budget.unbounded ? Infinity : budget.inputBudget,
        systemTokens: session?.system_prompt ? estimateMessageTokens({ role: 'system', content: session.system_prompt }) : 0,
        reservedDocumentTokens: latestNeedsDocument ? Math.min(maxPerFile * 2, Math.floor(budget.inputBudget / 2)) : 0,
        estimate: message => estimateMessageTokens({ role: message.role, content: getMessageContentForContext(message) })
    });
    const contextMessages = recentMessages.messages;
    const maxImagesPerMessage = Math.max(1, Number.parseInt(getMaxImagesPerMessage(), 10) || 1);
    const uploadImgCountRe = /!\[.*?\]\(\/uploads\/(?:[^()]|\([^)]*\))+\)/g;
    // 倒序分配图片配额，优先保留最新用户消息上传的图片，并避免并发修改计数器竞态。
    const allowances = new Array(contextMessages.length).fill(0);
    let remainingImages = maxImagesPerMessage;
    for (let i = contextMessages.length - 1; i >= 0 && remainingImages > 0; i -= 1) {
        const found = String(contextMessages[i]?.content || '').match(uploadImgCountRe)?.length || 0;
        if (!found) continue;
        const granted = Math.min(found, remainingImages);
        allowances[i] = granted;
        remainingImages -= granted;
    }
    options.signal?.throwIfAborted();
    const attachments = await loadContextAttachments(contextMessages, userId, sessionId, allowances);
    const previousAnswer = contextMessages.at(-2);
    const priorRag = previousAnswer?.role === 'assistant' && !previousAnswer.is_summary
        ? require('./services/agent-validators').parseJsonObject(previousAnswer.route_metadata)?.rag : null;
    options.onHistoryWindow?.({
        priorSourceLength: String(priorSource?.content || '').length,
        previousKnowledgeTurns: priorRag?.action === 'retrieve' ? 1 + (Number(priorRag.previousTurns) || 0) : 0,
        knowledgeEvidence: require('./services/chat-knowledge-history').collectMessageKnowledgeEvidence(contextMessages),
        candidateMessages: ordered.length, selectedMessages: contextMessages.length, selectedAttachments: attachments.size
    });
    const documentBudget = { maxPerFile, remaining: Number.isFinite(recentMessages.remainingTokens) ? Math.floor(recentMessages.remainingTokens / 2) : Infinity };
    const hydratedHistory = new Array(contextMessages.length);
    const totalImageCounter = { count: 0 };
    for (let i = contextMessages.length - 1; i >= 0; i -= 1) {
        options.signal?.throwIfAborted();
        const m = contextMessages[i];
        hydratedHistory[i] = {
            role: m.role,
            ...(Number(m.is_summary) ? { is_summary: 1 } : {}),
            content: await hydrateMessageContent(m, attachments, totalImageCounter, logger, allowances[i], maxImagesPerMessage, documentBudget)
        };
    }
    options.signal?.throwIfAborted();
    const history = hydratedHistory.filter(message => {
        if (message.role !== 'assistant') return true;
        return contentHasContextValue(message.content);
    });

    if (session && session.system_prompt) {
        history.unshift({ role: 'system', content: session.system_prompt });
    }

    return history;
}

module.exports = {
    buildContextMeta,
    getMessageTextForContext,
    estimateTokens,
    getSessionContextMeta,
    getStoredMessageContextTokens,
    getContext,
    getMemoryThreshold,
    createVisibleReasoningStreamFilter,
    createInternalAgentScaffoldStreamFilter,
    stripThoughtContent,
    stripInternalAgentScaffolding,
    sanitizeUserVisibleText,
    stripVisibleReasoningScaffold,
    THRESHOLD
};
