const { estimateTokens } = require('../llm');
const { getGlobalContextRuntimeConfig } = require('./runtime-settings');
const { getRagLimits } = require('./resource-limits');

const DEFAULT_RESERVED_OUTPUT_TOKENS = 2048;
const MIN_RESERVED_OUTPUT_TOKENS = 512;
const SAFETY_MARGIN_TOKENS = 256;
const IMAGE_INPUT_TOKEN_ESTIMATE = 1024;
const UNBOUNDED_CONTEXT_BUDGET = Number.MAX_SAFE_INTEGER;

// 当模型既未配置 max_input_tokens / context_window_tokens、也没有全局上下文配置时，
// 上下文预算为“无界”——请求时不会做任何裁剪，仅靠记忆压缩兜底。大输入时节流告警一次，
// 提醒管理员在模型配置或并发治理中补配上下文窗口，避免无感知地把超长上下文直接转发给上游。
const UNBOUNDED_WARN_INPUT_TOKENS = 16000;
const UNBOUNDED_WARN_INTERVAL_MS = 300000;
let lastUnboundedWarnAt = 0;

function warnUnboundedContextBudget(modelCfg, inputTokens) {
    if (inputTokens < UNBOUNDED_WARN_INPUT_TOKENS) return;
    const now = Date.now();
    if (now - lastUnboundedWarnAt < UNBOUNDED_WARN_INTERVAL_MS) return;
    lastUnboundedWarnAt = now;
    try {
        const { logger } = require('../logger');
        logger.warn({
            model: modelCfg?.name,
            modelName: modelCfg?.model_name,
            inputTokens
        }, '未配置上下文预算（模型 max_input_tokens / context_window_tokens 均为空，且全局上下文窗口为空），本次大输入未经预算裁剪直接转发');
    } catch (_err) {
        // logger 不可用时静默，不影响主流程
    }
}

class ContextLengthExceededError extends Error {
    constructor(message, metadata = {}) {
        super(message);
        this.name = 'ContextLengthExceededError';
        this.code = 'CONTEXT_LENGTH_EXCEEDED';
        this.statusCode = 400;
        this.metadata = metadata;
    }
}

function toPositiveInt(value, fallback = 0) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getModelContextBudget(modelCfg = {}, options = {}) {
    const runtimeContext = getGlobalContextRuntimeConfig();
    const explicitContextWindowTokens = toPositiveInt(
        options.contextWindowTokens ?? modelCfg.context_window_tokens ?? runtimeContext.modelContextWindowTokens,
        0
    );
    const configuredInputLimit = toPositiveInt(modelCfg.max_input_tokens, 0);
    const requestedOutput = toPositiveInt(
        options.maxOutputTokens
            ?? modelCfg.max_tokens
            ?? runtimeContext.contextReservedOutputTokens,
        DEFAULT_RESERVED_OUTPUT_TOKENS
    );
    const requestedReservedOutput = Math.max(requestedOutput, MIN_RESERVED_OUTPUT_TOKENS);

    if (configuredInputLimit <= 0 && explicitContextWindowTokens <= 0) {
        return {
            contextWindow: 0,
            configuredInputLimit,
            reservedOutputTokens: requestedReservedOutput,
            inputBudget: UNBOUNDED_CONTEXT_BUDGET,
            unbounded: true
        };
    }

    const contextWindow = explicitContextWindowTokens > 0
        ? explicitContextWindowTokens
        : configuredInputLimit + requestedReservedOutput + SAFETY_MARGIN_TOKENS;
    const reservedOutputTokens = Math.min(
        requestedReservedOutput,
        Math.max(MIN_RESERVED_OUTPUT_TOKENS, Math.floor(contextWindow * 0.75))
    );
    const derivedInputBudget = Math.max(
        MIN_RESERVED_OUTPUT_TOKENS,
        contextWindow - reservedOutputTokens - SAFETY_MARGIN_TOKENS
    );
    const inputBudget = configuredInputLimit > 0
        ? Math.min(configuredInputLimit, derivedInputBudget)
        : derivedInputBudget;

    return {
        contextWindow,
        configuredInputLimit,
        reservedOutputTokens,
        inputBudget,
        unbounded: false
    };
}

function estimateContentTokens(content) {
    if (Array.isArray(content)) {
        return content.reduce((sum, part) => {
            if (!part || typeof part !== 'object') return sum + estimateTokens(String(part || ''));
            if (part.type === 'image_url' || part.type === 'input_image' || part.image_url) {
                return sum + IMAGE_INPUT_TOKEN_ESTIMATE;
            }
            if (part.type === 'video_url') return sum + (Number(part.videoInputTokens) || 128);
            return sum + estimateContentTokens(part.text ?? part.content ?? '');
        }, 0);
    }
    if (content && typeof content === 'object') {
        return estimateTokens(JSON.stringify(content));
    }
    return estimateTokens(String(content || ''));
}

