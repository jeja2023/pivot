'use strict';

const knowledgeRepository = require('../repositories/knowledge');
const { enqueueKnowledgeReindexBatch } = require('./knowledge-reindex-runs');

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

    const { run, scheduled, alreadyProcessing, affectedUsers } = await enqueueKnowledgeReindexBatch({
        actor: user, ids: rows.map(row => row.id), kind: normalizedMode
    });

    return {
        mode: normalizedMode,
        total: rows.length,
        totalEligible,
        scheduled,
        alreadyProcessing,
        remaining: Math.max(0, totalEligible - rows.length),
        affectedUsers,
        run
    };
}

module.exports = {
    scheduleFailedKnowledgeDocuments
};
