'use strict';

const { buildRagRequiredTerms } = require('./rag-tokenizer');
const { currentUserText, currentRequestText } = require('./chat-request-constraints');
const { isKnowledgeFollowUp, knowledgeSearchText } = require('./chat-knowledge-request');

function normalizeKnowledgeQuestion(value, maxLength = 4000) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function previousTopic(history, currentQuestion, includesCurrent, depth) {
    const messages = Array.isArray(history) ? history : [];
    const topics = [];
    let latest = true;
    for (let index = messages.length - 1; index >= 0 && topics.length < depth; index--) {
        const message = messages[index];
        if (message?.role !== 'user' || message.is_summary) continue;
        const text = currentUserText(message.content);
        if (latest && (includesCurrent || normalizeKnowledgeQuestion(text) === currentQuestion)) {
            latest = false;
            continue;
        }
        latest = false;
        // 空附件和被引用的操作指令不能变成后续问题的检索主题。
        if (!currentRequestText(text) || /PIVOT_(?:RAG|MCP)_/u.test(text)) break;
        topics.unshift(normalizeKnowledgeQuestion(text, 1200));
        if (!isKnowledgeFollowUp(text)) return topics;
    }
    return topics;
}

function buildKnowledgeRetrievalPlan({ question = '', history = [], includesCurrent = false, previousTurns = 1 } = {}) {
    const originalQuery = normalizeKnowledgeQuestion(question);
    const currentQuestion = normalizeKnowledgeQuestion(knowledgeSearchText(question)) || originalQuery;
    const topics = previousTurns > 0 && isKnowledgeFollowUp(question)
        ? previousTopic(history, originalQuery, includesCurrent, Math.min(previousTurns, 4)) : [];
    const previousQuestion = topics[0] || '';
    const followUp = Boolean(previousQuestion);
    const rewrittenQuery = followUp
        ? normalizeKnowledgeQuestion([...topics.map(item => knowledgeSearchText(item).slice(0, 800)), currentQuestion].join(' '))
        : currentQuestion;
    // 只拆本轮的复合问题。追问中的旧主题不再单独检索，避免旧资料挤占新问题的引用。
    const subQueries = currentQuestion.split(/[；;。]|(?:并且|以及|分别)/u)
        .map(item => normalizeKnowledgeQuestion(item, 800))
        .filter(item => item.length >= 6);
    const requiredTerms = buildRagRequiredTerms(currentQuestion);
    const retrievalQueries = [...new Set([rewrittenQuery, ...requiredTerms, ...subQueries].filter(Boolean))].slice(0, 3);
    return {
        originalQuery,
        rewrittenQuery,
        previousQuestion,
        followUpResolved: followUp,
        previousTurns: topics.length,
        requiredTerms,
        retrievalQueries
    };
}

module.exports = {
    buildKnowledgeRetrievalPlan
};