function estimateMessageTokens(message) {
    return 4 + estimateContentTokens(message?.content)
        + (message?.tool_calls ? estimateTokens(JSON.stringify(message.tool_calls)) : 0);
}

// 裁剪历史时，助手工具调用与对应结果必须一起保留或删除。
function toolMessageGroups(messages) {
    const groups = new Map();
    const calls = new Map();
    for (const message of messages) {
        if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
        const group = new Set([message.__originIndex]);
        groups.set(message.__originIndex, group);
        for (const call of message.tool_calls) if (call?.id) calls.set(String(call.id), group);
    }
    for (const message of messages) {
        if (message.role !== 'tool' || !message.tool_call_id) continue;
        const group = calls.get(String(message.tool_call_id));
        if (group) {
            group.add(message.__originIndex);
            groups.set(message.__originIndex, group);
        }
    }
    return groups;
}

function estimateMessagesTokens(messages = []) {
    return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

function contentText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(part => {
                if (typeof part === 'string') return part;
                if (!part || typeof part !== 'object') return '';
                return part.text || part.content || '';
            })
            .filter(Boolean)
            .join('\n');
    }
    return content ? JSON.stringify(content) : '';
}

function isRagMessage(message) {
    const text = contentText(message.content);
    if (text.includes('PIVOT_RAG_CONTEXT_BEGIN') || text.includes('PIVOT_RAG_CONTEXT_END')) return true;
    if (message?.role !== 'system') return false;
    return text.includes('参考内部知识库')
        || text.includes('[引用 ')
        || text.includes('知识库信息');
}

function isMcpMessage(message) {
    const text = contentText(message.content);
    return text.includes('PIVOT_MCP_CONTEXT_BEGIN')
        || text.includes('PIVOT_MCP_CONTEXT_END')
        || text.includes('PIVOT_MCP_TOOL_RESULT_BEGIN')
        || text.includes('PIVOT_MCP_TOOL_RESULT_END');
}

function isSummarySystemMessage(message) {
    if (message?.role !== 'system') return false;
    const text = contentText(message.content);
    return text.includes('【短期会话记忆摘要】') || text.includes('【历史对话摘要】');
}

function isLongTermMemoryMessage(message) {
    const text = contentText(message.content);
    return text.includes('PIVOT_LONG_TERM_MEMORY_BEGIN') || text.includes('PIVOT_LONG_TERM_MEMORY_END');
}

function isTaskWorkingMemoryMessage(message) {
    const text = contentText(message.content);
    return text.includes('PIVOT_TASK_WORKING_STATE_BEGIN') || text.includes('PIVOT_TASK_WORKING_STATE_END');
}

function isRetrievableEvidenceMessage(message) {
    const text = contentText(message.content);
    return text.includes('PIVOT_CONTEXT_RETRIEVABLE_EVIDENCE_BEGIN')
        || text.includes('PIVOT_CONTEXT_RETRIEVABLE_EVIDENCE_END');
}

function truncateTextToTokens(text, maxTokens, suffix) {
    const source = String(text || '');
    if (maxTokens <= 0) return '';
    if (estimateTokens(source) <= maxTokens) return source;

    let low = 0;
    let high = source.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimateTokens(source.slice(0, mid) + suffix) <= maxTokens) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    return `${source.slice(0, low).trimEnd()}${suffix}`;
}

function truncateTextKeepingTail(text, maxTokens) {
    const source = String(text || '');
    if (maxTokens <= 0 || estimateTokens(source) <= maxTokens) return source;
    const marker = '\n\n[系统提示：中间引用片段已按上下文预算省略，仍须遵守末尾引用与事实约束。]\n\n';
    const tailBudget = Math.max(48, Math.floor(maxTokens * 0.4));
    let low = 0;
    let high = source.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimateTokens(source.slice(-mid)) <= tailBudget) low = mid;
        else high = mid - 1;
    }
    const tail = source.slice(-low);
    const remaining = Math.max(1, maxTokens - estimateTokens(tail) - estimateTokens(marker));
    const head = truncateTextToTokens(source.slice(0, Math.max(0, source.length - low)), remaining, '');
    return `${head.trimEnd()}${marker}${tail.trimStart()}`;
}

