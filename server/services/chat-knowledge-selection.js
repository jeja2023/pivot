'use strict';

const { normalizeRetrievalScope } = require('./rag-index/retrieval-scope-builder');
const { isKnowledgeFollowUp, refersToKnowledgeScope } = require('./chat-knowledge-request');
const { currentRequestText } = require('./chat-request-constraints');

function hasExplicitScopeValues(value) {
    if (value === undefined || value === null) return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') return Object.values(value).some(item => hasExplicitScopeValues(item));
    return String(value).trim() !== '';
}

function assertValidExplicitIdList(rawValue, label, max = 50) {
    if (rawValue == null || rawValue === '') return;
    const list = Array.isArray(rawValue) ? rawValue : [rawValue];
    if (list.length > max) {
        throw Object.assign(new Error(`所选${label}数量超过限制，请精简范围。`), { code: 'KNOWLEDGE_SCOPE_DENIED', status: 403 });
    }
    for (const item of list) {
        const parsed = typeof item === 'number' || typeof item === 'string' ? Number(item) : NaN;
        if (!Number.isSafeInteger(parsed) || parsed <= 0 || String(parsed) !== String(item).trim()) {
            throw Object.assign(new Error(`所选${label}标识无效，请重新选择。`), { code: 'KNOWLEDGE_SCOPE_DENIED', status: 403 });
        }
    }
}

async function assertAvailableKnowledgeDocuments(ids, user, deps = {}) {
    if (!ids?.length) return;
    let available;
    if (deps.getKnowledgeDocumentForUser) {
        const documents = await Promise.all(ids.map(id => deps.getKnowledgeDocumentForUser(id, user)));
        available = documents.filter(document => document && Number(document.is_enabled ?? 1) !== 0
            && !['archived', 'expired'].includes(document.lifecycle_status)).length;
    } else {
        available = (await require('../repositories/knowledge').listAvailableKnowledgeDocumentIds(ids, user)).length;
    }
    if (available !== ids.length) throw Object.assign(new Error('所选知识库文档已不可用或无权访问，请重新选择。'), {
        code: 'KNOWLEDGE_SCOPE_DENIED', status: 403, category: 'policy'
    });
}

async function resolveChatKnowledgeSelection(state, user, messageId, deps = {}) {
    const overrides = state.rawKnowledgeOverrides || state.routeOverrides || {};
    if (overrides.excludeRag === true || state.ragEnabled === false || state.requestScope?.excludeKnowledge === true) {
        return { scope: { docIds: [], collectionIds: [], tagNames: [], cleared: true }, explicit: true };
    }
    const overrideCollections = overrides.collections ?? overrides.collectionIds;
    const overrideDocs = overrides.docIds ?? overrides.documentIds ?? overrides.docId;
    const overrideTags = overrides.tagNames ?? (overrides.tagName != null ? [overrides.tagName] : overrides.tags);
    for (const ids of [overrideCollections, state.ragScope?.collectionIds ?? state.ragScope?.collectionId]) assertValidExplicitIdList(ids, '专题库', 50);
    for (const ids of [overrideDocs, state.ragScope?.docIds ?? state.ragScope?.documentIds ?? state.ragScope?.docId]) assertValidExplicitIdList(ids, '文档', 100);
    const hasOverride = [overrideCollections, overrideDocs, overrideTags].some(hasExplicitScopeValues);
    const selected = Boolean(
        hasOverride
        || hasExplicitScopeValues(state.ragScope?.collectionIds)
        || hasExplicitScopeValues(state.ragScope?.collectionId)
        || hasExplicitScopeValues(state.ragScope?.docIds)
        || hasExplicitScopeValues(state.ragScope?.documentIds)
        || hasExplicitScopeValues(state.ragScope?.docId)
        || hasExplicitScopeValues(state.ragScope?.tagNames)
        || hasExplicitScopeValues(state.ragScope?.tagName)
        || hasExplicitScopeValues(state.ragScope?.tag)
        || hasExplicitScopeValues(state.ragScope?.filters)
    );
    let scope = selected ? normalizeRetrievalScope({
        ...(hasOverride ? { collectionIds: overrideCollections, docIds: overrideDocs, tagNames: overrideTags } : state.ragScope)
    }) : null;
    if (selected && scope && scope.cacheKey === 'all') {
        throw Object.assign(new Error('所选资料范围无效，请重新选择专题、标签或文档。'), { code: 'KNOWLEDGE_SCOPE_DENIED', status: 403 });
    }
    // 手输 @ 名称与菜单选择共用同一套专题解析，首次解析后将 ID 写入本轮，追问无需按名称重新猜测。
    if (!scope && !state.routeOverrides?.tools?.length && /^@/u.test(currentRequestText(state.modelContent))) {
        const resolved = await require('./chat-knowledge-catalog').resolveConversationKnowledgeScope({
            question: state.modelContent, user, state, listCollections: deps.listCollections
        });
        if (resolved.unresolvedMention) {
            throw Object.assign(new Error('无法确定所指的知识库专题，请通过 @ 重新选择可访问的专题。'), { code: 'KNOWLEDGE_SCOPE_DENIED', status: 403 });
        }
        if (resolved.scope.collectionIds.length) scope = resolved.scope;
    }
    let inherited = false;
    let sameScope = false;
    if (messageId && isKnowledgeFollowUp(state.modelContent)) {
        const previous = await (deps.latestKnowledgeScope || require('../repositories/chat-conversation-turns').latestKnowledgeScope)(state.sessionId, user.id, messageId);
        if (!scope) {
            if (previous?.cleared && !refersToKnowledgeScope(state.modelContent)) return null;
            scope = previous;
            inherited = Boolean(scope);
        } else if (previous && !previous.cleared) {
            sameScope = normalizeRetrievalScope(previous).cacheKey === scope.cacheKey;
        }
    }
    if (!scope) return null;
    if (scope.cleared) throw Object.assign(new Error('本会话已清除资料范围，请重新选择专题。'), { code: 'KNOWLEDGE_SCOPE_DENIED', status: 403 });
    assertValidExplicitIdList(scope.collectionIds ?? scope.collectionId, '专题库', 50);
    assertValidExplicitIdList(scope.docIds ?? scope.documentIds ?? scope.docId, '文档', 100);
    scope = normalizeRetrievalScope(scope);
    if (scope.cacheKey === 'all') throw Object.assign(new Error('会话中的旧资料范围已失效，请重新选择。'), { code: 'KNOWLEDGE_SCOPE_DENIED', status: 403 });
    const get = deps.getCollectionForUser || require('../repositories/knowledge').getCollectionForUser;
    for (const id of scope.collectionIds || []) if (!await get(id, user)) throw Object.assign(new Error('所选资料范围已不可用，请重新选择。'), { code: 'KNOWLEDGE_SCOPE_DENIED', status: 403 });
    await assertAvailableKnowledgeDocuments(scope.docIds, user, deps);
    return { scope, explicit: !inherited, inherited, sameScope };
}

module.exports = { resolveChatKnowledgeSelection, assertAvailableKnowledgeDocuments };
