'use strict';

const { callModelTextWithBudget } = require('./model-text-call');
const { verifyKnowledgeAnswerWithRepair } = require('./knowledge-grounding');
const { recordKnowledgeAiAnswer } = require('./knowledge-ai-audit');
const { currentUserText } = require('./chat-request-constraints');

// RAG 回答必须在原始流完全结束后再公开；先释放生成连接，再进行独立复核，
// 避免端点并发上限为 1 时等待自身释放造成死锁。
async function groundChatRagAnswer({
    assistantContent,
    contextResult,
    modelCfg,
    user,
    releaseSemaphore,
    emitContentSse,
    writeSse,
    routePlan,
    question,
    signal = null,
    validateCitationKeys = require('../repositories/knowledge').validateCitationKeys,
    captureKnowledgeEvidence = require('./chat-knowledge-history').captureChatKnowledgeEvidence
} = {}) {
    if (!contextResult?.ragGrounding?.required) return { assistantContent, ragGrounding: null };
    if (signal?.aborted) return { assistantContent, ragGrounding: null };
    releaseSemaphore?.();
    writeSse?.(JSON.stringify({
        type: 'rag_grounding',
        status: 'verifying',
        message: '正在核验知识库引用与依据一致性…'
    }));
    const ragGrounding = await verifyKnowledgeAnswerWithRepair({
        answer: assistantContent,
        ragContext: contextResult.ragContext,
        question: contextResult.retrievalPlan?.followUpResolved
            ? contextResult.retrievalPlan.rewrittenQuery : currentUserText(question),
        modelCfg,
        user,
        signal,
        callModel: callModelTextWithBudget
    });
    let citations = [];
    if (signal?.aborted) return { assistantContent, ragGrounding: null };
    if (ragGrounding.grounding.accepted && ragGrounding.grounding.status !== 'insufficient_evidence') {
        const citedIndexes = ragGrounding.grounding.citedSourceIndexes || [];
        const citedSources = ragGrounding.sources.filter(source => citedIndexes.includes(source.index));
        const relevantSources = citedSources.length ? citedSources : ragGrounding.sources;
        const citationKeys = relevantSources.map(source => source.citationKey).filter(Boolean);
        let current = true;
        try {
            if (relevantSources.length > 0 && citationKeys.length !== relevantSources.length) {
                // 严格核验要求全部命中来源都具备可追溯引用键，禁止在缺失 citationKey 时 fail-open 放行。
                current = false;
            } else if (citationKeys.length > 0) {
                current = await validateCitationKeys(citationKeys, user);
            }
            if (current && contextResult.wikiEvidence) {
                current = await require('./knowledge-wiki-access').isWikiContextCurrent(contextResult.wikiEvidence.pages, user, contextResult.wikiEvidence.scope);
            }
            if (current && citationKeys.length > 0 && routePlan?.rag) {
                routePlan.rag.knowledgeEvidence = await captureKnowledgeEvidence(relevantSources, user);
                citations = relevantSources.filter(source => source.citationKey).map(source => ({ index: source.index, key: source.citationKey }));
                routePlan.rag.citations = citations;
            }
        } catch (_) { current = false; }
        if (!current) {
            ragGrounding.answer = '知识库资料已变化或当前不可访问，请重新检索后再试。';
            ragGrounding.grounding = { ...ragGrounding.grounding, accepted: false, status: 'source_revoked' };
        }
    }
    const verifiedAnswer = contextResult.ragGrounding.overview && ragGrounding.grounding.accepted && ragGrounding.grounding.status !== 'insufficient_evidence'
        ? `以下内容基于部分文档的开头片段，不能代表文档或专题的全部内容。\n\n${ragGrounding.answer}`
        : ragGrounding.answer;
    // 系统产生的工具状态独立于资料事实，不交给模型编写或参加逐句引用核验。
    const groundedAnswer = [verifiedAnswer, contextResult.ragGrounding.toolNotice].filter(Boolean).join('\n\n');
    emitContentSse?.(groundedAnswer);
    writeSse?.(JSON.stringify({
        type: 'rag_grounding',
        status: ragGrounding.grounding.status,
        accepted: ragGrounding.grounding.accepted,
        sourceCount: ragGrounding.grounding.sourceCount,
        citedSourceIndexes: ragGrounding.grounding.citedSourceIndexes,
        citations,
        invalidSourceIndexes: ragGrounding.grounding.invalidSourceIndexes
    }));
    if (routePlan?.rag) routePlan.rag.grounding = ragGrounding.grounding;
    return { assistantContent: groundedAnswer, ragGrounding };
}

async function recordChatRagAnswerAudit({
    ragGrounding,
    contextResult,
    routePlan,
    userId,
    sessionId,
    question,
    answer,
    modelCfg,
    usage,
    log
} = {}) {
    if (!contextResult?.ragGrounding?.required) return null;
    try {
        return await recordKnowledgeAiAnswer({
            userId,
            sessionId,
            surface: 'chat',
            question,
            rewrittenQuery: contextResult.retrievalQuery || question,
            answer,
            modelName: modelCfg?.name || modelCfg?.model_name || '',
            retrieval: {
                knowledgeEvidence: routePlan?.rag?.knowledgeEvidence || null,
                retrievalMode: routePlan?.rag?.mode || '',
                retrievalPlan: contextResult.retrievalPlan || null,
                sourceSummary: contextResult.ragSourceSummary || null,
                scope: routePlan?.rag?.scope || {}
            },
            grounding: ragGrounding?.grounding || {},
            usage: usage || {}
        });
    } catch (error) {
        log?.warn({ err: error.message, sessionId, userId }, '知识库回答审计写入失败');
        return null;
    }
}

function createChatRagResponseFlow(options = {}) {
    const required = Boolean(options.contextResult?.ragGrounding?.required);
    const emitContent = content => {
        const chunks = typeof options.splitStreamTextForDisplay === 'function'
            ? options.splitStreamTextForDisplay(content)
            : [content];
        (Array.isArray(chunks) ? chunks : [content]).forEach(chunk => options.writeSse?.(JSON.stringify({ content: chunk })));
    };
    return {
        writeContent(content) {
            if (!required) emitContent(content);
        },
        async ground(answer) {
            return await groundChatRagAnswer({ ...options, assistantContent: answer, emitContentSse: emitContent });
        },
        async audit(answer, ragGrounding, usage) {
            return await recordChatRagAnswerAudit({ ...options, answer, ragGrounding, usage });
        }
    };
}

module.exports = { createChatRagResponseFlow };
