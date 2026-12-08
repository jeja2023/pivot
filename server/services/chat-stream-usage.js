'use strict';

const { recordModelTokenUsage } = require('./models');

function usageCount(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
    const count = Number(value);
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function resolveChatStreamUsage(usage, inputEstimate, outputEstimate) {
    const input = usageCount(usage?.prompt_tokens ?? usage?.input_tokens);
    const output = usageCount(usage?.completion_tokens ?? usage?.output_tokens);
    const total = usageCount(usage?.total_tokens);
    let inputTokens = input ?? Math.max(0, Math.ceil(inputEstimate || 0));
    let outputTokens = output ?? Math.max(0, Math.ceil(outputEstimate || 0));
    if (total !== null) {
        if (input !== null && output === null) outputTokens = Math.max(0, total - input);
        if (output !== null && input === null) inputTokens = Math.max(0, total - output);
        if (input === null && output === null) {
            inputTokens = Math.min(inputTokens, total);
            outputTokens = total - inputTokens;
        }
    }
    const consistentTotal = total === null || total === inputTokens + outputTokens;
    const complete = consistentTotal && ((input !== null && output !== null) || (total !== null && (input !== null || output !== null)));
    return {
        inputTokens, outputTokens,
        totalTokens: Math.max(total ?? 0, inputTokens + outputTokens),
        source: complete ? 'chat_provider' : (input !== null || output !== null || total !== null ? 'chat_mixed' : 'chat_estimated')
    };
}

function createChatStreamUsage({ userId, modelId, inputEstimate, log, record = recordModelTokenUsage }) {
    let accepted = false;
    let providerUsage = null;
    let outputEstimate = 0;
    let settled = null;
    const snapshot = () => accepted ? resolveChatStreamUsage(providerUsage, inputEstimate, outputEstimate) : null;
    return {
        snapshot,
        accept() { accepted = true; },
        observe(usage) { if (usage) providerUsage = usage; },
        count(text) {
            if (!text) return;
            let chinese = 0;
            for (let index = 0; index < text.length; index++) {
                const char = text.charCodeAt(index);
                if (char >= 0x4e00 && char <= 0x9fa5) chinese++;
            }
            outputEstimate += chinese * 2 + (text.length - chinese) * 0.5;
        },
        settle() {
            if (!accepted) return Promise.resolve(null);
            if (!settled) {
                const usage = snapshot();
                settled = Promise.resolve().then(() => record(userId, modelId, usage.totalTokens, usage.source, usage.inputTokens, usage.outputTokens))
                    .catch(error => log?.error?.({ modelId, code: error.code }, '聊天模型用量登记失败'))
                    .then(() => usage);
            }
            return settled;
        }
    };
}

module.exports = { createChatStreamUsage, resolveChatStreamUsage };
