'use strict';

const knowledgeRepository = require('../repositories/knowledge');
const { clearRagCacheForUser } = require('./rag-cache');
const { scheduleKnowledgeDocumentIndexing } = require('./rag-documents');

const VALID_RETRY_MODES = new Set(['error', 'partial', 'all_incomplete']);

function normalizeRetryMode(mode) {
    const value = String(mode || 'error').trim().toLowerCase();
    return VALID_RETRY_MODES.has(value) ? value : 'error';
}

async function scheduleFailedKnowledgeDocuments({ user, scope = {}, mode = 'error', limit = 100 } = {}) {
    const normalizedMode = normalizeRetryMode(mode);
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 200);
    const { totalEligible, rows } = await knowledgeRepository.listRetryableFailedDocuments(user, {
        collectionId: scope?.collectionId,
        tag: scope?.tag,
        tagNames: scope?.tagNames,
        uploaderId: scope?.uploaderId,
        mode: normalizedMode,
        limit: safeLimit
    });

    let scheduled = 0;
    let alreadyProcessing = 0;
    const affectedUserIds = new Set();

    for (const row of rows) {
        if (!row.id || !row.userId) continue;
        const result = await scheduleKnowledgeDocumentIndexing({
            docId: row.id,
            userId: row.userId,
            user,
            force: true
        });
        if (result.started) {
            scheduled += 1;
            affectedUserIds.add(row.userId);
        } else if (result.reason === 'already_processing') {
            alreadyProcessing += 1;
        }
    }

    for (const affectedUserId of affectedUserIds) {
        clearRagCacheForUser(affectedUserId);
    }

    return {
        mode: normalizedMode,
        total: rows.length,
        totalEligible,
        scheduled,
        alreadyProcessing,
        remaining: Math.max(0, totalEligible - rows.length),
        affectedUsers: affectedUserIds.size
    };
}

module.exports = {
    scheduleFailedKnowledgeDocuments
};