function truncateContentToTokens(content, maxTokens, suffix) {
    if (typeof content === 'string') return truncateTextToTokens(content, maxTokens, suffix);
    if (!Array.isArray(content)) {
        return truncateTextToTokens(contentText(content), maxTokens, suffix);
    }

    let remaining = maxTokens;
    let truncated = false;
    const nextContent = [];
    for (const part of content) {
        const partTokens = estimateContentTokens(part);
        if (partTokens <= remaining) {
            nextContent.push(part);
            remaining -= partTokens;
            continue;
        }
        if (part?.type === 'text' && remaining > estimateTokens(suffix) + 16) {
            nextContent.push({
                ...part,
                text: truncateTextToTokens(part.text || '', remaining, suffix)
            });
        } else if (remaining > estimateTokens(suffix) + 16) {
            nextContent.push({ type: 'text', text: suffix.trim() });
        }
        truncated = true;
        break;
    }
    return truncated ? nextContent : content;
}

function trimGeneratedContextMessages(messages, predicate, maxTokensPerMessage, metadataKey, metadata, options = {}) {
    let changed = false;
    for (const message of messages) {
        if (!predicate(message)) continue;
        const currentTokens = estimateContentTokens(message.content);
        if (currentTokens <= maxTokensPerMessage) continue;
        message.content = options.preserveTail && typeof message.content === 'string'
            ? truncateTextKeepingTail(message.content, maxTokensPerMessage)
            : truncateContentToTokens(
                message.content,
                maxTokensPerMessage,
                '\n\n[系统提示：为避免超过模型上下文长度，以上内容已自动截断。]'
            );
        metadata[metadataKey] += 1;
        changed = true;
    }
    return changed;
}

function getLastUserOriginIndex(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') return i;
    }
    return -1;
}

