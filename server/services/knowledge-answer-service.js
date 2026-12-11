'use strict';

const { debugRetrieveContext } = require('./rag-index');
const { buildKnowledgeRetrievalPlan } = require('./knowledge-query-planner');
const { mergeRagContexts } = require('./chat-rag-context');
const { presentKnowledgeResult, revalidateKnowledgeToolEvidence } = require('./knowledge-tool-results');
const { readSourceChunks, validateCitationKeys } = require('../repositories/knowledge');

function mergeKnowledgeMatches(retrievals = []) {
    const merged = new Map();
    (Array.isArray(retrievals) ? retrievals : []).forEach((retrieval, queryIndex) => {
        (Array.isArray(retrieval?.matches) ? retrieval.matches : []).forEach((match, rank) => {
            const chunkId = Number.parseInt(match?.chunkId, 10);
            if (!Number.isSafeInteger(chunkId) || chunkId <= 0) return;
            const current = merged.get(chunkId) || {
                ...match,
                retrievalQueryIndexes: [],
                multiQueryScore: 0
            };
            current.multiQueryScore += 1 / (20 + rank + 1) + (match.selected ? 0.1 : 0);
            if (!current.retrievalQueryIndexes.includes(queryIndex)) current.retrievalQueryIndexes.push(queryIndex);
            if (match.selected && !current.selected) Object.assign(current, { ...match, retrievalQueryIndexes: current.retrievalQueryIndexes, multiQueryScore: current.multiQueryScore });
            current.selected = current.selected || match.selected === true;
            merged.set(chunkId, current);
        });
    });
    return [...merged.values()].sort((left, right) => (
        Number(right.selected) - Number(left.selected)
        || Number(right.multiQueryScore || 0) - Number(left.multiQueryScore || 0)
        || Number(left.rank || 9999) - Number(right.rank || 9999)
        || Number(left.chunkId) - Number(right.chunkId)
    ));
}

// 正式问答与检索诊断共享规划结果，但正式问答只消费通过门控的 selected 证据。
async function retrieveKnowledgeEvidence({
    user,
    query = '',
    scope = {},
    topK = null,
    candidateLimit = null,
    scoreThreshold = null,
    retrieve = debugRetrieveContext
} = {}) {
    const plan = buildKnowledgeRetrievalPlan({ question: query });
    const retrievals = await Promise.all(plan.retrievalQueries.slice(0, 3).map(retrievalQuery => retrieve(user?.id, retrievalQuery, {
        topK,
        candidateLimit,
        scoreThreshold,
        scope,
        user
    })));
    const matches = mergeKnowledgeMatches(retrievals);
    const injectedContext = mergeRagContexts(retrievals.map(result => result?.injectedContext || ''), { maxCitations: 12 });
    const selected = matches.filter(match => match.selected);
    return {
        plan,
        matches,
        selected,
        injectedContext,
        candidateCount: new Set(matches.map(match => match.chunkId)).size,
        retrievalModes: [...new Set(retrievals.map(result => result?.ranking?.mode || 'unknown'))],
        scope: retrievals[0]?.scope || scope,
        retrievals
    };
}

module.exports = {
    retrieveKnowledgeEvidence,
    materializeKnowledgeAnswerEvidence,
    isKnowledgeAnswerEvidenceCurrent
};

async function materializeKnowledgeAnswerEvidence(evidence, user, scope = {}) {
    const selected = evidence.selected.slice(0, 10);
    if (!selected.length && evidence.retrievalModes.includes('retrieval_unavailable')) {
        throw Object.assign(new Error('知识库检索服务暂不可用，请稍后重试。'), { status: 503 });
    }
    const rows = await readSourceChunks(selected.map(item => item.chunkId), user, scope);
    const result = presentKnowledgeResult('', { evidence: selected }, rows.filter(row => row.citation_key));
    if (selected.length && (result.sources.length !== selected.length || !await validateCitationKeys(result.sources.map(source => source.citationKey), user))) {
        throw Object.assign(new Error('资料已变化或当前不可访问，请重新检索。'), { status: 409, code: 'KNOWLEDGE_EVIDENCE_CHANGED' });
    }
    const byId = new Map(result.matches.map(match => [match.source.chunkId, match]));
    return {
        ...result,
        matches: selected.map(match => {
            const current = byId.get(Number(match.chunkId));
            return { ...match, text: current.content.slice(0, 800), citationKey: current.source.citationKey };
        })
    };
}

async function isKnowledgeAnswerEvidenceCurrent(result, user, scope) {
    try { return await revalidateKnowledgeToolEvidence([{ output: result }], user, { scope }); }
    catch (_) { return false; }
}
