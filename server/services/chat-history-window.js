'use strict';

function selectChatHistoryWindow(messages, { inputBudget, systemTokens, estimate, reservedDocumentTokens = 0 }) {
    if (!Number.isFinite(inputBudget)) return { messages, remainingTokens: Infinity };
    const summaries = messages.filter(message => Number(message.is_summary));
    const history = messages.filter(message => !Number(message.is_summary));
    let remainingTokens = inputBudget - reservedDocumentTokens - systemTokens - summaries.reduce((count, message) => count + estimate(message), 0);
    let start = history.length;
    let turnTokens = 0;
    for (let index = history.length - 1; index >= 0; index--) {
        const message = history[index];
        turnTokens += estimate(message);
        if (message.role !== 'user' && index > 0) continue;
        if (turnTokens > remainingTokens && start < history.length) break;
        start = index;
        remainingTokens -= turnTokens;
        turnTokens = 0;
    }
    return { messages: [...summaries, ...history.slice(start)], remainingTokens: Math.max(0, remainingTokens + reservedDocumentTokens) };
}

module.exports = { selectChatHistoryWindow };
