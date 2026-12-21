'use strict';

const INTERNAL_RUN_METADATA_KEYS = [
    'workspaceTarget',
    'taskDraft',
    'resumedFromRunId',
    'goalKind',
    'goalId',
    'goalVersion',
    'goalContinuation',
    'goalDelivery'
];

function sanitizeExternalRunMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
    const sanitized = { ...metadata };
    for (const key of INTERNAL_RUN_METADATA_KEYS) delete sanitized[key];
    if (sanitized.resumeContext && typeof sanitized.resumeContext === 'object' && !Array.isArray(sanitized.resumeContext)) {
        const resumeContext = { ...sanitized.resumeContext };
        delete resumeContext.sourceRunId;
        sanitized.resumeContext = resumeContext;
    }
    return sanitized;
}

module.exports = { INTERNAL_RUN_METADATA_KEYS, sanitizeExternalRunMetadata };