function fitMessagesToContextBudget(messages = [], modelCfg = {}, options = {}) {
    const budget = getModelContextBudget(modelCfg, options);
    const originalMessages = Array.isArray(messages) ? messages : [];
    const working = originalMessages.map((message, index) => ({ ...message, __originIndex: index }));
    const metadata = {
        adjusted: false,
        inputTokensBefore: estimateMessagesTokens(working),
        inputTokensAfter: 0,
        droppedMessages: 0,
        droppedRagContexts: 0,
        droppedMcpContexts: 0,
        droppedMemoryContexts: 0,
        trimmedRagContexts: 0,
        trimmedMcpContexts: 0,
        trimmedMemoryContexts: 0,
        budget
    };

    const lastUserOriginIndex = getLastUserOriginIndex(working);
    const firstSystemOriginIndex = working[0]?.role === 'system' ? working[0].__originIndex : -1;
    const currentUserTokens = lastUserOriginIndex >= 0
        ? estimateMessageTokens(working.find(message => message.__originIndex === lastUserOriginIndex))
        : 0;

    if (currentUserTokens > Math.max(0, budget.inputBudget - SAFETY_MARGIN_TOKENS)) {
        throw new ContextLengthExceededError(
            '本次输入内容过长，已超过当前模型一次可处理的上下文长度。请缩短输入内容，或拆分为多次提问后重试。',
            {
                ...metadata,
                inputTokensAfter: metadata.inputTokensBefore,
                currentUserTokens
            }
        );
    }

    let total = metadata.inputTokensBefore;
    if (budget.unbounded) warnUnboundedContextBudget(modelCfg, total);
    if (total <= budget.inputBudget) {
        metadata.inputTokensAfter = total;
        return {
            messages: working.map(({ __originIndex, ...message }) => message),
            metadata
        };
    }

    const ragBudgetPercent = Math.max(5, Math.min(70, getRagLimits().contextBudgetPercent || 25));
    // 小窗口模型不能让生成上下文的“最小保留量”反过来超过总预算。
    const ragCap = Math.max(64, Math.min(Math.floor(budget.inputBudget * 0.40), Math.floor(budget.inputBudget * (ragBudgetPercent / 100))));
    const memoryCap = Math.max(32, Math.min(256, Math.floor(budget.inputBudget * 0.08)));
    const mcpCap = Math.max(96, Math.min(768, Math.floor(budget.inputBudget * 0.20)));
    if (trimGeneratedContextMessages(working, isLongTermMemoryMessage, memoryCap, 'trimmedMemoryContexts', metadata)) {
        total = estimateMessagesTokens(working);
    }
    if (trimGeneratedContextMessages(working, isRagMessage, ragCap, 'trimmedRagContexts', metadata, { preserveTail: true })) {
        total = estimateMessagesTokens(working);
    }
    if (total > budget.inputBudget && trimGeneratedContextMessages(working, isMcpMessage, mcpCap, 'trimmedMcpContexts', metadata)) {
        total = estimateMessagesTokens(working);
    }

    const coreSystemOrigins = new Set();
    for (const msg of working) {
        if (msg.role !== 'system') break;
        if (!isRagMessage(msg) && !isMcpMessage(msg) && !isLongTermMemoryMessage(msg)) {
            coreSystemOrigins.add(msg.__originIndex);
        }
    }
    const toolGroups = toolMessageGroups(working);
    const isPinned = message => message.__originIndex === lastUserOriginIndex
        || message.__originIndex === firstSystemOriginIndex
        || coreSystemOrigins.has(message.__originIndex)
        || isSummarySystemMessage(message)
        || isRagMessage(message)
        || isLongTermMemoryMessage(message)
        || isTaskWorkingMemoryMessage(message)
        || isRetrievableEvidenceMessage(message)
        || isMcpMessage(message);
    const byOrigin = new Map(working.map(message => [message.__originIndex, message]));
    const droppedOrigins = new Set();
    for (const message of working) {
        if (total <= budget.inputBudget) break;
        if (droppedOrigins.has(message.__originIndex)) continue;
        const group = toolGroups.get(message.__originIndex) || new Set([message.__originIndex]);
        const members = [...group].map(index => byOrigin.get(index)).filter(Boolean);
        if (members.some(isPinned)) continue;
        for (const member of members) {
            total -= estimateMessageTokens(member);
            droppedOrigins.add(member.__originIndex);
            metadata.droppedMessages += 1;
        }
    }
    for (let i = working.length - 1; i >= 0; i -= 1) {
        if (droppedOrigins.has(working[i].__originIndex)) working.splice(i, 1);
    }

    for (let i = 0; i < working.length && total > budget.inputBudget;) {
        if (!isLongTermMemoryMessage(working[i]) || toolGroups.has(working[i].__originIndex)) {
            i += 1;
            continue;
        }
        total -= estimateMessageTokens(working[i]);
        working.splice(i, 1);
        metadata.droppedMemoryContexts += 1;
    }

    for (let i = 0; i < working.length && total > budget.inputBudget;) {
        if (!isMcpMessage(working[i])
            || working[i].__originIndex === firstSystemOriginIndex
            || coreSystemOrigins.has(working[i].__originIndex)
            || toolGroups.has(working[i].__originIndex)) {
            i += 1;
            continue;
        }
        total -= estimateMessageTokens(working[i]);
        working.splice(i, 1);
        metadata.droppedMcpContexts += 1;
    }

    // 窄窗口模型在裁剪完普通历史与工具上下文后，若次级系统提示仍超出总预算，
    // 优先按剩余预算精简次级系统提示尾部（保留头部核心约束与首条系统提示），避免误报超限。
    for (let i = working.length - 1; i >= 0 && total > budget.inputBudget; i -= 1) {
        const msg = working[i];
        if (msg?.role !== 'system' || msg.__originIndex === firstSystemOriginIndex || isRagMessage(msg)) continue;
        const currentContentTokens = estimateContentTokens(msg.content);
        const overflow = total - budget.inputBudget;
        const targetContentTokens = Math.max(64, currentContentTokens - overflow - 16);
        if (currentContentTokens > targetContentTokens) {
            msg.content = truncateContentToTokens(msg.content, targetContentTokens, '\n[已按模型窗口精简]');
            total = estimateMessagesTokens(working);
            metadata.adjusted = true;
        }
    }

    if (total > budget.inputBudget) {
        throw new ContextLengthExceededError(
            '本次请求包含的系统提示、历史会话、知识库内容和当前输入合计过长，已超过当前模型上下文长度。请缩短输入内容，或新建会话后重试。',
            {
                ...metadata,
                inputTokensAfter: total,
                currentUserTokens
            }
        );
    }

    metadata.inputTokensAfter = total;
    metadata.adjusted = metadata.droppedMessages > 0
        || metadata.droppedRagContexts > 0
        || metadata.droppedMcpContexts > 0
        || metadata.droppedMemoryContexts > 0
        || metadata.trimmedRagContexts > 0
        || metadata.trimmedMcpContexts > 0
        || metadata.trimmedMemoryContexts > 0;

    return {
        messages: working.map(({ __originIndex, ...message }) => message),
        metadata
    };
}

function buildContextLengthExceededPayload(error) {
    const metadata = error?.metadata || {};
    return {
        error: error?.message || '本次输入内容过长，已超过当前模型一次可处理的上下文长度。',
        detail: error?.message || '',
        code: 'CONTEXT_LENGTH_EXCEEDED',
        retryable: false,
        contextBudget: metadata
    };
}

module.exports = {
    ContextLengthExceededError,
    buildContextLengthExceededPayload,
    estimateContentTokens,
    estimateMessageTokens,
    estimateMessagesTokens,
    fitMessagesToContextBudget,
    getModelContextBudget
};
